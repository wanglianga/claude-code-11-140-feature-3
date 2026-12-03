// End-to-end browser smoke test for the Voxel Tunnel Studio.
//
// Usage:
//   1. npm run build && npm run preview   (serves http://127.0.0.1:8080)
//   2. npm i -D playwright && npx playwright install chromium
//   3. node scripts/browser-smoke.mjs
//
// In this offline workspace Playwright was installed into /tmp/pwtest; the
// script falls back to that path. It drives the real built app: WebGL boot,
// canvas click add, undo/redo, section raster, IndexedDB persistence across
// reload, and the in-app 128 benchmark run. Screenshots land in verification/.

import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const shotDir = join(root, 'verification');
mkdirSync(shotDir, { recursive: true });

let chromium;
try {
  ({ chromium } = await import('playwright'));
} catch {
  ({ chromium } = await import('/tmp/pwtest/node_modules/playwright/index.mjs'));
}

const BASE = process.env.SMOKE_BASE || 'http://127.0.0.1:8080';
const errors = [];
const consoleErrors = [];
const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond, extra });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) process.exitCode = 1;
}

const HEADLESS_SHELL = '/tmp/chs/chrome-linux/headless_shell';
const FULL_CHROME = '/home/node/.cache/ms-playwright/chromium-1148/chrome-linux/chrome';
const executablePath = existsSync(HEADLESS_SHELL)
  ? HEADLESS_SHELL
  : existsSync(FULL_CHROME)
    ? FULL_CHROME
    : undefined;
const browser = await chromium.launch({
  headless: true,
  executablePath,
  args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--disable-dev-shm-usage', '--disable-background-networking'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') {
    const text = m.text();
    if (/favicon|Failed to load resource.*404/.test(text)) return;
    consoleErrors.push(text);
  }
});

