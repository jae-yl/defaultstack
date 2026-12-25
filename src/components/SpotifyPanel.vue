<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

const state = ref({
  mode: 'webapi',
  connected: false,
  connecting: false,
  launching: false,
  needsReauth: false,
  hasDefaultClientId: false,
  clientId: '',
  redirectUri: 'http://127.0.0.1:43821/callback',
  storageEncrypted: false,
  builtInDeviceId: '',
  playback: null,
  devices: [],
  noActiveDevice: false,
  error: '',
});

// Left-column tab: 'playlists' | 'search' | 'queue'
const activeTab = ref('playlists');
const clientIdInput = ref('');
const showCustomClientId = ref(false);
const copied = ref(false);
const localProgressMs = ref(0);
const isSeeking = ref(false);

// Accurate, jitter-free volume state
const volumeDraft = ref(70);
const lastNonZeroVolume = ref(70);
const isAdjustingVolume = ref(false);
let volumeLockUntil = 0;
let volumeTimeout = null;

// Built-in Spotify Web Playback SDK state
const sdkStatus = ref('idle'); // 'idle' | 'loading' | 'ready' | 'error'
const sdkError = ref('');
const sdkDeviceId = ref('');
let sdkPlayer = null;
let sdkScriptPromise = null;
let sdkInitInFlight = false;

// Playlists state
const playlists = ref([]);
const playlistsLoaded = ref(false);
const playlistsLoading = ref(false);
const playlistsError = ref('');
const selectedPlaylist = ref(null);
const playlistTracks = ref([]);
const tracksLoading = ref(false);
const tracksError = ref('');
const tracksForbidden = ref(false);

// Search state
const searchQuery = ref('');
const searchResults = ref({ tracks: [], playlists: [] });
const searchLoading = ref(false);
const searchError = ref('');
let searchTimer = null;

// Queue state
const queueData = ref({ currentlyPlaying: null, queue: [] });
const queueLoading = ref(false);
const queueError = ref('');

// Brief "+Q" / "+Jam" confirmation feedback keyed by track URI
const queuedUris = ref({});
const jamAddedUris = ref({});

// Spotify Jam state
const jamState = ref({
  connected: false,
  connecting: false,
  joined: false,
  room: null,
  members: [],
  clockOffsetMs: 0,
  config: {
    serverUrl: '',
    roomId: 'main',
    displayName: '',
  },
  hasDefaultConfig: false,
  displayName: 'Friend',
  error: '',
});
const showJamSettings = ref(false);
const jamForm = ref({
  displayName: '',
});
const jamNowTick = ref(Date.now());
let unsubscribeJam = null;

function applyJamState(next) {
  if (!next || typeof next !== 'object') return;
  jamState.value = {
    ...jamState.value,
    ...next,
    members: Array.isArray(next.members) ? next.members : [],
    config: next.config ? { ...next.config } : jamState.value.config,
  };
  if (!showJamSettings.value && next.config) {
    jamForm.value = {
      displayName: next.config.displayName || '',
    };
  }
}

const jamRoom = computed(() => jamState.value.room);
const jamQueue = computed(() =>
  Array.isArray(jamRoom.value?.queue) ? jamRoom.value.queue : []
);
const jamCurrentTrack = computed(() => jamRoom.value?.currentTrack || null);
const jamJoinedCount = computed(
  () => jamState.value.members.filter((m) => m && m.joined).length
);
const jamLivePositionMs = computed(() => {
  const r = jamRoom.value;
  if (!r || !r.currentTrack) return 0;
  const base = Math.max(0, Number(r.basePositionMs || 0));
  const duration = Math.max(0, Number(r.currentTrack.durationMs || 0));
  const serverNow = jamNowTick.value + Number(jamState.value.clockOffsetMs || 0);
  const pos = r.isPlaying
    ? base + Math.max(0, serverNow - Number(r.anchorServerMs || serverNow))
    : base;
  return duration > 0 ? Math.max(0, Math.min(duration, Math.round(pos))) : Math.max(0, Math.round(pos));
});

async function saveJamSettings() {
  const api = window.electronAPI?.jam;
  if (!api) return;
  const next = await api.configure({
    displayName: jamForm.value.displayName,
  });
  applyJamState(next);
  showJamSettings.value = false;
}

async function toggleJoinJam() {
  const api = window.electronAPI?.jam;
  if (!api) return;
  if (jamState.value.joined) {
    const next = await api.leave();
    applyJamState(next);
  } else {
    if (sdkPlayer && typeof sdkPlayer.activateElement === 'function') {
      try {
        await sdkPlayer.activateElement();
      } catch {
        // Non-fatal
      }
    }
    const next = await api.join();
    applyJamState(next);
  }
}

function toPlainTrack(track) {
  if (!track || !track.uri) return null;
  return {
    id: String(track.id || ''),
    uri: String(track.uri || ''),
    name: String(track.name || 'Unknown Track'),
    artists: String(track.artists || ''),
    albumName: String(track.albumName || ''),
    albumArt: String(track.albumArt || ''),
    durationMs: Number(track.durationMs || 0),
  };
}

async function jamAction(actionName, payload = {}) {
  const api = window.electronAPI?.jam;
  if (!api) return null;
  if (
    sdkPlayer &&
    typeof sdkPlayer.activateElement === 'function' &&
    (actionName === 'play' ||
      actionName === 'toggle' ||
      actionName === 'play-now' ||
      actionName === 'queue-add' ||
      actionName === 'next')
  ) {
    try {
      await sdkPlayer.activateElement();
    } catch {
      // Non-fatal
    }
  }
  try {
    const plainPayload = payload ? JSON.parse(JSON.stringify(payload)) : {};
    const next = await api.action(actionName, plainPayload);
    applyJamState(next);
    return next;
  } catch (err) {
    jamState.value = {
      ...jamState.value,
      error: err instanceof Error ? err.message : String(err),
    };
    return null;
  }
}

async function addToJamQueue(track) {
  const plain = toPlainTrack(track);
  if (!plain || !jamState.value.connected || !jamState.value.joined) return;
  const next = await jamAction('queue-add', { track: plain });
  if (!next || next.error) return;
  jamAddedUris.value = { ...jamAddedUris.value, [plain.uri]: true };
  setTimeout(() => {
    const copy = { ...jamAddedUris.value };
    delete copy[plain.uri];
    jamAddedUris.value = copy;
  }, 1200);
}

// Wayland-safe draggable panel resize handle (divider 0: Discord <-> Spotify)
const isDragging = ref(false);
let dragStartClientY = 0;
let stepInFlight = false;
let hasPendingDelta = false;
let pendingDeltaY = 0;

function waitFrame() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function flushDragStep(deltaY) {
  const sentDeltaY = deltaY;
  stepInFlight = true;
  try {
    await window.electronAPI?.layout?.dragStep(0, sentDeltaY);
    await waitFrame();
  } finally {
    stepInFlight = false;
  }
  if (isDragging.value && hasPendingDelta) {
    const remainder = pendingDeltaY - sentDeltaY;
    hasPendingDelta = false;
    pendingDeltaY = 0;
    if (Math.abs(remainder) >= 2) {
      flushDragStep(remainder);
    }
  }
}

function onGripPointerDown(event) {
  if (event.button !== 0) return;
  event.preventDefault();
  isDragging.value = true;
  dragStartClientY = event.clientY;
  stepInFlight = false;
  hasPendingDelta = false;
  pendingDeltaY = 0;
  try {
    event.currentTarget.setPointerCapture(event.pointerId);
  } catch {
    // Non-fatal on Wayland subsurfaces
  }
  window.addEventListener('pointermove', onWindowPointerMove);
  window.addEventListener('pointerup', onWindowPointerUp);
  window.addEventListener('pointercancel', onWindowPointerUp);
}

function onWindowPointerMove(event) {
  if (!isDragging.value) return;
  if (event.buttons === 0) {
    onWindowPointerUp();
    return;
  }
  const deltaY = event.clientY - dragStartClientY;
  if (Math.abs(deltaY) < 2) return;
  if (stepInFlight) {
    hasPendingDelta = true;
    pendingDeltaY = deltaY;
    return;
  }
  flushDragStep(deltaY);
}

