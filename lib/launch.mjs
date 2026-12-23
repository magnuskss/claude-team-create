// Starting other programs on this Windows PC: Claude Code, Godot, folder picker, firewall, app window.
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
    execFile('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $ErrorActionPreference='Stop'; ${script}`],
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

export async function startClaude(root, { acceptEdits = true, goal = false } = {}) {
  const claude = findClaude();
  if (!claude) throw new Error('Claude Code is not installed on this PC yet.');
  const args = [...(acceptEdits ? ['--permission-mode', 'acceptEdits'] : []), ...(goal ? ['"Start with what I wrote in the Team screen."'] : [])];
  await powershell(`$p=@{FilePath=$env:CT_EXE;WorkingDirectory=$env:CT_DIR}; if($env:CT_ARGS){$p.ArgumentList=$env:CT_ARGS}; Start-Process @p`,
    { CT_EXE: claude, CT_DIR: root, CT_ARGS: args.join(' ') });
}

function findGodot() {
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

export const projectName = (root) => {
  try { return /^config\/name="(.*)"/m.exec(fs.readFileSync(path.join(root, 'project.godot'), 'utf8'))?.[1] || path.basename(root); } catch { return path.basename(root); }
};

/** The projects Godot's own project list knows, most recently changed first. */
export function godotProjects() {
  let text; try { text = fs.readFileSync(path.join(process.env.APPDATA ?? '', 'Godot', 'projects.cfg'), 'utf8'); } catch { return []; }
  return [...text.matchAll(/^\[(.+)\]\s*$/gm)].map((m) => path.resolve(m[1])).filter((r) => fs.existsSync(path.join(r, 'project.godot')))
    .map((root) => ({ root, name: projectName(root), at: fs.statSync(path.join(root, 'project.godot')).mtimeMs })).sort((a, b) => b.at - a.at);
}

export const documents = () => powershell(`[Environment]::GetFolderPath('MyDocuments')`);

export const pickFolder = (title) => powershell(`Add-Type -AssemblyName System.Windows.Forms
$top = New-Object System.Windows.Forms.Form -Property @{TopMost=$true; ShowInTaskbar=$false}
$d = New-Object System.Windows.Forms.FolderBrowserDialog -Property @{Description=$env:CT_TITLE}
if ($d.ShowDialog($top) -eq 'OK') { $d.SelectedPath }`, { CT_TITLE: title });

/** Windows shows its own administrator prompt. Only this port, only from the local network or Tailscale. */
export const allowFirewall = (port) => powershell(`$c = "Remove-NetFirewallRule -DisplayName 'Claude Team Create' -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName 'Claude Team Create' -Direction Inbound -Protocol TCP -LocalPort ${Number(port)} -RemoteAddress LocalSubnet,100.64.0.0/10 -Action Allow"
$p = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList '-NoProfile','-Command',$c
if ($p.ExitCode) { throw 'Windows did not add the rule.' }`);

export const installGit = () => powershell(`Start-Process winget.exe -ArgumentList 'install','--id','Git.Git','-e' -Wait`);

/** Packs this app so it can be copied to the other PC, and shows the file in Explorer. */
export async function packApp() {
  const zip = path.join(os.homedir(), 'Downloads', 'Claude Team Create.zip');
  await powershell(`Compress-Archive -Force -DestinationPath $env:CT_ZIP -Path ('Claude Team Create.cmd','team.mjs','README.md','lib','app','addons','docs' | ForEach-Object { Join-Path $env:CT_DIR $_ })`, { CT_ZIP: zip, CT_DIR: HERE });
  spawn('explorer.exe', [`/select,"${zip}"`], { detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
  return zip;
}

export const openLink = (url) => powershell(`Start-Process $env:CT_URL`, { CT_URL: url });

export function openWindow(url) {
  const edge = firstOf(['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe']);
  if (edge) spawn(edge, [`--app=${url}`, '--window-size=1000,860'], { detached: true, stdio: 'ignore' }).unref();
  else openLink(url);
}
