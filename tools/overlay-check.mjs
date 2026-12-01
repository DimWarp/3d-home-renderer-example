/**
 * 验收：纹样层（§8.8 `overlayTexture*`）在**每一种**材质上都真的画得出来。
 *
 * 两个回归点（都出现过，症状都是"看着像面板坏了"）：
 *   1. 自带 `pattern` 的地板在面板上显示"纹样：无"，而画面上明明有板缝 ——
 *      面板只读产品级 `overlay`，没按老字段反推，于是"关不掉"看起来像 bug。
 *   2. 原本没有纹样的料（墙 / 石 / 涂料…）选纹样**什么都不发生** ——
 *      patch 只写了 kind 与格子，缝宽/缝深/缝色还是"空纹样"的 1mm 缝 + 深度 0。
 *      只有自带 pattern 的地板是好的，这就是它最迷惑的地方。
 *
 * 顺带钉住"无基底材质不露纹样"：库对它不注入任何程序化层，控件露出来也点不动。
 *
 * 用法：node tools/overlay-check.mjs [url]
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { PNG } from 'pngjs';
import fs from 'node:fs';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 两张图的平均通道差（0~255）：>0.2 就是肉眼可辨的改动，噪声在 0.1 以内 */
const meanDiff = (a, b) => {
  const A = PNG.sync.read(fs.readFileSync(a));
  const B = PNG.sync.read(fs.readFileSync(b));
  let sum = 0, n = 0;
  for (let i = 0; i < A.data.length; i += 4) {
    for (let c = 0; c < 3; c++) { sum += Math.abs(A.data[i + c] - B.data[i + c]); n++; }
  }
  return sum / n;
};

