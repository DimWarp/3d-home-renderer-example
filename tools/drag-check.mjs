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
    d.camera.position.set(-0.1, -0.4, 1.4);
    d.controls.target.set(-2.3, 1.4, 0.6);
    d.controls.update();
    /* project 用的是 matrixWorldInverse；不手动更新就还是旧机位，算出来的屏幕点会落空 */
    d.camera.updateMatrixWorld(true);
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

  /* 壳体（墙/地板/窗/门）：**能选中但不能拖** —— 拖就是转视角。
     测完把机位恢复，下面还要用按初始机位算好的沙发投影点。 */
  const shellPt = await page.evaluate(() => {
    const d = window.__dbg;
    for (let y = 60; y < 640; y += 12) {
      for (let x = 430; x < 1240; x += 12) {
        if (document.elementFromPoint(x, y)?.id !== 'view') continue;
        const id = d.hitAt(x, y);
        if (id && d.spec.items.find((i) => i.id === id)?.fixed) return { x, y, id };
      }
    }
    return null;
  });
  assert.ok(shellPt, '画面里找不到可点中的壳体');
  await page.mouse.click(shellPt.x, shellPt.y);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(await page.evaluate(() => window.__dbg.selected()), shellPt.id,
    `壳体没有被选中（点的是 ${shellPt.id}）`);

  const shellBefore = await page.evaluate((id) => window.__dbg.proxyMatrix(id), shellPt.id);
  const camBefore = await page.evaluate(() => window.__dbg.camera.position.toArray());
  await page.mouse.move(shellPt.x, shellPt.y);
  await page.mouse.down();
  await page.mouse.move(shellPt.x + 60, shellPt.y + 20, { steps: 8 });
  await page.mouse.up();
  await new Promise(r => setTimeout(r, 200));
  const shellAfter = await page.evaluate((id) => window.__dbg.proxyMatrix(id), shellPt.id);
  const camAfter = await page.evaluate(() => window.__dbg.camera.position.toArray());
  assert.deepEqual(shellAfter, shellBefore, '拖动壳体把壳体挪走了（固定件应不可拖）');
  assert.notDeepEqual(camAfter, camBefore, '拖动壳体应该转视角');

  await page.evaluate(() => {
    const d = window.__dbg;
    d.select(null);
    d.camera.position.set(-0.1, -0.4, 1.4);
    d.controls.target.set(-2.3, 1.4, 0.6);
    d.controls.update();
    /* 射线用 matrixWorld：不刷就还在拖动后的机位上，下一次点击会打偏 */
    d.camera.updateMatrixWorld(true);
  });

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
  /* overlay 里有三个我们自己的组：选中角标 + 槽位示意框 + 自身深度代理 */
  assert.equal(selOverlay.children, 3, `overlay 里的对象数不对：${selOverlay.children}`);
  assert.equal(selOverlay.visible, true, 'overlay 里的线框没有显示');
  assert.equal(selOverlay.meshes, base.overlay.meshes, '加高亮后 stats.meshes 变了（角标不该进场景统计）');
  /* 刚选中、还没点槽位：蓝色角标 + 只看深度的自遮挡代理 */
  assert.equal(selOverlay.drawCalls, base.overlay.drawCalls + 2,
    `角标 + 深度代理的 draw call 不对：${base.overlay.drawCalls}→${selOverlay.drawCalls}`);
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
  assert.equal(withSlot.overlay.drawCalls, base.overlay.drawCalls + 3,
    `角标 + 深度代理 + 黄框应该是 +3 个 draw call，实际 ${withSlot.overlay.drawCalls - base.overlay.drawCalls}`);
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
  /* 壳体（墙/地板）也能拾取了：先把机位拉回能看见背景的远景，
     否则画面里全是墙和地板，根本不存在"空白点" */
  await page.evaluate(() => {
    const d = window.__dbg;
    d.camera.position.set(5.4, -9.6, 5);
    d.controls.target.set(-1, -0.3, 0.85);
    d.controls.update();
    d.camera.updateMatrixWorld(true);
  });
  await new Promise(r => setTimeout(r, 120));
  /* 远景下的基线：取消选中后，overlay 的 draw call 应正好少 1（角标那一条） */
  const selFar = await page.evaluate(() => window.__dbg.overlay().drawCalls);

  const blankProbe = await page.evaluate(() => {
    const d = window.__dbg;
    const samples = [];
    /* 壳体（墙/地板）现在也能拾取，空白只剩画布边角：扫整幅画布 */
    for (let y = 20; y < 700; y += 12) {
      for (let x = 280; x < 1270; x += 12) {
        if (document.elementFromPoint(x, y) !== document.getElementById('view')) continue;
        const id = d.hitAt(x, y);
        if (id === null) return { pt: { x, y }, samples };
        if (samples.length < 6) samples.push([x, y, id]);
      }
    }
    return { pt: null, samples };
  });
  const blank = blankProbe.pt;
  assert.ok(blank, `画面里找不到一处空白（这可能说明拾取代理的包围盒过大）：${JSON.stringify(blankProbe.samples)}`);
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
  /* 角标 + 之前点过的黄框一起收掉，至少少 1 条 */
  assert.ok(cleared.overlay.drawCalls < selFar,
    `取消选中后 draw call 没回落：${cleared.overlay.drawCalls} vs 选中态 ${selFar}`);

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

  /* ── 拖 / 点区分：按下不改选中。未选中的物件按住拖 = 转视角，物件不动；
     松手没动才算点击 → 这时才选中。 ── */
  {
    await page.evaluate(() => window.__dbg.select(null));
    await new Promise(r => setTimeout(r, 150));
    const otherPt = await page.evaluate(() => {
      const d = window.__dbg;
      const ids = d.objects.filter((i) => !i.fixed && i.id !== 'sofa').map((i) => i.id);
      /* 在画面里扫一个能点中"任意未选中可动物件"的点（x≥300 避开左面板；
         中心点可能被上层物件挡住，直接扫屏幕更稳） */
      for (let y = 40; y < 620; y += 15) {
        for (let x = 300; x < 960; x += 15) {
          /* 跳过左下 HUD 等 DOM 浮层：hitAt 只看射线，点击还得真的落在画布上 */
          if (document.elementFromPoint(x, y) !== document.getElementById('view')) continue;
          const hit = d.hitAt(x, y);
          if (hit && ids.includes(hit)) return { id: hit, x, y };
        }
      }
      return null;
    });
    assert.ok(otherPt, '画面里找不到可点中的未选中物件');

    const beforeDrag = await page.evaluate((id) => ({
      matrix: window.__dbg.objects.find((i) => i.id === id).matrix.slice(),
      cam: window.__dbg.camera.position.toArray(),
    }), otherPt.id);
    await page.mouse.move(otherPt.x, otherPt.y);
    await page.mouse.down();
    await page.mouse.move(otherPt.x + 60, otherPt.y + 10, { steps: 8 });
    const during = await page.evaluate(() => ({
      drag: window.__dbg.drag(), sel: window.__dbg.selected(), card: window.__dbg.card(),
    }));
    await page.mouse.up();
    const afterUp = await page.evaluate((id) => ({
      drag: window.__dbg.drag(), sel: window.__dbg.selected(),
      matrix: window.__dbg.objects.find((i) => i.id === id).matrix.slice(),
      cam: window.__dbg.camera.position.toArray(),
    }), otherPt.id);
    assert.equal(during.drag, false, '未选中的物件按住拖动不该进入物件拖动');
    assert.equal(during.sel, null, '拖动未选中的物件却选中了它（按下不应选中）');
    assert.equal(during.card.visible, false, '拖动未选中的物件弹出了信息卡片');
    assert.equal(afterUp.drag, false, 'pointerup 没有结束拖动');
    assert.equal(afterUp.sel, null, '转视角结束时把物件选中了（拖动不该改选中）');
    assert.deepEqual(afterUp.matrix, beforeDrag.matrix, '未选中的物件被拖走了');
    assert.notDeepEqual(afterUp.cam, beforeDrag.cam, '拖动未选中的物件没有转动视角');

    /* 未选中 → 按下松手没动：单击选中（视角转过了，等 OrbitControls 收尾后
       重新扫一个当前画面里看得见的可动物件，不要求还是原来那件） */
    await new Promise(r => setTimeout(r, 200));
    const clickPt = await page.evaluate(() => {
      const d = window.__dbg;
      const ids = d.objects.filter((i) => !i.fixed).map((i) => i.id);
      for (let y = 40; y < 620; y += 15) {
        for (let x = 300; x < 960; x += 15) {
          if (document.elementFromPoint(x, y) !== document.getElementById('view')) continue;
          const hit = d.hitAt(x, y);
          if (hit && ids.includes(hit)) return { id: hit, x, y };
        }
      }
      return null;
    });
    assert.ok(clickPt, '转视角后找不到可点中的物件');
    await page.mouse.click(clickPt.x, clickPt.y);
    await new Promise(r => setTimeout(r, 150));
    assert.equal(await page.evaluate(() => window.__dbg.selected()), clickPt.id,
      '按下松手（无位移）没有选中物件');
  }

  console.log(`[drag] ok  rebuild ${before.rebuilds}→${after.stats.rebuilds}  draw ${after.stats.drawCalls}  at ${pt.x},${pt.y}`);
  console.log(`[overlay] ok  draw ${base.overlay.drawCalls}→${selOverlay.drawCalls}→${cleared.overlay.drawCalls}  meshes ${selOverlay.meshes}`);
  console.log(`[select] ok  ${ui.name} · ${ui.slots} 个材质槽`);
} finally {
  await browser.close();
}
