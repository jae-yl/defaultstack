'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const {
  app,
  BaseWindow,
  BrowserWindow,
  WebContentsView,
  components,
  desktopCapturer,
  ipcMain,
  screen,
  session,
  shell,
} = require('electron');
const { getTemperatures, stopSensors } = require('./sensors');
const { createSpotifyController } = require('./spotify');
const { createJamController } = require('./jam');
const {
  DEFAULT_PANEL_RATIOS,
  loadSettings,
  saveSettings,
  resolveWindowBounds,
  normalizePanelRatios,
  adjustRatiosFromDivider,
  computePanelBounds,
  isDiscordOrigin,
  isSpotifyOrigin,
  shouldGrantDiscordPermission,
} = require('./settings');

const TEMPS_POLL_MS = 1000;
const BOUNDS_SAVE_DEBOUNCE_MS = 300;
const DISCORD_FLUSH_DEBOUNCE_MS = 1000;
const DISCORD_PERIODIC_FLUSH_MS = 15_000;
const DISCORD_LOAD_WAIT_MAX_MS = 1200;
const DISCORD_UNLOAD_WAIT_MAX_MS = 1200;
const DISCORD_CLOSE_WAIT_MAX_MS = 600;
const DISCORD_STORAGE_SETTLE_MS = 350;
const DISCORD_URL = 'https://discord.com/app';
const DISCORD_PARTITION = 'persist:discord';
const SPOTIFY_URL = 'https://open.spotify.com';
const SPOTIFY_PARTITION = 'persist:spotify';
const SPOTIFY_BAR_HEIGHT = 30;
const DEFAULT_SPOTIFY_ZOOM = 0.85;
const ALLOWED_SPOTIFY_PERMISSIONS = new Set([
  'mediaKeySystem',
  'media',
  'audioCapture',
  'speaker-selection',
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
  'persistent-storage',
  'storage-access',
  'top-level-storage-access',
]);
const RENDERER_PORT = 43822;
const DIVIDER_HEIGHT = 10;
const ALLOWED_DISCORD_PERMISSIONS = new Set([
  'media',
  'audioCapture',
  'videoCapture',
  'speaker-selection',
  'mediaKeySystem',
  'notifications',
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
  'persistent-storage',
  'storage-access',
  'top-level-storage-access',
  'idle-detection',
  'screen-wake-lock',
  'window-management',
  'display-capture',
  'local-network',
  'local-network-access',
  'loopback-network',
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const DEBUG_DISCORD = process.env.DEBUG_DISCORD === '1';

function configureLinuxAudioEnv() {
  if (process.platform !== 'linux') return;

  if (!process.env.PULSE_SERVER) {
    const candidates = [];
    if (process.env.XDG_RUNTIME_DIR) {
      candidates.push(path.join(process.env.XDG_RUNTIME_DIR, 'pulse', 'native'));
    }
    if (typeof process.getuid === 'function') {
      candidates.push(`/run/user/${process.getuid()}/pulse/native`);
    }
    for (const sock of candidates) {
      try {
        if (fs.existsSync(sock)) {
          process.env.PULSE_SERVER = `unix:${sock}`;
          break;
        }
      } catch {
        // Ignore unreadable socket paths
      }
    }
  }

  if (DEBUG_DISCORD) {
    console.log('[audio:linux]', {
      PULSE_SERVER: process.env.PULSE_SERVER || '(unset)',
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || '(unset)',
    });
  }
}

function configureLinuxPasswordStore() {
  if (process.platform !== 'linux') return;
  if (app.commandLine.hasSwitch('password-store')) return;

  const inContainer = Boolean(
    process.env.container ||
      process.env.CONTAINER_ID ||
      fs.existsSync('/run/.containerenv') ||
      fs.existsSync('/.dockerenv')
  );
  const missingDbus =
    !process.env.DBUS_SESSION_BUS_ADDRESS ||
    !fs.existsSync('/run/dbus/system_bus_socket');

  if (inContainer || missingDbus) {
    app.commandLine.appendSwitch('password-store', 'basic');
    if (DEBUG_DISCORD) {
      console.log('[auth:linux]', {
        passwordStore: 'basic',
        inContainer,
        missingDbus,
      });
    }
  }
}

app.setName('defaultstack');
configureLinuxAudioEnv();
configureLinuxPasswordStore();
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('enable-usermedia-screen-capturing');
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
  // Keeps Chromium audio manager in-process so it connects to PipeWire/PulseAudio
  // instead of failing inside the utility sandbox and falling back to raw ALSA.
  app.commandLine.appendSwitch(
    'disable-features',
    'AudioServiceSandbox,AudioServiceOutOfProcess'
  );
}

let mainWindow = null;
let chromeView = null;
let discordView = null;
let discordSession = null;
let spotifyView = null;
let spotifyWebView = null;
let spotifySession = null;
let spotifyFlushTimer = null;
let activeSpotifyTab = 'spotify';
let spotifyZoomFactor = DEFAULT_SPOTIFY_ZOOM;
let tempsView = null;
let isDraggingDivider = false;
let tempsTimer = null;
let boundsSaveTimer = null;
let discordFlushTimer = null;
let discordPeriodicFlushTimer = null;
let lastNormalBounds = null;
let panelRatios = [...DEFAULT_PANEL_RATIOS];
let screenPickerState = null;
let isPollingTemps = false;
let latestTemps = null;
let spotifyController = null;
let jamController = null;
let rendererServer = null;
let rendererBaseUrl = '';
let isQuitting = false;
let hasFlushedOnQuit = false;
let isClosingGracefully = false;
let allowWindowClose = false;
let shutdownPromise = null;

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function isLocalSpotifyAllowedOrigin(originOrUrl) {
  if (typeof originOrUrl !== 'string' || !originOrUrl.trim()) return false;
  try {
    const parsed = new URL(originOrUrl);
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return true;
    }
    if (parsed.protocol === 'https:') {
      const host = parsed.hostname.toLowerCase();
      return (
        host === 'sdk.scdn.co' ||
        host.endsWith('.scdn.co') ||
        host === 'spotify.com' ||
        host.endsWith('.spotify.com')
      );
    }
    return false;
  } catch {
    return false;
  }
}

