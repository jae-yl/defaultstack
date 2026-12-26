'use strict';

// Single shared Jam room hosted on Cloudflare Workers + Durable Objects.
const JAM_SERVER_URL = 'https://defaultstack-jam.jaelee4578.workers.dev';
const JAM_ROOM_ID = 'main';
const DEFAULT_JAM_SERVER_URL = JAM_SERVER_URL;
const DEFAULT_JAM_ROOM = JAM_ROOM_ID;

const PING_INTERVAL_MS = 30_000;
const DRIFT_CHECK_INTERVAL_MS = 20_000;
const SYNC_COOLDOWN_MS = 5_000;
const MAX_RECONNECT_MS = 10_000;

function normalizeWsUrl(serverUrl, roomId = DEFAULT_JAM_ROOM, secret = '') {
  const raw = String(serverUrl || '').trim();
  if (!raw) return '';

  let converted = raw;
  if (/^https:\/\//i.test(converted)) {
    converted = `wss://${converted.slice(8)}`;
  } else if (/^http:\/\//i.test(converted)) {
    converted = `ws://${converted.slice(7)}`;
  } else if (!/^wss?:\/\//i.test(converted)) {
    converted = `wss://${converted}`;
  }

  try {
    const parsed = new URL(converted);
    const safeRoom =
      String(roomId || DEFAULT_JAM_ROOM)
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, '') || DEFAULT_JAM_ROOM;
    parsed.pathname = `/room/${encodeURIComponent(safeRoom)}`;
    parsed.search = '';
    if (secret && String(secret).trim()) {
      parsed.searchParams.set('token', String(secret).trim());
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

function computeTargetPositionMs(room, clockOffsetMs = 0, nowMs = Date.now()) {
  if (!room || !room.currentTrack) return 0;
  const base = Math.max(0, Number(room.basePositionMs || 0));
  const duration = Math.max(0, Number(room.currentTrack.durationMs || 0));
  const serverNow = Number(nowMs) + Number(clockOffsetMs || 0);
  const pos = room.isPlaying
    ? base + Math.max(0, serverNow - Number(room.anchorServerMs || serverNow))
    : base;
  if (duration > 0) {
    return Math.max(0, Math.min(duration, Math.round(pos)));
  }
  return Math.max(0, Math.round(pos));
}

function computeSyncAction({
  room,
  clockOffsetMs = 0,
  nowMs = Date.now(),
  localPlayback = null,
  driftThresholdMs = 2500,
} = {}) {
  if (!room || !room.currentTrack || !room.currentTrack.uri) {
    if (localPlayback && localPlayback.isPlaying) {
      return { type: 'pause' };
    }
    return { type: 'none' };
  }

  const targetUri = room.currentTrack.uri;
  const targetMs = computeTargetPositionMs(room, clockOffsetMs, nowMs);

  if (!room.isPlaying) {
    if (localPlayback && localPlayback.isPlaying) {
      return { type: 'pause' };
    }
    return { type: 'none' };
  }

  // Room wants playback active
  const localUri = (localPlayback && localPlayback.trackUri) || '';
  const localPlaying = Boolean(localPlayback && localPlayback.isPlaying);
  const localPosMs = Number((localPlayback && localPlayback.progressMs) || 0);

  if (localUri !== targetUri || !localPlaying) {
    return {
      type: 'play-track',
      uri: targetUri,
      positionMs: targetMs,
    };
  }

  if (Math.abs(localPosMs - targetMs) > driftThresholdMs) {
    return {
      type: 'seek',
      positionMs: targetMs,
    };
  }

  return { type: 'none' };
}

function buildTrackFromPlayback(playback) {
  if (!playback || !playback.isPlaying) {
    return null;
  }
  const rawUri = String(playback.trackUri || '').trim();
  const trackId = String(playback.trackId || '').trim();
  const uri = rawUri || (trackId ? `spotify:track:${trackId}` : '');
  if (!uri || !uri.startsWith('spotify:')) {
    return null;
  }
  return {
    id: trackId,
    uri,
    name: String(playback.trackName || 'Unknown Track'),
    artists: String(playback.artists || ''),
    albumName: String(playback.albumName || ''),
    albumArt: String(playback.albumArt || ''),
    durationMs: Number(playback.durationMs || 0),
  };
}

function isRoomEmpty(room) {
  return (
    !room ||
    (!room.currentTrack && (!Array.isArray(room.queue) || room.queue.length === 0))
  );
}

function shouldSeedJamOnJoin(room, localPlayback) {
  return Boolean(isRoomEmpty(room) && buildTrackFromPlayback(localPlayback));
}

function createJamController({
  spotifyController,
  loadConfig,
  saveConfig,
  onStateChange,
} = {}) {
  let config = {
    serverUrl: JAM_SERVER_URL,
    roomId: JAM_ROOM_ID,
    displayName: '',
  };

  let ws = null;
  let connected = false;
  let connecting = false;
  let joined = false;
  let room = null;
  let members = [];
  let clockOffsetMs = 0;
  let error = '';
  let reconnectAttempts = 0;
  let reconnectTimer = null;
  let pingTimer = null;
  let driftTimer = null;
  let syncInFlight = false;
  let pendingForceSync = false;
  let lastRoomRevision = -1;
  let pendingJoinSeed = null;
  let seedingUntilMs = 0;
  let lastSyncDispatchAt = 0;
  let resolvedDisplayName = '';
  let destroyed = false;

  function loadInitialConfig() {
    try {
      const saved = typeof loadConfig === 'function' ? loadConfig() : null;
      config = {
        serverUrl: JAM_SERVER_URL,
        roomId: JAM_ROOM_ID,
        displayName: String((saved && saved.displayName) || '').trim(),
      };
    } catch {
      config = {
        serverUrl: JAM_SERVER_URL,
        roomId: JAM_ROOM_ID,
        displayName: '',
      };
    }
  }

  function persistConfig() {
    try {
      if (typeof saveConfig === 'function') {
        saveConfig({
          displayName: config.displayName,
        });
      }
    } catch {
      // Non-fatal
    }
  }

  function getEffectiveName() {
    return config.displayName || resolvedDisplayName || 'Friend';
  }

  function getState() {
    return {
      connected,
      connecting,
      joined,
      room,
      members,
      clockOffsetMs,
      config: { ...config },
      hasDefaultConfig: Boolean(DEFAULT_JAM_SERVER_URL),
      displayName: getEffectiveName(),
      error,
    };
  }

  function emitState() {
    if (typeof onStateChange === 'function' && !destroyed) {
      onStateChange(getState());
    }
  }

  function clearTimers() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  function stopDriftLoop() {
    if (driftTimer) {
      clearInterval(driftTimer);
      driftTimer = null;
    }
  }

  function startDriftLoop() {
    stopDriftLoop();
    if (!joined || destroyed) return;
    driftTimer = setInterval(() => {
      if (!destroyed && joined && connected && room && room.isPlaying && room.currentTrack) {
        syncLocalPlayback(false, { fetchFresh: true });
      }
    }, DRIFT_CHECK_INTERVAL_MS);
  }

  function sendRaw(obj) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  async function resolveNameFromSpotify() {
    if (config.displayName || !spotifyController || typeof spotifyController.getProfile !== 'function') {
      return;
    }
    try {
      const profile = await spotifyController.getProfile();
      if (profile && profile.displayName) {
        resolvedDisplayName = profile.displayName;
        if (connected) {
          sendRaw({ type: 'hello', name: getEffectiveName(), joined });
        }
        emitState();
      }
    } catch {
      // Non-fatal
    }
  }

  async function syncLocalPlayback(force = false, { fetchFresh = false } = {}) {
    if (!joined || !room || !spotifyController || destroyed) return;
    if (Date.now() < seedingUntilMs && !room.currentTrack) return;
    if (syncInFlight) {
      if (force) pendingForceSync = true;
      return;
    }
    if (!force && Date.now() - lastSyncDispatchAt < SYNC_COOLDOWN_MS) return;

    const spotifyState = spotifyController.getState ? spotifyController.getState() : null;
    if (!spotifyState || !spotifyState.connected) return;
    if (spotifyState.error && /429|rate limit/i.test(spotifyState.error)) return;

    let localPlayback = spotifyState.playback;
    if (fetchFresh && typeof spotifyController.getPlaybackOnce === 'function') {
      try {
        localPlayback = await spotifyController.getPlaybackOnce();
      } catch {
        // Keep last known playback snapshot
      }
    }

    const action = computeSyncAction({
      room,
      clockOffsetMs,
      nowMs: Date.now(),
      localPlayback,
    });

    if (action.type === 'none') return;

    syncInFlight = true;
    lastSyncDispatchAt = Date.now();
    try {
      if (action.type === 'play-track') {
        await spotifyController.command('play-track', {
          uri: action.uri,
          positionMs: action.positionMs,
        });
      } else if (action.type === 'seek') {
        await spotifyController.command('seek', { positionMs: action.positionMs });
      } else if (action.type === 'pause') {
        await spotifyController.command('pause');
      }
    } catch {
      // Surface Spotify playback errors inside Spotify panel
    } finally {
      syncInFlight = false;
      if (pendingForceSync && !destroyed && joined) {
        pendingForceSync = false;
        syncLocalPlayback(true);
      }
    }
  }

  function scheduleReconnect() {
    if (destroyed || !config.serverUrl || reconnectTimer) return;
    const delay = Math.min(MAX_RECONNECT_MS, 1000 * Math.pow(1.6, reconnectAttempts));
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectSocket();
    }, delay);
  }

  function closeSocket() {
    clearTimers();
    if (ws) {
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      } catch {
        // Ignore
      }
      ws = null;
    }
    connected = false;
    connecting = false;
    lastRoomRevision = -1;
    pendingJoinSeed = null;
    seedingUntilMs = 0;
  }

  function connectSocket() {
    if (destroyed) return;
    closeSocket();

    const wsUrl = normalizeWsUrl(config.serverUrl, config.roomId);
    if (!wsUrl) {
      error = config.serverUrl ? 'Invalid Jam server URL.' : '';
      emitState();
      return;
    }

    connecting = true;
    error = '';
    emitState();

    try {
      const socket = new WebSocket(wsUrl);
      ws = socket;

      socket.onopen = () => {
        if (ws !== socket || destroyed) return;
        connected = true;
        connecting = false;
        reconnectAttempts = 0;
        lastRoomRevision = -1;
        error = '';

        sendRaw({ type: 'ping', clientSentMs: Date.now() });
        sendRaw({ type: 'hello', name: getEffectiveName(), joined });
        resolveNameFromSpotify();

        pingTimer = setInterval(() => {
          sendRaw({ type: 'ping', clientSentMs: Date.now() });
        }, PING_INTERVAL_MS);

        emitState();
      };

      socket.onmessage = (event) => {
        if (ws !== socket || destroyed) return;
        let msg = null;
        try {
          msg = JSON.parse(String(event.data || ''));
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'pong') {
          const now = Date.now();
          const sent = Number(msg.clientSentMs || now);
          const serverMs = Number(msg.serverMs || now);
          const midpoint = (sent + now) / 2;
          clockOffsetMs = Math.round(serverMs - midpoint);
          return;
        }

        if (msg.type === 'room-state') {
          const incomingRoom = msg.room || null;
          const nextRev = incomingRoom ? Number(incomingRoom.revision || 0) : -1;
          if (lastRoomRevision >= 0 && nextRev >= 0 && nextRev < lastRoomRevision) {
            return;
          }

          const prevRev = lastRoomRevision;
          lastRoomRevision = nextRev;
          room = incomingRoom;
          members = Array.isArray(msg.members) ? msg.members : [];
          if (typeof msg.serverMs === 'number' && !clockOffsetMs) {
            clockOffsetMs = Math.round(msg.serverMs - Date.now());
          }

          if (room && room.currentTrack) {
            seedingUntilMs = 0;
            pendingJoinSeed = null;
          } else if (
            joined &&
            pendingJoinSeed &&
            Date.now() < pendingJoinSeed.expiresAt &&
            isRoomEmpty(room)
          ) {
            const seed = pendingJoinSeed;
            pendingJoinSeed = null;
            seedingUntilMs = Date.now() + 5000;
            sendRaw({ type: 'play-now', track: seed.track, positionMs: seed.positionMs });
            emitState();
            return;
          }

          emitState();

          if (joined && nextRev !== prevRev) {
            syncLocalPlayback(true);
          }
          return;
        }

        if (msg.type === 'error' && msg.error) {
          error = String(msg.error);
          emitState();
        }
      };

      socket.onerror = (event) => {
        if (ws !== socket || destroyed) return;
        const detail = event && event.message ? ` (${event.message})` : '';
        error = `Could not reach Jam server${detail}.`;
        emitState();
      };

      socket.onclose = (event) => {
        if (ws !== socket || destroyed) return;
        clearTimers();
        ws = null;
        connected = false;
        connecting = false;
        if (event && event.code === 1006 && !error) {
          error = 'Jam connection dropped. Reconnecting…';
        }
        emitState();
        scheduleReconnect();
      };
    } catch (err) {
      connecting = false;
      connected = false;
      error = err instanceof Error ? err.message : String(err);
      emitState();
      scheduleReconnect();
    }
  }

  function init() {
    loadInitialConfig();
    connectSocket();
    return getState();
  }

  function configure(nextConfig = {}) {
    config = {
      serverUrl: JAM_SERVER_URL,
      roomId: JAM_ROOM_ID,
      displayName: String(
        nextConfig.displayName !== undefined ? nextConfig.displayName : config.displayName
      ).trim(),
    };
    persistConfig();
    reconnectAttempts = 0;
    connectSocket();
    return getState();
  }

  function finalizeJoinWithPlayback(localPlayback) {
    const seedTrack = buildTrackFromPlayback(localPlayback);
    const positionMs = Math.max(
      0,
      Math.round(Number((localPlayback && localPlayback.progressMs) || 0))
    );

    if (seedTrack && isRoomEmpty(room)) {
      pendingJoinSeed = null;
      seedingUntilMs = Date.now() + 5000;
      sendRaw({ type: 'play-now', track: seedTrack, positionMs });
      startDriftLoop();
      emitState();
      return getState();
    }

    if (seedTrack) {
      pendingJoinSeed = {
        track: seedTrack,
        positionMs,
        expiresAt: Date.now() + 2500,
      };
    } else {
      pendingJoinSeed = null;
    }

    seedingUntilMs = 0;
    startDriftLoop();
    emitState();
    syncLocalPlayback(true);
    return getState();
  }

  function join() {
    joined = true;
    error = '';
    resolveNameFromSpotify();
    sendRaw({ type: 'set-joined', name: getEffectiveName(), joined: true });

    const spotifyState =
      spotifyController && typeof spotifyController.getState === 'function'
        ? spotifyController.getState()
        : null;

    if (
      spotifyState &&
      spotifyState.connected &&
      typeof spotifyController.getPlaybackOnce === 'function'
    ) {
      spotifyController
        .getPlaybackOnce()
        .then((fresh) => {
          if (!destroyed && joined) {
            finalizeJoinWithPlayback(fresh);
          }
        })
        .catch(() => {
          if (!destroyed && joined) {
            finalizeJoinWithPlayback(spotifyState.playback);
          }
        });
      startDriftLoop();
      emitState();
      return getState();
    }

    const localPlayback =
      spotifyState && spotifyState.connected ? spotifyState.playback : null;
    return finalizeJoinWithPlayback(localPlayback);
  }

  function leave() {
    joined = false;
    pendingJoinSeed = null;
    seedingUntilMs = 0;
    stopDriftLoop();
    sendRaw({ type: 'set-joined', name: getEffectiveName(), joined: false });
    emitState();
    return getState();
  }

  function action(actionName, payload = {}) {
    if (!connected) {
      error = 'Not connected to Jam server.';
      emitState();
      return getState();
    }
    if (!joined) {
      error = 'Join the Jam first to add songs or control playback.';
      emitState();
      return getState();
    }
    error = '';
    sendRaw({
      type: String(actionName || ''),
      ...(payload && typeof payload === 'object' ? payload : {}),
    });
    return getState();
  }

  function destroy() {
    destroyed = true;
    stopDriftLoop();
    closeSocket();
  }

  return {
    init,
    getState,
    configure,
    join,
    leave,
    action,
    destroy,
  };
}

module.exports = {
  DEFAULT_JAM_SERVER_URL,
  DEFAULT_JAM_ROOM,
  normalizeWsUrl,
  computeTargetPositionMs,
  computeSyncAction,
  buildTrackFromPlayback,
  isRoomEmpty,
  shouldSeedJamOnJoin,
  createJamController,
};
