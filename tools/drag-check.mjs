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
  /* 实例化在生效：物件数明显多于 mesh 数，且确实有组成立 */
  assert.ok(base.stats.groups >= 1, `没有实例组：${JSON.stringify(base.stats)}`);
  assert.ok(base.stats.meshes < base.stats.items,
    `mesh 数没有少于物件数（实例化没生效）：${base.stats.meshes} vs ${base.stats.items}`);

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
  /* overlay 里有两个我们自己的组：选中角标 + 槽位示意框 */
  assert.equal(selOverlay.children, 2, `overlay 里的对象数不对：${selOverlay.children}`);
  assert.equal(selOverlay.visible, true, 'overlay 里的线框没有显示');
  assert.equal(selOverlay.meshes, base.overlay.meshes, '加高亮后 stats.meshes 变了（角标不该进场景统计）');
  /* 刚选中、还没点槽位：只有蓝色角标在画 */
  assert.equal(selOverlay.drawCalls, base.overlay.drawCalls + 1,
    `只有角标时 draw call 不对：${base.overlay.drawCalls}→${selOverlay.drawCalls}`);
  const slotFrame = await page.evaluate(() => window.__dbg.slotFrame());
  assert.equal(slotFrame.slot, -1, `选中物件后默认选中了 ${slotFrame.slot} 号槽`);
  assert.equal(slotFrame.visible, false, '没有选中槽位时就出现了黄框');

  /* 点槽位行 → 黄框出现，多 1 个 draw call */
  await page.evaluate(() => {
    document.querySelectorAll('#card .slot')[1].dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await new Promise(r => setTimeout(r, 200));
  const withSlot = await page.evaluate(() => ({
    frame: window.__dbg.slotFrame(),
    overlay: window.__dbg.overlay(),
  }));
  assert.equal(withSlot.frame.slot, 1, '点槽位行没有切到 1 号槽');
  assert.equal(withSlot.frame.visible, true, '选中槽位后没有出现黄框');
  assert.equal(withSlot.overlay.drawCalls, base.overlay.drawCalls + 2,
    `角标 + 黄框应该是 +2 个 draw call，实际 ${withSlot.overlay.drawCalls - base.overlay.drawCalls}`);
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

  /* 点空白取消选中：卡片与选框都要收掉。
     空白点不能写死像素（沙发拖完可能盖住角落），现找一处射线打不到的。 */
  const blank = await page.evaluate(() => {
    const d = window.__dbg;
    for (let y = 40; y < 690; y += 20) {
      for (let x = 300; x < 960; x += 20) {
        if (d.hitAt(x, y) === null) return { x, y };
      }
    }
    return null;
  });
  assert.ok(blank, '画面里找不到一处空白（这可能说明拾取代理的包围盒过大）');
  await page.mouse.click(blank.x, blank.y);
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

  /* 回归：拖动后拾取代理必须跟着走。
     代理不在场景图里，没人替它 updateMatrixWorld —— 只写 matrix 的话，
     matrixWorld 会停在拖动前的位置，表现是"再选中得点物件原来待的地方"。 */
  assert.equal(await page.evaluate(() => window.__dbg.proxySync('sofa')), true,
    '拖动后拾取代理的 matrixWorld 没同步（射线会打在旧位置）');
  const newCenter = await page.evaluate(() => {
    const d = window.__dbg;
    const [x, y, z] = d.proxyCenter('sofa');
    const c = new d.THREE.Vector3(x, y, z).project(d.camera);
    return { x: Math.round((c.x + 1) * 640), y: Math.round((1 - c.y) * 360) };
  });
  assert.equal(await page.evaluate((p) => window.__dbg.hitAt(p.x, p.y), newCenter), 'sofa',
    `拖动后射线打不中物件的新位置（${newCenter.x},${newCenter.y}）`);
  await page.mouse.click(newCenter.x, newCenter.y);
  await new Promise(r => setTimeout(r, 200));
  assert.equal(await page.evaluate(() => window.__dbg.selected()), 'sofa',
    '拖动后点物件的新位置选不中它');

  /* ── 拖 / 点区分（交互改版）：按下未选中的物件直接拖 → 不改选中、不弹卡片；
     松手没动才算单击 → 这时才选中。 ── */
  {
    await page.evaluate(() => window.__dbg.select(null));
    await new Promise(r => setTimeout(r, 150));
    const otherPt = await page.evaluate(() => {
      const d = window.__dbg;
      const ids = d.objects.filter((i) => !i.fixed && i.id !== 'sofa').map((i) => i.id);
      /* 在画面里扫一个能点中"任意未选中可动物件"的点（x≥300 避开左面板；
         中心点可能被上层物件挡住，直接扫屏幕更稳） */
      for (let y = 40; y < 690; y += 15) {
        for (let x = 300; x < 960; x += 15) {
          const hit = d.hitAt(x, y);
          if (hit && ids.includes(hit)) return { id: hit, x, y };
        }
      }
      return null;
    });
    assert.ok(otherPt, '画面里找不到可点中的未选中物件');

    /* 未选中 → 按住拖动：drag 进入、selected 保持 null、卡片不弹 */
    await page.mouse.move(otherPt.x, otherPt.y);
    await page.mouse.down();
    await page.mouse.move(otherPt.x + 60, otherPt.y + 10, { steps: 8 });
    const during = await page.evaluate(() => ({
      drag: window.__dbg.drag(), sel: window.__dbg.selected(), card: window.__dbg.card(),
    }));
    await page.mouse.up();
    const afterUp = await page.evaluate(() => ({
      drag: window.__dbg.drag(), sel: window.__dbg.selected(),
    }));
    assert.equal(during.drag, true, '未选中的物件按住拖动没有进入拖动');
    assert.equal(during.sel, null, '拖动未选中的物件却选中了它（按下不应选中）');
    assert.equal(during.card.visible, false, '拖动未选中的物件弹出了信息卡片');
    assert.equal(afterUp.drag, false, 'pointerup 没有结束拖动');
    assert.equal(afterUp.sel, null, '拖动结束时把物件选中了（拖动不该改选中）');

    /* 未选中 → 按下松手没动：单击选中（拖动后位置变了，重新扫一个能点中它的点） */
    const clickPt = await page.evaluate((id) => {
      const d = window.__dbg;
      for (let y = 40; y < 690; y += 15) {
        for (let x = 300; x < 960; x += 15) {
          if (d.hitAt(x, y) === id) return { x, y };
        }
      }
      return null;
    }, otherPt.id);
    assert.ok(clickPt, '拖动后找不到可点中该物件的屏幕点');
    await page.mouse.click(clickPt.x, clickPt.y);
    await new Promise(r => setTimeout(r, 150));
    assert.equal(await page.evaluate(() => window.__dbg.selected()), otherPt.id,
      '按下松手（无位移）没有选中物件');
  }

  console.log(`[drag] ok  rebuild ${before.rebuilds}→${after.stats.rebuilds}  draw ${after.stats.drawCalls}  at ${pt.x},${pt.y}`);
  console.log(`[overlay] ok  draw ${base.overlay.drawCalls}→${selOverlay.drawCalls}→${cleared.overlay.drawCalls}  meshes ${selOverlay.meshes}`);
  console.log(`[select] ok  ${ui.name} · ${ui.slots} 个材质槽`);
} finally {
  await browser.close();
}
