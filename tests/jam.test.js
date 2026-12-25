'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_JAM_SERVER_URL,
  DEFAULT_JAM_ROOM,
  normalizeWsUrl,
  computeTargetPositionMs,
  computeSyncAction,
  createJamController,
} = require('../electron/jam');

const trackA = {
  id: 't1',
  uri: 'spotify:track:t1',
  name: 'Track A',
  artists: 'Artist A',
  albumName: 'Album A',
  albumArt: 'https://i.scdn.co/image/a',
  durationMs: 180_000,
};

const trackB = {
  id: 't2',
  uri: 'spotify:track:t2',
  name: 'Track B',
  artists: 'Artist B',
  albumName: 'Album B',
  albumArt: 'https://i.scdn.co/image/b',
  durationMs: 200_000,
};

test('Jam room-logic handles queue-add auto-start, pause, play, seek, reorder, remove, next, and clear', async () => {
  const {
    createEmptyRoom,
    applyRoomAction,
    computeCurrentPositionMs,
    getRemainingTrackMs,
  } = await import('../jam-server/src/room-logic.js');

  let seq = 0;
  const nextId = () => `q${++seq}`;

  let state = createEmptyRoom();

  // First queue-add auto-starts immediately
  let res = applyRoomAction(state, 'queue-add', { track: trackA }, 'Alex', 1000, nextId);
  assert.equal(res.changed, true);
  state = res.room;
  assert.equal(state.currentTrack.uri, trackA.uri);
  assert.equal(state.isPlaying, true);
  assert.equal(state.basePositionMs, 0);
  assert.equal(state.anchorServerMs, 1000);
  assert.equal(state.queue.length, 0);

  // Second and third queue-add append to shared queue
  state = applyRoomAction(state, 'queue-add', { track: trackB }, 'Sam', 2000, nextId).room;
  state = applyRoomAction(
    state,
    'queue-add',
    { track: { ...trackA, id: 't3', uri: 'spotify:track:t3', name: 'Track C' } },
    'Jo',
    3000,
    nextId
  ).room;
  assert.equal(state.queue.length, 2);
  assert.equal(state.queue[0].addedBy, 'Sam');
  assert.equal(state.queue[1].addedBy, 'Jo');

  // Reorder queue item up
  state = applyRoomAction(
    state,
    'queue-move',
    { queueId: state.queue[1].queueId, direction: 'up' },
    'Alex',
    4000,
    nextId
  ).room;
  assert.equal(state.queue[0].name, 'Track C');

  // Position while playing
  assert.equal(computeCurrentPositionMs(state, 11_000), 10_000);
  assert.equal(getRemainingTrackMs(state, 11_000), 170_000);

  // Pause snapshots elapsed time
  state = applyRoomAction(state, 'pause', {}, 'Sam', 11_000, nextId).room;
  assert.equal(state.isPlaying, false);
  assert.equal(state.basePositionMs, 10_000);
  assert.equal(computeCurrentPositionMs(state, 50_000), 10_000);
  assert.equal(getRemainingTrackMs(state, 50_000), null);

  // Seek clamps to track duration
  state = applyRoomAction(state, 'seek', { positionMs: 999_999 }, 'Jo', 51_000, nextId).room;
  assert.equal(state.basePositionMs, 180_000);

  // Resume play
  state = applyRoomAction(state, 'play', {}, 'Alex', 52_000, nextId).room;
  assert.equal(state.isPlaying, true);
  assert.equal(state.anchorServerMs, 52_000);

  // Remove first queued item
  state = applyRoomAction(
    state,
    'queue-remove',
    { queueId: state.queue[0].queueId },
    'Sam',
    53_000,
    nextId
  ).room;
  assert.equal(state.queue.length, 1);
  assert.equal(state.queue[0].uri, trackB.uri);

  // Next advances to Track B
  state = applyRoomAction(state, 'next', {}, 'Alex', 54_000, nextId).room;
  assert.equal(state.currentTrack.uri, trackB.uri);
  assert.equal(state.basePositionMs, 0);
  assert.equal(state.queue.length, 0);

  // Next on empty queue stops cleanly
  state = applyRoomAction(state, 'next', {}, 'Auto', 254_000, nextId).room;
  assert.equal(state.currentTrack, null);
  assert.equal(state.isPlaying, false);

  // Queue clear
  state = applyRoomAction(state, 'queue-add', { track: trackA }, 'Alex', 300_000, nextId).room;
  state = applyRoomAction(state, 'queue-add', { track: trackB }, 'Sam', 300_100, nextId).room;
  state = applyRoomAction(state, 'queue-clear', {}, 'Jo', 300_200, nextId).room;
  assert.equal(state.queue.length, 0);
});

