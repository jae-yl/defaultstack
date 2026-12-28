'use strict';

function extractTrackIdFromHref(href) {
  const raw = String(href || '').trim();
  if (!raw) return '';

  const uriMatch = raw.match(/^spotify:track:([a-zA-Z0-9]+)$/i);
  if (uriMatch) return uriMatch[1];

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const host = parsed.hostname.toLowerCase();
      if (host !== 'open.spotify.com' && !host.endsWith('.spotify.com')) {
        return '';
      }
      const pathMatch = parsed.pathname.match(
        /^(?:\/intl-[a-z-]+)?(?:\/embed)?\/track\/([a-zA-Z0-9]+)(?:\/|$)/i
      );
      return pathMatch ? pathMatch[1] : '';
    } catch {
      return '';
    }
  }

  const relMatch = raw.match(
    /^(?:\/intl-[a-z-]+)?(?:\/embed)?\/track\/([a-zA-Z0-9]+)(?:[/?#]|$)/i
  );
  if (relMatch) return relMatch[1];

  return '';
}

function parseDurationTextToMs(text) {
  const raw = String(text || '').trim();
  if (!raw) return 0;

  const match = raw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return 0;

  if (match[3] !== undefined) {
    const hours = Number(match[1]);
    const mins = Number(match[2]);
    const secs = Number(match[3]);
    if (mins >= 60 || secs >= 60) return 0;
    return (hours * 3600 + mins * 60 + secs) * 1000;
  }

  const mins = Number(match[1]);
  const secs = Number(match[2]);
  if (secs >= 60) return 0;
  return (mins * 60 + secs) * 1000;
}

function normalizeWebTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const rawId = String(raw.id || '').trim();
  let id = '';
  if (/^[a-zA-Z0-9]+$/.test(rawId)) {
    id = rawId;
  } else if (rawId) {
    id = extractTrackIdFromHref(rawId);
  }
  if (!id) {
    id = extractTrackIdFromHref(raw.uri);
  }
  if (!id) {
    id = extractTrackIdFromHref(raw.href);
  }
  if (!id) return null;

  const uri = `spotify:track:${id}`;
  const name = String(raw.name || '').trim() || 'Unknown Track';
  const artists = String(raw.artists || '').trim();
  const albumName = String(raw.albumName || '').trim();
  const albumArt = String(raw.albumArt || '').trim();
  const durationRaw = Number(raw.durationMs || 0);
  const durationMs =
    Number.isFinite(durationRaw) && durationRaw > 0 ? Math.round(durationRaw) : 0;

  return {
    id,
    uri,
    name,
    artists,
    albumName,
    albumArt,
    durationMs,
  };
}

function hasCompleteTrackMetadata(track) {
  if (!track || typeof track !== 'object') return false;
  if (typeof track.uri !== 'string' || !/^spotify:track:[a-zA-Z0-9]+$/i.test(track.uri)) {
    return false;
  }
  const name = typeof track.name === 'string' ? track.name.trim() : '';
  if (!name || name === 'Unknown Track') return false;
  if (
    typeof track.durationMs !== 'number' ||
    !Number.isFinite(track.durationMs) ||
    track.durationMs <= 0
  ) {
    return false;
  }
  return true;
}

module.exports = {
  extractTrackIdFromHref,
  parseDurationTextToMs,
  normalizeWebTrack,
  hasCompleteTrackMetadata,
};
