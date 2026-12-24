// Connects two PCs on different networks without opening anything on either router: both dial out
// to a public MQTT message broker and exchange small sealed packets there. A Tube turns those
// packets back into an ordinary stream, and the normal encrypted team link runs inside it.
// The broker only sees random-looking bytes under a random-looking name, both made from the join code.
// Through the same broker the PCs also agree on a direct line (direct.mjs), which is used when it works.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { meet, openLine } from './direct.mjs';

// Free test brokers without any promise of being up, hence several. The host waits on all of them.
// The last one uses the port of ordinary websites, for networks that block the MQTT port. Its login is public too.
export const RELAYS = ['mqtts://broker.hivemq.com:8883', 'mqtts://broker.emqx.io:8883', 'wss://public:public@public.cloud.shiftr.io'];

const PIECE = 48 * 1024;
const WINDOW = 12;          // pieces on their way at once
const SILENCE = 20_000;     // no sign of life for this long means the other PC is gone
const MAX_TUBES = 8;
const DATA = 0, ACK = 1, CLOSE = 2, OFFER = 3; // 4 is HI in direct.mjs
const DIRECT = { piece: 1150, window: 32, most: 2048, patience: 200, tick: 50 }; // one piece fits one internet packet
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the little bit of MQTT 3.1.1 this needs ----

const str = (s) => { const b = Buffer.from(s); return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]); };
function packet(type, ...parts) {
  const body = Buffer.concat(parts), head = [type];
  let n = body.length;
  do { head.push((n & 127) | (n > 127 ? 128 : 0)); n >>= 7; } while (n);
  return Buffer.concat([Buffer.from(head), body]);
}

/** A WebSocket that behaves like an ordinary socket. */
function webSocket(url) {
  const ws = new WebSocket(url, 'mqtt');
  ws.binaryType = 'arraybuffer';
  const sock = new Duplex({
    read() {},
    write(data, _, done) { ws.send(data); done(); },
    destroy(e, done) { ws.close(); done(e); },
  });
  ws.onopen = () => sock.emit('connect');
  ws.onmessage = (m) => sock.push(Buffer.from(m.data));
  ws.onerror = ws.onclose = () => sock.destroy(new Error('the relay closed the connection'));
  return sock;
}

