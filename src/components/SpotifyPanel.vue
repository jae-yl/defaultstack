<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';

// Top-level tab: 'spotify' (real open.spotify.com web player) | 'jam' (shared queue & sync)
const activeTab = ref('spotify');
const zoomFactor = ref(0.85);

// Spotify Web API state (used strictly for Jam)
const state = ref({
  mode: 'webapi',
  connected: false,
  connecting: false,
  needsReauth: false,
  hasDefaultClientId: false,
  clientId: '',
  redirectUri: 'http://127.0.0.1:43821/callback',
  storageEncrypted: false,
  playback: null,
  devices: [],
  noActiveDevice: false,
  error: '',
});

const clientIdInput = ref('');
const showCustomClientId = ref(false);
const copied = ref(false);

// Jam state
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
const jamForm = ref({ displayName: '' });
const jamNowTick = ref(Date.now());
const isSeekingJam = ref(false);
const jamSeekDraftMs = ref(0);

// Jam song adder state (right column)
const adderMode = ref('search'); // 'search' | 'playlists'
const searchQuery = ref('');
const searchResults = ref([]);
const searchLoading = ref(false);
const searchError = ref('');
const addingCurrent = ref(false);
const addFeedback = ref('');
let searchTimer = null;

const playlists = ref([]);
const playlistsLoaded = ref(false);
const playlistsLoading = ref(false);
const playlistsError = ref('');
const selectedPlaylist = ref(null);
const playlistTracks = ref([]);
const tracksLoading = ref(false);
const tracksError = ref('');

// Brief confirmation feedback keyed by track URI
const jamAddedUris = ref({});

let unsubscribeSpotify = null;
let unsubscribeJam = null;
let tickTimer = null;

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
}

function applyJamState(next) {
  if (!next || typeof next !== 'object') return;
  jamState.value = {
    ...jamState.value,
    ...next,
    members: Array.isArray(next.members) ? next.members : [],
    config: next.config ? { ...next.config } : jamState.value.config,
  };
  if (!showJamSettings.value && next.config) {
    jamForm.value = { displayName: next.config.displayName || '' };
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
  return duration > 0
    ? Math.max(0, Math.min(duration, Math.round(pos)))
    : Math.max(0, Math.round(pos));
});

const displayedJamSeekMs = computed(() =>
  isSeekingJam.value ? jamSeekDraftMs.value : jamLivePositionMs.value
);

const zoomPercent = computed(() => Math.round(zoomFactor.value * 100));

