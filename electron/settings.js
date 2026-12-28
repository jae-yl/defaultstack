'use strict';

const fs = require('fs');
const path = require('path');

const MIN_WINDOW_WIDTH = 300;
const MIN_WINDOW_HEIGHT = 400;

function isValidBounds(bounds) {
  return Boolean(
    bounds &&
      typeof bounds === 'object' &&
      Number.isFinite(bounds.x) &&
      Number.isFinite(bounds.y) &&
      Number.isFinite(bounds.width) &&
      Number.isFinite(bounds.height) &&
      bounds.width >= MIN_WINDOW_WIDTH &&
      bounds.height >= MIN_WINDOW_HEIGHT
  );
}

function isBoundsVisibleOnDisplays(bounds, displays) {
  if (!isValidBounds(bounds) || !Array.isArray(displays) || displays.length === 0) {
    return false;
  }

  const minOverlapX = Math.min(100, bounds.width);
  const minOverlapY = Math.min(100, bounds.height);

  return displays.some((display) => {
    const area = display && (display.workArea || display.bounds);
    if (!area) return false;

    const overlapX =
      Math.min(bounds.x + bounds.width, area.x + area.width) -
      Math.max(bounds.x, area.x);
    const overlapY =
      Math.min(bounds.y + bounds.height, area.y + area.height) -
      Math.max(bounds.y, area.y);

    return overlapX >= minOverlapX && overlapY >= minOverlapY;
  });
}

function getAutoWindowBounds(displays, primaryDisplay) {
  const safeDisplays = Array.isArray(displays) ? displays : [];
  const primary = primaryDisplay || safeDisplays[0] || {
    id: null,
    workArea: { x: 0, y: 0, width: 1280, height: 1080 },
  };
  const primaryArea = primary.workArea || primary.bounds;

  const secondaryVertical = safeDisplays.find(
    (d) =>
      d &&
      d.id !== primary.id &&
      d.bounds &&
      d.bounds.height > d.bounds.width &&
      (d.workArea || d.bounds)
  );
  if (secondaryVertical) {
    return { ...(secondaryVertical.workArea || secondaryVertical.bounds) };
  }

  const anyVertical = safeDisplays.find(
    (d) =>
      d &&
      d.bounds &&
      d.bounds.height > d.bounds.width &&
      (d.workArea || d.bounds)
  );
  if (anyVertical) {
    return { ...(anyVertical.workArea || anyVertical.bounds) };
  }

  const width = Math.min(640, primaryArea.width);
  const height = Math.min(1080, primaryArea.height);
  const x = Math.round(primaryArea.x + (primaryArea.width - width) / 2);
  const y = Math.round(primaryArea.y + (primaryArea.height - height) / 2);
  return { x, y, width, height };
}

function resolveWindowBounds(savedSettings, displays, primaryDisplay) {
  if (
    savedSettings &&
    isValidBounds(savedSettings.windowBounds) &&
    isBoundsVisibleOnDisplays(savedSettings.windowBounds, displays)
  ) {
    const b = savedSettings.windowBounds;
    return {
      bounds: {
        x: Math.round(b.x),
        y: Math.round(b.y),
        width: Math.round(b.width),
        height: Math.round(b.height),
      },
      isMaximized: Boolean(savedSettings.isMaximized),
    };
  }

  return {
    bounds: getAutoWindowBounds(displays, primaryDisplay),
    isMaximized: false,
  };
}

function loadSettings(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveSettings(filePath, data) {
  try {
    if (!filePath) return false;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data || {}, null, 2), {
      encoding: 'utf8',
    });
    return true;
  } catch {
    return false;
  }
}

const DEFAULT_PANEL_RATIOS = [0.6, 0.2, 0.2];
const DEFAULT_MIN_PANEL_PX = 200;
const MIN_PANEL_RATIO = 0.05;
const MAX_PANEL_RATIO = 0.9;

