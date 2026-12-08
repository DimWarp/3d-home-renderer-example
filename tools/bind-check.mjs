/**
 * 验收：物件内嵌光源（绑定）。
 *
 * 断言的是这条链：
 *   1. 勾「作为光源」→ 场景里多一盏灯，`items[].light` 存**相对**位姿（不是绝对坐标）
 *   2. 拖动物件 → 灯的世界位置跟着变；松手后不变（不会自己漂）
 *   3. 改相对偏移 → 灯立刻动，但**物件不动**
 *   4. 保存 → 重载 → 绑定还在（相对量落到了场景文件里）
 *   5. 解绑 → 灯留在原地（烘焙），并变成自由灯
 *   6. 绑定灯的绝对 pos 从不写进 `items[].light`（那是两份真相）
 *
 * 用法：node tools/bind-check.mjs [url]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SCENE = path.join(ROOT, 'scenes/showroom.json');
const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const backup = await fs.readFile(SCENE);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});

const open = async () => {
  const p = await browser.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error') errs.push(`console: ${m.text()}`); });
  await p.goto(url, { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  await sleep(900);
  return { p, errs };
};

/** 某盏灯在当前 describe 里的世界位置 */
const lampPos = (p, id) => p.evaluate((lid) => {
  const l = window.__dbg.renderer.describe().lights.find((x) => x.id === lid);
  return l ? l.value.pos : null;
}, id);