function configureDefaultSessionPermissions() {
  const defaultSes = session.defaultSession;
  if (!defaultSes) return;

  defaultSes.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) => {
      if (permission !== 'mediaKeySystem' && permission !== 'media' && permission !== 'audioCapture') {
        return false;
      }
      const candidates = [
        details && details.securityOrigin,
        details && details.requestingUrl,
        details && details.embeddingOrigin,
        requestingOrigin,
        webContents && webContents.getURL ? webContents.getURL() : '',
      ].filter((c) => typeof c === 'string' && c.trim().length > 0);
      if (candidates.length === 0) return true;
      return candidates.some(isLocalSpotifyAllowedOrigin);
    }
  );

  defaultSes.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      if (permission !== 'mediaKeySystem' && permission !== 'media' && permission !== 'audioCapture') {
        callback(false);
        return;
      }
      const candidates = [
        details && details.securityOrigin,
        details && details.requestingUrl,
        webContents && webContents.getURL ? webContents.getURL() : '',
      ].filter((c) => typeof c === 'string' && c.trim().length > 0);
      callback(candidates.length === 0 || candidates.some(isLocalSpotifyAllowedOrigin));
    }
  );
}

function startLocalRendererServer() {
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    rendererBaseUrl = devUrl;
    return Promise.resolve(devUrl);
  }

  const distDir = path.resolve(__dirname, '../dist');

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        let relPath = decodeURIComponent(reqUrl.pathname || '/');
        if (relPath === '/') relPath = '/index.html';

        const candidate = path.resolve(distDir, `.${relPath}`);
        if (!candidate.startsWith(distDir + path.sep) && candidate !== distDir) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }

        const filePath =
          fs.existsSync(candidate) && fs.statSync(candidate).isFile()
            ? candidate
            : path.join(distDir, 'index.html');

        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': contentType });
        fs.createReadStream(filePath).pipe(res);
      } catch {
        res.writeHead(500);
        res.end('Internal server error');
      }
    });

    const listenOnPort = (port) => {
      server.once('error', (err) => {
        if (port !== 0 && err && err.code === 'EADDRINUSE') {
          listenOnPort(0);
          return;
        }
        resolve('');
      });
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address();
        rendererServer = server;
        rendererBaseUrl = `http://127.0.0.1:${addr.port}/`;
        resolve(rendererBaseUrl);
      });
    };

    listenOnPort(RENDERER_PORT);
  });
}

function captureNormalBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (
    mainWindow.isMaximized() ||
    mainWindow.isMinimized() ||
    mainWindow.isFullScreen()
  ) {
    return;
  }
  lastNormalBounds = mainWindow.getBounds();
}

function persistWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const isMaximized = mainWindow.isMaximized();
  if (!isMaximized && !mainWindow.isMinimized() && !mainWindow.isFullScreen()) {
    lastNormalBounds = mainWindow.getBounds();
  }
  const existing = loadSettings(getSettingsPath());
  saveSettings(getSettingsPath(), {
    ...existing,
    windowBounds: lastNormalBounds || existing.windowBounds,
    isMaximized,
    panelRatios: normalizePanelRatios(panelRatios),
  });
}

function schedulePersistWindowState() {
  captureNormalBounds();
  if (boundsSaveTimer) {
    clearTimeout(boundsSaveTimer);
  }
  boundsSaveTimer = setTimeout(() => {
    boundsSaveTimer = null;
    persistWindowState();
  }, BOUNDS_SAVE_DEBOUNCE_MS);
}

function loadLocalPanel(view, panel) {
  if (rendererBaseUrl) {
    const url = new URL(rendererBaseUrl);
    url.searchParams.set('panel', panel);
    view.webContents.loadURL(url.toString());
  } else {
    const htmlPath = path.join(__dirname, '../dist/index.html');
    view.webContents.loadFile(htmlPath, { query: { panel } });
  }
}