function onWindowPointerUp() {
  if (!isDragging.value) return;
  isDragging.value = false;
  hasPendingDelta = false;
  pendingDeltaY = 0;
  window.removeEventListener('pointermove', onWindowPointerMove);
  window.removeEventListener('pointerup', onWindowPointerUp);
  window.removeEventListener('pointercancel', onWindowPointerUp);
  window.electronAPI?.layout?.dragEnd();
}

function nudgePanel(deltaY) {
  window.electronAPI?.layout?.nudge(0, deltaY);
}

function onGripDoubleClick() {
  window.electronAPI?.layout?.reset();
}

const playback = computed(() => state.value.playback);
const hasTrack = computed(() => Boolean(playback.value && playback.value.trackName));
const hasMultipleDevices = computed(() => state.value.devices.length > 1);
const isBuiltInActive = computed(() =>
  Boolean(
    sdkPlayer &&
      sdkDeviceId.value &&
      (!playback.value?.deviceId || playback.value.deviceId === sdkDeviceId.value)
  )
);
const showVolume = computed(
  () => isBuiltInActive.value || typeof playback.value?.volumePercent === 'number'
);
const repeatTitle = computed(() => {
  const mode = playback.value?.repeatState || 'off';
  if (mode === 'track') return 'Repeat track';
  if (mode === 'context') return 'Repeat context';
  return 'Repeat off';
});

function applyState(next) {
  if (!next || typeof next !== 'object') return;
  state.value = {
    ...state.value,
    ...next,
    devices: Array.isArray(next.devices) ? next.devices : [],
  };
  if (!clientIdInput.value && next.clientId) {
    clientIdInput.value = next.clientId;
  }
  if (next.playback) {
    if (!isSeeking.value) {
      localProgressMs.value = Number(next.playback.progressMs || 0);
    }
    if (
      !isAdjustingVolume.value &&
      Date.now() >= volumeLockUntil &&
      typeof next.playback.volumePercent === 'number'
    ) {
      volumeDraft.value = next.playback.volumePercent;
      if (next.playback.volumePercent > 0) {
        lastNonZeroVolume.value = next.playback.volumePercent;
      }
    }
  } else {
    localProgressMs.value = 0;
  }
}

function loadSpotifySdkScript() {
  if (window.Spotify && typeof window.Spotify.Player === 'function') {
    return Promise.resolve(window.Spotify);
  }
  if (sdkScriptPromise) return sdkScriptPromise;

  sdkScriptPromise = new Promise((resolve, reject) => {
    const prevReady = window.onSpotifyWebPlaybackSDKReady;
    window.onSpotifyWebPlaybackSDKReady = () => {
      if (typeof prevReady === 'function') {
        try {
          prevReady();
        } catch {
          // ignore
        }
      }
      resolve(window.Spotify);
    };

    const existing = document.querySelector(
      'script[src="https://sdk.scdn.co/spotify-player.js"]'
    );
    if (!existing) {
      const script = document.createElement('script');
      script.src = 'https://sdk.scdn.co/spotify-player.js';
      script.async = true;
      script.onerror = () => {
        sdkScriptPromise = null;
        reject(new Error('Failed to load Spotify Web Playback SDK script.'));
      };
      document.head.appendChild(script);
    }
  });

  return sdkScriptPromise;
}

function destroySdkPlayer() {
  if (sdkPlayer) {
    try {
      sdkPlayer.disconnect();
    } catch {
      // ignore
    }
    sdkPlayer = null;
  }
  sdkDeviceId.value = '';
  sdkStatus.value = 'idle';
  sdkError.value = '';
  if (window.electronAPI?.spotify?.registerDevice) {
    window.electronAPI.spotify.registerDevice('');
  }
}

async function ensureSdkPlayer() {
  if (sdkPlayer || sdkInitInFlight) return;
  const api = window.electronAPI?.spotify;
  if (!api || typeof api.getAccessToken !== 'function') return;
  if (!state.value.connected || state.value.needsReauth) return;

  sdkInitInFlight = true;
  sdkStatus.value = 'loading';
  sdkError.value = '';

  try {
    await loadSpotifySdkScript();
    if (!state.value.connected || state.value.needsReauth || sdkPlayer) {
      return;
    }

    const player = new window.Spotify.Player({
      name: 'defaultstack',
      volume: volumeDraft.value / 100,
      getOAuthToken: async (cb) => {
        try {
          const res = await api.getAccessToken();
          if (res && res.token) {
            cb(res.token);
          } else if (res && res.error) {
            sdkError.value = res.error;
            sdkStatus.value = 'error';
          }
        } catch (err) {
          sdkError.value = err instanceof Error ? err.message : String(err);
          sdkStatus.value = 'error';
        }
      },
    });

    player.addListener('ready', ({ device_id }) => {
      sdkDeviceId.value = device_id;
      sdkStatus.value = 'ready';
      sdkError.value = '';
      if (typeof api.registerDevice === 'function') {
        api.registerDevice(device_id);
      }
      if (typeof player.getVolume === 'function') {
        player
          .getVolume()
          .then((vol) => {
            if (typeof vol === 'number' && !isAdjustingVolume.value) {
              const pct = Math.round(vol * 100);
              volumeDraft.value = pct;
              if (pct > 0) lastNonZeroVolume.value = pct;
            }
          })
          .catch(() => {});
      }
    });

    player.addListener('not_ready', () => {
      sdkDeviceId.value = '';
      sdkStatus.value = 'idle';
      if (typeof api.registerDevice === 'function') {
        api.registerDevice('');
      }
    });

    player.addListener('player_state_changed', (sdkState) => {
      if (!sdkState) return;
      if (!isSeeking.value && typeof sdkState.position === 'number') {
        localProgressMs.value = sdkState.position;
      }
      if (typeof api.command === 'function') {
        api.command('refresh').then(applyState).catch(() => {});
      }
    });

    const handleSdkError = (label) => ({ message }) => {
      sdkError.value = `${label}: ${message || 'Unknown error'}`;
      sdkStatus.value = 'error';
    };

    player.addListener('initialization_error', handleSdkError('Player init'));
    player.addListener('authentication_error', handleSdkError('Player auth'));
    player.addListener('account_error', handleSdkError('Account'));
    player.addListener('playback_error', handleSdkError('Playback'));

    const connected = await player.connect();
    if (connected) {
      sdkPlayer = player;
    } else {
      sdkStatus.value = 'error';
      if (!sdkError.value) {
        sdkError.value = 'Built-in Spotify player could not connect.';
      }
    }
  } catch (err) {
    sdkStatus.value = 'error';
    sdkError.value = err instanceof Error ? err.message : String(err);
  } finally {
    sdkInitInFlight = false;
  }
}

watch(
  () => [state.value.connected, state.value.needsReauth],
  ([connected, needsReauth]) => {
    if (connected && !needsReauth) {
      ensureSdkPlayer();
      if (!playlistsLoaded.value) {
        loadPlaylists();
      }
    } else {
      destroySdkPlayer();
    }
  }
);

let unsubscribe = null;
let tickTimer = null;

onMounted(async () => {
  const api = window.electronAPI?.spotify;
  if (api) {
    if (typeof api.onStateUpdate === 'function') {
      unsubscribe = api.onStateUpdate(applyState);
    }
    if (typeof api.getState === 'function') {
      try {
        const initial = await api.getState();
        applyState(initial);
      } catch {
        // ignore
      }
    }
  }

  const jamApi = window.electronAPI?.jam;
  if (jamApi) {
    if (typeof jamApi.onStateUpdate === 'function') {
      unsubscribeJam = jamApi.onStateUpdate(applyJamState);
    }
    if (typeof jamApi.getState === 'function') {
      try {
        const initialJam = await jamApi.getState();
        applyJamState(initialJam);
      } catch {
        // ignore
      }
    }
  }

  tickTimer = setInterval(() => {
    jamNowTick.value = Date.now();
    const pb = state.value.playback;
    if (pb && pb.isPlaying && !isSeeking.value && pb.durationMs > 0) {
      localProgressMs.value = Math.min(pb.durationMs, localProgressMs.value + 1000);
    }
  }, 1000);
});

onUnmounted(() => {
  if (typeof unsubscribe === 'function') {
    unsubscribe();
    unsubscribe = null;
  }
  if (typeof unsubscribeJam === 'function') {
    unsubscribeJam();
    unsubscribeJam = null;
  }
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  if (volumeTimeout) {
    clearTimeout(volumeTimeout);
    volumeTimeout = null;
  }
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
  window.removeEventListener('pointermove', onWindowPointerMove);
  window.removeEventListener('pointerup', onWindowPointerUp);
  window.removeEventListener('pointercancel', onWindowPointerUp);
  destroySdkPlayer();
});

