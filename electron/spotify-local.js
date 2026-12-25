'use strict';

const { execFile, spawn } = require('child_process');
const { shell } = require('electron');

const DEFAULT_MPRIS_SERVICE = 'org.mpris.MediaPlayer2.spotify';
const MPRIS_OBJECT_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_ROOT_IFACE = 'org.mpris.MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const DBUS_PROPS_IFACE = 'org.freedesktop.DBus.Properties';
const EXEC_TIMEOUT_MS = 2500;

function execFilePromise(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: EXEC_TIMEOUT_MS, ...options }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        err.stdout = stdout;
        return reject(err);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function normalizeArtUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';

  const openSpotifyImage = trimmed.match(/^https?:\/\/open\.spotify\.com\/image\/([A-Za-z0-9]+)(?:\?.*)?$/i);
  if (openSpotifyImage) {
    return `https://i.scdn.co/image/${openSpotifyImage[1]}`;
  }

  if (
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://') ||
    trimmed.startsWith('data:image/') ||
    trimmed.startsWith('file://')
  ) {
    return trimmed;
  }

  return '';
}

function emptyLocalState(deviceName = 'Spotify Desktop') {
  return {
    running: false,
    deviceName,
    trackId: '',
    serviceName: '',
    playback: null,
  };
}

function findSpotifyMprisService(busList) {
  if (!Array.isArray(busList)) return '';

  const names = busList
    .map((entry) => (typeof entry === 'string' ? entry : entry && entry.name))
    .filter((name) => typeof name === 'string' && name.length > 0);

  if (names.includes(DEFAULT_MPRIS_SERVICE)) {
    return DEFAULT_MPRIS_SERVICE;
  }

  const matched = names.find((name) =>
    /^org\.mpris\.MediaPlayer2\.spotify(?:\b|[._-]|d)/i.test(name)
  );
  return matched || '';
}

function unwrapBusctlVariant(val) {
  if (val && typeof val === 'object' && 'type' in val && 'data' in val) {
    return val.data;
  }
  return val;
}

function parseBusctlMprisPayload(rawJson, serviceName = DEFAULT_MPRIS_SERVICE) {
  const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  if (!parsed || typeof parsed !== 'object') {
    return emptyLocalState();
  }

  const props =
    Array.isArray(parsed.data) && parsed.data[0] && typeof parsed.data[0] === 'object'
      ? parsed.data[0]
      : parsed;

  const playbackStatus = String(unwrapBusctlVariant(props.PlaybackStatus) || '');
  const loopStatus = String(unwrapBusctlVariant(props.LoopStatus) || 'None');
  const shuffleRaw = unwrapBusctlVariant(props.Shuffle);
  const volumeRaw = unwrapBusctlVariant(props.Volume);
  const positionRaw = unwrapBusctlVariant(props.Position);
  const metadataRaw = unwrapBusctlVariant(props.Metadata);
  const metadata = metadataRaw && typeof metadataRaw === 'object' ? metadataRaw : {};

  const title = String(unwrapBusctlVariant(metadata['xesam:title']) || '').trim();
  const artistsRaw = unwrapBusctlVariant(metadata['xesam:artist']);
  const artists = Array.isArray(artistsRaw)
    ? artistsRaw.map((a) => String(a || '').trim()).filter(Boolean).join(', ')
    : String(artistsRaw || '').trim();
  const albumName = String(unwrapBusctlVariant(metadata['xesam:album']) || '').trim();
  const albumArt = normalizeArtUrl(String(unwrapBusctlVariant(metadata['mpris:artUrl']) || ''));
  const lengthRaw = Number(unwrapBusctlVariant(metadata['mpris:length']) || 0);
  const trackId = String(unwrapBusctlVariant(metadata['mpris:trackid']) || '');

  const durationMs = Number.isFinite(lengthRaw) && lengthRaw > 0 ? Math.floor(lengthRaw / 1000) : 0;
  const progressMs =
    typeof positionRaw === 'number' && Number.isFinite(positionRaw) && positionRaw >= 0
      ? Math.floor(positionRaw / 1000)
      : 0;

  let repeatState = 'off';
  if (loopStatus === 'Track') repeatState = 'track';
  else if (loopStatus === 'Playlist') repeatState = 'context';

  const volumePercent =
    typeof volumeRaw === 'number' && Number.isFinite(volumeRaw)
      ? Math.max(0, Math.min(100, Math.round(volumeRaw * 100)))
      : null;

  const deviceName = 'Spotify Desktop';

  return {
    running: true,
    deviceName,
    trackId,
    serviceName: serviceName || DEFAULT_MPRIS_SERVICE,
    playback: {
      isPlaying: playbackStatus === 'Playing',
      trackName: title,
      artists,
      albumName,
      albumArt,
      progressMs,
      durationMs,
      shuffleState: Boolean(shuffleRaw),
      repeatState,
      volumePercent,
      deviceName,
    },
  };
}

