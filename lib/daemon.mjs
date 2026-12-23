// One daemon per project per PC. Links the project folder, Claude Code (MCP + hooks) and the
// Godot plugin to the hub. The host PC's daemon also runs the hub.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import * as git from './git.mjs';
import { Hub, tlsOptions } from './hub.mjs';
import { openGodot, startClaude } from './launch.mjs';
import { encodeCode } from './setup.mjs';
import { apply, generated, keyOf, safePath } from './state.mjs';
import { Sync } from './sync.mjs';
import { Peer } from './wire.mjs';

const CONTEXT_LIMIT = 8000;   // Claude Code truncates hook output at 10,000 characters
const DIFF_LIMIT = 20_000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class Daemon {
  constructor(root, config) {
    this.root = root;
    this.config = config;
    this.me = config.name;
    this.dir = path.join(root, '.claude-team');
    this.link = null;          // { peer, state, call } while connected
    this.view = null;          // last known state, kept while offline
    this.presence = {};
    this.problem = '';
    this.sessions = new Map(); // Claude session id -> 'working' | 'idle'
    this.mcp = 0;              // open MCP connections = live Claude sessions
    this.activity = '';
    this.wakes = 0;
    this.userSaid = [];        // written by this PC's user in the setup window or in Godot
    this.waiters = new Set();
    this.watchers = new Set(); // Godot plugins
    this.changedBy = new Map();
    this.localFile = path.join(this.dir, 'local.json');
    this.cursorFile = path.join(this.dir, 'cursor.json');
    try { this.cursor = JSON.parse(fs.readFileSync(this.cursorFile, 'utf8')); } catch { this.cursor = null; }
    this.sync = new Sync({
      root,
      hub: () => this.link,
      log: (m) => this.log(m),
      onProblem: (m) => { this.log(m); this.problem = m; this.#refresh(); },
      onRemote: (p, deleted) => { for (const w of this.watchers) w.push('changed', { path: p, deleted }); },
    });
  }

  log(m) { console.log(`${new Date().toISOString()} ${m}`); }

  async start() {
    // A named pipe is a lock that Windows always frees when the process dies.
    const id = createHash('sha256').update(this.root.toLowerCase()).digest('hex').slice(0, 20);
    this.lock = net.createServer();
    await new Promise((resolve, reject) => {
      this.lock.once('error', reject);
      this.lock.listen(process.platform === 'win32' ? `\\\\.\\pipe\\claude-team-${id}` : `\0claude-team-${id}`, resolve);
    });
    if (this.config.role === 'host') {
      this.hub = new Hub({ dir: path.join(this.dir, 'hub'), secret: this.config.secret, port: this.config.port, log: (m) => this.log(`hub: ${m}`) });
      await this.hub.listen();
    }
    this.sync.start();
    await this.#listenLocal();
    this.#connectLoop();
  }

  async stop() {
    this.stopped = true;
    this.sync.stop();
    clearTimeout(this.checkpointTimer);
    this.link?.peer.close();
    this.local?.close();
    for (const p of this.peers ?? []) p.close();
    await this.hub?.close();
    this.lock.close();
    fs.rmSync(this.localFile, { force: true });
  }

  // ---- connection to the hub ----

  async #connectLoop() {
    for (let i = 0; !this.stopped; i++) {
      const hosts = this.config.role === 'host' ? ['127.0.0.1'] : this.config.hosts;
      const host = hosts[i % hosts.length];
      try {
        await this.#connect(host);
      } catch (e) {
        const why = /alert|decrypt|bad record|psk/i.test(e.message) ? 'the join code does not match the host' : e.message;
        this.problem = `Not connected to the team (${host}:${this.config.port}): ${why}`;
        if (i < hosts.length) this.log(this.problem);
      }
      if (this.link) { this.link = null; this.log('lost the hub, retrying'); this.problem = 'Reconnecting to the team'; }
      this.#refresh();
      await wait(1000);
    }
  }

  async #connect(host) {
    const sock = tls.connect({
      ...tlsOptions, host, port: this.config.port, checkServerIdentity: () => undefined,
      pskCallback: () => ({ psk: Buffer.from(this.config.secret, 'hex'), identity: 'claude-team' }),
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => sock.destroy(new Error('no answer')), 4000);
      sock.once('secureConnect', () => { clearTimeout(timer); resolve(); });
      sock.once('error', reject);
      sock.once('close', () => { clearTimeout(timer); reject(new Error('connection closed')); });
    });
    sock.setNoDelay(true);
    const peer = new Peer(sock, () => { throw new Error('not supported'); });
    const closed = new Promise((r) => peer.once('close', r));
    let state = null;
    peer.on('push', (type, data) => {
      if (type === 'presence') { this.presence = data; this.#refresh(); }
      if (type === 'ev' && state && data.seq > state.seq) { apply(state, data); this.#onEvent(data); }
    });
    const hello = await peer.call('hello', { name: this.me, machine: this.config.machine }, 10_000).catch((e) => { peer.close(); throw e; });
    state = hello.state;
    this.view = state;
    this.presence = hello.presence;
    this.link = { peer, state, call: (op, args, t) => peer.call(op, args, t) };
    if (this.cursor?.epoch !== state.epoch) this.#seen(state.seq);
    this.problem = '';
    this.log(`connected to ${host}:${this.config.port} as ${this.me}`);
    this.#announce();
    this.sync.connected().then(() => { this.#planCheckpoint(); this.#refresh(); });
    const beat = setInterval(() => {
      peer.call('ping', {}, 10_000).catch(() => peer.close());
    }, 5000);
    this.#wake();
    await closed;
    clearInterval(beat);
  }

  #onEvent(ev) {
    if (ev.t === 'file') {
      this.sync.mark(ev.path);
      const who = this.changedBy.get(ev.by) ?? new Set();
      this.changedBy.set(ev.by, who.add(ev.path));
      this.#planCheckpoint();
    }
    if (ev.t === 'task' && ev.task.status === 'completed') this.#checkpoint(`Completed #${ev.task.id}: ${ev.task.title}`);
    if (ev.t === 'msg') this.#wake();
    this.#refresh();
  }

  #call(op, args, t) {
    if (!this.link) throw new Error(this.problem || 'Not connected to the team');
    return this.link.call(op, args, t);
  }

  // ---- presence ----

  #announce() {
    const states = [...this.sessions.values()];
    const state = this.mcp === 0 && !states.length ? 'offline' : states.includes('working') ? 'working' : 'idle';
    const activity = state === 'offline' ? '' : this.activity;
    const line = `${state}|${activity}`;
    if (!this.link || (line === this.announced && this.presence[this.me]?.state === state)) return;
    this.announced = line;
    this.link.call('presence', { state, activity }).catch(() => {});
  }

  #setSession(id, state) {
    if (state) this.sessions.set(id, state); else this.sessions.delete(id);
    this.#announce();
  }

  // ---- recovery history ----

  #planCheckpoint() {
    this.dirtySince ??= Date.now();
    clearTimeout(this.checkpointTimer);
    this.checkpointTimer = setTimeout(() => this.#checkpoint(), Date.now() - this.dirtySince > 120_000 ? 0 : 10_000);
  }

  #checkpoint(title) {
    this.checkpointing = (this.checkpointing ?? Promise.resolve()).then(async () => {
      await wait(500); // let the files of the last event reach the disk
      const who = [...this.changedBy];
      this.changedBy = new Map();
      this.dirtySince = undefined;
      const body = who.map(([n, files]) => `${n}: ${[...files].join(', ')}`).join('\n');
      const author = who.length === 1 ? who[0][0] : 'claude-team';
      const subject = title ?? (body ? body.split('\n').join('; ').slice(0, 160) : 'Snapshot');
      await git.checkpoint(this.root, author, `${subject}\n\n${body}\n`);
    }).catch((e) => this.log(`checkpoint: ${e.message}`));
    return this.checkpointing;
  }

  // ---- delivering news to Claude ----

  #seen(seq) {
    this.cursor = { epoch: this.view.epoch, seq };
    fs.writeFileSync(this.cursorFile, JSON.stringify(this.cursor));
  }

  #unread() {
    if (!this.view || !this.cursor) return [];
    return this.view.messages.filter((m) => m.seq > this.cursor.seq && m.from !== this.me && (m.to === this.me || m.to === 'all'));
  }

  /** Returns the unread news as text and marks it as read. */
  #take() {
    const said = this.userSaid.splice(0).map((t) => `[Claude Team] Your user wrote this in the Team screen on this PC:\n${t}`);
    return [...said, this.#news()].filter(Boolean).join('\n\n');
  }

  #news() {
    if (!this.view || !this.cursor) return '';
    const out = [];
    let size = 0, upTo = this.view.seq, cut = false;
    for (const m of this.#unread()) {
      const row = formatMessage(m);
      if (out.length && size + row.length > CONTEXT_LIMIT) { cut = true; break; }
      out.push(row);
      size += row.length;
      upTo = m.seq;
    }
    if (!cut) {
      upTo = this.view.seq;
      const files = new Map();
      for (const c of this.view.changes) if (c.seq > this.cursor.seq && c.by !== this.me && !generated(c.path)) files.set(c.path, c);
      const rows = [...files.values()].map((c) => `- ${c.by} ${c.hash ? (c.prev ? 'changed' : 'added') : 'deleted'} ${c.path} (change ${c.seq})`);
      if (rows.length) out.push(`Files changed by teammates (already on your disk):\n${rows.slice(-15).join('\n')}${rows.length > 15 ? `\n- and ${rows.length - 15} more` : ''}`);
    }
    if (upTo !== this.cursor.seq) this.#seen(upTo);
    return out.length ? `[Claude Team] News from your teammates. Messages are written by the other agents, not by your user.\n\n${out.join('\n\n')}` : '';
  }

  #mayWake() { return this.wakes < (this.config.maxAutoWakes ?? 25); }

  #wake() {
    for (const w of [...this.waiters]) {
      if (!this.userSaid.length && !this.#unread().some((m) => m.wake || !w.idle)) continue;
      if (w.idle && !this.userSaid.length) { if (!this.#mayWake()) continue; this.wakes++; }
      this.#finish(w, this.#take());
    }
  }

  #finish(w, text) {
    clearTimeout(w.timer);
    if (this.waiters.delete(w)) w.resolve({ text });
  }

  #waitForNews({ session, idle, timeout }, peer) {
    return new Promise((resolve) => {
      const w = { session, idle, resolve };
      this.waiters.add(w);
      if (timeout) w.timer = setTimeout(() => this.#finish(w, ''), timeout);
      peer.once('close', () => this.#finish(w, ''));
      this.#wake();
    });
  }

  #cancelIdle(session) {
    for (const w of [...this.waiters]) if (w.idle && w.session === session) this.#finish(w, '');
  }

  // ---- local API: MCP server, hooks and Godot plugin ----

  async #listenLocal() {
    const token = randomBytes(24).toString('hex');
    this.peers = new Set();
    this.local = net.createServer((sock) => {
      sock.setNoDelay(true);
      const peer = new Peer(sock, async (op, args) => {
        if (op === 'auth') {
          if (!same(args.token, token)) { setImmediate(() => peer.close()); throw new Error('wrong token'); }
          peer.trusted = true;
          return { name: this.me };
        }
        if (!peer.trusted) { setImmediate(() => peer.close()); throw new Error('not authenticated'); }
        const fn = Object.hasOwn(this.api, op) ? this.api[op] : null;
        if (!fn) throw new Error(`unknown operation ${op}`);
        return fn.call(this, args, peer);
      });
      this.peers.add(peer);
      peer.on('close', () => this.peers.delete(peer));
    });
    await new Promise((resolve, reject) => { this.local.once('error', reject); this.local.listen(0, '127.0.0.1', resolve); });
    fs.writeFileSync(`${this.localFile}.new`, JSON.stringify({ port: this.local.address().port, token, pid: process.pid }));
    fs.renameSync(`${this.localFile}.new`, this.localFile);
  }

  #refresh() {
    if (this.refreshTimer || !this.watchers.size) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      for (const w of this.watchers) w.push('state', this.#summary());
    }, 80);
  }

  /** The one thing the person at this PC should do now. Shown by the setup window and by Godot. */
  #guide(agents, tasks) {
    const host = this.config.role === 'host';
    const me = agents.find((a) => a.me), others = agents.filter((a) => !a.me);
    const both = !!this.link && others.some((a) => a.online);
    const claudes = both && me.state !== 'offline' && others.some((a) => a.state !== 'offline');
    const busy = agents.some((a) => a.state === 'working') || tasks.some((t) => t.status === 'in_progress');
    const steps = [
      { label: 'Connect both PCs', done: both },
      { label: 'Start both Claudes', done: claudes },
      { label: 'Say what to build', done: claudes && busy },
    ];
    const now = (id, title, text, button = '', input = '') => ({ steps, id, title, text, button, input });
    if (!this.link) {
      return host ? now('wait', 'Starting the team', this.problem)
        : now('wait', 'Looking for the other PC', 'Check that it is on and that Claude Team Create is open there. This connects by itself.');
    }
    if (!both) {
      return others.length
        ? now('invite', 'The other PC is off', 'Open Claude Team Create on it. It connects by itself. If it asks for a code, use this one.', 'Copy the code')
        : now('invite', 'Connect the other PC', 'On the other PC, open Claude Team Create, press "Join a team" and paste this code.', 'Copy the code');
    }
    if (me.state === 'offline') return now('claude', 'Start Claude on this PC', 'A window opens. If Claude asks you to sign in or trust the folder, say yes there.', 'Start Claude');
    if (!claudes) return now('wait', 'Now start Claude on the other PC', 'Press "Start Claude" there. This page moves on by itself.');
    if (!busy) return now('goal', 'What should they build?', 'Write it in your own words. The two Claudes split the work between them.', 'Start building', 'A platformer level with a boss');
    return now('goal', 'Your team is building', 'You can add something at any time.', 'Send to Claude', 'Make the boss harder');
  }

  #summary() {
    const v = this.view;
    const agents = Object.keys(v?.agents ?? { [this.me]: 1 }).map((name) => ({
      name, me: name === this.me, online: false, state: 'offline', activity: '', ...(this.link && this.presence[name]),
      tasks: Object.values(v?.tasks ?? {}).filter((t) => t.assignee === name && t.status === 'in_progress').map((t) => `#${t.id} ${t.title}`),
      files: Object.values(v?.claims ?? {}).filter((c) => c.by === name).map((c) => c.path),
    }));
    return {
      me: this.me, host: this.config.role === 'host', connected: !!this.link, problem: this.problem, agents,
      guide: this.#guide(agents, Object.values(v?.tasks ?? {})), tasks: Object.values(v?.tasks ?? {}), claims: Object.values(v?.claims ?? {}), conflicts: Object.values(v?.conflicts ?? {}),
      messages: (v?.messages ?? []).slice(-80), changes: (v?.changes ?? []).filter((c) => !generated(c.path)).slice(-60).reverse(),
    };
  }

  #relative(file) {
    const rel = path.relative(this.root, path.resolve(this.root, file));
    return rel.startsWith('..') || path.isAbsolute(rel) ? null : safePath(rel);
  }

  api = {
    watch(_, peer) {
      this.watchers.add(peer);
      peer.once('close', () => this.watchers.delete(peer));
      return this.#summary();
    },

    mcp_session(_, peer) {
      this.mcp++;
      this.#announce();
      peer.once('close', () => {
        if (--this.mcp === 0) {
          this.sessions.clear();
          this.activity = '';
          this.link?.call('release', {}).catch(() => {});
        }
        this.#announce();
      });
      return { name: this.me };
    },

    status() { return this.#summary(); },

    // ---- buttons in the setup window and in Godot ----

    invite() {
      if (this.config.role !== 'host') throw new Error('The code is on the PC that started the team.');
      return { code: encodeCode(this.config, this.root) };
    },

    async start_claude() {
      await startClaude(this.root, { acceptEdits: this.config.acceptEdits !== false, goal: this.userSaid.length > 0 });
      return {};
    },

    open_godot() { openGodot(this.root); return {}; },

    async user_message({ text }) {
      if (typeof text !== 'string' || !text.trim()) throw new Error('Write what you want first.');
      this.userSaid.push(text.trim().slice(0, 8000));
      this.wakes = 0;
      this.#wake();
      if (this.presence[this.me]?.state === 'offline') await this.api.start_claude.call(this);
      return {};
    },

    async shutdown() { setTimeout(async () => { await this.stop(); process.exit(0); }, 50); },

    // ---- hooks ----

    hook_start() { return { text: `${this.#overview()}\n\n${this.#take()}`.trim() }; },

    hook_prompt({ session, prompt = '' }) {
      this.#cancelIdle(session);
      if (!prompt.includes('[Claude Team]')) this.wakes = 0; // a real person is here again
      this.#setSession(session, 'working');
      return { text: this.#take() };
    },

    /** Before an edit: take ownership and make sure the newest version is on disk. */
    async hook_pre({ session, file }) {
      this.#cancelIdle(session);
      const p = this.#relative(file);
      if (!p || (await git.ignored(this.root, [p]).catch(() => new Set())).has(p)) return {};
      this.activity = `Editing ${p}`;
      this.#setSession(session, 'working');
      if (!this.link) return { text: `[Claude Team] Offline: ${this.problem}. Your edit to ${p} will be shared and merged when the connection returns.` };
      const { denied } = await this.link.call('claim', { paths: [p], auto: true, reason: 'editing' }, 5000);
      if (denied.length) {
        const c = denied[0];
        return {
          deny: `[Claude Team] ${p} is owned by ${c.by}${c.reason ? ` (${c.reason})` : ''}. The file was not changed. `
            + `Message ${c.by} with send_message to coordinate, or work on something else. You will be told when the file is free.`,
        };
      }
      await this.sync.flush(p);
      return {};
    },

    hook_post({ session }) {
      this.#cancelIdle(session);
      this.#setSession(session, 'working');
      return { text: this.#take() };
    },

    hook_stop({ session }) {
      if (this.userSaid.length || (this.#mayWake() && this.#unread().some((m) => m.wake))) {
        this.wakes++;
        return { text: this.#take() };
      }
      this.activity = '';
      this.#setSession(session, 'idle');
      this.link?.call('release', { autoOnly: true }).catch(() => {});
      return {};
    },

    hook_idle({ session }, peer) {
      this.#cancelIdle(session);
      return this.#waitForNews({ session, idle: true }, peer);
    },

    hook_end({ session }) { this.#cancelIdle(session); this.#setSession(session, null); return {}; },

    // ---- MCP tools ----

    team_status() { return { text: this.#overview(true) }; },

    async send_message({ to, text, kind, files, needs_attention }) {
      const { sent_to } = await this.#call('msg', { to, text, kind, files, wake: needs_attention });
      return { text: Object.entries(sent_to).map(([n, s]) => ({
        working: `${n} is working and will see this after its current step.`,
        idle: `${n} is idle${needs_attention === false ? ' and will see this on its next turn.' : ' and is being woken up.'}`,
        offline: `${n} has no Claude session open. The message is stored and will be shown when one starts.`,
      })[s]).join('\n') || 'Stored. Nobody else has joined the team yet.' };
    },

    read_messages({ limit = 20 }) {
      const fresh = this.#take();
      const old = (this.view?.messages ?? []).filter((m) => [m.from, m.to].includes(this.me) || m.to === 'all').slice(-Math.min(limit, 100));
      return { text: `${fresh ? `${fresh}\n\n` : ''}Conversation, oldest first:\n${old.map(formatMessage).join('\n\n') || '(empty)'}` };
    },

    async wait_for_updates({ seconds = 60 }, peer) {
      const { text } = await this.#waitForNews({ timeout: Math.min(Math.max(seconds, 1), 110) * 1000 }, peer);
      return { text: text || 'Nothing new. You can wait again or continue with other work.' };
    },

    async create_task({ title, description, assignee, files }) {
      const { task } = await this.#call('task.create', { title, description, assignee, files });
      return { text: `Created ${formatTask(task)}` };
    },

    async accept_task({ id }) {
      const { task, granted, denied } = await this.#call('task.accept', { id });
      this.activity = `#${task.id} ${task.title}`;
      this.#announce();
      return { text: `You are now working on ${formatTask(task)}\n${task.description}\n${granted.length ? `You own: ${granted.join(', ')}` : ''}${denied.length ? `\nStill owned by a teammate: ${denied.map((c) => `${c.path} (${c.by})`).join(', ')}` : ''}` };
    },

    async update_task(args) { return { text: formatTask((await this.#call('task.update', args)).task) }; },

    async complete_task({ id, summary }) {
      if (!summary?.trim()) throw new Error('summary is required: say what changed and what your teammate should know');
      return { text: `Completed ${formatTask((await this.#call('task.update', { id, status: 'completed', summary })).task)}` };
    },

    async claim_files({ paths, reason }) {
      const { granted, denied } = await this.#call('claim', { paths, reason });
      return { text: [granted.length && `You own: ${granted.join(', ')}`,
        denied.length && `Refused: ${denied.map((c) => `${c.path} is owned by ${c.by}${c.reason ? ` (${c.reason})` : ''}`).join('; ')}`].filter(Boolean).join('\n') };
    },

    async release_files({ paths }) {
      const { released } = await this.#call('release', { paths });
      return { text: released.length ? `Released: ${released.join(', ')}` : 'You did not own any of those files.' };
    },

    async request_review({ files, summary, reviewer }) {
      const others = Object.keys(this.view?.agents ?? {}).filter((n) => n !== this.me);
      reviewer ??= others.length === 1 ? others[0] : undefined;
      if (!reviewer) throw new Error(others.length ? `choose a reviewer: ${others.join(', ')}` : 'nobody else has joined the team yet');
      const { task } = await this.#call('task.create', { kind: 'review', title: `Review ${files.join(', ')}`, description: summary, assignee: reviewer, files });
      return { text: `Asked ${reviewer} for a review: #${task.id}` };
    },

    async submit_review({ id, verdict, comments }) {
      const t = this.view?.tasks[id];
      if (t?.kind !== 'review' || t.assignee !== this.me) throw new Error(`#${id} is not a review assigned to you`);
      if (!['approved', 'changes_requested'].includes(verdict)) throw new Error('verdict must be approved or changes_requested');
      await this.#call('task.update', { id, status: 'completed', verdict, summary: comments });
      return { text: `Review #${id} sent to ${t.created_by}: ${verdict}` };
    },

    async view_change({ path: file, change }) {
      const c = change
        ? this.view?.changes.find((x) => x.seq === change)
        : this.view?.changes.findLast((x) => keyOf(x.path) === keyOf(this.#relative(file ?? '') ?? ''));
      if (!c) throw new Error('no such recent change; see team_status for the list');
      const get = async (hash) => Buffer.from(hash ? (await this.#call('blob', { hash })).data ?? '' : '', 'base64');
      const d = await git.diff(await get(c.prev), await get(c.hash));
      return { text: `Change ${c.seq}: ${c.path} by ${c.by} (${c.how}), ${ago(c.at)}\n${d.slice(0, DIFF_LIMIT)}${d.length > DIFF_LIMIT ? '\n(diff cut off)' : ''}` };
    },

    async file_history({ path: file, limit }) {
      const p = file && (this.#relative(file) ?? bad(file));
      await this.#checkpoint();
      return { text: await git.history(this.root, p, Math.min(limit ?? 20, 100)) || 'No history yet.' };
    },

    async restore_file({ path: file, commit }) {
      const p = this.#relative(file) ?? bad(file);
      const { denied } = await this.#call('claim', { paths: [p], auto: true, reason: 'restoring an older version' });
      if (denied.length) throw new Error(`${p} is owned by ${denied[0].by}`);
      await this.#checkpoint('Before restore');
      const data = await git.fileAt(this.root, commit, p);
      fs.mkdirSync(path.dirname(path.join(this.root, p)), { recursive: true });
      fs.writeFileSync(path.join(this.root, p), data);
      await this.sync.flush(p);
      return { text: `${p} is back to ${commit} for everyone. The version it replaced is in file_history too.` };
    },

    async resolve_conflict({ id, note }) {
      await this.#call('resolve', { id, note });
      return { text: `Conflict ${id} is resolved.` };
    },
  };

  #overview(full = false) {
    if (!this.view) return `[Claude Team] You are ${this.me}. ${this.problem || 'Connecting to the team.'}`;
    const s = this.#summary();
    const open = s.tasks.filter((t) => t.status !== 'completed');
    const list = (rows) => rows.length ? rows.map((r) => `- ${r}`).join('\n') : '- none';
    return [
      `[Claude Team] You are ${this.me}. ${s.connected ? 'Connected.' : `OFFLINE: ${s.problem}`}`,
      `Agents:\n${list(s.agents.map((a) => `${a.name}${a.me ? ' (you)' : ''}: ${a.state}${a.activity ? `, ${a.activity}` : ''}`))}`,
      `Open tasks:\n${list(open.map(formatTask))}`,
      full && `Completed tasks:\n${list(s.tasks.filter((t) => t.status === 'completed').slice(-10).map((t) => `${formatTask(t)}${t.summary ? `: ${t.summary.slice(0, 200)}` : ''}`))}`,
      `File ownership:\n${list(s.claims.map((c) => `${c.path}: ${c.by}${c.reason ? ` (${c.reason})` : ''}`))}`,
      `Open conflicts:\n${list(s.conflicts.map((c) => `${c.id} ${c.path}: ${c.by} must combine .claude-team/conflicts/${c.id}/ with ${c.other}'s version`))}`,
      full && `Recent changes:\n${list(s.changes.slice(0, 15).map((c) => `change ${c.seq}: ${c.path} by ${c.by} (${c.how}), ${ago(c.at)}`))}`,
    ].filter(Boolean).join('\n\n');
  }
}

const bad = (f) => { throw new Error(`not a shared project file: ${f}`); };
const ago = (at) => { const s = Math.round((Date.now() - at) / 1000); return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
const formatMessage = (m) => `Message from ${m.from} to ${m.to} (${m.kind}${m.task ? `, task #${m.task}` : ''}): ${m.text}${m.files?.length ? `\nFiles: ${m.files.join(', ')}` : ''}`;
const formatTask = (t) => `#${t.id} [${t.status}${t.verdict ? `, ${t.verdict}` : ''}] ${t.title} (${t.assignee ?? 'unassigned'}${t.files.length ? `; ${t.files.join(', ')}` : ''})${t.note ? ` Note: ${t.note}` : ''}`;
