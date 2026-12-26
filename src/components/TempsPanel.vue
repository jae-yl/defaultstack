<script setup>
import { computed, onMounted, onUnmounted, ref } from 'vue';

const MAX_SAMPLES = 30;

const temps = ref({
  cpuTemp: null,
  gpuTemp: null,
  gpuMemoryTemp: null,
  drives: [],
  extras: [],
  source: 'unavailable',
  updatedAt: null,
});

const cpuHistory = ref([]);
const gpuHistory = ref([]);
const gpuMemoryHistory = ref([]);
let unsubscribe = null;

function isGpuMemoryExtra(extra) {
  return Boolean(extra && extra.category === 'gpu' && /^gpu\s*mem/i.test(extra.name));
}

function applyReading(data) {
  if (!data || typeof data !== 'object') return;
  const extras = Array.isArray(data.extras) ? data.extras : [];
  const gpuMemoryEntry = extras.find(isGpuMemoryExtra);
  const gpuMemoryTemp =
    gpuMemoryEntry && typeof gpuMemoryEntry.temp === 'number' && Number.isFinite(gpuMemoryEntry.temp)
      ? gpuMemoryEntry.temp
      : null;

  temps.value = {
    cpuTemp: typeof data.cpuTemp === 'number' ? data.cpuTemp : null,
    gpuTemp: typeof data.gpuTemp === 'number' ? data.gpuTemp : null,
    gpuMemoryTemp,
    drives: Array.isArray(data.drives) ? data.drives : [],
    extras,
    source: data.source || 'unavailable',
    updatedAt: data.updatedAt || Date.now(),
  };

  if (temps.value.cpuTemp !== null) {
    cpuHistory.value = [...cpuHistory.value.slice(-(MAX_SAMPLES - 1)), temps.value.cpuTemp];
  }
  if (temps.value.gpuTemp !== null) {
    gpuHistory.value = [...gpuHistory.value.slice(-(MAX_SAMPLES - 1)), temps.value.gpuTemp];
  }
  if (temps.value.gpuMemoryTemp !== null) {
    gpuMemoryHistory.value = [
      ...gpuMemoryHistory.value.slice(-(MAX_SAMPLES - 1)),
      temps.value.gpuMemoryTemp,
    ];
  }
}

onMounted(async () => {
  const api = window.electronAPI;
  if (!api) return;

  if (typeof api.onTempsUpdate === 'function') {
    unsubscribe = api.onTempsUpdate(applyReading);
  }

  if (typeof api.getTemps === 'function') {
    try {
      const initial = await api.getTemps();
      applyReading(initial);
    } catch {
      // wait for next push update
    }
  }
});

onUnmounted(() => {
  if (typeof unsubscribe === 'function') {
    unsubscribe();
    unsubscribe = null;
  }
});

function formatTemp(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 'N/A';
  return `${val.toFixed(1)}°C`;
}

function getLevel(val, isMemory = false) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 'none';
  if (isMemory) {
    if (val >= 70) return 'hot';
    if (val >= 55) return 'warm';
    return 'cool';
  }
  if (val >= 80) return 'hot';
  if (val >= 60) return 'warm';
  return 'cool';
}

function getLevelLabel(val, isMemory = false) {
  const level = getLevel(val, isMemory);
  if (level === 'hot') return 'HOT';
  if (level === 'warm') return 'WARM';
  if (level === 'cool') return 'COOL';
  return 'IDLE';
}

function getBarPercent(val, isMemory = false) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 0;
  if (isMemory) {
    return Math.max(0, Math.min(100, Math.round(((val - 20) / 60) * 100)));
  }
  return Math.max(0, Math.min(100, Math.round(((val - 20) / 80) * 100)));
}

