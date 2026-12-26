'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  serializeAuthRecord,
  deserializeAuthRecord,
  pickTargetDeviceId,
  extractSpotifyTrackId,
  mapPlaybackPayload,
  mapDevicesPayload,
  mapPlaylistsPayload,
  mapPlaylistTracksPayload,
  mapSearchPayload,
  mapQueuePayload,
  reconcileUserQueue,
  parseRetryAfterMs,
} = require('../electron/spotify');

function createMockAsyncSafeStorage({ available = true, shouldReEncrypt = false } = {}) {
  return {
    async isAsyncEncryptionAvailable() {
      return available;
    },
    async encryptStringAsync(plainText) {
      return Buffer.from(`enc:${plainText}`, 'utf8');
    },
    async decryptStringAsync(buf) {
      const str = buf.toString('utf8');
      assert.ok(str.startsWith('enc:'), 'expected encrypted prefix');
      return {
        result: str.slice(4),
        shouldReEncrypt,
      };
    },
  };
}

test('serializeAuthRecord and deserializeAuthRecord round-trip with async safeStorage', async () => {
  const safeStorage = createMockAsyncSafeStorage();
  const authData = {
    clientId: 'client-123',
    accessToken: 'access-abc',
    refreshToken: 'refresh-xyz',
    expiresAt: 1735077300000,
  };

  const record = await serializeAuthRecord(authData, safeStorage);
  assert.equal(record.version, 2);
  assert.equal(record.clientId, 'client-123');
  assert.equal(record.encrypted, true);
  assert.equal(typeof record.payload, 'string');
  assert.equal(record.accessToken, undefined);
  assert.equal(record.refreshToken, undefined);

  const restored = await deserializeAuthRecord(record, safeStorage);
  assert.deepEqual(restored.authData, authData);
  assert.equal(restored.storageEncrypted, true);
  assert.equal(restored.needsResave, false);
});

test('v1 plaintext auth record deserializes and flags needsResave when encryption is available', async () => {
  const safeStorage = createMockAsyncSafeStorage({ available: true });
  const v1Record = {
    clientId: 'client-v1',
    accessToken: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: 1735000000000,
  };

  const restored = await deserializeAuthRecord(v1Record, safeStorage);
  assert.deepEqual(restored.authData, v1Record);
  assert.equal(restored.storageEncrypted, false);
  assert.equal(restored.needsResave, true);
});

test('shouldReEncrypt from decryptStringAsync flags needsResave true', async () => {
  const safeStorage = createMockAsyncSafeStorage({
    available: true,
    shouldReEncrypt: true,
  });
  const record = await serializeAuthRecord(
    {
      clientId: 'client-rot',
      accessToken: 'tok-1',
      refreshToken: 'ref-1',
      expiresAt: 1735077300000,
    },
    safeStorage
  );

  const restored = await deserializeAuthRecord(record, safeStorage);
  assert.equal(restored.authData.accessToken, 'tok-1');
  assert.equal(restored.storageEncrypted, true);
  assert.equal(restored.needsResave, true);
});

test('gracefully falls back to unencrypted v2 record when encryption is unavailable', async () => {
  const safeStorage = createMockAsyncSafeStorage({ available: false });
  const authData = {
    clientId: 'client-plain',
    accessToken: 'tok-plain',
    refreshToken: 'ref-plain',
    expiresAt: 1735077300000,
  };

  const record = await serializeAuthRecord(authData, safeStorage);
  assert.equal(record.version, 2);
  assert.equal(record.encrypted, false);
  assert.equal(record.accessToken, 'tok-plain');
  assert.equal(record.refreshToken, 'ref-plain');

  const restored = await deserializeAuthRecord(record, safeStorage);
  assert.deepEqual(restored.authData, authData);
  assert.equal(restored.storageEncrypted, false);
  assert.equal(restored.needsResave, false);
});

