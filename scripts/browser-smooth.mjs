// End-to-end browser smoke for the independent smooth-surface draft.
//
// Usage:
//   1. npm run build && npm run preview   (http://127.0.0.1:8080)
//   2. node scripts/browser-smooth.mjs
//
// Drives the real built app through the smooth draft lifecycle: enable,
// extraction, four validation scenes, split viewport, normal sticks, section
// contour, OBJ export, and IndexedDB persistence (q + definition only) across
// a full reload. Screenshots land in verification/.

import { mkdirSync } from 'node:fs';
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

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--disable-dev-shm-usage', '--disable-background-networking'],
});
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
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
  await page.waitForTimeout(1200);

  // Open the smooth draft tab.
  await page.locator('.right-tabs .rtab', { hasText: '平滑曲面' }).click();
  await page.waitForSelector('.smooth-panel', { timeout: 5000 });
  await page.screenshot({ path: join(shotDir, '07-smooth-panel-off.png'), timeout: 90000 });

  // Enable the draft and wait for the ready status (extraction is chunked).
  await page.locator('.draft-enable input[type=checkbox]').check();
  await page.waitForSelector('.draft-status.status-ready', { timeout: 60000 });
  const readyText = await page.locator('.draft-status').textContent();
  check('draft extraction reaches ready', /三角面/.test(readyText ?? ''), readyText ?? '');
  const triCount = (readyText ?? '').match(/(\d[\d,]*)\s*三角面/)?.[1];
  check('mesh has triangles', !!triCount && Number(triCount.replace(/,/g, '')) > 0, triCount ?? '');

  // Diagnostics panel shows kernel MAC counts and resident data.
  const diagText = await page.locator('.smooth-panel').textContent();
  check('shows separable + direct MAC counts', /可分离乘加/.test(diagText) && /27 项核乘加/.test(diagText));
  check('shows resident intermediate bytes', /常驻 b\+f 内存/.test(diagText));
  // maxDiffVsDirect is rendered with toExponential(1) (0.0e+0 when identical).
  check('two build paths agree (exponential diff shown)', /最大差[\s\S]*?e[+-]\d+/i.test(diagText));
  await page.screenshot({ path: join(shotDir, '08-smooth-ready.png'), timeout: 90000 });

  // Run the four mandated validation scenes at the DEFAULT q=0.37 first, so
  // the diagonal stair stays a visible watertight shell.
  await page.locator('button.mini-btn.primary', { hasText: '四场景' }).click();
  await page.waitForSelector('.scene-item', { timeout: 120000 });
  await page.waitForFunction(() => document.querySelectorAll('.scene-item').length === 4, null, { timeout: 120000 });
  const scenes = await page.locator('.scene-item').evaluateAll((nodes) =>
    nodes.map((n) => ({
      label: n.querySelector('.scene-head b')?.textContent ?? '',
      meta: n.querySelector('.scene-meta')?.textContent ?? '',
      rejected: !!n.querySelector('.scene-tag.reject'),
    })),
  );
  check('four validation scenes ran without rejection', scenes.length === 4 && scenes.every((s) => !s.rejected), JSON.stringify(scenes.map((s) => s.label)));
  const stairs = scenes.find((s) => s.label.includes('斜阶梯'));
  check('diagonal stairs survive at q=0.37 and are watertight', /连通分量\s*1/.test(stairs?.meta ?? '') && /边界边\s*0/.test(stairs?.meta ?? ''), stairs?.meta ?? '');
  const twoBoxes = scenes.find((s) => s.label.includes('双分离盒'));
  check('two-boxes scene reports 3 components (split + merged)', /连通分量\s*3/.test(twoBoxes?.meta ?? ''), twoBoxes?.meta ?? '');
  const slab = scenes.find((s) => s.label.includes('薄片'));
  check('thin slab scene shows real volume change', /壳体积\s*[\d.]+/.test(slab?.meta ?? ''), slab?.meta ?? '');
  await page.screenshot({ path: join(shotDir, '10-validation-scenes.png'), timeout: 90000 });

  // Change q (use a non-1/64-multiple so no node lands exactly on the level).
  await page.locator('.q-slider').fill('0.42');
  await page.waitForSelector('.draft-status.status-ready', { timeout: 60000 });
  const qText0 = await page.locator('.draft-status').textContent();
  check('threshold change re-extracts at q=0.42', /q=0\.42/.test(qText0 ?? ''), qText0 ?? '');

  // Split viewport labels appear.
  await page.locator('.segmented .seg-btn', { hasText: '并排' }).click();
  await page.waitForSelector('.split-divider', { timeout: 5000 });
  check('split viewport renders both sides', await page.locator('.split-label').count() === 2);
  await page.screenshot({ path: join(shotDir, '09-split-viewport.png'), timeout: 90000 });

  // Normal sticks toggle.
  const normalToggle = page.locator('.smooth-panel label.check-row', { hasText: '三角面法向' }).locator('input');
  await normalToggle.check();
  check('normal debug toggle enabled', await normalToggle.isChecked());
  await page.waitForTimeout(400);

  // OBJ export with a real browser download and re-read header.
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 10000 }),
    page.locator('button.mini-btn.primary', { hasText: 'OBJ' }).click(),
  ]);
  const filename = download.suggestedFilename();
  check('OBJ file downloads with q/field version in name', /smooth-q0.42-fv\d+\.obj/.test(filename), filename);
  const objText = await download.path().then((p) => import('node:fs/promises').then((fs) => fs.readFile(p, 'utf8')));
  check('OBJ header pins q and field version', /^# q=0.42/m.test(objText) && /^# fieldVersion=\d+/m.test(objText));
  check('OBJ contains vertices and 1-indexed faces', /^v /m.test(objText) && /^f \d+ \d+ \d+/m.test(objText));

  // Section contour: open the section tab and confirm the contour toggle.
  await page.locator('.right-tabs .rtab', { hasText: '逐层截面' }).click();
  await page.waitForSelector('.section-canvas', { timeout: 10000 });
  await page.waitForTimeout(800);
  const contourLabel = page.locator('label.check-row', { hasText: 'f=q 截面交点' });
  check('section panel offers the f=q contour', await contourLabel.count() === 1);
  const contourText = await contourLabel.textContent();
  check('contour reports segments at the same q/field version', /q=0.42/.test(contourText ?? '') && /fv\d+/.test(contourText ?? ''), contourText ?? '');
  await page.screenshot({ path: join(shotDir, '11-section-contour.png'), timeout: 90000 });

  // Persistence: the definition (enabled + q) must survive reload, with no
  // triangles stored in IndexedDB.
  await page.waitForTimeout(800); // let autosave flush
  const idbBefore = await page.evaluate(async () => {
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
      q: cur?.smoothDraft?.q,
      enabled: cur?.smoothDraft?.enabled,
      hasKernel: cur?.smoothDraft?.kernel === 'product-1d-141214',
      hasTriangles: JSON.stringify(cur).includes('positions') || JSON.stringify(cur).includes('triangles'),
    };
  });
  check('IndexedDB stores the draft definition', idbBefore.q === 0.42 && idbBefore.enabled === true && idbBefore.hasKernel, JSON.stringify(idbBefore));
  check('persisted doc never stores approximated triangles', idbBefore.hasTriangles === false);

  // Software-GL reload can keep the load event waiting on heavy field/mesh
  // work; return at navigation commit and rely on selectors for readiness.
  try {
    await page.reload({ waitUntil: 'commit', timeout: 30000 });
  } catch (re) {
    // Navigation committed anyway; poll the DOM instead of failing the suite.
    console.log('reload wait timed out, continuing to poll DOM:', String(re).slice(0, 80));
  }
  await page.waitForSelector('.viewport-canvas', { timeout: 60000 });
  await page.waitForTimeout(1500);
  await page.locator('.right-tabs .rtab', { hasText: '平滑曲面' }).click();
  await page.waitForSelector('.draft-status.status-ready', { timeout: 120000 });
  const afterReload = await page.locator('.draft-status').textContent();
  check('draft recomputes after reload at the persisted q=0.42', /q=0\.42/.test(afterReload ?? ''), afterReload ?? '');
  const enabledAfter = await page.locator('.draft-enable input[type=checkbox]').isChecked();
  check('draft enabled state restored after reload', enabledAfter);
  await page.screenshot({ path: join(shotDir, '12-smooth-reloaded.png'), timeout: 90000 });
} catch (e) {
  errors.push(`smoke exception: ${e && e.stack ? e.stack : String(e)}`);
  process.exitCode = 1;
} finally {
  await page.screenshot({ path: join(shotDir, '12-smooth-final.png'), timeout: 90000 }).catch(() => undefined);
  await browser.close();
}

console.log('\n---- browser console errors (filtered) ----');
for (const c of consoleErrors.slice(0, 20)) console.log('CONSOLE:', c.slice(0, 300));
console.log('\n---- page errors ----');
for (const e of errors) console.log(e);

const failed = results.filter((r) => !r.ok);
console.log(`\nSMOOTH SMOKE ${failed.length === 0 && errors.length === 0 ? 'OK' : 'FAILED'}: ${results.length - failed.length}/${results.length} checks passed, ${errors.length} page errors`);
if (failed.length || errors.length) process.exit(1);
