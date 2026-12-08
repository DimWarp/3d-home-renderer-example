/**
 * 验收：信息卡的平移 / 旋转控制 + 三个重置按钮。
 *
 * 断言：
 *   · 平移：X/Y/Z 三轴都能改（画面拖动锁 Y，但面板解锁）——输入框拖动 + 直接输入
 *   · 旋转：绕 X/Y/Z 改角度；[0,0,170] 显示成人写的形式而不是 [-180,10,-180]
 *   · 三个重置都回到装配时场景文件记的值，没动过时按钮禁用
 *   · 全部走 setTransforms：不重建场景
 *   · syncSpec 回写 pos/rot，且没动过的物件字段保持原样
 *   · 画面拖动仍限制在水平面（Y 不变）——面板解锁不等于画面解锁
 *
 * 纯页面内验证（syncSpec 只写内存里的 spec，不落盘），仓库文件零改动。
 * 用法：node tools/transform-check.mjs [url]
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

const readRow = (page, id) => page.evaluate((rowId) => ({
  /* 只认数字框：`#posRow` 里还有三个"锁"复选框，`Number('on')` 会变成 NaN，
     把整行的读数污染成 [NaN,NaN,NaN]（断言就报"实际 null"） */
  vals: [...document.querySelectorAll(`#${rowId} input[data-axis]`)].map((i) => Number(i.value)),
  resetDisabled: document.querySelector(`#${rowId === 'posRow' ? 'posReset' : rowId === 'rotRow' ? 'rotReset' : 'scaleReset'}`)?.disabled,
}), id);

async function dragInput(page, selector, dx) {
  const el = await page.$(selector);
  assert.ok(el, `找不到 ${selector}`);
  const box = await el.boundingBox();
  const x0 = box.x + box.width / 2;
  const y0 = box.y + box.height / 2;
  await page.mouse.move(x0, y0);
  await page.mouse.down();
  for (let i = 1; i <= 8; i++) await page.mouse.move(x0 + (dx * i) / 8, y0);
  await page.mouse.up();
}