function formatMs(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function extractTrackId(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  const uriMatch = raw.match(/^spotify:track:([a-zA-Z0-9]+)$/);
  if (uriMatch) return uriMatch[1];
  const urlMatch = raw.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/([a-zA-Z0-9]+)/i);
  if (urlMatch) return urlMatch[1];
  return '';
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

async function switchTab(tab) {
  const target = tab === 'jam' ? 'jam' : 'spotify';
  activeTab.value = target;
  await window.electronAPI?.spotify?.setTab?.(target);
}

async function webAction(action) {
  const res = await window.electronAPI?.spotify?.webAction?.(action);
  if (res && typeof res.zoomFactor === 'number') {
    zoomFactor.value = res.zoomFactor;
  }
}

async function handleConnectApi() {
  const api = window.electronAPI?.spotify;
  if (!api) return;
  const useInputs = !state.value.hasDefaultClientId || showCustomClientId.value;
  const id = useInputs
    ? clientIdInput.value.trim()
    : state.value.clientId || clientIdInput.value.trim();
  const next = await api.connect(id);
  applyState(next);
}

async function handleDisconnectApi() {
  const api = window.electronAPI?.spotify;
  if (!api) return;
  if (jamState.value.joined) {
    const jamNext = await window.electronAPI?.jam?.leave?.();
    applyJamState(jamNext);
  }
  const next = await api.disconnect();
  applyState(next);
  playlists.value = [];
  playlistsLoaded.value = false;
  selectedPlaylist.value = null;
  playlistTracks.value = [];
  searchResults.value = [];
  searchQuery.value = '';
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

async function saveJamSettings() {
  const api = window.electronAPI?.jam;
  if (!api) return;
  const next = await api.configure({ displayName: jamForm.value.displayName });
  applyJamState(next);
  showJamSettings.value = false;
}

async function toggleJoinJam() {
  const api = window.electronAPI?.jam;
  if (!api) return;
  if (jamState.value.joined) {
    const next = await api.leave();
    applyJamState(next);
    return;
  }
  if (!state.value.connected || state.value.needsReauth) {
    await switchTab('jam');
    return;
  }
  const next = await api.join();
  applyJamState(next);
}

async function jamAction(actionName, payload = {}) {
  const api = window.electronAPI?.jam;
  if (!api) return null;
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

function flashJamAdded(uri) {
  jamAddedUris.value = { ...jamAddedUris.value, [uri]: true };
  setTimeout(() => {
    const copy = { ...jamAddedUris.value };
    delete copy[uri];
    jamAddedUris.value = copy;
  }, 1200);
}

async function addToJamQueue(track) {
  const plain = toPlainTrack(track);
  if (!plain || !jamState.value.connected || !jamState.value.joined) return;
  const next = await jamAction('queue-add', { track: plain });
  if (next && !next.error) {
    flashJamAdded(plain.uri);
  }
}

async function playNowInJam(track) {
  const plain = toPlainTrack(track);
  if (!plain || !jamState.value.connected || !jamState.value.joined) return;
  await jamAction('play-now', { track: plain });
}

async function addCurrentlyPlayingToJam() {
  const api = window.electronAPI?.spotify;
  if (!api?.getCurrentTrack || !jamState.value.joined) return;
  addingCurrent.value = true;
  addFeedback.value = '';
  try {
    const pb = await api.getCurrentTrack();
    if (!pb || (!pb.trackUri && !pb.trackId)) {
      const msg = 'Nothing is playing in Spotify right now.';
      addFeedback.value = msg;
      setTimeout(() => {
        if (addFeedback.value === msg) addFeedback.value = '';
      }, 2500);
      return;
    }
    const uri =
      pb.trackUri || (pb.trackId ? `spotify:track:${pb.trackId}` : '');
    const track = toPlainTrack({
      id: pb.trackId,
      uri,
      name: pb.trackName,
      artists: pb.artists,
      albumName: pb.albumName,
      albumArt: pb.albumArt,
      durationMs: pb.durationMs,
    });
    if (!track) {
      const msg = 'Could not read current track.';
      addFeedback.value = msg;
      setTimeout(() => {
        if (addFeedback.value === msg) addFeedback.value = '';
      }, 2500);
      return;
    }
    await addToJamQueue(track);
    addFeedback.value = `Added "${track.name}"`;
    setTimeout(() => {
      if (addFeedback.value === `Added "${track.name}"`) {
        addFeedback.value = '';
      }
    }, 2000);
  } finally {
    addingCurrent.value = false;
  }
}

function onJamSeekInput(event) {
  isSeekingJam.value = true;
  jamSeekDraftMs.value = Number(event.target.value);
}

function onJamSeekCommit(event) {
  const target = Number(event.target.value);
  isSeekingJam.value = false;
  jamSeekDraftMs.value = target;
  if (jamState.value.joined) {
    jamAction('seek', { positionMs: target });
  }
}

async function runSearch() {
  const api = window.electronAPI?.spotify;
  if (!api) return;
  const q = searchQuery.value.trim();
  if (!q) {
    searchResults.value = [];
    searchError.value = '';
    return;
  }
  searchLoading.value = true;
  searchError.value = '';
  try {
    const trackId = extractTrackId(q);
    if (trackId && typeof api.getTrackById === 'function') {
      const res = await api.getTrackById(trackId);
      if (res?.error) {
        searchError.value = res.error;
        searchResults.value = [];
      } else {
        searchResults.value = res?.track ? [res.track] : [];
      }
      return;
    }
    const res = await api.search(q);
    if (res?.error) {
      searchError.value = res.error;
      searchResults.value = [];
    } else {
      searchResults.value = Array.isArray(res?.tracks) ? res.tracks : [];
    }
  } catch (err) {
    searchError.value = err instanceof Error ? err.message : String(err);
    searchResults.value = [];
  } finally {
    searchLoading.value = false;
  }
}

function onSearchInput() {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 600);
}

function clearSearch() {
  searchQuery.value = '';
  searchResults.value = [];
  searchError.value = '';
}

async function openPlaylistsMode() {
  adderMode.value = 'playlists';
  if (playlistsLoaded.value || playlistsLoading.value) return;
  const api = window.electronAPI?.spotify;
  if (!api?.getPlaylists) return;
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
  const api = window.electronAPI?.spotify;
  if (!api?.getPlaylistTracks) return;
  tracksLoading.value = true;
  try {
    const res = await api.getPlaylistTracks(pl.id);
    if (res?.error) {
      tracksError.value = res.error;
    } else {
      playlistTracks.value = Array.isArray(res?.tracks) ? res.tracks : [];
    }
  } catch (err) {
    tracksError.value = err instanceof Error ? err.message : String(err);
  } finally {
    tracksLoading.value = false;
  }
}

onMounted(async () => {
  const api = window.electronAPI?.spotify;
  if (api) {
    if (typeof api.onStateUpdate === 'function') {
      unsubscribeSpotify = api.onStateUpdate(applyState);
    }
    if (typeof api.getState === 'function') {
      try {
        applyState(await api.getState());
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
        applyJamState(await jamApi.getState());
      } catch {
        // ignore
      }
    }
  }

  tickTimer = setInterval(() => {
    jamNowTick.value = Date.now();
  }, 1000);
});

onUnmounted(() => {
  if (typeof unsubscribeSpotify === 'function') {
    unsubscribeSpotify();
    unsubscribeSpotify = null;
  }
  if (typeof unsubscribeJam === 'function') {
    unsubscribeJam();
    unsubscribeJam = null;
  }
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
  if (searchTimer) {
    clearTimeout(searchTimer);
    searchTimer = null;
  }
});
</script>

<template>
  <div class="spotify-shell" :class="{ 'bar-only': activeTab === 'spotify' }">
    <!-- Compact 30px top switcher bar -->
    <header class="top-bar">
      <div class="bar-left">
        <span class="spotify-dot" :class="{ live: activeTab === 'spotify' || jamState.joined }"></span>
        <nav class="tab-bar" aria-label="Spotify mode">
          <button
            class="tab-btn"
            :class="{ active: activeTab === 'spotify' }"
            @click="switchTab('spotify')"
          >
            Spotify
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

      <div class="bar-right">
        <template v-if="activeTab === 'spotify'">
          <button
            v-if="jamState.joined"
            class="quick-jam-btn"
            :class="{
              added: addFeedback.startsWith('Added '),
              error: addFeedback && !addFeedback.startsWith('Added '),
            }"
            :disabled="addingCurrent"
            :title="addFeedback || 'Add currently playing Spotify song to Jam queue'"
            @click="addCurrentlyPlayingToJam"
          >
            {{
              addingCurrent
                ? '…'
                : addFeedback.startsWith('Added ')
                  ? '✓ Added'
                  : addFeedback
                    ? 'Nothing playing'
                    : '+ Jam'
            }}
          </button>
          <button class="icon-chip" title="Back" @click="webAction('back')">←</button>
          <button class="icon-chip" title="Reload Spotify" @click="webAction('reload')">↻</button>
          <div class="zoom-group" title="Adjust Spotify zoom">
            <button class="icon-chip" title="Zoom out" @click="webAction('zoom-out')">−</button>
            <button class="zoom-label mono" title="Reset zoom" @click="webAction('zoom-reset')">
              {{ zoomPercent }}%
            </button>
            <button class="icon-chip" title="Zoom in" @click="webAction('zoom-in')">+</button>
          </div>
        </template>

        <template v-else>
          <span class="jam-status-pill" :class="{ live: jamState.connected }">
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
          <span
            v-if="jamState.connected && jamState.members.length > 0"
            class="jam-members"
            :title="jamState.members.map((m) => m.name).join(', ')"
          >
            {{ jamJoinedCount }}/{{ jamState.members.length }}
          </span>
          <button
            class="icon-chip"
            title="Jam display name & reconnect"
            @click="showJamSettings = !showJamSettings"
          >
            ⚙
          </button>
          <button
            v-if="state.connected"
            class="icon-chip danger"
            title="Sign out of Spotify API for Jam"
            @click="handleDisconnectApi"
          >
            Sign Out API
          </button>
        </template>

        <button
          class="join-btn"
          :class="{ leave: jamState.joined }"
          :disabled="!jamState.connected"
          :title="
            !jamState.connected
              ? 'Waiting for Jam server connection'
              : jamState.joined
                ? 'Leave Jam'
                : 'Join Jam'
          "
          @click="toggleJoinJam"
        >
          {{ jamState.joined ? 'Leave Jam' : 'Join Jam' }}
        </button>
      </div>
    </header>

    <!-- Jam Panel (shown only when Jam tab is active; open.spotify.com keeps playing in background) -->
    <div v-if="activeTab === 'jam'" class="jam-panel">
      <div v-if="jamState.error" class="error-banner">{{ jamState.error }}</div>
      <div v-if="state.error && state.connected" class="error-banner">{{ state.error }}</div>

      <!-- Display name settings -->
      <div v-if="showJamSettings" class="config-card">
        <div class="room-label">Room: <span class="mono">defaultstack-jam</span></div>
        <div class="compact-row">
          <input
            v-model="jamForm.displayName"
            type="text"
            class="text-input"
            placeholder="Your display name"
            @keyup.enter="saveJamSettings"
          />
          <button class="primary-btn" @click="saveJamSettings">Save &amp; Reconnect</button>
        </div>
      </div>

      <!-- Optional Spotify API connect card for Jam sync & search -->
      <div v-if="!state.connected || state.needsReauth" class="api-banner">
        <template v-if="state.hasDefaultClientId && !showCustomClientId">
          <div class="api-copy">
            <strong>Spotify API for Jam only:</strong> Connect once to join Jam sync or search songs. Normal Spotify playback uses zero API calls.
          </div>
          <div class="api-actions">
            <button
              class="primary-btn"
              :disabled="state.connecting"
              @click="handleConnectApi"
            >
              {{ state.connecting ? 'Waiting…' : state.needsReauth ? 'Re-authorize' : 'Connect for Jam' }}
            </button>
            <button class="link-btn" @click="showCustomClientId = true">Custom ID</button>
          </div>
        </template>
        <template v-else>
          <div class="compact-row">
            <input
              v-model="clientIdInput"
              type="text"
              class="text-input mono"
              placeholder="Spotify Developer Client ID"
              @keyup.enter="handleConnectApi"
            />
            <button
              class="primary-btn"
              :disabled="state.connecting || !clientIdInput.trim()"
              @click="handleConnectApi"
            >
              {{ state.connecting ? 'Waiting…' : 'Connect' }}
            </button>
          </div>
          <div class="compact-row">
            <span class="room-label">Redirect</span>
            <input type="text" class="text-input mono readonly" :value="state.redirectUri" readonly />
            <button class="ghost-btn" @click="copyRedirectUri">{{ copied ? 'Copied' : 'Copy' }}</button>
            <button v-if="state.hasDefaultClientId" class="link-btn" @click="showCustomClientId = false">
              Use default
            </button>
          </div>
        </template>
        <div v-if="state.error" class="error-text">{{ state.error }}</div>
      </div>

      <!-- 2-column Jam layout -->
      <div class="jam-split">
        <!-- LEFT: Now in Jam + Shared Queue (always viewable even without joining) -->
        <section class="jam-col">
          <div class="section-label">Now in Jam</div>
          <div v-if="jamCurrentTrack" class="now-card" :class="{ synced: jamState.joined }">
            <div class="now-top">
              <img
                v-if="jamCurrentTrack.albumArt"
                :src="jamCurrentTrack.albumArt"
                class="now-art"
                alt=""
              />
              <div v-else class="now-art placeholder">♪</div>
              <div class="row-meta">
                <div class="row-title" :title="jamCurrentTrack.name">{{ jamCurrentTrack.name }}</div>
                <div class="row-sub">
                  {{ jamCurrentTrack.artists }}
                  <span v-if="jamCurrentTrack.addedBy"> · by {{ jamCurrentTrack.addedBy }}</span>
                </div>
              </div>
              <span class="state-tag">{{ jamRoom?.isPlaying ? 'Playing' : 'Paused' }}</span>
            </div>

            <div class="seek-row">
              <span class="time mono">{{ formatMs(displayedJamSeekMs) }}</span>
              <input
                type="range"
                class="slider"
                min="0"
                :max="Math.max(1, jamCurrentTrack.durationMs || 1)"
                :value="displayedJamSeekMs"
                :disabled="!jamState.joined"
                @input="onJamSeekInput"
                @change="onJamSeekCommit"
              />
              <span class="time mono">{{ formatMs(jamCurrentTrack.durationMs) }}</span>
            </div>

            <div v-if="jamState.joined" class="now-controls">
              <button class="ctrl-btn primary" @click="jamAction('toggle')">
                {{ jamRoom?.isPlaying ? '⏸ Pause' : '▶ Play' }}
              </button>
              <button class="ctrl-btn" @click="jamAction('next')">⏭ Skip</button>
            </div>
          </div>
          <div v-else class="empty-box">
            <template v-if="jamState.joined">
              Nothing playing yet — add a song on the right or start playing in Spotify.
            </template>
            <template v-else>
              Nothing playing in the Jam right now.
            </template>
          </div>

          <div class="queue-head">
            <span class="section-label">Shared Queue ({{ jamQueue.length }})</span>
            <button
              v-if="jamState.joined && jamQueue.length > 0"
              class="link-btn"
              @click="jamAction('queue-clear')"
            >
              Clear
            </button>
          </div>

          <div v-if="jamQueue.length === 0" class="empty-box">Shared queue is empty.</div>
          <div v-else class="scroll-list">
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
                  class="mini-btn"
                  title="Move up"
                  :disabled="idx === 0"
                  @click.stop="jamAction('queue-move', { queueId: track.queueId, direction: 'up' })"
                >
                  ↑
                </button>
                <button
                  class="mini-btn"
                  title="Move down"
                  :disabled="idx === jamQueue.length - 1"
                  @click.stop="jamAction('queue-move', { queueId: track.queueId, direction: 'down' })"
                >
                  ↓
                </button>
                <button
                  class="mini-btn remove"
                  title="Remove"
                  @click.stop="jamAction('queue-remove', { queueId: track.queueId })"
                >
                  ✕
                </button>
              </template>
            </div>
          </div>
        </section>

        <!-- RIGHT: Add Songs to Jam -->
        <section class="jam-col">
          <template v-if="!jamState.joined || !state.connected || state.needsReauth">
            <div class="section-label">Add Songs</div>
            <div class="empty-box tall">
              <template v-if="!state.connected || state.needsReauth">
                Connect Spotify API above to join the Jam and add songs.
              </template>
              <template v-else>
                Click <strong>Join Jam</strong> to sync playback, add songs, or edit the shared queue.
              </template>
            </div>
          </template>

          <template v-else>
            <div class="adder-top">
              <button
                class="primary-btn full"
                :disabled="addingCurrent"
                @click="addCurrentlyPlayingToJam"
              >
                {{ addingCurrent ? 'Reading…' : '+ Add Currently Playing' }}
              </button>
              <span v-if="addFeedback" class="feedback-text">{{ addFeedback }}</span>
            </div>

            <div class="mode-tabs">
              <button
                class="mode-btn"
                :class="{ active: adderMode === 'search' }"
                @click="adderMode = 'search'"
              >
                Search / Link
              </button>
              <button
                class="mode-btn"
                :class="{ active: adderMode === 'playlists' }"
                @click="openPlaylistsMode"
              >
                My Playlists
              </button>
            </div>

            <!-- Search or paste Spotify track URL -->
            <template v-if="adderMode === 'search'">
              <div class="compact-row">
                <input
                  v-model="searchQuery"
                  type="text"
                  class="text-input"
                  placeholder="Search songs or paste Spotify track link…"
                  @input="onSearchInput"
                  @keyup.enter="runSearch"
                />
                <button v-if="searchQuery" class="icon-chip" @click="clearSearch">✕</button>
              </div>
              <div v-if="searchLoading" class="empty-box">Searching…</div>
              <div v-else-if="searchError" class="error-text">{{ searchError }}</div>
              <div v-else-if="!searchQuery" class="empty-box">
                Paste a Spotify link or type a song/artist name.
              </div>
              <div v-else-if="searchResults.length === 0" class="empty-box">No tracks found.</div>
              <div v-else class="scroll-list">
                <div
                  v-for="track in searchResults"
                  :key="`sr-${track.id}-${track.uri}`"
                  class="list-row"
                >
                  <img v-if="track.albumArt" :src="track.albumArt" class="row-art" alt="" />
                  <div v-else class="row-art placeholder">♪</div>
                  <div class="row-meta">
                    <div class="row-title">{{ track.name }}</div>
                    <div class="row-sub">{{ track.artists }}</div>
                  </div>
                  <button
                    class="mini-btn"
                    title="Play now in Jam"
                    @click.stop="playNowInJam(track)"
                  >
                    ▶
                  </button>
                  <button
                    class="mini-btn add"
                    title="Add to Jam queue"
                    @click.stop="addToJamQueue(track)"
                  >
                    {{ jamAddedUris[track.uri] ? '✓' : '+Jam' }}
                  </button>
                </div>
              </div>
            </template>

            <!-- Lazy-loaded cached playlists -->
            <template v-else>
              <template v-if="selectedPlaylist">
                <div class="compact-row">
                  <button class="icon-chip" @click="selectedPlaylist = null">←</button>
                  <span class="sub-title" :title="selectedPlaylist.name">{{ selectedPlaylist.name }}</span>
                </div>
                <div v-if="tracksLoading" class="empty-box">Loading tracks…</div>
                <div v-else-if="tracksError" class="error-text">{{ tracksError }}</div>
                <div v-else-if="playlistTracks.length === 0" class="empty-box">No tracks found.</div>
                <div v-else class="scroll-list">
                  <div
                    v-for="track in playlistTracks"
                    :key="`pt-${track.id}-${track.uri}`"
                    class="list-row"
                  >
                    <img v-if="track.albumArt" :src="track.albumArt" class="row-art" alt="" />
                    <div v-else class="row-art placeholder">♪</div>
                    <div class="row-meta">
                      <div class="row-title">{{ track.name }}</div>
                      <div class="row-sub">{{ track.artists }}</div>
                    </div>
                    <button
                      class="mini-btn"
                      title="Play now in Jam"
                      @click.stop="playNowInJam(track)"
                    >
                      ▶
                    </button>
                    <button
                      class="mini-btn add"
                      title="Add to Jam queue"
                      @click.stop="addToJamQueue(track)"
                    >
                      {{ jamAddedUris[track.uri] ? '✓' : '+Jam' }}
                    </button>
                  </div>
                </div>
              </template>
              <template v-else>
                <div v-if="playlistsLoading" class="empty-box">Loading playlists…</div>
                <div v-else-if="playlistsError" class="error-text">{{ playlistsError }}</div>
                <div v-else class="scroll-list">
                  <div
                    class="list-row clickable"
                    @click="openPlaylist({ id: '__liked__', name: 'Liked Songs' })"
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
                    class="list-row clickable"
                    @click="openPlaylist(pl)"
                  >
                    <img v-if="pl.image" :src="pl.image" class="row-art" alt="" />
                    <div v-else class="row-art placeholder">♫</div>
                    <div class="row-meta">
                      <div class="row-title">{{ pl.name }}</div>
                      <div class="row-sub">{{ pl.trackCount }} tracks</div>
                    </div>
                  </div>
                </div>
              </template>
            </template>
          </template>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.spotify-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg);
  color: var(--text);
  overflow: hidden;
}