function renderDiscordErrorPage(errorCode, errorDescription) {
  const safeDesc = String(errorDescription || 'Unable to load Discord.')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>Discord Unavailable</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #0e1015;
      color: #f3f4f6;
      font-family: system-ui, -apple-system, sans-serif;
      padding: 16px;
      box-sizing: border-box;
    }
    .card {
      background: #161922;
      border: 1px solid #252a38;
      border-radius: 12px;
      padding: 20px 24px;
      max-width: 380px;
      text-align: center;
    }
    h2 {
      margin: 0 0 8px;
      font-size: 16px;
      color: #818cf8;
    }
    p {
      margin: 0 0 14px;
      font-size: 12px;
      color: #9ca3af;
      line-height: 1.45;
    }
    button {
      background: #5865f2;
      color: #fff;
      border: none;
      border-radius: 8px;
      padding: 8px 16px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover {
      filter: brightness(1.08);
    }
  </style>
</head>
<body>
  <div class="card">
    <h2>Failed to load Discord</h2>
    <p>${safeDesc} (code ${Number(errorCode)})</p>
    <button onclick="location.href='${DISCORD_URL}'">Retry</button>
  </div>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForWebContentsEvent(wc, events, timeoutMs) {
  return new Promise((resolve) => {
    if (!wc || wc.isDestroyed()) {
      resolve();
      return;
    }
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      for (const evt of events) {
        try {
          wc.removeListener(evt, finish);
        } catch {
          // ignore
        }
      }
      resolve();
    };
    for (const evt of events) {
      wc.once(evt, finish);
    }
    timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });
}

async function flushDiscordSession({ settleMs = 0 } = {}) {
  if (!discordSession) return;
  try {
    discordSession.flushStorageData();
  } catch {
    // Non-fatal
  }
  try {
    await Promise.race([
      discordSession.cookies.flushStore().catch(() => {}),
      sleep(1500),
    ]);
  } catch {
    // Non-fatal
  }
  if (settleMs > 0) {
    await sleep(settleMs);
  }
}

function runShutdownCleanup() {
  if (boundsSaveTimer) {
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
  }
  if (discordFlushTimer) {
    clearTimeout(discordFlushTimer);
    discordFlushTimer = null;
  }
  if (spotifyFlushTimer) {
    clearTimeout(spotifyFlushTimer);
    spotifyFlushTimer = null;
  }
  if (discordPeriodicFlushTimer) {
    clearInterval(discordPeriodicFlushTimer);
    discordPeriodicFlushTimer = null;
  }
  stopTempsPolling();
  stopSensors();
  if (rendererServer) {
    try {
      rendererServer.close();
    } catch {
      // ignore
    }
    rendererServer = null;
  }
  if (spotifyController) {
    spotifyController.destroy();
    spotifyController = null;
  }
  if (jamController) {
    jamController.destroy();
    jamController = null;
  }
  closeScreenPicker(null);
}

function closeScreenPicker(result = null) {
  if (!screenPickerState) return;
  const active = screenPickerState;
  screenPickerState = null;
  try {
    if (active.window && !active.window.isDestroyed()) {
      active.window.close();
    }
  } catch {
    // Non-fatal
  }
  try {
    active.resolve(result);
  } catch {
    // Non-fatal
  }
}

function openScreenSharePicker(sources, audioRequested) {
  closeScreenPicker(null);
  const serializedSources = sources.map((s) => ({
    id: String(s.id || ''),
    name: String(s.name || 'Untitled'),
    thumbnail:
      s.thumbnail && typeof s.thumbnail.isEmpty === 'function' && !s.thumbnail.isEmpty()
        ? s.thumbnail.toDataURL()
        : '',
    appIcon:
      s.appIcon && typeof s.appIcon.isEmpty === 'function' && !s.appIcon.isEmpty()
        ? s.appIcon.toDataURL()
        : '',
  }));

  return new Promise((resolve) => {
    const hasParent = Boolean(mainWindow && !mainWindow.isDestroyed());
    const pickerWin = new BrowserWindow({
      parent: hasParent ? mainWindow : undefined,
      modal: hasParent,
      width: 720,
      height: 520,
      minWidth: 480,
      minHeight: 360,
      title: 'Share Your Screen',
      backgroundColor: '#0e1015',
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    screenPickerState = {
      window: pickerWin,
      serializedSources,
      audioRequested: Boolean(audioRequested),
      resolve,
    };

    pickerWin.on('closed', () => {
      if (screenPickerState && screenPickerState.window === pickerWin) {
        const active = screenPickerState;
        screenPickerState = null;
        active.resolve(null);
      }
    });

    loadLocalPanel(pickerWin, 'screen-picker');
  });
}

function gracefulShutdown() {
  if (shutdownPromise) return shutdownPromise;
  isClosingGracefully = true;
  isQuitting = true;

  shutdownPromise = (async () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      persistWindowState();
      try {
        mainWindow.hide();
      } catch {
        // ignore
      }
    }

    runShutdownCleanup();

    const wc =
      discordView && discordView.webContents && !discordView.webContents.isDestroyed()
        ? discordView.webContents
        : null;

    if (wc) {
      try {
        if (wc.isLoading()) {
          await waitForWebContentsEvent(
            wc,
            ['did-stop-loading', 'destroyed'],
            DISCORD_LOAD_WAIT_MAX_MS
          );
        }
      } catch {
        // Non-fatal
      }

      // Navigate to about:blank first so Discord's beforeunload/pagehide handlers
      // run and write `token` / `tokens` back into localStorage.
      if (!wc.isDestroyed()) {
        const allowUnload = (event) => {
          event.preventDefault();
        };
        wc.on('will-prevent-unload', allowUnload);
        const unloadedPromise = waitForWebContentsEvent(
          wc,
          ['did-finish-load', 'destroyed'],
          DISCORD_UNLOAD_WAIT_MAX_MS
        );
        try {
          const loadResult = wc.loadURL('about:blank');
          if (loadResult && typeof loadResult.catch === 'function') {
            loadResult.catch(() => {});
          }
        } catch {
          // Non-fatal
        }
        await unloadedPromise;
        if (!wc.isDestroyed()) {
          try {
            wc.removeListener('will-prevent-unload', allowUnload);
          } catch {
            // Non-fatal
          }
        }
      }

      await flushDiscordSession();

      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.contentView.removeChildView(discordView);
        }
      } catch {
        // Non-fatal
      }

      if (!wc.isDestroyed()) {
        const closedPromise = waitForWebContentsEvent(
          wc,
          ['destroyed'],
          DISCORD_CLOSE_WAIT_MAX_MS
        );
        try {
          wc.close({ waitForBeforeUnload: true });
        } catch {
          // Non-fatal
        }
        await closedPromise;
      }
    }

    await Promise.all([
      flushDiscordSession({ settleMs: DISCORD_STORAGE_SETTLE_MS }),
      flushSpotifySession(),
    ]);

    hasFlushedOnQuit = true;
    allowWindowClose = true;

    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.destroy();
      } catch {
        // ignore
      }
    }
    app.quit();
  })();

  return shutdownPromise;
}

function isSpotifyAuthPopupUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'spotify.com' ||
      host.endsWith('.spotify.com') ||
      host === 'accounts.google.com' ||
      host === 'appleid.apple.com' ||
      host === 'facebook.com' ||
      host.endsWith('.facebook.com')
    );
  } catch {
    return false;
  }
}

async function flushSpotifySession() {
  if (!spotifySession) return;
  try {
    spotifySession.flushStorageData();
  } catch {
    // Non-fatal
  }
  try {
    await Promise.race([
      spotifySession.cookies.flushStore().catch(() => {}),
      sleep(1500),
    ]);
  } catch {
    // Non-fatal
  }
}

function scheduleFlushSpotifySession() {
  if (spotifyFlushTimer) {
    clearTimeout(spotifyFlushTimer);
  }
  spotifyFlushTimer = setTimeout(() => {
    spotifyFlushTimer = null;
    flushSpotifySession();
  }, DISCORD_FLUSH_DEBOUNCE_MS);
}

function configureSpotifySession() {
  if (spotifySession) return spotifySession;
  spotifySession = session.fromPartition(SPOTIFY_PARTITION);

  const cleanUserAgent = spotifySession
    .getUserAgent()
    .replace(/\s(?:defaultstack|Electron)\/[^\s]+/gi, '');
  spotifySession.setUserAgent(cleanUserAgent);

  spotifySession.cookies.on('changed', () => {
    scheduleFlushSpotifySession();
  });

  spotifySession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) => {
      if (!ALLOWED_SPOTIFY_PERMISSIONS.has(permission)) return false;
      const candidates = [
        details && details.securityOrigin,
        details && details.requestingUrl,
        details && details.embeddingOrigin,
        requestingOrigin,
        webContents && webContents.getURL ? webContents.getURL() : '',
      ].filter((c) => typeof c === 'string' && c.trim().length > 0);
      if (candidates.length === 0) {
        return permission === 'mediaKeySystem' || permission === 'media' || permission === 'audioCapture';
      }
      return candidates.some((origin) => isSpotifyOrigin(origin));
    }
  );

  spotifySession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      if (!ALLOWED_SPOTIFY_PERMISSIONS.has(permission)) {
        callback(false);
        return;
      }
      const candidates = [
        details && details.securityOrigin,
        details && details.requestingUrl,
        webContents && webContents.getURL ? webContents.getURL() : '',
      ].filter((c) => typeof c === 'string' && c.trim().length > 0);
      callback(candidates.length === 0 || candidates.some((origin) => isSpotifyOrigin(origin)));
    }
  );

  return spotifySession;
}

function scheduleFlushDiscordSession() {
  if (discordFlushTimer) {
    clearTimeout(discordFlushTimer);
  }
  discordFlushTimer = setTimeout(() => {
    discordFlushTimer = null;
    flushDiscordSession();
  }, DISCORD_FLUSH_DEBOUNCE_MS);
}

