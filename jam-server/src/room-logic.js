export function createEmptyRoom() {
  return {
    currentTrack: null,
    isPlaying: false,
    basePositionMs: 0,
    anchorServerMs: 0,
    queue: [],
    updatedBy: '',
    revision: 0,
  };
}

export function resetRoom(roomInput, actorName = 'System', nowMs = Date.now()) {
  const room = roomInput && typeof roomInput === 'object' ? roomInput : createEmptyRoom();
  const queue = Array.isArray(room.queue) ? room.queue : [];
  if (!room.currentTrack && !room.isPlaying && queue.length === 0) {
    return { room, changed: false };
  }
  return {
    changed: true,
    room: {
      ...createEmptyRoom(),
      anchorServerMs: nowMs,
      updatedBy: String(actorName || 'System').slice(0, 64),
      revision: Number(room.revision || 0) + 1,
    },
  };
}

export function sanitizeTrack(track, addedBy = '') {
  if (!track || typeof track !== 'object') return null;
  const uri = String(track.uri || '').trim();
  if (!uri || !uri.startsWith('spotify:')) return null;

  const durationRaw = Number(track.durationMs || 0);
  const durationMs =
    Number.isFinite(durationRaw) && durationRaw > 0 ? Math.round(durationRaw) : 0;

  return {
    id: String(track.id || '').trim(),
    uri,
    name: String(track.name || 'Unknown Track').slice(0, 200),
    artists: String(track.artists || '').slice(0, 200),
    albumName: String(track.albumName || '').slice(0, 200),
    albumArt: String(track.albumArt || '').slice(0, 500),
    durationMs,
    addedBy: String(addedBy || track.addedBy || '').slice(0, 64),
  };
}

export function computeCurrentPositionMs(room, nowMs = Date.now()) {
  if (!room || !room.currentTrack) return 0;
  const base = Math.max(0, Number(room.basePositionMs || 0));
  const duration = Math.max(0, Number(room.currentTrack.durationMs || 0));
  const pos = room.isPlaying
    ? base + Math.max(0, Number(nowMs) - Number(room.anchorServerMs || nowMs))
    : base;
  if (duration > 0) {
    return Math.max(0, Math.min(duration, Math.round(pos)));
  }
  return Math.max(0, Math.round(pos));
}

export function getRemainingTrackMs(room, nowMs = Date.now()) {
  if (!room || !room.isPlaying || !room.currentTrack) return null;
  const duration = Number(room.currentTrack.durationMs || 0);
  if (!Number.isFinite(duration) || duration <= 0) return null;
  return Math.max(0, duration - computeCurrentPositionMs(room, nowMs));
}