const setInput = (page, selector, v) => page.evaluate((sel, val) => {
  const inp = document.querySelector(sel);
  inp.value = String(val);
  inp.dispatchEvent(new Event('change', { bubbles: true }));
}, selector, v);

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  const rebuilds0 = await page.evaluate(() => window.__dbg.stats().rebuilds);

  /* ── 1. 平移：画面锁 Y，面板不锁 ── */
  await page.evaluate(() => window.__dbg.select('sofa'));
  await page.waitForSelector('#posRow input', { timeout: 10000 });
  const pos0 = await readRow(page, 'posRow');
  assert.equal(pos0.resetDisabled, true, '没动过位置的物件，平移重置应禁用');

  await dragInput(page, '#posRow input[data-axis="x"]', 50);
  let row = await readRow(page, 'posRow');
  assert.ok(Math.abs(row.vals[0] - pos0.vals[0] - 0.5) < 0.08,
    `拖 X 50px 应约 +0.5m，实际 ${pos0.vals[0]} → ${row.vals[0]}`);
  assert.equal(row.vals[1], pos0.vals[1], '拖 X 不该带动 Y');
  assert.equal(row.resetDisabled, false, '动过位置后重置应可用');

  /* Y 轴：画面拖动只走水平面，但面板必须能改 */
  await setInput(page, '#posRow input[data-axis="y"]', 2.5);
  row = await readRow(page, 'posRow');
  assert.equal(row.vals[1], 2.5, `面板改 Y 应生效（画面拖动的限制不该带到面板），实际 ${row.vals[1]}`);
  await setInput(page, '#posRow input[data-axis="z"]', -1.75);
  row = await readRow(page, 'posRow');
  assert.equal(row.vals[2], -1.75, '面板改 Z 应生效');

  /* ── 2. 旋转：三轴 + 人写的角度表示 ── */
  await page.evaluate(() => window.__dbg.select('chair-den'));
  await page.waitForSelector('#rotRow input', { timeout: 10000 });
  const denPos0 = (await readRow(page, 'posRow')).vals;
  row = await readRow(page, 'rotRow');
  assert.deepEqual(row.vals, [0, 0, 170],
    `场景里写的 rot [0,0,170] 应原样显示，实际 ${JSON.stringify(row.vals)}`);
  assert.equal(row.resetDisabled, true, '没动过旋转的物件，旋转重置应禁用');

  await setInput(page, '#rotRow input[data-axis="y"]', 90);
  row = await readRow(page, 'rotRow');
  assert.equal(row.vals[1], 90, `旋转 Y 应改成 90，实际 ${row.vals[1]}`);
  assert.equal(row.resetDisabled, false, '动过旋转后重置应可用');

  await dragInput(page, '#rotRow input[data-axis="x"]', 40);   // 40px × 0.5° ≈ +20°
  const rx = (await readRow(page, 'rotRow')).vals[0];
  assert.ok(rx > 10 && rx < 30, `拖旋转 X 40px 应约 +20°，实际 ${rx}`);
  await setInput(page, '#rotRow input[data-axis="z"]', -45);
  assert.equal((await readRow(page, 'rotRow')).vals[2], -45, '旋转 Z 应可独立设置');

  /* ── 2b. 回归：X 跨过 ±90 时 Y/Z 不许跳（欧拉等价表示 bug） ── */
  await page.evaluate(() => {
    window.__dbg.select('chair-den');
    document.getElementById('rotReset').click();   // 先把步骤 2 的改动清掉
  });
  for (const x of [80, 89, 91, 100, 120, 170, -100]) {
    await setInput(page, '#rotRow input[data-axis="x"]', x);
    const v = (await readRow(page, 'rotRow')).vals;
    assert.equal(v[0], x, `设 X=${x} 后显示应一致，实际 ${v[0]}`);
    assert.equal(v[1], 0, `X=${x} 时 Y 跳了：${v[1]}（应为 0）`);
    assert.equal(v[2], 170, `X=${x} 时 Z 跳了：${v[2]}（应为 170）`);
  }
  await page.evaluate(() => document.getElementById('rotReset').click());
  row = await readRow(page, 'rotRow');
  assert.deepEqual(row.vals, [0, 0, 170], `旋转重置应回 [0,0,170]，实际 ${JSON.stringify(row.vals)}`);
  assert.equal(row.resetDisabled, true, '旋转重置后按钮应回到禁用');

  /* ── 2c. 「Z旋转90」：沿竖直轴顺时针 90°，且和「重置」同一行 ── */
  for (const ax of ['x', 'y', 'z']) await setInput(page, `#rotRow input[data-axis="${ax}"]`, 0);
  const sameRow = await page.evaluate(() => {
    const midY = (sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return r.top + r.height / 2;
    };
    return {
      z90: midY('#rotZ90'), rotReset: midY('#rotReset'),
      uni: midY('#uniScale'), scaleReset: midY('#scaleReset'),
    };
  });
  assert.ok(Math.abs(sameRow.z90 - sameRow.rotReset) < 2,
    `「Z旋转90」应与旋转「重置」同一行：${sameRow.z90} vs ${sameRow.rotReset}`);
  assert.ok(Math.abs(sameRow.uni - sameRow.scaleReset) < 4,
    `「等比」勾选应与缩放「重置」同一行：${sameRow.uni} vs ${sameRow.scaleReset}`);

  await page.evaluate(() => document.getElementById('rotZ90').click());
  row = await readRow(page, 'rotRow');
  assert.deepEqual(row.vals, [0, 0, -90],
    `Z旋转90 应把 Z 从 0 变成 -90，实际 ${JSON.stringify(row.vals)}`);
  assert.equal(row.resetDisabled, false, '转过之后旋转重置应可用');
  /* 语义断言：俯视顺时针 90° → 物件局部 +X 指向场景 -Y（库矩阵换回 Z-up 再比） */
  const axis = await page.evaluate(() => {
    const T = window.__dbg.THREE;
    const m = new T.Matrix4().fromArray(window.__dbg.proxyMatrix('chair-den'));
    const v = new T.Vector3(1, 0, 0).transformDirection(m);   // 库坐标（Y-up）
    return [v.x, -v.z, v.y];                                 // 换回场景 Z-up
  });
  assert.ok(Math.abs(axis[0]) < 1e-4 && Math.abs(axis[1] + 1) < 1e-4 && Math.abs(axis[2]) < 1e-4,
    `顺时针 90° 后局部 X 应指向场景 -Y，实际 ${JSON.stringify(axis)}`);

  /* 连点四次应回到原朝向（90° × 4 = 360°） */
  for (let i = 0; i < 3; i++) await page.evaluate(() => document.getElementById('rotZ90').click());
  const backAxis = await page.evaluate(() => {
    const T = window.__dbg.THREE;
    const m = new T.Matrix4().fromArray(window.__dbg.proxyMatrix('chair-den'));
    const v = new T.Vector3(1, 0, 0).transformDirection(m);
    return [v.x, -v.z, v.y];
  });
  assert.ok(Math.abs(backAxis[0] - 1) < 1e-4 && Math.abs(backAxis[1]) < 1e-4
    && Math.abs(backAxis[2]) < 1e-4, `连点四次应转回原朝向，实际 ${JSON.stringify(backAxis)}`);
  await page.evaluate(() => document.getElementById('rotReset').click());

  await page.evaluate(() => document.getElementById('posReset').click());
  row = await readRow(page, 'posRow');
  assert.deepEqual(row.vals, denPos0, `平移重置应回 chair-den 的初值 ${denPos0}，实际 ${row.vals}`);
  assert.equal(row.resetDisabled, true, '平移重置后按钮应回到禁用');

  /* 缩放重置（沿用既有按钮，改名"重置"） */
  await page.evaluate(() => window.__dbg.select('sofa'));
  await page.waitForSelector('#scaleRow input', { timeout: 10000 });
  await setInput(page, '#scaleRow input[data-axis="x"]', 1.4);
  assert.equal((await readRow(page, 'scaleRow')).resetDisabled, false);
  await page.evaluate(() => document.getElementById('scaleReset').click());
  assert.deepEqual((await readRow(page, 'scaleRow')).vals, [1, 1, 1], '缩放重置应回 [1,1,1]');

  /* ── 4. 库只收到 setTransforms ── */
  assert.equal(await page.evaluate(() => window.__dbg.stats().rebuilds), rebuilds0,
    '平移 / 旋转不该重建场景');

  /* ── 5. syncSpec 回写：动过的落 pos/rot，没动的不写 ── */
  await page.evaluate(() => {
    window.__dbg.select('sofa');
    const inp = document.querySelector('#posRow input[data-axis="y"]');
    inp.value = '2.5'; inp.dispatchEvent(new Event('change', { bubbles: true }));
    window.__dbg.select('chair-den');
    const y = document.querySelector('#rotRow input[data-axis="y"]');
    y.value = '90'; y.dispatchEvent(new Event('change', { bubbles: true }));
    window.__dbg.syncSpec();
  });
  const saved = await page.evaluate(() => {
    const sp = window.__dbg.spec;
    return {
      sofa: sp.items.find((i) => i.id === 'sofa'),
      den: sp.items.find((i) => i.id === 'chair-den'),
      lamp: sp.items.find((i) => i.id === 'chair-living'),
    };
  });
  assert.equal(saved.sofa.pos[1], 2.5, `sofa 的 pos 应落进 spec，实际 ${JSON.stringify(saved.sofa.pos)}`);
  assert.deepEqual(saved.den.rot, [0, 90, 170], `chair-den 的 rot 应落进 spec，实际 ${JSON.stringify(saved.den.rot)}`);
  assert.deepEqual(saved.lamp.rot, [0, 0, -35], '没动过的 rot 不该被洗掉');

  /* X 跨 90 后保存：写回的必须是面板角度本身，不是矩阵分解的等价形式 */
  await page.evaluate(() => {
    document.querySelector('#rotRow input[data-axis="x"]').value = '120';
    document.querySelector('#rotRow input[data-axis="x"]').dispatchEvent(new Event('change', { bubbles: true }));
    window.__dbg.syncSpec();
  });
  const denRot = await page.evaluate(() => window.__dbg.spec.items.find((i) => i.id === 'chair-den').rot);
  assert.deepEqual(denRot, [120, 90, 170],
    `X=120 保存应写 [120,90,170]，实际 ${JSON.stringify(denRot)}（矩阵分解会写成等价形式）`);

  /* ── 6. 画面拖动仍限制在水平面 ── */
  /* 画面拖动锁的是高度：库 Y = 场景 Z。两边都取库 Y 比，别混场景/库口径 */
  const before = await page.evaluate(() => window.__dbg.proxyCenter('chair-living')[1]);
  const pt = await page.evaluate(() => {
    const d = window.__dbg;
    const [x, y, z] = d.proxyCenter('chair-living');
    const c = new d.THREE.Vector3(x, y, z).project(d.camera);
    return { x: Math.round((c.x + 1) * 640), y: Math.round((1 - c.y) * 360) };
  });
  await page.mouse.move(pt.x, pt.y);
  await page.mouse.down();
  await page.mouse.move(pt.x + 50, pt.y + 25, { steps: 6 });
  await page.mouse.up();
  const after = await page.evaluate(() => window.__dbg.proxyCenter('chair-living')[1]);
  assert.ok(Math.abs(after - before) < 1e-6,
    `画面拖动不该改变高度（库 Y / 场景 Z）：${before} → ${after}`);

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log('[transform] ok  平移 XYZ 解锁 · 旋转 XYZ · 三重置 · 不重建 · syncSpec 落盘 · 画面拖动仍锁 Y');
} finally {
  await browser.close();
}