test('mapPlaybackPayload normalizes Spotify /v1/me/player response and null', () => {
  assert.equal(mapPlaybackPayload(null), null);

  const mapped = mapPlaybackPayload({
    is_playing: true,
    progress_ms: 45000,
    shuffle_state: true,
    repeat_state: 'track',
    device: { id: 'dev-1', name: 'Phone', volume_percent: 65 },
    item: {
      name: 'Starboy',
      duration_ms: 230000,
      artists: [{ name: 'The Weeknd' }, { name: 'Daft Punk' }],
      album: {
        name: 'Starboy',
        images: [{ url: 'https://i.scdn.co/image/cover' }],
      },
    },
  });

  assert.deepEqual(mapped, {
    isPlaying: true,
    trackId: '',
    trackUri: '',
    trackName: 'Starboy',
    artists: 'The Weeknd, Daft Punk',
    albumName: 'Starboy',
    albumArt: 'https://i.scdn.co/image/cover',
    progressMs: 45000,
    durationMs: 230000,
    shuffleState: true,
    repeatState: 'track',
    volumePercent: 65,
    deviceName: 'Phone',
    deviceId: 'dev-1',
  });
});

test('mapPlaylistsPayload, mapPlaylistTracksPayload, mapSearchPayload, and mapQueuePayload normalize library data', () => {
  const sampleTrack = {
    id: 't1',
    name: 'Blinding Lights',
    uri: 'spotify:track:t1',
    duration_ms: 200000,
    artists: [{ name: 'The Weeknd' }],
    album: { name: 'After Hours', images: [{ url: 'https://i.scdn.co/image/bl' }] },
  };
  const localTrack = {
    id: 'local1',
    name: 'Local MP3',
    uri: 'spotify:local:foo',
    is_local: true,
  };
  const samplePlaylist = {
    id: 'pl1',
    name: 'Late Night',
    uri: 'spotify:playlist:pl1',
    images: [{ url: 'https://i.scdn.co/image/pl' }],
    tracks: { total: 42 },
    owner: { display_name: 'Alex' },
  };

  assert.deepEqual(mapPlaylistsPayload({ items: [samplePlaylist, { id: 'missing-uri' }] }), [
    {
      id: 'pl1',
      name: 'Late Night',
      uri: 'spotify:playlist:pl1',
      image: 'https://i.scdn.co/image/pl',
      trackCount: 42,
      owner: 'Alex',
    },
  ]);

  const mappedTracks = mapPlaylistTracksPayload({
    items: [
      { track: sampleTrack },
      { item: sampleTrack },
      { track: null },
      { track: localTrack },
    ],
  });
  assert.equal(mappedTracks.length, 2);
  assert.deepEqual(mappedTracks[0], {
    id: 't1',
    name: 'Blinding Lights',
    uri: 'spotify:track:t1',
    artists: 'The Weeknd',
    albumName: 'After Hours',
    albumArt: 'https://i.scdn.co/image/bl',
    durationMs: 200000,
  });
  assert.deepEqual(mappedTracks[1], mappedTracks[0]);

  const searchRes = mapSearchPayload({
    tracks: { items: [sampleTrack, localTrack] },
    playlists: { items: [samplePlaylist] },
  });
  assert.equal(searchRes.tracks.length, 1);
  assert.equal(searchRes.playlists.length, 1);

  const queueRes = mapQueuePayload({
    currently_playing: sampleTrack,
    queue: [sampleTrack, localTrack],
  });
  assert.equal(queueRes.currentlyPlaying.id, 't1');
  assert.equal(queueRes.queue.length, 1);
});

test('mapDevicesPayload filters invalid entries and normalizes devices', () => {
  assert.deepEqual(mapDevicesPayload(null), []);
  assert.deepEqual(
    mapDevicesPayload({
      devices: [
        { id: 'd1', name: 'Desktop', type: 'Computer', is_active: true },
        { id: 'd2', name: 'Phone', type: 'Smartphone', is_active: false },
        { name: 'MissingId' },
      ],
    }),
    [
      { id: 'd1', name: 'Desktop', type: 'Computer', isActive: true },
      { id: 'd2', name: 'Phone', type: 'Smartphone', isActive: false },
    ]
  );
});

