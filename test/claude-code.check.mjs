// Runs two real Claude Code processes against a scripted model server, so hooks, MCP, file edits
// and idle wake-ups are proven without using anyone's plan.
//   node test/claude-code.check.mjs [path to claude.exe]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { encodeCode, setup } from '../lib/setup.mjs';
import { connect, ensure } from '../lib/local.mjs';

const CLAUDE = process.argv[2] ?? 'claude';
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claude-team-cc-')));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const T = 'mcp__claude-team__';
const seen = { a: [], b: [] };       // conversation text of every model request
const script = { a: [], b: [] };     // next model answers: a string, or [tool, input]

const server = http.createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const who = req.url.split('/')[1];
  if (!req.url.includes('/messages') || req.url.includes('count_tokens')) { res.setHeader('content-type', 'application/json'); return res.end('{"input_tokens":1}'); }
  const body = JSON.parse(raw);
  const main = body.tools?.some((t) => t.name === 'Edit');
  if (main) seen[who].push(JSON.stringify(body.messages));
  let next = main ? script[who].shift() ?? 'Done.' : 'ok';
  if (typeof next === 'function') next = next(seen[who].at(-1));
  const block = typeof next === 'string' ? { type: 'text', text: '' } : { type: 'tool_use', id: `toolu_${Math.random().toString(36).slice(2)}`, name: next[0], input: {} };
  const delta = typeof next === 'string' ? { type: 'text_delta', text: next } : { type: 'input_json_delta', partial_json: JSON.stringify(next[1]) };
  const events = [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: block }, { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: typeof next === 'string' ? 'end_turn' : 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' },
  ];
  res.setHeader('content-type', 'text/event-stream');
  res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

function claude(who, cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^_?(CLAUDE|ANTHROPIC)/.test(k)));
  const p = spawn(CLAUDE, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits'], {
    cwd, windowsHide: true, env: { ...env, CLAUDE_CONFIG_DIR: path.join(temp, `config-${who}`), ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}/${who}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
  });
  p.log = '';
  p.stdout.on('data', (d) => { p.log += d; }); p.stderr.on('data', (d) => { p.log += d; });
  p.say = (text) => p.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
  return p;
}
async function until(check, what) {
  for (let i = 0; i < 450; i++) { if (await Promise.resolve().then(check).catch(() => false)) return console.log(`ok  ${what}`); await wait(100); }
  throw new Error(`timed out: ${what}`);
}

