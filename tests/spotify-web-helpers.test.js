'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extractTrackIdFromHref,
  parseDurationTextToMs,
  normalizeWebTrack,
  hasCompleteTrackMetadata,
} = require('../electron/spotify-web-helpers');

test('extractTrackIdFromHref parses relative, localized, full URL, and URI formats', () => {
  assert.equal(extractTrackIdFromHref('/track/4uLU6hMCjMI75M1A2tKUQC'), '4uLU6hMCjMI75M1A2tKUQC');
  assert.equal(
    extractTrackIdFromHref('/intl-es/track/4uLU6hMCjMI75M1A2tKUQC?si=abc123'),
    '4uLU6hMCjMI75M1A2tKUQC'
  );
  assert.equal(
    extractTrackIdFromHref('https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=xyz'),
    '4uLU6hMCjMI75M1A2tKUQC'
  );
  assert.equal(
    extractTrackIdFromHref('https://open.spotify.com/intl-de/track/4uLU6hMCjMI75M1A2tKUQC'),
    '4uLU6hMCjMI75M1A2tKUQC'
  );
  assert.equal(
    extractTrackIdFromHref('spotify:track:4uLU6hMCjMI75M1A2tKUQC'),
    '4uLU6hMCjMI75M1A2tKUQC'
  );
  assert.equal(extractTrackIdFromHref('/album/4uLU6hMCjMI75M1A2tKUQC'), '');
  assert.equal(extractTrackIdFromHref('https://example.com/track/4uLU6hMCjMI75M1A2tKUQC'), '');
  assert.equal(extractTrackIdFromHref(''), '');
  assert.equal(extractTrackIdFromHref(null), '');
});

test('parseDurationTextToMs parses m:ss and h:mm:ss and rejects invalid strings', () => {
  assert.equal(parseDurationTextToMs('3:45'), 225000);
  assert.equal(parseDurationTextToMs(' 0:09 '), 9000);
  assert.equal(parseDurationTextToMs('1:02:15'), 3735000);
  assert.equal(parseDurationTextToMs('3:60'), 0);
  assert.equal(parseDurationTextToMs('1:65:00'), 0);
  assert.equal(parseDurationTextToMs('not a duration'), 0);
  assert.equal(parseDurationTextToMs(''), 0);
});

test('normalizeWebTrack derives id/uri and sanitizes fields', () => {
  assert.deepEqual(
    normalizeWebTrack({
      href: '/track/4uLU6hMCjMI75M1A2tKUQC?si=1',
      name: '  Never Gonna Give You Up  ',
      artists: ' Rick Astley ',
      albumName: 'Whenever You Need Somebody',
      albumArt: 'https://i.scdn.co/image/abc',
      durationMs: 213500.4,
    }),
    {
      id: '4uLU6hMCjMI75M1A2tKUQC',
      uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
      name: 'Never Gonna Give You Up',
      artists: 'Rick Astley',
      albumName: 'Whenever You Need Somebody',
      albumArt: 'https://i.scdn.co/image/abc',
      durationMs: 213500,
    }
  );

  assert.deepEqual(
    normalizeWebTrack({
      id: '4uLU6hMCjMI75M1A2tKUQC',
      name: '',
      durationMs: -5,
    }),
    {
      id: '4uLU6hMCjMI75M1A2tKUQC',
      uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
      name: 'Unknown Track',
      artists: '',
      albumName: '',
      albumArt: '',
      durationMs: 0,
    }
  );

  assert.equal(normalizeWebTrack({ name: 'No ID track', durationMs: 120000 }), null);
  assert.equal(normalizeWebTrack(null), null);
});

test('hasCompleteTrackMetadata requires valid URI, real name, and positive duration', () => {
  assert.equal(
    hasCompleteTrackMetadata({
      uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
      name: 'Track Name',
      durationMs: 180000,
    }),
    true
  );
  assert.equal(
    hasCompleteTrackMetadata({
      uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
      name: 'Unknown Track',
      durationMs: 180000,
    }),
    false
  );
  assert.equal(
    hasCompleteTrackMetadata({
      uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
      name: 'Track Name',
      durationMs: 0,
    }),
    false
  );
  assert.equal(
    hasCompleteTrackMetadata({
      uri: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC',
      name: 'Track Name',
      durationMs: 180000,
    }),
    false
  );
  assert.equal(hasCompleteTrackMetadata(null), false);
});
