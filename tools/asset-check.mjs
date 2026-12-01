/**
 * 验收：GLB 资产的"删物件 / 删文件"往返不再卡死加载。
 *
 * 起因：用户在编辑器里导入素材、删掉物件、又从磁盘删了 GLB —— 刷新后
 * HUD 永远停在「加载素材 …」。两层 bug：
 *   1. deleteSelected 只删 item，spec.glb 留下孤儿资产条目；
 *   2. buildFromSpec 无条件加载所有 GLB 条目，孤儿 404 且顶层没 catch。
 *
 * 断言（纯页面内验证，不写仓库文件）：
 *   · 场景里存在的 GLB 文件都能加载，HUD 到「就绪」、零告警
 *   · spec.glb 里没有"没有任何 item 引用"的孤儿条目
 *   · 复制一个不存在的 GLB 条目（模拟用户删了文件）：刷新仍可用，孤儿不加载
 *   · 在用的 GLB 文件缺失时：HUD 显示明确的"装配失败 + 恢复方法"，不再卡住
 *
 * 用法：node tools/asset-check.mjs [url]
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

  const state = await page.evaluate(() => {
    const d = window.__dbg;
    const used = new Set(d.spec.items.map((p) => p.asset));
    const orphan = Object.keys(d.spec.glb).filter((k) => !used.has(k));
    return { objects: d.objects.length, glb: Object.keys(d.spec.glb), orphan,
      warnings: d.warnings.length, ready: document.getElementById('hud').textContent.includes('就绪') };
  });
  assert.deepEqual(state.orphan, [], `spec.glb 还有孤儿条目：${state.orphan.join(', ')}`);
  assert.ok(state.objects > 0, '物件没装配出来');
  assert.equal(state.warnings, 0, '场景有告警');

  /* ── 1. 孤儿条目 + 磁盘文件不存在：刷新必须照常可用 ── */
  await page.evaluate(() => {
    const d = window.__dbg;
    d.spec.glb['__deleted_asset__'] = {
      file: 'imported/__definitely_missing__.glb', up: 'y', uvMeters: [1, 1], center: 'xz-floor-y',
    };
  });
  await page.evaluate(() => window.__dbg.reload());
  await page.waitForFunction(() => document.getElementById('hud')?.textContent.includes('就绪'), {
    timeout: 90000,
  });
  const afterOrphan = await page.evaluate(() => ({
    objects: window.__dbg.objects.length,
    hud: document.getElementById('hud').textContent,
  }));
  assert.ok(afterOrphan.objects > 0, '孤儿 GLB 让装配挂了');
  assert.ok(!afterOrphan.hud.includes('装配失败'), '孤儿条目不该触发装配失败');

  /* ── 2. 删掉最后一件在用资产，孤儿资产定义应被自动清理 ── */
  const deleted = await page.evaluate(async () => {
    const d = window.__dbg;
    const item = d.spec.items.find((p) => p.asset === 'wardrobe' && !p.fixed);
    if (!item) return { skipped: true };
    d.select(item.id);
    document.getElementById('objDelete')?.click();
    await new Promise((r) => setTimeout(r, 500));
    return { skipped: false, stillHasGlb: Boolean(d.spec.glb[item.asset]),
      stillHasItem: d.spec.items.some((p) => p.asset === item.asset) };
  });
  if (!deleted.skipped) {
    assert.equal(deleted.stillHasItem, false, '物件没删掉');
    assert.equal(deleted.stillHasGlb, false, '最后一件用它的物件删了，spec.glb 条目却没清');
  }

  /* ── 3. 在用的 GLB 文件缺失：HUD 必须说出失败与恢复方法，不静默卡死 ── */
  const missing = await page.evaluate(async () => {
    const d = window.__dbg;
    const used = d.spec.items.find((p) => d.spec.glb[p.asset]);
    d.spec.glb[used.asset].file = 'imported/__definitely_missing__.glb';
    await d.reload().catch(() => {});
    return { hud: document.getElementById('hud').textContent };
  });
  assert.ok(missing.hud.includes('装配失败'), `在用 GLB 缺失时 HUD 没报错：${missing.hud.slice(0, 120)}`);
  assert.ok(missing.hud.includes('恢复方法'), '错误提示里没有恢复方法');
  assert.ok(missing.hud.includes('__definitely_missing__.glb'), '错误提示没说清是哪个文件');

  console.log('[asset] ok  孤儿 GLB 不阻塞加载 · 删除物件清理资产定义 · 缺失文件明确报错不卡死');
} finally {
  await browser.close();
}