function formatMs(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

async function handleConnect() {
  const api = window.electronAPI?.spotify;
  if (!api) return;
  const useInputs = !state.value.hasDefaultClientId || showCustomClientId.value;
  const id = useInputs
    ? clientIdInput.value.trim()
    : state.value.clientId || clientIdInput.value.trim();
  const next = await api.connect(id);
  applyState(next);
  if (next && next.connected && !next.needsReauth) {
    playlistsLoaded.value = false;
    loadPlaylists(true);
    if (activeTab.value === 'queue') loadQueue();
  }
}

async function handleDisconnect() {
  destroySdkPlayer();
  const api = window.electronAPI?.spotify;
  if (!api) return;
  const next = await api.disconnect();
  applyState(next);
  playlists.value = [];
  playlistsLoaded.value = false;
  selectedPlaylist.value = null;
  playlistTracks.value = [];
  searchResults.value = { tracks: [], playlists: [] };
  queueData.value = { currentlyPlaying: null, queue: [] };
  activeTab.value = 'playlists';
}

async function handleLaunch() {
  const api = window.electronAPI?.spotify;
  if (!api) return;
  if (typeof api.launch === 'function') {
    const next = await api.launch();
    applyState(next);
  } else {
    const next = await api.command('raise');
    applyState(next);
  }
}

async function sendCommand(action, payload = {}) {
  if (
    sdkPlayer &&
    typeof sdkPlayer.activateElement === 'function' &&
    (action === 'play' ||
      action === 'toggle' ||
      action === 'play-context' ||
      action === 'play-track')
  ) {
    try {
      await sdkPlayer.activateElement();
    } catch {
      // Non-fatal
    }
  }
  const api = window.electronAPI?.spotify;
  if (!api) return null;
  const next = await api.command(action, payload);
  applyState(next);
  return next;
}

async function loadPlaylists(force = false) {
  const api = window.electronAPI?.spotify;
  if (!api || typeof api.getPlaylists !== 'function') return;
  if (playlistsLoaded.value && !force) return;
  playlistsLoading.value = true;
  playlistsError.value = '';
  try {
    const res = await api.getPlaylists();
    if (res?.error) {
      playlistsError.value = res.error;
    } else {
      playlists.value = Array.isArray(res?.playlists) ? res.playlists : [];
      playlistsLoaded.value = true;
    }
  } catch (err) {
    playlistsError.value = err instanceof Error ? err.message : String(err);
  } finally {
    playlistsLoading.value = false;
  }
}

async function openPlaylist(pl) {
  selectedPlaylist.value = pl;
  playlistTracks.value = [];
  tracksError.value = '';
  tracksForbidden.value = false;
  const api = window.electronAPI?.spotify;
  if (!api || typeof api.getPlaylistTracks !== 'function') return;
  tracksLoading.value = true;
  try {
    const res = await api.getPlaylistTracks(pl.id);
    if (res?.error) {
      tracksError.value = res.error;
      tracksForbidden.value = Boolean(
        res.forbidden || /403|Development Mode/i.test(res.error)
      );
    } else {
      playlistTracks.value = Array.isArray(res?.tracks) ? res.tracks : [];
    }
  } catch (err) {
    tracksError.value = err instanceof Error ? err.message : String(err);
  } finally {
    tracksLoading.value = false;
  }
}

function backToPlaylists() {
  selectedPlaylist.value = null;
  playlistTracks.value = [];
  tracksError.value = '';
  tracksForbidden.value = false;
}

async function playTrack(track) {
  if (!track || !track.uri) return;
  if (jamState.value.connected && jamState.value.joined) {
    const plain = toPlainTrack(track);
    if (plain) await jamAction('play-now', { track: plain });
    return;
  }
  sendCommand('play-track', { uri: track.uri });
}

async function playPlaylistAll(pl) {
  if (!pl) return;
  if (jamState.value.connected && jamState.value.joined) {
    if (playlistTracks.value.length > 0) {
      const plain = toPlainTrack(playlistTracks.value[0]);
      if (plain) await jamAction('play-now', { track: plain });
    }
    return;
  }
  if (pl.id === '__liked__') {
    const uris = playlistTracks.value.map((t) => t.uri).filter(Boolean);
    if (uris.length > 0) {
      sendCommand('play-track', { uris });
    }
    return;
  }
  sendCommand('play-context', { contextUri: pl.uri });
}

async function playTrackFromPlaylist(track) {
  if (!track || !track.uri) return;
  if (jamState.value.connected && jamState.value.joined) {
    const plain = toPlainTrack(track);
    if (plain) await jamAction('play-now', { track: plain });
    return;
  }
  if (selectedPlaylist.value && selectedPlaylist.value.id !== '__liked__') {
    sendCommand('play-context', {
      contextUri: selectedPlaylist.value.uri,
      offsetUri: track.uri,
    });
    return;
  }
  if (selectedPlaylist.value?.id === '__liked__') {
    const uris = playlistTracks.value.map((t) => t.uri).filter(Boolean);
    sendCommand('play-track', { uris, offsetUri: track.uri });
    return;
  }
  sendCommand('play-track', { uri: track.uri });
}

async function addToQueue(track) {
  if (!track || !track.uri) return;
  const next = await sendCommand('queue-add', { uri: track.uri });
  if (next?.error) return;
  queuedUris.value = { ...queuedUris.value, [track.uri]: true };
  if (activeTab.value === 'queue') {
    loadQueue();
  }
  setTimeout(() => {
    const copy = { ...queuedUris.value };
    delete copy[track.uri];
    queuedUris.value = copy;
  }, 1200);
}

async function runSearch() {
  const api = window.electronAPI?.spotify;
  if (!api || typeof api.search !== 'function') return;
  const q = searchQuery.value.trim();
  if (!q) {
    searchResults.value = { tracks: [], playlists: [] };
    searchError.value = '';
    return;
  }
  searchLoading.value = true;
  searchError.value = '';
  try {
    const res = await api.search(q);
    if (res?.error) {
      searchError.value = res.error;
    } else {
      searchResults.value = {
        tracks: Array.isArray(res?.tracks) ? res.tracks : [],
        playlists: Array.isArray(res?.playlists) ? res.playlists : [],
      };
    }
  } catch (err) {
    searchError.value = err instanceof Error ? err.message : String(err);
  } finally {
    searchLoading.value = false;
  }
}

function onSearchInput() {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 350);
}

function clearSearch() {
  searchQuery.value = '';
  searchResults.value = { tracks: [], playlists: [] };
  searchError.value = '';
}

async function loadQueue() {
  const api = window.electronAPI?.spotify;
  if (!api || typeof api.getQueue !== 'function') return;
  queueLoading.value = true;
  queueError.value = '';
  try {
    const res = await api.getQueue();
    if (res?.error) {
      queueError.value = res.error;
    } else {
      queueData.value = {
        currentlyPlaying: res?.currentlyPlaying || null,
        queue: Array.isArray(res?.queue) ? res.queue : [],
      };
    }
  } catch (err) {
    queueError.value = err instanceof Error ? err.message : String(err);
  } finally {
    queueLoading.value = false;
  }
}

function switchTab(tab) {
  activeTab.value = tab;
  if (tab === 'playlists') {
    loadPlaylists();
  } else if (tab === 'queue') {
    loadQueue();
  }
}

function openPlaylistFromSearch(pl) {
  activeTab.value = 'playlists';
  openPlaylist(pl);
}

function onDeviceSelect(event) {
  const deviceId = event.target.value;
  if (deviceId) {
    sendCommand('transfer', { deviceId, play: true });
  }
}

async function copyRedirectUri() {
  try {
    await navigator.clipboard.writeText(state.value.redirectUri);
    copied.value = true;
    setTimeout(() => {
      copied.value = false;
    }, 1500);
  } catch {
    // ignore clipboard errors
  }
}

function onSeekInput(event) {
  isSeeking.value = true;
  localProgressMs.value = Number(event.target.value);
}

