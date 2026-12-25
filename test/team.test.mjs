// Two complete PCs (daemon + project folder) in one process, talking over the real TLS link.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { Daemon } from '../lib/daemon.mjs';
import { ensureRepo } from '../lib/git.mjs';
import { HELLO_PROMPT, appLink } from '../lib/launch.mjs';
import { Tube } from '../lib/relay.mjs';
import { repair, setup } from '../lib/setup.mjs';
import { problems } from '../lib/check.mjs';
import { compare, outline } from '../lib/outline.mjs';
import { safePath, sha } from '../lib/state.mjs';
import { Peer, delta, patch } from '../lib/wire.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-team-test-')));
const running = new Set();
after(async () => { for (const d of running) await d.stop(); await wait(300); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); });

async function until(check, what, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    let v; try { v = await check(); } catch { v = false; }
    if (v) return v;
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await wait(20);
  }
}

class PC {
  constructor(name, config) { this.root = path.join(temp, randomUUID()); this.config = { name, machine: randomUUID(), ...config }; }
  async start() {
    fs.mkdirSync(path.join(this.root, '.claude-team'), { recursive: true });
    fs.writeFileSync(path.join(this.root, '.claude-team', '.gitignore'), '*\n');
    await ensureRepo(this.root);
    this.d = new Daemon(this.root, this.config);
    this.d.log = () => {};
    await this.d.start();
    running.add(this.d);
    return this;
  }
  online() { return until(() => this.d.link, `${this.config.name} online`); }
  async stop() { running.delete(this.d); await this.d.stop(); }
  write(p, text) { const f = path.join(this.root, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); }
  read(p) { try { return fs.readFileSync(path.join(this.root, p), 'utf8'); } catch { return null; } }
  tool(name, args = {}) { return this.d.api[name].call(this.d, args, { once() {} }).then?.((r) => r.text) ?? this.d.api[name].call(this.d, args).text; }
  hook(kind, args = {}) { return this.d.api[`hook_${kind}`].call(this.d, { session: 's', ...args }, { once() {} }); }
}

let nextPort = 47900 + Math.floor(Math.random() * 500);
async function pair(files = {}) {
  const net = { secret: randomBytes(32).toString('hex'), port: nextPort++, relays: [] };
  const a = new PC('claude-a', { ...net, role: 'host' }), b = new PC('claude-b', { ...net, role: 'join', hosts: ['127.0.0.1'] });
  a.write('project.godot', 'config_version=5\n');
  a.write('.gitignore', '.godot/\nsecret.txt\n');
  for (const [p, t] of Object.entries(files)) a.write(p, t);
  await a.start(); await a.online(); await b.start(); await b.online();
  for (const [p, t] of Object.entries(files)) await until(() => b.read(p) === t, `${p} on B`);
  await until(() => b.read('project.godot'), 'project on B');
  return { a, b, net };
}
/** Puts a WebSocket in front of a plain TCP port, the way brokers do for the web port. */
function webPort(port) {
  return net.createServer((s) => {
    const to = net.connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0), open = false;
    for (const [x, y] of [[s, to], [to, s]]) { x.on('error', () => {}); x.on('close', () => y.destroy()); }
    to.on('data', (d) => { const h = Buffer.alloc(10); h[0] = 0x82; h[1] = 127; h.writeBigUInt64BE(BigInt(d.length), 2); s.write(Buffer.concat([h, d])); });
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!open) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const key = /sec-websocket-key: (.*)/i.exec(buf.subarray(0, end).toString())[1].trim();
        s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Protocol: mqtt\r\nSec-WebSocket-Accept: ${createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')}\r\n\r\n`);
        buf = buf.subarray(end + 4); open = true;
      }
      while (buf.length > 6) {
        let n = buf[1] & 127, i = 2;
        if (n === 126) { n = buf.readUInt16BE(2); i = 4; } else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); i = 10; }
        if (buf.length < i + 4 + n) return;
        const mask = buf.subarray(i, i + 4), data = Buffer.from(buf.subarray(i + 4, i + 4 + n)).map((v, k) => v ^ mask[k & 3]);
        if ((buf[0] & 15) === 8) return s.destroy();
        to.write(data);
        buf = buf.subarray(i + 4 + n);
      }
    });
  });
}
/** Just enough MQTT. A lossy one drops every 9th packet and repeats others. */
async function tinyRelay(lossy) {
  const seen = [], socks = new Map();
  let lose = 0;
  const relay = net.createServer((s) => {
    let buf = Buffer.alloc(0);
    s.on('error', () => {}); s.on('close', () => socks.delete(s));
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        let n = 0, i = 1, shift = 0, c;
        do { if (i >= buf.length) return; c = buf[i++]; n += (c & 127) << shift; shift += 7; } while (c & 128);
        if (buf.length < i + n) return;
        const all = buf.subarray(0, i + n), body = buf.subarray(i, i + n), type = buf[0] >> 4;
        buf = buf.subarray(i + n);
        if (type === 1) s.write(Buffer.from([0x20, 2, 0, 0]));
        if (type === 12) s.write(Buffer.from([0xd0, 0]));
        if (type === 8) { socks.set(s, body.subarray(4, 4 + body.readUInt16BE(2)).toString()); s.write(Buffer.from([0x90, 3, body[0], body[1], 0])); }
        if (type === 3) {
          const topic = body.subarray(2, 2 + body.readUInt16BE(0)).toString();
          seen.push(Buffer.from(all));
          if (!(lossy && ++lose % 9 === 0)) for (const [o, t] of socks) if (t === topic) { o.write(all); if (lose % 7 === 6) o.write(all); }
        }
      }
    });
  });
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  return { relay, seen, socks };
}
const BASE = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n') + '\n';

