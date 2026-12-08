/**
 * 验收：逐轴位置锁在**视口拖动**里真的生效。
 *
 * 锁定语义：锁住的轴既不能输入也不能拖；没锁的轴都要能拖得动。
 * 拖动平面是面向相机的，所以三个世界轴都有位移分量 —— 这才能保证
 * 「锁 X 时垂直拖还能同时改 Y 和 Z」「锁 XY 时垂直拖只剩 Z」。
 * 钉死在水平面上会让 Z 恒为常量，Z 永远拖不动（历史 bug）。
 *
 * 每种锁定组合用全新页面，避免连续拖动把灯拖出视野导致后续命中失败。
 *
 * 用法：node tools/lock-drag-check.mjs [url]
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EPS = 1e-6;
const near = (v, target) => Math.abs(v - target) < 1e-3;

const openPage = async () => {
  const p = await browser.newPage();
  p.on('pageerror', (e) => { throw e; });
  await p.goto(url, { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  await sleep(800);
  return p;
};

const setLampLocks = async (page, locks) => {
  for (let i = 0; i < 3; i++) {
    const box = await page.$(`#lampCard [data-lock-axis="${i}"]`);
    const checked = await page.evaluate((el) => el.checked, box);
    if (checked !== Boolean(locks[i])) await box.click();
  }
  await sleep(150);
};

const dragAt = async (page, sx, sy, dx, dy) => {
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + dx, sy + dy, { steps: 8 });
  await page.mouse.up();
  await sleep(200);
};

try {
  const lampSlot = 2;
  /* [名字, 锁[XYZ], 屏幕位移 dx/dy, 期望 XXX 变化（必须动）/ 必须不动（必须钉死）] */
  const lampCases = [
    ['无锁水平', [0, 0, 0], 90, 0, [0, 1], [2]],
    ['无锁垂直', [0, 0, 0], 0, -80, [0, 1, 2], []],
    ['锁X垂直', [1, 0, 0], 0, -80, [1, 2], [0]],
    ['锁Y垂直', [0, 1, 0], 0, -80, [0, 2], [1]],
    ['锁XY水平', [1, 1, 0], 90, 0, [], [0, 1, 2]],
    ['锁XY垂直', [1, 1, 0], 0, -80, [2], [0, 1]],
    ['锁Z垂直', [0, 0, 1], 0, -80, [0, 1], [2]],
  ];
  for (const [name, locks, dx, dy, mustMove, mustHold] of lampCases) {
    const page = await openPage();
    await page.evaluate((s) => {
      const d = window.__dbg;
      d.toggleLights(true);
      d.mood.set(22);
      d.lamp.select(s);
    }, lampSlot);
    await sleep(250);
    await setLampLocks(page, locks);
    const s = await page.evaluate((slot) => {
      const d = window.__dbg;
      const h = d.renderer.overlay.getObjectByName(`light:${slot}`);
      const v = new d.THREE.Vector3().setFromMatrixPosition(h.matrixWorld).project(d.camera);
      const r = document.querySelector('canvas').getBoundingClientRect();
      return { x: r.left + (v.x * 0.5 + 0.5) * r.width, y: r.top + (-v.y * 0.5 + 0.5) * r.height };
    }, lampSlot);
    const before = await page.evaluate((slot) =>
      window.__dbg.renderer.describe().lights.find((l) => l.slot === slot).value.pos, lampSlot);
    await dragAt(page, s.x, s.y, dx, dy);
    const after = await page.evaluate((slot) =>
      window.__dbg.renderer.describe().lights.find((l) => l.slot === slot).value.pos, lampSlot);
    const delta = after.map((v, i) => v - before[i]);
    for (const axis of mustMove) {
      assert.ok(Math.abs(delta[axis]) > 1e-3,
        `${name}：未锁的 ${'XYZ'[axis]} 轴应能拖动，实际 Δ=${JSON.stringify(delta)}`);
    }
    for (const axis of mustHold) {
      assert.ok(Math.abs(delta[axis]) < EPS,
        `${name}：锁住的 ${'XYZ'[axis]} 轴不该动，实际 Δ=${JSON.stringify(delta)}`);
    }
    await page.close();
  }
  console.log('[lock-drag] lamp ok  无锁三轴可拖 · 锁X只剩Y/Z · 锁Y只剩X/Z · 锁XY只剩Z · 锁Z只剩XY');

  /* 物件：同样钉在面向相机的平面上。锁 X 后垂直拖 X 不动、Z 会动。 */
  const objCases = [
    ['物件无锁垂直', [0, 0, 0], 0, -80, [0, 1, 2], []],
    ['物件锁X垂直', [1, 0, 0], 0, -80, [1, 2], [0]],
    ['物件锁XY垂直', [1, 1, 0], 0, -80, [2], [0, 1]],
  ];
  for (const [name, locks, dx, dy, mustMove, mustHold] of objCases) {
    const page = await openPage();
    /* 第一次点选中（不拖），第二次才进入拖动 */
    const s = await page.evaluate(() => {
      const d = window.__dbg;
      d.select('sofa');
      const c = d.proxyCenter('sofa');
      const v = new d.THREE.Vector3(c[0], c[1], c[2] + 0.45).project(d.camera);
      const r = document.querySelector('canvas').getBoundingClientRect();
      return { x: r.left + (v.x * 0.5 + 0.5) * r.width, y: r.top + (-v.y * 0.5 + 0.5) * r.height };
    });
    await sleep(200);
    for (let i = 0; i < 3; i++) {
      const box = await page.$(`#posRow [data-lock-axis="${i}"]`);
      const checked = await page.evaluate((el) => el.checked, box);
      if (checked !== Boolean(locks[i])) await box.click();
    }
    await sleep(150);
    const before = await page.evaluate(() => window.__dbg.proxyCenter('sofa'));
    await dragAt(page, s.x, s.y, dx, dy);
    const after = await page.evaluate(() => window.__dbg.proxyCenter('sofa'));
    const delta = after.map((v, i) => v - before[i]);
    for (const axis of mustMove) {
      assert.ok(Math.abs(delta[axis]) > 1e-3,
        `${name}：未锁的 ${'XYZ'[axis]} 轴应能拖动，实际 Δ=${JSON.stringify(delta)}`);
    }
    for (const axis of mustHold) {
      assert.ok(Math.abs(delta[axis]) < 1e-3,
        `${name}：锁住的 ${'XYZ'[axis]} 轴不该动，实际 Δ=${JSON.stringify(delta)}`);
    }
    await page.close();
  }
  console.log('[lock-drag] object ok  无锁三轴可拖 · 锁X只剩Y/Z · 锁XY只剩Z');
} finally {
  await browser.close();
}