test('pickTargetDeviceId prioritizes forced > active > builtIn > devices', () => {
  const devices = [
    { id: 'phone', name: 'Phone', isActive: false },
    { id: 'speaker', name: 'Speaker', isActive: true },
  ];

  assert.equal(
    pickTargetDeviceId({
      forcedDeviceId: 'forced',
      activeDeviceId: 'active',
      builtInDeviceId: 'builtin',
      devices,
    }),
    'forced'
  );
  assert.equal(
    pickTargetDeviceId({
      activeDeviceId: 'active',
      builtInDeviceId: 'builtin',
      devices,
    }),
    'active'
  );
  assert.equal(
    pickTargetDeviceId({
      builtInDeviceId: 'builtin',
      devices,
    }),
    'builtin'
  );
  assert.equal(pickTargetDeviceId({ devices }), 'speaker');
  assert.equal(pickTargetDeviceId({ devices: [{ id: 'only', isActive: false }] }), 'only');
  assert.equal(
    pickTargetDeviceId({
      devices: [
        { id: 'phone', name: 'Phone', isActive: false },
        { id: 'web', name: 'Web Player (Chrome)', isActive: false },
      ],
    }),
    'web'
  );
  assert.equal(pickTargetDeviceId({}), '');
});

test('extractSpotifyTrackId parses Spotify URLs and URIs safely', () => {
  assert.equal(
    extractSpotifyTrackId('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=abc123'),
    '4uLU6hMCjMI75M1A2tKUQC'
  );
  assert.equal(
    extractSpotifyTrackId('https://open.spotify.com/intl-en/track/4uLU6hMCjMI75M1A2tKUQC'),
    '4uLU6hMCjMI75M1A2tKUQC'
  );
  assert.equal(
    extractSpotifyTrackId('spotify:track:4uLU6hMCjMI75M1A2tKUQC'),
    '4uLU6hMCjMI75M1A2tKUQC'
  );
  assert.equal(extractSpotifyTrackId('not a spotify link'), '');
  assert.equal(extractSpotifyTrackId(''), '');
});

test('reconcileUserQueue highlights only FIFO user-added tracks at the front', () => {
  const track = (uri) => ({ id: uri.split(':')[2], uri, name: uri });
  const queueTracks = [
    track('spotify:track:a'),
    track('spotify:track:b'),
    track('spotify:track:c'),
    track('spotify:track:a'), // same URI later in regular playlist must stay unhighlighted
  ];
  const entries = [
    { uri: 'spotify:track:a', addedAt: 1_000 },
    { uri: 'spotify:track:b', addedAt: 2_000 },
  ];

  // Highlights front FIFO matches only
  const r1 = reconcileUserQueue(queueTracks, entries, 10_000);
  assert.deepEqual(
    r1.queue.map((t) => t.userAdded),
    [true, true, false, false]
  );
  assert.equal(r1.nextEntries.length, 2);

  // Leading track played -> pruned, remaining user-added track still highlighted
  const r2 = reconcileUserQueue(queueTracks.slice(1), entries, 10_000);
  assert.deepEqual(
    r2.queue.map((t) => t.userAdded),
    [true, false, false]
  );
  assert.deepEqual(
    r2.nextEntries.map((e) => e.uri),
    ['spotify:track:b']
  );

  // Freshly added track (< 5000ms) kept pending without false-highlighting regular queue
  const r3 = reconcileUserQueue(
    [track('spotify:track:c'), track('spotify:track:d')],
    [{ uri: 'spotify:track:x', addedAt: 9_000 }],
    10_000
  );
  assert.deepEqual(
    r3.queue.map((t) => t.userAdded),
    [false, false]
  );
  assert.deepEqual(
    r3.nextEntries.map((e) => e.uri),
    ['spotify:track:x']
  );

  // Old entries cleared when queue no longer starts with them
  const r4 = reconcileUserQueue(
    [track('spotify:track:c'), track('spotify:track:d')],
    entries,
    10_000
  );
  assert.deepEqual(
    r4.queue.map((t) => t.userAdded),
    [false, false]
  );
  assert.deepEqual(r4.nextEntries, []);
});

test('parseRetryAfterMs parses seconds, clamps bounds, and falls back safely', () => {
  assert.equal(parseRetryAfterMs('5'), 5_000);
  assert.equal(parseRetryAfterMs('0'), 2_000);
  assert.equal(parseRetryAfterMs('999'), 120_000);
  assert.equal(parseRetryAfterMs(null, 10_000), 10_000);
  assert.equal(parseRetryAfterMs('', 10_000), 10_000);
  assert.equal(parseRetryAfterMs('invalid', 10_000), 10_000);
});