.top-bar {
  height: 30px;
  min-height: 30px;
  padding: 0 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  background: #11141c;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.bar-left,
.bar-right {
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
  box-shadow: 0 0 8px rgba(29, 185, 84, 0.6);
}

.tab-bar {
  display: flex;
  align-items: center;
  gap: 2px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 1px;
}

.tab-btn {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 700;
  padding: 2px 9px;
  border-radius: 999px;
  cursor: pointer;
  white-space: nowrap;
}

.tab-btn:hover {
  color: var(--text);
}

.tab-btn.active {
  background: var(--spotify);
  color: #07140b;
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
  background: #22c55e;
  box-shadow: 0 0 6px rgba(34, 197, 94, 0.85);
}

.jam-count {
  font-size: 9px;
  padding: 0 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.16);
}

.icon-chip,
.zoom-label,
.ghost-btn {
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-muted);
  border-radius: 5px;
  padding: 2px 6px;
  font-size: 10px;
  line-height: 1.2;
  cursor: pointer;
  white-space: nowrap;
}

.icon-chip:hover,
.zoom-label:hover,
.ghost-btn:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.icon-chip.danger:hover {
  border-color: rgba(239, 68, 68, 0.5);
  color: #fca5a5;
}

.zoom-group {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.zoom-label {
  font-size: 9px;
  padding: 2px 5px;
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
}

.quick-jam-btn {
  border: 1px solid rgba(29, 185, 84, 0.55);
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 10px;
  font-weight: 700;
  background: rgba(29, 185, 84, 0.16);
  color: #86efac;
  cursor: pointer;
  white-space: nowrap;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
}

.quick-jam-btn:hover:not(:disabled) {
  background: rgba(29, 185, 84, 0.28);
  color: #e6fff0;
}

.quick-jam-btn.added {
  background: var(--spotify);
  border-color: var(--spotify);
  color: #07140b;
}

.quick-jam-btn.error {
  border-color: rgba(248, 113, 113, 0.55);
  background: rgba(248, 113, 113, 0.14);
  color: #fecaca;
}

.quick-jam-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.join-btn {
  border: none;
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 10px;
  font-weight: 700;
  background: var(--spotify);
  color: #07140b;
  cursor: pointer;
  white-space: nowrap;
}

.join-btn:hover:not(:disabled) {
  filter: brightness(1.08);
}

.join-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.join-btn.leave {
  background: rgba(239, 68, 68, 0.18);
  color: #fca5a5;
  border: 1px solid rgba(239, 68, 68, 0.45);
}

.jam-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 8px 10px;
  overflow: hidden;
}

