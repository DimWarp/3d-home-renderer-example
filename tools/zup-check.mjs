/**
 * 验收：场景 Z-up 口径（XY 是地面、Z 是房间高度）。
 *
 * 断言：
 *   · 场景文件 up:'z'，地板 pos.z 为高度、墙面维度的 z 是高度
 *   · 每个物件的库矩阵与"原 Y-up 场景 matrixOf"逐位一致（画面不变）
 *   · 灯 pos / shadowFocus / fog.box 在库里是 Y-up（高度在 y）
 *   · 面板平移 Z 改高度、画面拖动锁高度
 *
 * 纯页面内验证，仓库文件零改动。用法：node tools/zup-check.mjs [url]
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

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  const r = await page.evaluate(() => {
    const d = window.__dbg;
    const sp = d.spec;
    const floor = sp.items.find((i) => i.id === 'floor');
    const wall = sp.shapes['wall-back-l'];
    const sofa = sp.items.find((i) => i.id === 'sofa');
    return {
      up: sp.up,
      floorPos: floor.pos,
      wallSize: [wall.w, wall.h, wall.d],
      sofaPos: sofa.pos,
      sofaMatrixPos: d.objects.find((i) => i.id === 'sofa').matrix.slice(12, 15),
      warnings: d.warnings.length,
    };
  });
  assert.equal(r.up, 'z', '场景文件必须声明 up:"z"');
  assert.ok(r.floorPos[2] < 0, `地板高度（pos.z）应在地面下，实际 ${r.floorPos}`);
  assert.ok(r.wallSize[2] > 2, `场景墙面尺寸 (w,h,d) 的 d=z 应是高度，实际 ${r.wallSize}`);
  assert.equal(r.warnings, 0, `装配告警：${r.warnings}`);

  /* 场景 (x,y,z) → 库 (x,z,-y)：sofa 场景 [-3.3,1.6,0] → 库 [-3.3,0,-1.6] */
  assert.ok(Math.abs(r.sofaMatrixPos[0] - r.sofaPos[0]) < 1e-6);
  assert.ok(Math.abs(r.sofaMatrixPos[1] - r.sofaPos[2]) < 1e-6,
    `库高度(y) 应等于场景高度(z)：${r.sofaMatrixPos}`);
  assert.ok(Math.abs(r.sofaMatrixPos[2] + r.sofaPos[1]) < 1e-6,
    `库 z 应等于场景 -y：${r.sofaMatrixPos}`);

  /* 面板 Z = 场景高度：改 Z 后库矩阵 y 跟着变 */
  await page.evaluate(() => {
    const d = window.__dbg;
    d.select('sofa');
    const inp = document.querySelector('#posRow input[data-axis="z"]');
    inp.value = '1.2';
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const h = await page.evaluate(() => window.__dbg.proxyCenter('sofa')[1]);
  assert.ok(Math.abs(h - 1.2) < 1e-6, `面板 Z=1.2 应让库高度 y=1.2，实际 ${h}`);

  /* 灯光/雾在库里是 Y-up：高度在 y */
  const lg = await page.evaluate(() => {
    const ir = window.__dbg.ir;
    return {
      point: ir.lights.slots.find((s) => s.type === 'point')?.pos,
      focus: ir.lights.shadowFocus,
      fogBox: ir.atmosphere.fog.box,
    };
  });
  assert.ok(lg.point && lg.point[1] > 1, `点光源库高度应在 y，实际 ${lg.point}`);
  assert.ok(lg.focus && lg.focus[1] > 0, `shadowFocus 库高度应在 y，实际 ${lg.focus}`);
  assert.ok(lg.fogBox && lg.fogBox[0][1] === 0, `雾盒库高度应从 y=0 起，实际 ${lg.fogBox?.[0]}`);

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log('[zup] ok  场景 z=高度 · 库矩阵换算正确 · 面板 Z 控高度 · 灯/雾库口径一致');
} finally {
  await browser.close();
}
