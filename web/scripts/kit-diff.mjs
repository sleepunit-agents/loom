#!/usr/bin/env node
// Measures the bricks' kit against what it was and against shadcn's own components, from the gallery's kit sheet
// (src/boards/gallery/kit.tsx; build it first with `npm --prefix web run gallery:build`).
//
//   node web/scripts/kit-diff.mjs <out dir> [--dist <built gallery>] [--scale 2] [--scheme dark,light]
//                                 [--piece action,field] [--parts yes]
//
// Each piece of the kit is drawn three ways with the same props: `before` (plain elements under the kit's class
// names), `now` (the kit) and `stock` (shadcn's component as shadcn ships it), at the side and primary widths, at
// rest and in each state a still can hold (hover, focus-visible, pressed or open). Into <out dir>:
//   <piece>/<scheme>.png     one sheet: a line a drawing, in five columns:
//                            before | the kit now | what differs between them | stock shadcn | what differs from before
//   <piece>/report.json      for each drawing, the pixels that differ (any at all, and those a person would see)
//   <piece>/parts/<scheme>/<drawing>.<before|now|stock|now-diff|stock-diff>.png   with --parts yes
//   report.md                every piece's worst drawing, as a table
// A pixel "differs" when any channel does; it is "seen" when a channel differs by more than 24 of 255 (a moved edge,
// a changed colour), which leaves out the rounding of an antialiased curve. The report also says the most any channel
// differs by.
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const args = process.argv.slice(2);
const flag = (name, otherwise) => { const at = args.indexOf('--' + name); return at < 0 ? otherwise : args.splice(at, 2)[1]; };
const here = path.dirname(new URL(import.meta.url).pathname);
const dist = path.resolve(flag('dist', path.join(here, '../../dist/gallery')));
const scale = Number(flag('scale', '2'));
const schemes = flag('scheme', 'dark,light').split(',');
const wanted = flag('piece', '').split(',').filter(Boolean);
const parts = flag('parts', 'no') === 'yes';
const out = path.resolve(args[0] || '');
if (!args[0]) { console.error('usage: kit-diff.mjs <out dir> [--dist dir] [--scale n] [--scheme dark,light] [--piece a,b] [--parts yes]'); process.exit(2); }
if (!existsSync(path.join(dist, 'gallery.html'))) { console.error(`No built gallery in ${dist}. Run: npm --prefix web run gallery:build`); process.exit(2); }

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const server = createServer(async (request, response) => {
  const file = path.join(dist, decodeURIComponent(new URL(request.url, 'http://x').pathname));
  if (!file.startsWith(dist)) { response.writeHead(403).end(); return; }
  try { const body = await readFile(file); response.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' }).end(body); }
  catch { response.writeHead(404).end(); }
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}/gallery.html`;

const require = createRequire(path.join(here, '../../package.json'));
const { chromium } = require('playwright-core');
const { PNG } = require('pngjs');

const SEEN = 24;
/** Two pictures on one canvas as large as the larger: how many pixels differ, how many a person would see, and a
 * picture of where (the first picture, faded, with what differs in magenta, and what is only seen-as-noise in amber). */
function compare(one, two) {
  const a = PNG.sync.read(one), b = PNG.sync.read(two);
  const width = Math.max(a.width, b.width), height = Math.max(a.height, b.height);
  const diff = new PNG({ width, height });
  let differing = 0, seen = 0, most = 0;
  const at = (png, x, y) => (x < png.width && y < png.height ? (y * png.width + x) * 4 : -1);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = at(a, x, y), j = at(b, x, y), o = (y * width + x) * 4;
    let delta = 255;
    if (i >= 0 && j >= 0) delta = Math.max(Math.abs(a.data[i] - b.data[j]), Math.abs(a.data[i + 1] - b.data[j + 1]), Math.abs(a.data[i + 2] - b.data[j + 2]), Math.abs(a.data[i + 3] - b.data[j + 3]));
    if (delta > 0) differing++;
    if (i >= 0 && j >= 0 && delta > most) most = delta;
    if (delta > SEEN) seen++;
    const grey = i >= 0 ? Math.round((a.data[i] + a.data[i + 1] + a.data[i + 2]) / 3) : 128, faded = Math.round(128 + (grey - 128) * 0.25);
    const ink = delta > SEEN ? [255, 0, 200] : delta > 0 ? [255, 170, 0] : [faded, faded, faded];
    diff.data[o] = ink[0]; diff.data[o + 1] = ink[1]; diff.data[o + 2] = ink[2]; diff.data[o + 3] = 255;
  }
  const total = width * height;
  return { differing, seen, most, total, percent: +(100 * differing / total).toFixed(3), seenPercent: +(100 * seen / total).toFixed(3), sameSize: a.width === b.width && a.height === b.height, image: PNG.sync.write(diff) };
}
const uri = (png) => 'data:image/png;base64,' + png.toString('base64');

const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const summary = [];
try {
  const probe = await browser.newPage();
  await probe.goto(`${base}?kit`, { waitUntil: 'networkidle' });
  const all = await probe.locator('[data-kit-piece]').evaluateAll((sections) => sections.map((s) => s.getAttribute('data-kit-piece')));
  await probe.close();
  const unknown = wanted.filter((piece) => !all.includes(piece));
  if (unknown.length) { console.error(`No such piece: ${unknown.join(', ')}. The kit sheet has: ${all.join(', ')}`); process.exitCode = 2; }
  for (const piece of wanted.length ? wanted.filter((p) => all.includes(p)) : all) {
    const report = {};
    await mkdir(path.join(out, piece), { recursive: true });
    for (const scheme of schemes) {
      const context = await browser.newContext({ viewport: { width: 2300, height: 1200 }, deviceScaleFactor: scale, colorScheme: scheme, reducedMotion: 'reduce' });
      const page = await context.newPage();
      page.on('pageerror', (error) => console.error(`[${piece} ${scheme}] page error: ${error.message}`));
      await page.goto(`${base}?scheme=${scheme}&kit=${piece}`, { waitUntil: 'networkidle' });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(500);
      // Every drawing starts on a whole pixel, so the same control drawn twice is rasterized the same way twice.
      await page.evaluate(() => { for (const row of document.querySelectorAll('.kit-shot')) { const top = row.getBoundingClientRect().top + scrollY; row.style.paddingTop = (Math.ceil(top) - top) + 'px'; } });
      const rows = [];
      for (const shot of await page.locator('figure[data-impl="before"]').evaluateAll((figures) => figures.map((f) => f.getAttribute('data-kit-shot')))) {
        const taken = {};
        for (const impl of ['before', 'now', 'stock']) {
          const figure = page.locator(`figure[data-kit-shot="${shot}"][data-impl="${impl}"]`), box = figure.locator('.kit-box');
          const todo = JSON.parse((await figure.getAttribute('data-do')) || 'null');
          if (todo) {
            // The control of these words, by its text or its name; or the first thing the selector finds.
            const target = todo.css ? box.locator(todo.css).first()
              : box.locator('button, [role="radio"], [role="option"], a, summary').filter({ has: page.locator(`xpath=self::*[normalize-space(.)=${JSON.stringify(todo.text)} or @aria-label=${JSON.stringify(todo.text)}]`) }).first();
            if (!(await target.count())) console.error(`[${piece} ${scheme}] ${shot} ${impl}: nothing to ${todo.act} (${todo.text ?? todo.css})`);
            else if (todo.act === 'hover') await target.hover();
            // A keyboard's focus, so the ring a keyboard user sees is drawn (:focus-visible).
            else if (todo.act === 'focus') { await page.keyboard.press('Shift'); await target.focus(); }
            else { await target.click(); await page.mouse.move(0, 0); }
            await page.waitForTimeout(320);
          }
          taken[impl] = await box.screenshot();
          // What floats over the page (a Select's list) holds the page's pointer until it is closed.
          if (todo?.act === 'click') await page.keyboard.press('Escape');
          if (todo) { await page.mouse.move(0, 0); await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur()); }
        }
        const now = compare(taken.before, taken.now), stock = compare(taken.before, taken.stock);
        const numbers = ({ image, ...rest }) => rest;
        report[`${scheme}/${shot}`] = { now: numbers(now), stock: numbers(stock) };
        rows.push({ shot, taken, now, stock });
        if (parts) {
          const dir = path.join(out, piece, 'parts', scheme);
          await mkdir(dir, { recursive: true });
          for (const [name, png] of [['before', taken.before], ['now', taken.now], ['stock', taken.stock], ['now-diff', now.image], ['stock-diff', stock.image]]) await writeFile(path.join(dir, `${shot}.${name}.png`), png);
        }
      }
      // The sheet is laid out by the browser, so its words are set in type like any page's.
      const sheet = await context.newPage();
      const says = (d) => d.differing ? `${d.differing} px differ (${d.percent}%), ${d.seen} seen (${d.seenPercent}%), the most by ${d.most} of 255${d.sameSize ? '' : ', sizes differ'}` : 'the same, pixel for pixel';
      await sheet.setContent(`<!doctype html><meta charset="utf-8"><style>
        body { margin: 24px; font: 13px system-ui, sans-serif; background: ${scheme === 'dark' ? '#121314' : '#ebece8'}; color: ${scheme === 'dark' ? '#e3e4e0' : '#17181a'}; }
        h1 { font-size: 18px; margin: 0 0 4px; } p { margin: 0 0 18px; opacity: .7; }
        table { border-collapse: collapse; } td, th { padding: 6px 10px; vertical-align: top; text-align: left; font-weight: 400; }
        th { opacity: .7; } tr.shot > td { padding-top: 14px; font-weight: 600; } small { display: block; opacity: .7; font-weight: 400; }
        img { display: block; zoom: ${1 / scale}; }
      </style><h1>${piece} · ${scheme}</h1><p>Magenta: a pixel a person would see differ. Amber: a pixel that differs by a rounding.</p><table>
      <tr><th>before</th><th>the kit now</th><th>before → now</th><th>stock shadcn</th><th>before → stock</th></tr>
      ${rows.map((r) => `<tr class="shot"><td colspan="2">${r.shot}</td><td><small>${says(r.now)}</small></td><td></td><td><small>${says(r.stock)}</small></td></tr>
        <tr><td><img src="${uri(r.taken.before)}"></td><td><img src="${uri(r.taken.now)}"></td><td><img src="${uri(r.now.image)}"></td><td><img src="${uri(r.taken.stock)}"></td><td><img src="${uri(r.stock.image)}"></td></tr>`).join('')}
      </table>`);
      await sheet.screenshot({ path: path.join(out, piece, scheme + '.png'), fullPage: true });
      await context.close();
    }
    await writeFile(path.join(out, piece, 'report.json'), JSON.stringify(report, null, 1));
    const worst = (which, key) => Object.entries(report).reduce((most, [name, r]) => (r[which][key] > most[1] ? [name, r[which][key]] : most), ['', -1]);
    const drawings = Object.keys(report).length, moved = Object.values(report).filter((r) => r.now.differing > 0).length;
    summary.push({ piece, drawings, moved, nowWorst: worst('now', 'percent'), nowSeen: worst('now', 'seenPercent'), stockWorst: worst('stock', 'percent') });
    console.log(`${piece}: ${drawings} drawings; before → now: ${moved} moved, worst ${worst('now', 'percent')[1]}% (${worst('now', 'percent')[0] || 'none'}); before → stock: worst ${worst('stock', 'percent')[1]}%`);
  }
} finally { await browser.close(); server.close(); }
await writeFile(path.join(out, 'report.md'), ['| piece | drawings | moved (before → now) | worst, any pixel | worst, seen | stock shadcn: worst |', '|---|---|---|---|---|---|',
  ...summary.map((s) => `| ${s.piece} | ${s.drawings} | ${s.moved} | ${s.nowWorst[1]}% ${s.nowWorst[0]} | ${s.nowSeen[1]}% | ${s.stockWorst[1]}% |`)].join('\n') + '\n');
console.log(`sheets in ${out}`);
