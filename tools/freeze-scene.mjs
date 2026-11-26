#!/usr/bin/env node
/* 校验"冻结场景"是否被改动过。

   基准场景 `legacy/scene.html` 是**冻结**的：它定义了基准画面。
   任何编辑（哪怕只改一行注释）都会让"基线是否还有效"变得可疑，
   所以这里记录它的 sha256，改动即报警。

   正常流程里这个脚本几乎不用跑；改完场景后跑一次，把新指纹连同新基线一起提交。

   用法：
     node tools/freeze-scene.mjs            # 校验并更新指纹
     node tools/freeze-scene.mjs --check    # 只校验，不一致则退出码 1（CI 用）
*/
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const file = path.join(ROOT, 'legacy/scene.html');
const metaPath = path.join(ROOT, 'legacy/SCENE.json');

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');

const buf = await fs.readFile(file);
const sha = crypto.createHash('sha256').update(buf).digest('hex');
const prev = JSON.parse(await fs.readFile(metaPath, 'utf8').catch(() => 'null'));

if (checkOnly) {
  if (!prev) { console.error('[scene] 缺少 legacy/SCENE.json，先跑一次 node tools/freeze-scene.mjs'); process.exit(1); }
  if (prev.sha256 !== sha) {
    console.error('[scene] ✗ 冻结场景已被改动，基线失效，必须重录 baseline/legacy/*.png');
    console.error(`        记录 ${prev.sha256.slice(0, 16)}…  实际 ${sha.slice(0, 16)}…`);
    process.exit(1);
  }
  console.log('[scene] ✓ 未改动');
  process.exit(0);
}

const changed = prev && prev.sha256 !== sha;
await fs.writeFile(metaPath, JSON.stringify({
  file: 'legacy/scene.html',
  sha256: sha,
  bytes: buf.length,
  frozenAt: new Date().toISOString(),
  note: '冻结的基准场景。改动它 = 基线失效，必须重录 baseline/legacy/*.png 并一起提交。',
}, null, 2) + '\n');

console.log(`[scene] legacy/scene.html  ${(buf.length / 1024).toFixed(0)}KB  sha256=${sha.slice(0, 16)}…`);
console.log(changed
  ? '[scene] ⚠ 指纹已变化：如果这是有意的改动，请重录基线：npm run baseline:legacy'
  : '[scene] 指纹未变');