function configureDiscordSession() {
  if (discordSession) return discordSession;
  discordSession = session.fromPartition(DISCORD_PARTITION);

  const cleanUserAgent = discordSession
    .getUserAgent()
    .replace(/\s(?:defaultstack|Electron)\/[^\s]+/gi, '');
  discordSession.setUserAgent(cleanUserAgent);

  discordSession.cookies.on('changed', () => {
    scheduleFlushDiscordSession();
  });

  if (!discordPeriodicFlushTimer) {
    discordPeriodicFlushTimer = setInterval(() => {
      flushDiscordSession();
      flushSpotifySession();
    }, DISCORD_PERIODIC_FLUSH_MS);
    if (typeof discordPeriodicFlushTimer.unref === 'function') {
      discordPeriodicFlushTimer.unref();
    }
  }

  discordSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) => {
      const granted = shouldGrantDiscordPermission({
        permission,
        requestingOrigin,
        details,
        webContentsUrl: webContents && webContents.getURL ? webContents.getURL() : '',
        allowedPermissions: ALLOWED_DISCORD_PERMISSIONS,
      });
      if (DEBUG_DISCORD) {
        console.log('[discord:perm-check]', {
          permission,
          requestingOrigin,
          securityOrigin: details && details.securityOrigin,
          granted,
        });
      }
      return granted;
    }
  );

  discordSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      const granted = shouldGrantDiscordPermission({
        permission,
        requestingOrigin: '',
        details,
        webContentsUrl: webContents && webContents.getURL ? webContents.getURL() : '',
        allowedPermissions: ALLOWED_DISCORD_PERMISSIONS,
      });
      if (DEBUG_DISCORD) {
        console.log('[discord:perm-request]', {
          permission,
          requestingUrl: details && details.requestingUrl,
          securityOrigin: details && details.securityOrigin,
          mediaTypes: details && details.mediaTypes,
          granted,
        });
      }
      callback(granted);
    }
  );

  if (typeof discordSession.setDevicePermissionHandler === 'function') {
    discordSession.setDevicePermissionHandler((details) => {
      const deviceType = (details && details.deviceType) || '';
      if (
        deviceType === 'audioinput' ||
        deviceType === 'audiooutput' ||
        deviceType === 'videoinput'
      ) {
        return true;
      }
      return isDiscordOrigin((details && details.origin) || '');
    });
  }

  if (typeof discordSession.setDisplayMediaRequestHandler === 'function') {
    discordSession.setDisplayMediaRequestHandler(
      async (request, callback) => {
        let settled = false;
        const done = (streams) => {
          if (settled) return;
          settled = true;
          callback(streams);
        };
        try {
          const isWayland =
            process.platform === 'linux' &&
            Boolean(
              process.env.WAYLAND_DISPLAY ||
                process.env.XDG_SESSION_TYPE === 'wayland'
            );
          if (isWayland) {
            // Route Wayland display capture directly through Chromium's PipeWire /
            // XDG Desktop Portal picker instead of XWayland's black-screen X11 capture.
            done({ video: { id: 'screen:0:0', name: 'Entire Screen' } });
            return;
          }

          const sources = await desktopCapturer.getSources({
            types: ['screen', 'window'],
            thumbnailSize: { width: 320, height: 180 },
            fetchWindowIcons: true,
          });
          const filtered = sources.filter(
            (s) => s && s.id && s.name !== 'Share Your Screen'
          );
          if (filtered.length === 0) {
            done({});
            return;
          }

          const choice = await openScreenSharePicker(
            filtered,
            Boolean(request && request.audioRequested)
          );
          if (!choice || !choice.sourceId) {
            done({});
            return;
          }
          const selected = filtered.find((s) => s.id === choice.sourceId);
          if (!selected) {
            done({});
            return;
          }
          const streams = { video: selected };
          if (
            process.platform === 'win32' &&
            choice.shareAudio &&
            request &&
            request.audioRequested
          ) {
            streams.audio = 'loopback';
          }
          done(streams);
        } catch (err) {
          if (DEBUG_DISCORD) {
            console.warn('[discord:display-media]', err);
          }
          done({});
        }
      }
    );
  }

  return discordSession;
}

function getDividerSnapshot() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { divider0Y: 0, divider1Y: 0, dividerHeight: DIVIDER_HEIGHT };
  }
  const { width, height } = mainWindow.getContentBounds();
  const panels = computePanelBounds(width, height, panelRatios);
  return {
    divider0Y: panels.spotify.y,
    divider1Y: panels.temps.y,
    dividerHeight: DIVIDER_HEIGHT,
  };
}

function setChromeOnTop(onTop) {
  if (!mainWindow || mainWindow.isDestroyed() || !chromeView) return;
  try {
    if (onTop) {
      mainWindow.contentView.addChildView(chromeView);
    } else {
      mainWindow.contentView.addChildView(chromeView, 0);
    }
  } catch {
    // Ignore view reordering failures during shutdown
  }
}

function layoutViews() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const { width, height } = mainWindow.getContentBounds();
  const panels = computePanelBounds(width, height, panelRatios);

  if (chromeView) {
    chromeView.setBounds({ x: 0, y: 0, width, height });
    sendToView(chromeView, 'layout:dividers-update', {
      divider0Y: panels.spotify.y,
      divider1Y: panels.temps.y,
      dividerHeight: DIVIDER_HEIGHT,
    });
  }
  if (discordView) {
    discordView.setBounds(panels.discord);
  }
  const spotTop = panels.spotify.y + DIVIDER_HEIGHT;
  const spotHeight = Math.max(0, panels.spotify.height - DIVIDER_HEIGHT);
  if (activeSpotifyTab === 'jam') {
    if (spotifyWebView) {
      spotifyWebView.setVisible(false);
    }
    if (spotifyView) {
      spotifyView.setBounds({
        x: 0,
        y: spotTop,
        width,
        height: spotHeight,
      });
    }
  } else {
    const barH = Math.min(SPOTIFY_BAR_HEIGHT, spotHeight);
    if (spotifyView) {
      spotifyView.setBounds({
        x: 0,
        y: spotTop,
        width,
        height: barH,
      });
    }
    if (spotifyWebView) {
      spotifyWebView.setVisible(true);
      spotifyWebView.setBounds({
        x: 0,
        y: spotTop + barH,
        width,
        height: Math.max(0, spotHeight - barH),
      });
    }
  }
  if (tempsView) {
    tempsView.setBounds({
      x: 0,
      y: panels.temps.y + DIVIDER_HEIGHT,
      width,
      height: Math.max(0, panels.temps.height - DIVIDER_HEIGHT),
    });
  }
}

function sendToView(view, channel, payload) {
  if (!view || !view.webContents || view.webContents.isDestroyed()) return;
  view.webContents.send(channel, payload);
}