function onSeekCommit(event) {
  const target = Number(event.target.value);
  localProgressMs.value = target;
  isSeeking.value = false;
  if (jamState.value.joined) {
    jamAction('seek', { positionMs: target });
  } else {
    sendCommand('seek', { positionMs: target });
  }
}

function handleTogglePlay() {
  if (jamState.value.connected && jamState.value.joined) {
    if (
      !jamCurrentTrack.value &&
      jamQueue.value.length === 0 &&
      playback.value &&
      (playback.value.trackUri || playback.value.trackId)
    ) {
      const plain = toPlainTrack({
        id: playback.value.trackId,
        uri:
          playback.value.trackUri ||
          (playback.value.trackId ? `spotify:track:${playback.value.trackId}` : ''),
        name: playback.value.trackName,
        artists: playback.value.artists,
        albumName: playback.value.albumName,
        albumArt: playback.value.albumArt,
        durationMs: playback.value.durationMs,
      });
      if (plain) {
        jamAction('play-now', {
          track: plain,
          positionMs: Math.max(0, Math.round(Number(localProgressMs.value || 0))),
        });
        return;
      }
    }
    jamAction('toggle');
  } else {
    sendCommand('toggle');
  }
}

function handleSkipNext() {
  if (jamState.value.joined) {
    jamAction('next');
  } else {
    sendCommand('next');
  }
}

function applyVolumePercent(percent, immediate = false) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  volumeDraft.value = clamped;
  volumeLockUntil = Date.now() + 1800;
  if (clamped > 0) {
    lastNonZeroVolume.value = clamped;
  }

  if (isBuiltInActive.value && sdkPlayer && typeof sdkPlayer.setVolume === 'function') {
    sdkPlayer.setVolume(clamped / 100).catch(() => {});
    return;
  }

  if (volumeTimeout) {
    clearTimeout(volumeTimeout);
    volumeTimeout = null;
  }
  if (immediate) {
    sendCommand('volume', { percent: clamped });
  } else {
    volumeTimeout = setTimeout(() => {
      volumeTimeout = null;
      sendCommand('volume', { percent: clamped });
    }, 200);
  }
}

function onVolumeInput(event) {
  isAdjustingVolume.value = true;
  applyVolumePercent(event.target.value, false);
}

function onVolumeCommit(event) {
  isAdjustingVolume.value = false;
  applyVolumePercent(event.target.value, true);
}

function toggleMute() {
  isAdjustingVolume.value = false;
  if (volumeDraft.value > 0) {
    applyVolumePercent(0, true);
  } else {
    applyVolumePercent(lastNonZeroVolume.value || 70, true);
  }
}
</script>