function parseMacOsSpotifyJson(rawJson) {
  const data = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  if (!data || !data.running) {
    return emptyLocalState();
  }

  const positionSec = Number(data.playerPosition || 0);
  const durationMs = Number(data.durationMs || 0);
  const volumeRaw = data.soundVolume;
  const volumePercent =
    typeof volumeRaw === 'number' && Number.isFinite(volumeRaw)
      ? Math.max(0, Math.min(100, Math.round(volumeRaw)))
      : null;

  const deviceName = 'Spotify Desktop';
  const trackName = String(data.trackName || '').trim();

  return {
    running: true,
    deviceName,
    trackId: String(data.trackId || ''),
    serviceName: 'macos-jxa',
    playback: {
      isPlaying: data.playerState === 'playing',
      trackName,
      artists: String(data.artists || '').trim(),
      albumName: String(data.albumName || '').trim(),
      albumArt: normalizeArtUrl(String(data.albumArt || '')),
      progressMs: Number.isFinite(positionSec) && positionSec >= 0 ? Math.floor(positionSec * 1000) : 0,
      durationMs: Number.isFinite(durationMs) && durationMs > 0 ? Math.floor(durationMs) : 0,
      shuffleState: Boolean(data.shuffling),
      repeatState: data.repeating ? 'context' : 'off',
      volumePercent,
      deviceName,
    },
  };
}

function parseWindowsSmtcJson(rawJson) {
  const data = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  if (!data || !data.running) {
    return emptyLocalState();
  }

  const status = String(data.playbackStatus || '');
  const repeatRaw = String(data.repeatMode || 'None');
  let repeatState = 'off';
  if (/track/i.test(repeatRaw)) repeatState = 'track';
  else if (/list|context/i.test(repeatRaw)) repeatState = 'context';

  const progressMs = Number(data.positionMs || 0);
  const durationMs = Number(data.durationMs || 0);
  const deviceName = 'Spotify Desktop';

  return {
    running: true,
    deviceName,
    trackId: '',
    serviceName: 'windows-smtc',
    playback: {
      isPlaying: /playing/i.test(status),
      trackName: String(data.title || '').trim(),
      artists: String(data.artist || '').trim(),
      albumName: String(data.albumTitle || '').trim(),
      albumArt: normalizeArtUrl(String(data.albumArt || '')),
      progressMs: Number.isFinite(progressMs) && progressMs >= 0 ? Math.floor(progressMs) : 0,
      durationMs: Number.isFinite(durationMs) && durationMs > 0 ? Math.floor(durationMs) : 0,
      shuffleState: Boolean(data.shuffleActive),
      repeatState,
      volumePercent: null,
      deviceName,
    },
  };
}

async function queryLinuxBusctlProps(serviceName) {
  const { stdout } = await execFilePromise('busctl', [
    '--user',
    '--json=short',
    'call',
    serviceName,
    MPRIS_OBJECT_PATH,
    DBUS_PROPS_IFACE,
    'GetAll',
    's',
    MPRIS_PLAYER_IFACE,
  ]);
  return stdout;
}

