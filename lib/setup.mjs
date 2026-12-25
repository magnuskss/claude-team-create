// "host" and "join": prepares a Godot project folder on this PC.
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureRepo } from './git.mjs';
import { isApp, projectName } from './launch.mjs';
import { MAIN, build, connect, ensure } from './local.mjs';

const readJson = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {});
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 2) + '\n'); };

/** Every address another PC might reach this one at: hostname and local addresses. Relays cover the rest. */
function addresses() {
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter((i) => i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')).map((i) => i.address);
  return [...ips, os.hostname()];
}

export const encodeCode = (c, root) => 'ct1_' + Buffer.from(JSON.stringify([c.secret, c.port, addresses(), projectName(root)])).toString('base64url');

export function decodeCode(code) {
  try {
    if (!code.startsWith('ct1_')) throw 0;
    const [secret, port, hosts, name = ''] = JSON.parse(Buffer.from(code.slice(4), 'base64url').toString());
    if (!/^[0-9a-f]{64}$/.test(secret) || !Number.isInteger(port) || !hosts.length) throw 0;
    return { secret, port, hosts, name: String(name).replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60) || 'Team project' };
  } catch { throw new Error('That code is not complete. Copy it again on the other PC.'); }
}

const stopService = (root) => connect(root).then((p) => p.call('shutdown')).then(() => new Promise((r) => setTimeout(r, 800))).catch(() => {});

/** Sets the folder up, (re)starts its service and waits until the team is connected. */
export async function begin(root, options) {
  await stopService(root);
  const config = await setup(root, options);
  const peer = await ensure(root);
  let s;
  for (let i = 0; i < 160 && !(s = await peer.call('status')).connected; i++) await new Promise((r) => setTimeout(r, 250));
  peer.close();
  if (!s.connected) throw new Error(`${s.problem}\nThe folder is set up and keeps trying in the background.`);
  return config;
}

/** Points an existing team folder at this copy of the app, for when the app was moved or a newer one was downloaded. */
export async function repair(root) {
  const file = path.join(root, '.claude-team', 'config.json');
  const config = readJson(file);
  if (config.role === 'host') installPlugin(root); // a newer app brings a newer Team screen
  if (config.main === MAIN && config.node === process.execPath) {
    const running = await connect(root).then(async (p) => { const s = await p.call('status'); p.close(); return s.build; }, () => build());
    if (config.build !== build()) { writeJson(file, { ...config, build: build() }); claudeConfig(root); } // a newer version was unpacked over this one
    if (running !== build()) await stopService(root);
    return;
  }
  writeJson(file, { ...config, main: MAIN, node: process.execPath, build: build() });
  claudeConfig(root);
  await stopService(root); // the old copy may still be running
}

export async function setup(root, { role, code, name, port }) {
  const godot = path.join(root, 'project.godot');
  if (role === 'host' && !fs.existsSync(godot)) throw new Error(`no project.godot in ${root}`);
  if (isApp(root)) throw new Error('That is Claude Team Create itself. Pick your game, or make a new project in Godot first.');
  const file = path.join(root, '.claude-team', 'config.json');
  let old = readJson(file);
  if (old.computer !== os.hostname()) old = {}; // copied from another PC
  const config = {
    role, name: name ?? old.name ?? (role === 'host' ? 'claude-a' : 'claude-b'),
    computer: os.hostname(), machine: old.machine ?? randomUUID(), maxAutoWakes: old.maxAutoWakes ?? 25, acceptEdits: old.acceptEdits ?? true,
    ...(role === 'host'
      ? { secret: old.secret ?? randomBytes(32).toString('hex'), port: port ?? old.port ?? 47800 }
      : (({ name: _, ...link }) => link)(decodeCode(code))),
    node: process.execPath, main: MAIN, build: build(),
  };
  if (!/^[\w-]{1,32}$/.test(config.name)) throw new Error('--name may use letters, digits, - and _');
  writeJson(file, config);
  fs.writeFileSync(path.join(root, '.claude-team', '.gitignore'), '*\n');
  fs.writeFileSync(path.join(root, '.claude-team', '.gdignore'), '');
  await ensureRepo(root);

  if (role === 'host') {
    const ignore = path.join(root, '.gitignore');
    const text = fs.existsSync(ignore) ? fs.readFileSync(ignore, 'utf8') : '';
    if (!/^\/?\.godot\/?\s*$/m.test(text)) fs.writeFileSync(ignore, `${text}${text && !text.endsWith('\n') ? '\n' : ''}.godot/\n`);
    installPlugin(root);
    enablePlugin(godot);
  }
  claudeConfig(root);
  return config;
}