async function pollTempsOnce() {
  if (isPollingTemps || isQuitting) return;
  isPollingTemps = true;
  try {
    const data = await getTemperatures();
    latestTemps = data;
    sendToView(tempsView, 'temps-update', data);
  } catch {
    // sensors adapter already handles errors; keep loop alive
  } finally {
    isPollingTemps = false;
  }
}

function startTempsPolling() {
  stopTempsPolling();
  pollTempsOnce();
  tempsTimer = setInterval(pollTempsOnce, TEMPS_POLL_MS);
}

function stopTempsPolling() {
  if (tempsTimer) {
    clearInterval(tempsTimer);
    tempsTimer = null;
  }
}

function applyDividerStep(dividerIndex, deltaY) {
  if (!mainWindow || mainWindow.isDestroyed()) return panelRatios;
  if (!Number.isFinite(deltaY) || deltaY === 0) return panelRatios;
  const idx = Number(dividerIndex) === 1 ? 1 : 0;
  const { height } = mainWindow.getContentBounds();
  if (height <= 0) return panelRatios;
  const bounds = computePanelBounds(1, height, panelRatios);
  const currentY = idx === 0 ? bounds.spotify.y : bounds.temps.y;
  const targetY = currentY + deltaY;
  panelRatios = adjustRatiosFromDivider(panelRatios, idx, targetY, height);
  layoutViews();
  return panelRatios;
}

function registerIpcHandlers() {
  ipcMain.handle('temps-get', async () => {
    if (latestTemps) return latestTemps;
    latestTemps = await getTemperatures();
    return latestTemps;
  });

  ipcMain.handle('layout:get-dividers', () => {
    return getDividerSnapshot();
  });

  ipcMain.on('layout:drag-start', () => {
    isDraggingDivider = true;
    setChromeOnTop(true);
  });

  ipcMain.on('layout:set-divider', (_event, dividerIndex, targetY) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!Number.isFinite(targetY)) return;
    const idx = Number(dividerIndex) === 1 ? 1 : 0;
    const { height } = mainWindow.getContentBounds();
    if (height <= 0) return;
    panelRatios = adjustRatiosFromDivider(panelRatios, idx, targetY, height);
    layoutViews();
  });

  ipcMain.handle('layout:nudge', (_event, dividerIndex, deltaY) => {
    const next = applyDividerStep(dividerIndex, deltaY);
    persistWindowState();
    return next;
  });

  ipcMain.on('layout:drag-end', () => {
    isDraggingDivider = false;
    setChromeOnTop(false);
    persistWindowState();
  });

  ipcMain.on('layout:reset', () => {
    panelRatios = [...DEFAULT_PANEL_RATIOS];
    layoutViews();
    persistWindowState();
  });

  ipcMain.handle('screen-picker:get-sources', () => {
    if (!screenPickerState) {
      return {
        sources: [],
        audioRequested: false,
        supportsSystemAudio: process.platform === 'win32',
      };
    }
    return {
      sources: screenPickerState.serializedSources,
      audioRequested: screenPickerState.audioRequested,
      supportsSystemAudio: process.platform === 'win32',
    };
  });

  ipcMain.handle('screen-picker:select', (_event, choice) => {
    closeScreenPicker(choice);
    return true;
  });

  ipcMain.handle('screen-picker:cancel', () => {
    closeScreenPicker(null);
    return true;
  });

  ipcMain.handle('spotify:get-state', () => {
    return spotifyController ? spotifyController.getState() : null;
  });

  ipcMain.handle('spotify:set-tab', (_event, tab) => {
    activeSpotifyTab = tab === 'jam' ? 'jam' : 'spotify';
    layoutViews();
    return activeSpotifyTab;
  });

  ipcMain.handle('spotify:web-action', (_event, action) => {
    const wc =
      spotifyWebView && spotifyWebView.webContents && !spotifyWebView.webContents.isDestroyed()
        ? spotifyWebView.webContents
        : null;
    if (wc) {
      if (action === 'reload') {
        wc.reload();
      } else if (action === 'back' && wc.canGoBack()) {
        wc.goBack();
      } else if (action === 'zoom-in') {
        spotifyZoomFactor = Math.min(1.25, Math.round((spotifyZoomFactor + 0.05) * 100) / 100);
        wc.setZoomFactor(spotifyZoomFactor);
      } else if (action === 'zoom-out') {
        spotifyZoomFactor = Math.max(0.6, Math.round((spotifyZoomFactor - 0.05) * 100) / 100);
        wc.setZoomFactor(spotifyZoomFactor);
      } else if (action === 'zoom-reset') {
        spotifyZoomFactor = DEFAULT_SPOTIFY_ZOOM;
        wc.setZoomFactor(spotifyZoomFactor);
      }
    }
    return { zoomFactor: spotifyZoomFactor };
  });

  ipcMain.handle('spotify:get-current-track', async () => {
    if (!spotifyController || typeof spotifyController.getPlaybackOnce !== 'function') {
      return null;
    }
    return spotifyController.getPlaybackOnce();
  });

  ipcMain.handle('spotify:get-track-by-id', async (_event, trackId) => {
    if (!spotifyController || typeof spotifyController.getTrackById !== 'function') {
      return { track: null, error: 'Spotify API controller unavailable.' };
    }
    return spotifyController.getTrackById(trackId);
  });

  ipcMain.handle('spotify:launch', () => {
    return spotifyController ? spotifyController.launch() : null;
  });

  ipcMain.handle('spotify:connect', (_event, clientId) => {
    return spotifyController ? spotifyController.connect(clientId) : null;
  });

  ipcMain.handle('spotify:disconnect', () => {
    return spotifyController ? spotifyController.disconnect() : null;
  });

  ipcMain.handle('spotify:get-access-token', () => {
    return spotifyController
      ? spotifyController.getAccessToken()
      : { token: '', error: 'Spotify controller unavailable.' };
  });

  ipcMain.handle('spotify:register-device', (_event, deviceId) => {
    return spotifyController
      ? spotifyController.registerLocalDevice(deviceId)
      : null;
  });

  ipcMain.on('spotify:sync-sdk-state', (_event, snapshot) => {
    if (spotifyController && typeof spotifyController.updateLocalPlayback === 'function') {
      spotifyController.updateLocalPlayback(snapshot);
    }
  });

  ipcMain.on('spotify:save-volume', (_event, percent) => {
    if (spotifyController && typeof spotifyController.setSavedVolume === 'function') {
      spotifyController.setSavedVolume(percent);
    }
  });

  ipcMain.handle('spotify:command', (_event, action, payload) => {
    return spotifyController ? spotifyController.command(action, payload) : null;
  });

  ipcMain.handle('spotify:get-playlists', () => {
    return spotifyController ? spotifyController.getPlaylists() : { playlists: [] };
  });

  ipcMain.handle('spotify:get-playlist-tracks', (_event, playlistId) => {
    return spotifyController
      ? spotifyController.getPlaylistTracks(playlistId)
      : { tracks: [] };
  });

  ipcMain.handle('spotify:search', (_event, query) => {
    return spotifyController
      ? spotifyController.search(query)
      : { tracks: [], playlists: [] };
  });

  ipcMain.handle('spotify:get-queue', () => {
    return spotifyController
      ? spotifyController.getQueue()
      : { currentlyPlaying: null, queue: [] };
  });

  ipcMain.handle('jam:get-state', () => {
    return jamController ? jamController.getState() : null;
  });

  ipcMain.handle('jam:configure', (_event, config) => {
    return jamController ? jamController.configure(config) : null;
  });

  ipcMain.handle('jam:join', () => {
    return jamController ? jamController.join() : null;
  });

  ipcMain.handle('jam:leave', () => {
    return jamController ? jamController.leave() : null;
  });

  ipcMain.handle('jam:action', (_event, action, payload) => {
    return jamController ? jamController.action(action, payload) : null;
  });
}

