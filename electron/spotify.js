'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { app, safeStorage, shell } = require('electron');
const { launchSpotifyApp } = require('./spotify-local');
const { DEFAULT_SPOTIFY_VOLUME, normalizeSpotifyVolume } = require('./settings');

// Paste your Spotify Developer App Client ID here so friends get 1-click sign-in.
// OAuth 2.0 PKCE requires no Client Secret, so the Client ID is safe to include in the repo.
const DEFAULT_SPOTIFY_CLIENT_ID = '0ac45ff257404599a8802aa9637ba760';

const REDIRECT_PORT = 43821;
const REDIRECT_PATH = '/callback';
const REDIRECT_URI = `http://127.0.0.1:${REDIRECT_PORT}${REDIRECT_PATH}`;
const REQUIRED_SCOPES = [
  'streaming',
  'user-read-email',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-read-currently-playing',
  'playlist-read-private',
  'playlist-read-collaborative',
  'user-library-read',
  'user-library-modify',
];
const SCOPES = REQUIRED_SCOPES.join(' ');
const LIBRARY_REQUIRED_SCOPES = [
  'streaming',
  'playlist-read-private',
  'user-library-read',
  'user-library-modify',
];
const POLL_INTERVAL_MS = 8_000;
const SDK_ACTIVE_FRESH_MS = 15_000;
const DEVICES_POLL_INTERVAL_MS = 60_000;
const AUTH_TIMEOUT_MS = 3 * 60 * 1000;
const LAUNCH_GRACE_MS = 8000;

function parseRetryAfterMs(headerValue, fallbackMs = 10_000, maxMs = 120_000) {
  if (headerValue === null || headerValue === undefined) return fallbackMs;
  const raw = String(headerValue).trim();
  if (!raw) return fallbackMs;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.max(2_000, Math.min(maxMs, Math.ceil(secs * 1000)));
    }
  }
  const parsedDate = Date.parse(raw);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    return Math.max(2_000, Math.min(maxMs, Math.ceil(delta)));
  }
  return fallbackMs;
}

