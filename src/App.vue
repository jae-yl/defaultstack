<script setup>
import { computed } from 'vue';
import SpotifyPanel from './components/SpotifyPanel.vue';
import TempsPanel from './components/TempsPanel.vue';
import ScreenPicker from './components/ScreenPicker.vue';
import LayoutChrome from './components/LayoutChrome.vue';

const panel = computed(() => {
  const params = new URLSearchParams(window.location.search);
  return params.get('panel') || 'all';
});
</script>

<template>
  <SpotifyPanel v-if="panel === 'spotify'" />
  <TempsPanel v-else-if="panel === 'temps'" />
  <ScreenPicker v-else-if="panel === 'screen-picker'" />
  <LayoutChrome v-else-if="panel === 'chrome'" />
  <div v-else class="preview-stack">
    <div class="preview-slot discord-slot">
      <div class="preview-label">Discord Panel Preview (60%)</div>
      <div class="discord-preview">
        <div class="discord-card">
          <div class="discord-header">
            <span class="discord-dot"></span>
            <span class="discord-title">DISCORD</span>
            <span class="discord-badge mono">persist:discord</span>
          </div>
          <p class="discord-desc">
            Discord loads live inside Electron's <code>WebContentsView</code> with a
            persistent session. Standard browsers block embedding Discord in iframes via
            <code>X-Frame-Options</code> and CSP headers.
          </p>
          <a
            href="https://discord.com/app"
            target="_blank"
            rel="noopener noreferrer"
            class="discord-link"
          >
            Open discord.com/app
          </a>
        </div>
      </div>
    </div>
    <div class="preview-slot spotify-slot">
      <div class="preview-label">Spotify Panel Preview (20%)</div>
      <SpotifyPanel />
    </div>
    <div class="preview-slot temps-slot">
      <div class="preview-label">Thermals Panel Preview (20%)</div>
      <TempsPanel />
    </div>
  </div>
</template>

<style scoped>
.preview-stack {
  display: flex;
  flex-direction: column;
  height: 100vh;
  gap: 8px;
  padding: 8px;
  background: var(--bg);
  overflow-y: auto;
}

.preview-slot {
  min-height: 160px;
  display: flex;
  flex-direction: column;
  border: 1px dashed var(--border);
  border-radius: 12px;
  overflow: hidden;
}

.discord-slot { flex: 6; }
.spotify-slot { flex: 2; }
.temps-slot { flex: 2; }

.preview-label {
  padding: 4px 10px;
  font-size: 10px;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
  background: #12151d;
  border-bottom: 1px solid var(--border);
}

.discord-preview {
  flex: 1;
  display: grid;
  place-items: center;
  padding: 16px;
  background: var(--bg);
}

.discord-card {
  width: 100%;
  max-width: 520px;
  background: linear-gradient(180deg, rgba(88, 101, 242, 0.14) 0%, var(--bg-elevated) 60%);
  border: 1px solid rgba(88, 101, 242, 0.35);
  border-radius: 12px;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.discord-header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.discord-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #5865f2;
  box-shadow: 0 0 8px rgba(88, 101, 242, 0.65);
}

.discord-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.1em;
  color: var(--text-muted);
}

.discord-badge {
  margin-left: auto;
  font-size: 10px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(88, 101, 242, 0.15);
  border: 1px solid rgba(88, 101, 242, 0.35);
  color: #c7d2fe;
}

.discord-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
}

.discord-desc code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  color: #e0e7ff;
  background: rgba(88, 101, 242, 0.12);
  padding: 1px 4px;
  border-radius: 4px;
}

.discord-link {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  padding: 7px 14px;
  border-radius: 8px;
  background: #5865f2;
  color: #ffffff;
  text-decoration: none;
  font-size: 12px;
  font-weight: 600;
  transition: filter 0.15s;
}

.discord-link:hover {
  filter: brightness(1.08);
}
</style>
