// The hub runs inside the host PC's daemon. It is the single authority for file versions,
// ownership, tasks and messages. All mutations run one at a time and are journaled to disk.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { merge } from './git.mjs';
import { MAX_FILE, apply, emptyState, generated, keyOf, safePath, sha } from './state.mjs';
import { PIECES, SMALL, SMALL_PIECES, delta, patch, talk } from './wire.mjs';

const CLAIM_TTL = 15 * 60_000;     // ownership lapses after this long without an edit
const OFFLINE_GRACE = 2 * 60_000;  // ... or this long after the owner's PC disappears
const PLAN_WAIT = 3 * 60_000;     // a teammate who says nothing for this long does not hold up a plan
const ALONG = 32 * 1024;           // up to this much content travels with the news of a change, which saves asking for it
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
    this.live = [];          // what the Claudes say and do right now; only in memory
    this.wanted = new Map(); // file key -> agents that were refused it
    fs.mkdirSync(path.join(dir, 'blobs'), { recursive: true });
    this.#load();
    this.server = tls.createServer({
      ...tlsOptions, ALPNProtocols: [SMALL_PIECES, PIECES, SMALL], pskCallback: () => Buffer.from(secret, 'hex'),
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

  #commit(ev, body) {
    ev = { ...ev, seq: this.state.seq + 1, at: Date.now() };
    fs.writeSync(this.fd, JSON.stringify(ev) + '\n');
    fs.fsyncSync(this.fd);
    apply(this.state, ev);
    for (const [name, p] of this.#peers) p.push('ev', body && name !== ev.by ? { ...ev, body } : ev);
    return ev;
  }

  // ---- connections ----

  #accept(sock) {
    sock.setNoDelay(true);
    const peer = talk(sock, (op, args) => {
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
      return (now - c.at > CLAIM_TTL && !(owner?.online && owner.state === 'working')) || (!owner?.online && now - (owner?.since ?? c.at) > OFFLINE_GRACE);
    });
    if (this.state.plan) this.#queue = this.#queue.then(() => this.#settle()).catch((e) => this.log(e.message));
    if (lapsed.length) this.#queue = this.#queue.then(() => this.#release(lapsed.map((c) => c.path))).catch((e) => this.log(e.message));
  }

  // ---- helpers ----

  #notify(from, to, kind, body, { wake = false, files = [], task, quiet, answers } = {}) { // quiet: for people to see, not worth a Claude's attention
    if (from === to) return;
    this.#commit({ t: 'msg', msg: { from, to, kind, text: body, wake, files, task, quiet, answers } });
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

  /** Agents other than this one whose Claude can hear the team. */
  #present(who) { return Object.keys(this.state.agents).filter((n) => n !== who && this.presence[n]?.online && this.presence[n].state !== 'offline' && !this.presence[n].deaf); }

  #newTask({ title, description = '', assignee = null, files = [], steps = [], kind = 'work', plan, shared = [] }, who) {
    if (assignee) this.#agent(assignee);
    return {
      id: Object.keys(this.state.tasks).length + 1, kind: kind === 'review' ? 'review' : 'work', title: text(title, 200, 'title'), description: String(description).slice(0, 8000),
      assignee, created_by: who, status: 'planned', files: files.map((f) => safePath(f) ?? fail(`not a shared project file: ${f}`)),
      steps: this.#steps(steps), shared, plan, note: '', summary: '', verdict: null,
    };
  }

  #steps(list) {
    return (Array.isArray(list) ? list : []).map((s) => String(s?.text ?? s).trim().slice(0, 160)).filter(Boolean).slice(0, 15).map((t) => ({ text: t, done: false }));
  }

  /** Names in the code that both sides build on. Each belongs to the task that makes its file. */
  #shared(list, tasks) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 40).map((s) => {
      const file = safePath(s?.file) ?? fail(`not a shared project file: ${s?.file}`), name = text(s.name, 200, 'shared name').trim();
      if (!tasks.some((t) => t.files.some((f) => keyOf(f) === keyOf(file)))) fail(`${name} is promised in ${file}, but no task makes that file. Add it to the files of the task that does`);
      return { file, name };
    });
  }

  /** Turns the plan into tasks once nobody who is here still has to answer. Returns who does. */
  #settle() {
    const { plan } = this.state;
    if (!plan) return [];
    const here = this.#present(null);
    const missing = this.#present(plan.by).filter((n) => !plan.agreed.includes(n));
    if (missing.length && Date.now() - plan.at < PLAN_WAIT) return missing;
    this.#commit({ t: 'agreed' });
    const rows = plan.tasks.map((t) => {
      const task = this.#newTask({ ...t, plan: plan.id, shared: (plan.shared ?? []).filter((s) => t.files.some((f) => keyOf(f) === keyOf(s.file))) }, plan.by);
      this.#commit({ t: 'task', task });
      return `#${task.id} ${task.title} (${task.assignee ?? 'anyone'})`;
    });
    const silent = [...new Set(plan.tasks.map((t) => t.assignee))].filter((n) => n && n !== plan.by && (missing.includes(n) || !here.includes(n)));
    this.#notify('team', 'all', 'plan', `Plan ${plan.id} is agreed${missing.length ? `, without an answer from ${missing.join(', ')}` : ''}. Tasks:\n${rows.join('\n')}\nStart yours with accept_task.${silent.length ? `\n${silent.join(', ')} did not answer, so do not count on their tasks. If they stay silent, take those over with update_task and tell your user.` : ''}`,
      { wake: true, quiet: here.every((n) => n === plan.by) }); // alone, the answer to propose_plan already says it
    return [];
  }

  #task(id) { return this.state.tasks[id] ?? fail(`there is no task #${id}`); }

  #agent(name) {
    return this.state.agents[name] ? name
      : fail(`unknown agent "${name}". Agents: ${Object.keys(this.state.agents).join(', ')}`);
  }

  /** The content or the difference, when it is small enough to go along with the news. */
  #along(buf, prev) {
    if (!buf || this.#peers.size < 2) return undefined;
    if (buf.length <= ALONG / 4) return { data: buf.toString('base64') };
    const old = buf.length <= 8 << 20 && this.#blob(prev), d = old && delta(old, buf);
    if (d && d.data.length <= ALONG) return { head: d.head, tail: d.tail, data: d.data.toString('base64') };
    return buf.length <= ALONG ? { data: buf.toString('base64') } : undefined;
  }

  #changed(p, who, hash, prev, how, buf) {
    this.#commit({ t: 'file', path: p, by: who, hash, prev, how }, this.#along(buf, prev));
    const c = this.state.claims[keyOf(p)];
    if (c?.by === who) c.at = Date.now();
    else if (c && !c.warned) {
      c.warned = true;
      this.#notify('team', c.by, 'warning', `${who} changed ${p} while you own it (${how}). Re-read it before editing.`, { files: [p] });
    }
  }

  async #put(raw, base, buf, who) {
    const p = safePath(raw) ?? fail(`refused path: ${raw}`);
    if (buf.length > MAX_FILE) fail(`${p} is larger than ${MAX_FILE / 1048576} MB`);
    const hash = this.#store(buf);
    const cur = this.state.files[keyOf(p)];
    const now = cur?.hash ?? null;
    if (now === hash) return {};
    if (now === base || now === null) { // a null "now" with a base means: deleted there, edited here. The edit wins.
      this.#changed(now === null ? p : cur.path, who, hash, now, now === base ? 'edit' : 'recreated', buf);
      return {};
    }
    if (generated(p)) return { superseded: true }; // first one wins, silently
    const baseBuf = this.#blob(base);
    const merged = baseBuf && !structured(p) ? await merge(baseBuf, this.#blob(now), buf) : null;
    if (merged) {
      const m = this.#store(merged);
      if (m !== now) {
        this.#changed(cur.path, who, m, now, 'merge', merged);
        const note = `${cur.by} and ${who} edited ${p} at the same time. The edits did not overlap and were merged automatically. Check with view_change that the result makes sense.`;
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
      return { state: this.state, presence: this.presence, live: this.live };
    },

    /** deaf: a chat is open, but nothing can wake it until its user writes there. */
    presence({ state, activity, deaf }, who) {
      this.presence[who] = { online: true, state: String(state), deaf: !!deaf, activity: String(activity ?? '').slice(0, 200), since: Date.now() };
      this.#sendPresence();
      this.#settle();
    },

    /** Passes on what a Claude says and does, for the people to watch. */
    live({ items }, who) {
      const rows = (Array.isArray(items) ? items : []).slice(-40).filter((r) => ['user', 'says', 'thinks', 'does'].includes(r?.kind) && r.text)
        .map((r) => ({ at: Date.now(), by: who, kind: r.kind, text: String(r.text).slice(0, 1000) }));
      this.live = [...this.live, ...rows].slice(-150);
      for (const p of this.#peers.values()) p.push('live', rows);
    },

    // Compare-and-swap: the write only lands if it was based on the current version.
    put({ path: raw, base, data }, who) { return this.#put(raw, base, Buffer.from(data, 'base64'), who); },

    /** The same for a small change: only the part that is different. */
    patch({ path: raw, base, hash, head, tail, data }, who) {
      const old = this.#blob(base);
      if (!old) return { again: true };
      const buf = patch(old, { head, tail, data: Buffer.from(data, 'base64') });
      return sha(buf) === hash ? this.#put(raw, base, buf, who) : { again: true };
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

    msg({ to = 'all', text: body, kind = 'message', files = [], wake = true, answers }, who) {
      if (to !== 'all') this.#agent(to);
      if (to === who) fail('that would message yourself');
      this.#notify(who, to, String(kind).slice(0, 30), text(body, 8000, 'text'), { wake: !!wake, files: files.map(String).slice(0, 50), answers: Number(answers) || undefined });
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

    'plan.propose'({ text: body, tasks, replaces, shared }, who) {
      const old = this.state.plan;
      if (old && old.by !== who && replaces !== old.id) fail(`${old.by} already proposed plan ${old.id}. Read it in team_status, then call agree_plan, or propose a better one that combines both with replaces: "${old.id}"`);
      if (!Array.isArray(tasks) || !tasks.length || tasks.length > 30) fail('a plan needs 1 to 30 tasks');
      const owner = new Map();
      tasks = tasks.map((t) => {
        const { title, description, assignee, files, steps } = this.#newTask(t ?? {}, who);
        for (const f of files) {
          const other = owner.get(keyOf(f));
          if (other !== undefined && other !== assignee) fail(`${f} is in tasks of both ${other ?? 'anyone'} and ${assignee ?? 'anyone'}. Give each file to one agent, or split the work differently`);
          owner.set(keyOf(f), assignee);
        }
        return { title, description, assignee, files, steps };
      });
      const plan = {
        id: `p${this.state.seq + 1}`, by: who, text: text(body, 6000, 'plan'), tasks, shared: this.#shared(shared, tasks), agreed: [who], at: Date.now(),
        covers: Object.fromEntries(Object.entries(this.state.ideas).map(([n, list]) => [n, list.length])),
      };
      this.#commit({ t: 'plan', plan });
      const missing = this.#present(who);
      if (missing.length) {
        this.#notify(who, 'all', 'plan', `Proposed plan ${plan.id}${old ? ` (replaces ${old.id})` : ''}:\n${plan.text}\n${tasks.map((t) => `- ${t.title} (${t.assignee ?? 'anyone'}${t.files.length ? `; ${t.files.join(', ')}` : ''})${t.description ? `: ${t.description.slice(0, 300)}${t.description.length > 300 ? '... (rest in team_status)' : ''}` : ''}`).join('\n')}`
          + `${plan.shared.length ? `\nNames both sides rely on, exactly as written:\n${plan.shared.map((s) => `- ${s.file}: ${s.name}`).join('\n')}` : ''}`
          + `\nCompare it with what your own user wants. Call agree_plan with id "${plan.id}" and what you understood, or improve it with propose_plan and replaces: "${plan.id}". Nobody edits until this is settled.`, { wake: true });
      }
      const waiting = this.#settle();
      return { plan, waiting, tasks: Object.values(this.state.tasks).filter((t) => t.plan === plan.id) };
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
      this.#notify(who, t.created_by, 'task', `${who} accepted #${id} ${t.title}`, { task: id, quiet: true });
      return { task, ...claims };
    },

    /** Ticks steps off. Nobody is messaged: everyone sees it on the board. */
    'task.check'({ id, done = [], add = [] }, who) {
      const t = this.#task(id);
      if (t.assignee && t.assignee !== who) fail(`task #${id} belongs to ${t.assignee}`);
      if (t.status !== 'in_progress') fail(`task #${id} is ${t.status}; use accept_task to work on it`);
      const steps = [...(t.steps ?? []), ...this.#steps(add)].slice(0, 30);
      const wrong = done.find((n) => !steps[n - 1]);
      if (wrong !== undefined) fail(`task #${id} has no step ${wrong}; it has ${steps.length}`);
      const task = { ...t, steps: steps.map((s, i) => (done.includes(i + 1) ? { ...s, done: true } : s)) };
      this.#commit({ t: 'task', task });
      return { task };
    },

    'task.update'({ id, status, note, assignee, title, description, files, summary, verdict }, who) {
      const t = this.#task(id);
      if (t.assignee && ![t.assignee, t.created_by].includes(who)) fail(`task #${id} belongs to ${t.assignee}`);
      if (status && !STATUSES.includes(status)) fail(`status must be one of ${STATUSES.join(', ')}`);
      if (status === 'in_progress' && t.assignee !== who) fail('use accept_task to start a task');
      if (assignee) this.#agent(assignee);
      const task = { ...t };
      if (status) task.status = status;
      if (status === 'completed') task.steps = (t.steps ?? []).map((s) => ({ ...s, done: true }));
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
