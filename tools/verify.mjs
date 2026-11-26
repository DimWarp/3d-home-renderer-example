#!/usr/bin/env node
/* 一次跑完：截图 → 与基线逐机位比对 → 汇总。

   两种用法，区别只在容差：
     node tools/verify.mjs                              # 基线自检，必须完全一致（max=0）
     node tools/verify.mjs --max-mean 0.02 --url pages/interior.html --target legacy
                                                        # 迁移对齐：跟"demo 的基线"比，容许 2%

   退出码：0 全部通过 / 1 有失败 / 2 用法错误。
*/
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const viewsPath = String(args.views ?? 'baseline/views.json');
const target = String(args['vs'] ?? args.target ?? 'legacy');
const url = String(args.url ?? 'legacy/scene.html');
const baselineDir = path.resolve(ROOT, 'baseline', target);
const actualDir = path.resolve(ROOT, '.cache/actual');

const spec = JSON.parse(await fs.readFile(path.resolve(ROOT, viewsPath), 'utf8'));
const names = spec.views.map(v => v.name);

console.log(`\n▶ 截图：${url}  →  .cache/actual/`);
await run(process.execPath, [
  'tools/capture.mjs', '--url', url, '--views', viewsPath, '--outdir', '.cache/actual',
], { cwd: ROOT, stdio: 'inherit' });

const tolerance = [];
if (args.strict) tolerance.push('--strict');
if (args['max-mean'] !== undefined) tolerance.push('--max-mean', String(args['max-mean']));

console.log(`\n▶ 比对：.cache/actual/  ↔  baseline/${target}/`);
let failed = 0;
for (const name of names) {
  const a = path.join(baselineDir, `${name}.png`);
  const b = path.join(actualDir, `${name}.png`);
  const exists = await fs.access(a).then(() => true, () => false);
  if (!exists) { console.log(`  – ${name}: 缺少基线 ${path.relative(ROOT, a)}`); failed++; continue; }
  try {
    const { stdout } = await run(process.execPath, [
      'tools/compare.mjs', a, b, '--out', `.cache/diff-${name}.png`, ...tolerance,
    ], { cwd: ROOT });
    const line = stdout.split('\n').find(l => l.startsWith('mean')) ?? '';
    console.log(`  ✓ ${name.padEnd(10)} ${line}`);
  } catch (e) {
    const stdout = e.stdout ?? '';
    const line = stdout.split('\n').find(l => l.startsWith('mean')) ?? e.message;
    console.log(`  ✗ ${name.padEnd(10)} ${line}`);
    failed++;
  }
}

console.log(failed ? `\n✗ ${failed}/${names.length} 个机位未通过\n` : `\n✓ ${names.length}/${names.length} 全部通过\n`);
process.exit(failed ? 1 : 0);