.config-card,
.api-banner {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  flex-shrink: 0;
}

.api-banner {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  border-color: rgba(29, 185, 84, 0.3);
  background: rgba(29, 185, 84, 0.06);
}

.api-copy {
  font-size: 10px;
  color: var(--text-muted);
  flex: 1;
  min-width: 180px;
}

.api-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.room-label {
  font-size: 10px;
  color: var(--text-dim);
  white-space: nowrap;
}

.compact-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
}

.text-input {
  flex: 1;
  min-width: 0;
  background: #0d1017;
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 11px;
  color: var(--text);
  outline: none;
}

.text-input:focus {
  border-color: var(--spotify);
}

.text-input.readonly {
  color: var(--text-dim);
}

.primary-btn {
  border: none;
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 10px;
  font-weight: 700;
  background: var(--spotify);
  color: #07140b;
  cursor: pointer;
  white-space: nowrap;
}

.primary-btn.full {
  width: 100%;
  padding: 5px 10px;
}

.primary-btn:hover:not(:disabled) {
  filter: brightness(1.08);
}

.primary-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.link-btn {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 10px;
  text-decoration: underline;
  cursor: pointer;
  padding: 0 2px;
}

.link-btn:hover {
  color: var(--text);
}

.error-banner {
  font-size: 10px;
  color: #fca5a5;
  background: rgba(239, 68, 68, 0.12);
  border: 1px solid rgba(239, 68, 68, 0.35);
  border-radius: 6px;
  padding: 4px 8px;
  flex-shrink: 0;
}