/** Copies what is new in the plugin. It is ordinary project content, so the other PC receives it through sync. */
function installPlugin(root) {
  const from = fileURLToPath(new URL('../addons/claude_team/', import.meta.url)), to = path.join(root, 'addons', 'claude_team');
  for (const f of fs.readdirSync(from, { recursive: true, withFileTypes: true })) {
    if (!f.isFile() || /\.(uid|import)$/.test(f.name)) continue; // Godot makes these for each project
    const file = path.join(f.parentPath, f.name), copy = path.join(to, path.relative(from, file));
    if (fs.existsSync(copy) && fs.readFileSync(copy).equals(fs.readFileSync(file))) continue;
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(file, copy);
  }
}

/** Godot may have saved its settings without the plugin when the game was open during the setup. */
export function enablePlugin(file) {
  const cfg = 'res://addons/claude_team/plugin.cfg';
  let text = fs.readFileSync(file, 'utf8');
  if (text.includes(cfg)) return;
  if (/^enabled=PackedStringArray\(/m.test(text)) {
    text = text.replace(/^enabled=PackedStringArray\((.*)\)/m, (_, list) => `enabled=PackedStringArray(${list.trim() ? `${list}, ` : ''}"${cfg}")`);
  } else {
    text = `${text.trimEnd()}\n\n[editor_plugins]\n\nenabled=PackedStringArray("${cfg}")\n`;
  }
  fs.writeFileSync(file, text);
}

/** Registers the MCP server and hooks for this project on this PC only. */
function claudeConfig(root) {
  const node = process.execPath;
  const mcpFile = path.join(root, '.mcp.json');
  const mcp = readJson(mcpFile);
  mcp.mcpServers = { ...mcp.mcpServers, 'claude-team': { type: 'stdio', command: node, args: [MAIN, 'mcp', root], alwaysLoad: true } };
  writeJson(mcpFile, mcp);

  const file = path.join(root, '.claude', 'settings.local.json');
  const s = readJson(file);
  s.enabledMcpjsonServers = [...new Set([...(s.enabledMcpjsonServers ?? []), 'claude-team'])];
  s.permissions = { ...s.permissions, allow: [...new Set([...(s.permissions?.allow ?? []), 'mcp__claude-team__*', 'WebSearch'])] };
  s.hooks ??= {};
  const add = (event, kind, extra = {}, matcher) => {
    const kept = (s.hooks[event] ?? []).filter((g) => !g.hooks?.some((h) => h.args?.[0]?.endsWith('team.mjs') && h.args[2] === kind));
    s.hooks[event] = [...kept, { ...(matcher && { matcher }), hooks: [{ type: 'command', command: node, args: [MAIN, 'hook', kind, root], timeout: 20, ...extra }] }];
  };
  add('SessionStart', 'start');
  add('UserPromptSubmit', 'prompt');
  add('PreToolUse', 'pre', {}, 'Edit|Write|MultiEdit|NotebookEdit');
  add('PostToolUse', 'post');
  add('Stop', 'stop');
  add('Stop', 'idle', { asyncRewake: true, timeout: 86400 });
  add('SessionEnd', 'end');
  writeJson(file, s);
}
