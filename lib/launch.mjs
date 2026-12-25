// Starting other programs on this Windows PC: Claude Code, Godot, folder picker, app window.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('..', import.meta.url));

/** Runs a fixed PowerShell script. Values go in as environment variables, never as script text. */
function powershell(script, vars = {}, { cwd } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^_?(CLAUDE|ANTHROPIC)/.test(k)));
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; ${script}`],
      { env: { ...env, ...vars }, cwd, windowsHide: true, encoding: 'utf8' },
      (e, out, err) => (e ? reject(new Error(err.trim().split('\n')[0] || e.message)) : resolve(out.trim())));
  });
}

const firstOf = (files) => files.find((f) => fs.existsSync(f));
const onPath = (name) => firstOf((process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((d) => path.join(d, name)));

export const hasGit = () => !!onPath('git.exe');
export const findClaude = () => firstOf([
  path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
  path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Links', 'claude.exe'),
]) ?? onPath('claude.exe') ?? onPath('claude.cmd');

/** Sent to a new Claude so it reads what its user typed in the Team screen. */
export const START_PROMPT = 'Start with what I wrote in the Team screen.';
/** The Claude app only opens a session once a first message is sent, so it gets one that needs no thought. */
export const HELLO_PROMPT = 'Connect to my team and tell me who is here.';

/** The Claude desktop app, from the Store package or the older installer. */
export const hasClaudeApp = () => !!firstOf([
  path.join(process.env.LOCALAPPDATA ?? '', 'Packages', 'Claude_pzs8sxrjxfjjc'),
  path.join(process.env.LOCALAPPDATA ?? '', 'AnthropicClaude', 'claude.exe'),
]);

/** Opens the Claude app on the game with a message ready to send. The app itself asks to confirm the folder. */
export const appLink = (root, goal) => `claude://code/new?folder=${encodeURIComponent(root)}&q=${encodeURIComponent(goal ? START_PROMPT : HELLO_PROMPT)}`;

export async function startClaude(root, { acceptEdits = true, goal = false, terminal = false } = {}) {
  if (!terminal && hasClaudeApp()) return openLink(appLink(root, goal));
  const claude = findClaude();
  if (!claude) throw new Error('Claude Code is not installed on this PC yet.');
  const args = [...(acceptEdits ? ['--permission-mode', 'acceptEdits'] : []), ...(goal ? [`"${START_PROMPT}"`] : [])];
  await powershell(`$p=@{FilePath=$env:CT_EXE;WorkingDirectory=$env:CT_DIR}; if($env:CT_ARGS){$p.ArgumentList=$env:CT_ARGS}; Start-Process @p`,
    { CT_EXE: claude, CT_DIR: root, CT_ARGS: args.join(' ') });
}

export function findGodot() {
  const home = os.homedir(), found = [];
  const look = (dir, depth) => {
    let rows; try { rows = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const r of rows) {
      if (r.isFile() && /^godot.*\.exe$/i.test(r.name) && !/console/i.test(r.name)) found.push(path.join(dir, r.name));
      else if (r.isDirectory() && depth && /godot/i.test(r.name)) look(path.join(dir, r.name), depth - 1);
    }
  };
  for (const d of [path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Packages'), path.join(process.env.LOCALAPPDATA ?? '', 'Programs'),
    'C:\\Program Files', 'C:\\', 'C:\\Program Files (x86)\\Steam\\steamapps\\common', ...['Downloads', 'Desktop', 'Documents'].map((x) => path.join(home, x))]) look(d, 2);
  return found.sort((a, b) => path.basename(b).localeCompare(path.basename(a), 'en', { numeric: true }))[0];
}

export function openGodot(root) {
  const exe = findGodot();
  if (!exe) throw new Error(`Godot was not found. Open Godot yourself and import the project in ${root}`);
  spawn(exe, ['--editor', '--path', root], { detached: true, stdio: 'ignore' }).unref();
}

/** This app is a Godot project too, but nobody's game. */
export const isApp = (root) => fs.existsSync(path.join(root, 'team.mjs'));

export const projectName = (root) => {
  try { return /^config\/name="(.*)"/m.exec(fs.readFileSync(path.join(root, 'project.godot'), 'utf8'))?.[1] || path.basename(root); } catch { return path.basename(root); }
};

/** The projects Godot's own project list knows, most recently changed first. */
export function godotProjects() {
  let text; try { text = fs.readFileSync(path.join(process.env.APPDATA ?? '', 'Godot', 'projects.cfg'), 'utf8'); } catch { return []; }
  return [...text.matchAll(/^\[(.+)\]\s*$/gm)].map((m) => path.resolve(m[1])).filter((r) => fs.existsSync(path.join(r, 'project.godot')) && !isApp(r))
    .map((root) => ({ root, name: projectName(root), at: fs.statSync(path.join(root, 'project.godot')).mtimeMs })).sort((a, b) => b.at - a.at);
}

export const documents = () => powershell(`[Environment]::GetFolderPath('MyDocuments')`);

export const pickFolder = (title) => powershell(`Add-Type -AssemblyName System.Windows.Forms
$top = New-Object System.Windows.Forms.Form -Property @{TopMost=$true; ShowInTaskbar=$false}
$d = New-Object System.Windows.Forms.FolderBrowserDialog -Property @{Description=$env:CT_TITLE}
if ($d.ShowDialog($top) -eq 'OK') { $d.SelectedPath }`, { CT_TITLE: title });

export const installGit = () => powershell(`Start-Process winget.exe -ArgumentList 'install','--id','Git.Git','-e' -Wait`);

/** Packs this app so it can be copied to the other PC, and shows the file in Explorer. */
export async function packApp() {
  const zip = path.join(os.homedir(), 'Downloads', 'Claude Team Create.zip');
  await powershell(`Compress-Archive -Force -DestinationPath $env:CT_ZIP -Path ('project.godot','icon.png','team.mjs','README.md','lib','app','addons','docs' | ForEach-Object { Join-Path $env:CT_DIR $_ })`, { CT_ZIP: zip, CT_DIR: HERE });
  spawn('explorer.exe', [`/select,"${zip}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
  return zip;
}

export const openLink = (url) => powershell(`Start-Process $env:CT_URL`, { CT_URL: url });

export function openWindow(url) {
  const edge = firstOf(['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe']);
  if (edge) spawn(edge, [`--app=${url}`, '--window-size=1000,900'], { detached: true, stdio: 'ignore' }).unref();
  else openLink(url);
}
