/**
 * 验收：开发期场景编辑器（导入本地 GLB / 保存回本地）。
 *
 * 这是唯一会**改仓库文件**的检查，所以自己给自己兜底：
 *   · 开始时备份 `scenes/showroom.json` 与 `assets/imported/` 状态
 *   · 结束时无条件恢复（哪怕断言失败）
 *
 * 断言：
 *   1. 开发服务器接了写接口（`/__editor/ping`）
 *   2. 保存是**幂等**的：连存两次，字节一致（说明运行时状态→JSON 没有抖动）
 *   3. 保存出来的 JSON 仍能被页面自己装配（reload 后物件数不变、无 pageerror）
 *   4. 导入 GLB：文件真的落到 `assets/imported/`，场景里新增一件，
 *      场景 JSON 里记的是**相对路径**（`imported/xxx.glb`），不是 blob/绝对路径
 *   5. 导入后保存 → 再 reload → 新物件还在（往返闭环）
 *
 * 用法：node tools/editor-check.mjs [url]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SCENE = path.join(ROOT, 'scenes/showroom.json');
const IMPORT_DIR = path.join(ROOT, 'assets/imported');
const SRC_GLB = path.join(ROOT, 'assets/lighting/argon_4704_wall_lamp.glb');
const url = process.argv[2] ?? 'http://localhost:5178/pages/showroom.html';

const backup = await fs.readFile(SCENE);
const importedBefore = await fs.readdir(IMPORT_DIR).catch(() => []);
let restored = false;

async function restore() {
  if (restored) return;
  restored = true;
  await fs.writeFile(SCENE, backup);
  const now = await fs.readdir(IMPORT_DIR).catch(() => []);
  for (const f of now) {
    if (!importedBefore.includes(f)) await fs.rm(path.join(IMPORT_DIR, f), { force: true });
  }
  if (!importedBefore.length) await fs.rm(IMPORT_DIR, { recursive: true, force: true }).catch(() => {});
}

const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({ software: false }),
  defaultViewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
});

try {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });

  await page.goto(url, { waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction(() => window.__dbg?.objects?.length > 0, { timeout: 90000 });

  const api = await page.evaluate(() => window.__dbg.editorApi());
  assert.equal(api, true, '开发服务器没接写接口：先 npm run dev，再从 localhost 打开页面');

  const items0 = await page.evaluate(() => window.__dbg.objects.length);

  /* ── 1. 保存幂等 ── */
  await page.evaluate(() => window.__dbg.saveScene());
  await page.waitForFunction(() => document.getElementById('edStatus')?.dataset.kind === 'ok',
    { timeout: 30000 });
  const first = await fs.readFile(SCENE, 'utf8');
  const firstJson = JSON.parse(first);
  assert.equal(firstJson.items.length, items0, '保存后物件数变了');
  assert.ok(first.endsWith('\n'), '场景文件应以换行结尾（git diff 干净）');

  await page.evaluate(() => window.__dbg.saveScene());
  await page.waitForFunction(() => document.getElementById('edStatus')?.dataset.kind === 'ok',
    { timeout: 30000 });
  const second = await fs.readFile(SCENE, 'utf8');
  assert.equal(second, first, '连续保存两次内容不一致：运行时状态回写有抖动');

  /* 存出来的东西必须还能被自己装配 —— 往返一次，物件数不能变 */
  await page.evaluate(() => window.__dbg.reload());
  await page.waitForFunction((n) => window.__dbg.objects.length === n, { timeout: 90000 }, items0);

  /* ── 2. 导入本地 GLB ── */
  const input = await page.$('#edFile');
  assert.ok(input, '找不到导入输入框');
  await input.uploadFile(SRC_GLB);
  await page.waitForFunction((n) => window.__dbg.objects.length === n + 1, { timeout: 120000 }, items0);

  const imported = await page.evaluate(() => {
    const sp = window.__dbg.spec;
    const it = sp.items[sp.items.length - 1];
    return { item: it, glb: sp.glb[it.asset], selected: window.__dbg.selected() };
  });
  assert.equal(imported.selected, imported.item.id, '导入后应该选中新物件');
  assert.ok(!/^(blob:|[A-Za-z]:\\|\/)/.test(imported.glb.file),
    `场景里必须记相对路径，实际：${imported.glb.file}`);
  assert.ok(imported.glb.file.startsWith('imported/'), `应落到 assets/imported/，实际 ${imported.glb.file}`);

  const written = await fs.stat(path.join(ROOT, 'assets', imported.glb.file));
  assert.ok(written.size > 1000, '导入的 GLB 没有真的写到 assets/');

  /* ── 3. 存盘 → 重载，新物件还在 ── */
  await page.evaluate(() => window.__dbg.saveScene());
  await page.waitForFunction(() => document.getElementById('edStatus')?.dataset.kind === 'ok',
    { timeout: 30000 });
  const saved = JSON.parse(await fs.readFile(SCENE, 'utf8'));
  assert.equal(saved.items.length, items0 + 1, '保存的场景里没有新物件');
  assert.equal(saved.glb[imported.item.asset].file, imported.glb.file);

  await page.reload({ waitUntil: 'load', timeout: 120000 });
  await page.waitForFunction((n) => window.__dbg?.objects?.length === n, { timeout: 90000 }, items0 + 1);

  assert.deepEqual(errors, [], `页面报错：${errors.join(' | ')}`);
  console.log(`[editor] ok  保存幂等 · 导入 ${imported.glb.file} · 往返后 ${items0 + 1} 件`);
} finally {
  await browser.close();
  await restore();
}