export function applyRoomAction(
  roomInput,
  action,
  payload = {},
  actorName = '',
  nowMs = Date.now(),
  nextQueueIdFn = () => `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
) {
  const room = roomInput && typeof roomInput === 'object' ? roomInput : createEmptyRoom();
  const queue = Array.isArray(room.queue) ? room.queue.slice() : [];
  const actor = String(actorName || '').slice(0, 64);

  const finalize = (patch) => ({
    changed: true,
    room: {
      ...room,
      ...patch,
      updatedBy: actor || room.updatedBy || '',
      revision: Number(room.revision || 0) + 1,
    },
  });

  switch (action) {
    case 'play': {
      if (!room.currentTrack) {
        if (queue.length === 0) return { room, changed: false };
        const [nextTrack, ...rest] = queue;
        return finalize({
          currentTrack: nextTrack,
          queue: rest,
          isPlaying: true,
          basePositionMs: 0,
          anchorServerMs: nowMs,
        });
      }
      if (room.isPlaying) return { room, changed: false };
      return finalize({
        isPlaying: true,
        basePositionMs: computeCurrentPositionMs(room, nowMs),
        anchorServerMs: nowMs,
      });
    }

    case 'pause': {
      if (!room.currentTrack || !room.isPlaying) return { room, changed: false };
      return finalize({
        isPlaying: false,
        basePositionMs: computeCurrentPositionMs(room, nowMs),
        anchorServerMs: nowMs,
      });
    }

    case 'toggle': {
      if (!room.currentTrack) {
        return applyRoomAction(room, 'play', payload, actor, nowMs, nextQueueIdFn);
      }
      return applyRoomAction(
        room,
        room.isPlaying ? 'pause' : 'play',
        payload,
        actor,
        nowMs,
        nextQueueIdFn
      );
    }

    case 'seek': {
      if (!room.currentTrack) return { room, changed: false };
      const rawPos = Number(payload && payload.positionMs);
      if (!Number.isFinite(rawPos)) return { room, changed: false };
      const duration = Number(room.currentTrack.durationMs || 0);
      const clamped =
        duration > 0
          ? Math.max(0, Math.min(duration, Math.round(rawPos)))
          : Math.max(0, Math.round(rawPos));
      return finalize({
        basePositionMs: clamped,
        anchorServerMs: nowMs,
      });
    }

    case 'play-now': {
      const track = sanitizeTrack(payload && payload.track, actor);
      if (!track) return { room, changed: false };
      const rawPos = Number(payload && payload.positionMs);
      const startPos = Number.isFinite(rawPos) && rawPos >= 0 ? Math.round(rawPos) : 0;
      return finalize({
        currentTrack: track,
        isPlaying: true,
        basePositionMs: startPos,
        anchorServerMs: nowMs,
      });
    }

    case 'next': {
      if (queue.length === 0) {
        if (!room.currentTrack && !room.isPlaying) return { room, changed: false };
        return finalize({
          currentTrack: null,
          isPlaying: false,
          basePositionMs: 0,
          anchorServerMs: nowMs,
          queue: [],
        });
      }
      const [nextTrack, ...rest] = queue;
      return finalize({
        currentTrack: nextTrack,
        queue: rest,
        isPlaying: true,
        basePositionMs: 0,
        anchorServerMs: nowMs,
      });
    }

    case 'queue-add': {
      const track = sanitizeTrack(payload && payload.track, actor);
      if (!track) return { room, changed: false };
      const queuedTrack = {
        ...track,
        queueId: String(nextQueueIdFn()),
      };
      if (!room.currentTrack) {
        return finalize({
          currentTrack: queuedTrack,
          isPlaying: true,
          basePositionMs: 0,
          anchorServerMs: nowMs,
          queue,
        });
      }
      return finalize({
        queue: [...queue, queuedTrack],
      });
    }

    case 'queue-remove': {
      const queueId = String((payload && payload.queueId) || '');
      const index = Number(payload && payload.index);
      let nextQueue = queue;
      if (queueId) {
        nextQueue = queue.filter((t) => t.queueId !== queueId);
      } else if (Number.isInteger(index) && index >= 0 && index < queue.length) {
        nextQueue = queue.filter((_, i) => i !== index);
      }
      if (nextQueue.length === queue.length) return { room, changed: false };
      return finalize({ queue: nextQueue });
    }

    case 'queue-move': {
      const queueId = String((payload && payload.queueId) || '');
      const fromIndex = queueId
        ? queue.findIndex((t) => t.queueId === queueId)
        : Number(payload && payload.fromIndex);
      if (!Number.isInteger(fromIndex) || fromIndex < 0 || fromIndex >= queue.length) {
        return { room, changed: false };
      }

      let toIndex = Number(payload && payload.toIndex);
      if (!Number.isInteger(toIndex)) {
        if (payload && payload.direction === 'up') toIndex = fromIndex - 1;
        else if (payload && payload.direction === 'down') toIndex = fromIndex + 1;
      }
      if (
        !Number.isInteger(toIndex) ||
        toIndex < 0 ||
        toIndex >= queue.length ||
        toIndex === fromIndex
      ) {
        return { room, changed: false };
      }

      const nextQueue = queue.slice();
      const [moved] = nextQueue.splice(fromIndex, 1);
      nextQueue.splice(toIndex, 0, moved);
      return finalize({ queue: nextQueue });
    }

    case 'queue-clear': {
      if (queue.length === 0) return { room, changed: false };
      return finalize({ queue: [] });
    }

    default:
      return { room, changed: false };
  }
}