function normalizePanelRatios(ratios) {
  if (
    !Array.isArray(ratios) ||
    ratios.length !== 3 ||
    !ratios.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
  ) {
    return [...DEFAULT_PANEL_RATIOS];
  }
  const clamped = ratios.map((n) => Math.max(MIN_PANEL_RATIO, Math.min(MAX_PANEL_RATIO, n)));
  const sum = clamped[0] + clamped[1] + clamped[2];
  if (!Number.isFinite(sum) || sum <= 0) return [...DEFAULT_PANEL_RATIOS];
  return [clamped[0] / sum, clamped[1] / sum, clamped[2] / sum];
}

function enforceMinHeights(heights, safeH, minPanelPx) {
  const minPx = Math.min(Math.max(0, Math.round(minPanelPx)), Math.floor(safeH / 3));
  const out = heights.map((h) => Math.max(0, Math.round(h)));
  out[2] = Math.max(0, safeH - out[0] - out[1]);

  if (minPx <= 0 || safeH <= 0) return out;

  for (let i = 0; i < 3; i += 1) {
    if (out[i] < minPx) {
      let deficit = minPx - out[i];
      out[i] = minPx;
      while (deficit > 0) {
        let donor = -1;
        let maxSurplus = 0;
        for (let j = 0; j < 3; j += 1) {
          if (j === i) continue;
          const surplus = out[j] - minPx;
          if (surplus > maxSurplus) {
            maxSurplus = surplus;
            donor = j;
          }
        }
        if (donor === -1 || maxSurplus <= 0) break;
        const take = Math.min(deficit, maxSurplus);
        out[donor] -= take;
        deficit -= take;
      }
    }
  }

  return out;
}

function adjustRatiosFromDivider(
  ratios,
  dividerIndex,
  targetDividerY,
  totalHeight,
  minPanelPx = DEFAULT_MIN_PANEL_PX
) {
  const safeH = Math.max(1, Math.round(Number(totalHeight) || 0));
  const minPx = Math.min(Math.max(0, Math.round(minPanelPx)), Math.floor(safeH / 3));
  const b = computePanelBounds(1, safeH, ratios, minPanelPx);
  const h0 = b.discord.height;
  const h1 = b.spotify.height;
  const h2 = b.temps.height;
  const y = Number.isFinite(targetDividerY) ? targetDividerY : dividerIndex === 0 ? h0 : h0 + h1;

  let newH0 = h0;
  let newH1 = h1;
  let newH2 = h2;

  if (dividerIndex === 0) {
    const maxH0 = Math.max(minPx, safeH - 2 * minPx);
    newH0 = Math.max(minPx, Math.min(maxH0, Math.round(y)));
    const rem = safeH - newH0;
    if (rem - h2 >= minPx) {
      newH2 = h2;
      newH1 = rem - h2;
    } else {
      newH1 = minPx;
      newH2 = Math.max(0, rem - minPx);
    }
  } else if (dividerIndex === 1) {
    const minSplit = 2 * minPx;
    const maxSplit = Math.max(minSplit, safeH - minPx);
    const splitY = Math.max(minSplit, Math.min(maxSplit, Math.round(y)));
    newH2 = safeH - splitY;
    if (splitY - h0 >= minPx) {
      newH0 = h0;
      newH1 = splitY - h0;
    } else {
      newH1 = minPx;
      newH0 = Math.max(0, splitY - minPx);
    }
  }

  return [newH0 / safeH, newH1 / safeH, newH2 / safeH];
}

