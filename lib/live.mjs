// What a Claude on this PC says, thinks and does, as it happens. Claude Code writes every step to a
// session file; this follows that file. If its format ever changes, the hooks still report edits.
import fs from 'node:fs';
import path from 'node:path';

const MOST = 4 << 20;
const short = (t, n = 400) => { t = String(t ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}\u2026` : t; };

/** One step in plain words, or '' for steps the team sees in another way. Never shows commands or paths outside the game. */
export function describe(name, input, root) {
  input ??= {};
  const file = (f) => {
    const rel = path.relative(root, path.resolve(root, String(f ?? '')));
    return !f || rel.startsWith('..') || path.isAbsolute(rel) ? 'a file outside the game' : rel.replaceAll('\\', '/') || 'the game folder';
  };
  const own = /^mcp__claude-team__(.*)/.exec(name)?.[1];
  if (own) return { propose_plan: 'Makes a plan', agree_plan: 'Agrees to the plan', wait_for_updates: 'Waits for an answer', view_change: 'Looks at a change', request_review: 'Asks for a review', check_game: 'Checks that the game runs', save_note: 'Writes a note for the team', project_map: 'Looks at the map of the game' }[own] ?? '';
  const other = /^mcp__(.+?)__(.*)/.exec(name);
  if (other) return `Uses ${other[1]}: ${other[2].replaceAll('_', ' ')}`;
  switch (name) {
    case 'Read': return `Reads ${file(input.file_path)}`;
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return `Changes ${file(input.file_path ?? input.notebook_path)}`;
    case 'Write': return `Writes ${file(input.file_path)}`;
    case 'Glob': case 'Grep': return 'Searches the game';
    case 'Bash': case 'PowerShell': return input.description ? short(input.description, 160) : 'Runs a command';
    case 'Task': case 'Agent': return `Starts a helper: ${short(input.description, 120)}`;
    case 'WebSearch': case 'WebFetch': return 'Looks something up online';
    case 'Skill': return `Uses the skill ${short(input.skill, 80)}`;
    case 'AskUserQuestion': return 'Asks its user a question';
    case 'TodoWrite': case 'TaskCreate': case 'TaskUpdate': case 'TaskList': case 'TaskGet': case 'ToolSearch': return '';
    default: return `Uses ${name}`;
  }
}

/** Turns one line of a session file into { kind, text } rows. */
export function read(line, root) {
  let m; try { m = JSON.parse(line); } catch { return []; }
  // No hook runs when a person stops Claude, so this is the only sign of it.
  if (m?.type === 'user' && !m.isSidechain && Array.isArray(m.message?.content) && m.message.content.some((c) => c?.type === 'text' && /^\[Request interrupted by user/.test(c.text))) return [{ kind: 'stopped' }];
  if (m?.type !== 'assistant' || m.isSidechain || !Array.isArray(m.message?.content)) return [];
  return m.message.content.map((c) => (
    c?.type === 'text' ? { kind: 'says', text: short(c.text) }
      : c?.type === 'thinking' ? { kind: 'thinks', text: short(c.thinking) }
        : c?.type === 'tool_use' ? { kind: 'does', text: describe(String(c.name), c.input, root) } : { text: '' })).filter((r) => r.text);
}

/** Follows a session file from now on. onRows gets new rows a moment after Claude Code wrote them. */
export class Follow {
  #at = 0; #rest = Buffer.alloc(0); #timer;

  constructor(file, root, onRows) {
    Object.assign(this, { file, root, onRows });
    try { this.#at = fs.statSync(file).size; } catch { /* a new session writes it in a moment */ }
    this.#timer = setInterval(() => this.poll(), 250);
  }

  poll() {
    let size; try { size = fs.statSync(this.file).size; } catch { return; }
    if (size <= this.#at) return void (this.#at = size);
    if (size - this.#at > MOST) { this.#at = size - MOST; this.#rest = Buffer.alloc(0); }
    const buf = Buffer.alloc(size - this.#at);
    try {
      const fd = fs.openSync(this.file, 'r');
      try { this.#at += fs.readSync(fd, buf, 0, buf.length, this.#at); } finally { fs.closeSync(fd); }
    } catch { return; }
    const all = Buffer.concat([this.#rest, buf]), end = all.lastIndexOf(10) + 1;
    this.#rest = all.subarray(end);
    const rows = all.subarray(0, end).toString('utf8').split('\n').flatMap((l) => (l ? read(l, this.root) : []));
    if (rows.length) this.onRows(rows);
  }

  stop() { clearInterval(this.#timer); }
}
