// The hub runs inside the host PC's daemon. It is the single authority for file versions,
// ownership, tasks and messages. All mutations run one at a time and are journaled to disk.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { merge } from './git.mjs';
import { MAX_FILE, apply, emptyState, generated, keyOf, safePath, sha } from './state.mjs';
import { Peer, SMALL, squeeze } from './wire.mjs';

const CLAIM_TTL = 15 * 60_000;     // ownership lapses after this long without an edit
const OFFLINE_GRACE = 2 * 60_000;  // ... or this long after the owner's PC disappears
const PLAN_WAIT = 3 * 60_000;     // a teammate who says nothing for this long does not hold up a plan
const BLOB_KEEP = 7 * 86400_000;
const STATUSES = ['planned', 'in_progress', 'blocked', 'completed'];

// Pre-shared-key TLS: the join code's secret both encrypts the link and authenticates both PCs.
export const tlsOptions = {
  ciphers: 'ECDHE-PSK-CHACHA20-POLY1305:ECDHE-PSK-AES256-CBC-SHA384',
  minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
};

const structured = (p) => /\.(tscn|tres)$/i.test(p);      // a line merge can corrupt these, so never try
const fail = (msg) => { throw new Error(msg); };
const text = (v, max, what) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : fail(`${what} is required`));

export class Hub {
  #queue = Promise.resolve();
  #peers = new Map(); // agent name -> Peer