try {
  const { p, errs } = await open();

  /* ── 1. 绑定 ── */
  const before = await p.evaluate(() => window.__dbg.renderer.describe().lights.length);
  await p.evaluate(() => {
    window.__dbg.select('sofa');
    window.__dbg.toggleLights(true);
  });
  await sleep(400);
  await p.evaluate(() => window.__dbg.bindLight('sofa', 'point'));
  await p.waitForFunction((n) => window.__dbg.renderer.describe().lights.length > n, { timeout: 30000 }, before);
  await sleep(700);

  const spec1 = await p.evaluate(() => {
    const it = window.__dbg.spec.items.find((x) => x.id === 'sofa');
    return it?.light ?? null;
  });
  assert.ok(spec1, '场景里沙发应有 light 字段');
  assert.equal(spec1.type, 'point');
  assert.ok(Array.isArray(spec1.pos), '应有相对位置');

  const world1 = await lampPos(p, 'lamp:sofa');
  assert.ok(world1, '扁平表里应有 id 为 lamp:sofa 的灯');
  /* 相对量必须不同于世界坐标，否则说明存的是绝对位姿（两份真相） */
  assert.notDeepEqual(spec1.pos.map((v) => Math.round(v * 100) / 100),
    world1.map((v) => Math.round(v * 100) / 100),
    'items[].light.pos 应是相对量，不能等于世界坐标');

  /* ── 2. 拖动物件，灯跟着走 ── */
  const moved = await p.evaluate(async () => {
    const d = window.__dbg;
    const before = d.renderer.describe().lights.find((l) => l.id === 'lamp:sofa').value.pos;
    const m = d.proxies ? null : null;
    /* 直接推一次物件矩阵：等价于拖动落点（拖动最终也是 setTransforms） */
    d.moveItem('sofa', [1.5, 0.5, 0]);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const after = d.renderer.describe().lights.find((l) => l.id === 'lamp:sofa').value.pos;
    return { before, after };
  });
  const dPos = moved.after.map((v, i) => v - moved.before[i]);
  assert.ok(Math.abs(dPos[0] - 1.5) < 0.02 && Math.abs(dPos[1] - 0.5) < 0.02,
    `物件平移应带动灯同步平移，实际 Δ=${JSON.stringify(dPos)}`);

  /* 再等几帧确认不会继续漂 */
  await sleep(400);
  const stable = await lampPos(p, 'lamp:sofa');
  const drift = stable.map((v, i) => v - moved.after[i]);
  assert.ok(drift.every((v) => Math.abs(v) < 1e-3), `静止后不该继续漂：${JSON.stringify(drift)}`);

  /* ── 3. 改相对偏移：灯动、物件不动 ── */
  const relChange = await p.evaluate(async () => {
    const d = window.__dbg;
    const itemBefore = d.proxyCenter('sofa');
    const lampBefore = d.renderer.describe().lights.find((l) => l.id === 'lamp:sofa').value.pos;
    d.setBoundRel('sofa', { pos: [0, 0, 0.5] });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {
      itemBefore,
      itemAfter: d.proxyCenter('sofa'),
      lampBefore,
      lampAfter: d.renderer.describe().lights.find((l) => l.id === 'lamp:sofa').value.pos,
      rel: d.spec.items.find((x) => x.id === 'sofa').light.pos,
    };
  });
  assert.ok(relChange.itemAfter.every((v, i) => Math.abs(v - relChange.itemBefore[i]) < 1e-3),
    '改相对偏移不该动物件');
  assert.ok(relChange.lampAfter.some((v, i) => Math.abs(v - relChange.lampBefore[i]) > 0.1),
    '改相对偏移应让灯动');
  assert.deepEqual(relChange.rel, [0, 0, 0.5], '相对量应写回 items[].light');

  /* ── 4. 保存 → 重载，绑定还在 ── */
  await p.evaluate(() => window.__dbg.saveScene());
  await p.waitForFunction(() => document.getElementById('edStatus')?.dataset.kind === 'ok',
    { timeout: 30000 });
  const disk = JSON.parse(await fs.readFile(SCENE, 'utf8'));
  const sofaDisk = disk.items.find((x) => x.id === 'sofa');
  assert.ok(sofaDisk.light, '场景文件里应留下绑定');
  assert.deepEqual(sofaDisk.light.pos, [0, 0, 0.5], '落盘的应是相对量');
  assert.equal('matrix' in sofaDisk.light, false, '绑定灯不该写绝对 matrix');

  const landed = await lampPos(p, 'lamp:sofa');
  await p.reload({ waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  await sleep(1200);
  const afterReload = await lampPos(p, 'lamp:sofa');
  assert.ok(afterReload, '重载后绑定灯应还在');
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(afterReload[i] - landed[i]) < 0.02,
      `重载后灯应回到同一位置，Δ=${JSON.stringify(afterReload.map((v, k) => v - landed[k]))}`);
  }

  /* ── 5. 解绑：烘焙成绝对灯，位置不变 ── */
  const unbind = await p.evaluate(async () => {
    const d = window.__dbg;
    const before = d.renderer.describe().lights.find((l) => l.id === 'lamp:sofa')?.value.pos ?? null;
    const slot = d.flatLights().find((r) => r.ownerId === 'sofa')?.slot;
    await d.unbindLight(slot);
    await new Promise((r) => setTimeout(r, 300));
    const it = d.spec.items.find((x) => x.id === 'sofa');
    const tail = d.spec.lights.slots[d.spec.lights.slots.length - 1];
    return { before, hasLight: 'light' in it, tail, tailPos: tail?.pos ?? null };
  });
  assert.equal(unbind.hasLight, false, '解绑后物件的 light 应被删掉');
  assert.ok(unbind.tailPos, '烘焙出来的灯应有绝对位置');
  assert.ok(unbind.tailPos.every((v, i) => Math.abs(v - unbind.before[i]) < 0.05),
    `解绑后灯不该跳位置：${JSON.stringify(unbind.tailPos)} vs ${JSON.stringify(unbind.before)}`);

  assert.deepEqual(errs, [], `页面报错：${errs.join(' | ')}`);
  console.log('[bind] ok  绑定→跟随→改相对量→保存重载→解绑烘焙');
} finally {
  await fs.writeFile(SCENE, backup);
  await browser.close();
}