/** 选中某件、选中它的 0 号槽，返回卡片里的控件 */
const openSlot = async (page, id) => {
  await page.evaluate((itemId) => window.__dbg.select(itemId), id);
  await sleep(250);
  await page.evaluate(() => {
    document.querySelectorAll('#card .slot')[0]?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await sleep(250);
};

/** 纹样下拉（选项里有 plank 的那个 select） */
const overlaySelect = (page) => page.evaluateHandle(() =>
  [...document.querySelectorAll('#card #slotParams select')]
    .find((s) => [...s.options].some((o) => o.value === 'plank')) ?? null);

/** evaluateHandle 永远返回句柄，空节点要再问一次才知道 */
const hasNode = (handle) => handle.evaluate((el) => el !== null);

const readOverlay = (page, selectHandle) => page.evaluate((sel) => (sel ? sel.value : null), selectHandle);

const handleOf = (page, meshName) => page.evaluate((name) => {
  const meshes = [];
  window.__dbg.actors.parent.traverse((o) => { if (o.isMesh) meshes.push(o); });
  const h = meshes.find((m) => m.name === name)?.material?.userData?.h3d;
  if (!h) return null;
  const u = h.uniforms;
  return {
    amt: u.uPatAmt.value,
    kind: u.uPatKind.value,
    cell: [u.uPatCell.value.x, u.uPatCell.value.y],
    seam: u.uPatP.value.z,
    depth: u.uPatP.value.w,
    tint: u.uPatTint.value,
    color: u.uPatColor.value.getHexString(),
    overlay: h.overlay,
    patternReady: h.patternReady,
  };
}, meshName);

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  await page.evaluate(() => window.__dbg.setQuality({ dpr: 1 }));
  await sleep(800);

  /* ── 1. 刚加载：地板（场景里只写了 pattern）在面板上就该显示"板条" ── */
  await openSlot(page, 'floor');
  const floorSel = await overlaySelect(page);
  assert.ok(await hasNode(floorSel), '地板的参数面里没有纹样下拉');
  const initial = await readOverlay(page, floorSel);
  assert.equal(initial, 'plank', `面板显示「${initial}」，但画面上的地板是有板缝的（应为 plank）`);
  const strength = await page.evaluate(() => {
    const label = [...document.querySelectorAll('#card #slotParams .prow')]
      .find((r) => r.querySelector('span')?.textContent === '纹样强度');
    return label?.querySelector('.val')?.textContent ?? null;
  });
  assert.equal(strength, '100', `刚加载时纹样强度显示 ${strength}`);

  const before = await handleOf(page, 'floor');
  assert.equal(before.amt, 1, '地板加载后纹样强度应该是 100%');
  assert.equal(before.kind, 0);

  /* 近景地板：关掉纹样必须**看得出来** */
  await page.evaluate(() => window.__dbg.setView({ cam: { pos: [0.6, 1.0, 1.4], target: [-1.2, 0.1, -0.6], fov: 40 } }));
  await sleep(900);
  await page.screenshot({ path: '.cache/overlay-floor-on.png' });
  await page.evaluate((sel) => {
    sel.value = 'none';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, floorSel);
  await sleep(800);
  await page.screenshot({ path: '.cache/overlay-floor-off.png' });
  const off = await handleOf(page, 'floor');
  assert.equal(off.amt, 0, '选了"无"但纹样强度没归零');
  const floorDiff = meanDiff('.cache/overlay-floor-on.png', '.cache/overlay-floor-off.png');
  assert.ok(floorDiff > 0.3, `关掉地板的板缝画面几乎没变（${floorDiff.toFixed(3)}）`);

  /* 存盘描述符只能留一个真相：overlay 写了、pattern 摘掉 */
  const saved = await page.evaluate(() => {
    window.__dbg.syncSpec();
    const item = window.__dbg.spec.items.find((it) => it.id === 'floor');
    return window.__dbg.spec.materials[item.materials[0]] ?? null;
  });
  assert.equal(saved?.overlay?.texture, 'none', `存盘后的 overlay 不对：${JSON.stringify(saved?.overlay)}`);
  assert.equal(saved?.pattern, undefined, '存盘后还留着老的 pattern 字段（会和新字段打架）');

  /* ── 2. 换一种内建材质（墙：plaster）选板条：必须写全套工艺参数 ── */
  await openSlot(page, 'wall-back-l');
  const wallSel = await overlaySelect(page);
  assert.ok(await hasNode(wallSel), '墙的参数面里没有纹样下拉');
  assert.equal(await readOverlay(page, wallSel), 'none', '墙本来没有纹样，应该显示"无"');
  await page.evaluate(() => window.__dbg.setView({ cam: { pos: [-0.2, 1.5, 0.2], target: [-2.2, 1.2, -2.4], fov: 45 } }));
  await sleep(800);
  await page.screenshot({ path: '.cache/overlay-wall-off.png' });
  await page.evaluate((sel) => {
    sel.value = 'plank';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, wallSel);
  await sleep(800);
  await page.screenshot({ path: '.cache/overlay-wall-on.png' });
  const wall = await handleOf(page, 'wall-back-l');
  assert.equal(wall.amt, 1, '选了板条但强度没抬起来');
  assert.equal(wall.kind, 0);
  assert.deepEqual(wall.cell, [1.9, 0.4], '格子不是板条的出厂格子');
  assert.equal(wall.seam, 0.0055, `缝宽是 ${wall.seam}（空纹样的 1mm 会让缝完全消失）`);
  assert.equal(wall.depth, 0.58, '缝深是 0 → 缝色混不进去 → 画面没有变化');
  assert.equal(wall.color, '2a1a0e', '缝色没写');
  const wallDiff = meanDiff('.cache/overlay-wall-off.png', '.cache/overlay-wall-on.png');
  assert.ok(wallDiff > 0.2, `墙上加了板条画面几乎没变（${wallDiff.toFixed(3)}）`);

  /* 换一种纹样 + 缩放：格子与缝宽一起动 */
  await page.evaluate((sel) => {
    sel.value = 'tile';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }, wallSel);
  await sleep(500);
  const tile = await handleOf(page, 'wall-back-l');
  assert.equal(tile.kind, 1);
  assert.deepEqual(tile.cell, [0.6, 0.6]);
  const scaleRow = await page.evaluate(() => {
    const row = [...document.querySelectorAll('#card #slotParams .prow')]
      .find((r) => r.querySelector('span')?.textContent === '纹样缩放');
    return !!row?.querySelector('input[type=range]');
  });
  assert.ok(scaleRow, '纹样缩放的滑杆不见了');
  await page.evaluate(() => {
    const row = [...document.querySelectorAll('#card #slotParams .prow')]
      .find((r) => r.querySelector('span')?.textContent === '纹样缩放');
    const r = row.querySelector('input[type=range]');
    r.value = '2';
    r.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sleep(500);
  const scaled = await handleOf(page, 'wall-back-l');
  assert.deepEqual(scaled.cell, [1.2, 1.2], '缩放 2 倍后格子没跟着变大');
  assert.equal(Number(scaled.seam.toFixed(4)), 0.012, '格子放大了，缝宽却没跟着走');
  assert.equal(scaled.amt, 1, '缩放不该改强度');

  /* ── 3. 无基底材质（窗框 metal-dark）：不露纹样，写了也给告警 ── */
  await openSlot(page, 'win-frame-l');
  const genericSel = await overlaySelect(page);
  assert.equal(await hasNode(genericSel), false, '无基底材质不该出现纹样控件（库不给它注入纹样层）');
  const genericWarn = await page.evaluate(() => window.__dbg.renderer.patch([
    { op: 'materialParams', id: 'win-frame-l', slot: 0, params: { overlayTexture: 'plank' } },
  ]));
  assert.ok(genericWarn.some((w) => /overlayTexture/.test(w.message)),
    `无基底材质上写纹样应该告警，实际 ${JSON.stringify(genericWarn)}`);

  assert.deepEqual(errors, [], `页面错误：${errors.join('; ')}`);
  console.log(`[overlay] ok  地板 ${floorDiff.toFixed(2)} · 墙 ${wallDiff.toFixed(2)} · `
    + `初始 ${initial}/100% · 缩放 ${scaled.cell.join('×')}m 缝 ${scaled.seam.toFixed(3)}m`);
} finally {
  await browser.close();
}