test('Jam room-logic resetRoom clears playback and queue when room becomes empty', async () => {
  const { createEmptyRoom, applyRoomAction, resetRoom } = await import(
    '../jam-server/src/room-logic.js'
  );

  let state = createEmptyRoom();
  const noop = resetRoom(state, 'Auto', 1000);
  assert.equal(noop.changed, false);

  state = applyRoomAction(state, 'queue-add', { track: trackA }, 'Alex', 1000, () => 'q1').room;
  state = applyRoomAction(state, 'queue-add', { track: trackB }, 'Sam', 2000, () => 'q2').room;
  assert.equal(state.isPlaying, true);
  assert.equal(state.queue.length, 1);

  const cleared = resetRoom(state, 'Auto', 5000);
  assert.equal(cleared.changed, true);
  assert.equal(cleared.room.currentTrack, null);
  assert.equal(cleared.room.isPlaying, false);
  assert.equal(cleared.room.basePositionMs, 0);
  assert.equal(cleared.room.anchorServerMs, 5000);
  assert.deepEqual(cleared.room.queue, []);
  assert.equal(cleared.room.revision, state.revision + 1);

  assert.equal(resetRoom(cleared.room, 'Auto', 6000).changed, false);
});

test('Jam desktop client defaults lock to the single shared room', () => {
  assert.equal(DEFAULT_JAM_SERVER_URL, 'https://defaultstack-jam.jaelee4578.workers.dev');
  assert.equal(DEFAULT_JAM_ROOM, 'main');
});

test('normalizeWsUrl converts http/https origins and encodes room + secret token', () => {
  assert.equal(
    normalizeWsUrl('https://defaultstack-jam.example.workers.dev/', 'main', 'my secret'),
    'wss://defaultstack-jam.example.workers.dev/room/main?token=my+secret'
  );
  assert.equal(
    normalizeWsUrl('http://127.0.0.1:8787', 'chill_1', ''),
    'ws://127.0.0.1:8787/room/chill_1'
  );
  assert.equal(normalizeWsUrl('', 'main', ''), '');
});

test('computeTargetPositionMs and computeSyncAction handle join, drift, and pause sync', () => {
  const room = {
    currentTrack: trackA,
    isPlaying: true,
    basePositionMs: 30_000,
    anchorServerMs: 100_000,
  };

  // Clock offset +500ms, client now = 110_000 -> server now = 110_500 -> elapsed 10_500
  assert.equal(computeTargetPositionMs(room, 500, 110_000), 40_500);

  // Mid-song join with no local playback -> play-track at targetMs
  assert.deepEqual(
    computeSyncAction({
      room,
      clockOffsetMs: 500,
      nowMs: 110_000,
      localPlayback: null,
    }),
    {
      type: 'play-track',
      uri: trackA.uri,
      positionMs: 40_500,
    }
  );

  // Small drift (500ms < 1800ms) -> none
  assert.deepEqual(
    computeSyncAction({
      room,
      clockOffsetMs: 0,
      nowMs: 110_000,
      localPlayback: { trackUri: trackA.uri, isPlaying: true, progressMs: 39_500 },
    }),
    { type: 'none' }
  );

  // Large drift (4000ms > 1800ms) -> seek
  assert.deepEqual(
    computeSyncAction({
      room,
      clockOffsetMs: 0,
      nowMs: 110_000,
      localPlayback: { trackUri: trackA.uri, isPlaying: true, progressMs: 36_000 },
    }),
    { type: 'seek', positionMs: 40_000 }
  );

  // Paused room pauses local playback
  assert.deepEqual(
    computeSyncAction({
      room: { ...room, isPlaying: false },
      clockOffsetMs: 0,
      nowMs: 110_000,
      localPlayback: { trackUri: trackA.uri, isPlaying: true, progressMs: 30_000 },
    }),
    { type: 'pause' }
  );
});

test('createJamController rejects actions when connected but not joined', () => {
  const sent = [];
  const origWebSocket = globalThis.WebSocket;
  let instance = null;
  class FakeWebSocket {
    constructor() {
      this.readyState = 1;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      instance = this;
    }
    send(data) {
      sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = FakeWebSocket;

  try {
    const controller = createJamController();
    controller.init();
    instance.onopen();
    const sentBefore = sent.length;

    const blocked = controller.action('queue-add', { track: trackA });
    assert.equal(blocked.connected, true);
    assert.equal(blocked.joined, false);
    assert.equal(blocked.error, 'Join the Jam first to add songs or control playback.');
    assert.equal(sent.length, sentBefore);

    controller.join();
    controller.action('queue-add', { track: trackA });
    assert.ok(sent.some((m) => m.type === 'queue-add'));

    controller.destroy();
  } finally {
    globalThis.WebSocket = origWebSocket;
  }
});
