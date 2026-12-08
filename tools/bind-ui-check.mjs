/**
 * 验收：绑定 UI 真的能点（不是只有 __dbg 能走）。
 *
 * 1. 选中物件 → 卡片出现「作为光源」勾选，未勾时类型下拉禁用
 * 2. 勾上 → 场景多一盏灯，下拉可用，出现相对位姿输入框
 * 3. 在相对位姿框里改值 → 灯动、物件不动
 * 4. 光源卡片：绑定灯显示「跟随…」，位置/朝向是只读文本，没有位置输入框
 * 5. 点光源卡片的「解绑」→ 变回自由灯，位置保留
 *
 * 用法：node tools/bind-ui-check.mjs [url]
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

try {
  const p = await browser.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error') errs.push(`console: ${m.text()}`); });
  await p.goto(url, { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  await sleep(900);

  await p.evaluate(() => window.__dbg.select('sofa'));
  await sleep(400);

  /* ── 1. 未绑定时的控件 ── */
  const off = await p.evaluate(() => ({
    hasBox: !!document.querySelector('#bindBox'),
    checked: document.querySelector('#bindOn')?.checked ?? null,
    typeDisabled: document.querySelector('#bindType')?.disabled ?? null,
    tag: document.querySelector('#bindTag')?.textContent ?? null,
  }));
  assert.equal(off.hasBox, true, '物件卡片应有光源区块');
  assert.equal(off.checked, false, '默认未勾选');
  assert.equal(off.typeDisabled, true, '未勾选时类型下拉应禁用');
  assert.equal(off.tag, '未绑定');

  /* ── 2. 勾上 ── */
  const before = await p.evaluate(() => window.__dbg.renderer.describe().lights.length);
  await p.evaluate(() => document.querySelector('#bindOn').click());
  await p.waitForFunction((n) => window.__dbg.renderer.describe().lights.length > n,
    { timeout: 30000 }, before);
  await sleep(900);

  const on = await p.evaluate(() => ({
    tag: document.querySelector('#bindTag')?.textContent ?? null,
    typeDisabled: document.querySelector('#bindType')?.disabled ?? null,
    typeValue: document.querySelector('#bindType')?.value ?? null,
    posInputs: document.querySelectorAll('#bindPos input').length,
    rotInputs: document.querySelectorAll('#bindRot input').length,
    disabledRot: [...document.querySelectorAll('#bindRot input')].map((i) => i.disabled),
  }));
  assert.match(on.tag, /已绑定/, '勾上后应显示已绑定');
  assert.equal(on.typeDisabled, false, '绑定后类型下拉要能用（换灯型）');
  assert.equal(on.posInputs, 3, '应有相对平移三个输入框');
  assert.equal(on.rotInputs, 3, '应有相对旋转三个输入框');
  assert.deepEqual(on.disabledRot, [false, false, false],
    '默认绑的是点光，三个旋转轴都能填（只有聚光的 Z 才禁用）');
  assert.equal(on.typeValue, 'point', '物件卡片上应能选灯型，当前是点光');

  /* ── 2b. 绑定态换灯型：仍是绑定灯、相对位姿保留、物件卡片不消失 ── */
  const retype = await p.evaluate(async () => {
    const d = window.__dbg;
    const before = d.spec.items.find((x) => x.id === 'sofa').light.pos.slice();
    const sel = d.selected();
    const sel2 = document.querySelector('#bindType');
    sel2.value = 'spot';
    sel2.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 2500));
    const l = d.spec.items.find((x) => x.id === 'sofa').light;
    return {
      selBefore: sel,
      selAfter: d.selected(),
      type: l?.type ?? null,
      relPos: l?.pos ?? null,
      before,
      cardVisible: !document.getElementById('card').classList.contains('hide'),
      tag: document.querySelector('#bindTag')?.textContent ?? null,
      hasMatrix: 'matrix' in (l ?? {}),
      hasTarget: 'target' in (l ?? {}),
    };
  });
  assert.equal(retype.type, 'spot', '换型应写回 items[].light');
  assert.deepEqual(retype.relPos, retype.before, '换型不该动相对位姿');
  assert.equal(retype.selAfter, 'sofa', '从物件卡片换型后，物件仍应选中');
  assert.equal(retype.cardVisible, true, '物件卡片不该消失');
  assert.match(retype.tag ?? '', /已绑定 · 聚光/, '标签跟着灯型走');
  assert.equal(retype.hasMatrix, false, '绑定灯不该带绝对 matrix');
  assert.equal(retype.hasTarget, false, '绑定灯不该带靶点');
  assert.deepEqual(
    await p.evaluate(() => [...document.querySelectorAll('#bindRot input')].map((i) => i.disabled)),
    [false, false, true], '聚光的 Z 旋转无意义，应禁用',
  );

  /* 换回点光，后面按点光断言 */
  await p.evaluate(async () => {
    const sel = document.querySelector('#bindType');
    sel.value = 'point';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 2500));
  });

  /* ── 3. 改相对位置输入框 ── */
  const rel = await p.evaluate(async () => {
    const d = window.__dbg;
    const itemBefore = d.proxyCenter('sofa');
    const lampBefore = d.renderer.describe().lights.find((l) => l.id === 'lamp:sofa').value.pos;
    const inp = document.querySelectorAll('#bindPos input')[2];
    inp.value = '0.62';
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 300));
    const sp = d.spec.items.find((x) => x.id === 'sofa');
    return {
      rel: sp.light.pos,
      scaleZ: sp.scale?.[2] ?? 1,
      itemZ: sp.pos[2] ?? 0,
      itemBefore,
      itemAfter: d.proxyCenter('sofa'),
      lampBefore,
      lampAfter: d.renderer.describe().lights.find((l) => l.id === 'lamp:sofa').value.pos,
    };
  });
  assert.equal(rel.rel[2], 0.62, '输入框应写进相对量');
  assert.ok(rel.itemAfter.every((v, i) => Math.abs(v - rel.itemBefore[i]) < 1e-3),
    '改灯的相对位置不该动物件');
  /* 相对量算在物件自己的坐标系里，所以世界高度 = 物件 z + 相对 z × 缩放 */
  const wantZ = rel.itemZ + 0.62 * rel.scaleZ;
  assert.ok(Math.abs(rel.lampAfter[2] - wantZ) < 0.01,
    `灯的高度应是 物件z + 相对z×缩放 = ${wantZ.toFixed(3)}，实际 ${rel.lampAfter[2].toFixed(3)}`);

  /* ── 4. 光源卡片的绑定态 ── */
  const card = await p.evaluate(async () => {
    const d = window.__dbg;
    const slot = d.flatLights().find((r) => r.ownerId === 'sofa').slot;
    d.lamp.select(slot);
    await new Promise((r) => setTimeout(r, 300));
    const el = document.getElementById('lampCard');
    return {
      visible: !el.classList.contains('hide'),
      host: el.querySelector('.lhost')?.textContent ?? null,
      hasUnbind: !!el.querySelector('#lampUnbind'),
      hasDelete: !!el.querySelector('#lampDelete'),
      hasPosInput: !!el.querySelector('[data-param="pos"]'),
      readOnlyPos: el.querySelector('.lvec.lro')?.textContent ?? null,
      lid: el.querySelector('.lid')?.textContent ?? null,
    };
  });
  assert.equal(card.visible, true, '光源卡片应打开');
  assert.match(card.host ?? '', /跟随/, '绑定灯应显示跟随时谁');
  assert.equal(card.hasUnbind, true, '绑定灯应有解绑按钮');
  assert.equal(card.hasDelete, false, '绑定灯不该有删除按钮（要在物件卡片上解绑）');
  assert.equal(card.hasPosInput, false, '绑定灯不该有位置输入框');
  assert.ok(card.readOnlyPos && card.readOnlyPos.length > 0, '应只读显示当前位置');
  assert.match(card.lid ?? '', /绑定/, '标题应标出绑定态');

  /* ── 4b. 绑定灯在视口里**拖不动**（位置属于宿主物件）──
     回归：位姿是算出来的，在视口拖它只会改一个下次装配就被覆盖的临时值。 */
  const dragTry = await p.evaluate(() => {
    const d = window.__dbg;
    const ref = d.flatLights().find((r) => r.ownerId === 'sofa');
    const root = d.renderer.overlay.children.find((c) => c.name === 'lights-gizmo');
    const h = root?.children.find((x) => x.name === `light:${ref.slot}`);
    const c = new d.THREE.Vector3(...h.position.toArray()).project(d.camera);
    return {
      slot: ref.slot,
      pos: d.renderer.describe().lights.find((l) => l.id === 'lamp:sofa').value.pos,
      x: Math.round((c.x + 1) * 640),
      y: Math.round((1 - c.y) * 360),
    };
  });
  await p.mouse.move(dragTry.x, dragTry.y);
  await p.mouse.down();
  await p.mouse.move(dragTry.x + 90, dragTry.y + 50, { steps: 8 });
  await p.mouse.up();
  await sleep(500);
  const dragAfter = await p.evaluate(() => window.__dbg.renderer.describe()
    .lights.find((l) => l.id === 'lamp:sofa').value.pos);
  assert.ok(dragTry.pos.every((v, i) => Math.abs(v - dragAfter[i]) < 1e-6),
    `绑定灯不该被视口拖动：${JSON.stringify(dragTry.pos)} → ${JSON.stringify(dragAfter)}`);

  /* ── 4c. 改相对量后光源线框仍在（回归：Euler 三项补齐）──
     聚光的 rot 只有两项，`new Euler(...rot, 'YXZ')` 会把字符串当 z 角度，
     quaternion 变 NaN → 整组线框消失。 */
  const gizmo = await p.evaluate(async () => {
    const d = window.__dbg;
    d.toggleLights(true);
    await new Promise((r) => setTimeout(r, 400));
    const root = d.renderer.overlay.children.find((c) => c.name === 'lights-gizmo');
    const read = () => {
      const ref = d.flatLights().find((r) => r.ownerId === 'sofa');
      const h = root?.children.find((x) => x.name === `light:${ref.slot}`);
      return {
        quat: h ? h.quaternion.toArray() : null,
        lines: h ? h.children.length : 0,
      };
    };
    const out = { before: read(), steps: [] };
    for (const y of ['0.5', '0.05', '0.3']) {
      const inp = document.querySelectorAll('#bindPos input')[1];
      inp.value = y;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 500));
      out.steps.push({ y, ...read() });
    }
    return out;
  });
  for (const s of [gizmo.before, ...gizmo.steps]) {
    assert.ok(s.quat && s.quat.every((v) => Number.isFinite(v)),
      `光源线框的朝向不该是 NaN：${JSON.stringify(s.quat)}`);
    assert.ok(s.lines > 0, '光源线框的线还在');
  }

  /* ── 5. 解绑 ── */
  const un = await p.evaluate(async () => {
    const d = window.__dbg;
    const before = d.renderer.describe().lights.find((l) => l.id === 'lamp:sofa')?.value.pos ?? null;
    document.querySelector('#lampUnbind').click();
    await new Promise((r) => setTimeout(r, 700));
    return {
      before,
      hasLight: 'light' in d.spec.items.find((x) => x.id === 'sofa'),
      freeLights: d.spec.lights.slots.length,
      cardTag: document.querySelector('#bindTag')?.textContent ?? null,
    };
  });
  assert.equal(un.hasLight, false, '解绑后物件不再带 light');
  assert.ok(un.freeLights > 2, '解绑出来的灯应进自由灯表');

  assert.deepEqual(errs, [], `页面报错：${errs.join(' | ')}`);
  console.log('[bind-ui] ok  勾选 → 相对位姿 → 光源卡片只读 → 解绑');
} finally {
  await fs.writeFile(SCENE, backup);
  await browser.close();
}
