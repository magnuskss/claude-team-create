// A line straight from one home to the other, without opening anything on a router. Both PCs learn
// how they look from outside, swap that through a relay, and send to each other at the same moment:
// each router then takes the other PC's packets for answers and lets them in. Calls work like this.
// Some routers (often phone networks) do not allow it. Then the link stays on the relay.
import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';

// They only tell a PC its own outside address.
const MIRRORS = [['stun.l.google.com', 19302], ['stun.cloudflare.com', 3478]];
export const HI = 4;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Opens a UDP socket and finds every address the other PC might reach it at. */
export async function openLine() {
  const bind = (type) => new Promise((resolve, reject) => {
    const s = dgram.createSocket({ type, recvBufferSize: 4 << 20, sendBufferSize: 4 << 20 });
    s.once('error', reject);
    s.bind(0, () => { s.off('error', reject); s.on('error', () => {}); resolve(s); });
  });
  let six = true, closed = false;
  const sock = await bind('udp6').catch(() => { six = false; return bind('udp4'); }); // udp6 speaks both
  const send = (data, { address, port }) => {
    if (closed || (!six && !net.isIPv4(address))) return;
    sock.send(data, port, six && net.isIPv4(address) ? `::ffff:${address}` : address);
  };
  const { port } = sock.address();
  const addresses = Object.values(os.networkInterfaces()).flat()
    .filter((i) => !i.internal && (i.family === 'IPv4' ? !i.address.startsWith('169.254.') : six && /^[23]/.test(i.address)))
    .slice(0, 8).map((i) => ({ address: i.address, port }));

  const asked = randomBytes(12);
  let answers = 0;
  const onAnswer = (m) => {
    if (m.length < 20 || m.readUInt16BE(0) !== 0x0101 || !m.subarray(8, 20).equals(asked)) return;
    for (let i = 20; i + 12 <= m.length; i += 4 + ((m.readUInt16BE(i + 2) + 3) & ~3)) {
      if (m.readUInt16BE(i) !== 0x20 || m[i + 5] !== 1) continue;
      const seen = { address: [0x21, 0x12, 0xa4, 0x42].map((x, k) => m[i + 8 + k] ^ x).join('.'), port: m.readUInt16BE(i + 6) ^ 0x2112 };
      if (!addresses.some((a) => a.address === seen.address && a.port === seen.port)) addresses.push(seen);
      answers++;
    }
  };
  sock.on('message', onAnswer);
  const question = Buffer.concat([Buffer.from('000100002112a442', 'hex'), asked]);
  const ask = MIRRORS.map(async ([host, port]) => {
    const { address } = await dns.lookup(host, { family: 4 });
    for (let i = 0; i < 3 && answers < MIRRORS.length; i++) { send(question, { address, port }); await wait(200); }
  });
  const end = Date.now() + 800;
  Promise.allSettled(ask);
  while (answers < MIRRORS.length && Date.now() < end) await wait(20);
  sock.off('message', onAnswer);
  return { addresses, sock, send, close() { if (!closed) { closed = true; sock.close(); } } };
}

/**
 * Knocks on all of the other PC's addresses until one answers. Resolves with a function that sends
 * there. pack(type, num) and unpack(raw) seal the packets, so strangers cannot answer.
 */
export function meet(line, theirs, { pack, unpack, onPacket, ms = 4000 }) {
  const doors = (Array.isArray(theirs) ? theirs : []).slice(0, 12)
    .filter((a) => net.isIP(a?.address) && Number.isInteger(a.port) && a.port > 0 && a.port < 65536);
  return new Promise((resolve, reject) => {
    const stop = () => { clearInterval(knock); clearTimeout(timer); };
    const found = (from) => { stop(); resolve((type, num, data) => line.send(pack(type, num, data), from)); };
    line.sock.on('message', (raw, from) => {
      const p = unpack(raw);
      if (!p) return;
      if (p.type === HI) return p.num ? found(from) : line.send(pack(HI, 1), from);
      found(from); // it already uses this line, so it works both ways
      onPacket(p);
    });
    const go = () => { for (const d of doors) line.send(pack(HI, 0), d); };
    const knock = setInterval(go, 60);
    const timer = setTimeout(() => { stop(); reject(new Error('no direct way')); }, ms);
    go();
  });
}
