/**
 * 验收：程序化 box 的 UV 必须按**每个面自己的物理尺寸**铺（米制 UV）。
 *
 * 回归点：地板 8×0.12×4m，旧代码对六个面统一乘 uvMeters=[8,4]：
 *   顶面 8×4 UV 对应 8×4m 是对的，但 12cm 厚的侧边也被拉成 8×4 UV
 *   → V 方向 4 个 UV 单位挤在 0.12m 上，骨料被压扁 33 倍，低机位看是横向长条。
 *
 * 判据：逐面读 geometry 的 uv/normal，UV 跨度必须等于该面的真实边长：
 *   ±X 面（法线 x）：u=z 方向 = d.h，v=y 方向 = d.d
 *   ±Y 面（法线 y）：u=x 方向 = d.w，v=z 方向 = d.h
 *   ±Z 面（法线 z）：u=x 方向 = d.w，v=y 方向 = d.d
 * 同时断言 IR 的 uvMeters=[1,1]（几何 UV 已是米，库不能再乘一次）。
 */
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const URL = process.env.SHOWROOM_URL ?? 'http://localhost:5178/pages/showroom.html';
const browser = await puppeteer.launch({
  executablePath: resolveBrowser(), headless: 'new',
  args: argsFor({ software: false }), defaultViewport: { width: 1280, height: 720 },
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(URL, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  const faces = await page.evaluate(() => {
    const d = window.__dbg;
    const out = [];
    for (const [id, spec] of Object.entries(d.spec.shapes)) {
      if (spec.type !== 'box') continue;
      const g = d.assets[id]?.geometry;
      if (!g) continue;
      const uv = g.getAttribute('uv'), n = g.getAttribute('normal');
      const byFace = {};
      for (let i = 0; i < uv.count; i++) {
        const nx = Math.abs(n.getX(i)), ny = Math.abs(n.getY(i));
        const key = nx > 0.5 ? 'X' : ny > 0.5 ? 'Y' : 'Z';
        const f = byFace[key] ??= { uMin: Infinity, uMax: -Infinity, vMin: Infinity, vMax: -Infinity };
        f.uMin = Math.min(f.uMin, uv.getX(i)); f.uMax = Math.max(f.uMax, uv.getX(i));
        f.vMin = Math.min(f.vMin, uv.getY(i)); f.vMax = Math.max(f.vMax, uv.getY(i));
      }
      out.push({
        id, size: [spec.w, spec.d, spec.h], uvMeters: d.assets[id].uvMeters,
        X: byFace.X && [byFace.X.uMax - byFace.X.uMin, byFace.X.vMax - byFace.X.vMin],
        Y: byFace.Y && [byFace.Y.uMax - byFace.Y.uMin, byFace.Y.vMax - byFace.Y.vMin],
        Z: byFace.Z && [byFace.Z.uMax - byFace.Z.uMin, byFace.Z.vMax - byFace.Z.vMin],
      });
    }
    return out;
  });

  assert.ok(faces.length >= 5, `程序化 box 太少（${faces.length}），验收没意义`);
  const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-4, `${msg}: ${a} ≠ ${b}`);
  for (const f of faces) {
    const [w, d, h] = f.size;
    assert.deepEqual(f.uvMeters, [1, 1], `${f.id}: 几何 UV 已是米，IR 不能再乘一次`);
    near(f.X[0], h, `${f.id} ±X 面 u 应等于进深方向 d.h`);
    near(f.X[1], d, `${f.id} ±X 面 v 应等于高度方向 d.d`);
    near(f.Y[0], w, `${f.id} 顶面 u 应等于宽度 d.w`);
    near(f.Y[1], h, `${f.id} 顶面 v 应等于进深方向 d.h`);
    near(f.Z[0], w, `${f.id} ±Z 面 u 应等于宽度 d.w`);
    near(f.Z[1], d, `${f.id} ±Z 面 v 应等于高度方向 d.d`);
  }
  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log(`[uv] ok  ${faces.length} 个 box 逐面 UV = 真实米制尺寸 · IR uvMeters=[1,1] 不重复乘`);
} finally {
  await browser.close();
}
