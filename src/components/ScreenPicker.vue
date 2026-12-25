<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';

const sources = ref([]);
const loading = ref(true);
const selectedId = ref('');
const audioRequested = ref(false);
const supportsSystemAudio = ref(false);
const shareAudio = ref(true);

const screens = computed(() =>
  sources.value.filter((s) => s && typeof s.id === 'string' && s.id.startsWith('screen:'))
);
const windows = computed(() =>
  sources.value.filter((s) => s && typeof s.id === 'string' && !s.id.startsWith('screen:'))
);

function selectSource(id) {
  selectedId.value = id;
}

function confirmShare(overrideId) {
  const sourceId = typeof overrideId === 'string' && overrideId ? overrideId : selectedId.value;
  if (!sourceId) return;
  window.electronAPI?.screenPicker?.select({
    sourceId,
    shareAudio: Boolean(supportsSystemAudio.value && audioRequested.value && shareAudio.value),
  });
}

function cancel() {
  window.electronAPI?.screenPicker?.cancel();
}

function onKeyDown(event) {
  if (event.key === 'Escape') {
    cancel();
  } else if (event.key === 'Enter' && selectedId.value) {
    confirmShare();
  }
}

onMounted(async () => {
  window.addEventListener('keydown', onKeyDown);
  try {
    const data = await window.electronAPI?.screenPicker?.getSources();
    sources.value = Array.isArray(data?.sources) ? data.sources : [];
    audioRequested.value = Boolean(data?.audioRequested);
    supportsSystemAudio.value = Boolean(data?.supportsSystemAudio);
    if (screens.value.length > 0) {
      selectedId.value = screens.value[0].id;
    } else if (sources.value.length > 0) {
      selectedId.value = sources.value[0].id;
    }
  } finally {
    loading.value = false;
  }
});

onUnmounted(() => {
  window.removeEventListener('keydown', onKeyDown);
});
</script>

<template>
  <div class="picker-root">
    <header class="picker-header">
      <div class="picker-title">Share Your Screen</div>
      <div class="picker-sub">Choose a screen or window to share with Discord</div>
    </header>

    <main class="picker-body">
      <div v-if="loading" class="picker-empty">Loading screens and windows…</div>
      <div v-else-if="sources.length === 0" class="picker-empty">
        No shareable screens or windows were found.
      </div>
      <template v-else>
        <section v-if="screens.length > 0" class="picker-section">
          <div class="section-label">Screens</div>
          <div class="source-grid">
            <button
              v-for="src in screens"
              :key="src.id"
              type="button"
              class="source-card"
              :class="{ selected: selectedId === src.id }"
              @click="selectSource(src.id)"
              @dblclick="confirmShare(src.id)"
            >
              <div class="thumb-wrap">
                <img v-if="src.thumbnail" :src="src.thumbnail" :alt="src.name" class="thumb" />
                <div v-else class="thumb-fallback">Screen</div>
              </div>
              <div class="source-meta">
                <img v-if="src.appIcon" :src="src.appIcon" alt="" class="source-icon" />
                <span class="source-name" :title="src.name">{{ src.name }}</span>
              </div>
            </button>
          </div>
        </section>

        <section v-if="windows.length > 0" class="picker-section">
          <div class="section-label">Windows</div>
          <div class="source-grid">
            <button
              v-for="src in windows"
              :key="src.id"
              type="button"
              class="source-card"
              :class="{ selected: selectedId === src.id }"
              @click="selectSource(src.id)"
              @dblclick="confirmShare(src.id)"
            >
              <div class="thumb-wrap">
                <img v-if="src.thumbnail" :src="src.thumbnail" :alt="src.name" class="thumb" />
                <div v-else class="thumb-fallback">Window</div>
              </div>
              <div class="source-meta">
                <img v-if="src.appIcon" :src="src.appIcon" alt="" class="source-icon" />
                <span class="source-name" :title="src.name">{{ src.name }}</span>
              </div>
            </button>
          </div>
        </section>
      </template>
    </main>

    <footer class="picker-footer">
      <label v-if="supportsSystemAudio && audioRequested" class="audio-toggle">
        <input v-model="shareAudio" type="checkbox" />
        <span>Share system audio</span>
      </label>
      <div class="footer-actions">
        <button type="button" class="btn secondary" @click="cancel">Cancel</button>
        <button
          type="button"
          class="btn primary"
          :disabled="!selectedId"
          @click="confirmShare()"
        >
          Share
        </button>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.picker-root {
  display: flex;
  flex-direction: column;
  height: 100vh;
  background: var(--bg);
  color: var(--text);
  overflow: hidden;
  user-select: none;
}

.picker-header {
  padding: 14px 16px 10px;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}

.picker-title {
  font-size: 15px;
  font-weight: 700;
  color: var(--text);
}

.picker-sub {
  margin-top: 2px;
  font-size: 11px;
  color: var(--text-muted);
}

.picker-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.picker-empty {
  flex: 1;
  display: grid;
  place-items: center;
  font-size: 12px;
  color: var(--text-dim);
}

.picker-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.section-label {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-dim);
}

.source-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 10px;
}

.source-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px;
  background: var(--bg-elevated);
  border: 1.5px solid var(--border);
  border-radius: 9px;
  color: var(--text);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.14s, background 0.14s;
}

.source-card:hover {
  background: var(--bg-hover);
  border-color: rgba(129, 140, 248, 0.55);
}

.source-card.selected {
  background: rgba(88, 101, 242, 0.16);
  border-color: #5865f2;
}

.thumb-wrap {
  width: 100%;
  aspect-ratio: 16 / 9;
  border-radius: 5px;
  overflow: hidden;
  background: #0a0c11;
  display: grid;
  place-items: center;
}

.thumb {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}

.thumb-fallback {
  font-size: 11px;
  color: var(--text-dim);
}

.source-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.source-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  border-radius: 2px;
}

.source-name {
  font-size: 11px;
  font-weight: 600;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.picker-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 16px;
  border-top: 1px solid var(--border);
  background: var(--bg-elevated);
  flex-shrink: 0;
}

.audio-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-muted);
  cursor: pointer;
}

.footer-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 8px;
}

.btn {
  border-radius: 7px;
  padding: 6px 14px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
}

.btn.secondary {
  background: transparent;
  border-color: var(--border);
  color: var(--text-muted);
}

.btn.secondary:hover {
  background: var(--bg-hover);
  color: var(--text);
}

.btn.primary {
  background: #5865f2;
  color: #fff;
}

.btn.primary:hover:not(:disabled) {
  filter: brightness(1.08);
}

.btn.primary:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
</style>
