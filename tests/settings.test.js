'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  DEFAULT_PANEL_RATIOS,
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
} = require('../electron/settings');

const primaryLandscape = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
};

const secondaryVertical = {
  id: 2,
  bounds: { x: 1920, y: 0, width: 1080, height: 1920 },
  workArea: { x: 1920, y: 0, width: 1080, height: 1880 },
};

test('resolveWindowBounds restores valid saved bounds when visible on a connected display', () => {
  const saved = {
    windowBounds: { x: 2000, y: 100, width: 800, height: 1400 },
    isMaximized: true,
  };

  const result = resolveWindowBounds(
    saved,
    [primaryLandscape, secondaryVertical],
    primaryLandscape
  );

  assert.deepEqual(result, {
    bounds: { x: 2000, y: 100, width: 800, height: 1400 },
    isMaximized: true,
  });
});

test('resolveWindowBounds falls back to secondary vertical display when saved bounds are off-screen', () => {
  const saved = {
    windowBounds: { x: 5000, y: 200, width: 800, height: 1400 },
    isMaximized: true,
  };

  assert.equal(
    isBoundsVisibleOnDisplays(saved.windowBounds, [primaryLandscape, secondaryVertical]),
    false
  );

  const result = resolveWindowBounds(
    saved,
    [primaryLandscape, secondaryVertical],
    primaryLandscape
  );

  assert.deepEqual(result, {
    bounds: { ...secondaryVertical.workArea },
    isMaximized: false,
  });
});

test('resolveWindowBounds auto-selects secondary vertical display on first run', () => {
  const result = resolveWindowBounds(
    {},
    [primaryLandscape, secondaryVertical],
    primaryLandscape
  );

  assert.deepEqual(result, {
    bounds: { ...secondaryVertical.workArea },
    isMaximized: false,
  });
});

