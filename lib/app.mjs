// The setup window: a small local web page. Everything it can do is listed in `ops`.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as launch from './launch.mjs';
import { ensure, readConfig } from './local.mjs';
import { begin, decodeCode, repair } from './setup.mjs';

const LAST = path.join(os.homedir(), '.claude-team.json');
const LINKS = { claude: 'https://code.claude.com/docs/en/setup' };
const PASS = ['start_claude', 'open_godot', 'user_message', 'invite'];

export async function app({ window = true } = {}) {
  const token = randomBytes(24).toString('hex');
  let root = null, link = null, used = Date.now();
  try { root = JSON.parse(fs.readFileSync(LAST, 'utf8')).root; readConfig(root); await repair(root); } catch { root = null; }

  const daemon = () => (link ??= ensure(root).then((peer) => { peer.once('close', () => { link = null; }); return peer; })
    .catch((e) => { link = null; throw e; }));
  const open = async (folder, options) => {
    await begin(folder, options);
    root = folder;
    link = null;
    fs.writeFileSync(LAST, JSON.stringify({ root }));
    return {};
  };

  const ops = {
    async state() {
      if (!root) return { home: true, git: launch.hasGit(), projects: launch.godotProjects().slice(0, 30) };
      const s = await (await daemon()).call('status');
      return { project: launch.projectName(root), root, claude: !!launch.findClaude() || launch.hasClaudeApp(), both: !!launch.findClaude() && launch.hasClaudeApp(), me: s.me, host: s.host, agents: s.agents, guide: s.guide, planning: !!s.plan, godot: s.godot };
    },
    pick: async ({ title }) => ({ root: await launch.pickFolder(String(title)) }),
    host: ({ folder }) => open(path.resolve(String(folder)), { role: 'host' }),
    async plan_join({ code }) {
      const { name, secret } = decodeCode(String(code).trim());
      const base = path.join(await launch.documents(), name);
      let folder = base;
      const joined = () => { try { return readConfig(folder).secret === secret; } catch { return false; } }; // an earlier try, or coming back
      for (let i = 2; fs.existsSync(folder) && fs.readdirSync(folder).length && !joined(); i++) folder = `${base} ${i}`;
      return { name, folder };
    },
    async join({ code, folder }) {
      folder = path.resolve(String(folder));
      fs.mkdirSync(folder, { recursive: true });
      return open(folder, { role: 'join', code: String(code).trim() });
    },
    leave() { root = null; link = null; fs.rmSync(LAST, { force: true }); return {}; },
    pack: async () => ({ zip: await launch.packApp() }),
    install_git: async () => { await launch.installGit(); return {}; },
    link: async ({ to }) => { if (Object.hasOwn(LINKS, to)) await launch.openLink(LINKS[to]); return {}; },
  };
  for (const op of PASS) ops[op] = async (args) => (await daemon()).call(op, args);

  const page = fs.readFileSync(new URL('../app/index.html', import.meta.url), 'utf8')
    .replace('PIXEL_FONT', fs.readFileSync(new URL('../addons/claude_team/art/pixel.ttf', import.meta.url), 'base64'));
  const server = http.createServer(async (req, res) => {
    const headers = { 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; font-src data:" };
    if (req.method === 'GET' && req.url === '/') return res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' }).end(page);
    // The token is only in the window's address, so no other web page can press these buttons.
    if (req.method !== 'POST' || req.headers['x-token'] !== token) return res.writeHead(403).end();
    used = Date.now();
    let raw = '';
    for await (const c of req) if ((raw += c).length > 100_000) return res.destroy();
    let out;
    try {
      const { op, args = {} } = JSON.parse(raw);
      if (!Object.hasOwn(ops, op)) throw new Error('unknown action');
      out = await ops[op](args);
    } catch (e) { out = { error: e.message }; }
    res.writeHead(200, { ...headers, 'content-type': 'application/json' }).end(JSON.stringify(out));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/#${token}`;
  setInterval(() => { if (Date.now() - used > 5 * 60_000) process.exit(0); }, 30_000); // the window was closed
  if (window) launch.openWindow(url);
  return url;
}
