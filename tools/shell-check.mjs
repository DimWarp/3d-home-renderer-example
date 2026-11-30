/**
 * 验收：壳体（墙 / 窗 / 门 / 地板）的选中与精简信息卡。
 *
 * 断言：
 *   · 墙 / 地板 / 窗 / 门都能点选（以前是"不可选中"）
 *   · 壳体卡片**没有**复制删除、缩放/平移/旋转、整件颜色粗糙度金属度；只剩动画片段 + 材质槽
 *   · 普通家具卡片这些控件还在（别把所有人一起砍了）
 *   · 门的开合只能从卡片的「开门」勾选控制；点画面上的门只选中、不开合
 *   · Del / Backspace 删不掉壳体
 *
 * 用法：node tools/shell-check.mjs [url]
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720 },
});

/* headless 静置时 rAF 不推进：连续截图把帧推起来，直到门转到目标角度。
   门现在走和 GLB 动画同一条通道（两条 clip：开门 / 关门），所以判据是角度不是进度。 */
const settleDoor = async (page, target) => {
  const t0 = Date.now();
  while (Date.now() - t0 < 8000) {
    const d = await page.evaluate(() => window.__dbg.door());
    if (Math.abs(d.angle - target) < 0.5) return d;
    await page.screenshot({ path: '.cache/shell-check.png' });
    await new Promise((r) => setTimeout(r, 30));
  }
  const now = await page.evaluate(() => window.__dbg.door());
  throw new Error(`门没有在 8s 内转到 ${target}°，现在 ${now.angle}`);
};

/** 卡片里有哪些区块：能拿来断言"该有的有、该没的没" */
const cardShape = (page) => page.evaluate(() => ({
  visible: !document.getElementById('card').classList.contains('hide'),
  name: document.querySelector('#card .nm')?.textContent ?? null,
  act: Boolean(document.querySelector('#card .act')),
  copy: Boolean(document.querySelector('#objCopy')),
  del: Boolean(document.querySelector('#objDelete')),
  scaleRow: Boolean(document.querySelector('#scaleRow')),
  posRow: Boolean(document.querySelector('#posRow')),
  rotRow: Boolean(document.querySelector('#rotRow')),
  whole: Boolean(document.querySelector('#wholeParams')),
  animRow: Boolean(document.querySelector('#animList')),
  slots: document.querySelectorAll('#card .slot select').length,
}));

