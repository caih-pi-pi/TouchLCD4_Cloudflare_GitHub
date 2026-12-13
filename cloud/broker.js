import { DurableObject } from 'cloudflare:workers';

const DEVICE_ID = /^[0-9a-f]{12}$/;
const DEVICE_TOKEN = /^[0-9a-f]{64}$/;
const JOB_ID = /^[0-9a-f]{32}$/;
const CHECKSUM = /^[0-9a-f]{8}$/;
const STATUS_MESSAGE = /^([0-9a-f]{32}) (downloading|playing|error)(?: ([a-z][a-z0-9]*(?:_[a-z0-9]+)*))?$/;
const DEVICE_CAPABILITIES = new Map([
  ['CAPS image_rgb565_deflate', 'imageRgb565Deflate'],
  ['CAPS video_fps_header', 'videoFpsHeader'],
  ['CAPS video_deflate', 'videoDeflate'],
  ['CAPS download_display', 'downloadDisplay'],
]);
export const DOWNLOAD_DISPLAY_CODES = new Map([
  ['black', 'B'],
  ['progress', 'P'],
  ['speed', 'S'],
]);
const MAX_REASON_LENGTH = 40;
const MAX_PACKET = 512;
const MAX_FRAME = 4096;
const MAX_PENDING_CONNECTIONS = 64;
const CONNECT_TIMEOUT_MS = 8000;
const DOWNLOAD_DISPLAY_CAPABILITY_WAIT_MS = 1000;
const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

class PacketError extends Error {
  constructor(message, closeCode = 1002) {
    super(message);
    this.closeCode = closeCode;
  }
}

class PacketReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  get remaining() {
    return this.bytes.length - this.offset;
  }

  byte() {
    if (!this.remaining) throw new PacketError('Truncated MQTT packet');
    return this.bytes[this.offset++];
  }

  uint16() {
    return this.byte() * 256 + this.byte();
  }

  string() {
    const length = this.uint16();
    if (length > this.remaining) throw new PacketError('Truncated MQTT string');
    const start = this.offset;
    this.offset += length;
    return readText(this.bytes.subarray(start, this.offset));
  }

  finish() {
    if (this.remaining) throw new PacketError('Unexpected MQTT data');
  }
}

function readText(bytes) {
  let value;
  try {
    value = decoder.decode(bytes);
  } catch {
    throw new PacketError('Invalid MQTT text');
  }
  if (value.includes('\0')) throw new PacketError('Invalid MQTT text');
  return value;
}

function isHex(value, pattern, length) {
  return typeof value === 'string' && value.length === length && pattern.test(value);
}

function remainingLength(length) {
  const bytes = [];
  do {
    const digit = length % 128;
    length = Math.floor(length / 128);
    bytes.push(digit | (length ? 128 : 0));
  } while (length);
  return bytes;
}

function sendPacket(socket, type, body) {
  const length = remainingLength(body.length);
  const packet = new Uint8Array(1 + length.length + body.length);
  packet[0] = type;
  packet.set(length, 1);
  packet.set(body, 1 + length.length);
  socket.send(packet);
}

function packetEnd(data, offset) {
  let length = 0;
  for (let digit = 0; digit < 4; digit += 1) {
    const index = offset + 1 + digit;
    if (index >= data.length) return null;
    const value = data[index];
    length += (value & 127) * 128 ** digit;
    if (length > MAX_PACKET) throw new PacketError('MQTT packet too large', 1009);
    if (!(value & 128)) {
      if (digit && value === 0) throw new PacketError('Invalid MQTT length');
      const end = index + 1 + length;
      return end <= data.length ? { start: index + 1, end } : null;
    }
  }
  throw new PacketError('Invalid MQTT length');
}

function closeSocket(socket, code = 1000, reason = '') {
  if (socket.readyState === WebSocket.OPEN) socket.close(code, reason);
}

function publishCommand(socket, id, command) {
  const topic = utf8.encode(`touchlcd4/${id}/command`);
  const message = utf8.encode(command);
  const body = new Uint8Array(2 + topic.length + message.length);
  body[1] = topic.length;
  body.set(topic, 2);
  body.set(message, 2 + topic.length);
  sendPacket(socket, 0x30, body);
}

function publishJob(socket, state, job) {
  const kind = job.kind === 'image' ? 'I' : 'V';
  const display = state.downloadDisplay && DOWNLOAD_DISPLAY_CODES.get(job.downloadDisplay);
  const fields = [job.jobId, job.size, job.crc32, kind];
  if (display) fields.push(display);
  publishCommand(socket, state.id, `PLAY ${fields.join(' ')}`);
}

function isPendingJob(job) {
  return job?.status === 'queued' || job?.status === 'downloading';
}

