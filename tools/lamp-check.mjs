/**
 * 验收：光源编辑器。
 *
 * 三件事分开钉：
 *   1. **亮度语义**：画面亮度 = 设置亮度 × 曲线在此时的倍率。mood 只乘比例，
 *      不许改灯自己设成多少（改了就变成"拖一次时间条，灯又被改回去"）。
 *   2. **曲线编辑**：拖关键点、加点、删点、右侧竖带调拟合强度，都要落到
 *      `renderer.setLights` 与场景文件（存的是设置亮度 + 曲线，不是此刻的乘积）。
 *   3. **顶部时刻一直可拖**：拖时间条，画面和曲线画布上的当前时刻竖线都跟着走。
 *
 * 用法：node tools/lamp-check.mjs [url]
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { PNG } from 'pngjs';
import fs from 'node:fs';
import { resolveBrowser, argsFor } from './browser.mjs';

const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';
const OUT = '.cache';
fs.mkdirSync(OUT, { recursive: true });
/* 这条验收会真的按"保存场景"写盘（要看落盘格式对不对），跑完原样还原 */
const SCENE = 'scenes/showroom.json';
const sceneBefore = fs.readFileSync(SCENE);

const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
  await sleep(1200);

  const ramp = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const shot = async (name) => {
    await ramp();
    const buf = await page.screenshot({ path: `${OUT}/lamp-${name}.png` });
    return PNG.sync.read(Buffer.from(buf));
  };
  const mean = (png) => {
    let s = 0;
    for (let i = 0; i < png.data.length; i += 4) s += png.data[i] + png.data[i + 1] + png.data[i + 2];
    return s / (png.data.length / 4) / 3;
  };

  /* ── 1. describe().lights 是唯一数据源：卡片上的控件由它生成 ── */
  const lights = await page.evaluate(() => window.__dbg.renderer.describe().lights);
  assert.ok(lights.length >= 2, `describe().lights 太少：${lights.length}`);
  const spot = lights.find((l) => l.type === 'spot');
  assert.ok(lights.every((l) => l.fields.length > 0), '有灯没报可编辑字段');
  /* 聚光报朝向 XY 旋转，不再把靶点当控制手柄 */
  if (spot) {
    assert.ok(spot.fields.some((f) => f.key === 'rot'), '锥光必须有 XY 旋转');
    assert.ok(!spot.fields.some((f) => f.key === 'target'), '靶点不该再出现在可编辑字段里');
  }
  const point = lights.find((l) => l.type === 'point');
  if (point) assert.ok(point.fields.some((f) => f.key === 'shadow'), '点光也要有投出阴影勾选项');
  assert.ok(lights.every((l) => l.fields.every((f) => f.key !== 'type')),
    '类型不可运行时改，不该出现在字段里');

  /* ── 2. 选中一盏灯 → 卡片；改成"设置亮度"后即刻生效 ── */
  const lampSlot = await page.evaluate(() => {
    const l = window.__dbg.renderer.describe().lights.find((x) => x.type === 'point' || x.type === 'spot');
    return l.slot;
  });
  await page.evaluate((slot) => {
    window.__dbg.toggleLights(true);
    window.__dbg.mood.set(22);            // 深夜：默认曲线取到 1，设置亮度直出
    window.__dbg.lamp.select(slot);
  }, lampSlot);
  await sleep(500);
  assert.equal(await page.evaluate(() => !document.getElementById('lampCard').classList.contains('hide')),
    true, '选中灯之后没出现光源卡片');
  const cardRows = await page.evaluate(() => ({
    rows: [...document.querySelectorAll('#lampCard .lrow .llab')].map((e) => e.textContent),
    curve: !!document.querySelector('#lampCard .lcurve'),
  }));
  assert.ok(cardRows.rows.includes('亮度') && cardRows.rows.includes('位置'), `卡片缺控件：${cardRows.rows}`);
  assert.equal(cardRows.curve, true, '卡片里没有曲线画布');

  /* 位置锁：每轴一个勾选框；锁上后输入框禁用，取消后恢复。 */
  assert.equal(await page.evaluate(() => document.querySelectorAll('#lampCard [data-lock-axis]').length), 3,
    '位置三轴旁边要有锁定勾选框');
  await page.click('#lampCard [data-lock-axis="0"]');
  await sleep(120);
  assert.equal(await page.evaluate(() => document.querySelector('#lampCard input[data-param="pos"][data-axis="0"]').disabled),
    true, '锁住 X 后输入框应该禁用');
  await page.click('#lampCard [data-lock-axis="0"]');
  await sleep(120);

  /* 设置亮度：拖滑杆到 20 → 灯上的强度必须是 20×曲线(22点)=20，而**场景文件里存的也是设置值** */
  await page.evaluate((slot) => {
    const input = document.querySelector('#lampCard [data-param="intensity"][data-range]');
    input.value = '20';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return slot;
  }, lampSlot);
  await sleep(300);
  const afterBase = await page.evaluate((slot) => {
    const live = window.__dbg.renderer.describe().lights.find((l) => l.slot === slot);
    const info = window.__dbg.lamp.info().slots.find((s) => s.slot === slot);
    return { live: live.value.intensity, base: info.base, night: info.at.night, noon: info.at.noon };
  }, lampSlot);
  assert.equal(afterBase.base, 20, `设置亮度没落到编辑器状态：${JSON.stringify(afterBase)}`);
  assert.ok(Math.abs(afterBase.live - 20) < 0.05,
    `22 点（曲线=1）时画面强度应等于设置亮度 20，实际 ${afterBase.live}`);
  assert.ok(afterBase.noon < afterBase.night,
    `同一盏灯正午应该比深夜暗（曲线在起作用）：noon=${afterBase.noon} night=${afterBase.night}`);

  /* ── 3. 亮度是"设置值"：改时刻只改画面，不改设置值（mood 不覆盖用户的数） ── */
  await page.evaluate(() => window.__dbg.mood.set(12));
  await sleep(400);
  const atNoon = await page.evaluate((slot) => ({
    live: window.__dbg.renderer.describe().lights.find((l) => l.slot === slot).value.intensity,
    base: window.__dbg.lamp.info().slots.find((s) => s.slot === slot).base,
    spec: window.__dbg.spec.lights.slots[slot].intensity,
  }), lampSlot);
  assert.equal(atNoon.base, 20, '拖时间条改掉了灯的设置亮度（mood 只该乘比例）');
  /* 场景文件在"保存"之前不动 —— 和材质编辑同一条规矩（运行态在编辑器里，落盘由保存做） */
  assert.equal(atNoon.spec, 8, `拖时间条把设置亮度写回了场景文件：${atNoon.spec}`);
  assert.ok(atNoon.live < 2, `正午没按曲线变暗：${atNoon.live}`);

  /* ── 4. 曲线编辑：拖关键点 → 该时刻的倍率变；竖带改拟合强度 ── */
  const curveBox = await page.evaluate(() => {
    const c = document.querySelector('#lampCard .lcurve');
    const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  const beforeNoon = await page.evaluate((slot) => (
    window.__dbg.lamp.info().slots.find((s) => s.slot === slot)?.at.noon ?? 0
  ), lampSlot);
  /* 在画布正中（12 点，当前曲线≈0.07）往上拖到中间高度，倍率应显著变大 */
  const px = curveBox.x + 6 + (curveBox.w - 28) * 0.5;
  const py = curveBox.y + curveBox.h - 8;
  await page.mouse.move(px, py);
  await page.mouse.down();
  await page.mouse.move(px, curveBox.y + curveBox.h * 0.5, { steps: 6 });
  await page.mouse.up();
  await sleep(300);
  const afterDrag = await page.evaluate((slot) => {
    const info = window.__dbg.lamp.info().slots.find((s) => s.slot === slot);
    return { points: info.points, noon: info.at.noon, curve: info.curve };
  }, lampSlot);
  assert.ok(afterDrag.noon > beforeNoon + 1,
    `拖关键点没有抬高 12 点的倍率：${beforeNoon} → ${afterDrag.noon}`);
  assert.ok(afterDrag.points >= 3, '拖曲线时把关键点弄丢了');

  /* 右侧竖带 = 拟合强度 */
  const fitBefore = await page.evaluate((slot) => window.__dbg.lamp.info().slots.find((s) => s.slot === slot).fit, lampSlot);
  const fitX = curveBox.x + curveBox.w - 14;
  await page.mouse.move(fitX, curveBox.y + curveBox.h * 0.5);
  await page.mouse.down();
  await page.mouse.move(fitX, curveBox.y + curveBox.h * 0.85, { steps: 5 });
  await page.mouse.up();
  await sleep(250);
  const fitAfter = await page.evaluate((slot) => window.__dbg.lamp.info().slots.find((s) => s.slot === slot).fit, lampSlot);
  assert.ok(fitAfter < fitBefore, `竖带没有改拟合强度：${fitBefore} → ${fitAfter}`);

  /* ── 5. 拖动灯：图上那盏灯、卡片上的"米"数字都要跟着走 ── */
  const before = await page.evaluate((slot) => {
    const d = window.__dbg;
    const l = d.renderer.describe().lights.find((x) => x.slot === slot);
    const el = document.getElementById('lampCard');
    const inputs = [...el.querySelectorAll('[data-param="pos"][data-axis]')].map((i) => Number(i.value));
    return { pos: l.value.pos, inputs, rot: l.value.rot ?? null };
  }, lampSlot);

  /* 在图标上按下往右拖 90px（拖动平面是水平面） */
  const screen = await page.evaluate((slot) => {
    const d = window.__dbg;
    const l = d.renderer.describe().lights.find((x) => x.slot === slot);
    const v = new d.THREE.Vector3(...l.value.pos).project(d.camera);
    const c = document.querySelector('canvas');
    return { x: (v.x * 0.5 + 0.5) * c.clientWidth, y: (-v.y * 0.5 + 0.5) * c.clientHeight };
  }, lampSlot);
  await page.mouse.move(screen.x, screen.y);
  await page.mouse.down();
  await page.mouse.move(screen.x + 90, screen.y, { steps: 8 });
  /* 拖动“过程中”就检查（还没松手）：图上那盏灯不能在原地不动 */
  const midDrag = await page.evaluate((slot) => {
    const d = window.__dbg;
    const l = d.renderer.describe().lights.find((x) => x.slot === slot);
    const g = d.renderer.overlay.getObjectByName('lights-gizmo');
    const holder = g?.children.find((c) => c.name === `light:${slot}`);
    const inputs = [...document.querySelectorAll('#lampCard [data-param="pos"][data-axis]')]
      .map((i) => Number(i.value));
    return { live: l.value.pos, gizmo: holder ? holder.position.toArray() : null, inputs };
  }, lampSlot);
  await page.mouse.up();
  await sleep(300);
  const after = await page.evaluate((slot) => {
    const d = window.__dbg;
    const l = d.renderer.describe().lights.find((x) => x.slot === slot);
    const el = document.getElementById('lampCard');
    return {
      pos: l.value.pos,
      inputs: [...el.querySelectorAll('[data-param="pos"][data-axis]')].map((i) => Number(i.value)),
      rot: l.value.rot ?? null,
    };
  }, lampSlot);

  /* Z-up：水平拖动平面是 XY，高度是第三个分量 */
  const moved = Math.abs(after.pos[0] - before.pos[0]) + Math.abs(after.pos[1] - before.pos[1]);
  assert.ok(moved > 0.05, `拖动灯没有改位置：${JSON.stringify(before.pos)} → ${JSON.stringify(after.pos)}`);
  assert.ok(Math.abs(after.pos[2] - before.pos[2]) < 1e-6, `水平拖动把灯的高度改了：${after.pos[2]}`);
  /* 拖动过程中：光源实体必须已经跟过去了（不能等松手才更新） */
  assert.ok(midDrag.gizmo,
    `拖动中找不到光源实体（light:${lampSlot}）`);
  const gizmoLead = Math.abs(midDrag.gizmo[0] - midDrag.live[0]) + Math.abs(midDrag.gizmo[1] - midDrag.live[1]);
  assert.ok(gizmoLead < 1e-6,
    `拖动中光源实体没跟着走：灯 ${JSON.stringify(midDrag.live.map((v) => +v.toFixed(3)))}`
    + ` / 实体 ${JSON.stringify(midDrag.gizmo.map((v) => +v.toFixed(3)))}`);
  /* 卡片上的"米"数字也要实时跟着（不是松手才变） */
  assert.ok(Math.abs(midDrag.inputs[0] - midDrag.live[0]) < 1e-3
    && Math.abs(midDrag.inputs[1] - midDrag.live[1]) < 1e-3,
    `拖动中卡片上的位置数字没跟上：输入框 ${JSON.stringify(midDrag.inputs)} / 灯 ${JSON.stringify(midDrag.live)}`);
  assert.ok(after.inputs.every((v, i) => Math.abs(v - after.pos[i]) < 1e-3),
    `松手后卡片数字与实际位置不一致：${JSON.stringify(after.inputs)} vs ${JSON.stringify(after.pos)}`);
  if (before.rot) {
    /* 朝向由 rot 决定：拖灯只改 pos，不该顺手改变它 */
    for (let i = 0; i < before.rot.length; i++) {
      assert.ok(Math.abs(after.rot[i] - before.rot[i]) < 1e-6,
        `拖灯不该改变朝向：rot[${i}] ${before.rot[i]} → ${after.rot[i]}`);
    }
  }

  /* ── 5.5 数字框按住左右拖：1px = 1cm，且不改变高度 ── */
  const box = await page.evaluate(() => {
    const inp = document.querySelector('#lampCard [data-param="pos"][data-axis="0"]');
    const r = inp.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  const beforeScrub = await page.evaluate((slot) => (
    window.__dbg.renderer.describe().lights.find((x) => x.slot === slot).value.pos
  ), lampSlot);
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  await page.mouse.move(box.x + 40, box.y, { steps: 6 });   // 40px = 0.4m
  await page.mouse.up();
  await sleep(250);
  const afterScrub = await page.evaluate((slot) => {
    const l = window.__dbg.renderer.describe().lights.find((x) => x.slot === slot);
    return { pos: l.value.pos, input: document.querySelector('#lampCard [data-param="pos"][data-axis="0"]').value };
  }, lampSlot);
  const scrubDx = afterScrub.pos[0] - beforeScrub[0];
  assert.ok(Math.abs(scrubDx - 0.4) < 0.06,
    `拖动位置输入框没按 1px=1cm 走：位移 ${scrubDx.toFixed(3)}m（期望 0.4）`);
  assert.ok(Math.abs(afterScrub.pos[1] - beforeScrub[1]) < 1e-6
    && Math.abs(afterScrub.pos[2] - beforeScrub[2]) < 1e-6, '拖 X 不该顺手动到 Y 或高度 Z');
  assert.ok(Math.abs(Number(afterScrub.input) - afterScrub.pos[0]) < 1e-3,
    `拖动后输入框数字与实际不一致：${afterScrub.input} vs ${afterScrub.pos[0]}`);

  /* ── 6. 落盘：场景文件存"设置亮度 + 曲线"，不存此刻的乘积 ── */
  await page.evaluate(() => window.__dbg.saveScene());
  await sleep(800);
  const saved = JSON.parse(fs.readFileSync('scenes/showroom.json', 'utf8'));
  const savedSlot = saved.lights.slots[lampSlot];
  assert.equal(savedSlot.intensity, 20, `场景文件里的设置亮度不对：${savedSlot.intensity}`);
  assert.ok(Array.isArray(savedSlot.mood?.points) && savedSlot.mood.points.length >= 3,
    `曲线没落盘：${JSON.stringify(savedSlot.mood)}`);
  assert.ok(typeof savedSlot.mood.fit === 'number', '拟合强度没落盘');

  /* ── 6. 顶部时刻一直可拖：画面跟着变，曲线画布的当前时刻竖线跟着走 ── */
  await page.evaluate(() => window.__dbg.mood.set(22));
  await sleep(300);
  const atNight = await page.evaluate((slot) => ({
    now: window.__dbg.lamp.info().slots.find((s) => s.slot === slot).now,
    readout: document.querySelector('#lampCard .lnow')?.textContent ?? '',
  }), lampSlot);
  await page.evaluate(() => window.__dbg.mood.set(12));
  await sleep(400);
  const atNoon2 = await page.evaluate((slot) => ({
    now: window.__dbg.lamp.info().slots.find((s) => s.slot === slot).now,
    readout: document.querySelector('#lampCard .lnow')?.textContent ?? '',
  }), lampSlot);
  assert.ok(atNoon2.now < atNight.now * 0.5,
    `拖时间条没有实时改灯的强度：22 点 ${atNight.now} / 12 点 ${atNoon2.now}`);
  /* 卡片上那个"此刻 X"也要跟着跳，不能停在打开卡片那一刻 */
  assert.notEqual(atNoon2.readout, atNight.readout,
    `卡片上的"此刻"读数没跟时间条走：${atNight.readout} → ${atNoon2.readout}`);
  const shown = Number((/此刻\s*(-?[\d.]+)/.exec(atNoon2.readout) ?? [])[1]);
  assert.ok(Math.abs(shown - atNoon2.now) < 0.02,
    `读数与此刻强度不一致：${atNoon2.readout} vs ${atNoon2.now}`);

  /* ── 7. 悬停：白色竖线给出"那一刻的时间与倍率" ── */
  const canvas2 = await page.evaluate(() => {
    const c = document.querySelector('#lampCard .lcurve');
    const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });
  await page.mouse.move(canvas2.x + 6 + (canvas2.w - 28) * 0.25, canvas2.y + canvas2.h * 0.4);
  await sleep(200);
  const hov = await page.evaluate(() => window.__dbg.lamp.info().hover);
  assert.ok(hov && Math.abs(hov.hour - 6) < 1.2, `悬停没有读出时刻：${JSON.stringify(hov)}`);
  assert.ok(hov.value >= 0 && hov.value <= 1, `悬停倍率越界：${hov.value}`);
  await page.mouse.move(canvas2.x - 40, canvas2.y - 40);   // 移开画布
  await sleep(200);
  assert.equal(await page.evaluate(() => window.__dbg.lamp.info().hover), null, '鼠标移开后白线没清掉');

  /* ── 8. 端点联动：拖 0 点，24 点跟着走（午夜才接得上），且端点不可删 ── */
  const valToY = (v) => canvas2.y + 6 + (1 - v) * (canvas2.h - 12);
  const ends = await page.evaluate((slot) => {
    const c = window.__dbg.lamp.info().slots.find((s) => s.slot === slot).curve;
    return { first: c.points[0], last: c.points[c.points.length - 1] };
  }, lampSlot);
  assert.equal(ends.first[1], ends.last[1], `两个端点的值不一致：${JSON.stringify(ends)}`);
  const zeroX = canvas2.x + 6;
  await page.mouse.move(zeroX, valToY(ends.first[1]));
  await page.mouse.down();
  await page.mouse.move(zeroX, valToY(0.32), { steps: 6 });
  await page.mouse.up();
  await sleep(250);
  const ends2 = await page.evaluate((slot) => {
    const c = window.__dbg.lamp.info().slots.find((s) => s.slot === slot).curve;
    return { first: c.points[0], last: c.points[c.points.length - 1] };
  }, lampSlot);
  assert.equal(ends2.first[1], ends2.last[1], `拖端点后两边不一致：${JSON.stringify(ends2)}`);
  assert.ok(Math.abs(ends2.first[1] - 0.32) < 0.06,
    `拖 0 点没落到 0.32（实际 ${ends2.first[1]}）`);
  /* 端点不可删：双击它不该消失 */
  const countBefore = await page.evaluate((slot) => window.__dbg.lamp.info().slots.find((s) => s.slot === slot).points, lampSlot);
  await page.mouse.click(zeroX, valToY(ends2.first[1]), { clickCount: 2 });
  await sleep(250);
  const countAfter = await page.evaluate((slot) => window.__dbg.lamp.info().slots.find((s) => s.slot === slot).points, lampSlot);
  assert.equal(countAfter, countBefore, '端点被双击删掉了');

  /* ── 9. 拟合强度：越高越平滑（一条轴从折线走到最缓的曲线），且任何档都穿过点 ── */
  const fitX2 = canvas2.x + canvas2.w - 14;
  const dragFit = async (toY) => {
    await page.mouse.move(fitX2, canvas2.y + canvas2.h * 0.5);
    await page.mouse.down();
    await page.mouse.move(fitX2, toY, { steps: 6 });
    await page.mouse.up();
    await sleep(250);
    return page.evaluate((slot) => window.__dbg.lamp.info().slots.find((s) => s.slot === slot).fit, lampSlot);
  };
  /* 整条曲线的采样（0~24 点，每 0.25h 一个） */
  const sampleProfile = () => page.evaluate(() => (
    Array.from({ length: 97 }, (_, i) => window.__dbg.lamp.curveAt(i / 4))
  ));
  /* 当前选中这条曲线"离关键点最远有多远"：必须≈0（曲线精确穿过每个点） */
  const worstAt = () => page.evaluate(() => {
    const info = window.__dbg.lamp.info();
    const curve = info.slots.find((s) => s.slot === info.selected).curve;
    let worst = 0;
    for (const [x, y] of curve.points) {
      worst = Math.max(worst, Math.abs(window.__dbg.lamp.curveAt(x) - y));
    }
    return worst;
  });

  const fitTop = await dragFit(canvas2.y + 4);
  assert.ok(fitTop > 3.4, `拟合强度上限不够（拉到顶只有 ${fitTop}）`);
  const topProfile = await sampleProfile();
  const worstTop = await worstAt();

  const fitBottom = await dragFit(canvas2.y + canvas2.h - 4);
  assert.ok(fitBottom < 0.4, `拟合强度拉到底不是 0：${fitBottom}`);
  const bottomProfile = await sampleProfile();
  const worstBottom = await worstAt();
  await dragFit(canvas2.y + canvas2.h * 0.5);   // 收尾：回到中间档

  assert.ok(worstTop < 1e-6, `fit=${fitTop} 时曲线没穿过关键点（最大偏差 ${worstTop}）`);
  assert.ok(worstBottom < 1e-6, `fit=${fitBottom} 时曲线没穿过关键点（最大偏差 ${worstBottom}）`);
  const spread = Math.max(...topProfile.map((v, i) => Math.abs(v - bottomProfile[i])));
  assert.ok(spread > 0.02,
    `拟合强度拉满与拉到底是同一条曲线（最大差 ${spread.toFixed(4)}），滑块等于没用`);

  /* 方向：**越高越平滑**。量"峰值曲率"（相邻三点的二阶差分的最大值）：
     折线在关键点上是个尖角，峰值最大；越平滑，峰值越小。 */
  const peakCurve = (profile) => {
    let peak = 0;
    for (let i = 1; i < profile.length - 1; i++) {
      peak = Math.max(peak, Math.abs(profile[i + 1] - 2 * profile[i] + profile[i - 1]));
    }
    return peak;
  };
  const peakTop = peakCurve(topProfile);
  const peakBottom = peakCurve(bottomProfile);
  assert.ok(peakTop < peakBottom * 0.7,
    `拟合拉高没有更平滑：峰值曲率 顶=${peakTop.toFixed(4)} / 底=${peakBottom.toFixed(4)}`);

  /* ── 10. 面光长宽/三轴旋转、聚光 XY 旋转：控件 → 灯 → 辅助线 ── */
  const originalType = await page.evaluate((slot) => (
    window.__dbg.renderer.describe().lights.find((l) => l.slot === slot).type
  ), lampSlot);
  const waitType = (type) => page.waitForFunction((s, t) => (
    window.__dbg.renderer.describe().lights.find((l) => l.slot === s)?.type === t
  ), { timeout: 20000 }, lampSlot, type);

  await page.evaluate((slot) => window.__dbg.lamp.setType(slot, 'area'), lampSlot);
  await waitType('area');
  await sleep(500);
  const areaRows = await page.evaluate(() => ({
    labels: [...document.querySelectorAll('#lampCard .lrow .llab')].map((e) => e.textContent),
    rotAxes: document.querySelectorAll('#lampCard [data-param="rot"][data-axis]').length,
  }));
  assert.ok(areaRows.labels.includes('长宽') && areaRows.labels.includes('三轴旋转'),
    `面光卡片缺长宽/三轴旋转：${areaRows.labels}`);
  assert.equal(areaRows.rotAxes, 3, '面光要有 X/Y/Z 三个旋转轴');
  await page.evaluate(() => {
    const fire = (el, v) => { el.value = String(v); el.dispatchEvent(new Event('input', { bubbles: true })); };
    fire(document.querySelector('#lampCard [data-param="size"][data-axis="0"]'), 2.4);
    fire(document.querySelector('#lampCard [data-param="rot"][data-axis="2"]'), 30);
  });
  await sleep(350);
  const areaLive = await page.evaluate((slot) => ({
    v: window.__dbg.renderer.describe().lights.find((l) => l.slot === slot).value,
    gizmo: window.__dbg.lightsGizmos().slots.find((s) => s.slot === slot)?.rangeSegments,
  }), lampSlot);
  assert.ok(Math.abs(areaLive.v.size[0] - 2.4) < 0.01, `面光宽度没改：${JSON.stringify(areaLive.v)}`);
  assert.ok(Math.abs(areaLive.v.rot[2] - Math.PI / 6) < 0.01, `面光 Z 旋转没改：${JSON.stringify(areaLive.v)}`);
  assert.equal(areaLive.gizmo, 7, '面光辅助线应是矩形 4 段 + 法线 3 段');

  await page.evaluate((slot) => window.__dbg.lamp.setType(slot, 'spot'), lampSlot);
  await waitType('spot');
  await sleep(500);
  const spotRows = await page.evaluate(() => ({
    labels: [...document.querySelectorAll('#lampCard .lrow .llab')].map((e) => e.textContent),
    rotAxes: document.querySelectorAll('#lampCard [data-param="rot"][data-axis]').length,
  }));
  assert.ok(spotRows.labels.includes('朝向 XY') && !spotRows.labels.includes('靶点'),
    `聚光应只有 XY 朝向，没有靶点：${spotRows.labels}`);
  assert.equal(spotRows.rotAxes, 2, '聚光不该出现 Z 旋转轴');
  await page.evaluate(() => {
    const el = document.querySelector('#lampCard [data-param="rot"][data-axis="0"]');
    el.value = '20';
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sleep(350);
  const spotLive = await page.evaluate((slot) => ({
    v: window.__dbg.renderer.describe().lights.find((l) => l.slot === slot).value,
    gizmo: window.__dbg.lightsGizmos().slots.find((s) => s.slot === slot)?.rangeSegments,
  }), lampSlot);
  assert.ok(Math.abs(spotLive.v.rot[0] - Math.PI / 9) < 0.01,
    `聚光 X 旋转没落到灯上：${JSON.stringify(spotLive.v)}`);
  assert.equal(spotLive.gizmo, 40, '聚光辅助线应是底圈 32 + 母线 8');
  await page.evaluate((s, t) => window.__dbg.lamp.setType(s, t), lampSlot, originalType);
  await waitType(originalType);
  await sleep(300);

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log(`[lamp] ok  槽${lampSlot} 设置亮度 ${afterBase.base} · 曲线 ${afterDrag.points} 点`
    + `（12 点 ${beforeNoon}→${afterDrag.noon}）· 拟合上限 ${fitTop}`
    + `（两端差 ${spread.toFixed(3)}，穿点误差 ${worstTop.toExponential(1)}，`
    + `峰值曲率 ${peakBottom.toFixed(4)}→${peakTop.toFixed(4)}）`
    + ' · 端点联动 · 悬停读数 · 此刻实时 · 落盘');
} finally {
  await browser.close();
  fs.writeFileSync(SCENE, sceneBefore);      // 还原场景文件（这条验收写过盘）
}
