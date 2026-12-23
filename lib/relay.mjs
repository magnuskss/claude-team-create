// Connects two PCs on different networks without opening anything on either router: both dial out
// to a public MQTT message broker and exchange small sealed packets there. A Tube turns those
// packets back into an ordinary stream, and the normal encrypted team link runs inside it.
// The broker only sees random-looking bytes under a random-looking name, both made from the join code.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';

// Free test brokers without any promise of being up, hence two. The host waits on both.
export const RELAYS = ['mqtts://broker.hivemq.com:8883', 'mqtts://broker.emqx.io:8883'];

const PIECE = 48 * 1024;
const WINDOW = 12;          // pieces on their way at once
const SILENCE = 20_000;     // no sign of life for this long means the other PC is gone
const MAX_TUBES = 8;
const DATA = 0, ACK = 1, CLOSE = 2;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the little bit of MQTT 3.1.1 this needs ----

const str = (s) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]); };
function packet(type, ...parts) {
  const body = Buffer.concat(parts), head = [type];
  let n = body.length;
  do { head.push((n & 127) | (n > 127 ? 128 : 0)); n >>= 7; } while (n);
  return Buffer.concat([Buffer.from(head), body]);
}

/** Joins a broker and listens to one topic. */
async function broker(url, topic, onMessage) {
  const { protocol, hostname, port } = new URL(url);
  const sock = protocol === 'mqtts:' ? tls.connect({ host: hostname, port, servername: hostname }) : net.connect(port, hostname);
  sock.setNoDelay(true);
  const replies = {};
  let buf = Buffer.alloc(0);
  sock.on('data', (d) => {
    buf = buf.length ? Buffer.concat([buf, d]) : d;
    for (;;) {
      let n = 0, i = 1, shift = 0, c;
      do { if (i >= buf.length) return; c = buf[i++]; n += (c & 127) << shift; shift += 7; } while (c & 128 && shift < 28);
      if (n > 1024 * 1024) return sock.destroy(new Error('the relay sent too much'));
      if (buf.length < i + n) return;
      const type = buf[0] >> 4, body = buf.subarray(i, i + n);
      buf = buf.subarray(i + n);
      if (type === 3) { if (n > 2) onMessage(body.subarray(2 + body.readUInt16BE(0))); } else replies[type]?.(body);
    }
  });
  const closed = new Promise((r) => sock.once('close', r));
  const step = (type, send) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => sock.destroy(new Error('the relay does not answer')), 8000);
    const fail = (e) => { clearTimeout(timer); reject(e instanceof Error ? e : new Error('the relay closed the connection')); };
    sock.once('error', fail); sock.once('close', fail);
    const done = (body) => { clearTimeout(timer); sock.off('error', fail); sock.off('close', fail); resolve(body); };
    if (type) replies[type] = done; else sock.once(protocol === 'mqtts:' ? 'secureConnect' : 'connect', done);
    if (send) sock.write(send);
  });
  await step();
  const hello = await step(2, packet(0x10, str('MQTT'), Buffer.from([4, 2, 0, 40]), str(randomBytes(11).toString('hex'))));
  if (hello[1]) { sock.destroy(); throw new Error('the relay refused the connection'); }
  await step(9, packet(0x82, Buffer.from([0, 1]), str(topic), Buffer.from([0])));
  sock.on('error', () => {});
  let pings = 0;
  replies[13] = () => { pings = 0; };
  const beat = setInterval(() => { if (++pings > 2) sock.destroy(); else sock.write(packet(0xc0)); }, 12_000);
  closed.then(() => clearInterval(beat));
  return { publish: (to, data) => sock.writable && sock.write(packet(0x30, str(to), data)), closed, close: () => sock.destroy() };
}

// ---- sealed packets ----

