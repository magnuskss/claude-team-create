// Draws the app's own pixel font and writes it as a TrueType file: node art/font.mjs
// Ten pixels to the em, so sizes 10, 20, 30... stay sharp. Capitals are 7 high, small letters 5.
import fs from 'node:fs';

const tall = { // 7 rows, standing on the baseline
  A: '.###. #...# #...# ##### #...# #...# #...#', B: '####. #...# #...# ####. #...# #...# ####.', C: '.###. #...# #.... #.... #.... #...# .###.',
  D: '####. #...# #...# #...# #...# #...# ####.', E: '##### #.... #.... ####. #.... #.... #####', F: '##### #.... #.... ####. #.... #.... #....',
  G: '.###. #...# #.... #.### #...# #...# .###.', H: '#...# #...# #...# ##### #...# #...# #...#', I: '### .#. .#. .#. .#. .#. ###',
  J: '..### ....# ....# ....# #...# #...# .###.', K: '#...# #..#. #.#.. ##... #.#.. #..#. #...#', L: '#.... #.... #.... #.... #.... #.... #####',
  M: '#...# ##.## #.#.# #.#.# #...# #...# #...#', N: '#...# ##..# #.#.# #.#.# #..## #...# #...#', O: '.###. #...# #...# #...# #...# #...# .###.',
  P: '####. #...# #...# ####. #.... #.... #....', Q: '.###. #...# #...# #...# #.#.# #..#. .##.#', R: '####. #...# #...# ####. #.#.. #..#. #...#',
  S: '.#### #.... #.... .###. ....# ....# ####.', T: '##### ..#.. ..#.. ..#.. ..#.. ..#.. ..#..', U: '#...# #...# #...# #...# #...# #...# .###.',
  V: '#...# #...# #...# #...# #...# .#.#. ..#..', W: '#...# #...# #...# #.#.# #.#.# ##.## #...#', X: '#...# #...# .#.#. ..#.. .#.#. #...# #...#',
  Y: '#...# #...# .#.#. ..#.. ..#.. ..#.. ..#..', Z: '##### ....# ...#. ..#.. .#... #.... #####',
  0: '.###. #...# #..## #.#.# ##..# #...# .###.', 1: '.#. ##. .#. .#. .#. .#. ###', 2: '.###. #...# ....# ...#. ..#.. .#... #####',
  3: '####. ....# ....# .###. ....# ....# ####.', 4: '#..#. #..#. #..#. ##### ...#. ...#. ...#.', 5: '##### #.... ####. ....# ....# #...# .###.',
  6: '.###. #.... #.... ####. #...# #...# .###.', 7: '##### ....# ...#. ...#. ..#.. ..#.. ..#..', 8: '.###. #...# #...# .###. #...# #...# .###.', 9: '.###. #...# #...# .#### ....# ....# .###.',
  b: '#... #... ###. #..# #..# #..# ###.', d: '...# ...# .### #..# #..# #..# .###', f: '.## #.. ### #.. #.. #.. #..', h: '#... #... ###. #..# #..# #..# #..#',
  i: '# . # # # # #', k: '#... #... #..# #.#. ##.. #.#. #..#', l: '#. #. #. #. #. #. .#', t: '#.. #.. ### #.. #.. #.. .##',
  '!': '# # # # # . #', '?': '.###. #...# ....# ...#. ..#.. ..... ..#..', '"': '#.# #.# ... ... ... ... ...', "'": '# # . . . . .', '\u2019': '.# #. .. .. .. .. ..',
  '#': '.#.#. .#.#. ##### .#.#. ##### .#.#. .#.#.', $: '..#.. .#### #.#.. .###. ..#.# ####. ..#..', '%': '##..# ##..# ...#. ..#.. .#... #..## #..##', '&': '.##.. #..#. #..#. .##.. #.#.# #..#. .##.#',
  '(': '.# #. #. #. #. #. .#', ')': '#. .# .# .# .# .# #.', '*': '... #.# .#. #.# ... ... ...', '+': '..... ..#.. ..#.. ##### ..#.. ..#.. .....', '-': '... ... ... ### ... ... ...',
  '.': '. . . . . . #', '/': '...# ...# ..#. ..#. .#.. .#.. #...', ':': '. . # . . . #', '<': '...# ..#. .#.. #... .#.. ..#. ...#', '=': '.... .... #### .... #### .... ....', '>': '#... .#.. ..#. ...# ..#. .#.. #...',
  '@': '.###. #...# #.### #.#.# #.### #.... .####', '[': '## #. #. #. #. #. ##', '\\': '#... #... .#.. .#.. ..#. ..#. ...#', ']': '## .# .# .# .# .# ##', '^': '.#. #.# ... ... ... ... ...', _: '.... .... .... .... .... .... ####',
  '`': '#. .# .. .. .. .. ..', '{': '.## .#. .#. #.. .#. .#. .##', '|': '# # # # # # #', '}': '##. .#. .#. ..# .#. .#. ##.', '~': '..... ..... .#..# #.#.# #..#. ..... .....',
  '\u2713': '....... ......# .....#. #...#.. .#.#... ..#.... .......', '\u2026': '..... ..... ..... ..... ..... ..... #.#.#', '\u00c5': '..#.. ..... .###. #...# ##### #...# #...#', '\u00e5': '.##. .... .##. ...# .### #..# .###',
  '\u00c6': '.#### #.#.. #.#.. ##### #.#.. #.#.. #.###', '\u00d8': '.###. #..## #.#.# #.#.# #.#.# ##..# .###.',
};
const low = { // 5 rows
  a: '.##. ...# .### #..# .###', c: '.### #... #... #... .###', e: '.##. #..# #### #... .###', m: '##.#. #.#.# #.#.# #.#.# #.#.#', n: '###. #..# #..# #..# #..#', o: '.##. #..# #..# #..# .##.',
  r: '#.# ##. #.. #.. #..', s: '.### #... .##. ...# ###.', u: '#..# #..# #..# #..# .###', v: '#...# #...# #...# .#.#. ..#..', w: '#...# #.#.# #.#.# #.#.# .#.#.', x: '#..# #..# .##. #..# #..#', z: '#### ...# .##. #... ####',
  '\u00e6': '##.#. ..#.# .#### #.#.. .#.##', '\u00f8': '.### #.## ##.# ##.# ###.',
};
const deep = { // 7 rows, the last two below the baseline
  g: '.### #..# #..# #..# .### ...# .##.', j: '.# .# .# .# .# .# #.', p: '###. #..# #..# #..# ###. #... #...', q: '.### #..# #..# #..# .### ...# ...#', y: '#..# #..# #..# #..# .### ...# .##.',
  ',': '.. .. .. .. .# .# #.', ';': '.# .. .. .. .# .# #.',
};
const U = 100, glyphs = [{ code: 0, width: 5, rects: [[0, 0, 4, 7]] }, { code: 32, width: 3, rects: [] }];
const add = (set, top) => {
  for (const [ch, art] of Object.entries(set)) {
    const rows = art.split(' ');
    if (new Set(rows.map((r) => r.length)).size !== 1) throw new Error(`uneven glyph ${ch}`);
    const rects = [];
    rows.forEach((r, y) => { for (const m of r.matchAll(/#+/g)) rects.push([m.index, top - y - 1, m[0].length, 1]); });
    if (ch === 'j') rects.push([1, 6, 1, 1]);
    glyphs.push({ code: ch.codePointAt(0), width: rows[0].length + 1, rects });
  }
};
add(tall, 7); add(low, 5); add(deep, 5);
glyphs.push({ code: 0xa0, width: 3, rects: [] });
const [none, ...rest] = glyphs;
const all = [none, ...rest.sort((a, b) => a.code - b.code)];

const u16 = (...v) => { const b = Buffer.alloc(v.length * 2); v.forEach((x, i) => b.writeUInt16BE(x & 0xffff, i * 2)); return b; };
const u32 = (...v) => { const b = Buffer.alloc(v.length * 4); v.forEach((x, i) => b.writeUInt32BE(x >>> 0, i * 4)); return b; };
const pad = (b) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);

const outlines = all.map(({ rects }) => {
  if (!rects.length) return Buffer.alloc(0);
  const pts = rects.flatMap(([x, y, w, h]) => [[x, y], [x, y + h], [x + w, y + h], [x + w, y]].map(([a, b]) => [a * U, b * U]));
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]), delta = (v) => v.map((n, i) => n - (v[i - 1] ?? 0));
  return pad(Buffer.concat([u16(rects.length, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)), u16(...rects.map((_, i) => i * 4 + 3)), u16(0), Buffer.alloc(pts.length, 1), u16(...delta(xs)), u16(...delta(ys))]));
});
let at = 0;
const loca = [0, ...outlines.map((o) => (at += o.length))];
const codes = all.map((g, i) => [g.code, i]).slice(1), wide = Math.max(...all.map((g) => g.width)) * U;
const segs = [...codes.map(([c, i]) => [c, c, i - c]), [0xffff, 0xffff, 1]], n = segs.length, pow = 2 ** Math.floor(Math.log2(n));
const cmap4 = Buffer.concat([u16(n * 2, pow * 2, Math.log2(pow), (n - pow) * 2), u16(...segs.map((s) => s[1])), u16(0), u16(...segs.map((s) => s[0])), u16(...segs.map((s) => s[2])), u16(...segs.map(() => 0))]);
const names = [[1, 'Team Pixel'], [2, 'Regular'], [3, 'Team Pixel 1'], [4, 'Team Pixel'], [6, 'TeamPixel']].map(([id, s]) => [id, Buffer.from(s, 'utf16le').swap16()]);
let off = 0;
const tables = {
  'OS/2': Buffer.concat([u16(4, 500, 400, 5, 0, 300, 300, 0, 0, 300, 300, 0, 350, 100, 300, 0), Buffer.alloc(10), u32(1, 0, 0, 0), Buffer.from('TEAM'), u16(0x40, 32, 0x2713, 800, -200, 0, 800, 200), u32(1, 0), u16(500, 700, 0, 32, 1)]),
  cmap: Buffer.concat([u16(0, 1, 3, 1), u32(12), u16(4, cmap4.length + 6, 0), cmap4]),
  glyf: Buffer.concat(outlines),
  head: Buffer.concat([u32(0x10000, 0x10000, 0, 0x5f0f3cf5), u16(3, 1000), Buffer.alloc(16), u16(0, -200, wide, 800, 0, 10, 2, 1, 0)]),
  hhea: Buffer.concat([u16(1, 0, 800, -200, 0, wide, 0, 0, wide, 1, 0, 0, 0, 0, 0, 0, 0), u16(all.length)]),
  hmtx: u16(...all.flatMap((g) => [g.width * U, g.rects.length ? Math.min(...g.rects.map((r) => r[0])) * U : 0])),
  loca: u32(...loca),
  maxp: Buffer.concat([u32(0x10000), u16(all.length, Math.max(...all.map((g) => g.rects.length)) * 4, Math.max(...all.map((g) => g.rects.length)), 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0)]),
  name: Buffer.concat([u16(0, names.length, 6 + 12 * names.length), ...names.map(([id, b]) => { const r = u16(3, 1, 0x409, id, b.length, off); off += b.length; return r; }), ...names.map((x) => x[1])]),
  post: Buffer.concat([u32(0x30000, 0), u16(-100, 100), u32(0, 0, 0, 0, 0)]),
};
const sum = (b) => { let s = 0; b = pad(b); for (let i = 0; i < b.length; i += 4) s = (s + b.readUInt32BE(i)) >>> 0; return s; };
const list = Object.entries(tables), p2 = 2 ** Math.floor(Math.log2(list.length));
let place = 12 + 16 * list.length;
const dir = [u32(0x10000), u16(list.length, p2 * 16, Math.log2(p2), (list.length - p2) * 16)];
for (const [tag, b] of list) { dir.push(Buffer.from(tag), u32(sum(b), place, b.length)); place += pad(b).length; }
const file = Buffer.concat([...dir, ...list.map(([, b]) => pad(b))]);
file.writeUInt32BE((0xb1b0afba - sum(file)) >>> 0, file.indexOf(tables.head) + 8);
fs.mkdirSync(new URL('../addons/claude_team/art/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('../addons/claude_team/art/pixel.ttf', import.meta.url), file);
console.log(`${all.length} glyphs, ${file.length} bytes`);