async function resolveLinuxService() {
  try {
    const raw = await queryLinuxBusctlProps(DEFAULT_MPRIS_SERVICE);
    return { serviceName: DEFAULT_MPRIS_SERVICE, raw };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw err;
    }
  }

  const { stdout } = await execFilePromise('busctl', [
    '--user',
    '--json=short',
    'list',
  ]);
  const busList = JSON.parse(stdout || '[]');
  const serviceName = findSpotifyMprisService(busList);
  if (!serviceName) return null;

  const raw = await queryLinuxBusctlProps(serviceName);
  return { serviceName, raw };
}

async function readLinuxPositionMs(serviceName) {
  try {
    const { stdout } = await execFilePromise('busctl', [
      '--user',
      '--json=short',
      'get-property',
      serviceName,
      MPRIS_OBJECT_PATH,
      MPRIS_PLAYER_IFACE,
      'Position',
    ]);
    const parsed = JSON.parse(stdout);
    const val = unwrapBusctlVariant(parsed);
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.floor(val / 1000);
    }
  } catch {
    // Ignore if Position property is unavailable
  }
  return null;
}

async function getLinuxPlayerctlState() {
  const fmt = '{{status}}\t{{shuffle}}\t{{loop}}\t{{volume}}\t{{position}}\t{{mpris:length}}\t{{xesam:title}}\t{{xesam:artist}}\t{{xesam:album}}\t{{mpris:artUrl}}\t{{mpris:trackid}}';
  const { stdout } = await execFilePromise('playerctl', [
    '-p',
    'spotify',
    'metadata',
    '--format',
    fmt,
  ]);
  const line = stdout.trim();
  if (!line) return emptyLocalState();
  const [
    status = '',
    shuffle = 'false',
    loop = 'None',
    vol = '',
    pos = '0',
    len = '0',
    title = '',
    artist = '',
    album = '',
    artUrl = '',
    trackId = '',
  ] = line.split('\t');

  let repeatState = 'off';
  if (loop === 'Track') repeatState = 'track';
  else if (loop === 'Playlist') repeatState = 'context';

  const volNum = vol !== '' ? Number(vol) : NaN;
  const volumePercent = Number.isFinite(volNum)
    ? Math.max(0, Math.min(100, Math.round(volNum * 100)))
    : null;
  const posUs = Number(pos || 0);
  const lenUs = Number(len || 0);

  return {
    running: true,
    deviceName: 'Spotify Desktop',
    trackId,
    serviceName: 'playerctl',
    playback: {
      isPlaying: status === 'Playing',
      trackName: title.trim(),
      artists: artist.trim(),
      albumName: album.trim(),
      albumArt: normalizeArtUrl(artUrl),
      progressMs: Number.isFinite(posUs) && posUs >= 0 ? Math.floor(posUs / 1000) : 0,
      durationMs: Number.isFinite(lenUs) && lenUs > 0 ? Math.floor(lenUs / 1000) : 0,
      shuffleState: shuffle === 'true' || shuffle === 'On',
      repeatState,
      volumePercent,
      deviceName: 'Spotify Desktop',
    },
  };
}

async function getLinuxSpotifyState() {
  try {
    const resolved = await resolveLinuxService();
    if (!resolved) return emptyLocalState();
    const state = parseBusctlMprisPayload(resolved.raw, resolved.serviceName);
    if (state.running && state.playback && state.playback.progressMs === 0) {
      const posMs = await readLinuxPositionMs(resolved.serviceName);
      if (posMs !== null) {
        state.playback.progressMs = posMs;
      }
    }
    return state;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      try {
        return await getLinuxPlayerctlState();
      } catch {
        return emptyLocalState();
      }
    }
    return emptyLocalState();
  }
}