  constructor({ dir, secret, port, log = () => {} }) {
    this.dir = dir;
    this.log = log;
    this.presence = {};
    this.wanted = new Map(); // file key -> agents that were refused it
    fs.mkdirSync(path.join(dir, 'blobs'), { recursive: true });
    this.#load();
    this.server = tls.createServer({
      ...tlsOptions, ALPNProtocols: [SMALL], pskCallback: () => Buffer.from(secret, 'hex'),
    }, (sock) => this.#accept(sock));
    this.server.on('tlsClientError', (e) => log(`refused a connection: ${e.message}`));
    this.port = port;
    this.timer = setInterval(() => this.#sweep(), 5000);
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '0.0.0.0', () => { this.port = this.server.address().port; resolve(this.port); });
    });
  }

  async close() {
    clearInterval(this.timer);
    for (const p of this.#peers.values()) p.close();
    this.server.close();
    await this.#queue;
    fs.closeSync(this.fd);
  }

  // ---- persistence ----

  #load() {
    const file = path.join(this.dir, 'journal.jsonl');
    this.state = emptyState(randomUUID());
    if (fs.existsSync(file)) {
      const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      rows.forEach((row, i) => {
        let ev;
        try { ev = JSON.parse(row); } catch (e) {
          if (i === rows.length - 1) return this.log('dropped a half-written last journal entry');
          throw new Error(`hub journal is damaged at line ${i + 1}: ${e.message}`);
        }
        if (ev.t === 'snapshot') this.state = { ...this.state, ...ev.state }; else apply(this.state, ev);
      });
    }
    const tmp = `${file}.new`;
    fs.writeFileSync(tmp, JSON.stringify({ t: 'snapshot', state: this.state }) + '\n', { flush: true });
    fs.renameSync(tmp, file);
    this.fd = fs.openSync(file, 'a');
    this.#dropOldBlobs();
  }

  #dropOldBlobs() {
    const live = new Set();
    for (const f of Object.values(this.state.files)) live.add(f.hash);
    for (const c of this.state.changes) live.add(c.hash).add(c.prev);
    for (const c of Object.values(this.state.conflicts)) live.add(c.mine);
    const dir = path.join(this.dir, 'blobs');
    for (const h of fs.readdirSync(dir)) {
      const f = path.join(dir, h);
      if (!live.has(h) && fs.statSync(f).mtimeMs < Date.now() - BLOB_KEEP) fs.rmSync(f);
    }
  }

  #store(data) {
    const hash = sha(data);
    const file = path.join(this.dir, 'blobs', hash);
    if (!fs.existsSync(file)) {
      fs.writeFileSync(`${file}.new`, data, { flush: true });
      fs.renameSync(`${file}.new`, file);
    }
    return hash;
  }

  #blob(hash) {
    if (!/^[0-9a-f]{64}$/.test(hash ?? '')) return null;
    try { return fs.readFileSync(path.join(this.dir, 'blobs', hash)); } catch { return null; }
  }

  #commit(ev) {
    ev = { ...ev, seq: this.state.seq + 1, at: Date.now() };
    fs.writeSync(this.fd, JSON.stringify(ev) + '\n');
    fs.fsyncSync(this.fd);
    apply(this.state, ev);
    for (const p of this.#peers.values()) p.push('ev', ev);
    return ev;
  }

  // ---- connections ----

  #accept(sock) {
    sock.setNoDelay(true);
    const peer = new Peer(sock.alpnProtocol === SMALL ? squeeze(sock) : sock, (op, args) => {
      if (op === 'ping') return {};
      if (op === 'blob') return { data: this.#blob(args.hash)?.toString('base64') ?? null };
      if (op !== 'hello' && !peer.name) fail('say hello first');
      const fn = Object.hasOwn(this.ops, op) ? this.ops[op] : fail(`unknown operation ${op}`);
      const run = this.#queue.then(() => fn.call(this, args, peer.name, peer));
      this.#queue = run.catch(() => {});
      return run;
    });
    peer.on('close', () => {
      if (!peer.name || this.#peers.get(peer.name) !== peer) return;
      this.#peers.delete(peer.name);
      this.presence[peer.name] = { online: false, state: 'offline', activity: '', since: Date.now() };
      this.log(`${peer.name} disconnected`);
      this.#sendPresence();
    });
  }

  #sendPresence() { for (const p of this.#peers.values()) p.push('presence', this.presence); }

  #sweep() {
    const now = Date.now();
    for (const p of this.#peers.values()) if (now - p.lastSeen > 20_000) p.close();
    const lapsed = Object.values(this.state.claims).filter((c) => {
      const owner = this.presence[c.by];
      return now - c.at > CLAIM_TTL || (!owner?.online && now - (owner?.since ?? c.at) > OFFLINE_GRACE);
    });
    if (this.state.plan) this.#queue = this.#queue.then(() => this.#settle()).catch((e) => this.log(e.message));
    if (lapsed.length) this.#queue = this.#queue.then(() => this.#release(lapsed.map((c) => c.path))).catch((e) => this.log(e.message));
  }

  // ---- helpers ----

  #notify(from, to, kind, body, { wake = false, files = [], task } = {}) {
    if (from === to) return;
    this.#commit({ t: 'msg', msg: { from, to, kind, text: body, wake, files, task } });
  }

  #release(paths) {
    paths = paths.filter((p) => this.state.claims[keyOf(p)]);
    if (!paths.length) return;
    this.#commit({ t: 'release', paths });
    for (const p of paths) {
      for (const who of this.wanted.get(keyOf(p)) ?? []) {
        this.#notify('team', who, 'released', `${p} is free now. You were waiting for it.`, { wake: true, files: [p] });
      }
      this.wanted.delete(keyOf(p));
    }
  }

  #claim(who, paths, { reason = '', auto = false, task } = {}) {
    const granted = [], denied = [];
    for (const raw of paths) {
      const p = safePath(raw) ?? fail(`not a shared project file: ${raw}`);
      const cur = this.state.claims[keyOf(p)];
      if (cur && cur.by !== who) {
        denied.push(cur);
        const w = this.wanted.get(keyOf(p)) ?? new Set();
        this.wanted.set(keyOf(p), w.add(who));
        continue;
      }
      granted.push(p);
      if (cur && (auto || !cur.auto)) cur.at = Date.now();
      else this.#commit({ t: 'claim', claim: { path: p, by: who, reason: String(reason).slice(0, 300), auto, task, at: Date.now() } });
    }
    return { granted, denied };
  }

  /** Agents other than this one that have a Claude session open. */
  #present(who) { return Object.keys(this.state.agents).filter((n) => n !== who && this.presence[n]?.online && this.presence[n].state !== 'offline'); }

  #newTask({ title, description = '', assignee = null, files = [], kind = 'work' }, who) {
    if (assignee) this.#agent(assignee);
    return {
      id: Object.keys(this.state.tasks).length + 1, kind: kind === 'review' ? 'review' : 'work', title: text(title, 200, 'title'), description: String(description).slice(0, 8000),
      assignee, created_by: who, status: 'planned', files: files.map((f) => safePath(f) ?? fail(`not a shared project file: ${f}`)),
      note: '', summary: '', verdict: null,
    };
  }

  /** Turns the plan into tasks once nobody who is here still has to answer. Returns who does. */
  #settle() {
    const { plan } = this.state;
    if (!plan) return [];
    const missing = this.#present(plan.by).filter((n) => !plan.agreed.includes(n));
    if (missing.length && Date.now() - plan.at < PLAN_WAIT) return missing;
    this.#commit({ t: 'agreed' });
    const rows = plan.tasks.map((t) => {
      const task = this.#newTask(t, plan.by);
      this.#commit({ t: 'task', task });
      return `#${task.id} ${task.title} (${task.assignee ?? 'anyone'}${task.files.length ? `; ${task.files.join(', ')}` : ''})`;
    });
    this.#notify('team', 'all', 'plan', `Plan ${plan.id} is agreed${missing.length ? `, without an answer from ${missing.join(', ')}` : ''}. Tasks:\n${rows.join('\n')}\nStart yours with accept_task.`, { wake: true });
    return [];
  }

  #task(id) { return this.state.tasks[id] ?? fail(`there is no task #${id}`); }

  #agent(name) {
    return this.state.agents[name] ? name
      : fail(`unknown agent "${name}". Agents: ${Object.keys(this.state.agents).join(', ')}`);
  }

  #changed(p, who, hash, prev, how) {
    this.#commit({ t: 'file', path: p, by: who, hash, prev, how });
    const c = this.state.claims[keyOf(p)];
    if (c?.by === who) c.at = Date.now();
    else if (c && !c.warned) {
      c.warned = true;
      this.#notify('team', c.by, 'warning', `${who} changed ${p} while you own it (${how}). Re-read it before editing.`, { files: [p] });
    }
  }

  // ---- operations: (args, agentName, peer) ----

  ops = {
    hello({ name, machine }, _, peer) {
      if (!/^[\w-]{1,32}$/.test(name ?? '')) fail('agent names use letters, digits, - and _');
      const known = this.state.agents[name];
      if (known && known.machine !== machine) fail(`the name "${name}" belongs to another PC in this team; join with a different --name`);
      this.#peers.get(name)?.close();
      if (!known) this.#commit({ t: 'agent', name, machine });
      peer.name = name;
      this.#peers.set(name, peer);
      this.presence[name] = { online: true, state: 'offline', activity: '', since: Date.now() };
      this.log(`${name} connected`);
      this.#sendPresence();
      return { state: this.state, presence: this.presence };
    },

    presence({ state, activity }, who) {
      this.presence[who] = { online: true, state: String(state), activity: String(activity ?? '').slice(0, 200), since: Date.now() };
      this.#sendPresence();
      this.#settle();
    },

    // Compare-and-swap: the write only lands if it was based on the current version.
    async put({ path: raw, base, data }, who) {
      const p = safePath(raw) ?? fail(`refused path: ${raw}`);
      const buf = Buffer.from(data, 'base64');
      if (buf.length > MAX_FILE) fail(`${p} is larger than ${MAX_FILE / 1048576} MB`);
      const hash = this.#store(buf);
      const cur = this.state.files[keyOf(p)];
      const now = cur?.hash ?? null;
      if (now === hash) return {};
      if (now === base || now === null) { // a null "now" with a base means: deleted there, edited here. The edit wins.
        this.#changed(now === null ? p : cur.path, who, hash, now, now === base ? 'edit' : 'recreated');
        return {};
      }
      if (generated(p)) return { superseded: true }; // first one wins, silently
      const baseBuf = this.#blob(base);
      const merged = baseBuf && !structured(p) ? await merge(baseBuf, this.#blob(now), buf) : null;
      if (merged) {
        const m = this.#store(merged);
        if (m !== now) {
          this.#changed(cur.path, who, m, now, 'merge');
          const note = `${cur.by} and ${who} edited ${p} at the same time. The edits did not overlap and were merged automatically. Re-read the file to check that the result makes sense.`;
          this.#notify('team', who, 'merged', note, { files: [p] });
          if (cur.by !== who) this.#notify('team', cur.by, 'merged', note, { files: [p] });
        }
        return { superseded: true };
      }
      const id = `c${this.state.seq + 1}`;
      this.#commit({ t: 'conflict', conflict: { id, path: cur.path, by: who, other: cur.by, mine: hash, theirs: now } });
      this.#notify('team', who, 'conflict',
        `Conflict ${id}: your edit to ${p} overlaps an edit by ${cur.by}. The project now holds ${cur.by}'s version. `
        + `Yours is saved at .claude-team/conflicts/${id}/${path.posix.basename(p)}. Combine both in ${p}, then call resolve_conflict.`,
        { wake: true, files: [p] });
      if (cur.by !== who) this.#notify('team', cur.by, 'conflict', `Conflict ${id}: ${who}'s edit to ${p} overlapped yours. Your version is live and ${who} was asked to combine them.`, { files: [p] });
      return { conflict: id };
    },

    del({ path: raw, base }, who) {
      const p = safePath(raw) ?? fail(`refused path: ${raw}`);
      const now = this.state.files[keyOf(p)]?.hash ?? null;
      if (now === null) return {};
      if (now !== base) return { kept: true }; // edited elsewhere since: the edit wins over the delete
      this.#changed(p, who, null, now, 'delete');
      return {};
    },

    claim({ paths, reason, auto, task }, who) { return this.#claim(who, paths, { reason, auto, task }); },

    release({ paths, autoOnly }, who) {
      const mine = Object.values(this.state.claims).filter((c) => c.by === who && (!autoOnly || c.auto));
      const keys = paths && new Set(paths.map((p) => keyOf(safePath(p) ?? fail(`not a shared project file: ${p}`))));
      const gone = mine.filter((c) => !keys || keys.has(keyOf(c.path))).map((c) => c.path);
      this.#release(gone);
      return { released: gone };
    },

    msg({ to = 'all', text: body, kind = 'message', files = [], wake = true }, who) {
      if (to !== 'all') this.#agent(to);
      if (to === who) fail('that would message yourself');
      this.#notify(who, to, String(kind).slice(0, 30), text(body, 8000, 'text'), { wake: !!wake, files: files.map(String).slice(0, 50) });
      const targets = to === 'all' ? Object.keys(this.state.agents).filter((n) => n !== who) : [to];
      return { sent_to: Object.fromEntries(targets.map((n) => [n, this.presence[n]?.state ?? 'offline'])) };
    },

    /** What a user wrote to their own Claude. Everyone hears it; it only needs a plan if someone else is here. */
    idea({ text: body }, who) {
      body = text(body, 8000, 'text');
      const mates = this.#present(who);
      if (mates.length) this.#commit({ t: 'idea', by: who, text: body });
      this.#notify(who, 'all', 'idea', `The user of ${who} wrote: ${body}`);
      return { mates };
    },

    'plan.propose'({ text: body, tasks, replaces }, who) {
      const old = this.state.plan;
      if (old && old.by !== who && replaces !== old.id) fail(`${old.by} already proposed plan ${old.id}. Read it in team_status, then call agree_plan, or propose a better one that combines both with replaces: "${old.id}"`);
      if (!Array.isArray(tasks) || !tasks.length || tasks.length > 30) fail('a plan needs 1 to 30 tasks');
      const owner = new Map();
      tasks = tasks.map((t) => {
        const { title, description, assignee, files } = this.#newTask(t ?? {}, who);
        for (const f of files) {
          const other = owner.get(keyOf(f));
          if (other !== undefined && other !== assignee) fail(`${f} is in tasks of both ${other ?? 'anyone'} and ${assignee ?? 'anyone'}. Give each file to one agent, or split the work differently`);
          owner.set(keyOf(f), assignee);
        }
        return { title, description, assignee, files };
      });
      const plan = {
        id: `p${this.state.seq + 1}`, by: who, text: text(body, 6000, 'plan'), tasks, agreed: [who], at: Date.now(),
        covers: Object.fromEntries(Object.entries(this.state.ideas).map(([n, list]) => [n, list.length])),
      };
      this.#commit({ t: 'plan', plan });
      const missing = this.#present(who);
      if (missing.length) {
        this.#notify(who, 'all', 'plan', `Proposed plan ${plan.id}${old ? ` (replaces ${old.id})` : ''}:\n${plan.text}\n${tasks.map((t) => `- ${t.title} (${t.assignee ?? 'anyone'}${t.files.length ? `; ${t.files.join(', ')}` : ''})`).join('\n')}`
          + `\nCompare it with what your own user wants. Call agree_plan with id "${plan.id}", or improve it with propose_plan and replaces: "${plan.id}". Nobody edits until this is settled.`, { wake: true });
      }
      return { plan, waiting: this.#settle() };
    },

    'plan.agree'({ id, note = '' }, who) {
      const { plan } = this.state;
      if (plan?.id !== id) fail(plan ? `plan ${id} was replaced by ${plan.id}, read that one` : `there is no open plan ${id}; see team_status`);
      if (!plan.agreed.includes(who)) this.#commit({ t: 'plan', plan: { ...plan, agreed: [...plan.agreed, who] } });
      if (note) this.#notify(who, plan.by, 'plan', `Agreed to ${id}. ${String(note).slice(0, 2000)}`);
      return { waiting: this.#settle() };
    },

    'task.create'(args, who) {
      const task = this.#newTask(args, who);
      const { id, assignee } = task;
      this.#commit({ t: 'task', task });
      if (assignee) {
        const what = task.kind === 'review' ? 'Review requested' : 'Task assigned to you';
        this.#notify(who, assignee, task.kind === 'review' ? 'review' : 'task',
          `${what}: #${id} ${task.title}\n${task.description}`, { wake: true, files: task.files, task: id });
      }
      return { task };
    },

    'task.accept'({ id }, who) {
      const t = this.#task(id);
      if (t.status === 'completed') fail(`task #${id} is already completed`);
      if (t.assignee && t.assignee !== who) fail(`task #${id} belongs to ${t.assignee}; message them if you should take it over`);
      // Reviewing does not need ownership; the author may keep fixing things meanwhile.
      const claims = t.kind === 'work' ? this.#claim(who, t.files, { reason: `task #${id}: ${t.title}`, task: id }) : { granted: [], denied: [] };
      const task = { ...t, assignee: who, status: 'in_progress' };
      this.#commit({ t: 'task', task });
      this.#notify(who, t.created_by, 'task', `${who} accepted #${id} ${t.title}`, { task: id });
      return { task, ...claims };
    },

    'task.update'({ id, status, note, assignee, title, description, files, summary, verdict }, who) {
      const t = this.#task(id);
      if (t.assignee && ![t.assignee, t.created_by].includes(who)) fail(`task #${id} belongs to ${t.assignee}`);
      if (status && !STATUSES.includes(status)) fail(`status must be one of ${STATUSES.join(', ')}`);
      if (status === 'in_progress' && t.assignee !== who) fail('use accept_task to start a task');
      if (assignee) this.#agent(assignee);
      const task = { ...t };
      if (status) task.status = status;
      if (note !== undefined) task.note = String(note).slice(0, 2000);
      if (title) task.title = text(title, 200, 'title');
      if (description !== undefined) task.description = String(description).slice(0, 8000);
      if (files) task.files = files.map((f) => safePath(f) ?? fail(`not a shared project file: ${f}`));
      if (summary) task.summary = String(summary).slice(0, 4000);
      if (verdict) task.verdict = verdict;
      const handedOver = assignee && assignee !== t.assignee;
      if (assignee) task.assignee = assignee;
      if (handedOver && !status) task.status = 'planned';
      this.#commit({ t: 'task', task });
      if (handedOver || ['completed', 'planned'].includes(task.status)) {
        this.#release(Object.values(this.state.claims).filter((c) => c.task === id).map((c) => c.path));
      }
      if (handedOver) {
        this.#notify(who, assignee, 'task', `Task assigned to you: #${id} ${task.title}\n${task.description}`, { wake: true, files: task.files, task: id });
      }
      const change = verdict ? `review of ${task.title}: ${verdict}` : `${task.title}${status ? ` is now ${status}` : ' updated'}`;
      const body = `#${id} ${change}${note ? `\nNote: ${note}` : ''}${summary ? `\n${summary}` : ''}`;
      for (const n of new Set([t.created_by, t.assignee])) {
        if (n && n !== assignee) this.#notify(who, n, verdict ? 'review' : 'task', body, { wake: ['completed', 'blocked'].includes(status), files: task.files, task: id });
      }
      return { task };
    },

    resolve({ id, note = '' }, who) {
      const c = this.state.conflicts[id] ?? fail(`there is no open conflict ${id}`);
      this.#commit({ t: 'resolved', id, by: who });
      for (const n of new Set([c.by, c.other])) this.#notify(who, n, 'resolved', `${who} resolved conflict ${id} in ${c.path}. ${note}`, { files: [c.path] });
      return {};
    },
  };
}
