'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeArtUrl,
  findSpotifyMprisService,
  parseBusctlMprisPayload,
  parseMacOsSpotifyJson,
  parseWindowsSmtcJson,
} = require('../electron/spotify-local');

test('normalizeArtUrl rewrites open.spotify.com/image URLs to i.scdn.co', () => {
  assert.equal(
    normalizeArtUrl('https://open.spotify.com/image/ab67616d0000b2731234abcd'),
    'https://i.scdn.co/image/ab67616d0000b2731234abcd'
  );
  assert.equal(
    normalizeArtUrl('https://i.scdn.co/image/ab67616d0000b2731234abcd'),
    'https://i.scdn.co/image/ab67616d0000b2731234abcd'
  );
  assert.equal(
    normalizeArtUrl('data:image/png;base64,AAAA'),
    'data:image/png;base64,AAAA'
  );
  assert.equal(normalizeArtUrl('javascript:alert(1)'), '');
  assert.equal(normalizeArtUrl(''), '');
});

test('findSpotifyMprisService prefers exact spotify bus name and ignores other players', () => {
  const list = [
    { name: 'org.mpris.MediaPlayer2.firefox.instance_123' },
    { name: 'org.mpris.MediaPlayer2.vlc' },
  ];
  assert.equal(findSpotifyMprisService(list), '');

  const withInstance = [
    ...list,
    { name: 'org.mpris.MediaPlayer2.spotify.instance1' },
  ];
  assert.equal(
    findSpotifyMprisService(withInstance),
    'org.mpris.MediaPlayer2.spotify.instance1'
  );

  const withExact = [
    ...withInstance,
    { name: 'org.mpris.MediaPlayer2.spotify' },
  ];
  assert.equal(
    findSpotifyMprisService(withExact),
    'org.mpris.MediaPlayer2.spotify'
  );
});

test('parseBusctlMprisPayload normalizes full MPRIS GetAll response', () => {
  const payload = {
    type: 'a{sv}',
    data: [
      {
        PlaybackStatus: { type: 's', data: 'Playing' },
        LoopStatus: { type: 's', data: 'Playlist' },
        Shuffle: { type: 'b', data: true },
        Volume: { type: 'd', data: 0.72 },
        Position: { type: 'x', data: 91500000 },
        Metadata: {
          type: 'a{sv}',
          data: {
            'mpris:trackid': { type: 'o', data: '/com/spotify/track/abc123' },
            'mpris:length': { type: 't', data: 215000000 },
            'mpris:artUrl': {
              type: 's',
              data: 'https://open.spotify.com/image/ab67616d0000b273deadbeef',
            },
            'xesam:title': { type: 's', data: 'Midnight City' },
            'xesam:artist': { type: 'as', data: ['M83', 'Featured'] },
            'xesam:album': { type: 's', data: "Hurry Up, We're Dreaming" },
          },
        },
      },
    ],
  };

  const state = parseBusctlMprisPayload(payload, 'org.mpris.MediaPlayer2.spotify');
  assert.equal(state.running, true);
  assert.equal(state.trackId, '/com/spotify/track/abc123');
  assert.equal(state.serviceName, 'org.mpris.MediaPlayer2.spotify');
  assert.deepEqual(state.playback, {
    isPlaying: true,
    trackName: 'Midnight City',
    artists: 'M83, Featured',
    albumName: "Hurry Up, We're Dreaming",
    albumArt: 'https://i.scdn.co/image/ab67616d0000b273deadbeef',
    progressMs: 91500,
    durationMs: 215000,
    shuffleState: true,
    repeatState: 'context',
    volumePercent: 72,
    deviceName: 'Spotify Desktop',
  });
});

test('parseMacOsSpotifyJson handles running and stopped states', () => {
  const stopped = parseMacOsSpotifyJson({ running: false });
  assert.equal(stopped.running, false);
  assert.equal(stopped.playback, null);

  const running = parseMacOsSpotifyJson({
    running: true,
    playerState: 'playing',
    shuffling: false,
    repeating: true,
    soundVolume: 85,
    playerPosition: 42.5,
    trackName: 'Resonance',
    artists: 'HOME',
    albumName: 'Odyssey',
    albumArt: 'https://i.scdn.co/image/abc123',
    durationMs: 212000,
    trackId: 'spotify:track:xyz',
  });
  assert.equal(running.running, true);
  assert.deepEqual(running.playback, {
    isPlaying: true,
    trackName: 'Resonance',
    artists: 'HOME',
    albumName: 'Odyssey',
    albumArt: 'https://i.scdn.co/image/abc123',
    progressMs: 42500,
    durationMs: 212000,
    shuffleState: false,
    repeatState: 'context',
    volumePercent: 85,
    deviceName: 'Spotify Desktop',
  });
});

test('parseWindowsSmtcJson handles running and stopped states with null volume', () => {
  const stopped = parseWindowsSmtcJson({ running: false });
  assert.equal(stopped.running, false);
  assert.equal(stopped.playback, null);

  const running = parseWindowsSmtcJson({
    running: true,
    playbackStatus: 'Paused',
    shuffleActive: true,
    repeatMode: 'Track',
    positionMs: 12000,
    durationMs: 180000,
    title: 'Sunset',
    artist: 'The Midnight',
    albumTitle: 'Endless Summer',
    albumArt: 'data:image/png;base64,iVBORw0KGgo=',
  });
  assert.equal(running.running, true);
  assert.deepEqual(running.playback, {
    isPlaying: false,
    trackName: 'Sunset',
    artists: 'The Midnight',
    albumName: 'Endless Summer',
    albumArt: 'data:image/png;base64,iVBORw0KGgo=',
    progressMs: 12000,
    durationMs: 180000,
    shuffleState: true,
    repeatState: 'track',
    volumePercent: null,
    deviceName: 'Spotify Desktop',
  });
});
