// Everything that shells out to git: ignore rules, three-way merge, diffs and recovery history.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REF = 'refs/claude-team/history';

function git(cwd, args, { env, input, ok = [0] } = {}) {
  return new Promise((resolve, reject) => {
    const p = execFile('git', args, {
      cwd, windowsHide: true, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env },
    }, (err, out, stderr) => {
      const code = err ? err.code : 0;
      if (ok.includes(code)) resolve({ code, out });
      else reject(new Error(`git ${args[0]} failed: ${stderr?.toString().trim() || err.message}`));
    });
    p.stdin.on('error', () => {}); // git may exit without reading its input
    p.stdin.end(input ?? '');
  });
}

const lines0 = (buf) => buf.toString('utf8').split('\0').filter(Boolean);

export async function ensureRepo(root) {
  try { await git(root, ['rev-parse', '--git-dir']); } catch { await git(root, ['init']); }
}

/** Project files that .gitignore does not exclude. */
export const listFiles = async (root) =>
  lines0((await git(root, ['ls-files', '-co', '--exclude-standard', '-z'])).out);

export const ignored = async (root, paths) => paths.length
  ? new Set(lines0((await git(root, ['check-ignore', '--stdin', '-z'], { input: paths.join('\0') + '\0', ok: [0, 1] })).out))
  : new Set();

async function withTemp(buffers, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-team-'));
  try {
    buffers.forEach((b, i) => fs.writeFileSync(path.join(dir, String(i)), b));
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const isText = (b) => b.length < 4 * 1024 * 1024 && !b.includes(0);

/** Three-way merge. Returns the merged buffer, or null if the edits overlap. */
export async function merge(base, theirs, mine) {
  if (![base, theirs, mine].every(isText)) return null;
  return withTemp([theirs, base, mine], async (dir) => {
    const { code, out } = await git(dir, ['merge-file', '-p', '0', '1', '2'],
      { ok: Array.from({ length: 128 }, (_, i) => i) }); // 1..127 = number of overlapping hunks
    return code === 0 ? out : null;
  });
}

export async function diff(before, after) {
  if (!isText(before) || !isText(after)) return `(binary file, ${before.length} -> ${after.length} bytes)`;
  return withTemp([before, after], async (dir) => {
    const { out } = await git(dir, ['diff', '--no-index', '--no-color', '0', '1'], { ok: [0, 1] });
    const text = out.toString('utf8');
    return text.slice(Math.max(0, text.indexOf('@@')));
  });
}

/** Commits the whole project to a private ref. Never touches the user's branch, index or files. */
export async function checkpoint(root, author, message) {
  const env = {
    GIT_INDEX_FILE: path.join(root, '.claude-team', 'git-index'),
    GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: 'agent@claude-team.local',
    GIT_COMMITTER_NAME: 'claude-team', GIT_COMMITTER_EMAIL: 'agent@claude-team.local',
  };
  await git(root, ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'add', '-A', '.'], { env });
  const tree = (await git(root, ['write-tree'], { env })).out.toString().trim();
  const parent = await git(root, ['rev-parse', '-q', '--verify', REF], { ok: [0, 1] });
  const head = parent.out.toString().trim();
  if (head && (await git(root, ['rev-parse', `${head}^{tree}`])).out.toString().trim() === tree) return null;
  const commit = (await git(root, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-F', '-'],
    { env, input: message })).out.toString().trim();
  await git(root, ['update-ref', REF, commit]);
  return commit;
}

export async function history(root, file, limit = 20) {
  const has = await git(root, ['rev-parse', '-q', '--verify', REF], { ok: [0, 1] });
  if (has.code) return '';
  return (await git(root, ['log', REF, `-n${limit}`, '--format=%h  %ad  %an  %s', '--date=format:%Y-%m-%d %H:%M:%S',
    ...(file ? ['--', file] : [])])).out.toString().trim();
}

export async function fileAt(root, commit, file) {
  if (!/^[0-9a-f]{4,40}$/i.test(commit)) throw new Error('commit must be a hash from file_history');
  return (await git(root, ['cat-file', 'blob', `${commit}:./${file}`])).out;
}