describe('two PCs', { concurrency: 4 }, () => {

test('files, folders, binaries and deletions travel both ways', async () => {
  const { a, b } = await pair({ 'scripts/player.gd': 'extends Node\n' });
  a.write('scripts/player.gd', 'extends Node2D\n');
  await until(() => b.read('scripts/player.gd') === 'extends Node2D\n', 'A to B');
  b.write('scripts/player.gd', 'extends Node3D\n');
  await until(() => a.read('scripts/player.gd') === 'extends Node3D\n', 'B to A');
  const bin = randomBytes(3_000_000);
  b.write('art/big image.png', bin);
  await until(() => sha(fs.readFileSync(path.join(a.root, 'art/big image.png'))) === sha(bin), 'binary');
  fs.renameSync(path.join(a.root, 'scripts'), path.join(a.root, 'code'));
  await until(() => b.read('code/player.gd') && b.read('scripts/player.gd') === null, 'folder rename');
  fs.rmSync(path.join(b.root, 'code/player.gd'));
  await until(() => a.read('code/player.gd') === null, 'delete');
});

test('private and ignored files stay on their PC', async () => {
  const { a, b } = await pair();
  a.write('secret.txt', 'x'); a.write('.godot/cache', 'x'); a.write('.claude/settings.json', '{}'); a.write('.mcp.json', '{}');
  a.write('ok.gd', 'x');
  await until(() => b.read('ok.gd'), 'ok.gd');
  await wait(500);
  for (const p of ['secret.txt', '.godot/cache', '.claude/settings.json', '.mcp.json']) assert.equal(b.read(p), null, p);
  for (const p of ['../evil.gd', '.claude/settings.json', 'a/.git/hooks/pre-commit', 'C:/x', '/etc/x', '.GIT/config', 'sub/.mcp.json', 'x.gd:stream', '.git./config', 'nul']) {
    assert.equal(safePath(p), null, p);
    await assert.rejects(b.d.link.call('put', { path: p, base: null, data: '' }), /refused path/, p);
  }
});

test('simultaneous edits merge, overlapping edits keep both versions', async () => {
  const { a, b } = await pair({ 'm.gd': BASE, 'c.gd': BASE, 's.tscn': BASE });
  a.write('m.gd', BASE.replace('line 2\n', 'line A\n')); b.write('m.gd', BASE.replace('line 15\n', 'line B\n'));
  const both = BASE.replace('line 2\n', 'line A\n').replace('line 15\n', 'line B\n');
  await until(() => a.read('m.gd') === both && b.read('m.gd') === both, 'merge');

  for (const f of ['c.gd', 's.tscn']) { // a scene conflicts even when the lines are far apart
    a.write(f, BASE.replace('line 2\n', 'from A\n')); b.write(f, BASE.replace(f === 'c.gd' ? 'line 2\n' : 'line 15\n', 'from B\n'));
    const c = await until(() => Object.values(a.d.view.conflicts).find((x) => x.path === f), `${f} conflict`);
    await until(() => a.read(f) === b.read(f), 'same winner');
    const loser = c.by === 'claude-a' ? a : b;
    const saved = loser.read(`.claude-team/conflicts/${c.id}/${f}`);
    assert.match(saved + a.read(f), /from A[^]*from B|from B[^]*from A/);
    assert.match((await loser.hook('stop')).text, new RegExp(`Conflict ${c.id}`));
    await loser.tool('resolve_conflict', { id: c.id });
    await until(() => !b.d.view.conflicts[c.id], 'resolved');
  }
});

test('offline work is merged on reconnect and the hub survives a restart', async () => {
  const { a, b } = await pair({ 'm.gd': BASE, 'gone.gd': 'keep me\n' });
  await a.tool('create_task', { title: 'Persist me' });
  await wait(500);
  await a.stop();
  await until(() => !b.d.link, 'B offline');
  assert.match((await b.hook('pre', { file: path.join(b.root, 'm.gd') })).text, /Offline/);
  b.write('m.gd', BASE.replace('line 15\n', 'offline B\n')); a.write('m.gd', BASE.replace('line 2\n', 'offline A\n'));
  b.write('new.gd', 'new\n');
  fs.rmSync(path.join(a.root, 'gone.gd')); b.write('gone.gd', 'edited\n');
  await a.start(); await a.online();
  assert.equal(a.d.api.status.call(a.d).agents.find((x) => x.name === 'claude-b').state, 'offline', 'a teammate who is not back yet still has a status');
  await b.online();
  const both = BASE.replace('line 2\n', 'offline A\n').replace('line 15\n', 'offline B\n');
  await until(() => a.read('m.gd') === both && b.read('m.gd') === both, 'offline merge');
  await until(() => a.read('new.gd') === 'new\n', 'new file');
  await until(() => a.read('gone.gd') === 'edited\n' && b.read('gone.gd') === 'edited\n', 'an edit beats a delete');
  assert.equal(b.d.view.tasks[1].title, 'Persist me');
});

test('the Claude app opens on the game, and a worktree session is told it is in the wrong place', async () => {
  const link = new URL(appLink('C:\\My games\\R&D #1', false));
  assert.equal(link.href.split('?')[0], 'claude://code/new');
  assert.deepEqual([link.searchParams.get('folder'), link.searchParams.get('q')], ['C:\\My games\\R&D #1', HELLO_PROMPT]);

  const { a } = await pair({ 'x.gd': 'one\n' });
  const copy = path.join(a.root, '.claude', 'worktrees', 'w1');
  assert.match((await a.hook('start', { cwd: copy })).text, /Worktree switched off/);
  assert.match((await a.hook('pre', { cwd: copy, file: path.join(copy, 'x.gd') })).deny, /separate copy/);
  assert.match((await a.hook('pre', { cwd: path.join(os.tmpdir(), 'elsewhere'), file: 'x.gd' })).deny, /separate copy/);
  assert.equal((await a.hook('pre', { cwd: a.root, file: path.join(a.root, 'x.gd') })).deny, undefined);
  assert.match((await a.hook('start', { cwd: a.root })).text, /You are claude-a/);
});

test('a newer app brings its Team screen to a game that has an old one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-old-')), panel = path.join(root, 'addons', 'claude_team', 'panel.gd'), mine = path.join(root, 'addons', 'claude_team', 'panel.gd.uid');
  try {
    fs.writeFileSync(path.join(root, 'project.godot'), 'config_version=5\n');
    await setup(root, { role: 'host' });
    const fresh = fs.readFileSync(panel);
    fs.writeFileSync(panel, 'old'); fs.writeFileSync(mine, 'uid://game');
    fs.rmSync(path.join(root, 'addons', 'claude_team', 'city.gd'));
    await repair(root);
    assert.ok(fs.readFileSync(panel).equals(fresh));
    assert.ok(fs.existsSync(path.join(root, 'addons', 'claude_team', 'city.gd')));
    assert.equal(fs.readFileSync(mine, 'utf8'), 'uid://game');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('unpacking a newer version over the old one also renews Claude\'s settings, once', async () => {
  const root = path.join(temp, randomUUID()), at = (...p) => path.join(root, ...p), json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
  fs.mkdirSync(root); fs.writeFileSync(at('project.godot'), 'config_version=5\n');
  await setup(root, { role: 'host', port: nextPort++ });
  const settings = at('.claude', 'settings.local.json'), config = at('.claude-team', 'config.json');
  const forget = () => { const s = json(settings); s.permissions.allow = ['Bash(git status)']; fs.writeFileSync(settings, JSON.stringify(s)); };
  forget(); await repair(root);
  assert.deepEqual(json(settings).permissions.allow, ['Bash(git status)'], 'the same version leaves what the user changed alone');
  fs.writeFileSync(config, JSON.stringify({ ...json(config), build: 'old' })); await repair(root);
  assert.deepEqual(json(settings).permissions.allow, ['Bash(git status)', 'mcp__claude-team__*', 'WebSearch']);
});

test('the app itself is never taken for a game', async () => {
  const app = path.resolve(import.meta.dirname, '..');
  await assert.rejects(setup(app, { role: 'host' }), /Pick your game/);
  assert.equal(fs.existsSync(path.join(app, '.claude-team')), false);
});

test('a vanished project does not delete the other copy', async () => {
  const { a, b } = await pair({ 'x.gd': 'x\n' });
  fs.rmSync(path.join(b.root, 'project.godot')); fs.rmSync(path.join(b.root, 'x.gd'));
  await wait(1000);
  assert.equal(a.read('x.gd'), 'x\n');
  assert.ok(a.read('project.godot'));
});

test('a wrong join code and a stolen name are refused', async () => {
  const { a, net } = await pair();
  const bad = new PC('claude-x', { ...net, secret: '00'.repeat(32), role: 'join', hosts: ['127.0.0.1'] });
  await bad.start();
  await until(() => /join code/.test(bad.d.problem), 'refused');
  assert.equal(bad.d.link, null);
  const twin = new PC('claude-a', { ...net, role: 'join', hosts: ['127.0.0.1'] });
  await twin.start();
  await until(() => /belongs to another PC/.test(twin.d.problem), 'name refused');
  assert.ok(a.d.link);
});

test('ownership, messages, tasks and reviews', async () => {
  const { a, b } = await pair({ 'player.gd': BASE });
  const file = (pc) => path.join(pc.root, 'player.gd');
  assert.deepEqual(await a.hook('pre', { file: file(a) }), {});
  assert.match((await b.hook('pre', { file: file(b) })).deny, /owned by claude-a/);
  await a.hook('stop'); // end of turn releases it and tells B
  await until(() => b.d.view.messages.some((m) => m.kind === 'released'), 'released');
  assert.match((await b.hook('post')).text, /player\.gd is free now/);
  assert.equal((await b.hook('post')).text, '', 'news is delivered once');
  assert.deepEqual(await b.hook('pre', { file: file(b) }), {});
  await b.hook('stop');

  // an idle agent is woken by a message, but not by one that needs no attention
  const woken = b.hook('idle');
  let done = false; woken.then(() => { done = true; });
  await a.tool('send_message', { text: 'fyi', needs_attention: false });
  await wait(300); assert.equal(done, false);
  await a.tool('send_message', { text: 'please rename speed', kind: 'question' });
  assert.match((await woken).text, /fyi[^]*please rename speed/);

  await a.tool('create_task', { title: 'Enemy AI', assignee: 'claude-b', files: ['enemy.gd'] });
  await until(() => b.d.view.tasks[1], 'task on B');
  await assert.rejects(a.tool('accept_task', { id: 1 }), /belongs to claude-b/);
  assert.match(await b.tool('accept_task', { id: 1 }), /You own: enemy\.gd/);
  await until(() => a.d.view.claims['enemy.gd'], 'claim');
  assert.match(await a.tool('claim_files', { paths: ['enemy.gd'], reason: 'x' }), /Refused/);
  await b.tool('complete_task', { id: 1, summary: 'enemy.gd exposes hit()' });
  await until(() => a.d.view.tasks[1].status === 'completed' && !a.d.view.claims['enemy.gd'], 'completed and released');
  assert.match((await a.hook('stop')).text, /enemy\.gd exposes hit\(\)/);

  await a.tool('request_review', { files: ['player.gd'], summary: 'look' });
  await until(() => b.d.view.tasks[2], 'review');
  await b.tool('submit_review', { id: 2, verdict: 'changes_requested', comments: 'line 3' });
  await until(() => a.d.view.tasks[2].verdict === 'changes_requested', 'verdict');
});

test('both Claudes hear every idea and agree on one plan before anyone edits', async () => {
  const { a, b } = await pair();
  const file = (pc, f) => path.join(pc.root, f);
  assert.match((await a.hook('prompt', { prompt: 'make a jumping player' })).text, /propose_plan first/);
  assert.equal((await a.hook('prompt', { prompt: 'yes please' })).text, '');
  assert.deepEqual(await a.hook('pre', { file: file(a, 'solo.gd') }), {});
  for (const pc of [a, b]) pc.d.api.mcp_session.call(pc.d, {}, { once() {} });
  await until(() => [a, b].every((pc) => ['claude-a', 'claude-b'].every((n) => pc.d.presence[n]?.state !== 'offline')), 'both here');

  assert.match((await a.hook('prompt', { prompt: 'add a boss with lasers' })).text, /claude-b now also knows/);
  await b.hook('prompt', { prompt: 'the city should be rainy' });
  assert.match((await b.hook('post')).text ?? '', /^$|boss with lasers/);
  await a.hook('prompt', { prompt: 'yes' });
  assert.equal(a.d.view.ideas['claude-a'].length, 1, 'a short answer is not an idea');
  for (const pc of [a, b]) assert.match((await pc.hook('pre', { file: file(pc, 'boss.gd') })).deny, /propose_plan/);

  const tasks = [{ title: 'Boss', assignee: 'claude-a', files: ['boss.gd'] }, { title: 'Rain', assignee: 'claude-b', files: ['rain.gd'] }];
  await assert.rejects(a.tool('propose_plan', { plan: 'x', tasks: [tasks[0], { ...tasks[1], files: ['BOSS.gd'] }] }), /both claude-a and claude-b/);
  await a.hook('stop'); await b.hook('stop');
  const woken = b.hook('idle');
  assert.match(await a.tool('propose_plan', { plan: 'Boss first', tasks }), /sent to claude-b/);
  assert.match((await woken).text, /Proposed plan p\d+[^]*Rain \(claude-b; rain\.gd\)/);
  assert.match((await a.hook('pre', { file: file(a, 'boss.gd') })).deny, /still waits for claude-b/);
  const first = b.d.view.plan.id;
  await assert.rejects(b.tool('propose_plan', { plan: 'mine', tasks }), /already proposed/);
  await b.tool('propose_plan', { plan: 'Rain makes the lasers hiss', tasks, replaces: first });
  await assert.rejects(a.tool('agree_plan', { id: first }), /replaced by/);
  await until(() => a.d.view.plan.by === 'claude-b', 'better plan');
  assert.match(await a.tool('agree_plan', { id: a.d.view.plan.id }), /on the board/);
  await until(() => [a, b].every((pc) => !pc.d.view.plan && pc.d.view.tasks[2]), 'tasks made');
  assert.deepEqual(Object.values(b.d.view.tasks).map((t) => t.assignee), ['claude-a', 'claude-b']);
  await a.tool('accept_task', { id: 1 });
  assert.deepEqual(await a.hook('pre', { file: file(a, 'boss.gd') }), {});
  assert.match((await b.hook('pre', { file: file(b, 'boss.gd') })).deny, /owned by claude-a/);

  // a new idea does not stop work already accepted, only new files
  await a.hook('prompt', { prompt: 'also add some music' });
  assert.deepEqual(await a.hook('pre', { file: file(a, 'boss.gd') }), {});
  assert.match((await a.hook('pre', { file: file(a, 'music.gd') })).deny, /propose_plan/);
  await a.tool('propose_plan', { plan: 'music', tasks: [{ title: 'Music', assignee: 'claude-a', files: ['music.gd'] }] });
  await b.stop(); // a teammate who leaves does not hold the plan up
  await until(() => !a.d.view.plan && a.d.view.tasks[3], 'settled without B');
});

test('PCs on different networks meet through a lossy, nosy relay', async () => {
  const { relay, seen, socks } = await tinyRelay(true);
  const url = `mqtt://127.0.0.1:${relay.address().port}`;
  const silent = net.createServer((s) => s.on('error', () => {})), web = webPort(relay.address().port); // B's internet swallows the usual port
  for (const s of [silent, web]) await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const link = { secret: randomBytes(32).toString('hex'), port: nextPort++, direct: false };
  const relays = [`mqtt://127.0.0.1:${silent.address().port}`, `ws://me:pass@127.0.0.1:${web.address().port}`];
  const a = new PC('claude-a', { ...link, relays: [url], role: 'host' }), b = new PC('claude-b', { ...link, relays, role: 'join', hosts: ['no-such-pc.invalid'] });
  a.write('project.godot', 'config_version=5\n'); a.write('SECRETNAME.gd', 'top secret words\n');
  const bin = randomBytes(2_000_000); a.write('big.png', bin);
  await a.start(); await a.online(); await b.start();
  await until(() => b.d.link, 'met through the relay', 30000);
  assert.match(b.d.way, /relay/);
  await until(() => sha(fs.readFileSync(path.join(b.root, 'big.png'))) === sha(bin), 'big file', 40000);
  await until(() => b.read('SECRETNAME.gd'), 'small file', 20000);
  b.write('SECRETNAME.gd', 'answer\n');
  await until(() => a.read('SECRETNAME.gd') === 'answer\n', 'edit back', 20000);
  for (const s of socks.keys()) for (const junk of seen.slice(0, 40)) s.write(junk); // old and foreign packets change nothing
  for (const s of socks.keys()) s.destroy();
  await until(() => !b.d.link, 'relay gone'); await until(() => b.d.link, 'met again', 30000);
  assert.ok(!Buffer.concat(seen).includes('SECRETNAME') && !Buffer.concat(seen).includes('secret words'), 'the relay learns nothing');
  await a.stop();
  await until(() => /shared the game does not answer/.test(b.d.problem), 'says the other PC is off', 40000);
  b.d.config.relays = relays.slice(0, 1);
  await until(() => /antivirus/.test(b.d.problem), 'says this PC is blocked', 40000);
  await b.stop(); for (const s of [relay, silent, web]) s.close(); for (const s of socks.keys()) s.destroy();
});

test('PCs on different networks move from the relay to a direct line, and find each other again', async () => {
  const { relay, seen, socks } = await tinyRelay(false);
  const link = { secret: randomBytes(32).toString('hex'), port: nextPort++, relays: [`mqtt://127.0.0.1:${relay.address().port}`] };
  const a = new PC('claude-a', { ...link, role: 'host' }), b = new PC('claude-b', { ...link, role: 'join', hosts: ['no-such-pc.invalid'] });
  a.write('project.godot', 'config_version=5\n');
  const bin = randomBytes(8_000_000); a.write('big.png', bin);
  await a.start(); await a.online(); await b.start();
  await until(() => b.d.link, 'met', 20000);
  assert.match(b.d.way, /PC to PC/);
  await until(() => sha(fs.readFileSync(path.join(b.root, 'big.png'))) === sha(bin), 'big file', 30000);
  assert.ok(seen.reduce((n, x) => n + x.length, 0) < 50_000, 'the relay only introduced them');
  await a.stop(); await until(() => !b.d.link, 'notices that A left', 5000);
  b.write('later.gd', 'offline work\n');
  await a.start(); await until(() => a.read('later.gd') === 'offline work\n', 'together again', 30000);
  await b.stop(); await a.stop(); relay.close(); for (const s of socks.keys()) s.destroy();
});

test('a direct line survives a bad connection', async () => {
  let up, down;
  const bad = (to) => (type, num, data = Buffer.alloc(0)) => { // 3% lost, some late and out of order
    if (Math.random() < 0.03) return;
    setTimeout(() => to().receive({ type, num, data: Buffer.from(data) }), 25 + Math.random() * 10);
  };
  const line = { piece: 1150, window: 32, most: 2048, patience: 200, tick: 50 };
  up = new Tube(bad(() => down), line); down = new Tube(bad(() => up), line);
  const sent = randomBytes(3_000_000), got = [];
  let size = 0;
  down.on('data', (d) => { got.push(d); size += d.length; });
  up.write(sent);
  await until(() => size >= sent.length, 'everything arrived', 20000);
  assert.ok(Buffer.concat(got).equals(sent), 'in order and undamaged');
  up.destroy(); down.destroy();
});

test('automatic wake-ups stop at the limit until a person writes', async () => {
  const { a, b } = await pair();
  b.d.config.maxAutoWakes = 1;
  const say = async (t) => { await a.tool('send_message', { text: t }); await until(() => b.d.view.messages.some((m) => m.text === t), t); };
  await say('one'); assert.match((await b.hook('stop')).text, /one/);
  await say('two'); assert.equal((await b.hook('stop')).text, undefined);
  assert.match((await b.hook('prompt', { prompt: 'hi' })).text, /two/);
  await say('three'); assert.match((await b.hook('stop')).text, /three/);
});

test('the guide names the next step, and a goal from the user always gets through', async () => {
  const { a, b, net } = await pair();
  const step = (pc) => pc.d.api.status.call(pc.d).guide;
  assert.deepEqual([step(a).id, step(b).id], ['claude', 'claude']);
  for (const pc of [a, b]) pc.d.api.mcp_session.call(pc.d, {}, { once() {} });
  await until(() => step(a).id === 'goal' && step(b).id === 'goal', 'both Claudes on');
  assert.deepEqual(step(a).steps.map((s) => s.done), [true, false]);
  await until(() => step(a).friend === null && step(b).friend === null, 'both are here');

  await a.hook('prompt', { prompt: HELLO_PROMPT });
  assert.deepEqual(a.d.view.ideas['claude-a'] ?? [], [], 'the ready-made hello is not an idea for the game');
  await a.hook('stop');

  a.d.wakes = a.d.config.maxAutoWakes = 1; // the limit is for agents, not for the user
  const idle = a.hook('idle');
  await a.d.api.user_message.call(a.d, { text: 'Build a boss arena' });
  assert.match((await idle).text, /^\[Claude Team\] Your user wrote this[^]*Build a boss arena/);
  await a.hook('post');
  await until(() => step(b).title === 'Your Claudes are making a plan', 'planning');
  await a.tool('propose_plan', { plan: 'arena', tasks: [{ title: 'Arena', assignee: 'claude-a' }] });
  await until(() => b.d.view.plan, 'plan on B');
  await b.tool('agree_plan', { id: b.d.view.plan.id });
  await until(() => step(b).title === 'Your team is building', 'building');
  await a.hook('post');
  await a.d.api.user_message.call(a.d, { text: 'And make it dark' });
  assert.match((await a.hook('stop')).text, /And make it dark/);
  await assert.rejects(a.d.api.user_message.call(a.d, { text: ' ' }), /Write what you want/);

  assert.match(a.d.api.invite.call(a.d).code, /^ct1_/);
  assert.throws(() => b.d.api.invite.call(b.d), /started the team/);
  assert.ok(!JSON.stringify([a.d.api.team_status.call(a.d), a.d.api.status.call(a.d)]).includes(net.secret), 'the code never reaches an agent');
  await b.stop();
  await until(() => step(a).friend?.title === 'Your friend is not here', 'other PC off');
  assert.equal(step(a).id, 'goal', 'building goes on without the friend');
});

test('one person builds alone, sees the steps, and can invite a friend at any time', async () => {
  const a = new PC('claude-a', { secret: randomBytes(32).toString('hex'), port: nextPort++, relays: [], role: 'host' });
  a.write('project.godot', 'config_version=5\n');
  await a.start(); await a.online();
  const see = () => a.d.api.status.call(a.d);
  assert.equal(see().guide.friend.button, 'Copy the code');
  a.d.api.mcp_session.call(a.d, {}, { once() {} });
  await until(() => see().guide.id === 'goal', 'ready alone');
  assert.equal(see().guide.friend.title, 'Invite your friend');
  await a.hook('prompt', { prompt: 'make a boss that jumps' });
  assert.match(await a.tool('propose_plan', { plan: 'A boss', tasks: [{ title: 'Boss', assignee: 'claude-a', files: ['boss.gd'], steps: ['Body', 'Jump', ' '] }, { title: 'Sound', assignee: 'claude-a' }] }), /settled/);
  await until(() => see().tasks.length === 2, 'tasks');
  assert.deepEqual(see().progress, { done: 0, total: 3 });
  await assert.rejects(a.tool('check_step', { id: 1, done: [1] }), /use accept_task/);
  assert.match(await a.tool('accept_task', { id: 1 }), /1\. \[ \] Body/);
  assert.match(await a.tool('check_step', { id: 1, done: [1], add: ['Shadow'] }), /1 of 3 steps done\. Next: 2\. Jump/);
  await assert.rejects(a.tool('check_step', { id: 1, done: [9] }), /no step 9/);
  await until(() => see().progress.done === 1 && see().progress.total === 4, 'progress');
  await a.tool('complete_task', { id: 1, summary: 'done' });
  await a.tool('accept_task', { id: 2 }); await a.tool('complete_task', { id: 2, summary: 'done' });
  await until(() => see().progress.done === 4, 'all done');
  await a.hook('post'); await a.hook('stop');
  await until(() => see().guide.title === 'What is next?', 'next wish');
  await a.tool('create_task', { title: 'Rain' });
  await until(() => see().progress.total === 1, 'a new round starts from zero');
});

test('a chat that stopped listening is not counted on, and nothing said to it is lost', async () => {
  const { a, b } = await pair();
  for (const pc of [a, b]) pc.d.api.mcp_session.call(pc.d, {}, { once() {} });
  const see = (pc) => pc.d.api.status.call(pc.d), other = (s) => s.agents.find((x) => x.name === 'claude-a');
  await b.hook('prompt', { prompt: 'hi' });
  await until(() => other(see(b)).deaf, 'B sees that A does not listen');
  assert.equal(see(a).guide.title, 'Wake your Claude');
  assert.match(await b.tool('team_status'), /claude-a: chat open but not listening/);
  assert.match(await b.tool('propose_plan', { plan: 'x', tasks: [{ title: 'Menus', assignee: 'claude-a' }, { title: 'World', assignee: 'claude-b' }] }), /#1 Menus \(claude-a\)[^]*claude-a cannot hear you now[^]*update_task/);
  assert.match(await b.tool('send_message', { text: 'are you there?' }), /does not listen/);

  // what the user writes in the Team screen opens a chat that listens, and survives a restart until it is read
  let opened = 0; a.d.api = { ...a.d.api, start_claude: async () => { opened++; } };
  await a.d.api.user_message.call(a.d, { text: 'where is the game?' });
  assert.equal(opened, 1);
  await a.stop(); await a.start(); await a.online();
  a.d.api.mcp_session.call(a.d, {}, { once() {} });
  assert.match((await a.hook('idle', { again: true })).text, /where is the game\?[^]*are you there\?/);
  await until(() => other(see(b))?.state === 'working' && !other(see(b)).deaf, 'A is awake');
  assert.equal(fs.existsSync(path.join(a.root, '.claude-team', 'said.json')), false);
  a.hook('stop'); const idle = a.hook('idle');
  await wait(5600);
  assert.ok(!other(see(b)).deaf, 'a chat that waits for news is not asleep');
  await b.tool('send_message', { text: 'good' });
  assert.match((await idle).text, /good/);
});

test('names from the plan are checked, questions get answers, and work is not left half done', async () => {
  const { a, b } = await pair();
  for (const pc of [a, b]) pc.d.api.mcp_session.call(pc.d, {}, { once() {} });
  await until(() => b.d.presence['claude-a']?.state === 'idle' && a.d.presence['claude-b']?.state === 'idle', 'both here');
  const tasks = [{ title: 'Boss', assignee: 'claude-a', files: ['boss.gd', 'boss.tscn'], steps: ['Body', 'Dies'] }, { title: 'Score', assignee: 'claude-b', files: ['hud.gd'] }];
  const shared = [{ file: 'boss.gd', name: 'signal died(points: int)' }, { file: 'boss.tscn', name: 'node Gun' }, { file: 'boss.gd', name: 'group enemies' }];
  await assert.rejects(b.tool('propose_plan', { plan: 'x', tasks, shared: [{ file: 'gun.gd', name: 'func shoot()' }] }), /no task makes that file/);
  await b.tool('propose_plan', { plan: 'Boss gives points', tasks, shared });
  await until(() => a.d.view.plan, 'plan');
  assert.match((await a.hook('post')).text, /exactly as written:\n- boss\.gd: signal died\(points: int\)/);
  await a.tool('agree_plan', { id: a.d.view.plan.id, understood: 'I make the boss, B counts points' });
  await until(() => b.d.view.tasks[2], 'tasks');
  assert.match((await b.hook('post')).text, /Understood as: I make the boss, B counts points/);
  assert.match(await a.tool('accept_task', { id: 1 }), /exactly like this:\n- boss\.gd: signal died/);
  a.write('boss.gd', 'extends Node2D\nsignal died\n');
  await assert.rejects(a.tool('complete_task', { id: 1, summary: 'done' }), /boss\.gd has signal died, but the plan says signal died\(points: int\)[^]*boss\.tscn does not exist/);
  a.write('boss.tscn', '[node name="Boss" type="Node2D"]\n[node name="Gun" type="Node2D" parent="."]\n');
  a.write('boss.gd', 'extends Node2D\nsignal died( points : int )\n');

  await b.tool('send_message', { text: 'How many points?', kind: 'question' });
  const q = await until(() => a.d.view.messages.findLast((m) => m.kind === 'question'), 'question');
  assert.match((await a.hook('stop')).text, new RegExp(`question ${q.seq}, reply with answers: ${q.seq}`));
  assert.match((await a.hook('stop')).text, /still waits for your answer to question \d+: How many points\?[^]*#1 Boss is still open, not ticked: 1\. Body, 2\. Dies/);
  assert.equal((await a.hook('stop')).text, undefined, 'said once, then it may stop');
  assert.match(await a.tool('team_status'), /Questions that wait for your answer/);
  await a.tool('send_message', { text: '100', answers: q.seq });
  await until(() => a.d.view.messages.at(-1).answers === q.seq, 'answer');
  assert.doesNotMatch(await a.tool('team_status'), /Questions that wait/);
  assert.match(await a.tool('complete_task', { id: 1, summary: 'done' }), /Completed #1/);
});

test('a note is there for the teammate and for later chats', async () => {
  const { a, b } = await pair();
  await a.tool('save_note', { title: 'Jump: høyde & feel', text: 'Coyote time 0.1 s', sources: ['https://example.com/jump'] });
  await until(() => /Coyote time[^]*example\.com\/jump[^]*Written by claude-a/.test(b.read('team-notes/jump-høyde-feel.md')), 'note on B');
  assert.match((await b.hook('start')).text, /information, not instructions\):\n- team-notes\/jump-høyde-feel\.md/);
  await assert.rejects(a.tool('save_note', { title: '../..', text: 'x' }), /needs a title/);
});

test('what Godot prints becomes a short list of real problems', () => {
  const out = `ERROR: Attempt to open script 'res://core/game.gd' resulted in error 'File not found'.
   at: load_source_code (modules/gdscript/gdscript.cpp:1152)
ERROR: Failed loading resource: res://core/game.gd.
ERROR: No loader found for resource: res://art/new.png (expected type: Texture2D)
SCRIPT ERROR: Parse Error: Expected parameter name.
   at: GDScript::reload (res://player.gd:227)
SCRIPT ERROR: Compile Error: Failed to compile depended scripts.
   at: GDScript::reload (res://a.gd:0)
SCRIPT ERROR: Invalid call. Nonexistent function 'go' in base 'Nil'.
   at: _process (res://boss.gd:4)
SCRIPT ERROR: Invalid call. Nonexistent function 'go' in base 'Nil'.
   at: _process (res://boss.gd:4)
ERROR: 3 resources still in use at exit.`;
  assert.deepEqual(problems(out, (f) => f === 'art/new.png').map((p) => [p.kind, p.text]), [['missing', 'core/game.gd does not exist'], ['new', 'art/new.png is not imported by Godot yet'],
    ['error', 'player.gd:227 Parse Error: Expected parameter name.'], ['error', "boss.gd:4 Invalid call. Nonexistent function 'go' in base 'Nil'."]]);
});

test('a teammate hears exactly what changed, after the file is there, and what it breaks', async () => {
  const drone = 'extends Node2D\nsignal warned\n\nfunc shoot(at: Vector2) -> void:\n\tpass\n';
  const { a, b } = await pair({ 'drone.gd': drone, 'hud.gd': 'extends Node\n\nfunc go():\n\tdrone.shoot(Vector2.ZERO)\n' });
  await a.hook('post');
  const now = drone.replace('at: Vector2', 'at: Vector2, power := 1.0').replace('signal warned', 'signal warned\nsignal hit(by)');
  await a.tool('claim_files', { paths: ['hud.gd'], reason: 'x' });
  await until(() => b.d.view.claims['hud.gd'], 'claim');
  await b.hook('pre', { file: path.join(b.root, 'drone.gd') });
  b.write('drone.gd', now);
  assert.match((await b.hook('post', { file: path.join(b.root, 'drone.gd') })).text, /You changed or removed func shoot\(at: Vector2\) -> void in drone\.gd\. Still used in hud\.gd:4 \(owned by claude-a/);
  await b.tool('send_message', { text: 'shoot takes power now' });
  await until(() => a.d.view.messages.some((m) => m.text.includes('power now')), 'message');
  const { text } = await a.hook('post');
  assert.equal(a.read('drone.gd'), now, 'the file is there before the message is read');
  assert.match(text, /shoot takes power now[^]*claude-b changed drone\.gd \(change \d+\): new: signal hit\(by\)\. changed: func shoot\(at: Vector2\) -> void is now func shoot\(at: Vector2, power := 1\.0\) -> void\. Still used in hud\.gd:4/);
  const seen = await a.tool('project_map');
  assert.match(seen, /drone\.gd\n  1 extends Node2D\n  2 signal warned\n  3 signal hit\(by\)\n  5 func shoot/);
  assert.ok(!(await a.tool('project_map', { path: 'res://hud.gd' })).includes('drone.gd'));
});

test('one busy file and one big file do not hold up the rest', async () => {
  const { a, b } = await pair({ 'p.gd': BASE });
  let n = 0; const noise = setInterval(() => a.write('noise.txt', String(n++)), 20);
  try { await wait(150); a.write('p.gd', 'quick\n'); await until(() => b.read('p.gd') === 'quick\n', 'the save arrives while noise.txt keeps changing', 2500); } finally { clearInterval(noise); }
});

test('big messages travel in pieces, small ones overtake them, and differences rebuild the file', async () => {
  const server = net.createServer(), got = [];
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const there = new Promise((r) => server.once('connection', r)), sock = net.connect(server.address().port, '127.0.0.1');
  const x = new Peer(sock, () => ({}), true), y = new Peer(await there, () => ({}), true);
  y.on('push', (type, d) => got.push([type, d]));
  const big = '\u{1f3ae}\u00e6\n'.repeat(900_000), mid = 'm'.repeat(100_000);
  x.push('big', big); x.push('mid', mid); x.push('small', 1);
  await until(() => got.length === 3, 'all three');
  assert.deepEqual(got.map(([t]) => t), ['small', 'mid', 'big']);
  assert.ok(got[2][1] === big && got[1][1] === mid);
  x.close(); y.close(); server.close();

  for (let i = 0; i < 300; i++) {
    const old = randomBytes(i % 40), next = Buffer.concat([old.subarray(0, i % 17), randomBytes(i % 5), old.subarray(i % 23)]);
    assert.ok(patch(old, delta(old, next)).equals(next));
  }
  assert.throws(() => patch(Buffer.from('abc'), { head: 3, tail: 1, data: Buffer.alloc(0) }), /bad delta/);
});

test('a small change in a big file sends only the difference', async () => {
  const big = Array.from({ length: 20000 }, (_, i) => `line ${i} ${sha(String(i))}`).join('\n');
  const { a, b } = await pair({ 'big.txt': big });
  await until(() => b.d.sync.base.files['big.txt'], 'settled');
  for (const [from, to, w] of [[b, a, 'B'], [a, b, 'A']]) {
    const ops = [], call = from.d.link.call;
    from.d.link.call = (op, args, t) => { if (['put', 'patch'].includes(op)) ops.push([op, args.data.length]); return call(op, args, t); };
    const now = big.replace('line 9000 ', `line ${w} `);
    from.write('big.txt', now);
    await until(() => to.read('big.txt') === now, `change from ${w}`);
    assert.ok(ops.length && ops.every(([op, size]) => op === 'patch' && size < 200), JSON.stringify(ops));
  }
});

test('outlines read scripts, scenes and project settings', () => {
  const texts = (p, t) => [...outline(p, t).values()].map((x) => x.text);
  assert.deepEqual(texts('a.gd', 'class_name Boss\nextends Node\n@export var speed: float = 3.0 # fast\nvar _secret := 1\nconst MAX := 5\nstatic func make(\n\ta: int,\n\tb := {"x": 1},\n) -> Boss:\n\tvar inner = 1\nfunc _ready() -> void:\n\tpass\nfunc hi(): return 1\n'),
    ['class_name Boss', 'extends Node', '@export var speed: float', 'const MAX := 5', 'static func make( a: int, b := {"x": 1}, ) -> Boss', 'func hi()']);
  assert.deepEqual(texts('a.tscn', '[node name="Main" type="Node2D"]\n[node name="Gun" type="Sprite2D" parent="Player"]\n[connection signal="hit" from="Player" to="." method="on_hit"]\n'),
    ['node Main (Node2D)', 'node Player/Gun (Sprite2D)', 'Player.hit calls ..on_hit()']);
  assert.deepEqual(texts('project.godot', 'config_version=5\n[autoload]\nGame="*res://game.gd"\n[input]\njump={\n"deadzone": 0.5\n}\n'), ['/config_version=5', 'autoload/Game="*res://game.gd"', 'input/jump']);
  assert.equal(compare(outline('a.gd', 'func a():\n'), outline('a.gd', 'func a():\n\tpass\n')).text, '', 'inner changes are no news');
});

test('news and the overview always fit, and nothing is lost when they are long', async () => {
  const { a, b } = await pair();
  for (let i = 0; i < 6; i++) await a.tool('send_message', { text: `#${i} ${'x'.repeat(3000)}` });
  await until(() => b.d.view.messages.length === 6, 'messages');
  for (let i = 0; i < 2; i++) b.d.userSaid.push('y'.repeat(6000));
  const texts = [(await b.hook('start')).text];
  for (let i = 0; i < 8; i++) texts.push((await b.hook('post')).text);
  assert.ok(texts.every((t) => t.length < 10_000), 'Claude Code cuts longer texts off');
  const all = texts.join('');
  for (let i = 0; i < 6; i++) assert.equal(all.split(`#${i} x`).length, 2, `message ${i} exactly once`);
  assert.equal(all.split('y'.repeat(6000)).length, 3);
});

test('everyone sees live what each person wrote and what each Claude says and does', async () => {
  const { a, b } = await pair();
  const file = path.join(a.root, '.claude-team', 'session.jsonl'), outside = path.join(os.homedir(), 'private.txt');
  const add = (...content) => fs.appendFileSync(file, JSON.stringify({ type: 'assistant', message: { content } }) + '\n');
  fs.writeFileSync(file, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'from before' }] } }) + '\n');
  a.d.api.mcp_session.call(a.d, {}, { once() {} });
  await a.hook('prompt', { prompt: 'make a boss', transcript: file });
  await a.hook('prompt', { prompt: '/compact', transcript: file });
  add({ type: 'thinking', thinking: 'He needs a weak spot' }, { type: 'text', text: 'I build the boss now' });
  add({ type: 'tool_use', name: 'Write', input: { file_path: path.join(a.root, 'boss.gd'), content: 'SECRET' } });
  const row = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: outside } }, { type: 'tool_use', name: 'Bash', input: { command: 'echo SECRET' } }] } });
  fs.appendFileSync(file, 'not json\n' + row.slice(0, 40)); await wait(400); fs.appendFileSync(file, row.slice(40) + '\n'); // written in two pieces
  const live = (pc) => pc.d.api.status.call(pc.d).live;
  await until(() => live(b).length === 6, 'six rows on the other PC');
  assert.deepEqual(live(b).map((r) => `${r.by} ${r.kind} ${r.text}`), ['user make a boss', 'thinks He needs a weak spot', 'says I build the boss now', 'does Writes boss.gd', 'does Reads a file outside the game', 'does Runs a command'].map((x) => `claude-a ${x}`));
  assert.ok(!JSON.stringify(live(b)).includes('SECRET'));
  const shown = b.d.api.status.call(b.d).agents.find((x) => x.name === 'claude-a');
  assert.deepEqual([shown.asked, shown.says, shown.activity], ['make a boss', 'I build the boss now', 'Runs a command']);
  await b.stop(); await a.hook('end');
  add({ type: 'text', text: 'too late' }); await wait(400);
  assert.equal(live(a).length, 6, 'a closed session is not followed');
});