.error-text {
  font-size: 10px;
  color: #fca5a5;
}

.feedback-text {
  font-size: 10px;
  color: #86efac;
}

.jam-split {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
  overflow: hidden;
}

.jam-col {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
  overflow: hidden;
}

.section-label {
  font-size: 9px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-dim);
}

.now-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 8px;
  border-radius: 8px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  flex-shrink: 0;
}

.now-card.synced {
  border-color: rgba(29, 185, 84, 0.45);
  background: rgba(29, 185, 84, 0.08);
}

.now-top {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.now-art {
  width: 34px;
  height: 34px;
  border-radius: 5px;
  object-fit: cover;
  flex-shrink: 0;
  background: #0d1017;
  display: grid;
  place-items: center;
  color: var(--text-dim);
}

.state-tag {
  font-size: 8px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 2px 6px;
  border-radius: 999px;
  background: rgba(29, 185, 84, 0.16);
  color: #86efac;
  flex-shrink: 0;
}

.seek-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.time {
  font-size: 9px;
  color: var(--text-dim);
  min-width: 28px;
  text-align: center;
}

.slider {
  flex: 1;
  accent-color: var(--spotify);
  cursor: pointer;
}

.slider:disabled {
  cursor: default;
  opacity: 0.65;
}

.now-controls {
  display: flex;
  align-items: center;
  gap: 6px;
}

.ctrl-btn {
  border: 1px solid var(--border);
  background: #12151e;
  color: var(--text);
  border-radius: 6px;
  padding: 3px 9px;
  font-size: 10px;
  font-weight: 600;
  cursor: pointer;
}

.ctrl-btn.primary {
  background: var(--spotify);
  border-color: var(--spotify);
  color: #07140b;
}

.queue-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.adder-top {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex-shrink: 0;
}

.mode-tabs {
  display: flex;
  gap: 4px;
  flex-shrink: 0;
}

.mode-btn {
  flex: 1;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-muted);
  border-radius: 6px;
  padding: 3px 6px;
  font-size: 10px;
  font-weight: 600;
  cursor: pointer;
}

