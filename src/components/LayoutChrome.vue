<script setup>
import { onMounted, onUnmounted, ref } from 'vue';

const divider0Y = ref(600);
const divider1Y = ref(800);
const dividerHeight = ref(10);
const activeDivider = ref(null);

let grabOffsetY = 0;
let pendingTargetY = null;
let rafId = null;
let unsubscribe = null;

function applySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return;
  if (Number.isFinite(snap.divider0Y)) divider0Y.value = snap.divider0Y;
  if (Number.isFinite(snap.divider1Y)) divider1Y.value = snap.divider1Y;
  if (Number.isFinite(snap.dividerHeight) && snap.dividerHeight > 0) {
    dividerHeight.value = snap.dividerHeight;
  }
}

function flushSetDivider() {
  rafId = null;
  if (activeDivider.value === null || pendingTargetY === null) return;
  window.electronAPI?.layout?.setDivider(activeDivider.value, pendingTargetY);
}

function onPointerDown(idx, event) {
  if (event.button !== 0) return;
  event.preventDefault();
  const currentY = idx === 0 ? divider0Y.value : divider1Y.value;
  grabOffsetY = event.clientY - currentY;
  activeDivider.value = idx;
  pendingTargetY = null;
  window.electronAPI?.layout?.dragStart();
  try {
    event.currentTarget.setPointerCapture(event.pointerId);
  } catch {
    // Non-fatal on Wayland
  }
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  window.addEventListener('blur', endDrag);
}

function onPointerMove(event) {
  if (activeDivider.value === null) return;
  if (event.buttons === 0) {
    endDrag();
    return;
  }
  pendingTargetY = event.clientY - grabOffsetY;
  if (rafId === null) {
    rafId = requestAnimationFrame(flushSetDivider);
  }
}

function endDrag() {
  if (activeDivider.value === null) return;
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  pendingTargetY = null;
  activeDivider.value = null;
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', endDrag);
  window.removeEventListener('pointercancel', endDrag);
  window.removeEventListener('blur', endDrag);
  window.electronAPI?.layout?.dragEnd();
}

function nudge(idx, deltaY) {
  window.electronAPI?.layout?.nudge(idx, deltaY);
}

function reset() {
  window.electronAPI?.layout?.reset();
}

onMounted(async () => {
  document.documentElement.classList.add('transparent-chrome');
  const api = window.electronAPI?.layout;
  if (!api) return;
  if (typeof api.onDividersUpdate === 'function') {
    unsubscribe = api.onDividersUpdate(applySnapshot);
  }
  if (typeof api.getDividers === 'function') {
    try {
      applySnapshot(await api.getDividers());
    } catch {
      // Wait for push update
    }
  }
});

onUnmounted(() => {
  endDrag();
  document.documentElement.classList.remove('transparent-chrome');
  if (typeof unsubscribe === 'function') {
    unsubscribe();
    unsubscribe = null;
  }
});
</script>

<template>
  <div class="chrome-root" :class="{ 'dragging-overlay': activeDivider !== null }">
    <div
      class="divider-bar"
      :class="{ active: activeDivider === 0 }"
      :style="{ top: `${divider0Y}px`, height: `${dividerHeight}px` }"
      title="Drag to resize · Double-click to reset"
      @pointerdown="onPointerDown(0, $event)"
      @dblclick="reset"
    >
      <span class="grip-pill"></span>
      <div class="grip-nudges">
        <button
          type="button"
          class="nudge-btn"
          title="Move divider up"
          @pointerdown.stop
          @click.stop="nudge(0, -60)"
        >
          ▲
        </button>
        <button
          type="button"
          class="nudge-btn"
          title="Move divider down"
          @pointerdown.stop
          @click.stop="nudge(0, 60)"
        >
          ▼
        </button>
      </div>
    </div>

    <div
      class="divider-bar"
      :class="{ active: activeDivider === 1 }"
      :style="{ top: `${divider1Y}px`, height: `${dividerHeight}px` }"
      title="Drag to resize · Double-click to reset"
      @pointerdown="onPointerDown(1, $event)"
      @dblclick="reset"
    >
      <span class="grip-pill temps-pill"></span>
      <div class="grip-nudges">
        <button
          type="button"
          class="nudge-btn"
          title="Move divider up"
          @pointerdown.stop
          @click.stop="nudge(1, -60)"
        >
          ▲
        </button>
        <button
          type="button"
          class="nudge-btn"
          title="Move divider down"
          @pointerdown.stop
          @click.stop="nudge(1, 60)"
        >
          ▼
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.chrome-root {
  position: fixed;
  inset: 0;
  background: transparent;
  overflow: hidden;
  pointer-events: none;
  user-select: none;
}

.chrome-root.dragging-overlay {
  pointer-events: auto;
  cursor: ns-resize;
}

.divider-bar {
  position: fixed;
  left: 0;
  right: 0;
  background: #0e1015;
  border-top: 1px solid var(--border);
  border-bottom: 1px solid rgba(255, 255, 255, 0.04);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: ns-resize;
  pointer-events: auto;
  touch-action: none;
  transition: background 0.12s;
}

.divider-bar:hover,
.divider-bar.active {
  background: #1a1f2c;
}

.grip-pill {
  width: 44px;
  height: 3px;
  border-radius: 999px;
  background: #3a4258;
  transition: background 0.12s, width 0.12s;
}

.divider-bar:hover .grip-pill,
.divider-bar.active .grip-pill {
  background: var(--spotify);
  width: 64px;
}

.divider-bar:hover .grip-pill.temps-pill,
.divider-bar.active .grip-pill.temps-pill {
  background: var(--green);
}

.grip-nudges {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  display: flex;
  gap: 2px;
  opacity: 0;
  transition: opacity 0.12s;
}

.divider-bar:hover .grip-nudges,
.divider-bar.active .grip-nudges {
  opacity: 1;
}

.nudge-btn {
  border: none;
  background: transparent;
  color: var(--text-dim);
  font-size: 7px;
  line-height: 1;
  padding: 1px 4px;
  border-radius: 4px;
  cursor: pointer;
}

.nudge-btn:hover {
  background: rgba(255, 255, 255, 0.12);
  color: var(--text);
}
</style>