try {
  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForSelector('.viewport-canvas', { timeout: 10000 });
  await page.waitForTimeout(1200); // let the first frames render

  const title = await page.textContent('.brand-title');
  check('app shell renders', title?.includes('体素隧道工坊'), title ?? '');

  const glVersion = await page.evaluate(() => {
    const c = document.querySelector('.viewport-canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    return gl ? gl.getParameter(gl.VERSION) : null;
  });
  check('WebGL context active', typeof glVersion === 'string' && /WebGL/.test(glVersion ?? ''), glVersion ?? 'null');

  await page.screenshot({ path: join(shotDir, '01-initial-tunnel.png') });

  // ---- click the centre of the 3D view: default tool is addCell ----
  const canvas = page.locator('.viewport-canvas').first();
  const box = await canvas.boundingBox();
  check('canvas has layout size', !!box && box.width > 400 && box.height > 400, JSON.stringify(box));
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(500);

  const hudText = await page.locator('.viewport-hud').textContent();
  check('click produces pick HUD', /格 \([-\d, ]+\)/.test(hudText ?? ''), hudText?.replace(/\s+/g, ' ').slice(0, 160));

  const historyTab = page.locator('.right-tabs .rtab', { hasText: '历史' });
  await historyTab.click();
  await page.waitForTimeout(200);
  const historyItems = page.locator('.history-item');
  const histCount = await historyItems.count();
  check('one atomic add entry in history', histCount === 1, `items=${histCount}`);
  const firstLabel = await page.locator('.history-item .history-label').first().textContent();
  check('entry is 单格添加', (firstLabel ?? '').includes('单格添加'), firstLabel ?? '');
  await page.screenshot({ path: join(shotDir, '02-history-add.png') });

  // ---- undo / redo restores materials and selection ----
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  check('Ctrl+Z empties past history', (await page.locator('.history-item').count()) === 0);
  const undoDisabled = await page.locator('.history-actions .action-btn').first().isDisabled();
  check('undo button disabled at bottom', undoDisabled);
  await page.keyboard.press('Control+Shift+Z');
  await page.waitForTimeout(300);
  check('Ctrl+Shift+Z restores entry', (await page.locator('.history-item').count()) === 1);

  // ---- section canvas shows real materials ----
  await page.locator('.right-tabs .rtab', { hasText: '逐层截面' }).click();
  await page.waitForTimeout(800);
  const section = await page.evaluate(() => {
    const c = document.querySelector('.section-canvas');
    if (!c) return null;
    const ctx = c.getContext('2d');
    if (!ctx) return { error: 'no 2d ctx' };
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let colored = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 40 || data[i + 1] > 50 || data[i + 2] > 70) colored++;
    }
    return { w: c.width, h: c.height, colored };
  });
  check('section raster has real material pixels', !!section && section.colored > 2000, JSON.stringify(section));
  await page.screenshot({ path: join(shotDir, '03-section.png') });

  // Hover the section and read the coordinate readout.
  const secBox = await page.locator('.section-canvas').boundingBox();
  if (secBox) {
    await page.mouse.move(secBox.x + secBox.width * 0.5, secBox.y + secBox.height * 0.5);
    await page.waitForTimeout(200);
    const readout = await page.locator('.section-readout').textContent();
    check('section hover readout shows coordinate/material', /\(-?\d+, -?\d+, -?\d+\)/.test(readout ?? ''), readout ?? '');
  }

  // ---- IndexedDB persisted the edited project ----
  await page.waitForTimeout(900); // debounced autosave (450ms)
  const idb = await page.evaluate(async () => {
    const last = localStorage.getItem('voxel-tunnel-studio:lastOpenId');
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('voxel-tunnel-studio-db');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const docs = await new Promise((resolve, reject) => {
      const t = db.transaction('projects', 'readonly');
      const rq = t.objectStore('projects').getAll();
      rq.onsuccess = () => resolve(rq.result);
      rq.onerror = () => reject(rq.error);
    });
    const cur = docs.find((d) => d.id === last);
    return {
      last,
      docCount: docs.length,
      name: cur?.name,
      size: cur?.domain?.size,
      checksum: cur?.checksum,
      materials: cur?.materials?.length,
      hasRoot: !!cur?.volume?.root,
    };
  });
  check('IndexedDB has the current project', !!idb.last && idb.docCount >= 1 && idb.size === 128 && idb.materials === 12, JSON.stringify(idb));
  check('persisted doc carries checksum + octree root', typeof idb.checksum === 'number' && idb.hasRoot, `checksum=${idb.checksum}`);

  // ---- reload: refresh recovery, then verify occupied count = sample + 1 ----
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('.viewport-canvas', { timeout: 10000 });
  await page.waitForTimeout(1200);
  const restoredName = await page.locator('.statusbar .name-chip').textContent();
  check('reload restores tunnel project', (restoredName ?? '').includes('隧道示范'), restoredName ?? '');

  await page.locator('.right-tabs .rtab', { hasText: '结构 / 代价' }).click();
  await page.waitForTimeout(300);
  const occupiedText = await page
    .locator('.stat-item', { hasText: '占用格（非空）' })
    .locator('.stat-value')
    .textContent();
  check(
    'reopened volume cell count matches sample+one add (360486)',
    occupiedText?.replace(/[,\s]/g, '') === '360486',
    occupiedText ?? '',
  );
  await page.screenshot({ path: join(shotDir, '04-reloaded-stats.png') });

  // ---- in-app 128 benchmark ----
  await page.locator('.right-tabs .rtab', { hasText: '逐层截面' }).click();
  const sampleMenu = page.locator('.top-actions .menu').nth(1);
  await sampleMenu.locator('.top-btn').click();
  await page.waitForTimeout(150);
  await page.locator('.menu-item', { hasText: '性能基准' }).click();
  await page.waitForSelector('.bench-report', { timeout: 120000 });
  await page.waitForTimeout(500);
  const reportText = await page.locator('.bench-report').textContent();
  check('benchmark report rendered', (reportText ?? '').includes('128') && (reportText ?? '').includes('checksum'), (reportText ?? '').slice(0, 120));
  check('benchmark includes box phase faces 24576', (reportText ?? '').includes('faces=24576'));
  check('benchmark records boundary stroke OOB', /oob=[1-9]/.test(reportText ?? ''));
  await page.screenshot({ path: join(shotDir, '05-benchmark.png') });
  await page.locator('.modal-close').first().click();
  await page.waitForTimeout(300);

  // ---- project manager opens against IndexedDB ----
  await page.getByRole('button', { name: '工程库' }).click();
  await page.waitForTimeout(600);
  const projectItems = await page.locator('.project-item').count();
  check('project library lists IndexedDB projects', projectItems >= 2, `items=${projectItems}`);
  await page.locator('.modal-close').first().click();
} catch (e) {
  errors.push(`smoke exception: ${e && e.stack ? e.stack : String(e)}`);
  process.exitCode = 1;
} finally {
  await page.screenshot({ path: join(shotDir, '06-final.png') }).catch(() => undefined);
  await browser.close();
}

console.log('\n---- browser console errors (filtered) ----');
for (const c of consoleErrors.slice(0, 20)) console.log('CONSOLE:', c.slice(0, 300));
console.log('\n---- page errors ----');
for (const e of errors) console.log(e);

const failed = results.filter((r) => !r.ok);
console.log(`\nSMOKE ${failed.length === 0 && errors.length === 0 ? 'OK' : 'FAILED'}: ${results.length - failed.length}/${results.length} checks passed, ${errors.length} page errors`);
if (failed.length || errors.length) process.exit(1);
