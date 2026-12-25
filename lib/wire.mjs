// Newline-delimited JSON over any duplex stream, with request/response on top.
// The same framing is used PC-to-PC (inside TLS) and locally (MCP, hooks, Godot).
import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import zlib from 'node:zlib';

const MAX_LINE = 160 * 1024 * 1024; // room for one MAX_FILE upload in base64
const PIECE = 48 * 1024;
const MARK = 1;                     // first byte of a piece; JSON never starts with it

/** Agreed on in the TLS handshake, so a PC with an older version still connects, uncompressed. */
export const SMALL = 'claude-team-small';
/** The same, but big messages travel in pieces, so a small one never waits behind a big file. */
export const PIECES = 'claude-team-pieces', SMALL_PIECES = 'claude-team-small-pieces';

/** The conversation over a fresh TLS connection, in the best way both sides know. */
export const talk = (sock, handler) => new Peer([SMALL, SMALL_PIECES].includes(sock.alpnProtocol) ? squeeze(sock) : sock, handler, [PIECES, SMALL_PIECES].includes(sock.alpnProtocol));

/** What is different in b, seen from a: everything between the first and the last change. */
export function delta(a, b) {
  const most = Math.min(a.length, b.length);
  let head = 0, tail = 0;
  while (head < most && a[head] === b[head]) head++;
  while (tail < most - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return { head, tail, data: b.subarray(head, b.length - tail) };
}
export function patch(a, { head, tail, data }) {
  if (![head, tail].every((n) => Number.isInteger(n) && n >= 0) || head + tail > a.length) throw new Error('bad delta');
  return Buffer.concat([a.subarray(0, head), data, a.subarray(a.length - tail)]);
}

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

const NEWLINE = Buffer.from('\n');
const head = (id, last) => { const h = Buffer.alloc(6); h[0] = MARK; h.write(id.toString(16).padStart(4, '0').slice(-4), 1); h[5] = last ? 1 : 2; return h; }; // plain characters, so never a newline

export class Peer extends EventEmitter {
  #chunks = [];
  #size = 0;
  #calls = new Map();
  #nextId = 1;
  #big = [];            // big messages on their way out: { id, buf, at }
  #sending = false;
  #parts = new Map();   // big messages on their way in: id -> [pieces]
  #held = 0;

  /** handler(op, args, peer) answers calls from the other side. */
  constructor(stream, handler, pieces = false) {
    super();
    this.pieces = pieces;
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
      let line = Buffer.concat(this.#chunks);
      this.#chunks = [];
      this.#size = 0;
      if (line[0] === MARK && !(line = this.#join(line))) continue;
      line = line.toString('utf8');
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

  /** Adds a piece to its message. Returns the whole message with its last piece. */
  #join(line) {
    const id = line.readUInt32LE(1), last = line[5] === 1, parts = this.#parts.get(id) ?? [];
    parts.push(line.subarray(6));
    this.#held += line.length - 6;
    if (this.#held > MAX_LINE) return void this.stream.destroy(new Error('message too large'));
    if (!last) return void this.#parts.set(id, parts);
    this.#parts.delete(id);
    const whole = Buffer.concat(parts);
    this.#held -= whole.length;
    return whole;
  }

  #send(obj) {
    if (this.closed || this.stream.destroyed) return;
    const text = JSON.stringify(obj);
    if (!this.pieces || text.length < PIECE) return void this.stream.write(text + '\n');
    this.#big.push({ id: this.#nextId++, buf: Buffer.from(text), at: 0 });
    this.#sendPieces();
  }

  /** One piece at a time, always of the message that has the least left. */
  async #sendPieces() {
    if (this.#sending) return;
    this.#sending = true;
    while (this.#big.length && !this.closed && !this.stream.destroyed) {
      const m = this.#big.reduce((x, y) => (y.buf.length - y.at < x.buf.length - x.at ? y : x));
      const part = m.buf.subarray(m.at, m.at += PIECE), last = m.at >= m.buf.length;
      if (last) this.#big.splice(this.#big.indexOf(m), 1);
      await new Promise((r) => this.stream.write(Buffer.concat([head(m.id, last), part, NEWLINE]), r));
    }
    this.#sending = false;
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
