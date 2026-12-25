// What a file offers to the rest of the game: its functions, signals, nodes and settings. Lets a
// Claude learn what changed, or how the game hangs together, without reading whole files again.
import fsp from 'node:fs/promises';
import path from 'node:path';

const cut = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}\u2026` : t);
const attr = (line, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(line)?.[1];
export const readable = (p) => /\.(gd|cs|tscn|tres)$|(^|\/)project\.godot$/i.test(p);

/** key -> { name, kind, text, line } */
export function outline(p, text) {
  const out = new Map(), add = (kind, name, words, line) => out.set(`${kind} ${name}`, { kind, name, text: cut(words.replace(/\s+/g, ' ').trim(), 140), line });
  const lines = text.slice(0, 2 << 20).split(/\r?\n/);
  if (/\.gd$/i.test(p)) {
    for (let i = 0; i < lines.length; i++) {
      const m = /^(?:@[\w.]+(?:\([^)]*\))?\s+)*(?:static\s+)?(class_name|extends|signal|func|const|enum|var|class)\s+([\w."/:]+)/.exec(lines[i]);
      if (!m || (m[2].startsWith('_') && m[1] !== 'extends')) continue; // names with _ are nobody else's business
      let words = lines[i];
      if (['func', 'signal', 'enum'].includes(m[1])) for (let k = i; k < i + 12 && lines[k + 1] !== undefined && (words.match(/[({]/g)?.length ?? 0) > (words.match(/[)}]/g)?.length ?? 0); k++) words += ` ${lines[k + 1].trim()}`;
      words = words.replace(/\s+#[^"']*$/, '');
      if (m[1] === 'func') words = words.replace(/^(.*?\)(?:\s*->\s*[\w.[\], ]+)?)\s*:.*$/, '$1');
      if (m[1] === 'var') words = words.replace(/\s*(?<!:)=.*$|:\s*$/, '');
      add(m[1], m[1] === 'extends' ? '' : m[2].replace(/:$/, ''), words, i + 1);
    }
  } else if (/\.cs$/i.test(p)) {
    lines.forEach((l, i) => { const m = /^\s*(?:\[[^\]]*\]\s*)*public\s+[^=;{]*?(\w+)\s*(?=[({;=]|$)/.exec(l); if (m) add('public', m[1], l.replace(/\s*[{;=].*$/, ''), i + 1); });
  } else if (/project\.godot$/i.test(p)) {
    let section = '';
    lines.forEach((l, i) => {
      const s = /^\[(.+)\]/.exec(l), m = /^([\w/.]+)=(.*)/.exec(l);
      if (s) section = s[1]; else if (m) add('setting', `${section}/${m[1]}`, `${section}/${m[1]}${section === 'input' ? '' : `=${m[2]}`}`, i + 1);
    });
  } else {
    lines.forEach((l, i) => {
      if (l.startsWith('[node ')) {
        const name = attr(l, 'name'), parent = attr(l, 'parent'), full = !parent || parent === '.' ? name : `${parent}/${name}`;
        add('node', full, `node ${full}${attr(l, 'type') ? ` (${attr(l, 'type')})` : ''}`, i + 1);
      } else if (l.startsWith('[connection ')) {
        const words = `${attr(l, 'from')}.${attr(l, 'signal')} calls ${attr(l, 'to')}.${attr(l, 'method')}()`;
        add('connection', words, words, i + 1);
      }
    });
  }
  return out;
}

/** What is new, different or gone between two outlines. */
export function compare(was, now) {
  const fresh = [...now].filter(([k]) => !was.has(k)).map(([, x]) => x), gone = [...was].filter(([k]) => !now.has(k)).map(([, x]) => x);
  const other = [...now].filter(([k, x]) => was.has(k) && was.get(k).text !== x.text).map(([k, x]) => ({ ...x, old: was.get(k).text }));
  const words = (list, f = (x) => x.text) => `${list.slice(0, 6).map(f).join('; ')}${list.length > 6 ? ` and ${list.length - 6} more` : ''}`;
  return {
    broken: [...gone, ...other].filter((x) => !['extends', 'connection'].includes(x.kind)),
    text: cut([fresh.length && `new: ${words(fresh)}`, other.length && `changed: ${words(other, (x) => `${x.old} is now ${x.text}`)}`, gone.length && `removed: ${words(gone)}`].filter(Boolean).join('. '), 700),
  };
}

const bare = (t) => t.replace(/^(@[\w.]+(\([^)]*\))?\s*|static\s+)+/, '').replace(/\s+/g, '');

/** Names the plan promised that are not in the code like that: ["boss.gd has no signal died(points: int)", ...]. */
export async function unkept(root, shared) {
  const out = [];
  for (const { file, name } of shared) {
    const want = [...outline(file, /\.tscn$/i.test(file) ? '' : name).values()][0] ?? (/^node \S/.test(name) ? { kind: 'node', name: name.replace(/^node\s+|\s*\(.*$/g, ''), text: name } : null);
    if (!want || !readable(file)) continue; // free words, only a Claude can judge those
    const text = await fsp.readFile(path.join(root, file), 'utf8').catch(() => null);
    const has = text === null ? null : outline(file, text).get(`${want.kind} ${want.name}`);
    if (text === null) out.push(`${file} does not exist, but the plan promises ${name} there`);
    else if (!has) out.push(`${file} has no ${name}`);
    else if (!bare(has.text).startsWith(bare(want.text))) out.push(`${file} has ${has.text}, but the plan says ${name}`);
  }
  return out;
}

/** Where other files still mention these names: ["hud.gd:12", ...]. */
export async function mentions(root, files, items, except) {
  const names = [...new Set(items.map((x) => (x.kind === 'setting' ? x.name.split('/').at(-1) : x.kind === 'node' ? x.name.split('/').at(-1) : x.name)))].filter((n) => /^\w{3,}$/.test(n)).slice(0, 12);
  if (!names.length) return [];
  const any = new RegExp(`(?<![\\w])(${names.join('|')})(?!\\w)`), own = new RegExp(`^\\s*(static )?(func|signal|var|const|class|enum) (${names.join('|')})\\b`), out = [];
  // shortcut: looks at 2000 files and words only, not at types; a real GDScript index if that ever says too much.
  for (const f of files.filter((x) => x !== except && readable(x)).slice(0, 2000)) {
    const text = await fsp.readFile(path.join(root, f), 'utf8').catch(() => '');
    if (text.length > 1 << 20 || !any.test(text)) continue;
    const at = text.split('\n').findIndex((l) => any.test(l) && !own.test(l) && !/^\s*#/.test(l));
    if (at >= 0) out.push({ path: f, line: at + 1 });
    if (out.length === 6) break;
  }
  return out;
}

/** The whole game in a few lines per file, with line numbers, so only the needed part has to be read. */
export async function map(root, files, limit = 9000) {
  const out = [];
  let size = 0, left = 0;
  for (const f of files.filter(readable).sort()) {
    const all = outline(f, await fsp.readFile(path.join(root, f), 'utf8').catch(() => ''));
    const rows = [...all.values()], row = `${f}${rows.length ? `\n${rows.slice(0, 40).map((x) => `  ${x.line} ${x.text}`).join('\n')}${rows.length > 40 ? `\n  and ${rows.length - 40} more` : ''}` : ''}`;
    if (size + row.length > limit && out.length) { left++; continue; }
    out.push(row);
    size += row.length;
  }
  return `${out.join('\n')}${left ? `\n(${left} more files. Give a folder or file as path to see them.)` : ''}` || 'No scripts or scenes there yet.';
}