/** Joins a broker and listens to one topic. */
async function broker(url, topic, onMessage) {
  const { protocol, hostname, host, pathname, port, username, password } = new URL(url);
  const sock = /^wss?:$/.test(protocol) ? webSocket(`${protocol}//${host}${pathname}`)
    : protocol === 'mqtts:' ? tls.connect({ host: hostname, port, servername: hostname }) : net.connect(port, hostname);
  sock.setNoDelay?.(true);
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
  const login = username ? [str(decodeURIComponent(username)), str(decodeURIComponent(password))] : [];
  const hello = await step(2, packet(0x10, str('MQTT'), Buffer.from([4, login.length ? 0xc2 : 2, 0, 40]), str(randomBytes(11).toString('hex')), ...login));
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
  #send; #o; #next = 0; #flying = new Map(); #resume = null; #timer; #rtt = 500; #best = Infinity;
  #expect = 0; #early = new Map(); #high = -1; #acking = false; #beat = Date.now();
  #window; #starting = true; #round = { at: 0, sent: 0, lost: 0, full: false, quick: Infinity }; #heard = -1; #held = 0;

  constructor(send, options = {}) {
    super();
    this.#o = { piece: PIECE, window: WINDOW, most: WINDOW, patience: 1000, tick: 250, ...options };
    this.#send = send;            // (type, num, data)
    this.#window = this.#o.window;
    this.lastSeen = Date.now();
    this.#timer = setInterval(() => this.#tick(), this.#o.tick);
  }

  _read() {}
  _write(chunk, _, done) { this._writev([{ chunk }], done); }
  _writev(chunks, done) {
    const all = Buffer.concat(chunks.map((c) => c.chunk));
    let at = 0;
    const more = () => {
      while (at < all.length) {
        // Pieces that arrived behind a missing one are not on their way any more.
        if (this.#flying.size - this.#held >= this.#window || this.#flying.size >= 2 * this.#o.most) { this.#round.full = true; this.#resume = more; return; }
        const piece = { data: all.subarray(at, at += this.#o.piece), at: Date.now(), tries: 0 };
        this.#flying.set(this.#next, piece);
        this.#round.sent++;
        this.#send(DATA, this.#next++, piece.data);
      }
      this.#resume = null;
      done();
    };
    more();
  }
  _final(done) { done(); }
  _destroy(e, done) { clearInterval(this.#timer); for (let i = 0; i < 3; i++) this.#send(CLOSE, 0); done(e); }

  receive({ type, num, data }) {
    if (this.destroyed) return;
    const now = this.lastSeen = Date.now();
    if (type === CLOSE) return this.destroy();
    if (type === ACK) {
      // data: the highest piece the other side has, then the ones it misses below that. Older versions send none.
      const high = data.length ? data.readUInt32BE(0) : num - 1;
      if (high > this.#heard) {
        const p = this.#flying.get(high);
        if (p && !p.tries) { const took = now - p.at; this.#rtt = this.#heard < 0 ? took : this.#rtt * 0.8 + took * 0.2; this.#best = Math.min(this.#best, took); this.#round.quick = Math.min(this.#round.quick, took); }
        this.#heard = high;
      }
      for (const n of this.#flying.keys()) { if (n >= num) break; this.#flying.delete(n); }
      this.#held = data.length ? Math.max(0, high + 1 - num - (data.length / 4 - 1)) : 0;
      for (let i = 4; i + 4 <= data.length; i += 4) { // named, so nothing has to wait for the timer
        const n = data.readUInt32BE(i), p = this.#flying.get(n);
        if (p && now - p.at > this.#rtt * 1.2 + 10) this.#again(n, p);
      }
      this.#adapt(now);
      return void this.#resume?.();
    }
    if (type !== DATA) return;
    if (num >= this.#expect && num < this.#expect + 2 * this.#o.most) { this.#early.set(num, data); this.#high = Math.max(this.#high, num); }
    for (let d; (d = this.#early.get(this.#expect)); this.#expect++) { this.#early.delete(this.#expect); this.push(d); }
    if (this.#acking) return;
    this.#acking = true; // one answer for everything that arrived together
    setImmediate(() => { this.#acking = false; if (!this.destroyed) this.#ack(); });
  }

  /** Finds the speed the line can take. Backs off before it fills up, so games and calls at home stay smooth. */
  #adapt(now) {
    const r = this.#round;
    if (this.#o.most === this.#o.window || now - r.at < Math.max(this.#rtt, 20)) return;
    const queued = r.quick < Infinity ? r.quick - this.#best : 0; // ms that packets wait in the router
    if (r.lost > 2 + r.sent * 0.06) { this.#window *= 0.7; this.#starting = false; }
    else if (queued > 25 + this.#best / 5) { this.#window *= this.#starting ? 0.6 : 0.9; this.#starting = false; }
    else if (r.full) this.#window += this.#starting ? this.#window : Math.max(4, this.#window / 16);
    this.#window = Math.min(this.#o.most, Math.max(16, Math.round(this.#window)));
    if (this.#best < Infinity) this.#best += (this.#rtt - this.#best) / 100; // the route may have changed
    this.#round = { at: now, sent: 0, lost: 0, full: false, quick: Infinity };
  }

  #again(num, piece) { piece.at = Date.now(); if (!piece.tries++) this.#round.lost++; this.#send(DATA, num, piece.data); }

  #ack() {
    this.#beat = Date.now();
    if (this.#high < 0) return this.#send(ACK, 0);
    const missing = [];
    if (this.#early.size) for (let n = this.#expect; n < this.#high && missing.length < 250; n++) if (!this.#early.has(n)) missing.push(n);
    const data = Buffer.alloc(this.#early.size ? 4 + missing.length * 4 : 4);
    data.writeUInt32BE(this.#high);
    missing.forEach((n, i) => data.writeUInt32BE(n, 4 + i * 4));
    this.#send(ACK, this.#expect, data);
  }

  #tick() {
    const now = Date.now();
    if (now - this.lastSeen > SILENCE) return this.destroy(new Error('no answer'));
    let again = 0, first = true;
    for (const [n, p] of this.#flying) {
      const arrived = !first && n <= this.#heard; // or it is named as missing and gets its turn then
      first = false;
      if (arrived || now - p.at < Math.max(this.#o.patience, this.#rtt * 4) * Math.min(1 + p.tries, 5)) continue;
      this.#again(n, p);
      if (++again === 3) break; // a lossy relay is usually an overloaded one
    }
    if (now - this.#beat > 5000) this.#ack();
  }
}

const json = (b) => { try { return JSON.parse(b.toString()); } catch { return null; } };

/** One side of a direct line. mine: a promise of openLine(). Resolves with a Tube. */
async function lineTube(line, theirs, sid, sendKey, receiveKey) {
  let tube;
  const early = [];
  const send = await meet(line, theirs, {
    pack: (type, num, data) => seal(sendKey, sid, type, num, data),
    unpack: (raw) => { const p = unseal(receiveKey, raw); return p && sid.equals(p.sid) ? p : null; },
    onPacket: (p) => (tube ? tube.receive(p) : early.push(p)),
  }).catch((e) => { line.close(); throw e; });
  tube = new Tube(send, DIRECT);
  tube.direct = true;
  tube.on('error', () => {});
  tube.once('close', () => setTimeout(line.close, 200)); // lets the goodbye out
  for (const p of early) tube.receive(p);
  return tube;
}

/** On the host PC: hands every guest that arrives through a relay to onTube, until closed. */
export function relayHost({ secret, relays, direct = true, onTube, log }) {
  const { host, guest } = sealer(secret);
  let stopped = false;
  const open = new Set(), offers = new Map();
  let meeting = 0;
  /** A guest asks for a direct line, through every relay it can reach. Resolves with our addresses. */
  const offered = (p) => {
    const id = p.sid.toString('hex');
    if (offers.has(id)) return offers.get(id); // the same question again, or an old one replayed by a stranger
    if (!direct || meeting >= MAX_TUBES) return null;
    meeting++;
    const sid = Buffer.from(p.sid), theirs = json(p.data);
    const answer = openLine().then((line) => {
      lineTube(line, theirs, sid, guest.key, host.key).then((tube) => (stopped ? tube.destroy() : onTube(tube)), () => {}).finally(() => { meeting--; });
      return Buffer.from(JSON.stringify(line.addresses));
    }, () => { meeting--; return null; });
    offers.set(id, answer);
    if (offers.size > 500) offers.delete(offers.keys().next().value);
    return answer;
  };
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
            if (p.type === OFFER) return void Promise.resolve(offered(p)).then((mine) => (mine ? send(OFFER, 0, mine) : send(CLOSE, 0)));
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

/**
 * On the other PC: all ways to the host at once, as promises of a Tube. The host must be there to answer.
 * relayed: one per relay, ready as soon as the relay is. direct: straight to the host's home.
 */
export function relayGuest({ secret, relays, direct = true }) {
  const { host, guest } = sealer(secret);
  const lineSid = randomBytes(8);
  let answered;
  const answer = new Promise((resolve, reject) => { answered = { resolve, reject }; });
  const line = direct && relays.length ? openLine() : Promise.reject(new Error('no direct way'));
  line.catch(() => {});
  answer.catch(() => {});

  const relayed = relays.map(async (relay) => {
    const sid = randomBytes(8);
    let tube;
    const b = await broker(relay, guest.topic, (raw) => {
      const p = unseal(guest.key, raw);
      if (!p) return;
      if (sid.equals(p.sid)) tube?.receive(p);
      else if (lineSid.equals(p.sid)) { if (p.type === OFFER) answered.resolve(json(p.data)); else answered.reject(new Error('no direct way')); }
    });
    tube = new Tube((type, num, data) => b.publish(host.topic, seal(host.key, sid, type, num, data)));
    tube.on('error', () => {});
    tube.once('close', () => setTimeout(b.close, 200)); // lets the goodbye out
    b.closed.then(() => tube.destroy());
    line.then(async ({ addresses }) => { // relays may lose a packet, so ask a few times
      for (let i = 0; i < 4 && !tube.destroyed; i++) { b.publish(host.topic, seal(host.key, lineSid, OFFER, 0, Buffer.from(JSON.stringify(addresses)))); await wait(600); }
    }).catch(() => {});
    return tube;
  });
  const none = Promise.allSettled(relayed).then((all) => (all.some((r) => r.value) ? wait(3000) : 0)).then(() => { throw new Error('no direct way'); });
  none.catch(() => {});
  return {
    relayed,
    direct: line.then(async (l) => {
      const theirs = await Promise.race([answer, none]).catch((e) => { l.close(); throw e; });
      return lineTube(l, theirs, lineSid, host.key, guest.key);
    }),
  };
}