<template>
  <div class="spotify-panel">
    <div
      class="panel-grip"
      :class="{ dragging: isDragging }"
      title="Drag to resize · Double-click to reset"
      @pointerdown="onGripPointerDown"
      @dblclick="onGripDoubleClick"
    >
      <span class="grip-pill"></span>
      <div class="grip-nudges">
        <button
          class="nudge-btn"
          title="Move divider up"
          @pointerdown.stop
          @click.stop="nudgePanel(-60)"
        >
          ▲
        </button>
        <button
          class="nudge-btn"
          title="Move divider down"
          @pointerdown.stop
          @click.stop="nudgePanel(60)"
        >
          ▼
        </button>
      </div>
    </div>

    <header class="panel-header">
      <div class="header-left">
        <span class="spotify-dot" :class="{ live: state.connected }"></span>
        <span v-if="!state.connected" class="header-title">SPOTIFY</span>

        <nav v-else class="tab-bar" aria-label="Spotify library">
          <button
            class="tab-btn"
            :class="{ active: activeTab === 'playlists' }"
            @click="switchTab('playlists')"
          >
            Playlists
          </button>
          <button
            class="tab-btn"
            :class="{ active: activeTab === 'search' }"
            @click="switchTab('search')"
          >
            Search
          </button>
          <button
            class="tab-btn"
            :class="{ active: activeTab === 'queue' }"
            @click="switchTab('queue')"
          >
            Queue
          </button>
          <button
            class="tab-btn jam-tab"
            :class="{ active: activeTab === 'jam' }"
            @click="switchTab('jam')"
          >
            <span v-if="jamState.joined" class="jam-tab-dot"></span>
            Jam
            <span v-if="jamJoinedCount > 0" class="jam-count">{{ jamJoinedCount }}</span>
          </button>
        </nav>
      </div>

      <div class="header-right">
        <select
          v-if="state.connected && hasMultipleDevices"
          class="device-select"
          :value="playback?.deviceId || ''"
          title="Switch active Spotify device"
          @change="onDeviceSelect"
        >
          <option v-if="!playback?.deviceId" value="" disabled>Device…</option>
          <option
            v-for="device in state.devices"
            :key="device.id"
            :value="device.id"
          >
            {{ device.name }}
          </option>
        </select>
        <span
          v-else-if="state.connected && playback?.deviceName"
          class="device-badge"
        >
          {{ playback.deviceName }}
        </span>
        <span
          v-else-if="state.connected && sdkStatus === 'ready'"
          class="device-badge"
          title="Built-in Spotify player is ready"
        >
          Built-in Player
        </span>

        <button
          v-if="state.connected"
          class="ghost-btn"
          title="Refresh"
          @click="activeTab === 'playlists' && !selectedPlaylist ? loadPlaylists(true) : activeTab === 'queue' ? loadQueue() : sendCommand('refresh')"
        >
          ↻
        </button>
        <button
          v-if="state.connected"
          class="ghost-btn danger"
          @click="handleDisconnect"
        >
          Sign Out
        </button>
      </div>
    </header>

    <!-- Disconnected / Sign-In View -->
    <div v-if="!state.connected" class="setup-wrap">
      <div class="setup-card">
        <template v-if="state.hasDefaultClientId && !showCustomClientId">
          <div class="signin-row">
            <div class="signin-copy">
              <div class="setup-heading">Sign in with Spotify</div>
              <div class="setup-desc">
                Browse playlists, search, queue, and play audio directly in defaultstack.
              </div>
            </div>
            <button
              class="connect-btn"
              :disabled="state.connecting"
              @click="handleConnect"
            >
              {{ state.connecting ? 'Waiting…' : 'Sign in with Spotify' }}
            </button>
          </div>
          <button class="link-btn" @click="showCustomClientId = true">
            Use custom Client ID
          </button>
        </template>

        <template v-else>
          <div class="compact-row">
            <input
              v-model="clientIdInput"
              type="text"
              class="text-input mono"
              placeholder="Spotify Developer Client ID"
              autocomplete="off"
              @keyup.enter="handleConnect"
            />
            <button
              class="connect-btn"
              :disabled="state.connecting || !clientIdInput.trim()"
              @click="handleConnect"
            >
              {{ state.connecting ? 'Waiting…' : 'Sign in' }}
            </button>
          </div>

          <div class="compact-row">
            <span class="row-label">Redirect</span>
            <input
              type="text"
              class="text-input mono readonly"
              :value="state.redirectUri"
              readonly
            />
            <button class="copy-btn" @click="copyRedirectUri">
              {{ copied ? 'Copied' : 'Copy' }}
            </button>
          </div>

          <button
            v-if="state.hasDefaultClientId"
            class="link-btn"
            @click="showCustomClientId = false"
          >
            Use default app
          </button>
        </template>

        <div v-if="state.error" class="error-banner">{{ state.error }}</div>
      </div>
    </div>

    <!-- Connected 2-Column Layout: Left Library/Tabs, Right Always-Visible Player -->
    <div v-else class="connected-body">
      <div v-if="state.needsReauth" class="reauth-banner">
        <span>Grant built-in player, playlist &amp; library access to play audio directly in defaultstack.</span>
        <button
          class="reauth-btn"
          :disabled="state.connecting"
          @click="handleConnect"
        >
          {{ state.connecting ? 'Waiting…' : 'Re-authorize' }}
        </button>
      </div>

      <div v-if="sdkError" class="error-banner compact">{{ sdkError }}</div>

      <div
        v-if="state.error"
        class="error-banner compact"
        :class="{ 'error-with-action': state.noActiveDevice }"
      >
        <span>{{ state.error }}</span>
        <button
          v-if="state.noActiveDevice"
          class="connect-btn sm"
          :disabled="state.launching"
          @click="handleLaunch"
        >
          {{ state.launching ? 'Launching…' : 'Launch Spotify' }}
        </button>
      </div>

      <div class="split-body">
        <!-- LEFT: Playlists / Search / Queue -->
        <section class="left-pane">
          <!-- Playlists -->
          <div v-if="activeTab === 'playlists'" class="list-view">
            <template v-if="selectedPlaylist">
              <div class="sub-header">
                <button class="ghost-btn" @click="backToPlaylists">←</button>
                <span class="sub-title" :title="selectedPlaylist.name">
                  {{ selectedPlaylist.name }}
                </span>
                <button
                  class="connect-btn sm"
                  @click="playPlaylistAll(selectedPlaylist)"
                >
                  ▶ Play
                </button>
              </div>

              <div v-if="tracksLoading" class="list-status">Loading tracks…</div>
              <div v-else-if="tracksForbidden" class="forbidden-card">
                <div class="forbidden-text">{{ tracksError }}</div>
                <button
                  v-if="selectedPlaylist && selectedPlaylist.uri"
                  class="connect-btn sm"
                  @click="playPlaylistAll(selectedPlaylist)"
                >
                  ▶ Play Playlist
                </button>
              </div>
              <div v-else-if="tracksError" class="error-banner compact">{{ tracksError }}</div>
              <div v-else-if="playlistTracks.length === 0" class="list-status">
                No tracks found.
              </div>
              <div v-else class="scroll-list">
                <div
                  v-for="track in playlistTracks"
                  :key="`${track.id}-${track.uri}`"
                  class="list-row"
                  @click="playTrackFromPlaylist(track)"
                >
                  <img v-if="track.albumArt" :src="track.albumArt" class="row-art" alt="" />
                  <div v-else class="row-art placeholder">♪</div>
                  <div class="row-meta">
                    <div class="row-title">{{ track.name }}</div>
                    <div class="row-sub">{{ track.artists }}</div>
                  </div>
                  <span class="row-dur mono">{{ formatMs(track.durationMs) }}</span>
                  <button
                    class="mini-action"
                    title="Add to queue"
                    @click.stop="addToQueue(track)"
                  >
                    {{ queuedUris[track.uri] ? '✓' : '+Q' }}
                  </button>
                  <button
                    v-if="jamState.connected && jamState.joined"
                    class="mini-action jam-add"
                    title="Add to Jam queue"
                    @click.stop="addToJamQueue(track)"
                  >
                    {{ jamAddedUris[track.uri] ? '✓' : '+Jam' }}
                  </button>
                </div>
              </div>
            </template>

            <template v-else>
              <div v-if="playlistsLoading" class="list-status">Loading playlists…</div>
              <div v-else-if="playlistsError" class="error-banner compact">
                {{ playlistsError }}
              </div>
              <div v-else class="scroll-list">
                <div
                  class="list-row liked-row"
                  @click="openPlaylist({ id: '__liked__', name: 'Liked Songs', uri: '' })"
                >
                  <div class="row-art liked-art">♥</div>
                  <div class="row-meta">
                    <div class="row-title">Liked Songs</div>
                    <div class="row-sub">Saved tracks</div>
                  </div>
                </div>

                <div
                  v-for="pl in playlists"
                  :key="pl.id"
                  class="list-row"
                  @click="openPlaylist(pl)"
                >
                  <img v-if="pl.image" :src="pl.image" class="row-art" alt="" />
                  <div v-else class="row-art placeholder">♫</div>
                  <div class="row-meta">
                    <div class="row-title">{{ pl.name }}</div>
                    <div class="row-sub">{{ pl.trackCount }} tracks</div>
                  </div>
                  <button
                    class="mini-play"
                    title="Play playlist"
                    @click.stop="jamState.connected && jamState.joined ? openPlaylist(pl) : sendCommand('play-context', { contextUri: pl.uri })"
                  >
                    ▶
                  </button>
                </div>
              </div>
            </template>
          </div>

          <!-- Search -->
          <div v-else-if="activeTab === 'search'" class="list-view">
            <div class="sub-header">
              <input
                v-model="searchQuery"
                type="text"
                class="text-input search-input"
                placeholder="Search tracks or playlists…"
                @input="onSearchInput"
                @keyup.enter="runSearch"
              />
              <button v-if="searchQuery" class="ghost-btn" @click="clearSearch">✕</button>
            </div>

            <div v-if="searchLoading" class="list-status">Searching…</div>
            <div v-else-if="searchError" class="error-banner compact">{{ searchError }}</div>
            <div
              v-else-if="searchQuery && searchResults.tracks.length === 0 && searchResults.playlists.length === 0"
              class="list-status"
            >
              No matches found.
            </div>
            <div v-else-if="!searchQuery" class="list-status">
              Type a song, artist, or playlist name.
            </div>
            <div v-else class="scroll-list">
              <template v-if="searchResults.tracks.length > 0">
                <div class="group-label">Tracks</div>
                <div
                  v-for="track in searchResults.tracks"
                  :key="`st-${track.id}-${track.uri}`"
                  class="list-row"
                  @click="playTrack(track)"
                >
                  <img v-if="track.albumArt" :src="track.albumArt" class="row-art" alt="" />
                  <div v-else class="row-art placeholder">♪</div>
                  <div class="row-meta">
                    <div class="row-title">{{ track.name }}</div>
                    <div class="row-sub">{{ track.artists }}</div>
                  </div>
                  <button
                    class="mini-action"
                    title="Add to queue"
                    @click.stop="addToQueue(track)"
                  >
                    {{ queuedUris[track.uri] ? '✓' : '+Q' }}
                  </button>
                  <button
                    v-if="jamState.connected && jamState.joined"
                    class="mini-action jam-add"
                    title="Add to Jam queue"
                    @click.stop="addToJamQueue(track)"
                  >
                    {{ jamAddedUris[track.uri] ? '✓' : '+Jam' }}
                  </button>
                </div>
              </template>

              <template v-if="searchResults.playlists.length > 0">
                <div class="group-label">Playlists</div>
                <div
                  v-for="pl in searchResults.playlists"
                  :key="`sp-${pl.id}`"
                  class="list-row"
                  @click="openPlaylistFromSearch(pl)"
                >
                  <img v-if="pl.image" :src="pl.image" class="row-art" alt="" />
                  <div v-else class="row-art placeholder">♫</div>
                  <div class="row-meta">
                    <div class="row-title">{{ pl.name }}</div>
                    <div class="row-sub">{{ pl.trackCount }} tracks</div>
                  </div>
                  <button
                    class="mini-play"
                    title="Play playlist"
                    @click.stop="jamState.connected && jamState.joined ? openPlaylistFromSearch(pl) : sendCommand('play-context', { contextUri: pl.uri })"
                  >
                    ▶
                  </button>
                </div>
              </template>
            </div>
          </div>

          <!-- Queue -->
          <div v-else-if="activeTab === 'queue'" class="list-view">
            <div v-if="queueLoading" class="list-status">Loading queue…</div>
            <div v-else-if="queueError" class="error-banner compact">{{ queueError }}</div>
            <div
              v-else-if="!queueData.currentlyPlaying && queueData.queue.length === 0"
              class="list-status"
            >
              Queue is empty.
            </div>
            <div v-else class="scroll-list">
              <template v-if="queueData.currentlyPlaying">
                <div class="group-label">Now Playing</div>
                <div class="list-row now-row">
                  <img
                    v-if="queueData.currentlyPlaying.albumArt"
                    :src="queueData.currentlyPlaying.albumArt"
                    class="row-art"
                    alt=""
                  />
                  <div v-else class="row-art placeholder">♪</div>
                  <div class="row-meta">
                    <div class="row-title">{{ queueData.currentlyPlaying.name }}</div>
                    <div class="row-sub">{{ queueData.currentlyPlaying.artists }}</div>
                  </div>
                  <button
                    v-if="jamState.connected && jamState.joined"
                    class="mini-action jam-add"
                    title="Add to Jam queue"
                    @click.stop="addToJamQueue(queueData.currentlyPlaying)"
                  >
                    {{ jamAddedUris[queueData.currentlyPlaying.uri] ? '✓' : '+Jam' }}
                  </button>
                </div>
              </template>

              <template v-if="queueData.queue.length > 0">
                <div class="group-label">Up Next</div>
                <div
                  v-for="(track, idx) in queueData.queue"
                  :key="`q-${idx}-${track.uri}`"
                  class="list-row"
                  :class="{ 'user-queued': track.userAdded }"
                  @click="playTrack(track)"
                >
                  <span class="q-idx mono">{{ idx + 1 }}</span>
                  <div class="row-meta">
                    <div class="row-title">{{ track.name }}</div>
                    <div class="row-sub">{{ track.artists }}</div>
                  </div>
                  <span v-if="track.userAdded" class="queued-badge">Queued</span>
                  <span class="row-dur mono">{{ formatMs(track.durationMs) }}</span>
                  <button
                    v-if="jamState.connected && jamState.joined"
                    class="mini-action jam-add"
                    title="Add to Jam queue"
                    @click.stop="addToJamQueue(track)"
                  >
                    {{ jamAddedUris[track.uri] ? '✓' : '+Jam' }}
                  </button>
                </div>
              </template>
            </div>
          </div>

          <!-- Jam -->
          <div v-else class="list-view">
            <div class="jam-header">
              <span
                class="jam-status-pill"
                :class="{ live: jamState.connected }"
              >
                {{
                  jamState.connected
                    ? jamState.joined
                      ? 'Synced'
                      : 'Live'
                    : jamState.connecting
                      ? 'Connecting…'
                      : 'Offline'
                }}
              </span>
              <span v-if="jamState.connected && jamState.members.length > 0" class="jam-members" :title="jamState.members.map((m) => m.name).join(', ')">
                {{ jamJoinedCount }}/{{ jamState.members.length }} joined
              </span>
              <div class="jam-header-actions">
                <button
                  class="ghost-btn"
                  title="Jam display name & reconnect"
                  @click="showJamSettings = !showJamSettings"
                >
                  ⚙
                </button>
                <button
                  class="connect-btn sm"
                  :class="{ 'leave-btn': jamState.joined }"
                  :disabled="!jamState.connected"
                  @click="toggleJoinJam"
                >
                  {{ jamState.joined ? 'Leave Jam' : 'Join Jam' }}
                </button>
              </div>
            </div>

            <div v-if="jamState.error" class="error-banner compact">{{ jamState.error }}</div>

            <!-- Inline Jam settings form (single shared room) -->
            <div v-if="showJamSettings" class="jam-config-card">
              <div class="jam-room-label">Room: <span class="mono">defaultstack-jam</span></div>
              <div class="compact-row">
                <input
                  v-model="jamForm.displayName"
                  type="text"
                  class="text-input"
                  placeholder="Your display name"
                />
                <button class="connect-btn sm" @click="saveJamSettings">
                  Save &amp; Reconnect
                </button>
              </div>
            </div>

            <div v-else class="scroll-list">
              <!-- Now in Jam preview (visible even before joining) -->
              <div class="group-label">Now in Jam</div>
              <div v-if="jamCurrentTrack" class="list-row now-row">
                <img
                  v-if="jamCurrentTrack.albumArt"
                  :src="jamCurrentTrack.albumArt"
                  class="row-art"
                  alt=""
                />
                <div v-else class="row-art placeholder">♪</div>
                <div class="row-meta">
                  <div class="row-title">{{ jamCurrentTrack.name }}</div>
                  <div class="row-sub">
                    {{ jamCurrentTrack.artists }}
                    <span v-if="jamCurrentTrack.addedBy"> · by {{ jamCurrentTrack.addedBy }}</span>
                  </div>
                </div>
                <span class="row-dur mono">
                  {{ formatMs(jamLivePositionMs) }}
                </span>
                <span class="jam-state-tag">
                  {{ jamRoom?.isPlaying ? 'Playing' : 'Paused' }}
                </span>
              </div>
              <div v-else class="jam-empty-note">
                <template v-if="jamState.joined">
                  Nothing playing yet — add a song with <strong>+Jam</strong> from Playlists, Search, or Queue.
                </template>
                <template v-else>
                  Nothing playing yet — click <strong>Join Jam</strong> to add songs and listen together.
                </template>
              </div>

              <!-- Shared Queue -->
              <div class="jam-queue-head">
                <span class="group-label">Shared Queue ({{ jamQueue.length }})</span>
                <button
                  v-if="jamState.joined && jamQueue.length > 0"
                  class="link-btn"
                  @click="jamAction('queue-clear')"
                >
                  Clear
                </button>
              </div>

              <div v-if="jamQueue.length === 0" class="jam-empty-note">
                Shared queue is empty.
              </div>
              <div
                v-for="(track, idx) in jamQueue"
                :key="track.queueId || `jq-${idx}-${track.uri}`"
                class="list-row"
              >
                <span class="q-idx mono">{{ idx + 1 }}</span>
                <div class="row-meta">
                  <div class="row-title">{{ track.name }}</div>
                  <div class="row-sub">
                    {{ track.artists }}
                    <span v-if="track.addedBy"> · by {{ track.addedBy }}</span>
                  </div>
                </div>
                <template v-if="jamState.joined">
                  <button
                    class="mini-action"
                    title="Move up"
                    :disabled="idx === 0"
                    @click.stop="jamAction('queue-move', { queueId: track.queueId, direction: 'up' })"
                  >
                    ↑
                  </button>
                  <button
                    class="mini-action"
                    title="Move down"
                    :disabled="idx === jamQueue.length - 1"
                    @click.stop="jamAction('queue-move', { queueId: track.queueId, direction: 'down' })"
                  >
                    ↓
                  </button>
                  <button
                    class="mini-action remove"
                    title="Remove from Jam queue"
                    @click.stop="jamAction('queue-remove', { queueId: track.queueId })"
                  >
                    ✕
                  </button>
                </template>
              </div>
            </div>
          </div>
        </section>

        <!-- RIGHT: Always-Visible Player -->
        <section class="right-pane">
          <div v-if="hasTrack" class="player-card" :class="{ 'jam-synced': jamState.joined }">
            <div v-if="jamState.joined" class="jam-sync-badge">
              <span class="jam-tab-dot"></span>
              JAM SYNC · Play / Pause / Skip / Seek affect everyone
            </div>
            <div class="track-row">
              <div class="art-box">
                <img
                  v-if="playback.albumArt"
                  :src="playback.albumArt"
                  :alt="playback.albumName || playback.trackName"
                  class="album-art"
                />
                <div v-else class="art-placeholder">♪</div>
              </div>

              <div class="track-meta">
                <div class="track-title-row">
                  <div class="track-name" :title="playback.trackName">
                    {{ playback.trackName }}
                  </div>
                  <button
                    v-if="playback.trackId"
                    class="like-btn"
                    :class="{ liked: playback.isLiked }"
                    :title="playback.isLiked ? 'Remove from Liked Songs' : 'Save to Liked Songs'"
                    @click="sendCommand('toggle-like', { trackId: playback.trackId, liked: playback.isLiked })"
                  >
                    {{ playback.isLiked ? '♥' : '♡' }}
                  </button>
                </div>
                <div class="track-artist" :title="playback.artists">
                  {{ playback.artists }}
                </div>
                <div v-if="playback.albumName" class="track-album" :title="playback.albumName">
                  {{ playback.albumName }}
                </div>
              </div>
            </div>

            <div class="progress-row">
              <span class="time-label mono">{{ formatMs(localProgressMs) }}</span>
              <input
                type="range"
                class="slider progress-slider"
                min="0"
                :max="Math.max(1, playback.durationMs)"
                :value="localProgressMs"
                @input="onSeekInput"
                @change="onSeekCommit"
              />
              <span class="time-label mono">{{ formatMs(playback.durationMs) }}</span>
            </div>

            <div class="controls-row">
              <div class="transport">
                <button
                  class="icon-btn"
                  :class="{ active: playback.shuffleState }"
                  title="Toggle shuffle"
                  @click="sendCommand('shuffle')"
                >
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="16 3 21 3 21 8" />
                    <line x1="4" y1="20" x2="21" y2="3" />
                    <polyline points="21 16 21 21 16 21" />
                    <line x1="15" y1="15" x2="21" y2="21" />
                    <line x1="4" y1="4" x2="9" y2="9" />
                  </svg>
                </button>

                <button class="icon-btn" title="Previous" @click="sendCommand('previous')">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                    <path d="M6 6h2v12H6zm3.5 6l8.5 6V6z" />
                  </svg>
                </button>

                <button
                  class="play-btn"
                  :title="playback.isPlaying ? 'Pause' : 'Play'"
                  @click="handleTogglePlay"
                >
                  <svg v-if="playback.isPlaying" viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                    <path d="M6 5h4v14H6zm8 0h4v14h-4z" />
                  </svg>
                  <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                </button>

                <button class="icon-btn" title="Next" @click="handleSkipNext">
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
                    <path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z" />
                  </svg>
                </button>

                <button
                  class="icon-btn"
                  :class="{ active: playback.repeatState !== 'off' }"
                  :title="repeatTitle"
                  @click="sendCommand('repeat')"
                >
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="17 1 21 5 17 9" />
                    <path d="M3 11V9a4 4 0 0 1 4-4h14" />
                    <polyline points="7 23 3 19 7 15" />
                    <path d="M21 13v2a4 4 0 0 1-4 4H3" />
                  </svg>
                  <span v-if="playback.repeatState === 'track'" class="repeat-one">1</span>
                </button>
              </div>
            </div>

            <div v-if="showVolume" class="volume-row">
              <button
                class="mute-btn"
                :title="volumeDraft === 0 ? 'Unmute' : 'Mute'"
                @click="toggleMute"
              >
                <svg v-if="volumeDraft === 0" viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                  <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z" />
                </svg>
                <svg v-else viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                  <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02z" />
                </svg>
              </button>
              <input
                type="range"
                class="slider vol-slider"
                min="0"
                max="100"
                step="1"
                :value="volumeDraft"
                @input="onVolumeInput"
                @change="onVolumeCommit"
                @pointerup="onVolumeCommit"
              />
              <span class="vol-pct mono">{{ volumeDraft }}%</span>
            </div>
          </div>

          <div v-else class="idle-card">
            <div class="idle-title">
              <template v-if="sdkStatus === 'ready'">
                Built-in player ready — pick a song on the left.
              </template>
              <template v-else-if="sdkStatus === 'loading'">
                Starting built-in Spotify player…
              </template>
              <template v-else>
                Pick a track on the left or activate a device.
              </template>
            </div>
            <div v-if="state.devices.length > 0" class="device-pills">
              <button
                v-for="device in state.devices"
                :key="device.id"
                class="device-pill"
                @click="sendCommand('transfer', { deviceId: device.id, play: true })"
              >
                {{ device.name }}
              </button>
            </div>
            <button
              v-if="sdkStatus !== 'ready'"
              class="connect-btn sm"
              :disabled="state.launching"
              @click="handleLaunch"
            >
              {{ state.launching ? 'Launching…' : 'Launch Spotify' }}
            </button>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.spotify-panel {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg);
  padding: 17px 11px 7px;
  gap: 6px;
  border-top: 1px solid var(--border);
  overflow: hidden;
}