function createWindow() {
  const savedSettings = loadSettings(getSettingsPath());
  panelRatios = normalizePanelRatios(savedSettings.panelRatios);
  const { bounds, isMaximized } = resolveWindowBounds(
    savedSettings,
    screen.getAllDisplays(),
    screen.getPrimaryDisplay()
  );
  lastNormalBounds = { ...bounds };
  const preloadPath = path.join(__dirname, 'preload.js');

  mainWindow = new BaseWindow({
    ...bounds,
    title: 'defaultstack',
    backgroundColor: '#0e1015',
    autoHideMenuBar: true,
    show: true,
  });

  const ses = configureDiscordSession();

  discordView = new WebContentsView({
    webPreferences: {
      session: ses,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  discordView.webContents.setUserAgent(ses.getUserAgent());
  discordView.webContents.setAudioMuted(false);

  discordView.webContents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown') return;
    const isToggleDevTools =
      input.key === 'F12' ||
      ((input.control || input.meta) && input.shift && input.key.toLowerCase() === 'i');
    if (isToggleDevTools) {
      discordView.webContents.toggleDevTools({ mode: 'detach' });
    }
  });

  if (DEBUG_DISCORD) {
    discordView.webContents.on('console-message', (_event, level, message) => {
      if (level >= 2) {
        console.warn(`[discord:console:${level}] ${message}`);
      }
    });
  }

  discordView.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (isDiscordOrigin(url)) {
        return { action: 'allow' };
      }
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(url);
      }
    } catch {
      // ignore invalid URL
    }
    return { action: 'deny' };
  });

  discordView.webContents.on('did-finish-load', scheduleFlushDiscordSession);
  discordView.webContents.on('did-navigate-in-page', scheduleFlushDiscordSession);

  discordView.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      if (isClosingGracefully || !isMainFrame || errorCode === -3) return;
      if (!discordView || discordView.webContents.isDestroyed()) return;
      discordView.webContents.loadURL(
        renderDiscordErrorPage(errorCode, errorDescription)
      );
    }
  );

  spotifyView = new WebContentsView({
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  spotifyView.webContents.setAudioMuted(false);

  const spotifySes = configureSpotifySession();
  spotifyWebView = new WebContentsView({
    webPreferences: {
      session: spotifySes,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      plugins: true,
      backgroundThrottling: false,
    },
  });
  spotifyWebView.webContents.setUserAgent(spotifySes.getUserAgent());
  spotifyWebView.webContents.setAudioMuted(false);
  spotifyWebView.webContents.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown') return;
    const isToggleDevTools =
      input.key === 'F12' ||
      ((input.control || input.meta) && input.shift && input.key.toLowerCase() === 'i');
    if (isToggleDevTools) {
      spotifyWebView.webContents.toggleDevTools({ mode: 'detach' });
    }
  });
  spotifyWebView.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (isSpotifyAuthPopupUrl(url)) {
        return { action: 'allow' };
      }
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        shell.openExternal(url);
      }
    } catch {
      // ignore invalid URL
    }
    return { action: 'deny' };
  });
  const applySpotifyZoom = () => {
    if (spotifyWebView && !spotifyWebView.webContents.isDestroyed()) {
      spotifyWebView.webContents.setZoomFactor(spotifyZoomFactor);
    }
  };
  spotifyWebView.webContents.on('dom-ready', applySpotifyZoom);
  spotifyWebView.webContents.on('did-finish-load', () => {
    applySpotifyZoom();
    scheduleFlushSpotifySession();
  });
  spotifyWebView.webContents.on('did-navigate-in-page', scheduleFlushSpotifySession);

  tempsView = new WebContentsView({
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  chromeView = new WebContentsView({
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  chromeView.setBackgroundColor('#00000000');

  mainWindow.contentView.addChildView(chromeView);
  mainWindow.contentView.addChildView(discordView);
  mainWindow.contentView.addChildView(spotifyView);
  mainWindow.contentView.addChildView(spotifyWebView);
  mainWindow.contentView.addChildView(tempsView);

  if (isMaximized) {
    mainWindow.maximize();
  }

  // Ensure all views have non-zero bounds before loading pages
  layoutViews();

  loadLocalPanel(chromeView, 'chrome');
  discordView.webContents.loadURL(DISCORD_URL);
  loadLocalPanel(spotifyView, 'spotify');
  spotifyWebView.webContents.loadURL(SPOTIFY_URL);
  loadLocalPanel(tempsView, 'temps');

  chromeView.webContents.on('did-finish-load', () => {
    sendToView(chromeView, 'layout:dividers-update', getDividerSnapshot());
  });

  spotifyView.webContents.on('did-finish-load', () => {
    if (spotifyController) {
      sendToView(spotifyView, 'spotify:state-update', spotifyController.getState());
    }
    if (jamController) {
      sendToView(spotifyView, 'jam:state-update', jamController.getState());
    }
  });

  tempsView.webContents.on('did-finish-load', () => {
    if (latestTemps) {
      sendToView(tempsView, 'temps-update', latestTemps);
    }
  });

  for (const event of [
    'resize',
    'maximize',
    'unmaximize',
    'enter-full-screen',
    'leave-full-screen',
  ]) {
    mainWindow.on(event, layoutViews);
  }

  mainWindow.on('move', schedulePersistWindowState);
  mainWindow.on('resize', schedulePersistWindowState);

  mainWindow.on('close', (event) => {
    if (!allowWindowClose) {
      event.preventDefault();
      gracefulShutdown();
      return;
    }
  });

  mainWindow.on('blur', () => {
    if (isDraggingDivider) {
      isDraggingDivider = false;
      setChromeOnTop(false);
      persistWindowState();
    }
  });

  mainWindow.on('closed', () => {
    stopTempsPolling();
    if (spotifyController) {
      spotifyController.stopPolling();
    }
    closeScreenPicker(null);
    isDraggingDivider = false;
    chromeView = null;
    discordView = null;
    spotifyView = null;
    spotifyWebView = null;
    tempsView = null;
    mainWindow = null;
  });

  startTempsPolling();
}

app.whenReady().then(async () => {
  configureDefaultSessionPermissions();

  if (components && typeof components.whenReady === 'function') {
    try {
      await components.whenReady();
      if (DEBUG_DISCORD && typeof components.status === 'function') {
        console.log('[widevine:status]', components.status());
      }
    } catch (err) {
      console.warn('[widevine] initialization failed:', err instanceof Error ? err.message : err);
    }
  }

  await startLocalRendererServer();

  spotifyController = createSpotifyController({
    loadVolume() {
      const saved = loadSettings(getSettingsPath());
      return saved && typeof saved.spotifyVolume === 'number' ? saved.spotifyVolume : null;
    },
    saveVolume(spotifyVolume) {
      const existing = loadSettings(getSettingsPath());
      saveSettings(getSettingsPath(), { ...existing, spotifyVolume });
    },
    onStateChange(state) {
      sendToView(spotifyView, 'spotify:state-update', state);
    },
  });
  await spotifyController.init();

  jamController = createJamController({
    spotifyController,
    loadConfig() {
      const saved = loadSettings(getSettingsPath());
      return saved && saved.jamConfig ? saved.jamConfig : null;
    },
    saveConfig(jamConfig) {
      const existing = loadSettings(getSettingsPath());
      saveSettings(getSettingsPath(), { ...existing, jamConfig });
    },
    onStateChange(state) {
      sendToView(spotifyView, 'jam:state-update', state);
    },
  });
  jamController.init();

  registerIpcHandlers();
  createWindow();
});

app.on('before-quit', (event) => {
  if (!hasFlushedOnQuit) {
    event.preventDefault();
    gracefulShutdown();
    return;
  }
  runShutdownCleanup();
});

function handleTerminationSignal() {
  const forceExitTimer = setTimeout(() => {
    process.exit(0);
  }, 4000);
  if (typeof forceExitTimer.unref === 'function') {
    forceExitTimer.unref();
  }
  gracefulShutdown();
}

process.on('SIGINT', handleTerminationSignal);
process.on('SIGTERM', handleTerminationSignal);

app.on('window-all-closed', () => {
  if (isClosingGracefully && !hasFlushedOnQuit) {
    return;
  }
  app.quit();
});