async function sendLinuxPlayerctlCommand(action, payload = {}, currentState = null) {
  switch (action) {
    case 'play':
      await execFilePromise('playerctl', ['-p', 'spotify', 'play']);
      break;
    case 'pause':
      await execFilePromise('playerctl', ['-p', 'spotify', 'pause']);
      break;
    case 'toggle':
      await execFilePromise('playerctl', ['-p', 'spotify', 'play-pause']);
      break;
    case 'next':
      await execFilePromise('playerctl', ['-p', 'spotify', 'next']);
      break;
    case 'previous':
      await execFilePromise('playerctl', ['-p', 'spotify', 'previous']);
      break;
    case 'shuffle': {
      const next =
        typeof payload.state === 'boolean'
          ? payload.state
          : !(currentState && currentState.playback && currentState.playback.shuffleState);
      await execFilePromise('playerctl', ['-p', 'spotify', 'shuffle', next ? 'On' : 'Off']);
      break;
    }
    case 'repeat': {
      const order = ['off', 'context', 'track'];
      const current = (currentState && currentState.playback && currentState.playback.repeatState) || 'off';
      const next = payload.state || order[(order.indexOf(current) + 1) % order.length];
      const map = { off: 'None', context: 'Playlist', track: 'Track' };
      await execFilePromise('playerctl', ['-p', 'spotify', 'loop', map[next] || 'None']);
      break;
    }
    case 'volume': {
      const pct = Math.max(0, Math.min(100, Number(payload.percent)));
      if (Number.isFinite(pct)) {
        await execFilePromise('playerctl', ['-p', 'spotify', 'volume', (pct / 100).toFixed(2)]);
      }
      break;
    }
    case 'seek': {
      const sec = Math.max(0, Number(payload.positionMs) / 1000);
      if (Number.isFinite(sec)) {
        await execFilePromise('playerctl', ['-p', 'spotify', 'position', sec.toFixed(2)]);
      }
      break;
    }
    case 'raise':
      await launchSpotifyApp();
      break;
    case 'refresh':
      break;
    default:
      throw new Error(`Unknown Spotify command: ${action}`);
  }
}

async function sendLinuxSpotifyCommand(action, payload = {}, currentState = null) {
  let serviceName =
    currentState && currentState.serviceName && currentState.serviceName !== 'playerctl'
      ? currentState.serviceName
      : DEFAULT_MPRIS_SERVICE;

  if (currentState && currentState.serviceName === 'playerctl') {
    return sendLinuxPlayerctlCommand(action, payload, currentState);
  }

  const runMethod = (method, args = []) =>
    execFilePromise('busctl', [
      '--user',
      'call',
      serviceName,
      MPRIS_OBJECT_PATH,
      MPRIS_PLAYER_IFACE,
      method,
      ...args,
    ]);

  try {
    switch (action) {
      case 'play':
        await runMethod('Play');
        break;
      case 'pause':
        await runMethod('Pause');
        break;
      case 'toggle':
        await runMethod('PlayPause');
        break;
      case 'next':
        await runMethod('Next');
        break;
      case 'previous':
        await runMethod('Previous');
        break;
      case 'shuffle': {
        const next =
          typeof payload.state === 'boolean'
            ? payload.state
            : !(currentState && currentState.playback && currentState.playback.shuffleState);
        await execFilePromise('busctl', [
          '--user',
          'set-property',
          serviceName,
          MPRIS_OBJECT_PATH,
          MPRIS_PLAYER_IFACE,
          'Shuffle',
          'b',
          next ? 'true' : 'false',
        ]);
        break;
      }
      case 'repeat': {
        const order = ['off', 'context', 'track'];
        const current =
          (currentState && currentState.playback && currentState.playback.repeatState) || 'off';
        const next = payload.state || order[(order.indexOf(current) + 1) % order.length];
        const map = { off: 'None', context: 'Playlist', track: 'Track' };
        await execFilePromise('busctl', [
          '--user',
          'set-property',
          serviceName,
          MPRIS_OBJECT_PATH,
          MPRIS_PLAYER_IFACE,
          'LoopStatus',
          's',
          map[next] || 'None',
        ]);
        break;
      }
      case 'volume': {
        const pct = Math.max(0, Math.min(100, Number(payload.percent)));
        if (Number.isFinite(pct)) {
          await execFilePromise('busctl', [
            '--user',
            'set-property',
            serviceName,
            MPRIS_OBJECT_PATH,
            MPRIS_PLAYER_IFACE,
            'Volume',
            'd',
            (pct / 100).toFixed(2),
          ]);
        }
        break;
      }
      case 'seek': {
        const posMs = Math.max(0, Math.round(Number(payload.positionMs)));
        if (!Number.isFinite(posMs)) break;
        const trackId = currentState && currentState.trackId;
        if (trackId) {
          await runMethod('SetPosition', ['ox', trackId, String(posMs * 1000)]);
        } else {
          const curMs =
            (currentState && currentState.playback && currentState.playback.progressMs) || 0;
          const deltaUs = Math.round((posMs - curMs) * 1000);
          await runMethod('Seek', ['x', String(deltaUs)]);
        }
        break;
      }
      case 'raise':
        await execFilePromise('busctl', [
          '--user',
          'call',
          serviceName,
          MPRIS_OBJECT_PATH,
          MPRIS_ROOT_IFACE,
          'Raise',
        ]);
        break;
      case 'refresh':
        break;
      default:
        throw new Error(`Unknown Spotify command: ${action}`);
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return sendLinuxPlayerctlCommand(action, payload, currentState);
    }
    throw err;
  }
}

