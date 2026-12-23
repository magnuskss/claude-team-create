// Draws the pictures of the city for Godot's Team screen with the code of the setup window: node art/city.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const file = (p) => new URL(`../${p}`, import.meta.url);
const scene = /<script id="scene">([^]*?)<\/script>/.exec(fs.readFileSync(file('app/index.html'), 'utf8'))[1];
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'city-'));
fs.writeFileSync(path.join(temp, 'page.html'), `<body><script>${scene}
const W = 960, H = 110, city = buildCity(W, H, H, W - 152), out = {};
const save = (name, w, h, draw) => { const [c, g] = sheet(w, h); draw(g, pen(g)); out[name] = c.toDataURL().split(',')[1]; };
save('back', W, H, (g, px) => {
  g.drawImage(city.sky, 0, 0);
  for (const [x, y, size] of city.stars) px(size > 0.8 ? '#fff4d3' : '#8f8ac8', x, y);
  for (const l of [city.cloud, city.far.c, city.mid.c]) g.drawImage(l, 0, 0);
  px('#2a2659', 0, H - 21, W, 2); px('#3b3673', 0, H - 21, W);
  for (let x = 0; x < W; x += 40) { px('#2a2659', x, H - 19, 3, 60); px('#2a2659', x - 2, H - 19, 7, 2); }
});
save('front', W, H, (g, px) => {
  const { x, y } = city.board; g.drawImage(city.near.c, 0, 0); stamp(px, PAD, x + 5, y + 3, '#ff7db0', '#7fe6ff');
  g.globalAlpha = 0.14; px('#ff5f9e', x - 5, y - 5, 36, 24); px('#ff5f9e', x - 2, y - 2, 30, 18);
});
save('train', TRAIN, 11, (g, px) => drawTrain(px, 0, 0));
document.body.textContent = JSON.stringify(out);
</script>`);
const edge = ['C:/Program Files (x86)', 'C:/Program Files'].map((d) => `${d}/Microsoft/Edge/Application/msedge.exe`).find((f) => fs.existsSync(f));
const html = execFileSync(edge, ['--headless=new', '--disable-gpu', `--user-data-dir=${path.join(temp, 'edge')}`, '--dump-dom', path.join(temp, 'page.html')], { encoding: 'utf8', maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] });
for (const [name, data] of Object.entries(JSON.parse(/\{.*\}/s.exec(html)[0]))) fs.writeFileSync(file(`addons/claude_team/art/${name}.png`), Buffer.from(data, 'base64'));
fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