function buildSparklinePoints(samples) {
  if (!samples || samples.length < 2) return '';
  const width = 120;
  const height = 28;
  const min = Math.min(...samples, 30);
  const max = Math.max(...samples, min + 10);
  const span = Math.max(1, max - min);
  return samples
    .map((val, idx) => {
      const x = (idx / (samples.length - 1)) * width;
      const y = height - ((val - min) / span) * (height - 4) - 2;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

function buildSparklineArea(samples) {
  const pts = buildSparklinePoints(samples);
  if (!pts) return '';
  return `0,28 ${pts} 120,28`;
}

const cpuPoints = computed(() => buildSparklinePoints(cpuHistory.value));
const cpuArea = computed(() => buildSparklineArea(cpuHistory.value));
const gpuPoints = computed(() => buildSparklinePoints(gpuHistory.value));
const gpuArea = computed(() => buildSparklineArea(gpuHistory.value));
const gpuMemoryPoints = computed(() => buildSparklinePoints(gpuMemoryHistory.value));
const gpuMemoryArea = computed(() => buildSparklineArea(gpuMemoryHistory.value));

const otherExtras = computed(() =>
  temps.value.extras.filter((e) => e && !isGpuMemoryExtra(e))
);

const isLive = computed(() => temps.value.source !== 'unavailable' && temps.value.updatedAt !== null);

const updatedTime = computed(() => {
  if (!temps.value.updatedAt) return '--:--:--';
  return new Date(temps.value.updatedAt).toLocaleTimeString([], {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
});

function categoryDotClass(category) {
  if (category === 'cpu') return 'dot-cpu';
  if (category === 'gpu') return 'dot-gpu';
  if (category === 'memory') return 'dot-memory';
  if (category === 'network') return 'dot-network';
  return 'dot-other';
}
</script>

<template>
  <div class="temps-panel">
    <header class="panel-header">
      <div class="header-left">
        <span class="status-dot" :class="{ live: isLive }"></span>
        <span class="header-title">SYSTEM THERMALS</span>
      </div>
      <div class="header-right">
        <span class="source-badge mono">{{ temps.source }}</span>
        <span class="timestamp mono">{{ updatedTime }}</span>
      </div>
    </header>

    <div class="panel-body">
      <section class="hero-grid">
        <!-- CPU Card -->
        <article
          class="hero-card"
          :class="`level-${getLevel(temps.cpuTemp)}`"
          :title="temps.cpuTemp === null ? 'If CPU reads N/A on Windows, run LibreHardwareMonitor or FanControl for motherboard CPU sensors' : ''"
        >
          <div class="card-top">
            <span class="card-label">CPU</span>
            <span class="level-badge" :class="`badge-${getLevel(temps.cpuTemp)}`">
              {{ getLevelLabel(temps.cpuTemp) }}
            </span>
          </div>
          <div class="card-value-row">
            <div class="hero-temp mono">{{ formatTemp(temps.cpuTemp) }}</div>
            <svg
              v-if="cpuPoints"
              class="sparkline"
              viewBox="0 0 120 28"
              preserveAspectRatio="none"
            >
              <polygon :points="cpuArea" class="spark-area" />
              <polyline :points="cpuPoints" class="spark-line" />
            </svg>
          </div>
          <div class="meter-track">
            <div
              class="meter-fill"
              :style="{ width: `${getBarPercent(temps.cpuTemp)}%` }"
            ></div>
          </div>
        </article>

        <!-- GPU Card -->
        <article class="hero-card" :class="`level-${getLevel(temps.gpuTemp)}`">
          <div class="card-top">
            <span class="card-label">GPU</span>
            <span class="level-badge" :class="`badge-${getLevel(temps.gpuTemp)}`">
              {{ getLevelLabel(temps.gpuTemp) }}
            </span>
          </div>
          <div class="card-value-row">
            <div class="hero-temp mono">{{ formatTemp(temps.gpuTemp) }}</div>
            <svg
              v-if="gpuPoints"
              class="sparkline"
              viewBox="0 0 120 28"
              preserveAspectRatio="none"
            >
              <polygon :points="gpuArea" class="spark-area" />
              <polyline :points="gpuPoints" class="spark-line" />
            </svg>
          </div>
          <div class="meter-track">
            <div
              class="meter-fill"
              :style="{ width: `${getBarPercent(temps.gpuTemp)}%` }"
            ></div>
          </div>
        </article>

        <!-- GPU Memory Card -->
        <article class="hero-card" :class="`level-${getLevel(temps.gpuMemoryTemp)}`">
          <div class="card-top">
            <span class="card-label">GPU MEMORY</span>
            <span class="level-badge" :class="`badge-${getLevel(temps.gpuMemoryTemp)}`">
              {{ getLevelLabel(temps.gpuMemoryTemp) }}
            </span>
          </div>
          <div class="card-value-row">
            <div class="hero-temp mono">{{ formatTemp(temps.gpuMemoryTemp) }}</div>
            <svg
              v-if="gpuMemoryPoints"
              class="sparkline"
              viewBox="0 0 120 28"
              preserveAspectRatio="none"
            >
              <polygon :points="gpuMemoryArea" class="spark-area" />
              <polyline :points="gpuMemoryPoints" class="spark-line" />
            </svg>
          </div>
          <div class="meter-track">
            <div
              class="meter-fill"
              :style="{ width: `${getBarPercent(temps.gpuMemoryTemp)}%` }"
            ></div>
          </div>
        </article>
      </section>

      <section class="lower-grid">
        <!-- Storage Drives -->
        <div class="section-card">
          <div class="section-title">Storage Drives</div>
          <div v-if="temps.drives.length > 0" class="drives-list">
            <div
              v-for="(drive, idx) in temps.drives"
              :key="`${drive.name}-${idx}`"
              class="drive-row"
            >
              <span class="drive-name">{{ drive.name }}</span>
              <span
                class="drive-temp mono"
                :class="`text-${getLevel(drive.temp)}`"
              >
                {{ formatTemp(drive.temp) }}
              </span>
            </div>
          </div>
          <div v-else class="empty-note mono">N/A</div>
        </div>

        <!-- Additional Sensors -->
        <div class="section-card">
          <div class="section-title">Additional Sensors</div>
          <div v-if="otherExtras.length > 0" class="chips-wrap">
            <div
              v-for="(extra, idx) in otherExtras"
              :key="`${extra.name}-${idx}`"
              class="sensor-chip"
            >
              <span class="chip-dot" :class="categoryDotClass(extra.category)"></span>
              <span class="chip-name">{{ extra.name }}</span>
              <span
                class="chip-temp mono"
                :class="`text-${getLevel(extra.temp, extra.category === 'memory')}`"
              >
                {{ formatTemp(extra.temp) }}
              </span>
            </div>
          </div>
          <div v-else class="empty-note mono">No extra sensors</div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.temps-panel {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  background: var(--bg);
  padding: 8px 12px 8px;
  gap: 7px;
  overflow: hidden;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
}

.header-left,
.header-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--text-dim);
}

.status-dot.live {
  background: var(--green);
  box-shadow: 0 0 8px rgba(34, 197, 94, 0.7);
  animation: pulse 2s ease-in-out infinite;
}

@keyframes pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}

.header-title {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.1em;
  color: var(--text-muted);
}

.source-badge {
  font-size: 9px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  color: var(--text-muted);
  text-transform: lowercase;
}

.timestamp {
  font-size: 10px;
  color: var(--text-dim);
}

.panel-body {
  display: flex;
  flex-direction: column;
  gap: 7px;
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}

.hero-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.hero-card {
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  --accent: var(--text-dim);
  min-width: 0;
}

.hero-card.level-cool { --accent: var(--green); }
.hero-card.level-warm { --accent: var(--amber); }
.hero-card.level-hot { --accent: var(--red); }

.card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}

.card-label {
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--text-muted);
}