.panel-grip {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: ns-resize;
  z-index: 20;
  touch-action: none;
  user-select: none;
  transition: background 0.15s;
}

.panel-grip:hover,
.panel-grip.dragging {
  background: rgba(255, 255, 255, 0.05);
}

.grip-nudges {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  gap: 2px;
  opacity: 0;
  transition: opacity 0.15s;
}

.panel-grip:hover .grip-nudges,
.panel-grip.dragging .grip-nudges {
  opacity: 1;
}

.nudge-btn {
  border: none;
  background: transparent;
  color: var(--text-dim);
  font-size: 8px;
  line-height: 1;
  padding: 2px 4px;
  border-radius: 4px;
  cursor: pointer;
}

.nudge-btn:hover {
  background: rgba(255, 255, 255, 0.1);
  color: var(--text);
}

.grip-pill {
  width: 44px;
  height: 3px;
  border-radius: 999px;
  background: #333b4f;
  transition: background 0.15s, width 0.15s;
}

.panel-grip:hover .grip-pill,
.panel-grip.dragging .grip-pill {
  background: var(--spotify);
  width: 64px;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  gap: 6px;
}

.header-left,
.header-right {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.spotify-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-dim);
  flex-shrink: 0;
}

.spotify-dot.live {
  background: var(--spotify);
  box-shadow: 0 0 8px rgba(29, 185, 84, 0.55);
}

