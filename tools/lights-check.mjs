/**
 * 验收：光源实体（"开启光源编辑"按钮）。
 *
 * 两层：
 *   1. 几何（纯数据，不需要 WebGL）：一盏灯画成什么；
 *   2. 页面（`--page` 或给个 url）：按钮真的能开关、画的是该画的槽、图标屏幕恒定。
 *
 * 几何这一层的口径是"看得懂"：
 *   · 点光 = 米字图标（3 条穿心轴 + 8 条斜线 = 14 条半线）+ 以灯为心的球线框
 *     （8 条经线 × 24 段 + 赤道 32 段 = 224 段，半径 = distance，与灯高无关）
 *   · 锥光 = 顶点图标 + 真锥体（母线 + 底圈），底圈半径 = tan(半角) × 长度
 *   · 面光 = 真实矩形 + 一条法线箭头（朝 -Z，和 three 的 lookAt 同向）
 *   · 太阳 / 月亮 / 半球光 = 不画（它们没有位置）
 *
 * 用法：node tools/lights-check.mjs [url]
 */
import assert from 'node:assert/strict';
import {
  asteriskPositions, ringPositions, spherePositions, conePositions, rectPositions,
  directionFromRot, rotFromTarget, gizmoGeometry, gizmoWanted,
} from '../pages/lights.js';

const segs = (arr) => arr.length / 6;

/* ── 点光：米字 ───────────────────────────────────────────────────── */
const star = asteriskPositions(1);
assert.equal(segs(star), 14, `米字应是 3 轴(6) + 8 斜 = 14 段，实际 ${segs(star)}`);
for (let i = 0; i < segs(star); i++) {
  /* 每条线段都从原点出发：交于一点，这是"点光源"唯一正确的画法 */
  for (let k = 0; k < 3; k++) assert.equal(star[i * 6 + k], 0, `第 ${i} 段的起点不在原点`);
  const len = Math.hypot(star[i * 6 + 3], star[i * 6 + 4], star[i * 6 + 5]);
  assert.ok(Math.abs(len - 1) < 1e-6, `第 ${i} 段长度 ${len}，单位图标应为 1`);
}

/* ── 点光包围圈：8 经线 + 1 赤道，球心在灯上 ──────────────────────── */
const sphere = spherePositions(2);
assert.equal(segs(sphere), 8 * 24 + 32, '球线框段数不对（8 经线×24 + 赤道 32）');
for (let i = 0; i < segs(sphere); i++) {
  const [x0, y0, z0, x1, y1, z1] = sphere.slice(i * 6, i * 6 + 6);
  assert.ok(Math.abs(Math.hypot(x0, y0, z0) - 2) < 1e-6, '球线框半径不对');
  assert.ok(Math.abs(Math.hypot(x1, y1, z1) - 2) < 1e-6, '球线框半径不对');
}
/* 8 条经线 = 8 条从北极到南极的半圆。早先按"完整大圆"画了 8 圈，
   看起来是 16 条经线；这里钉住半圆口径，防止又改回去。 */
const azimuths = new Set();
for (let k = 0; k < 8; k++) {
  const off = k * 24 * 6;
  assert.ok(Math.abs(sphere[off + 2] - 2) < 1e-6, `第 ${k} 条经线没从北极出发`);
  assert.ok(Math.abs(sphere[off + 23 * 6 + 5] + 2) < 1e-6, `第 ${k} 条经线没到南极`);
  const x = sphere[off + 3];
  const y = sphere[off + 4];
  assert.ok(x * x + y * y > 1e-6, `第 ${k} 条经线贴着极轴，没有方位角`);
  azimuths.add(Math.round(Math.atan2(y, x) * 1e6));
}
assert.equal(azimuths.size, 8, '8 条经线应落在 8 个不同方位角上（不是 8 个完整大圆 = 16 条）');
/* 赤道在 z=0；每条经线都过两极（±r）。不投影到地面，灯高不参与计算。 */
const equator = sphere.slice(8 * 24 * 6);
assert.equal(segs(equator), 32, '赤道段数不对');
for (let i = 0; i < segs(equator); i++) {
  assert.ok(Math.abs(equator[i * 6 + 2]) < 1e-6 && Math.abs(equator[i * 6 + 5]) < 1e-6, '赤道不在 XY 平面');
}
assert.deepEqual(spherePositions(2, 0), ringPositions(2, 0), '经线为 0 时只剩赤道');

