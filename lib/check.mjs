// Plays the game for a moment without a window and says what is wrong with it, so a Claude knows
// whether its work runs instead of hoping so.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findGodot } from './launch.mjs';

function godot(exe, root, args, home, ms) {
  // Its own APPDATA: the check must never touch the saved games of the person at this PC.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^_?(CLAUDE|ANTHROPIC)/.test(k))), APPDATA: home };
  return new Promise((resolve, reject) => {
    const p = spawn(exe, ['--headless', '--path', root, ...args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', late = false;
    const timer = setTimeout(() => { late = true; p.kill(); }, ms);
    for (const s of [p.stdout, p.stderr]) s.setEncoding('utf8').on('data', (d) => { if (out.length < 4e6) out += d; });
    p.once('error', (e) => { clearTimeout(timer); reject(e); });
    p.once('close', () => { clearTimeout(timer); resolve({ out, late }); });
  });
}

const FILE = /(?:Attempt to open script|Cannot open file|non-existent resource at:|No loader found for resource:|Failed loading resource:|can't load from path:|not pointing to a scene or a script:|Resource file not found:) '?(res:\/\/[^'\s]+?)'?(?=[.\s]*$|'|\s)/;
const FOLLOWS = /Failed to compile depended scripts|^Failed to load script|^Failed to instantiate|at exit|leaked/; // the real cause is in the list too

/** Godot's output -> [{ text, path, line, kind }], every problem once. */
export function problems(out, exists) {
  const found = new Map(), lines = out.split(/\r?\n/);
  lines.forEach((l, i) => {
    const m = /^(?:USER |SCRIPT |SHADER )*ERROR: (.*)/.exec(l);
    if (!m) return;
    const file = FILE.exec(m[1])?.[1].slice(6), missing = file && !exists(file);
    if (file && (missing || m[1].startsWith('No loader'))) return void found.set(`file ${file}`, { path: file, kind: missing ? 'missing' : 'new', text: missing ? `${file} does not exist` : `${file} is not imported by Godot yet` });
    if (file || FOLLOWS.test(m[1])) return;
    let at;
    for (let k = i + 1; k < lines.length && /^\s/.test(lines[k]) && !at; k++) { const w = /\(res:\/\/(.+):(\d+)\)/.exec(lines[k]); if (w && !w[1].startsWith('addons/claude_team/')) at = w; }
    at ??= /res:\/\/([^\s:]+):(\d+)/.exec(m[1]);
    const text = `${at ? `${at[1]}:${at[2]} ` : ''}${m[1].slice(0, 300)}`;
    if (!found.has(text)) found.set(text, { path: at?.[1], line: at && Number(at[2]), kind: 'error', text });
  });
  return [...found.values()];
}

/** editor: Godot has the game open here, and imports new pictures and sounds itself. */
export async function check(root, { editor = false } = {}) {
  const exe = findGodot();
  if (!exe) throw new Error('Godot was not found on this PC, so the game could not be checked. Ask your user to run it.');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-team-check-')), exists = (f) => fs.existsSync(path.join(root, f));
  const run = async () => { const r = await godot(exe, root, ['--fixed-fps', '60', '-s', 'res://addons/claude_team/check.gd'], home, 45_000); return { ...r, found: problems(r.out, exists) }; };
  try {
    if (!exists('addons/claude_team/check.gd')) throw new Error('The PC that started the team has an older Claude Team Create. Its user has to download the newest one before the game can be checked.');
    let r = exists('.godot') ? await run() : null;
    if (!editor && (!r || r.found.some((p) => p.kind === 'new'))) { await godot(exe, root, ['--import'], home, 60_000); r = await run(); }
    r ??= await run();
    return { late: r.late, opened: r.out.includes('CHECK files done'), played: r.out.includes('CHECK played'), found: r.found };
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}