.header-title {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.1em;
  color: var(--text-muted);
}

.tab-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 2px;
}

.tab-btn {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, color 0.15s;
}

.tab-btn:hover {
  color: var(--text);
}

.tab-btn.active {
  background: var(--spotify);
  color: #07140b;
}

.device-badge {
  font-size: 9px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(29, 185, 84, 0.12);
  border: 1px solid rgba(29, 185, 84, 0.25);
  color: #86efac;
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.device-select {
  background: rgba(29, 185, 84, 0.12);
  border: 1px solid rgba(29, 185, 84, 0.3);
  color: #86efac;
  border-radius: 999px;
  padding: 1px 6px;
  font-size: 9px;
  max-width: 120px;
  outline: none;
  cursor: pointer;
}

.device-select option {
  background: var(--bg-elevated);
  color: var(--text);
}

.ghost-btn {
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  color: var(--text-muted);
  border-radius: 6px;
  padding: 3px 7px;
  font-size: 10px;
  cursor: pointer;
  white-space: nowrap;
}

.ghost-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.ghost-btn.danger:hover {
  border-color: rgba(239, 68, 68, 0.45);
  color: #fca5a5;
}

.setup-wrap {
  display: flex;
  flex-direction: column;
  justify-content: center;
  flex: 1;
  min-height: 0;
}

.connected-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  gap: 5px;
}

.split-body {
  display: grid;
  grid-template-columns: minmax(0, 1.12fr) minmax(0, 0.88fr);
  gap: 8px;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.left-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: rgba(22, 25, 34, 0.55);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 6px;
  overflow: hidden;
}

.right-pane {
  display: flex;
  flex-direction: column;
  justify-content: center;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
}

@media (max-width: 520px) {
  .split-body {
    grid-template-columns: 1fr;
    grid-template-rows: 1fr auto;
  }
}

.reauth-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 7px;
  background: rgba(245, 158, 11, 0.12);
  border: 1px solid rgba(245, 158, 11, 0.3);
  color: #fde68a;
  font-size: 10px;
  flex-shrink: 0;
}

.reauth-btn {
  flex-shrink: 0;
  background: var(--amber);
  color: #1c1304;
  border: none;
  border-radius: 999px;
  padding: 2px 9px;
  font-size: 10px;
  font-weight: 700;
  cursor: pointer;
}

.setup-card {
  background: linear-gradient(180deg, rgba(29, 185, 84, 0.08) 0%, var(--bg-elevated) 65%);
  border: 1px solid rgba(29, 185, 84, 0.25);
  border-radius: 10px;
  padding: 10px 14px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  max-width: 580px;
  width: 100%;
  margin: 0 auto;
}

.signin-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.signin-copy {
  min-width: 0;
}

.setup-heading {
  font-size: 13px;
  font-weight: 700;
  color: var(--text);
}

.setup-desc {
  font-size: 11px;
  color: var(--text-muted);
  margin-top: 2px;
}

.compact-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.row-label {
  font-size: 10px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-dim);
  flex-shrink: 0;
}

.text-input {
  flex: 1;
  min-width: 0;
  background: #0f1219;
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 5px 8px;
  font-size: 11px;
  color: var(--text);
  outline: none;
}

.text-input:focus {
  border-color: var(--spotify);
}

.text-input.readonly {
  color: var(--text-muted);
}

.copy-btn {
  flex-shrink: 0;
  background: var(--bg-hover);
  border: 1px solid var(--border);
  color: var(--text);
  border-radius: 7px;
  padding: 5px 9px;
  font-size: 11px;
  cursor: pointer;
}

.connect-btn {
  flex-shrink: 0;
  background: var(--spotify);
  color: #07140b;
  border: none;
  border-radius: 999px;
  padding: 6px 14px;
  font-size: 11px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
}

.connect-btn.sm {
  padding: 3px 9px;
  font-size: 10px;
}

.connect-btn:hover:not(:disabled) {
  filter: brightness(1.08);
}

.connect-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.link-btn {
  align-self: flex-start;
  background: none;
  border: none;
  padding: 0;
  color: var(--text-dim);
  font-size: 10px;
  cursor: pointer;
  text-decoration: underline;
}