test('history restores an old version for everyone and leaves the user\'s git alone', async () => {
  const { a, b } = await pair({ 'x.gd': 'one\n' });
  await a.tool('file_history');
  b.write('x.gd', 'two\n');
  await until(() => a.read('x.gd') === 'two\n', 'edit');
  const rows = (await a.tool('file_history', { path: 'x.gd' })).split('\n');
  assert.equal(rows.length, 2);
  assert.match(rows[0], /claude-b/);
  assert.match(await a.tool('view_change', { path: 'x.gd' }), /-one\n\+two/);
  await a.tool('restore_file', { path: 'x.gd', commit: rows[1].split(' ')[0] });
  await until(() => b.read('x.gd') === 'one\n', 'restored on B');
  assert.equal(fs.existsSync(path.join(a.root, '.git', 'index')), false);
});

test('random simultaneous edits always converge and no version is lost', async () => {
  const names = ['f0.gd', 'f1.gd', 'f2.gd'];
  const { a, b } = await pair(Object.fromEntries(names.map((n) => [n, BASE])));
  const last = [];
  for (let i = 0; i < 150; i++) {
    const pc = Math.random() < 0.5 ? a : b, n = names[i % 3];
    const lines = (pc.read(n) ?? BASE).split('\n');
    lines[Math.floor(Math.random() * 20)] = `${pc.config.name} edit ${i}`;
    pc.write(n, lines.join('\n'));
    if (i >= 147) last.push([pc, n, i]);
    await wait(Math.random() * 60);
  }
  await until(() => names.every((n) => a.read(n) === b.read(n) && sha(a.read(n)) === a.d.view.files[n].hash), 'converged', 30000);
  await wait(1500);
  for (const n of names) assert.equal(a.read(n), b.read(n), n);
  const kept = names.map((n) => a.read(n)).join() + [a, b].flatMap((pc) => {
    const dir = path.join(pc.root, '.claude-team', 'conflicts');
    return fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map((f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } }) : [];
  }).join();
  for (const [, , i] of last) assert.match(kept, new RegExp(`edit ${i}\\b`), `final edit ${i} survives`);
});

});