function sealer(secret) {
  const key = (label) => createHmac('sha256', Buffer.from(secret, 'hex')).update(`claude-team relay ${label}`).digest();
  const name = key('name').toString('hex').slice(0, 40);
  const side = (label) => ({ topic: `${name}/${label}`, key: key(label) });
  return { host: side('host'), guest: side('guest') };
}
function seal(key, sid, type, num, data = Buffer.alloc(0)) {
  const nonce = randomBytes(12), head = Buffer.alloc(13);
  sid.copy(head); head[8] = type; head.writeUInt32BE(num, 9);
  const c = createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  return Buffer.concat([nonce, c.update(head), c.update(data), c.final(), c.getAuthTag()]);
}
/** Null for anything not made with this team's code: other people can write to a public broker too. */
function unseal(key, b) {
  if (b.length < 41) return null;
  try {
    const d = createDecipheriv('chacha20-poly1305', key, b.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(b.subarray(-16));
    const p = Buffer.concat([d.update(b.subarray(12, -16)), d.final()]);
    return { sid: p.subarray(0, 8), type: p[8], num: p.readUInt32BE(9), data: p.subarray(13) };
  } catch { return null; }
}

/** An ordered, loss-free stream on top of packets that may get lost. */
export class Tube extends Duplex {
  #send; #next = 0; #flying = new Map(); #expect = 0; #early = new Map(); #resume = null; #rtt = 500; #gap = 0; #timer; #beat = Date.now();

  constructor(send) {
    super();
    this.#send = send;            // (type, num, data)
    this.lastSeen = Date.now();
    this.#timer = setInterval(() => this.#tick(), 250);
  }

  _read() {}
  _write(chunk, _, done) { this._writev([{ chunk }], done); }
  _writev(chunks, done) {
    const all = Buffer.concat(chunks.map((c) => c.chunk));
    let at = 0;
    const more = () => {
      while (at < all.length) {
        if (this.#flying.size >= WINDOW) { this.#resume = more; return; }
        const piece = { data: all.subarray(at, at += PIECE), at: Date.now(), tries: 0 };
        this.#flying.set(this.#next, piece);
        this.#send(DATA, this.#next++, piece.data);
      }
      this.#resume = null;
      done();
    };
    more();
  }
  _final(done) { done(); }
  _destroy(e, done) { clearInterval(this.#timer); this.#send(CLOSE, 0); done(e); }

  receive({ type, num, data }) {
    if (this.destroyed) return;
    this.lastSeen = Date.now();
    if (type === CLOSE) return this.destroy();
    if (type === ACK) {
      for (const [n, p] of this.#flying) {
        if (n >= num) break;
        if (!p.tries) this.#rtt = this.#rtt * 0.8 + (Date.now() - p.at) * 0.2;
        this.#flying.delete(n);
        this.#gap = 0;
      }
      // Later pieces keep arriving while this one is missing: it got lost, so do not wait for the timer.
      const lost = this.#flying.get(num);
      if (lost && ++this.#gap >= 3 && Date.now() - lost.at > this.#rtt) { this.#gap = 0; this.#again(num, lost); }
      return void this.#resume?.();
    }
    if (num >= this.#expect && num < this.#expect + 2 * WINDOW) this.#early.set(num, data);
    for (let d; (d = this.#early.get(this.#expect)); this.#expect++) { this.#early.delete(this.#expect); this.push(d); }
    this.#ack();
  }

  #again(num, piece) { piece.at = Date.now(); piece.tries++; this.#send(DATA, num, piece.data); }

  #ack() { this.#beat = Date.now(); this.#send(ACK, this.#expect); }

  #tick() {
    const now = Date.now();
    if (now - this.lastSeen > SILENCE) return this.destroy(new Error('no answer'));
    let again = 0;
    for (const [n, p] of this.#flying) {
      if (now - p.at < Math.max(1000, this.#rtt * 4) * Math.min(1 + p.tries, 5)) continue;
      this.#again(n, p);
      if (++again === 3) break; // a lossy relay is usually an overloaded one
    }
    if (now - this.#beat > 5000) this.#ack();
  }
}

/** On the host PC: hands every guest that arrives through a relay to onTube, until closed. */
export function relayHost({ secret, relays, onTube, log }) {
  const { host, guest } = sealer(secret);
  let stopped = false;
  const open = new Set();
  for (const url of relays) (async () => {
    for (let pause = 2000; !stopped; pause = Math.min(pause * 2, 60_000)) {
      const tubes = new Map();
      try {
        const b = await broker(url, host.topic, (raw) => {
          const p = unseal(host.key, raw);
          if (!p) return;
          const id = p.sid.toString('hex'), sid = Buffer.from(p.sid);
          let tube = tubes.get(id);
          if (!tube) {
            const send = (type, num, data) => b.publish(guest.topic, seal(guest.key, sid, type, num, data));
            if (p.type === CLOSE) return;
            if (p.type !== DATA || p.num !== 0 || tubes.size >= MAX_TUBES) return send(CLOSE, 0);
            tube = new Tube(send);
            tubes.set(id, tube);
            tube.on('error', () => {});
            tube.once('close', () => tubes.delete(id));
            onTube(tube);
          }
          tube.receive(p);
        });
        if (stopped) { b.close(); break; }
        open.add(b);
        pause = 1000;
        log(`reachable over the internet through ${new URL(url).hostname}`);
        await b.closed;
        open.delete(b);
        for (const t of tubes.values()) t.destroy();
      } catch (e) { log(`relay ${new URL(url).hostname}: ${e.message}`); }
      if (!stopped) await wait(pause);
    }
  })();
  return { close() { stopped = true; for (const b of open) b.close(); } };
}

/** On the other PC: a stream to the host through this relay. The host must be there to answer. */
export async function relayGuest({ secret, relay }) {
  const { host, guest } = sealer(secret);
  const sid = randomBytes(8);
  let tube;
  const b = await broker(relay, guest.topic, (raw) => {
    const p = unseal(guest.key, raw);
    if (p && sid.equals(p.sid)) tube?.receive(p);
  });
  tube = new Tube((type, num, data) => b.publish(host.topic, seal(host.key, sid, type, num, data)));
  tube.once('close', () => setTimeout(b.close, 200)); // lets the goodbye out
  b.closed.then(() => tube.destroy());
  return tube;
}