/* ── 聚光 XY 旋转：基准 -Z，与 target 口径互逆 ─────────────────────── */
for (const rot of [[0, 0], [0.3, -0.7], [-0.55, 1.2]]) {
  const d = directionFromRot(rot);
  assert.ok(Math.abs(Math.hypot(...d) - 1) < 1e-9, '方向应归一化');
  const back = rotFromTarget([0, 0, 0], d);
  assert.ok(Math.abs(back[0] - rot[0]) < 1e-9 && Math.abs(back[1] - rot[1]) < 1e-9,
    `XY 旋转与方向互逆失败：${rot} → ${d} → ${back}`);
}

/* ── 锥光：底圈半径 = tan(半角) × 距离 ────────────────────────────── */
const cone = conePositions(30, 4);
assert.equal(cone.radius, Math.tan((30 * Math.PI) / 180) * 4);
assert.equal(segs(cone.positions), 32 + 8, '锥体应是底圈 32 段 + 8 条母线');
/* 母线从原点出去，落在 z=distance 的底圈上 */
const base = cone.positions.slice(32 * 6);
for (let i = 0; i < 8; i++) {
  assert.equal(base[i * 6], 0);
  assert.equal(base[i * 6 + 1], 0);
  assert.equal(base[i * 6 + 2], 0);
  assert.ok(Math.abs(base[i * 6 + 5] - 4) < 1e-6, '母线末端不在锥底平面上');
}

/* ── 面光：矩形 + 法线箭头朝 -Z ───────────────────────────────────── */
const rect = rectPositions(2, 1, 0.5);
assert.equal(segs(rect), 7, '面光应是矩形 4 段 + 箭头 3 段');
const arrow = rect.slice(4 * 6);
assert.ok(arrow[5] < 0, `法线箭头应朝 -Z（three 的 lookAt 同向），实际 z=${arrow[5]}`);
/* 四个角都在 z=0 的平面上，宽 2 高 1 */
const xs = [];
const ys = [];
for (let i = 0; i < 4; i++) {
  xs.push(rect[i * 6], rect[i * 6 + 3]);
  ys.push(rect[i * 6 + 1], rect[i * 6 + 4]);
}
assert.equal(Math.max(...xs) - Math.min(...xs), 2);
assert.equal(Math.max(...ys) - Math.min(...ys), 1);

/* ── 组合：哪些类型画、画多少 ─────────────────────────────────────── */
assert.deepEqual(
  ['point', 'spot', 'area', 'sun', 'hemi'].map(gizmoWanted),
  [true, true, true, false, false],
  '只有有位置的灯才画',
);
const g = {
  point: gizmoGeometry({ type: 'point', distance: 5 }),
  spot: gizmoGeometry({ type: 'spot', angleDeg: 45, distance: 2 }),
  area: gizmoGeometry({ type: 'area', size: [2, 1] }),
  sun: gizmoGeometry({ type: 'sun' }),
};
assert.equal(segs(g.point.icon), 14);
assert.equal(segs(g.point.range), 8 * 24 + 32, '点光要画出 8 经线 + 赤道的包围圈');
assert.deepEqual(
  gizmoGeometry({ type: 'point', distance: 5, pos: [0, 0, 3] }).range,
  g.point.range,
  '球线框不能按灯高投影成地面圆',
);
assert.equal(segs(g.spot.icon), 14);
assert.equal(g.spot.radius, Math.tan((45 * Math.PI) / 180) * 2);
assert.equal(segs(g.spot.range), 40);
assert.equal(g.area.icon, null, '面光不需要米字图标，矩形自己就说明了位置与朝向');
assert.equal(segs(g.area.range), 7);
assert.deepEqual(g.sun, { icon: null, range: null, radius: 0 }, '太阳不画');

/* 没写 distance 的锥光也要有长度，否则"朝哪照"看不出来 */
assert.ok(gizmoGeometry({ type: 'spot', angleDeg: 30 }).range.length > 0, '锥光缺 distance 时要给个默认长度');