test('saveSettings and loadSettings round-trip JSON safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'defaultstack-settings-'));
  const filePath = path.join(tmpDir, 'nested', 'settings.json');
  try {
    assert.deepEqual(loadSettings(filePath), {});

    const payload = {
      windowBounds: { x: 100, y: 50, width: 640, height: 1000 },
      isMaximized: false,
    };
    assert.equal(saveSettings(filePath, payload), true);
    assert.deepEqual(loadSettings(filePath), payload);

    fs.writeFileSync(filePath, '{corrupt json', 'utf8');
    assert.deepEqual(loadSettings(filePath), {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computePanelBounds applies 60/20/20 vertical split with zero gaps', () => {
  const b1 = computePanelBounds(1080, 1920);
  assert.deepEqual(b1.discord, { x: 0, y: 0, width: 1080, height: 1152 });
  assert.deepEqual(b1.spotify, { x: 0, y: 1152, width: 1080, height: 384 });
  assert.deepEqual(b1.temps, { x: 0, y: 1536, width: 1080, height: 384 });
  assert.equal(b1.discord.height + b1.spotify.height + b1.temps.height, 1920);

  const b2 = computePanelBounds(600, 1001);
  assert.equal(b2.discord.height, 601);
  assert.equal(b2.spotify.height, 200);
  assert.equal(b2.temps.height, 200);
  assert.equal(b2.discord.height + b2.spotify.height + b2.temps.height, 1001);
  assert.equal(b2.temps.y, b2.spotify.y + b2.spotify.height);

  const custom = computePanelBounds(1080, 1000, [0.5, 0.3, 0.2]);
  assert.equal(custom.discord.height, 500);
  assert.equal(custom.spotify.height, 300);
  assert.equal(custom.temps.height, 200);

  // Enforce 200px default minimum height on a 900px window with 60/20/20 ratios
  const minEnforced = computePanelBounds(600, 900, [0.6, 0.2, 0.2]);
  assert.equal(minEnforced.discord.height, 500);
  assert.equal(minEnforced.spotify.height, 200);
  assert.equal(minEnforced.temps.height, 200);

  // Gracefully divide windows shorter than 3 * 200px
  const shortWin = computePanelBounds(600, 480, [0.6, 0.2, 0.2]);
  assert.equal(shortWin.discord.height, 160);
  assert.equal(shortWin.spotify.height, 160);
  assert.equal(shortWin.temps.height, 160);
});

test('normalizePanelRatios clamps values and falls back to defaults', () => {
  assert.deepEqual(normalizePanelRatios(null), DEFAULT_PANEL_RATIOS);
  assert.deepEqual(normalizePanelRatios([0, 1, 1]), DEFAULT_PANEL_RATIOS);
  assert.deepEqual(normalizePanelRatios([0.5, 0.5]), DEFAULT_PANEL_RATIOS);

  const norm = normalizePanelRatios([10, 0.001, 0.5]);
  assert.ok(Math.abs(norm[0] + norm[1] + norm[2] - 1) < 1e-9);
  assert.ok(norm[1] > 0.02);
});

test('adjustRatiosFromDivider enforces 200px min height with cascading push-through', () => {
  // Divider 0 upward shrinks Discord to 200px (cannot go below 200px)
  const r0Min = adjustRatiosFromDivider([0.6, 0.2, 0.2], 0, 10, 1000);
  const b0Min = computePanelBounds(600, 1000, r0Min);
  assert.equal(b0Min.discord.height, 200);
  assert.equal(b0Min.spotify.height, 600);
  assert.equal(b0Min.temps.height, 200);

  // Divider 0 downward from 600/200/200 pushes through Spotify (200) -> maxes Discord at 600
  const r0Max = adjustRatiosFromDivider([0.6, 0.2, 0.2], 0, 800, 1000);
  const b0Max = computePanelBounds(600, 1000, r0Max);
  assert.equal(b0Max.discord.height, 600);
  assert.equal(b0Max.spotify.height, 200);
  assert.equal(b0Max.temps.height, 200);

  // Divider 0 downward cascades into Temps when Temps > 200px
  const r0Cascade = adjustRatiosFromDivider([0.4, 0.3, 0.3], 0, 600, 1000);
  const b0Cascade = computePanelBounds(600, 1000, r0Cascade);
  assert.equal(b0Cascade.discord.height, 600);
  assert.equal(b0Cascade.spotify.height, 200);
  assert.equal(b0Cascade.temps.height, 200);

  // Divider 1 upward cascades through Spotify (200px) into Discord (200px) so Temps grows to 600px
  const r1Cascade = adjustRatiosFromDivider([0.6, 0.2, 0.2], 1, 400, 1000);
  const b1Cascade = computePanelBounds(600, 1000, r1Cascade);
  assert.equal(b1Cascade.discord.height, 200);
  assert.equal(b1Cascade.spotify.height, 200);
  assert.equal(b1Cascade.temps.height, 600);

  // Divider 1 upward stays anchored when Spotify still has room above 200px
  const r1Mid = adjustRatiosFromDivider([0.4, 0.4, 0.2], 1, 650, 1000);
  const b1Mid = computePanelBounds(600, 1000, r1Mid);
  assert.equal(b1Mid.discord.height, 400);
  assert.equal(b1Mid.spotify.height, 250);
  assert.equal(b1Mid.temps.height, 350);

  // Divider 1 downward clamps Temps at 200px
  const r1Max = adjustRatiosFromDivider([0.6, 0.2, 0.2], 1, 999, 1000);
  const b1Max = computePanelBounds(600, 1000, r1Max);
  assert.equal(b1Max.discord.height, 600);
  assert.equal(b1Max.spotify.height, 200);
  assert.equal(b1Max.temps.height, 200);
});

test('isDiscordOrigin accepts HTTPS Discord domains and blob origins', () => {
  assert.equal(isDiscordOrigin('https://discord.com/app'), true);
  assert.equal(isDiscordOrigin('blob:https://discord.com/1234-5678'), true);
  assert.equal(isDiscordOrigin('https://ptb.discord.com/channels/@me'), true);
  assert.equal(isDiscordOrigin('https://cdn.discordapp.com/avatars/1/a.png'), true);
  assert.equal(isDiscordOrigin('https://discordapp.com/login'), true);
  assert.equal(isDiscordOrigin('http://discord.com/app'), false);
  assert.equal(isDiscordOrigin('https://evil-discord.com'), false);
  assert.equal(isDiscordOrigin('https://discord.com.evil.example'), false);
  assert.equal(isDiscordOrigin(''), false);
  assert.equal(isDiscordOrigin('not-a-url'), false);
});

test('isSpotifyOrigin accepts HTTPS Spotify and scdn domains and blob origins', () => {
  assert.equal(isSpotifyOrigin('https://open.spotify.com/'), true);
  assert.equal(isSpotifyOrigin('https://accounts.spotify.com/authorize'), true);
  assert.equal(isSpotifyOrigin('https://sdk.scdn.co/spotify-player.js'), true);
  assert.equal(isSpotifyOrigin('blob:https://open.spotify.com/abc-123'), true);
  assert.equal(isSpotifyOrigin('http://open.spotify.com/'), false);
  assert.equal(isSpotifyOrigin('https://evil-spotify.com/'), false);
  assert.equal(isSpotifyOrigin('https://spotify.com.evil.example/'), false);
  assert.equal(isSpotifyOrigin(''), false);
});

test('shouldGrantDiscordPermission handles Electron 45 securityOrigin and empty internal media checks', () => {
  const allowed = new Set(['media', 'audioCapture', 'speaker-selection', 'notifications']);

  // Electron 45 often passes requestingOrigin='' and puts origin in details.securityOrigin
  assert.equal(
    shouldGrantDiscordPermission({
      permission: 'media',
      requestingOrigin: '',
      webContentsUrl: '',
      details: { securityOrigin: 'https://discord.com', mediaType: 'audio' },
      allowedPermissions: allowed,
    }),
    true
  );

  // Internal WebRTC device check with no origin metadata on dedicated discordSession
  assert.equal(
    shouldGrantDiscordPermission({
      permission: 'media',
      requestingOrigin: '',
      webContentsUrl: '',
      details: {},
      allowedPermissions: allowed,
    }),
    true
  );

  // Reject untrusted origins even for media
  assert.equal(
    shouldGrantDiscordPermission({
      permission: 'media',
      requestingOrigin: 'https://evil.example',
      webContentsUrl: '',
      details: { securityOrigin: 'https://evil.example' },
      allowedPermissions: allowed,
    }),
    false
  );

  // Reject non-allowlisted permissions even on discord.com
  assert.equal(
    shouldGrantDiscordPermission({
      permission: 'geolocation',
      requestingOrigin: 'https://discord.com',
      webContentsUrl: 'https://discord.com/app',
      details: {},
      allowedPermissions: allowed,
    }),
    false
  );

  // Grant display-capture with omitted origin metadata on dedicated discordSession
  const allowedWithDisplay = new Set([...allowed, 'display-capture']);
  assert.equal(
    shouldGrantDiscordPermission({
      permission: 'display-capture',
      requestingOrigin: '',
      webContentsUrl: '',
      details: {},
      allowedPermissions: allowedWithDisplay,
    }),
    true
  );
});

test('supportsSystemAudioCapture and buildDisplayMediaStreams handle Windows, Linux X11, and Wayland', () => {
  assert.equal(supportsSystemAudioCapture('win32'), true);
  assert.equal(supportsSystemAudioCapture('linux'), true);

  const mockSource = { id: 'screen:1:0', name: 'Display 1' };

  // Wayland with audio requested vs not requested
  assert.deepEqual(
    buildDisplayMediaStreams({
      platform: 'linux',
      isWayland: true,
      audioRequested: true,
    }),
    { video: { id: 'screen:0:0', name: 'Entire Screen' }, audio: 'loopback' }
  );
  assert.deepEqual(
    buildDisplayMediaStreams({
      platform: 'linux',
      isWayland: true,
      audioRequested: false,
    }),
    { video: { id: 'screen:0:0', name: 'Entire Screen' } }
  );

  // Linux X11 with shareAudio true vs false
  assert.deepEqual(
    buildDisplayMediaStreams({
      platform: 'linux',
      isWayland: false,
      selectedSource: mockSource,
      shareAudio: true,
      audioRequested: true,
    }),
    { video: mockSource, audio: 'loopback' }
  );
  assert.deepEqual(
    buildDisplayMediaStreams({
      platform: 'linux',
      isWayland: false,
      selectedSource: mockSource,
      shareAudio: false,
      audioRequested: true,
    }),
    { video: mockSource }
  );

  // Windows with shareAudio true vs false
  assert.deepEqual(
    buildDisplayMediaStreams({
      platform: 'win32',
      isWayland: false,
      selectedSource: mockSource,
      shareAudio: true,
      audioRequested: true,
    }),
    { video: mockSource, audio: 'loopback' }
  );
  assert.deepEqual(
    buildDisplayMediaStreams({
      platform: 'win32',
      isWayland: false,
      selectedSource: mockSource,
      shareAudio: false,
      audioRequested: true,
    }),
    { video: mockSource }
  );

  // Missing selectedSource outside Wayland returns empty object
  assert.deepEqual(
    buildDisplayMediaStreams({
      platform: 'win32',
      isWayland: false,
      selectedSource: null,
      shareAudio: true,
      audioRequested: true,
    }),
    {}
  );
});

test('normalizeSpotifyVolume clamps, preserves mute, and falls back to default', () => {
  assert.equal(DEFAULT_SPOTIFY_VOLUME, 30);
  assert.equal(normalizeSpotifyVolume(45), 45);
  assert.equal(normalizeSpotifyVolume(0), 0);
  assert.equal(normalizeSpotifyVolume(42.6), 43);
  assert.equal(normalizeSpotifyVolume(-15), 0);
  assert.equal(normalizeSpotifyVolume(150), 100);
  assert.equal(normalizeSpotifyVolume(null), DEFAULT_SPOTIFY_VOLUME);
  assert.equal(normalizeSpotifyVolume(undefined), DEFAULT_SPOTIFY_VOLUME);
  assert.equal(normalizeSpotifyVolume(''), DEFAULT_SPOTIFY_VOLUME);
  assert.equal(normalizeSpotifyVolume('abc'), DEFAULT_SPOTIFY_VOLUME);
});