async function getMacOsSpotifyState() {
  const script = `
    if (!Application('Spotify').running()) {
      JSON.stringify({ running: false });
    } else {
      const s = Application('Spotify');
      const track = s.currentTrack();
      let info = {
        running: true,
        playerState: s.playerState(),
        shuffling: s.shuffling(),
        repeating: s.repeating(),
        soundVolume: s.soundVolume(),
        playerPosition: s.playerPosition(),
        trackName: '',
        artists: '',
        albumName: '',
        albumArt: '',
        durationMs: 0,
        trackId: ''
      };
      try {
        if (track) {
          info.trackName = track.name() || '';
          info.artists = track.artist() || '';
          info.albumName = track.album() || '';
          info.albumArt = track.artworkUrl() || '';
          info.durationMs = Number(track.duration() || 0);
          info.trackId = track.id() || '';
        }
      } catch (e) {}
      JSON.stringify(info);
    }
  `;

  try {
    const { stdout } = await execFilePromise('osascript', ['-l', 'JavaScript', '-e', script]);
    return parseMacOsSpotifyJson(stdout.trim());
  } catch {
    return emptyLocalState();
  }
}

async function sendMacOsSpotifyCommand(action, payload = {}, currentState = null) {
  let body = '';
  switch (action) {
    case 'play':
      body = 's.play();';
      break;
    case 'pause':
      body = 's.pause();';
      break;
    case 'toggle':
      body = 's.playpause();';
      break;
    case 'next':
      body = 's.nextTrack();';
      break;
    case 'previous':
      body = 's.previousTrack();';
      break;
    case 'shuffle': {
      const next =
        typeof payload.state === 'boolean'
          ? payload.state
          : !(currentState && currentState.playback && currentState.playback.shuffleState);
      body = `s.shuffling = ${next ? 'true' : 'false'};`;
      break;
    }
    case 'repeat': {
      const next =
        typeof payload.state === 'string'
          ? payload.state !== 'off'
          : !((currentState && currentState.playback && currentState.playback.repeatState) !== 'off');
      body = `s.repeating = ${next ? 'true' : 'false'};`;
      break;
    }
    case 'volume': {
      const pct = Math.max(0, Math.min(100, Math.round(Number(payload.percent))));
      if (Number.isFinite(pct)) {
        body = `s.soundVolume = ${pct};`;
      }
      break;
    }
    case 'seek': {
      const sec = Math.max(0, Number(payload.positionMs) / 1000);
      if (Number.isFinite(sec)) {
        body = `s.playerPosition = ${sec.toFixed(2)};`;
      }
      break;
    }
    case 'raise':
      body = 's.activate();';
      break;
    case 'refresh':
      return;
    default:
      throw new Error(`Unknown Spotify command: ${action}`);
  }

  if (!body) return;
  const script = `const s = Application('Spotify'); if (s.running()) { ${body} }`;
  await execFilePromise('osascript', ['-l', 'JavaScript', '-e', script]);
}

const WIN_SMTC_HEADER = `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager,Windows.Media.Control,ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.DataReader,Windows.Storage.Streams,ContentType=WindowsRuntime]
function Await-WinRT($WinRtTask, $ResultType) {
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  return $netTask.Result
}
$mgr = Await-WinRT ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$session = $mgr.GetSessions() | Where-Object { $_.SourceAppUserModelId -match 'Spotify' } | Select-Object -First 1
`;