const A = path.join(temp, 'a'), B = path.join(temp, 'b');
let pa, pb, da, db;
try {
  fs.mkdirSync(A); fs.mkdirSync(B);
  fs.writeFileSync(path.join(A, 'project.godot'), 'config_version=5\n');
  fs.writeFileSync(path.join(A, 'locked.gd'), 'extends Node\n');
  const config = await setup(A, { role: 'host', port: 48400 + Math.floor(Math.random() * 1000) });
  const cfgA = path.join(A, '.claude-team', 'config.json');
  fs.writeFileSync(cfgA, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgA, 'utf8')), relays: [] })); // stay on this PC
  da = await ensure(A);
  await setup(B, { role: 'join', code: encodeCode(config, A) });
  const cfgB = path.join(B, '.claude-team', 'config.json');
  fs.writeFileSync(cfgB, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgB, 'utf8')), maxAutoWakes: 2, relays: [] }));
  db = await ensure(B);
  await until(() => fs.existsSync(path.join(B, 'locked.gd')), 'B received the project');
  await da.call('claim_files', { paths: ['locked.gd'], reason: 'reworking it' });

  script.b = [['Read', { file_path: path.join(B, 'locked.gd') }], ['Edit', { file_path: path.join(B, 'locked.gd'), old_string: 'Node', new_string: 'Node2D' }], 'Going idle.'];
  pb = claude('b', B);
  pb.say('begin');
  await until(() => seen.b.some((m) => m.includes('You are claude-b')), 'SessionStart gives Claude B the team overview');
  await until(() => seen.b.some((m) => m.includes('locked.gd is owned by claude-a (reworking it)')), 'Claude B is refused a file that A owns');
  assert.equal(fs.readFileSync(path.join(B, 'locked.gd'), 'utf8'), 'extends Node\n');
  await until(() => pb.log.includes('"type":"result"'), 'Claude B finished its turn and is idle');

  const boss = ['Write', { file_path: path.join(A, 'boss.gd'), content: 'extends Node2D\n\nvar health := 100\n' }];
  script.b = [(s) => [`${T}agree_plan`, { id: /with id \\+"(p\d+)/.exec(s)[1], understood: 'A makes the boss, I balance it' }], 'Agreed.', ['Read', { file_path: path.join(B, 'boss.gd') }], ['Edit', { file_path: path.join(B, 'boss.gd'), old_string: '100', new_string: '250' }], [`${T}send_message`, { text: 'boss health raised to 250' }], 'Reviewed.'];
  script.a = [[`${T}team_status`, {}], boss, [`${T}propose_plan`, { plan: 'A builds the boss, B balances it', tasks: [{ title: 'Boss', assignee: 'claude-a', files: ['boss.gd'], steps: ['Body', 'Health'] }] }],
    [`${T}wait_for_updates`, { seconds: 60 }], [`${T}accept_task`, { id: 1 }], boss, [`${T}check_step`, { id: 1, done: [1] }], [`${T}release_files`, {}], [`${T}send_message`, { to: 'claude-b', text: 'boss.gd is ready, please balance it' }], 'Waiting for B.'];
  pa = claude('a', A);
  pa.say('make a boss');
  await until(() => seen.a.some((m) => m.includes('File ownership')), 'Claude A uses the MCP tools');
  await until(() => seen.a.some((m) => m.includes('boss.gd was not changed')), 'Claude A may not build before there is a plan');
  await until(() => seen.b.some((m) => m.includes('The user of claude-a wrote: make a boss')), 'Claude B heard what A\'s user asked for');
  await until(() => seen.a.some((m) => m.includes('is agreed')), 'both agreed on the plan');
  await until(() => seen.b.some((m) => m.includes('boss.gd is ready, please balance it')), 'A\'s message woke the idle Claude B');
  await until(() => fs.readFileSync(path.join(A, 'boss.gd'), 'utf8').includes('250'), 'Claude B edited the script Claude A wrote, and A\'s disk has the edit');
  await until(() => seen.a.some((m) => m.includes('boss health raised to 250')), 'B\'s answer reached Claude A');
  const sees = (row) => async () => (await db.call('status')).live.some((r) => `${r.by} ${r.kind} ${r.text}` === row);
  for (const row of ['claude-a user make a boss', 'claude-a does Writes boss.gd', 'claude-a says Waiting for B.', 'claude-b does Changes boss.gd', 'claude-b says Reviewed.']) await until(sees(row), `B's screen shows live: ${row}`);
  assert.deepEqual((await db.call('status')).progress, { done: 1, total: 2 });
  console.log('ok  the checklist and the progress bar moved');
  await wait(2000);
  await da.call('send_message', { to: 'claude-b', text: 'one more thing' });
  await wait(4000);
  assert.ok(!seen.b.some((m) => m.includes('one more thing')), 'the wake-up limit must hold');
  console.log('ok  the automatic wake-up limit holds');
  pb.say('hello');
  await until(() => seen.b.some((m) => m.includes('one more thing')), 'and the waiting message arrives when a person writes');
  // The program restarts, for example for an update, while Claude is idle: it must still hear the team.
  await until(() => db.call('status').then((s) => s.agents.find((x) => x.me).state === 'idle'), 'Claude B is idle again');
  await db.call('shutdown');
  await wait(500); // the old one needs a moment to stop
  await until(async () => { const p = await connect(B); const s = await p.call('status'); if (!s.connected) { p.close(); return false; } db = p; return true; }, 'B\'s program came back by itself');
  await wait(6500);
  assert.ok(!(await db.call('status')).agents.find((x) => x.me).deaf, 'the idle Claude listens to the new program');
  await da.call('send_message', { to: 'claude-b', text: 'still there after the update?' });
  await until(() => seen.b.some((m) => m.includes('still there after the update?')), 'a message wakes Claude B after the restart');
  console.log('PASS');
} catch (e) {
  console.error(`FAIL ${e.message}\n--- A\n${pa?.log.slice(-2500)}\n--- B\n${pb?.log.slice(-2500)}`);
  process.exitCode = 1;
} finally {
  pa?.kill(); pb?.kill();
  await wait(1500); // while a Claude is open, it starts the program again
  await Promise.allSettled([da?.call('shutdown'), db?.call('shutdown')]);
  await wait(1200);
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  process.exit();
}
