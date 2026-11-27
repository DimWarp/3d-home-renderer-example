/** 验收 #10：拖动零重建。用法：node tools/drag-check.mjs [url] */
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
try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  // 固定到沙发近景，再把沙发中心投影成屏幕坐标，避免依赖硬编码像素
  const pt = await page.evaluate(() => {
    const d = window.__dbg;
    d.controls.enableDamping = false;
    d.camera.position.set(-1.0, 1.4, 0.3);
    d.controls.target.set(-3.2, 0.6, -1.5);
    d.controls.update();
    const item = d.objects.find(o => o.id === 'sofa');
    const m = new d.THREE.Matrix4().fromArray(item.matrix);
    const c = new d.THREE.Vector3().setFromMatrixPosition(m).add(new d.THREE.Vector3(0, 0.45, 0));
    c.project(d.camera);
    return { x: Math.round((c.x + 1) * 640), y: Math.round((1 - c.y) * 360) };
  });
  await new Promise(r => setTimeout(r, 300));

  /* 壳体固定：点墙面不能选中任何东西 */
  await page.mouse.click(80, 80);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(await page.evaluate(() => window.__dbg.selected()), null, '墙体被当成可拖动物件选中了');

  /* 第一次点击只选中，不应产生拖动 */
  await page.mouse.click(pt.x, pt.y);
  await new Promise(r => setTimeout(r, 120));
  const selected = await page.evaluate(() => window.__dbg.selected());
  assert.equal(selected, 'sofa', '第一次点击没有选中沙发');
  assert.equal(await page.evaluate(() => window.__dbg.drag()), false, '第一次点击就进入了拖动');

  const before = await page.evaluate(() => window.__dbg.stats());
  await page.screenshot({ path: '.cache/drag-before.png' });

  /* 第二次按住已选中的物件，才进入拖动 */
  await page.mouse.move(pt.x, pt.y);
  await page.mouse.down();
  await page.mouse.move(pt.x + 80, pt.y + 20, { steps: 10 });
  const during = await page.evaluate(() => ({ drag: window.__dbg.drag(), stats: window.__dbg.stats() }));
  await page.mouse.up();
  const after = await page.evaluate(() => ({ drag: window.__dbg.drag(), stats: window.__dbg.stats() }));
  await page.screenshot({ path: '.cache/drag-after.png' });

  assert.deepEqual(errors, [], `页面错误：${errors.join('; ')}`);
  assert.equal(during.drag, true, '第二次 pointerdown 没有进入拖动');
  assert.equal(after.drag, false, 'pointerup 没有结束拖动');
  assert.equal(during.stats.rebuilds, before.rebuilds, '拖动中发生了场景重建');
  assert.equal(after.stats.rebuilds, before.rebuilds, '拖动结束后发生了场景重建');
  assert.ok(after.stats.drawCalls <= 200, `draw call ${after.stats.drawCalls} 超过 200`);
  console.log(`[drag] ok  rebuild ${before.rebuilds}→${after.stats.rebuilds}  draw ${after.stats.drawCalls}  at ${pt.x},${pt.y}`);
} finally {
  await browser.close();
}