async function getWindowsSpotifyState() {
  const script = `${WIN_SMTC_HEADER}
if (-not $session) {
  Write-Output '{"running":false}'
  exit 0
}
$props = Await-WinRT ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
$pb = $session.GetPlaybackInfo()
$tl = $session.GetTimelineProperties()
$art = ''
try {
  if ($props.Thumbnail) {
    $stream = Await-WinRT ($props.Thumbnail.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
    $reader = [Windows.Storage.Streams.DataReader]::new($stream.GetInputStreamAt(0))
    $size = [uint32]$stream.Size
    $null = Await-WinRT ($reader.LoadAsync($size)) ([uint32])
    $bytes = New-Object byte[] $size
    $reader.ReadBytes($bytes)
    $art = 'data:image/png;base64,' + [Convert]::ToBase64String($bytes)
    $reader.Dispose()
    $stream.Dispose()
  }
} catch {}
$obj = [ordered]@{
  running = $true
  playbackStatus = [string]$pb.PlaybackStatus
  shuffleActive = [bool]$pb.IsShuffleActive
  repeatMode = [string]$pb.AutoRepeatMode
  positionMs = [int64]$tl.Position.TotalMilliseconds
  durationMs = [int64]$tl.EndTime.TotalMilliseconds
  title = [string]$props.Title
  artist = [string]$props.Artist
  albumTitle = [string]$props.AlbumTitle
  albumArt = $art
}
Write-Output ($obj | ConvertTo-Json -Compress)
`;

  try {
    const { stdout } = await execFilePromise(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: 4000, maxBuffer: 5 * 1024 * 1024 }
    );
    return parseWindowsSmtcJson(stdout.trim());
  } catch {
    return emptyLocalState();
  }
}

async function sendWindowsSpotifyCommand(action, payload = {}, currentState = null) {
  let cmd = '';
  switch (action) {
    case 'play':
      cmd = '$null = Await-WinRT ($session.TryPlayAsync()) ([bool])';
      break;
    case 'pause':
      cmd = '$null = Await-WinRT ($session.TryPauseAsync()) ([bool])';
      break;
    case 'toggle':
      cmd = '$null = Await-WinRT ($session.TryTogglePlayPauseAsync()) ([bool])';
      break;
    case 'next':
      cmd = '$null = Await-WinRT ($session.TrySkipNextAsync()) ([bool])';
      break;
    case 'previous':
      cmd = '$null = Await-WinRT ($session.TrySkipPreviousAsync()) ([bool])';
      break;
    case 'shuffle': {
      const next =
        typeof payload.state === 'boolean'
          ? payload.state
          : !(currentState && currentState.playback && currentState.playback.shuffleState);
      cmd = `$null = Await-WinRT ($session.TryChangeShuffleActiveAsync($${next ? 'true' : 'false'})) ([bool])`;
      break;
    }
    case 'repeat': {
      const order = ['off', 'context', 'track'];
      const current =
        (currentState && currentState.playback && currentState.playback.repeatState) || 'off';
      const next = payload.state || order[(order.indexOf(current) + 1) % order.length];
      const map = { off: 'None', context: 'List', track: 'Track' };
      cmd = `$null = Await-WinRT ($session.TryChangeAutoRepeatModeAsync([Windows.Media.MediaPlaybackAutoRepeatMode]::${map[next] || 'None'})) ([bool])`;
      break;
    }
    case 'seek': {
      const posMs = Math.max(0, Math.round(Number(payload.positionMs)));
      if (Number.isFinite(posMs)) {
        const ticks = posMs * 10000;
        cmd = `$null = Await-WinRT ($session.TryChangePlaybackPositionAsync([int64]${ticks})) ([bool])`;
      }
      break;
    }
    case 'raise':
      await launchSpotifyApp();
      return;
    case 'volume':
    case 'refresh':
      return;
    default:
      throw new Error(`Unknown Spotify command: ${action}`);
  }

  if (!cmd) return;
  const script = `${WIN_SMTC_HEADER}\nif ($session) { ${cmd} }`;
  await execFilePromise(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { timeout: 4000 }
  );
}

