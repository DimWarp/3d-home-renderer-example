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
  const base = await page.evaluate(() => ({
    stats: window.__dbg.stats(),
    overlay: window.__dbg.overlay(),
    caps: window.__dbg.describe().capabilities,
  }));

  /* 壳体固定：点墙面不能选中任何东西 */
  await page.mouse.click(80, 80);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(await page.evaluate(() => window.__dbg.selected()), null, '墙体被当成可拖动物件选中了');

  /* 第一次点击只选中，不应产生拖动 */
  await page.mouse.click(pt.x, pt.y);
  await new Promise(r => setTimeout(r, 200));
  const selected = await page.evaluate(() => window.__dbg.selected());
  assert.equal(selected, 'sofa', '第一次点击没有选中沙发');
  assert.equal(await page.evaluate(() => window.__dbg.drag()), false, '第一次点击就进入了拖动');

  /* 选中态要有可见反馈：选框 + 信息卡片 */
  const ui = await page.evaluate(() => ({
    card: window.__dbg.card(),
    frame: window.__dbg.frame(),
    name: document.querySelector('#card .nm')?.textContent,
    slots: document.querySelectorAll('#card .slot select').length,
  }));
  assert.equal(ui.card.visible, true, '选中后信息卡片没有出现');
  assert.equal(ui.name, '三人沙发', `卡片物件名不对：${ui.name}`);
  assert.ok(ui.slots >= 1, '卡片里没有材质槽');
  /* 高亮是三维角标，挂在库的 overlay 组上 */
  assert.equal(ui.frame.visible, true, '选中后没有出现高亮');
  assert.ok(ui.frame.w > 40 && ui.frame.h > 20, `高亮投影范围太小：${ui.frame.w}×${ui.frame.h}`);
  const selOverlay = await page.evaluate(() => window.__dbg.overlay());
  assert.equal(selOverlay.children, 1, `overlay 里的对象数不对：${selOverlay.children}`);
  assert.equal(selOverlay.visible, true, 'overlay 里的线框没有显示');
  assert.equal(selOverlay.meshes, base.overlay.meshes, '加高亮后 stats.meshes 变了（角标不该进场景统计）');
  assert.ok(selOverlay.drawCalls >= base.overlay.drawCalls + 1,
    `高亮没有产生额外 draw call：${base.overlay.drawCalls}→${selOverlay.drawCalls}`);
  assert.ok(selOverlay.drawCalls <= base.overlay.drawCalls + 2,
    `高亮 draw call 超预算：+${selOverlay.drawCalls - base.overlay.drawCalls}`);
  assert.equal(base.caps.overlay, 1, 'describe() 没有上报 overlay 能力');
  assert.equal(base.caps.selection, 0, 'describe() 把 selection 报成了已实现（库并不做选中）');

  const before = await page.evaluate(() => window.__dbg.stats());
  const posBefore = ui.card.pos;
  await page.screenshot({ path: '.cache/drag-before.png' });

  /* 第二次按住已选中的物件，才进入拖动 */
  await page.mouse.move(pt.x, pt.y);
  await page.mouse.down();
  await page.mouse.move(pt.x + 80, pt.y + 20, { steps: 10 });
  const during = await page.evaluate(() => ({
    drag: window.__dbg.drag(), stats: window.__dbg.stats(), card: window.__dbg.card(),
  }));
  await page.mouse.up();
  const after = await page.evaluate(() => ({ drag: window.__dbg.drag(), stats: window.__dbg.stats() }));
  await page.screenshot({ path: '.cache/drag-after.png' });

  assert.deepEqual(errors, [], `页面错误：${errors.join('; ')}`);
  assert.equal(during.drag, true, '第二次 pointerdown 没有进入拖动');
  assert.equal(after.drag, false, 'pointerup 没有结束拖动');
  assert.notEqual(during.card.pos, posBefore, '拖动时卡片里的位置没有跟着更新');
  assert.equal(during.stats.rebuilds, before.rebuilds, '拖动中发生了场景重建');
  assert.equal(after.stats.rebuilds, before.rebuilds, '拖动结束后发生了场景重建');
  assert.ok(after.stats.drawCalls <= 200, `draw call ${after.stats.drawCalls} 超过 200`);

  /* 点空白取消选中：卡片与选框都要收掉 */
  await page.mouse.click(1230, 690);
  await new Promise(r => setTimeout(r, 150));
  const cleared = await page.evaluate(() => ({
    sel: window.__dbg.selected(), card: window.__dbg.card(),
    frame: window.__dbg.frame(), overlay: window.__dbg.overlay(),
  }));
  assert.equal(cleared.sel, null, '点空白没有取消选中');
  assert.equal(cleared.card.visible, false, '取消选中后卡片没有隐藏');
  assert.equal(cleared.frame.visible, false, '取消选中后高亮没有隐藏');
  assert.equal(cleared.overlay.visible, false, '取消选中后 overlay 里的线框还在渲染');
  assert.equal(cleared.overlay.drawCalls, base.overlay.drawCalls,
    `取消选中后 draw call 没有回落：${cleared.overlay.drawCalls} vs ${base.overlay.drawCalls}`);

  console.log(`[drag] ok  rebuild ${before.rebuilds}→${after.stats.rebuilds}  draw ${after.stats.drawCalls}  at ${pt.x},${pt.y}`);
  console.log(`[overlay] ok  draw ${base.overlay.drawCalls}→${selOverlay.drawCalls}→${cleared.overlay.drawCalls}  meshes ${selOverlay.meshes}`);
  console.log(`[select] ok  ${ui.name} · ${ui.slots} 个材质槽`);
} finally {
  await browser.close();
}
