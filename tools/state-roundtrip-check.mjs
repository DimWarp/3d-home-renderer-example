/**
 * 验收：渲染参数快照（`getRenderState` / `setRenderState`）与拆分持久化。
 *
 * 断言的是"重复导入导出不会攒出脏数据"这件事，以及场景/视角两个文件的边界：
 *   · 快照每次现算、连导两次逐字节相同；不含派生参数（dofFocus）
 *   · 导出 → 重置 → 应用 → 再导出，逐字节相同
 *   · 缺失 = 不动：只给一个键的快照不会把别的键重置掉
 *   · 未知键合并成一条告警，认得的键照常生效
 *   · 场景文件里没有观看设置；视角文件里没有场景内容
 *   · 复制/下载共用的那份 bundle = scene + view，两次导出相同
 *
 * 用法：node tools/state-roundtrip-check.mjs [url]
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
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  /* ── 1. 快照的键 = setRender 的键，不含派生值 ── */
  const shape = await page.evaluate(() => {
    const s = window.__dbg.getRenderState();
    return {
      version: s.version,
      keys: Object.keys(s.params).sort(),
      derived: window.__dbg.describe().params.filter((p) => p.derived).map((p) => p.key),
    };
  });
  assert.equal(shape.version, 1, '快照版本应为 1');
  for (const k of ['aoStrength', 'bloomStrength', 'msaa', 'dprCap', 'shadowAlgorithm',
    'toneMapping', 'exposure', 'background', 'environment', 'gradeContrast', 'toneA']) {
    assert.ok(shape.keys.includes(k), `快照缺 ${k}`);
  }
  for (const k of shape.derived) {
    assert.equal(shape.keys.includes(k), false, `派生参数 ${k} 不该进快照`);
  }

  /* ── 2. 不缓存：连导两次逐字节相同 ── */
  const twice = await page.evaluate(() => [
    JSON.stringify(window.__dbg.getRenderState()),
    JSON.stringify(window.__dbg.getRenderState()),
  ]);
  assert.equal(twice[0], twice[1], '连导两次结果不一致（说明库里缓存了一份会漂的快照）');

  /* ── 3. 往返：导出 → 重置 → 应用 → 再导出 ── */
  const trip = await page.evaluate(() => {
    const d = window.__dbg;
    d.setRender({ exposure: 1.23, gradeContrast: 1.2, toneMapping: 'agx', shadowAlgorithm: 'vsm' });
    const first = JSON.stringify(d.getRenderState());
    d.renderer.resetRenderState();
    const reset = d.getRenderState().params.exposure;
    d.setRenderState(JSON.parse(first));
    return { first, second: JSON.stringify(d.getRenderState()), reset };
  });
  assert.equal(trip.reset, 0.93, '重置应回到出厂曝光 0.93');
  assert.equal(trip.second, trip.first, '往返之后快照变了（脏数据）');

  /* ── 4. 缺失 = 不动；未知键合并成一条 ── */
  const partial = await page.evaluate(() => {
    const d = window.__dbg;
    d.setRender({ exposure: 1.4, gradeVignette: 0.1 });
    const w = d.setRenderState({ version: 1, params: { exposure: 0.8, bogusA: 1, bogusB: 2 } });
    return {
      exposure: d.getRenderState().params.exposure,
      gradeVignette: d.getRenderState().params.gradeVignette,
      unknown: w.filter((x) => x.code === 'STATE_UNKNOWN_KEY').length,
    };
  });
  assert.equal(partial.exposure, 0.8, '给了的键应生效');
  assert.equal(partial.gradeVignette, 0.1, '没给的键不该被重置');
  assert.equal(partial.unknown, 1, '多个未知键应合并成一条告警');

  /* ── 5. 场景文件没有观看设置；视角文件没有场景内容 ── */
  const files = await page.evaluate(async () => {
    const scene = await (await fetch('../scenes/showroom.json', { cache: 'no-store' })).json();
    const view = await (await fetch('../scenes/showroom.view.json', { cache: 'no-store' })).json();
    return { sceneEnv: scene.env, sceneKeys: Object.keys(scene), viewKeys: Object.keys(view) };
  });
  assert.deepEqual(files.sceneEnv, { preset: files.sceneEnv.preset },
    `场景文件的 env 只该留 preset，实际 ${JSON.stringify(files.sceneEnv)}`);
  for (const k of ['cam', 'render', 'mood']) {
    assert.ok(files.viewKeys.includes(k), `视角文件缺 ${k}`);
  }
  for (const k of ['items', 'materials', 'lights', 'shapes']) {
    assert.equal(files.sceneKeys.includes(k), true, `场景文件缺 ${k}`);
    assert.equal(files.viewKeys.includes(k), false, `场景内容 ${k} 不该进视角文件`);
  }
  for (const k of ['cam', 'render', 'mood']) {
    assert.equal(files.sceneKeys.includes(k), false, `观看设置 ${k} 不该进场景文件`);
  }

  /* ── 6. 复制/下载共用 bundle：两次导出相同，且就是 scene + view ── */
  const bundle = await page.evaluate(() => [
    JSON.stringify(window.__dbg.exportBundle()),
    JSON.stringify(window.__dbg.exportBundle()),
  ]);
  assert.equal(bundle[0], bundle[1], '两次导出不一致');
  const parsed = JSON.parse(bundle[0]);
  assert.ok(parsed.scene && parsed.view, 'bundle 里应有 scene 与 view 两份');
  assert.equal(parsed.view.cam.pos.length, 3, 'view 里要有机位');

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log(`[state] ok  快照 ${shape.keys.length} 键 · 不缓存 · 往返一致 · 缺失不动 · 未知合并 · 场景/视角分文件`);
} finally {
  await browser.close();
}