function spawnDetached(command, args = []) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
      });
      child.once('error', () => finish(false));
      child.once('spawn', () => {
        child.unref();
        finish(true);
      });
    } catch {
      finish(false);
    }
  });
}

async function commandExists(command) {
  try {
    await execFilePromise('which', [command], { timeout: 1000 });
    return true;
  } catch {
    return false;
  }
}

async function launchSpotifyApp() {
  if (process.platform === 'linux') {
    // 1. If already running on MPRIS, bring window to front
    try {
      const resolved = await resolveLinuxService();
      if (resolved && resolved.serviceName) {
        await execFilePromise('busctl', [
          '--user',
          'call',
          resolved.serviceName,
          MPRIS_OBJECT_PATH,
          MPRIS_ROOT_IFACE,
          'Raise',
        ]);
        return { launched: true, method: 'raise' };
      }
    } catch {
      // Proceed to launch binary
    }

    // 2. Native spotify binary in PATH or snap
    if (await commandExists('spotify')) {
      const ok = await spawnDetached('spotify');
      if (ok) return { launched: true, method: 'binary' };
    }

    if (await commandExists('/snap/bin/spotify')) {
      const ok = await spawnDetached('/snap/bin/spotify');
      if (ok) return { launched: true, method: 'snap' };
    }

    // 3. Flatpak Spotify
    if (await commandExists('flatpak')) {
      try {
        await execFilePromise('flatpak', ['info', 'com.spotify.Client'], { timeout: 2000 });
        const ok = await spawnDetached('flatpak', ['run', 'com.spotify.Client']);
        if (ok) return { launched: true, method: 'flatpak' };
      } catch {
        // Not installed via Flatpak
      }
    }

    // 4. Protocol handler fallback
    if (shell && typeof shell.openExternal === 'function') {
      try {
        await shell.openExternal('spotify:');
        return { launched: true, method: 'protocol' };
      } catch {
        // Fall through to error
      }
    }

    return {
      launched: false,
      error: 'Could not find Spotify desktop app. Please install Spotify and try again.',
    };
  }

  if (process.platform === 'darwin') {
    try {
      await execFilePromise('open', ['-a', 'Spotify']);
      return { launched: true, method: 'open' };
    } catch {
      if (shell && typeof shell.openExternal === 'function') {
        try {
          await shell.openExternal('spotify:');
          return { launched: true, method: 'protocol' };
        } catch {
          // Fall through
        }
      }
      return {
        launched: false,
        error: 'Could not launch Spotify. Please make sure Spotify is installed.',
      };
    }
  }

  if (shell && typeof shell.openExternal === 'function') {
    try {
      await shell.openExternal('spotify:');
      return { launched: true, method: 'protocol' };
    } catch {
      return {
        launched: false,
        error: 'Could not launch Spotify. Please make sure Spotify is installed.',
      };
    }
  }

  return { launched: false, error: 'Unsupported platform launcher.' };
}

async function getLocalSpotifyState() {
  if (process.platform === 'linux') return getLinuxSpotifyState();
  if (process.platform === 'darwin') return getMacOsSpotifyState();
  if (process.platform === 'win32') return getWindowsSpotifyState();
  return emptyLocalState();
}

async function sendLocalSpotifyCommand(action, payload = {}, currentState = null) {
  if (process.platform === 'linux') {
    return sendLinuxSpotifyCommand(action, payload, currentState);
  }
  if (process.platform === 'darwin') {
    return sendMacOsSpotifyCommand(action, payload, currentState);
  }
  if (process.platform === 'win32') {
    return sendWindowsSpotifyCommand(action, payload, currentState);
  }
}

module.exports = {
  normalizeArtUrl,
  findSpotifyMprisService,
  parseBusctlMprisPayload,
  parseMacOsSpotifyJson,
  parseWindowsSmtcJson,
  getLocalSpotifyState,
  sendLocalSpotifyCommand,
  launchSpotifyApp,
};