.error-banner {
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.3);
  color: #fca5a5;
  border-radius: 7px;
  padding: 4px 8px;
  font-size: 10px;
  flex-shrink: 0;
}

.error-with-action {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

/* Right pane player card */
.player-card {
  background: linear-gradient(180deg, rgba(29, 185, 84, 0.09) 0%, var(--bg-elevated) 60%);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 9px 11px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  height: 100%;
  justify-content: center;
}

.track-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.art-box {
  width: 48px;
  height: 48px;
  border-radius: 7px;
  overflow: hidden;
  background: #10131a;
  border: 1px solid var(--border);
  flex-shrink: 0;
  display: grid;
  place-items: center;
}

.album-art {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.art-placeholder {
  font-size: 20px;
  color: var(--text-dim);
}

.track-meta {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

.track-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  min-width: 0;
}

.track-name {
  font-size: 12px;
  font-weight: 700;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.like-btn {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 13px;
  line-height: 1;
  padding: 1px 3px;
  cursor: pointer;
  flex-shrink: 0;
}

.like-btn:hover {
  color: var(--text);
}

.like-btn.liked {
  color: var(--spotify);
}

.track-artist {
  font-size: 11px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.track-album {
  font-size: 9px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.progress-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.time-label {
  font-size: 9px;
  color: var(--text-dim);
  min-width: 26px;
}

.slider {
  -webkit-appearance: none;
  appearance: none;
  height: 4px;
  border-radius: 999px;
  background: #2b3142;
  outline: none;
  cursor: pointer;
}

.slider::-webkit-slider-thumb {
  -webkit-appearance: none;
  appearance: none;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: var(--text);
  border: 1px solid #0e1015;
  cursor: pointer;
}

.progress-slider {
  flex: 1;
}

.controls-row {
  display: flex;
  align-items: center;
  justify-content: center;
}

.transport {
  display: flex;
  align-items: center;
  gap: 6px;
}

.icon-btn {
  position: relative;
  width: 26px;
  height: 26px;
  border-radius: 50%;
  border: none;
  background: transparent;
  color: var(--text-muted);
  display: grid;
  place-items: center;
  cursor: pointer;
}

.icon-btn:hover {
  color: var(--text);
  background: rgba(255, 255, 255, 0.06);
}

.icon-btn.active {
  color: var(--spotify);
}

.repeat-one {
  position: absolute;
  font-size: 7px;
  font-weight: 800;
  bottom: 2px;
  right: 2px;
  color: var(--spotify);
}

.play-btn {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  border: none;
  background: var(--spotify);
  color: #07140b;
  display: grid;
  place-items: center;
  cursor: pointer;
}

.volume-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.mute-btn {
  border: none;
  background: transparent;
  color: var(--text-muted);
  padding: 2px;
  display: grid;
  place-items: center;
  cursor: pointer;
  flex-shrink: 0;
}

.mute-btn:hover {
  color: var(--text);
}

.vol-slider {
  flex: 1;
  min-width: 0;
}

.vol-pct {
  font-size: 9px;
  color: var(--text-dim);
  min-width: 28px;
  text-align: right;
  flex-shrink: 0;
}

.idle-card {
  background: var(--bg-elevated);
  border: 1px dashed var(--border);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 8px;
  height: 100%;
}

.idle-title {
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.4;
}

.device-pills {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 5px;
}

.device-pill {
  background: rgba(29, 185, 84, 0.12);
  border: 1px solid rgba(29, 185, 84, 0.3);
  color: #86efac;
  border-radius: 999px;
  padding: 2px 9px;
  font-size: 10px;
  cursor: pointer;
}

/* Left pane list views */
.list-view {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  gap: 5px;
  overflow: hidden;
}

.sub-header {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.sub-title {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  font-weight: 700;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.search-input {
  padding: 4px 8px;
}

.scroll-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding-right: 2px;
}

.group-label {
  font-size: 9px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-dim);
  padding: 2px 4px 1px;
}

.list-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 6px;
  border-radius: 7px;
  background: var(--bg-elevated);
  border: 1px solid transparent;
  cursor: pointer;
  min-width: 0;
}

.list-row:hover {
  background: var(--bg-hover);
  border-color: var(--border);
}

.list-row.now-row {
  border-color: rgba(29, 185, 84, 0.35);
  background: rgba(29, 185, 84, 0.08);
  cursor: default;
}

.list-row.user-queued {
  background: rgba(99, 102, 241, 0.16);
  border-color: rgba(129, 140, 248, 0.45);
}

.list-row.user-queued:hover {
  background: rgba(99, 102, 241, 0.24);
  border-color: rgba(129, 140, 248, 0.65);
}

.queued-badge {
  font-size: 8px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(129, 140, 248, 0.22);
  border: 1px solid rgba(129, 140, 248, 0.45);
  color: #c7d2fe;
  flex-shrink: 0;
}

.row-art {
  width: 26px;
  height: 26px;
  border-radius: 4px;
  object-fit: cover;
  flex-shrink: 0;
  background: #10131a;
  display: grid;
  place-items: center;
  font-size: 11px;
  color: var(--text-dim);
}

.liked-art {
  background: linear-gradient(135deg, #4f46e5, #1db954);
  color: #fff;
}

.row-meta {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.row-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row-sub {
  font-size: 9px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row-dur,
.q-idx {
  font-size: 9px;
  color: var(--text-dim);
  flex-shrink: 0;
}

.q-idx {
  width: 14px;
  text-align: center;
}

.mini-play {
  border: none;
  background: rgba(29, 185, 84, 0.16);
  color: #86efac;
  border-radius: 999px;
  width: 20px;
  height: 20px;
  font-size: 8px;
  display: grid;
  place-items: center;
  cursor: pointer;
  flex-shrink: 0;
}

.mini-play:hover {
  background: var(--spotify);
  color: #07140b;
}

.mini-action {
  border: 1px solid var(--border);
  background: #12151e;
  color: var(--text-muted);
  border-radius: 5px;
  padding: 2px 5px;
  font-size: 9px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

.mini-action:hover {
  border-color: var(--spotify);
  color: var(--text);
}

.list-status {
  flex: 1;
  display: grid;
  place-items: center;
  font-size: 11px;
  color: var(--text-dim);
  text-align: center;
  padding: 8px;
}

.forbidden-card {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  text-align: center;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--bg-elevated);
  border: 1px dashed var(--border);
}

.forbidden-text {
  font-size: 10px;
  line-height: 1.4;
  color: var(--text-muted);
}

.jam-tab {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.jam-tab-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--green);
  box-shadow: 0 0 6px rgba(34, 197, 94, 0.8);
  display: inline-block;
}

.jam-count {
  font-size: 9px;
  padding: 0 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.14);
}

.jam-add {
  border-color: rgba(29, 185, 84, 0.35);
  color: #86efac;
}

.jam-header {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.jam-header-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 4px;
}

.jam-status-pill {
  font-size: 9px;
  font-weight: 700;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  color: var(--text-dim);
}

.jam-status-pill.live {
  color: #86efac;
  background: rgba(29, 185, 84, 0.12);
  border-color: rgba(29, 185, 84, 0.35);
}

.jam-members {
  font-size: 9px;
  color: var(--text-dim);
  white-space: nowrap;
}

.leave-btn {
  background: rgba(239, 68, 68, 0.16);
  color: #fca5a5;
  border: 1px solid rgba(239, 68, 68, 0.4);
}

.jam-config-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px;
  border-radius: 8px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
}

.jam-room-label {
  font-size: 10px;
  color: var(--text-dim);
  padding: 0 2px;
}

.jam-queue-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-right: 4px;
}

.jam-empty-note {
  font-size: 10px;
  color: var(--text-dim);
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px dashed var(--border);
}

.jam-state-tag {
  font-size: 8px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(29, 185, 84, 0.14);
  color: #86efac;
  flex-shrink: 0;
}

.mini-action:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.mini-action.remove:hover {
  border-color: rgba(239, 68, 68, 0.5);
  color: #fca5a5;
}

.player-card.jam-synced {
  border-color: rgba(29, 185, 84, 0.4);
}

.jam-sync-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 9px;
  font-weight: 600;
  color: #86efac;
  background: rgba(29, 185, 84, 0.1);
  border: 1px solid rgba(29, 185, 84, 0.25);
  border-radius: 6px;
  padding: 2px 6px;
  align-self: flex-start;
}
</style>