console.log('[lights] geom ok  米字 14 段交于一点 · 点光 8 经线+赤道球线框 · 锥体母线/底圈 · 面光朝 -Z · 太阳不画');

/* ── 页面：按钮 / 画哪些槽 / 图标屏幕恒定 ───────────────────────────── */
const url = process.argv[2];
if (url) {
  const puppeteer = (await import('puppeteer-core')).default;
  const { resolveBrowser, argsFor } = await import('./browser.mjs');
  const browser = await puppeteer.launch({
    executablePath: resolveBrowser(),
    headless: 'new',
    args: argsFor({ software: false }),
    defaultViewport: { width: 1100, height: 700, deviceScaleFactor: 1 },
  });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url, { waitUntil: 'load', timeout: 120000 });
    await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });
    await new Promise((r) => setTimeout(r, 1500));

    const off = await page.evaluate(() => window.__dbg.lightsGizmos());
    assert.equal(off.visible, false, '光源实体默认应该是关的（不能一进来就糊一层线）');
    assert.ok(off.slots.length > 0, '这个场景没有可画的灯，验收没意义');

    await page.click('#edLights');
    await new Promise((r) => setTimeout(r, 600));
    const on = await page.evaluate(() => window.__dbg.lightsGizmos());
    assert.equal(on.visible, true, '点了"开启光源编辑"没打开');
    assert.deepEqual(on.slots.map((s) => s.type), off.slots.map((s) => s.type));
    for (const s of on.slots) {
      if (s.type === 'point') {
        assert.equal(s.iconSegments, 14, `点光 ${s.slot} 的米字段数不对：${s.iconSegments}`);
        assert.equal(s.rangeSegments, 8 * 24 + 32, `点光 ${s.slot} 没有画包围球线框`);
      } else if (s.type === 'spot') {
        assert.equal(s.iconSegments, 14);
        assert.equal(s.rangeSegments, 40, '锥光应画底圈 32 + 母线 8');
      }
    }
    /* 太阳/月亮/半球光不该出现在列表里 */
    assert.deepEqual(on.slots.filter((s) => s.type === 'sun' || s.type === 'hemi' || s.type === 'moon'), [],
      '太阳/月亮/半球光没有位置，不该画实体');

    /* 按钮文案要能看出来当前是哪一档；再点一次要关掉 */
    assert.equal(await page.evaluate(() => document.getElementById('edLights').textContent), '关闭光源编辑');
    await page.click('#edLights');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await page.evaluate(() => window.__dbg.lightsGizmos())).visible, false, '再点一次没关掉');

    /* 图标是恒定像素：同一个图标在远近两个机位下，投影后的屏幕尺寸必须一样 */
    const px = await page.evaluate(async () => {
      const d = window.__dbg;
      d.toggleLights(true);
      const g = d.renderer.overlay.getObjectByName('lights-gizmo');
      const holder = g.children.find((c) => c.name.startsWith('light:'));
      const line = holder.children.find((c) => c.type === 'LineSegments2');
      const H = d.renderer.overlay.parent ? 700 : 700;   // 视口高度（px）
      const sizeAt = () => {
        /* 图标局部半径 1，乘上它自己的 scale 就是世界半径；按视口高度换成像素 */
        const s = line.scale.x;
        const dist = d.camera.position.distanceTo(new d.THREE.Vector3().setFromMatrixPosition(holder.matrixWorld));
        return (s / dist) * (H / (2 * Math.tan((d.camera.fov * Math.PI) / 360)));
      };
      const far = sizeAt();
      const p = new d.THREE.Vector3().setFromMatrixPosition(holder.matrixWorld);
      d.camera.position.set(p.x + 3, p.y + 1, p.z + 3);
      d.camera.updateMatrixWorld(true);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return [far, sizeAt()];
    });
    assert.ok(Math.abs(px[0] - px[1]) < 2, `图标没有屏幕恒定：远 ${px[0].toFixed(1)}px / 近 ${px[1].toFixed(1)}px`);

    assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
    console.log(`[lights] page ok  ${on.slots.length} 盏：`
      + `${on.slots.map((s) => `${s.type}#${s.slot}`).join(' ')} · 按钮可开关 · 图标 ${px[0].toFixed(0)}px 恒定`);
  } finally {
    await browser.close();
  }
}