.mode-btn.active {
  background: rgba(29, 185, 84, 0.16);
  border-color: rgba(29, 185, 84, 0.45);
  color: #86efac;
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

.list-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border-radius: 7px;
  background: var(--bg-elevated);
  border: 1px solid transparent;
  min-width: 0;
}

.list-row.clickable {
  cursor: pointer;
}

.list-row.clickable:hover {
  background: var(--bg-hover);
  border-color: var(--border);
}

.row-art {
  width: 24px;
  height: 24px;
  border-radius: 4px;
  object-fit: cover;
  flex-shrink: 0;
  background: #0d1017;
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

.sub-title {
  flex: 1;
  min-width: 0;
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.q-idx {
  width: 14px;
  font-size: 9px;
  color: var(--text-dim);
  text-align: center;
  flex-shrink: 0;
}

.mini-btn {
  border: 1px solid var(--border);
  background: #12151e;
  color: var(--text-muted);
  border-radius: 5px;
  padding: 2px 5px;
  font-size: 9px;
  font-weight: 700;
  cursor: pointer;
  flex-shrink: 0;
}

.mini-btn:hover:not(:disabled) {
  border-color: var(--spotify);
  color: var(--text);
}

.mini-btn.add {
  border-color: rgba(29, 185, 84, 0.35);
  color: #86efac;
}

.mini-btn.remove:hover:not(:disabled) {
  border-color: rgba(239, 68, 68, 0.5);
  color: #fca5a5;
}

.mini-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.empty-box {
  font-size: 10px;
  color: var(--text-dim);
  padding: 8px;
  border-radius: 7px;
  border: 1px dashed var(--border);
  text-align: center;
}

.empty-box.tall {
  flex: 1;
  display: grid;
  place-items: center;
}
</style>
