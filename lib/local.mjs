// Finding, starting and talking to this PC's daemon.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Peer } from './wire.mjs';

export const MAIN = fileURLToPath(new URL('../team.mjs', import.meta.url));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Changes whenever this copy of the app does, also when a newer one was unpacked over it. */
export function build() {
  const dir = path.dirname(fileURLToPath(import.meta.url)), h = createHash('sha256');
  for (const f of fs.readdirSync(dir).sort()) if (f.endsWith('.mjs')) h.update(fs.readFileSync(path.join(dir, f)));
  return h.digest('hex').slice(0, 16);
}

export function readConfig(root) {
  const file = path.join(root, '.claude-team', 'config.json');
  if (!fs.existsSync(file)) throw new Error(`${root} is not set up. Run "host" or "join" first.`);
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (config.computer !== os.hostname()) {
    throw new Error('This folder was copied from another PC. Delete its .claude-team folder and run "join" here.');
  }
  return config;
}

/** Connects to a running daemon, or throws. */
export async function connect(root) {
  const { port, token } = JSON.parse(fs.readFileSync(path.join(root, '.claude-team', 'local.json'), 'utf8'));
  const sock = net.connect(port, '127.0.0.1');
  await new Promise((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject); });
  sock.setNoDelay(true);
  const peer = new Peer(sock, () => ({}));
  await peer.call('auth', { token }, 3000);
  return peer;
}

/** Connects, starting the daemon first if needed. */
export async function ensure(root) {
  readConfig(root);
  try { return await connect(root); } catch { /* not running */ }
  const log = fs.openSync(path.join(root, '.claude-team', 'daemon.log'), 'a');
  spawn(process.execPath, [MAIN, 'daemon', root], { detached: true, windowsHide: true, stdio: ['ignore', log, log], cwd: path.dirname(MAIN) }).unref();
  fs.closeSync(log);
  let last;
  for (let i = 0; i < 100; i++) {
    await wait(100);
    try { return await connect(root); } catch (e) { last = e; }
  }
  throw new Error(`the team daemon did not start (${last?.message}); see .claude-team/daemon.log`);
}