export class DeviceBroker extends DurableObject {
  // A partial CONNECT can contain password bytes. Keep it in memory during the short handshake.
  connectFragments = new WeakMap();

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/mqtt' && request.method === 'GET') return this.upgrade(request);

    const id = request.headers.get('X-Device-Id') ?? '';
    if (!isHex(id, DEVICE_ID, 12)) return new Response(null, { status: 400 });
    const key = `job:${id}`;
    if (path === '/queue' && request.method === 'POST') return this.queue(request, id, key);

    if (request.method !== 'GET') return new Response(null, { status: 404 });
    const current = await this.ctx.storage.get(key);
    if (path === '/status') {
      const socket = this.subscriber(id);
      const state = socket?.deserializeAttachment();
      const result = {
        online: Boolean(socket),
        imageRgb565Deflate: state?.imageRgb565Deflate === true,
        videoFpsHeader: state?.videoFpsHeader === true,
        videoDeflate: state?.videoDeflate === true,
        downloadDisplay: state?.downloadDisplay === true,
        jobId: current?.jobId ?? null,
        status: current?.status ?? 'idle',
      };
      if (current?.status === 'error' && current.reason) result.reason = current.reason;
      return Response.json(result);
    }
    return new Response(null, { status: current && path === `/media/${current.jobId}` ? 204 : 404 });
  }

  async queue(request, id, key) {
    const job = await request.json().catch(() => null);
    if (job?.id !== id || !isHex(job.jobId, JOB_ID, 32) || !isHex(job.crc32, CHECKSUM, 8) ||
        !Number.isSafeInteger(job.size) || job.size < 1 || job.size > 0xffffffff ||
        (job.kind !== 'image' && job.kind !== 'video') ||
        (job.downloadDisplay !== undefined && !DOWNLOAD_DISPLAY_CODES.has(job.downloadDisplay))) {
      return new Response(null, { status: 400 });
    }

    return this.ctx.blockConcurrencyWhile(async () => {
      const current = await this.ctx.storage.get(key);
      const jobId = job.jobId;
      if (current?.jobId === jobId) {
        if (current.size !== job.size || current.crc32 !== job.crc32 || current.kind !== job.kind ||
            current.downloadDisplay !== job.downloadDisplay) {
          return new Response(null, { status: 409 });
        }
        if (isPendingJob(current)) await this.deliver(id, current);
        return Response.json({ jobId, status: current.status, previousJobId: null });
      }

      const queued = { jobId, size: job.size, crc32: job.crc32, kind: job.kind, status: 'queued' };
      if (job.downloadDisplay !== undefined) queued.downloadDisplay = job.downloadDisplay;
      await this.ctx.storage.put(key, queued);
      await this.deliver(id, queued);
      return Response.json({ jobId, status: queued.status, previousJobId: current?.jobId ?? null });
    });
  }

  async upgrade(request) {
    const protocols = request.headers.get('Sec-WebSocket-Protocol') ?? '';
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket' ||
        !protocols.split(',').some((protocol) => protocol.trim() === 'mqtt')) {
      return new Response('MQTT WebSocket upgrade required', { status: 426 });
    }
    if (!this.env.DEVICE_KEY) return new Response('MQTT unavailable', { status: 503 });

    return this.ctx.blockConcurrencyWhile(async () => {
      const pending = this.ctx.getWebSockets().filter((socket) =>
        socket.readyState === WebSocket.OPEN && !socket.deserializeAttachment()?.id);
      if (pending.length >= MAX_PENDING_CONNECTIONS) return new Response(null, { status: 503 });

      const { 0: client, 1: server } = new WebSocketPair();
      this.ctx.acceptWebSocket(server);
      const deadline = Date.now() + CONNECT_TIMEOUT_MS;
      server.serializeAttachment({ deadline });
      await this.scheduleAlarm(deadline);
      return new Response(null, {
        status: 101,
        webSocket: client,
        headers: { 'Sec-WebSocket-Protocol': 'mqtt' },
      });
    });
  }

  async scheduleAlarm(deadline) {
    if (!deadline) return;
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || deadline < alarm) await this.ctx.storage.setAlarm(deadline);
  }

  async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      let next = Infinity;
      for (const socket of this.ctx.getWebSockets()) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        const state = socket.deserializeAttachment();
        if (state.deadline && state.deadline <= now) {
          closeSocket(socket, 1008, 'MQTT timeout');
          continue;
        }
        if (state.deadline) next = Math.min(next, state.deadline);
        if (!state.waitingForDownloadDisplay) continue;
        if (state.downloadDisplayDeadline > now) {
          next = Math.min(next, state.downloadDisplayDeadline);
          continue;
        }
        await this.deliverWaitingJob(socket, state);
        if (socket.readyState === WebSocket.OPEN) socket.serializeAttachment(state);
      }
      if (next < Infinity) await this.ctx.storage.setAlarm(next);
    });
  }

  subscriber(id) {
    return this.ctx.getWebSockets().find((socket) => {
      if (socket.readyState !== WebSocket.OPEN) return false;
      const state = socket.deserializeAttachment();
      return state?.id === id && state.subscribed;
    });
  }

  async deliver(id, job) {
    const socket = this.subscriber(id);
    if (!socket) return;
    const state = socket.deserializeAttachment();
    await this.sendJob(socket, state, job);
    if (socket.readyState === WebSocket.OPEN) socket.serializeAttachment(state);
  }

  async sendJob(socket, state, job) {
    // A new session must advertise its capabilities before a mode can be sent.
    // Existing players get the original five-token command after a short grace period.
    if (job.downloadDisplay && !state.downloadDisplay && state.downloadDisplayDeadline > Date.now()) {
      state.waitingForDownloadDisplay = true;
      await this.scheduleAlarm(state.downloadDisplayDeadline);
      return;
    }
    state.waitingForDownloadDisplay = false;
    try {
      publishJob(socket, state, job);
    } catch {
      closeSocket(socket, 1011, 'MQTT send failed');
    }
  }

  async deliverWaitingJob(socket, state) {
    const job = await this.ctx.storage.get(`job:${state.id}`);
    state.waitingForDownloadDisplay = false;
    if (isPendingJob(job)) await this.sendJob(socket, state, job);
  }

  async webSocketMessage(socket, message) {
    // HMAC verification is asynchronous. Process packets in arrival order across messages.
    await this.ctx.blockConcurrencyWhile(async () => {
      if (socket.readyState !== WebSocket.OPEN) return;
      try {
        await this.receive(socket, message);
      } catch (error) {
        if (!(error instanceof PacketError)) throw error;
        closeSocket(socket, error.closeCode, error.message);
      }
    });
  }

  webSocketError(socket) {
    closeSocket(socket, 1011, 'MQTT connection failed');
  }

  webSocketClose(socket, code, reason) {
    if (socket.readyState !== WebSocket.CLOSING || code === 1006) return;
    if (code === 1005 || code === 1015) socket.close();
    else socket.close(code, reason);
  }

  async receive(socket, message) {
    if (typeof message === 'string') throw new PacketError('MQTT requires binary messages');
    const size = message instanceof Blob ? message.size : message.byteLength;
    if (size > MAX_FRAME) throw new PacketError('MQTT frame too large', 1009);
    if (!size) return;

    const state = socket.deserializeAttachment();
    if (state.deadline && Date.now() >= state.deadline) throw new PacketError('MQTT timeout', 1008);
    const frame = new Uint8Array(message instanceof Blob ? await message.arrayBuffer() : message);
    const pending = state.id ? state.pending : this.connectFragments.get(socket);
    const bytes = pending?.length ? new Uint8Array(pending.length + frame.length) : frame;
    if (pending?.length) {
      bytes.set(pending);
      bytes.set(frame, pending.length);
    }

    let offset = 0;
    while (offset < bytes.length && socket.readyState === WebSocket.OPEN) {
      const type = bytes[offset];
      if (state.id ? ![0x30, 0x32, 0x3a, 0x82, 0xc0, 0xe0].includes(type) : type !== 0x10) {
        throw new PacketError('Unexpected MQTT packet');
      }
      const packet = packetEnd(bytes, offset);
      if (!packet) break;
      const body = bytes.subarray(packet.start, packet.end);
      await this.handlePacket(socket, state, type, body);
      if (state.keepAlive) state.deadline = Date.now() + state.keepAlive;
      offset = packet.end;
    }

    if (socket.readyState !== WebSocket.OPEN) return;
    const rest = offset < bytes.length ? bytes.slice(offset) : undefined;
    if (state.id) {
      this.connectFragments.delete(socket);
      state.pending = rest;
    } else if (rest) {
      this.connectFragments.set(socket, rest);
    }
    socket.serializeAttachment(state);
    if (state.id && state.keepAlive) await this.scheduleAlarm(state.deadline);
  }

  async handlePacket(socket, state, type, body) {
    switch (type) {
      case 0x10:
        await this.connect(socket, state, body);
        break;
      case 0x82:
        await this.subscribe(socket, state, body);
        break;
      case 0x30:
      case 0x32:
      case 0x3a:
        await this.publishStatus(socket, state, type, body);
        break;
      case 0xc0:
        if (body.length) throw new PacketError('Invalid MQTT ping');
        sendPacket(socket, 0xd0, []);
        break;
      case 0xe0:
        if (body.length) throw new PacketError('Invalid MQTT disconnect');
        closeSocket(socket);
        break;
    }
  }

  async connect(socket, state, body) {
    const reader = new PacketReader(body);
    if (reader.string() !== 'MQTT') throw new PacketError('Invalid MQTT protocol');
    if (reader.byte() !== 4) {
      sendPacket(socket, 0x20, [0, 1]);
      closeSocket(socket, 1008, 'MQTT 3.1.1 required');
      return;
    }
    if (reader.byte() !== 0xc2) {
      sendPacket(socket, 0x20, [0, 5]);
      closeSocket(socket, 1008, 'MQTT requires an authenticated clean session');
      return;
    }

    const keepAlive = reader.uint16() * 1500;
    const clientId = reader.string();
    const id = reader.string();
    const token = reader.string();
    reader.finish();
    if (id !== clientId || !isHex(id, DEVICE_ID, 12) || !isHex(token, DEVICE_TOKEN, 64) ||
        !(await this.verifyToken(id, token))) {
      sendPacket(socket, 0x20, [0, 4]);
      closeSocket(socket, 1008, 'MQTT authentication failed');
      return;
    }

    for (const old of this.ctx.getWebSockets()) {
      if (old !== socket && old.deserializeAttachment()?.id === id) {
        closeSocket(old, 1000, 'MQTT session replaced');
      }
    }
    Object.assign(state, {
      id,
      subscribed: false,
      keepAlive,
      deadline: keepAlive ? Date.now() + keepAlive : null,
    });
    sendPacket(socket, 0x20, [0, 0]);
  }

  async verifyToken(id, token) {
    const key = await crypto.subtle.importKey(
      'raw', utf8.encode(this.env.DEVICE_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
    );
    const signature = Uint8Array.from(token.match(/../g), (byte) => Number.parseInt(byte, 16));
    return crypto.subtle.verify('HMAC', key, signature, utf8.encode(id));
  }

  async subscribe(socket, state, body) {
    const reader = new PacketReader(body);
    const packetId = reader.uint16();
    if (!packetId || !reader.remaining) throw new PacketError('Invalid MQTT subscription');
    const codes = [body[0], body[1]];
    const topic = `touchlcd4/${state.id}/command`;
    let accepted = false;
    while (reader.remaining) {
      const filter = reader.string();
      const qos = reader.byte();
      if (!filter || qos > 2) throw new PacketError('Invalid MQTT subscription');
      const valid = filter === topic && qos === 0;
      codes.push(valid ? 0 : 0x80);
      accepted ||= valid;
    }
    sendPacket(socket, 0x90, codes);
    if (!accepted) return;

    if (!state.subscribed) state.downloadDisplayDeadline = Date.now() + DOWNLOAD_DISPLAY_CAPABILITY_WAIT_MS;
    state.subscribed = true;
    publishCommand(socket, state.id, 'CAPS error_reason');
    publishCommand(socket, state.id, 'CAPS serial_tls');
    for (const capability of DEVICE_CAPABILITIES.keys()) publishCommand(socket, state.id, capability);
    const job = await this.ctx.storage.get(`job:${state.id}`);
    if (isPendingJob(job)) await this.sendJob(socket, state, job);
  }

  async publishStatus(socket, state, type, body) {
    const reader = new PacketReader(body);
    if (reader.string() !== `touchlcd4/${state.id}/status`) {
      throw new PacketError('MQTT publish denied', 1008);
    }
    const requiresAck = type !== 0x30;
    const packetId = requiresAck ? reader.uint16() : 0;
    if (requiresAck && !packetId) throw new PacketError('Invalid MQTT publish packet identifier');

    const message = readText(body.subarray(reader.offset));
    const capability = DEVICE_CAPABILITIES.get(message);
    if (capability) {
      if (requiresAck || !state.subscribed) throw new PacketError('Invalid MQTT capability announcement');
      state[capability] = true;
      if (capability === 'downloadDisplay' && state.waitingForDownloadDisplay) {
        await this.deliverWaitingJob(socket, state);
      }
    } else {
      await this.storeStatus(state.id, message);
    }
    if (requiresAck && socket.readyState === WebSocket.OPEN) {
      sendPacket(socket, 0x40, [packetId >> 8, packetId & 0xff]);
    }
  }

  async storeStatus(id, message) {
    if (message === 'ready') return;
    const result = STATUS_MESSAGE.exec(message);
    if (!result || result[0].length !== message.length) throw new PacketError('Invalid MQTT status');
    const [, jobId, status, reason] = result;
    if (reason && (status !== 'error' || reason.length > MAX_REASON_LENGTH)) {
      throw new PacketError('Invalid MQTT status reason');
    }
    const key = `job:${id}`;
    const current = await this.ctx.storage.get(key);
    if (current?.jobId !== jobId || (current.status === status && current.reason === reason)) return;
    if (status === 'downloading' && !isPendingJob(current)) return;

    const next = { ...current, status };
    if (reason) next.reason = reason;
    else delete next.reason;
    await this.ctx.storage.put(key, next);
  }
}
