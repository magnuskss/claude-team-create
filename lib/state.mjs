// Shared state. The hub commits events; every PC replays the same events through apply(),
// so all copies of the state are identical.
import { createHash } from 'node:crypto';

export const MAX_FILE = 100 * 1024 * 1024;
export const sha = (buf) => createHash('sha256').update(buf).digest('hex');

// shortcut: files are keyed case-insensitively because Windows is; a rename that only changes
// letter case is not synchronized.
export const keyOf = (p) => p.toLowerCase();

// Machine-specific or executable-by-tooling paths that must never come from another PC.
const PRIVATE_DIRS = new Set(['.git', '.godot', '.claude', '.claude-team', '.import', '.vscode', '.idea', 'node_modules']);
const PRIVATE_FILES = new Set(['.mcp.json', '.claude.json', '.git']);
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/** Returns the normalized project-relative path, or null if it must not be synchronized. */
export function safePath(p) {
  if (typeof p !== 'string' || !p || p.length > 400) return null;
  p = p.replaceAll('\\', '/');
  if (/[\x00-\x1f<>:"|?*]/.test(p)) return null;
  const parts = p.split('/');
  for (const s of parts) {
    if (!s || /[. ]$/.test(s) || RESERVED.test(s)) return null; // also rejects '.', '..' and absolute paths
    if (PRIVATE_DIRS.has(s.toLowerCase())) return null;
  }
  const name = parts.at(-1).toLowerCase();
  if (PRIVATE_FILES.has(name) || /(\.tmp|~|\.swp)$/.test(name) || /\.tmp\.[\w.]+$/.test(name)) return null;
  return parts.join('/');
}

/** Side files Godot writes by itself. They synchronize, but are not news. */
export const generated = (p) => /\.(uid|import)$/i.test(p);

export const emptyState = (epoch) => ({
  epoch, seq: 0, files: {}, agents: {}, tasks: {}, claims: {}, conflicts: {}, messages: [], changes: [],
  ideas: {},   // agent -> what its user asked for that no agreed plan covers yet
  agreed: null, // the last plan everybody agreed on: { id, text }
  plan: null,  // the proposal the agents are discussing
});

const cap = (list, n) => { if (list.length > n) list.splice(0, list.length - n); };

export function apply(s, ev) {
  s.seq = ev.seq;
  switch (ev.t) {
    case 'file':
      s.files[keyOf(ev.path)] = { path: ev.path, hash: ev.hash, by: ev.by, seq: ev.seq, at: ev.at };
      s.changes.push({ seq: ev.seq, at: ev.at, path: ev.path, by: ev.by, how: ev.how, hash: ev.hash, prev: ev.prev });
      cap(s.changes, 300);
      break;
    case 'agent': s.agents[ev.name] = { name: ev.name, machine: ev.machine }; break;
    case 'task': s.tasks[ev.task.id] = { ...ev.task, at: ev.at }; break;
    case 'claim': s.claims[keyOf(ev.claim.path)] = ev.claim; break;
    case 'release': for (const p of ev.paths) delete s.claims[keyOf(p)]; break;
    case 'conflict': s.conflicts[ev.conflict.id] = { ...ev.conflict, at: ev.at }; break;
    case 'resolved': delete s.conflicts[ev.id]; break;
    case 'idea': (s.ideas[ev.by] ??= []).push(ev.text); break;
    case 'plan': s.plan = ev.plan; break;
    case 'agreed':
      for (const [who, n] of Object.entries(s.plan.covers)) s.ideas[who].splice(0, n);
      s.agreed = { id: s.plan.id, text: s.plan.text, shared: s.plan.shared };
      s.plan = null;
      break;
    case 'msg':
      s.messages.push({ ...ev.msg, seq: ev.seq, at: ev.at });
      cap(s.messages, 500);
      break;
  }
}