.level-badge {
  font-size: 8px;
  font-weight: 700;
  letter-spacing: 0.08em;
  padding: 1px 5px;
  border-radius: 999px;
  border: 1px solid transparent;
}

.badge-cool {
  color: var(--green);
  background: rgba(34, 197, 94, 0.12);
  border-color: rgba(34, 197, 94, 0.28);
}
.badge-warm {
  color: var(--amber);
  background: rgba(245, 158, 11, 0.12);
  border-color: rgba(245, 158, 11, 0.28);
}
.badge-hot {
  color: var(--red);
  background: rgba(239, 68, 68, 0.12);
  border-color: rgba(239, 68, 68, 0.28);
}
.badge-none {
  color: var(--text-dim);
  background: rgba(107, 114, 128, 0.12);
  border-color: rgba(107, 114, 128, 0.2);
}

.card-value-row {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.hero-temp {
  font-size: clamp(17px, 2.8vw, 24px);
  font-weight: 700;
  line-height: 1;
  color: var(--text);
  white-space: nowrap;
}

.sparkline {
  width: 68px;
  height: 24px;
  flex-shrink: 1;
  min-width: 36px;
}

.spark-line {
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.75;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.spark-area {
  fill: var(--accent);
  opacity: 0.14;
}

.card-subline {
  font-size: 9px;
  color: var(--text-dim);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.1;
}

.meter-track {
  width: 100%;
  height: 3px;
  border-radius: 999px;
  background: #232836;
  overflow: hidden;
  margin-top: auto;
}

.meter-fill {
  height: 100%;
  background: var(--accent);
  border-radius: 999px;
  transition: width 0.35s ease, background-color 0.35s ease;
}

.lower-grid {
  display: grid;
  grid-template-columns: minmax(120px, 0.75fr) 1.5fr;
  gap: 8px;
  flex: 1;
  min-height: 0;
}

.section-card {
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 7px 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-height: 0;
}

.section-title {
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-dim);
}

.drives-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
}

.drive-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 7px;
  border-radius: 7px;
  background: rgba(255, 255, 255, 0.02);
  border: 1px solid rgba(255, 255, 255, 0.04);
  font-size: 11px;
}

.drive-name {
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.drive-temp {
  font-weight: 600;
  margin-left: 8px;
}

.chips-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  align-content: flex-start;
  overflow-y: auto;
}

.sensor-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 7px;
  border-radius: 7px;
  background: #12151e;
  border: 1px solid var(--border);
  font-size: 10px;
}

.chip-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  flex-shrink: 0;
}

.dot-cpu { background: var(--blue); }
.dot-gpu { background: var(--purple); }
.dot-memory { background: var(--green); }
.dot-network { background: var(--amber); }
.dot-other { background: var(--text-dim); }

.chip-name {
  color: var(--text-muted);
}

.chip-temp {
  font-weight: 600;
}

.text-cool { color: var(--green); }
.text-warm { color: var(--amber); }
.text-hot { color: var(--red); }
.text-none { color: var(--text-dim); }

.empty-note {
  font-size: 11px;
  color: var(--text-dim);
  padding: 2px 0;
}
</style>
