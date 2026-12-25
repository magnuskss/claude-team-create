// Keeps one project folder equal to the hub.
//
// For every file three hashes matter: disk (what is here), base (the last version this PC and the
// hub agreed on, or that the hub has safely stored) and hub (the current shared version).
// reconcile() only looks at those three, so live edits, restarts and offline work take the same path.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ignored, listFiles } from './git.mjs';
import { MAX_FILE, keyOf, safePath, sha } from './state.mjs';
import { delta, patch } from './wire.mjs';

const SETTLE = 60;          // ms to let an editor finish writing before reading
const RESCAN = 20_000;      // safety net for file events Windows drops
const PARALLEL = 24;         // over the internet, waiting for answers costs more than sending
const KEEP = 32 << 20;       // memory for recent versions, so a change can travel as a difference
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export class Sync {
  #marks = new Map();   // key -> { p, at }, waiting until nobody writes to it any more
  #coming = new Set();  // teammates' files being written
  #recent = new Map();  // hash -> content, oldest first
  #kept = 0;
  #whole = false;       // the hub is an older version that only takes whole files
  #busy = new Map();    // key -> promise
  #stats = new Map();   // key -> "mtime:size" seen by the last reconcile
  #timer; #saveTimer; #scanning; #scanAgain = false;

  /** hub(): { state, call } while connected, otherwise null. */
  constructor({ root, hub, onRemote = () => {}, onProblem = () => {}, log = () => {} }) {
    Object.assign(this, { root, hub, onRemote, onProblem, log });
    this.dir = path.join(root, '.claude-team');
    this.file = path.join(this.dir, 'base.json');
    this.base = { epoch: null, seq: 0, files: {} };
    try { this.base = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { /* first run */ }
  }

  start() {
    this.watcher = fs.watch(this.root, { recursive: true }, (_, name) => {
      if (!name) return void this.scan();
      const p = safePath(name);
      if (p) this.mark(p);
    });
    this.watcher.on('error', (e) => { this.log(`file watcher: ${e.message}`); });
    this.rescan = setInterval(() => this.scan(), RESCAN);
  }

  stop() {
    this.watcher?.close();
    clearInterval(this.rescan);
    clearTimeout(this.#timer);
    this.#save();
    this.stopped = true;
  }

  /** Call right after connecting, with the hub's fresh state. */
  connected() {
    const { epoch, seq } = this.hub().state;
    // A different or rolled-back hub knows nothing about our base versions. Forgetting them turns
    // a silent revert into a visible conflict.
    if (this.base.epoch !== epoch || this.base.seq > seq) this.base = { epoch, seq: 0, files: {} };
    this.#stats.clear();
    this.#whole = false;
    return this.scan();
  }

  mark(p) {
    this.#marks.set(keyOf(p), { p, at: Date.now() });
    this.#timer ??= setTimeout(() => this.#pump(), SETTLE);
  }

  /** The hub has a new version. body is its content or the difference, if it came along. */
  arrive({ path: p, hash, prev, body }) {
    if (body) {
      try {
        const data = Buffer.from(body.data, 'base64'), old = this.#recent.get(prev);
        if (body.head === undefined) this.#remember(hash, data); else if (old) this.#remember(hash, patch(old, { ...body, data }));
      } catch { /* the whole file is fetched instead */ }
    }
    if (this.#marks.has(keyOf(p))) return;
    const run = this.#run(keyOf(p), p).finally(() => this.#coming.delete(run));
    this.#coming.add(run);
  }

  /** Waits a moment for the files that are on their way in. */
  arrived() { return Promise.race([Promise.all(this.#coming), wait(2000)]); }

  /** Waits until everything noticed so far is shared and written, but never longer than ms. */
  async settle(ms = 3000) {
    const end = wait(ms).then(() => true);
    await Promise.race([end, this.#pump(true)]);
    for (let late = false; this.#busy.size && !late;) late = await Promise.race([end, Promise.all([...this.#busy.values()]).then(() => false)]);
  }

  #remember(hash, data) {
    if (data.length > KEEP / 4 || this.#recent.has(hash)) return;
    this.#recent.set(hash, data);
    this.#kept += data.length;
    for (const [h, d] of this.#recent) { if (this.#kept <= KEEP) break; this.#recent.delete(h); this.#kept -= d.length; }
  }

  /** Brings one file up to date now, and waits for it. */
  async flush(p) {
    const key = keyOf(p);
    this.#marks.delete(key);
    await this.#run(key, p);
  }

  async #pump(all = false) {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const hub = this.hub();
    if (!hub || this.stopped) return; // connected() rescans everything
    // Each file waits for itself, so one that changes all the time does not hold up the others.
    const batch = [...this.#marks].filter(([, m]) => all || Date.now() - m.at >= SETTLE - 2).map(([k, m]) => [k, m.p]);
    for (const [k] of batch) this.#marks.delete(k);
    if (this.#marks.size) this.#timer = setTimeout(() => this.#pump(), SETTLE / 2);
    const fresh = batch.filter(([k]) => !hub.state.files[k] && !this.base.files[k]).map(([, p]) => p);
    let skip;
    try { skip = await ignored(this.root, fresh); } catch (e) { return this.log(e.message); }
    let folders = false;
    for (const [k, p] of batch) {
      if (skip.has(p)) continue;
      if (fresh.includes(p)) {
        const st = await fsp.stat(path.join(this.root, p)).catch(() => null);
        if (!st?.isFile()) { folders = true; continue; } // a moved folder reports only itself
      }
      this.#run(k, p);
    }
    if (folders) this.scan();
  }

  /** Compares the whole project with the hub. */
  scan() {
    if (this.#scanning) { this.#scanAgain = true; return this.#scanning; }
    this.#scanning = this.#scan().catch((e) => this.log(`scan: ${e.message}`)).finally(() => {
      this.#scanning = null;
      if (this.#scanAgain && !this.stopped) { this.#scanAgain = false; this.scan(); }
    });
    return this.#scanning;
  }

  async #scan() {
    const hub = this.hub();
    if (!hub) return;
    const all = new Map();
    for (const f of [...Object.values(hub.state.files), ...Object.values(this.base.files)]) all.set(keyOf(f.path), f.path);
    for (const raw of await listFiles(this.root)) {
      const p = safePath(raw);
      if (p && !all.has(keyOf(p))) all.set(keyOf(p), p);
    }
    const todo = [...all];
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      for (let next; (next = todo.pop()) && !this.stopped;) {
        const [k, p] = next;
        const settled = (this.base.files[k]?.hash ?? null) === (hub.state.files[k]?.hash ?? null);
        if (!settled || (await this.#stamp(p)) !== this.#stats.get(k)) await this.#run(k, p);
      }
    }));
  }

  async #stamp(p) {
    const st = await fsp.stat(path.join(this.root, p)).catch(() => null);
    return st?.isFile() ? `${st.mtimeMs}:${st.size}` : 'none';
  }

  #run(key, p) {
    const prev = this.#busy.get(key) ?? Promise.resolve();
    const next = prev.then(() => this.#reconcile(key, p)).catch((e) => {
      if (!this.hub() || this.stopped) return; // offline: handled on reconnect
      this.log(`${p}: ${e.message}`);
      setTimeout(() => !this.stopped && this.mark(p), 1000);
    }).finally(() => { if (this.#busy.get(key) === next) this.#busy.delete(key); });
    this.#busy.set(key, next);
    return next;
  }

  async #read(p) {
    const full = this.#resolve(p);
    for (let i = 0; ; i++) {
      try {
        const st = await fsp.stat(full);
        if (!st.isFile()) return null;
        if (st.size > MAX_FILE) { this.onProblem(`${p} is larger than ${MAX_FILE / 1048576} MB and is not synchronized`); return 'too-big'; }
        const data = await fsp.readFile(full), after = await fsp.stat(full);
        if ((after.mtimeMs !== st.mtimeMs || after.size !== data.length) && i < 10) { await wait(20); continue; } // half written
        const hash = sha(data);
        this.#remember(hash, data);
        return { data, hash };
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
        if (i === 10) throw e;      // another program holds the file open
        await wait(50 * (i + 1));
      }
    }
  }

  /** Absolute path, refusing links that lead out of the project. */
  #resolve(p) {
    const full = path.join(this.root, p);
    let dir = path.dirname(full);
    while (!fs.existsSync(dir)) dir = path.dirname(dir);
    const real = fs.realpathSync.native; // one question to Windows instead of one per folder
    const rel = path.relative(real(this.root), real(dir));
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('the folder links outside the project');
    return full;
  }

  async #reconcile(key, seen) {
    for (let i = 0; i < 10; i++) {
      const hub = this.hub();
      if (!hub || this.stopped) return;
      const remote = hub.state.files[key]?.hash ?? null;
      const base = this.base.files[key]?.hash ?? null;
      const p = (remote && hub.state.files[key].path) || this.base.files[key]?.path || seen;
      const stamp = await this.#stamp(p);
      const disk = await this.#read(p);
      if (disk === 'too-big') return void this.#stats.set(key, stamp);
      const here = disk?.hash ?? null;

      if (here === remote) {
        this.#setBase(key, p, here);
        this.#stats.set(key, stamp);
        return;
      }
      if (here === base) { // only the other side changed
        const now = await this.#write(p, remote, here, hub);
        if (now) {
          this.#setBase(key, p, remote);
          this.onRemote(p, remote === null, disk?.data ?? null, now.data);
        }
        continue;
      }
      if (here === null) {
        if (!fs.existsSync(path.join(this.root, 'project.godot'))) {
          // The whole project vanished (unplugged drive, moved folder). Do not delete it for everyone.
          return void this.onProblem('project.godot is missing here, so deletions are not being shared');
        }
        const r = await hub.call('del', { path: p, base });
        if (r.kept) this.#setBase(key, p, null); // makes the next round restore it
        continue;
      }
      const r = await this.#put(hub, p, base, disk);
      if (r.conflict) {
        const copy = path.join(this.dir, 'conflicts', r.conflict, path.basename(p));
        fs.mkdirSync(path.dirname(copy), { recursive: true });
        fs.writeFileSync(copy, disk.data, { flush: true });
      }
      // The hub has stored exactly what we sent, so it is the new common ancestor: an untouched
      // file is replaced by the hub's version, a further edit is merged on top of it.
      if (r.conflict || r.superseded) this.#setBase(key, p, here);
    }
    this.mark(seen); // still changing; try again shortly
  }

  /** Sends what changed, or the whole file when that is not possible or not smaller. */
  async #put(hub, p, base, { data, hash }) {
    const old = this.#recent.get(base), d = !this.#whole && old && delta(old, data);
    if (d && d.data.length < data.length / 2) {
      try {
        const r = await hub.call('patch', { path: p, base, hash, head: d.head, tail: d.tail, data: d.data.toString('base64') }, 0);
        if (!r.again) return r;
      } catch (e) {
        if (!/unknown operation/.test(e.message)) throw e;
        this.#whole = true;
      }
    }
    return hub.call('put', { path: p, base, data: data.toString('base64') }, 0);
  }

  /** Replaces the file only if it still has the expected content. */
  async #write(p, hash, expected, hub) {
    let tmp, buf = null;
    if (hash !== null) {
      buf = this.#recent.get(hash) ?? Buffer.from((await hub.call('blob', { hash }, 0)).data ?? '', 'base64');
      if (sha(buf) !== hash) { this.#kept -= this.#recent.get(hash)?.length ?? 0; this.#recent.delete(hash); throw new Error('the hub sent no or damaged content'); }
      this.#remember(hash, buf);
      tmp = path.join(this.dir, 'tmp', `${hash.slice(0, 16)}-${Math.random().toString(36).slice(2)}`);
      await fsp.mkdir(path.dirname(tmp), { recursive: true });
      await fsp.writeFile(tmp, buf, { flush: true });
    }
    try {
      const full = this.#resolve(p);
      if (tmp) await fsp.mkdir(path.dirname(full), { recursive: true });
      for (let i = 0; ; i++) {
        // shortcut: a save landing in the microseconds between this check and the rename is lost
        // from disk; Windows has no compare-and-rename.
        const cur = await this.#read(p);
        if ((cur?.hash ?? null) !== expected) return false;
        try {
          if (tmp) fs.renameSync(tmp, full); else fs.rmSync(full);
          break;
        } catch (e) {
          if (i === 10) throw e;
          await wait(50 * (i + 1));
        }
      }
      if (!tmp) this.#pruneFolders(path.dirname(full));
      return { data: buf };
    } finally {
      if (tmp) await fsp.rm(tmp, { force: true });
    }
  }

  #pruneFolders(dir) {
    while (dir.length > this.root.length) {
      try { fs.rmdirSync(dir); } catch { return; } // not empty
      dir = path.dirname(dir);
    }
  }

  #setBase(key, p, hash) {
    if (hash === null) delete this.base.files[key];
    else this.base.files[key] = { path: p, hash };
    this.base.seq = this.hub()?.state.seq ?? this.base.seq;
    this.#saveTimer ??= setTimeout(() => this.#save(), 300);
  }

  #save() {
    clearTimeout(this.#saveTimer);
    this.#saveTimer = undefined;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(`${this.file}.new`, JSON.stringify(this.base), { flush: true });
    fs.renameSync(`${this.file}.new`, this.file);
  }
}