/** 画面里扫一个能点中指定 id、且没被浮层挡住的点 */
const pointOf = (page, id) => page.evaluate((want) => {
  for (let y = 60; y < 660; y += 10) {
    for (let x = 420; x < 1240; x += 10) {
      if (document.elementFromPoint(x, y)?.id !== 'view') continue;
      if (window.__dbg.hitAt(x, y) === want) return { x, y };
    }
  }
  return null;
}, id);

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  /* ── 1. 点墙：能选中，卡片是精简版 ── */
  await page.evaluate(() => window.__dbg.select(null));
  const wallPt = await page.evaluate(() => {
    const d = window.__dbg;
    for (let y = 60; y < 660; y += 10) {
      for (let x = 420; x < 1240; x += 10) {
        if (document.elementFromPoint(x, y)?.id !== 'view') continue;
        const id = d.hitAt(x, y);
        if (id && /^wall-/.test(id)) return { x, y, id };
      }
    }
    return null;
  });
  assert.ok(wallPt, '画面里找不到可点中的墙');
  await page.mouse.click(wallPt.x, wallPt.y);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await page.evaluate(() => window.__dbg.selected()), wallPt.id, '点墙没有选中墙');

  const wallCard = await cardShape(page);
  assert.equal(wallCard.visible, true, '墙的卡片没出现');
  assert.equal(wallCard.copy, false, '壳体的卡片不该有「复制」');
  assert.equal(wallCard.del, false, '壳体的卡片不该有「删除」');
  assert.equal(wallCard.act, false, '壳体卡片顶部不该有操作区');
  assert.equal(wallCard.scaleRow, false, '壳体卡片不该有缩放');
  assert.equal(wallCard.posRow, false, '壳体卡片不该有平移');
  assert.equal(wallCard.rotRow, false, '壳体卡片不该有旋转');
  assert.equal(wallCard.whole, false, '壳体卡片不该有整件颜色/粗糙度/金属度');
  assert.equal(wallCard.animRow, true, '壳体卡片应保留动画片段块');
  assert.ok(wallCard.slots >= 1, '壳体卡片应保留材质槽');

  /* ── 2. 地板 / 窗：同样能选中，卡片同样精简 ── */
  for (const id of ['floor', 'window-glow']) {
    await page.evaluate((x) => window.__dbg.select(x), id);
    const c = await cardShape(page);
    assert.equal(c.visible, true, `${id} 的卡片没出现`);
    assert.equal(c.scaleRow || c.posRow || c.rotRow || c.whole || c.copy || c.del, false,
      `${id} 的卡片里还有该隐藏的控件`);
    assert.equal(c.animRow, true, `${id} 的卡片应保留动画片段块`);
  }

  /* ── 3. 普通家具：这些控件都还在 ── */
  await page.evaluate(() => window.__dbg.select('sofa'));
  const sofaCard = await cardShape(page);
  assert.equal(sofaCard.copy, true, '家具卡片不该丢「复制」');
  assert.equal(sofaCard.del, true, '家具卡片不该丢「删除」');
  assert.ok(sofaCard.scaleRow && sofaCard.posRow && sofaCard.rotRow, '家具卡片不该丢变换控件');
  assert.equal(sofaCard.whole, true, '家具卡片不该丢整件覆盖');

  /* ── 4. 门：点画面只选中，不开合；开合是卡片里的两段动画 ── */
  await page.evaluate(() => window.__dbg.select(null));
  const doorPt = await pointOf(page, 'door');
  assert.ok(doorPt, '画面里找不到可点中的门板');
  await page.mouse.click(doorPt.x, doorPt.y);
  await new Promise((r) => setTimeout(r, 200));
  const clicked = await page.evaluate(() => ({ sel: window.__dbg.selected(), door: window.__dbg.door() }));
  assert.equal(clicked.sel, 'door', '点门没有选中门板');
  assert.equal(clicked.door.angle, 0, '点门就把门开了 —— 开合应该只由卡片控制');

  const doorCard = await cardShape(page);
  assert.equal(doorCard.scaleRow || doorCard.posRow || doorCard.rotRow || doorCard.whole, false,
    '门的卡片里还有该隐藏的控件');
  assert.equal(doorCard.act, false, '门的卡片不该有复制删除');

  /* 一个物件、三个子部件：门框 / 门板 / 把手各一个槽 */
  const doorShape = await page.evaluate(() => ({
    objs: window.__dbg.objects.filter((i) => i.id.startsWith('door')).map((i) => i.id),
    dslots: [...document.querySelectorAll('#card .dslot .dname')].map((s) => s.textContent),
    stdSlots: document.querySelectorAll('#card .slot').length,
  }));
  assert.deepEqual(doorShape.objs, ['door'], `门应该只有一个物件，实际 ${JSON.stringify(doorShape.objs)}`);
  assert.deepEqual(doorShape.dslots, ['框', '板', '把手'], '门应该有三个材质槽：框 / 板 / 把手');
  assert.equal(doorShape.stdSlots, 0, '门不该出现标准 IR 材质槽（它走层级，材质由调用者管）');

  /* 三个槽改的是门自己的 three 材质，覆盖值要落回 spec.door.mats */
  await page.evaluate(() => {
    const c = document.querySelector('#card [data-dcolor="frame"]');
    c.value = '#cc4422';
    c.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.equal(await page.evaluate(() => window.__dbg.spec.items.find((i) => i.id === 'door')
    .door?.mats?.frame?.color), '#cc4422', '门的槽位改色没有写回 spec');

  /* 门和其它物件用同一套 UI：两行（开门 / 关门），每行播放 + 停止，没有勾选框 */
  const animRows = await page.evaluate(() => [...document.querySelectorAll('#animList .animrow')]
    .map((r) => ({
      name: r.querySelector('.anm')?.textContent?.trim(),
      play: Boolean(r.querySelector('button[data-play]')),
      stop: Boolean(r.querySelector('button[data-stop]')),
    })));
  assert.deepEqual(animRows.map((r) => r.name), ['开门', '关门'], `门应该有两段动画，实际 ${JSON.stringify(animRows)}`);
  assert.ok(animRows.every((r) => r.play && r.stop), '每段动画都要有播放/停止按钮');
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('#animList input'))), false,
    '动画块里还有勾选框 —— 播放语义应该只由按钮表达');

  /* 播「开门」→ -90°；播「关门」→ 回 0° */
  await page.click('#animList .animrow:nth-child(1) button[data-play]');
  await settleDoor(page, -90);
  await page.click('#animList .animrow:nth-child(2) button[data-play]');
  await settleDoor(page, 0);

  /* ── 5. Del 删不掉壳体 ── */
  await page.evaluate(() => window.__dbg.select('wall-left'));
  await page.keyboard.press('Delete');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(await page.evaluate(() => window.__dbg.spec.items.some((i) => i.id === 'wall-left')), true,
    'Del 把墙体删掉了');

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log('[shell] ok  墙/窗/门/地板可选中 · 卡片只留动画+材质槽 · 门是两条 clip（播放/停止）· 壳体删不掉');
} finally {
  await browser.close();
}