function computePanelBounds(
  width,
  height,
  ratios = DEFAULT_PANEL_RATIOS,
  minPanelPx = DEFAULT_MIN_PANEL_PX
) {
  const safeW = Math.max(0, Math.round(Number(width) || 0));
  const safeH = Math.max(0, Math.round(Number(height) || 0));
  const [r0, r1] = normalizePanelRatios(ratios);
  const raw = [Math.round(safeH * r0), Math.round(safeH * r1), 0];
  raw[2] = Math.max(0, safeH - raw[0] - raw[1]);
  const [h1, h2, h3] = enforceMinHeights(raw, safeH, minPanelPx);

  return {
    discord: { x: 0, y: 0, width: safeW, height: h1 },
    spotify: { x: 0, y: h1, width: safeW, height: h2 },
    temps: { x: 0, y: h1 + h2, width: safeW, height: h3 },
  };
}

const CORE_MEDIA_PERMISSIONS = new Set([
  'media',
  'audioCapture',
  'speaker-selection',
  'mediaKeySystem',
  'display-capture',
]);

function supportsSystemAudioCapture(platform = process.platform) {
  return platform === 'win32' || platform === 'linux';
}

function buildDisplayMediaStreams({
  platform = process.platform,
  isWayland = false,
  selectedSource = null,
  shareAudio = true,
  audioRequested = false,
} = {}) {
  const canLoopback = Boolean(audioRequested) && supportsSystemAudioCapture(platform);
  if (isWayland) {
    const streams = { video: { id: 'screen:0:0', name: 'Entire Screen' } };
    if (canLoopback) {
      streams.audio = 'loopback';
    }
    return streams;
  }
  if (!selectedSource) {
    return {};
  }
  const streams = { video: selectedSource };
  if (shareAudio && canLoopback) {
    streams.audio = 'loopback';
  }
  return streams;
}

function isDiscordOrigin(originOrUrl) {
  if (typeof originOrUrl !== 'string' || !originOrUrl.trim()) return false;
  const normalized = originOrUrl.trim().replace(/^blob:/i, '');
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'discord.com' ||
      host.endsWith('.discord.com') ||
      host === 'discordapp.com' ||
      host.endsWith('.discordapp.com')
    );
  } catch {
    return false;
  }
}

function shouldGrantDiscordPermission({
  permission,
  requestingOrigin = '',
  details = null,
  webContentsUrl = '',
  allowedPermissions = new Set(),
} = {}) {
  if (!allowedPermissions || !allowedPermissions.has(permission)) return false;

  const candidates = [
    details && details.securityOrigin,
    details && details.requestingUrl,
    details && details.embeddingOrigin,
    requestingOrigin,
    webContentsUrl,
  ].filter((c) => typeof c === 'string' && c.trim().length > 0);

  if (candidates.some((origin) => isDiscordOrigin(origin))) {
    return true;
  }

  // Dedicated persist:discord session: internal WebRTC device checks can omit
  // both requestingOrigin and webContents URL.
  if (candidates.length === 0 && CORE_MEDIA_PERMISSIONS.has(permission)) {
    return true;
  }

  return false;
}

const DEFAULT_SPOTIFY_VOLUME = 30;

function normalizeSpotifyVolume(value, fallback = DEFAULT_SPOTIFY_VOLUME) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function isSpotifyOrigin(originOrUrl) {
  if (typeof originOrUrl !== 'string' || !originOrUrl.trim()) return false;
  const normalized = originOrUrl.trim().replace(/^blob:/i, '');
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'spotify.com' ||
      host.endsWith('.spotify.com') ||
      host === 'scdn.co' ||
      host.endsWith('.scdn.co')
    );
  } catch {
    return false;
  }
}

module.exports = {
  DEFAULT_PANEL_RATIOS,
  DEFAULT_MIN_PANEL_PX,
  DEFAULT_SPOTIFY_VOLUME,
  loadSettings,
  saveSettings,
  resolveWindowBounds,
  isBoundsVisibleOnDisplays,
  normalizePanelRatios,
  adjustRatiosFromDivider,
  computePanelBounds,
  normalizeSpotifyVolume,
  isDiscordOrigin,
  isSpotifyOrigin,
  shouldGrantDiscordPermission,
  supportsSystemAudioCapture,
  buildDisplayMediaStreams,
};
