import { DurableObject } from 'cloudflare:workers';
import {
  createEmptyRoom,
  resetRoom,
  applyRoomAction,
  getRemainingTrackMs,
} from './room-logic.js';

const ROOM_STORAGE_KEY = 'room';
const ROOM_ID = 'main';
const ROOM_ACTIONS = new Set([
  'play',
  'pause',
  'toggle',
  'seek',
  'play-now',
  'next',
  'queue-add',
  'queue-remove',
  'queue-move',
  'queue-clear',
]);

export class JamRoom extends DurableObject {
  async loadRoom() {
    const saved = await this.ctx.storage.get(ROOM_STORAGE_KEY);
    return saved && typeof saved === 'object' ? saved : createEmptyRoom();
  }

  async saveRoom(room) {
    await this.ctx.storage.put(ROOM_STORAGE_KEY, room);
  }

  async scheduleAlarm(room, nowMs = Date.now()) {
    const remaining = getRemainingTrackMs(room, nowMs);
    if (remaining !== null) {
      await this.ctx.storage.setAlarm(nowMs + remaining + 300);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  getAttachment(ws) {
    try {
      const data = ws.deserializeAttachment();
      if (data && typeof data === 'object') {
        return {
          id: String(data.id || ''),
          name: String(data.name || 'Friend'),
          joined: Boolean(data.joined),
        };
      }
    } catch {
      // Ignore attachment read failure
    }
    return { id: '', name: 'Friend', joined: false };
  }

  getMembers(excludeWs = null) {
    const seen = new Map();
    for (const socket of this.ctx.getWebSockets()) {
      if (excludeWs && socket === excludeWs) continue;
      const att = this.getAttachment(socket);
      const key = att.id || `anon-${seen.size}`;
      const existing = seen.get(key);
      if (!existing || (att.joined && !existing.joined)) {
        seen.set(key, {
          id: key,
          name: att.name || 'Friend',
          joined: Boolean(att.joined),
        });
      }
    }
    return Array.from(seen.values());
  }

  buildStatePayload(room, nowMs = Date.now(), excludeWs = null) {
    return JSON.stringify({
      type: 'room-state',
      room,
      members: this.getMembers(excludeWs),
      serverMs: nowMs,
    });
  }

  safeSend(ws, data) {
    try {
      ws.send(data);
    } catch {
      // Ignore broken/closing sockets
    }
  }

  broadcastState(room, nowMs = Date.now(), excludeWs = null) {
    const payload = this.buildStatePayload(room, nowMs, excludeWs);
    for (const socket of this.ctx.getWebSockets()) {
      if (excludeWs && socket === excludeWs) continue;
      this.safeSend(socket, payload);
    }
  }

  async clearRoomIfEmpty({ wasJoined = false, excludeWs = null } = {}) {
    const remainingSockets = this.ctx
      .getWebSockets()
      .filter((socket) => socket !== excludeWs);
    const joinedCount = this.getMembers(excludeWs).filter((m) => m.joined).length;
    if (remainingSockets.length > 0 && !(wasJoined && joinedCount === 0)) {
      return false;
    }

    const room = await this.loadRoom();
    const now = Date.now();
    const { room: nextRoom, changed } = resetRoom(room, 'Auto', now);
    await this.ctx.storage.deleteAlarm();
    if (changed) {
      await this.saveRoom(nextRoom);
      if (remainingSockets.length > 0) {
        this.broadcastState(nextRoom, now, excludeWs);
      }
      return true;
    }
    return false;
  }

  async fetch(request) {
    const upgrade = (request.headers.get('Upgrade') || '').toLowerCase();
    if (upgrade !== 'websocket') {
      const room = await this.loadRoom();
      return Response.json({
        ok: true,
        members: this.getMembers().length,
        hasTrack: Boolean(room.currentTrack),
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);

    const memberId = crypto.randomUUID();
    server.serializeAttachment({
      id: memberId,
      name: 'Friend',
      joined: false,
    });

    const room = await this.loadRoom();
    this.safeSend(server, this.buildStatePayload(room));

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, rawMessage) {
    let msg = null;
    try {
      const text =
        typeof rawMessage === 'string'
          ? rawMessage
          : new TextDecoder().decode(rawMessage);
      msg = JSON.parse(text);
    } catch {
      this.safeSend(ws, JSON.stringify({ type: 'error', error: 'Invalid JSON' }));
      return;
    }

    if (!msg || typeof msg !== 'object') return;
    const type = String(msg.type || '');

    if (type === 'ping') {
      this.safeSend(
        ws,
        JSON.stringify({
          type: 'pong',
          clientSentMs: Number(msg.clientSentMs || 0),
          serverMs: Date.now(),
        })
      );
      return;
    }

    if (type === 'hello' || type === 'set-joined') {
      const current = this.getAttachment(ws);
      const wasJoined = Boolean(current.joined);
      const next = {
        id: current.id || crypto.randomUUID(),
        name:
          typeof msg.name === 'string' && msg.name.trim()
            ? msg.name.trim().slice(0, 48)
            : current.name || 'Friend',
        joined:
          typeof msg.joined === 'boolean' ? msg.joined : current.joined,
      };
      ws.serializeAttachment(next);
      if (wasJoined && !next.joined) {
        const cleared = await this.clearRoomIfEmpty({ wasJoined: true });
        if (cleared) return;
      }
      const room = await this.loadRoom();
      this.broadcastState(room);
      return;
    }

    if (ROOM_ACTIONS.has(type)) {
      const att = this.getAttachment(ws);
      if (!att.joined) {
        this.safeSend(
          ws,
          JSON.stringify({ type: 'error', error: 'Join the Jam first.' })
        );
        return;
      }
      const room = await this.loadRoom();
      const now = Date.now();
      const { room: nextRoom, changed } = applyRoomAction(
        room,
        type,
        msg,
        att.name || 'Friend',
        now,
        () => crypto.randomUUID()
      );
      if (changed) {
        await this.saveRoom(nextRoom);
        await this.scheduleAlarm(nextRoom, now);
        this.broadcastState(nextRoom, now);
      } else {
        this.safeSend(ws, this.buildStatePayload(room, now));
      }
      return;
    }

    this.safeSend(
      ws,
      JSON.stringify({ type: 'error', error: `Unknown message type: ${type}` })
    );
  }

  async webSocketClose(ws) {
    const wasJoined = Boolean(this.getAttachment(ws).joined);
    try {
      ws.close(1000, 'Closed');
    } catch {
      // Already closed
    }
    const cleared = await this.clearRoomIfEmpty({ wasJoined, excludeWs: ws });
    if (!cleared) {
      const room = await this.loadRoom();
      this.broadcastState(room, Date.now(), ws);
    }
  }

  async webSocketError(ws) {
    const wasJoined = Boolean(this.getAttachment(ws).joined);
    try {
      ws.close(1011, 'Error');
    } catch {
      // Already closed
    }
    const cleared = await this.clearRoomIfEmpty({ wasJoined, excludeWs: ws });
    if (!cleared) {
      const room = await this.loadRoom();
      this.broadcastState(room, Date.now(), ws);
    }
  }

  async alarm() {
    const room = await this.loadRoom();
    const now = Date.now();
    const joinedCount = this.getMembers().filter((m) => m.joined).length;
    if (joinedCount === 0) {
      const { room: nextRoom, changed } = resetRoom(room, 'Auto', now);
      await this.ctx.storage.deleteAlarm();
      if (changed) {
        await this.saveRoom(nextRoom);
        this.broadcastState(nextRoom, now);
      }
      return;
    }

    const remaining = getRemainingTrackMs(room, now);
    if (remaining === null) return;
    if (remaining > 600) {
      await this.scheduleAlarm(room, now);
      return;
    }

    const { room: nextRoom, changed } = applyRoomAction(
      room,
      'next',
      {},
      'Auto',
      now,
      () => crypto.randomUUID()
    );
    if (changed) {
      await this.saveRoom(nextRoom);
      await this.scheduleAlarm(nextRoom, now);
      this.broadcastState(nextRoom, now);
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isLocalHost =
      url.hostname === '127.0.0.1' || url.hostname === 'localhost';

    if (url.pathname === '/health') {
      return Response.json({ ok: true });
    }
    if (url.pathname !== '/' && url.pathname !== '/room/main') {
      return new Response('Not Found', { status: 404 });
    }

    const token = url.searchParams.get('token') || '';
    if (env.JAM_SECRET) {
      if (token !== env.JAM_SECRET) {
        return new Response('Unauthorized', { status: 401 });
      }
    } else if (!isLocalHost) {
      return new Response('Server missing JAM_SECRET', { status: 401 });
    }

    const id = env.JAM_ROOMS.idFromName(ROOM_ID);
    return env.JAM_ROOMS.get(id).fetch(request);
  },
};
