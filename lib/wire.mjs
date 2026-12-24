// Newline-delimited JSON over any duplex stream, with request/response on top.
// The same framing is used PC-to-PC (inside TLS) and locally (MCP, hooks, Godot).
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import zlib from 'node:zlib';

const MAX_LINE = 160 * 1024 * 1024; // room for one MAX_FILE upload in base64

/** Agreed on in the TLS handshake, so a PC with an older version still connects, uncompressed. */
export const SMALL = 'claude-team-small';

/** Compresses everything on a stream. Scripts shrink a lot, and files lose what base64 added. */
export function squeeze(sock) {
  const out = zlib.createDeflateRaw({ level: 1 }), back = zlib.createInflateRaw();
  const end = (e) => stream.destroy(e);
  const stream = new Duplex({
    read() {},
    writev(chunks, done) { out.write(Buffer.concat(chunks.map((c) => c.chunk))); out.flush(zlib.constants.Z_SYNC_FLUSH, () => done()); },
    destroy(e, done) { for (const s of [sock, out, back]) s.destroy(); done(e); },
  });
  back.on('data', (d) => stream.push(d));
  for (const s of [sock, out, back]) { s.on('error', end); s.once('close', () => end()); }
  out.pipe(sock).pipe(back);
  return stream;
}

export class Peer extends EventEmitter {
  #chunks = [];
  #size = 0;
  #calls = new Map();
  #nextId = 1;

  /** handler(op, args, peer) answers calls from the other side. */
  constructor(stream, handler) {
    super();
    this.stream = stream;
    this.handler = handler;
    this.closed = false;
    this.lastSeen = Date.now();
    stream.on('data', (d) => this.#data(d));
    stream.on('error', (e) => { this.error = e; });
    stream.on('close', () => {
      this.closed = true;
      const err = this.error ?? new Error('connection closed');
      for (const c of this.#calls.values()) { clearTimeout(c.timer); c.reject(err); }
      this.#calls.clear();
      this.emit('close', this.error);
    });
  }

  #data(d) {
    this.lastSeen = Date.now();
    let start = 0;
    for (let nl; (nl = d.indexOf(10, start)) !== -1; start = nl + 1) {
      this.#chunks.push(d.subarray(start, nl));
      const line = Buffer.concat(this.#chunks).toString('utf8');
      this.#chunks = [];
      this.#size = 0;
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { return this.stream.destroy(new Error('bad message')); }
      this.#message(msg);
      if (this.stream.destroyed) return;
    }
    if (start < d.length) {
      this.#chunks.push(d.subarray(start));
      this.#size += d.length - start;
      if (this.#size > MAX_LINE) this.stream.destroy(new Error('message too large'));
    }
  }

  async #message(m) {
    if (m.push) return void this.emit('push', m.push, m.data);
    if (m.op) {
      try {
        this.#send({ id: m.id, result: (await this.handler(m.op, m.args ?? {}, this)) ?? {} });
      } catch (e) {
        this.#send({ id: m.id, error: e.message });
      }
      return;
    }
    const c = this.#calls.get(m.id);
    if (!c) return;
    this.#calls.delete(m.id);
    clearTimeout(c.timer);
    if (m.error !== undefined) c.reject(Object.assign(new Error(m.error), { remote: true }));
    else c.resolve(m.result);
  }

  #send(obj) {
    if (!this.closed && !this.stream.destroyed) this.stream.write(JSON.stringify(obj) + '\n');
  }

  push(type, data) { this.#send({ push: type, data }); }

  /** timeout 0 waits until the connection closes. */
  call(op, args = {}, timeout = 30000) {
    if (this.closed) return Promise.reject(new Error('connection closed'));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = timeout
        ? setTimeout(() => { this.#calls.delete(id); reject(new Error(`${op} timed out`)); }, timeout)
        : undefined;
      this.#calls.set(id, { resolve, reject, timer });
      this.#send({ id, op, args });
    });
  }

  close() { this.stream.destroy(); }
}