function base64UrlEncode(buffer) {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function generatePkcePair() {
  const verifier = base64UrlEncode(crypto.randomBytes(64));
  const challenge = base64UrlEncode(
    crypto.createHash('sha256').update(verifier).digest()
  );
  return { verifier, challenge };
}

function renderCallbackPage(title, message, isError = false) {
  const accent = isError ? '#f87171' : '#1db954';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${title}</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #0e1015;
      color: #f3f4f6;
      font-family: system-ui, -apple-system, sans-serif;
    }
    .card {
      background: #161922;
      border: 1px solid #252a38;
      border-radius: 14px;
      padding: 28px 34px;
      text-align: center;
      max-width: 380px;
    }
    h1 { margin: 0 0 10px; font-size: 20px; color: ${accent}; }
    p { margin: 0; font-size: 14px; color: #9ca3af; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${message}</p>
  </div>
</body>
</html>`;
}

function hasLibraryScopes(scopeString) {
  if (typeof scopeString !== 'string' || !scopeString.trim()) return false;
  const granted = new Set(scopeString.trim().split(/\s+/));
  return LIBRARY_REQUIRED_SCOPES.every((s) => granted.has(s));
}

function mapTrackItem(track) {
  if (!track || typeof track !== 'object' || track.is_local || !track.uri) {
    return null;
  }
  const artists = Array.isArray(track.artists)
    ? track.artists.map((a) => a && a.name).filter(Boolean).join(', ')
    : '';
  const images =
    track.album && Array.isArray(track.album.images) ? track.album.images : [];
  const albumArt = images.length > 0 && images[0].url ? images[0].url : '';

  return {
    id: String(track.id || ''),
    name: String(track.name || 'Unknown Track'),
    uri: String(track.uri),
    artists,
    albumName: String((track.album && track.album.name) || ''),
    albumArt,
    durationMs: Number(track.duration_ms || 0),
  };
}

function mapPlaybackPayload(data) {
  if (!data || typeof data !== 'object') return null;
  const deviceName = (data.device && data.device.name) || '';
  const deviceId = (data.device && data.device.id) || '';
  const volumePercent =
    data.device && typeof data.device.volume_percent === 'number'
      ? data.device.volume_percent
      : null;

  const item = data.item;
  if (!item) {
    return {
      isPlaying: Boolean(data.is_playing),
      trackId: '',
      trackUri: '',
      trackName: '',
      artists: '',
      albumName: '',
      albumArt: '',
      progressMs: Number(data.progress_ms || 0),
      durationMs: 0,
      shuffleState: Boolean(data.shuffle_state),
      repeatState: data.repeat_state || 'off',
      volumePercent,
      deviceName,
      deviceId,
    };
  }

  const artists = Array.isArray(item.artists)
    ? item.artists.map((a) => a && a.name).filter(Boolean).join(', ')
    : '';
  const images =
    item.album && Array.isArray(item.album.images) ? item.album.images : [];
  const albumArt = images.length > 0 && images[0].url ? images[0].url : '';

  return {
    isPlaying: Boolean(data.is_playing),
    trackId: String(item.id || ''),
    trackUri: String(item.uri || ''),
    trackName: item.name || 'Unknown Track',
    artists,
    albumName: (item.album && item.album.name) || '',
    albumArt,
    progressMs: Number(data.progress_ms || 0),
    durationMs: Number(item.duration_ms || 0),
    shuffleState: Boolean(data.shuffle_state),
    repeatState: data.repeat_state || 'off',
    volumePercent,
    deviceName,
    deviceId,
  };
}

function mapDevicesPayload(data) {
  if (!data || !Array.isArray(data.devices)) return [];
  return data.devices
    .filter((d) => d && d.id && d.name)
    .map((d) => ({
      id: String(d.id),
      name: String(d.name),
      type: String(d.type || ''),
      isActive: Boolean(d.is_active),
    }));
}

function mapPlaylistsPayload(data) {
  if (!data || !Array.isArray(data.items)) return [];
  return data.items
    .filter((pl) => pl && pl.id && pl.uri)
    .map((pl) => {
      const images = Array.isArray(pl.images) ? pl.images : [];
      const trackCount =
        pl.tracks && typeof pl.tracks.total === 'number' ? pl.tracks.total : 0;
      const owner =
        (pl.owner && (pl.owner.display_name || pl.owner.id)) || '';
      return {
        id: String(pl.id),
        name: String(pl.name || 'Untitled Playlist'),
        uri: String(pl.uri),
        image: images.length > 0 && images[0].url ? images[0].url : '',
        trackCount,
        owner: String(owner),
      };
    });
}

function mapPlaylistTracksPayload(data) {
  if (!data || !Array.isArray(data.items)) return [];
  const tracks = [];
  for (const entry of data.items) {
    if (!entry || typeof entry !== 'object') continue;
    const mapped = mapTrackItem(entry.track || entry.item || entry);
    if (mapped) tracks.push(mapped);
  }
  return tracks;
}

function toTrackUri(trackIdOrUri) {
  const value = String(trackIdOrUri || '').trim();
  if (!value) return '';
  if (value.startsWith('spotify:')) return value;
  return `spotify:track:${value}`;
}

function mapSearchPayload(data) {
  if (!data || typeof data !== 'object') {
    return { tracks: [], playlists: [] };
  }
  const tracks = Array.isArray(data.tracks && data.tracks.items)
    ? data.tracks.items.map(mapTrackItem).filter(Boolean)
    : [];
  const playlists = mapPlaylistsPayload(data.playlists);
  return { tracks, playlists };
}

function mapQueuePayload(data) {
  if (!data || typeof data !== 'object') {
    return { currentlyPlaying: null, queue: [] };
  }
  const currentlyPlaying = mapTrackItem(data.currently_playing);
  const queue = Array.isArray(data.queue)
    ? data.queue.map(mapTrackItem).filter(Boolean)
    : [];
  return { currentlyPlaying, queue };
}

async function canUseEncryption(safeStorageApi) {
  if (!safeStorageApi) return false;
  try {
    if (typeof safeStorageApi.isAsyncEncryptionAvailable === 'function') {
      return Boolean(await safeStorageApi.isAsyncEncryptionAvailable());
    }
    if (typeof safeStorageApi.isEncryptionAvailable === 'function') {
      return Boolean(safeStorageApi.isEncryptionAvailable());
    }
  } catch {
    return false;
  }
  return false;
}

async function serializeAuthRecord(authData, safeStorageApi) {
  const clientId = String((authData && authData.clientId) || '');
  const secrets = {
    accessToken: String((authData && authData.accessToken) || ''),
    refreshToken: String((authData && authData.refreshToken) || ''),
    expiresAt: Number((authData && authData.expiresAt) || 0),
  };
  if (authData && typeof authData.scope === 'string' && authData.scope.trim()) {
    secrets.scope = authData.scope.trim();
  }

  const hasSecrets = Boolean(secrets.accessToken || secrets.refreshToken);
  if (hasSecrets && (await canUseEncryption(safeStorageApi))) {
    const plaintext = JSON.stringify(secrets);
    const encryptedBuf =
      typeof safeStorageApi.encryptStringAsync === 'function'
        ? await safeStorageApi.encryptStringAsync(plaintext)
        : safeStorageApi.encryptString(plaintext);
    return {
      version: 2,
      clientId,
      encrypted: true,
      payload: Buffer.from(encryptedBuf).toString('base64'),
    };
  }

  const record = {
    version: 2,
    clientId,
    encrypted: false,
    accessToken: secrets.accessToken,
    refreshToken: secrets.refreshToken,
    expiresAt: secrets.expiresAt,
  };
  if (secrets.scope) {
    record.scope = secrets.scope;
  }
  return record;
}

async function deserializeAuthRecord(rawObj, safeStorageApi) {
  const empty = {
    authData: {
      clientId: '',
      accessToken: '',
      refreshToken: '',
      expiresAt: 0,
    },
    storageEncrypted: false,
    needsResave: false,
  };

  if (!rawObj || typeof rawObj !== 'object') return empty;

  const clientId = String(rawObj.clientId || '');

  if (rawObj.version === 2 && rawObj.encrypted === true && typeof rawObj.payload === 'string') {
    const encAvailable = await canUseEncryption(safeStorageApi);
    if (!encAvailable) {
      return {
        authData: {
          clientId,
          accessToken: '',
          refreshToken: '',
          expiresAt: 0,
        },
        storageEncrypted: false,
        needsResave: false,
      };
    }

    const encryptedBuf = Buffer.from(rawObj.payload, 'base64');
    let decryptedText = '';
    let shouldReEncrypt = false;

    if (typeof safeStorageApi.decryptStringAsync === 'function') {
      const res = await safeStorageApi.decryptStringAsync(encryptedBuf);
      if (res && typeof res === 'object') {
        decryptedText = String(res.result || '');
        shouldReEncrypt = Boolean(res.shouldReEncrypt);
      } else {
        decryptedText = String(res || '');
      }
    } else if (typeof safeStorageApi.decryptString === 'function') {
      decryptedText = String(safeStorageApi.decryptString(encryptedBuf) || '');
    }

    const parsedSecrets = JSON.parse(decryptedText || '{}');
    const authData = {
      clientId,
      accessToken: String(parsedSecrets.accessToken || ''),
      refreshToken: String(parsedSecrets.refreshToken || ''),
      expiresAt: Number(parsedSecrets.expiresAt || 0),
    };
    if (typeof parsedSecrets.scope === 'string' && parsedSecrets.scope.trim()) {
      authData.scope = parsedSecrets.scope.trim();
    }

    return {
      authData,
      storageEncrypted: true,
      needsResave: shouldReEncrypt,
    };
  }

  // Backward-compatible v1 plaintext or unencrypted v2 record
  const accessToken = String(rawObj.accessToken || '');
  const refreshToken = String(rawObj.refreshToken || '');
  const expiresAt = Number(rawObj.expiresAt || 0);
  const hasSecrets = Boolean(accessToken || refreshToken);
  const encAvailable = hasSecrets && (await canUseEncryption(safeStorageApi));
  const authData = {
    clientId,
    accessToken,
    refreshToken,
    expiresAt,
  };
  if (typeof rawObj.scope === 'string' && rawObj.scope.trim()) {
    authData.scope = rawObj.scope.trim();
  }

  return {
    authData,
    storageEncrypted: false,
    needsResave: Boolean(hasSecrets && encAvailable),
  };
}

function extractSpotifyTrackId(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const uriMatch = raw.match(/^spotify:track:([a-zA-Z0-9]+)$/);
  if (uriMatch) return uriMatch[1];
  const urlMatch = raw.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/([a-zA-Z0-9]+)/i);
  if (urlMatch) return urlMatch[1];
  return '';
}

function pickTargetDeviceId({
  forcedDeviceId = '',
  activeDeviceId = '',
  builtInDeviceId = '',
  devices = [],
} = {}) {
  if (forcedDeviceId) return String(forcedDeviceId);
  if (activeDeviceId) return String(activeDeviceId);
  if (builtInDeviceId) return String(builtInDeviceId);
  if (Array.isArray(devices) && devices.length > 0) {
    const active = devices.find((d) => d && d.isActive && d.id);
    if (active) return String(active.id);
    const webPlayer = devices.find((d) => d && d.id && /web player/i.test(String(d.name || '')));
    if (webPlayer) return String(webPlayer.id);
    const first = devices.find((d) => d && d.id);
    if (first) return String(first.id);
  }
  return '';
}

const USER_QUEUE_PENDING_GRACE_MS = 5_000;

function reconcileUserQueue(queueTracks, trackedEntries, nowMs = Date.now()) {
  const tracks = Array.isArray(queueTracks) ? queueTracks : [];
  const entries = Array.isArray(trackedEntries) ? trackedEntries : [];
  if (entries.length === 0) {
    return {
      queue: tracks.map((t) => ({ ...t, userAdded: false })),
      nextEntries: [],
    };
  }

  let best = null;
  for (let start = 0; start < entries.length; start += 1) {
    const matchedIndices = [];
    const kept = [];
    let qIdx = 0;

    for (let eIdx = start; eIdx < entries.length; eIdx += 1) {
      const entry = entries[eIdx];
      const isFresh = nowMs - Number((entry && entry.addedAt) || 0) < USER_QUEUE_PENDING_GRACE_MS;
      if (qIdx < tracks.length && tracks[qIdx] && entry && tracks[qIdx].uri === entry.uri) {
        matchedIndices.push(qIdx);
        kept.push(entry);
        qIdx += 1;
      } else if (isFresh) {
        kept.push(entry);
      } else {
        for (let rem = eIdx + 1; rem < entries.length; rem += 1) {
          const remEntry = entries[rem];
          if (
            remEntry &&
            nowMs - Number(remEntry.addedAt || 0) < USER_QUEUE_PENDING_GRACE_MS
          ) {
            kept.push(remEntry);
          }
        }
        break;
      }
    }

    if (
      matchedIndices.length > 0 &&
      (!best || matchedIndices.length > best.matchedIndices.length)
    ) {
      best = { matchedIndices, kept };
    }
  }

  const matchedSet = new Set(best ? best.matchedIndices : []);
  const nextEntries = best
    ? best.kept
    : entries.filter(
        (entry) =>
          entry &&
          nowMs - Number(entry.addedAt || 0) < USER_QUEUE_PENDING_GRACE_MS
      );

  return {
    queue: tracks.map((track, idx) => ({ ...track, userAdded: matchedSet.has(idx) })),
    nextEntries,
  };
}

function createSpotifyController({ onStateChange, loadVolume, saveVolume } = {}) {
  let authData = {
    clientId: DEFAULT_SPOTIFY_CLIENT_ID,
    accessToken: '',
    refreshToken: '',
    expiresAt: 0,
  };
  let storageEncrypted = false;
  let saveQueue = Promise.resolve();
  let savedVolumePercent = DEFAULT_SPOTIFY_VOLUME;
  let playback = null;
  let devices = [];
  let builtInDeviceId = '';
  let lastTargetDeviceId = '';
  let profileCache = null;
  let playlistsCache = null;
  const playlistTracksCache = new Map();
  const trackCache = new Map();
  let likedTrackCache = { trackId: '', isLiked: false };
  let userQueuedEntries = [];
  let rateLimitedUntil = 0;
  let lastDevicesFetchAt = 0;
  let lastSdkStateAt = 0;
  let pollCount = 0;
  let isPolling = false;
  let error = '';
  let noActiveDevice = false;
  let connecting = false;
  let launching = false;
  let pollTimer = null;
  let authServer = null;
  let authTimeout = null;
  let launchTimeout = null;
  let launchRetryTimer = null;
  let destroyed = false;

  function getAuthPath() {
    return path.join(app.getPath('userData'), 'spotify-auth.json');
  }

  function effectiveClientId() {
    return String(authData.clientId || DEFAULT_SPOTIFY_CLIENT_ID || '').trim();
  }

  function isConnected() {
    return Boolean(
      effectiveClientId() && (authData.accessToken || authData.refreshToken)
    );
  }

  function needsReauth() {
    return isConnected() && !hasLibraryScopes(authData.scope);
  }

  function getState() {
    return {
      mode: 'webapi',
      connected: isConnected(),
      connecting,
      launching,
      needsReauth: needsReauth(),
      hasDefaultClientId: Boolean(DEFAULT_SPOTIFY_CLIENT_ID),
      clientId: effectiveClientId(),
      redirectUri: REDIRECT_URI,
      storageEncrypted,
      builtInDeviceId,
      savedVolumePercent,
      playback,
      devices,
      noActiveDevice,
      error,
    };
  }

  function emitState() {
    if (typeof onStateChange === 'function' && !destroyed) {
      onStateChange(getState());
    }
  }

  function clearLaunchTimers() {
    if (launchTimeout) {
      clearTimeout(launchTimeout);
      launchTimeout = null;
    }
    if (launchRetryTimer) {
      clearTimeout(launchRetryTimer);
      launchRetryTimer = null;
    }
  }

  function resolveTargetDeviceQuery(prefix = '?', forcedDeviceId = '') {
    if (forcedDeviceId) {
      return `${prefix}device_id=${encodeURIComponent(forcedDeviceId)}`;
    }
    if (playback && playback.deviceId) return '';
    const targetId = pickTargetDeviceId({
      forcedDeviceId: '',
      activeDeviceId: lastTargetDeviceId,
      builtInDeviceId,
      devices,
    });
    if (!targetId) return '';
    return `${prefix}device_id=${encodeURIComponent(targetId)}`;
  }

  function registerLocalDevice(deviceId) {
    builtInDeviceId = String(deviceId || '').trim();
    if (builtInDeviceId) {
      noActiveDevice = false;
      if (/No active Spotify device/i.test(error)) {
        error = '';
      }
    }
    emitState();
    return getState();
  }

  async function getAccessToken() {
    try {
      const token = await ensureAccessToken();
      return { token: token || '', error: '' };
    } catch (err) {
      return {
        token: '',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function loadAuth() {
    try {
      if (!app || typeof app.getPath !== 'function') return;
      const file = getAuthPath();
      if (!fs.existsSync(file)) return;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const loaded = await deserializeAuthRecord(parsed, safeStorage);
      authData = {
        ...loaded.authData,
        clientId: loaded.authData.clientId || DEFAULT_SPOTIFY_CLIENT_ID,
      };
      storageEncrypted = loaded.storageEncrypted;
      if (loaded.needsResave) {
        await saveAuth();
      }
    } catch {
      storageEncrypted = false;
    }
  }

  function saveAuth() {
    const snapshot = { ...authData };
    saveQueue = saveQueue
      .catch(() => {})
      .then(async () => {
        try {
          if (!app || typeof app.getPath !== 'function') return;
          const file = getAuthPath();
          const record = await serializeAuthRecord(snapshot, safeStorage);
          storageEncrypted = Boolean(record.encrypted);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, JSON.stringify(record, null, 2), {
            encoding: 'utf8',
            mode: 0o600,
          });
        } catch {
          // Non-fatal
        }
      });
    return saveQueue;
  }

  function setSavedVolume(percent) {
    const nextVol = normalizeSpotifyVolume(percent, savedVolumePercent);
    savedVolumePercent = nextVol;
    try {
      if (typeof saveVolume === 'function') {
        saveVolume(nextVol);
      }
    } catch {
      // Non-fatal
    }
    if (playback && builtInDeviceId && playback.deviceId === builtInDeviceId) {
      playback = { ...playback, volumePercent: nextVol };
    }
    return savedVolumePercent;
  }

  async function init() {
    if (typeof loadVolume === 'function') {
      try {
        savedVolumePercent = normalizeSpotifyVolume(loadVolume(), DEFAULT_SPOTIFY_VOLUME);
      } catch {
        savedVolumePercent = DEFAULT_SPOTIFY_VOLUME;
      }
    }
    await loadAuth();
    return getState();
  }

  function cleanupAuthServer() {
    if (authTimeout) {
      clearTimeout(authTimeout);
      authTimeout = null;
    }
    if (authServer) {
      try {
        authServer.close();
      } catch {
        // ignore
      }
      authServer = null;
    }
    connecting = false;
  }

  async function exchangeToken(params) {
    const body = new URLSearchParams(params);
    const res = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        payload.error_description || payload.error || `HTTP ${res.status}`
      );
    }
    return payload;
  }

  async function ensureAccessToken() {
    if (!isConnected()) return null;
    if (authData.accessToken && Date.now() < authData.expiresAt - 60_000) {
      return authData.accessToken;
    }
    if (!authData.refreshToken) {
      throw new Error('Spotify session expired. Please sign in again.');
    }

    const tokens = await exchangeToken({
      grant_type: 'refresh_token',
      refresh_token: authData.refreshToken,
      client_id: effectiveClientId(),
    });

    authData.accessToken = tokens.access_token;
    if (tokens.refresh_token) {
      authData.refreshToken = tokens.refresh_token;
    }
    if (typeof tokens.scope === 'string' && tokens.scope.trim()) {
      authData.scope = tokens.scope.trim();
    }
    authData.expiresAt = Date.now() + Number(tokens.expires_in || 3600) * 1000;
    await saveAuth();
    return authData.accessToken;
  }

  async function spotifyRequest(endpoint, options = {}) {
    if (Date.now() < rateLimitedUntil) {
      const waitSec = Math.max(1, Math.ceil((rateLimitedUntil - Date.now()) / 1000));
      throw new Error(`Spotify rate limit active — retrying in ${waitSec}s.`);
    }

    const token = await ensureAccessToken();
    if (!token) throw new Error('Not connected to Spotify');

    const res = await fetch(`https://api.spotify.com/v1${endpoint}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      },
    });

    if (res.status === 204) return null;
    if (res.status === 429) {
      const delayMs = parseRetryAfterMs(res.headers.get('retry-after'));
      rateLimitedUntil = Date.now() + delayMs;
      throw new Error(
        `Spotify API 429: Rate limit exceeded — retrying in ${Math.ceil(delayMs / 1000)}s.`
      );
    }
    if (res.status === 401) {
      authData.expiresAt = 0;
      const refreshed = await ensureAccessToken();
      const retry = await fetch(`https://api.spotify.com/v1${endpoint}`, {
        ...options,
        headers: {
          Authorization: `Bearer ${refreshed}`,
          ...(options.headers || {}),
        },
      });
      if (retry.status === 204) return null;
      if (retry.status === 429) {
        const delayMs = parseRetryAfterMs(retry.headers.get('retry-after'));
        rateLimitedUntil = Date.now() + delayMs;
        throw new Error(
          `Spotify API 429: Rate limit exceeded — retrying in ${Math.ceil(delayMs / 1000)}s.`
        );
      }
      if (!retry.ok) {
        const text = await retry.text().catch(() => '');
        throw new Error(`Spotify API ${retry.status}: ${text || retry.statusText}`);
      }
      return retry.json().catch(() => null);
    }

    if (!res.ok) {
      let msg = res.statusText;
      try {
        const errBody = await res.json();
        msg = (errBody && errBody.error && errBody.error.message) || msg;
      } catch {
        // ignore
      }
      throw new Error(`Spotify API ${res.status}: ${msg}`);
    }

    return res.json().catch(() => null);
  }

  async function refreshDevices({ force = false } = {}) {
    if (!isConnected() || destroyed || Date.now() < rateLimitedUntil) return;
    if (!force && Date.now() - lastDevicesFetchAt < DEVICES_POLL_INTERVAL_MS) return;
    lastDevicesFetchAt = Date.now();
    try {
      const data = await spotifyRequest('/me/player/devices');
      devices = mapDevicesPayload(data);
    } catch {
      // Non-fatal
    }
  }

  async function syncLikedState(trackIdOrUri) {
    const uri = toTrackUri(trackIdOrUri);
    if (!trackIdOrUri || !uri || needsReauth()) {
      likedTrackCache = { trackId: trackIdOrUri || '', isLiked: false };
      return false;
    }
    if (likedTrackCache.trackId === trackIdOrUri) {
      return likedTrackCache.isLiked;
    }
    if (Date.now() < rateLimitedUntil) {
      return false;
    }
    try {
      const res = await spotifyRequest(
        `/me/library/contains?uris=${encodeURIComponent(uri)}`
      );
      const isLiked = Array.isArray(res) && Boolean(res[0]);
      likedTrackCache = { trackId: trackIdOrUri, isLiked };
      return isLiked;
    } catch {
      return false;
    }
  }

  function updateLocalPlayback(snapshot) {
    lastSdkStateAt = Date.now();
    if (!snapshot || typeof snapshot !== 'object' || !snapshot.trackUri) {
      if (playback && builtInDeviceId && playback.deviceId === builtInDeviceId) {
        playback = null;
        emitState();
      }
      return getState();
    }

    const trackId = String(snapshot.trackId || '');
    const prevTrackId = playback ? playback.trackId : '';
    const isLiked =
      trackId && likedTrackCache.trackId === trackId ? likedTrackCache.isLiked : false;

    playback = {
      isPlaying: Boolean(snapshot.isPlaying),
      trackId,
      trackUri: String(snapshot.trackUri || ''),
      trackName: String(snapshot.trackName || 'Unknown Track'),
      artists: String(snapshot.artists || ''),
      albumName: String(snapshot.albumName || ''),
      albumArt: String(snapshot.albumArt || ''),
      progressMs: Math.max(0, Math.round(Number(snapshot.progressMs || 0))),
      durationMs: Math.max(0, Math.round(Number(snapshot.durationMs || 0))),
      shuffleState: Boolean(snapshot.shuffleState),
      repeatState: String(snapshot.repeatState || 'off'),
      volumePercent:
        typeof snapshot.volumePercent === 'number'
          ? snapshot.volumePercent
          : playback
            ? playback.volumePercent
            : null,
      deviceName: (playback && playback.deviceId === builtInDeviceId && playback.deviceName) || 'defaultstack',
      deviceId: builtInDeviceId || (playback ? playback.deviceId : ''),
      isLiked,
    };

    noActiveDevice = false;
    if (/No active Spotify device/i.test(error)) {
      error = '';
    }
    emitState();

    if (
      trackId &&
      trackId !== prevTrackId &&
      trackId !== likedTrackCache.trackId &&
      Date.now() >= rateLimitedUntil
    ) {
      syncLikedState(trackId)
        .then((liked) => {
          if (playback && playback.trackId === trackId && playback.isLiked !== liked) {
            playback = { ...playback, isLiked: liked };
            emitState();
          }
        })
        .catch(() => {});
    }

    return getState();
  }

  async function refreshPlayback({ forceDevices = false, preserveError = false } = {}) {
    if (!isConnected() || isPolling || destroyed) return getState();
    if (Date.now() < rateLimitedUntil) {
      const waitSec = Math.max(1, Math.ceil((rateLimitedUntil - Date.now()) / 1000));
      error = `Spotify rate limit active — retrying in ${waitSec}s.`;
      emitState();
      return getState();
    }
    isPolling = true;
    try {
      const data = await spotifyRequest('/me/player');
      const mapped = mapPlaybackPayload(data);
      if (mapped && mapped.trackId) {
        mapped.isLiked = await syncLikedState(mapped.trackId);
      } else if (mapped) {
        mapped.isLiked = false;
      }
      playback = mapped;
      pollCount += 1;
      if (forceDevices || Date.now() - lastDevicesFetchAt >= DEVICES_POLL_INTERVAL_MS) {
        await refreshDevices({ force: forceDevices });
      }
      if (playback || devices.some((d) => d.isActive)) {
        launching = false;
        clearLaunchTimers();
      }
      if (!preserveError || playback) {
        error = '';
        if (playback || devices.length > 0) {
          noActiveDevice = false;
        }
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      isPolling = false;
    }
    emitState();
    return getState();
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    if (!isConnected() || destroyed) return;
    refreshPlayback({ forceDevices: true });
    pollTimer = setInterval(() => {
      if (destroyed || !isConnected()) return;
      if (builtInDeviceId && Date.now() - lastSdkStateAt < SDK_ACTIVE_FRESH_MS) {
        return;
      }
      refreshPlayback();
    }, POLL_INTERVAL_MS);
  }

  async function connect(clientIdInput) {
    const clientId = String(clientIdInput || effectiveClientId() || '').trim();
    if (!clientId) {
      error = 'Please enter a Spotify Client ID.';
      emitState();
      return getState();
    }

    cleanupAuthServer();
    authData.clientId = clientId;
    await saveAuth();
    error = '';
    connecting = true;
    emitState();

    const { verifier, challenge } = generatePkcePair();
    const state = base64UrlEncode(crypto.randomBytes(16));

    return new Promise((resolve) => {
      authServer = http.createServer(async (req, res) => {
        try {
          const reqUrl = new URL(
            req.url || '/',
            `http://127.0.0.1:${REDIRECT_PORT}`
          );
          if (reqUrl.pathname !== REDIRECT_PATH) {
            res.writeHead(404);
            res.end('Not found');
            return;
          }

          const returnedError = reqUrl.searchParams.get('error');
          const returnedState = reqUrl.searchParams.get('state');
          const code = reqUrl.searchParams.get('code');

          if (returnedError) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              renderCallbackPage(
                'Authorization Failed',
                `Spotify returned: ${returnedError}. You can close this tab.`,
                true
              )
            );
            error = `Spotify authorization failed: ${returnedError}`;
            cleanupAuthServer();
            emitState();
            resolve(getState());
            return;
          }

          if (!code || returnedState !== state) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              renderCallbackPage(
                'Invalid Callback',
                'State mismatch or missing authorization code.',
                true
              )
            );
            error = 'Spotify authorization state mismatch.';
            cleanupAuthServer();
            emitState();
            resolve(getState());
            return;
          }

          const tokens = await exchangeToken({
            client_id: clientId,
            grant_type: 'authorization_code',
            code,
            redirect_uri: REDIRECT_URI,
            code_verifier: verifier,
          });

          authData.accessToken = tokens.access_token;
          authData.refreshToken = tokens.refresh_token || '';
          authData.expiresAt = Date.now() + Number(tokens.expires_in || 3600) * 1000;
          authData.scope =
            typeof tokens.scope === 'string' && tokens.scope.trim()
              ? tokens.scope.trim()
              : SCOPES;
          likedTrackCache = { trackId: '', isLiked: false };
          await saveAuth();

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackPage(
              'Connected!',
              'Spotify is now linked to defaultstack. You can close this tab.'
            )
          );

          cleanupAuthServer();
          error = '';
          emitState();
          resolve(getState());
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            renderCallbackPage(
              'Connection Error',
              err instanceof Error ? err.message : String(err),
              true
            )
          );
          error = err instanceof Error ? err.message : String(err);
          cleanupAuthServer();
          emitState();
          resolve(getState());
        }
      });

      authServer.on('error', (err) => {
        error = `Could not start OAuth callback server on port ${REDIRECT_PORT}: ${err.message}`;
        cleanupAuthServer();
        emitState();
        resolve(getState());
      });

      authServer.listen(REDIRECT_PORT, '127.0.0.1', () => {
        const authUrl = new URL('https://accounts.spotify.com/authorize');
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('code_challenge', challenge);
        authUrl.searchParams.set('scope', SCOPES);
        authUrl.searchParams.set('state', state);

        shell.openExternal(authUrl.toString()).catch((err) => {
          error = `Failed to open browser: ${err.message}`;
          cleanupAuthServer();
          emitState();
          resolve(getState());
        });

        authTimeout = setTimeout(() => {
          error = 'Spotify authorization timed out. Please try again.';
          cleanupAuthServer();
          emitState();
          resolve(getState());
        }, AUTH_TIMEOUT_MS);
      });
    });
  }

  async function disconnect() {
    cleanupAuthServer();
    clearLaunchTimers();
    stopPolling();
    authData = {
      clientId: effectiveClientId(),
      accessToken: '',
      refreshToken: '',
      expiresAt: 0,
    };
    storageEncrypted = false;
    playback = null;
    devices = [];
    builtInDeviceId = '';
    lastTargetDeviceId = '';
    profileCache = null;
    playlistsCache = null;
    playlistTracksCache.clear();
    trackCache.clear();
    likedTrackCache = { trackId: '', isLiked: false };
    userQueuedEntries = [];
    rateLimitedUntil = 0;
    lastDevicesFetchAt = 0;
    lastSdkStateAt = 0;
    noActiveDevice = false;
    error = '';
    await saveAuth();
    emitState();
    return getState();
  }

  async function launch() {
    clearLaunchTimers();
    launching = true;
    noActiveDevice = false;
    error = '';
    emitState();

    const result = await launchSpotifyApp();
    if (!result || !result.launched) {
      launching = false;
      error = (result && result.error) || 'Could not launch Spotify.';
      emitState();
      return getState();
    }

    if (isConnected()) {
      const retryDelays = [1200, 2500, 4000, 6000];
      let idx = 0;
      const scheduleRetry = () => {
        if (destroyed || !launching || idx >= retryDelays.length) return;
        const delay = retryDelays[idx];
        idx += 1;
        launchRetryTimer = setTimeout(async () => {
          await refreshPlayback({ forceDevices: true });
          if (launching) scheduleRetry();
        }, delay);
      };
      scheduleRetry();
    }

    launchTimeout = setTimeout(() => {
      if (launching) {
        launching = false;
        emitState();
      }
    }, LAUNCH_GRACE_MS);

    return getState();
  }

  async function getProfile() {
    if (!isConnected()) return null;
    if (profileCache) return profileCache;
    try {
      const data = await spotifyRequest('/me');
      if (data && data.id) {
        profileCache = {
          id: String(data.id),
          displayName: String(data.display_name || data.id),
        };
        return profileCache;
      }
    } catch {
      // Non-fatal
    }
    return null;
  }

  async function getPlaybackOnce() {
    if (!isConnected()) return null;
    if (Date.now() < rateLimitedUntil) return playback;
    try {
      const data = await spotifyRequest('/me/player');
      const mapped = mapPlaybackPayload(data);
      playback = mapped;
      error = '';
      emitState();
      return playback;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      emitState();
      return playback;
    }
  }

  async function getTrackById(trackId) {
    if (!isConnected()) {
      return { track: null, error: 'Connect Spotify API for Jam first.' };
    }
    const id = extractSpotifyTrackId(trackId) || String(trackId || '').trim();
    if (!id) return { track: null, error: 'Invalid Spotify track link or ID.' };
    if (trackCache.has(id)) {
      return { track: trackCache.get(id), error: '' };
    }
    try {
      const data = await spotifyRequest(`/tracks/${encodeURIComponent(id)}`);
      const track = mapTrackItem(data);
      if (!track) return { track: null, error: 'Track not found.' };
      trackCache.set(id, track);
      return { track, error: '' };
    } catch (err) {
      return {
        track: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function getPlaylists(force = false) {
    if (!isConnected()) return { playlists: [], error: 'Not connected to Spotify.' };
    if (!force && Array.isArray(playlistsCache)) {
      return { playlists: playlistsCache, error: '' };
    }
    try {
      const data = await spotifyRequest('/me/playlists?limit=50');
      const mapped = mapPlaylistsPayload(data);
      playlistsCache = mapped;
      return { playlists: mapped, error: '' };
    } catch (err) {
      return {
        playlists: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function getPlaylistTracks(playlistId, force = false) {
    if (!isConnected()) return { tracks: [], error: 'Not connected to Spotify.' };
    const id = String(playlistId || '').trim();
    if (!id) return { tracks: [], error: 'Missing playlist ID.' };
    if (!force && playlistTracksCache.has(id)) {
      return { tracks: playlistTracksCache.get(id), forbidden: false, error: '' };
    }
    try {
      const endpoint =
        id === '__liked__'
          ? '/me/tracks?limit=40'
          : `/playlists/${encodeURIComponent(id)}/items?limit=40`;
      const data = await spotifyRequest(endpoint);
      const mapped = mapPlaylistTracksPayload(data);
      playlistTracksCache.set(id, mapped);
      return { tracks: mapped, forbidden: false, error: '' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/Spotify API 403\b/i.test(message)) {
        return {
          tracks: [],
          forbidden: true,
          error:
            'Spotify restricts viewing tracks for playlists you do not own in Development Mode. You can still play it directly with Play All.',
        };
      }
      return {
        tracks: [],
        forbidden: false,
        error: message,
      };
    }
  }

  async function search(query) {
    if (!isConnected()) {
      return { tracks: [], playlists: [], error: 'Not connected to Spotify.' };
    }
    const q = String(query || '').trim();
    if (!q) return { tracks: [], playlists: [], error: '' };
    try {
      const data = await spotifyRequest(
        `/search?q=${encodeURIComponent(q)}&type=track,playlist&limit=10`
      );
      return { ...mapSearchPayload(data), error: '' };
    } catch (err) {
      return {
        tracks: [],
        playlists: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function getQueue() {
    if (!isConnected()) {
      return { currentlyPlaying: null, queue: [], error: 'Not connected to Spotify.' };
    }
    try {
      const data = await spotifyRequest('/me/player/queue');
      const mapped = mapQueuePayload(data);
      const reconciled = reconcileUserQueue(mapped.queue, userQueuedEntries);
      userQueuedEntries = reconciled.nextEntries;
      return {
        currentlyPlaying: mapped.currentlyPlaying,
        queue: reconciled.queue,
        error: '',
      };
    } catch (err) {
      return {
        currentlyPlaying: null,
        queue: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function executePlaybackCommand(action, payload = {}, forcedDeviceId = '') {
    switch (action) {
      case 'play':
        await spotifyRequest(
          `/me/player/play${resolveTargetDeviceQuery('?', forcedDeviceId)}`,
          { method: 'PUT' }
        );
        break;
      case 'pause':
        await spotifyRequest(
          `/me/player/pause${resolveTargetDeviceQuery('?', forcedDeviceId)}`,
          { method: 'PUT' }
        );
        break;
      case 'toggle':
        if (playback && playback.isPlaying) {
          await spotifyRequest('/me/player/pause', { method: 'PUT' });
        } else {
          await spotifyRequest(
            `/me/player/play${resolveTargetDeviceQuery('?', forcedDeviceId)}`,
            { method: 'PUT' }
          );
        }
        break;
      case 'next':
        await spotifyRequest(
          `/me/player/next${resolveTargetDeviceQuery('?', forcedDeviceId)}`,
          { method: 'POST' }
        );
        break;
      case 'previous':
        await spotifyRequest(
          `/me/player/previous${resolveTargetDeviceQuery('?', forcedDeviceId)}`,
          { method: 'POST' }
        );
        break;
      case 'shuffle': {
        const nextState =
          typeof payload.state === 'boolean'
            ? payload.state
            : !(playback && playback.shuffleState);
        await spotifyRequest(
          `/me/player/shuffle?state=${nextState}${resolveTargetDeviceQuery('&', forcedDeviceId)}`,
          { method: 'PUT' }
        );
        break;
      }
      case 'repeat': {
        const order = ['off', 'context', 'track'];
        const current = (playback && playback.repeatState) || 'off';
        const nextState =
          payload.state || order[(order.indexOf(current) + 1) % order.length];
        await spotifyRequest(
          `/me/player/repeat?state=${nextState}${resolveTargetDeviceQuery('&', forcedDeviceId)}`,
          { method: 'PUT' }
        );
        break;
      }
      case 'volume': {
        const vol = Math.max(0, Math.min(100, Math.round(Number(payload.percent))));
        if (Number.isFinite(vol)) {
          await spotifyRequest(
            `/me/player/volume?volume_percent=${vol}${resolveTargetDeviceQuery('&', forcedDeviceId)}`,
            { method: 'PUT' }
          );
          setSavedVolume(vol);
        }
        break;
      }
      case 'seek': {
        const pos = Math.max(0, Math.round(Number(payload.positionMs)));
        if (Number.isFinite(pos)) {
          await spotifyRequest(
            `/me/player/seek?position_ms=${pos}${resolveTargetDeviceQuery('&', forcedDeviceId)}`,
            { method: 'PUT' }
          );
        }
        break;
      }
      case 'play-context': {
        const contextUri = String((payload && payload.contextUri) || '').trim();
        if (!contextUri) break;
        const body = { context_uri: contextUri };
        if (payload && payload.offsetUri) {
          body.offset = { uri: String(payload.offsetUri) };
        }
        if (
          typeof (payload && payload.positionMs) === 'number' &&
          Number.isFinite(payload.positionMs) &&
          payload.positionMs >= 0
        ) {
          body.position_ms = Math.round(payload.positionMs);
        }
        await spotifyRequest(
          `/me/player/play${resolveTargetDeviceQuery('?', forcedDeviceId)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }
        );
        break;
      }
      case 'play-track': {
        const uris = Array.isArray(payload && payload.uris)
          ? payload.uris.filter(Boolean)
          : payload && payload.uri
            ? [String(payload.uri)]
            : [];
        if (uris.length === 0) break;
        const body = { uris };
        if (payload && payload.offsetUri) {
          body.offset = { uri: String(payload.offsetUri) };
        }
        if (
          typeof (payload && payload.positionMs) === 'number' &&
          Number.isFinite(payload.positionMs) &&
          payload.positionMs >= 0
        ) {
          body.position_ms = Math.round(payload.positionMs);
        }
        await spotifyRequest(
          `/me/player/play${resolveTargetDeviceQuery('?', forcedDeviceId)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }
        );
        break;
      }
      case 'queue-add': {
        const uri = String((payload && payload.uri) || '').trim();
        if (!uri) break;
        const deviceParam = resolveTargetDeviceQuery('&', forcedDeviceId);
        await spotifyRequest(
          `/me/player/queue?uri=${encodeURIComponent(uri)}${deviceParam}`,
          { method: 'POST' }
        );
        break;
      }
      case 'transfer': {
        const deviceId = String((payload && payload.deviceId) || '').trim();
        if (deviceId) {
          await spotifyRequest('/me/player', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              device_ids: [deviceId],
              play: payload.play !== false,
            }),
          });
        }
        break;
      }
      default:
        throw new Error(`Unknown Spotify command: ${action}`);
    }
  }

  async function command(action, payload = {}) {
    if (!isConnected()) {
      return getState();
    }

    if (action === 'raise') {
      return launch();
    }
    if (action === 'refresh') {
      if (Date.now() < rateLimitedUntil) {
        return getState();
      }
      error = '';
      noActiveDevice = false;
      return refreshPlayback({ forceDevices: true });
    }
    if (action === 'toggle-like') {
      try {
        const trackId = String(
          (payload && payload.trackId) || (playback && playback.trackId) || ''
        ).trim();
        const uri = toTrackUri(
          (payload && payload.trackUri) || (playback && playback.trackUri) || trackId
        );
        if (!trackId || !uri) return getState();
        const currentlyLiked =
          typeof (payload && payload.liked) === 'boolean'
            ? payload.liked
            : likedTrackCache.trackId === trackId
              ? likedTrackCache.isLiked
              : false;
        await spotifyRequest(`/me/library?uris=${encodeURIComponent(uri)}`, {
          method: currentlyLiked ? 'DELETE' : 'PUT',
        });
        const nextLiked = !currentlyLiked;
        likedTrackCache = { trackId, isLiked: nextLiked };
        if (playback && playback.trackId === trackId) {
          playback = { ...playback, isLiked: nextLiked };
        }
        error = '';
        emitState();
        return getState();
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        emitState();
        return getState();
      }
    }

    let commandError = '';
    let resolvedDeviceId = '';
    try {
      await executePlaybackCommand(action, payload);
      noActiveDevice = false;
      error = '';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/404|NO_ACTIVE_DEVICE|No active device/i.test(msg)) {
        lastTargetDeviceId = '';
        let fallbackDeviceId = builtInDeviceId;
        if (!fallbackDeviceId) {
          await refreshDevices({ force: true });
          fallbackDeviceId = pickTargetDeviceId({ devices });
        }
        if (fallbackDeviceId) {
          try {
            await executePlaybackCommand(action, payload, fallbackDeviceId);
            lastTargetDeviceId = fallbackDeviceId;
            resolvedDeviceId = fallbackDeviceId;
            noActiveDevice = false;
            error = '';
          } catch (retryErr) {
            const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            if (/404|NO_ACTIVE_DEVICE|No active device/i.test(retryMsg)) {
              noActiveDevice = true;
              commandError =
                'No active Spotify device found. Open Spotify on your PC or phone, or click Launch Spotify.';
            } else {
              commandError = retryMsg;
            }
          }
        } else {
          noActiveDevice = true;
          commandError =
            'No active Spotify device found. Open Spotify on your PC or phone, or click Launch Spotify.';
        }
      } else {
        noActiveDevice = false;
        commandError = msg;
      }
      error = commandError;
    }

    if (action === 'queue-add' && !commandError) {
      const queuedUri = String((payload && payload.uri) || '').trim();
      if (queuedUri) {
        userQueuedEntries.push({ uri: queuedUri, addedAt: Date.now() });
      }
    }

    // Optimistic local state update to avoid firing an extra GET /me/player call
    // after every Jam command.
    if (!commandError) {
      if (action === 'pause' && playback) {
        playback = {
          ...playback,
          isPlaying: false,
          deviceId: playback.deviceId || resolvedDeviceId || lastTargetDeviceId,
        };
      } else if (action === 'play' && playback) {
        playback = {
          ...playback,
          isPlaying: true,
          deviceId: playback.deviceId || resolvedDeviceId || lastTargetDeviceId,
        };
      } else if (action === 'seek' && playback && Number.isFinite(Number(payload && payload.positionMs))) {
        playback = {
          ...playback,
          progressMs: Math.max(0, Math.round(Number(payload.positionMs))),
          deviceId: playback.deviceId || resolvedDeviceId || lastTargetDeviceId,
        };
      } else if (action === 'play-track') {
        const uri = Array.isArray(payload && payload.uris)
          ? String(payload.uris[0] || '')
          : String((payload && payload.uri) || '');
        if (uri) {
          playback = {
            ...(playback || {
              trackId: '',
              trackName: '',
              artists: '',
              albumName: '',
              albumArt: '',
              durationMs: 0,
              shuffleState: false,
              repeatState: 'off',
              volumePercent: null,
              deviceName: '',
              deviceId: '',
              isLiked: false,
            }),
            isPlaying: true,
            trackUri: uri,
            deviceId:
              (playback && playback.deviceId) || resolvedDeviceId || lastTargetDeviceId,
            progressMs:
              typeof (payload && payload.positionMs) === 'number' &&
              Number.isFinite(payload.positionMs)
                ? Math.max(0, Math.round(payload.positionMs))
                : 0,
          };
        }
      }
    }

    emitState();
    return getState();
  }

  function destroy() {
    destroyed = true;
    try {
      if (typeof saveVolume === 'function') {
        saveVolume(savedVolumePercent);
      }
    } catch {
      // Non-fatal
    }
    cleanupAuthServer();
    clearLaunchTimers();
    stopPolling();
  }

  return {
    init,
    getState,
    connect,
    disconnect,
    launch,
    getAccessToken,
    registerLocalDevice,
    updateLocalPlayback,
    setSavedVolume,
    getProfile,
    getPlaybackOnce,
    getTrackById,
    getPlaylists,
    getPlaylistTracks,
    search,
    getQueue,
    command,
    startPolling,
    stopPolling,
    destroy,
  };
}

module.exports = {
  createSpotifyController,
  pickTargetDeviceId,
  extractSpotifyTrackId,
  mapTrackItem,
  mapPlaybackPayload,
  mapDevicesPayload,
  mapPlaylistsPayload,
  mapPlaylistTracksPayload,
  mapSearchPayload,
  mapQueuePayload,
  reconcileUserQueue,
  parseRetryAfterMs,
  serializeAuthRecord,
  deserializeAuthRecord,
  REDIRECT_URI,
};
