#!/usr/bin/env node
/* 像素比对：两张 PNG 的逐像素差异，输出统计 + 差异图。

   判定口径（配合 architecture.md 第 11 章）：
     · 基线复现      → --strict（任何像素不同即失败）
     · M1 迁移对齐   → --max-mean 0.02（0~1 归一化的平均差）

   用法：
     node tools/compare.mjs baseline/legacy.png .cache/actual.png --out .cache/diff.png
     node tools/compare.mjs a.png b.png --strict
*/
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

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
const [aPath, bPath] = args._;
if (!aPath || !bPath) {
  console.error('用法: node tools/compare.mjs <a.png> <b.png> [--out diff.png] [--tol 2] [--strict] [--max-mean 0.02]');
  process.exit(2);
}

const read = async p => PNG.sync.read(await fs.readFile(path.resolve(ROOT, p)));
const A = await read(aPath);
const B = await read(bPath);

if (A.width !== B.width || A.height !== B.height) {
  console.error(`尺寸不一致: ${A.width}x${A.height} vs ${B.width}x${B.height}`);
  process.exit(2);
}

const tol = Number(args.tol ?? 2);           // 单通道绝对差超过它才算"不同"
const W = A.width, H = A.height, N = W * H;
let sum = 0, max = 0, over = 0, over8 = 0;
const diff = new PNG({ width: W, height: H });
const hist = new Array(9).fill(0);

for (let i = 0, p = 0; i < N; i++, p += 4) {
  const dr = Math.abs(A.data[p] - B.data[p]);
  const dg = Math.abs(A.data[p + 1] - B.data[p + 1]);
  const db = Math.abs(A.data[p + 2] - B.data[p + 2]);
  const d = Math.max(dr, dg, db);
  sum += (dr + dg + db) / 3;
  if (d > max) max = d;
  if (d > tol) over++;
  if (d > 8) over8++;
  hist[Math.min(8, Math.floor(d / 32))]++;

  // 差异图：放大 8 倍并染红，未变区域压暗，便于肉眼定位
  const amp = Math.min(255, d * 8);
  diff.data[p] = amp;
  diff.data[p + 1] = Math.min(255, amp * 0.35);
  diff.data[p + 2] = Math.min(255, amp * 0.35);
  diff.data[p + 3] = 255;
}

const mean = sum / N / 255;             // 0~1
const pct = (over / N) * 100;
const pct8 = (over8 / N) * 100;

console.log(`A: ${aPath}`);
console.log(`B: ${bPath}`);
console.log(`尺寸 ${W}x${H}  像素 ${N}`);
console.log(`mean ${mean.toFixed(5)}   max ${max}   >${tol}: ${over} (${pct.toFixed(3)}%)   >8: ${over8} (${pct8.toFixed(3)}%)`);
console.log(`分布(0/32/64/96/128/160/192/224/255+): ${hist.join(' / ')}`);

if (args.out) {
  const outPath = path.resolve(ROOT, String(args.out));
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, PNG.sync.write(diff));
  console.log(`差异图 -> ${path.relative(ROOT, outPath)}`);
}

if (args.strict && max > 0) {
  console.error('✗ strict：存在像素差异');
  process.exit(1);
}
if (args['max-mean'] !== undefined && mean > Number(args['max-mean'])) {
  console.error(`✗ 平均差 ${mean.toFixed(5)} 超过阈值 ${args['max-mean']}`);
  process.exit(1);
}
if (args.strict || args['max-mean'] !== undefined) console.log('✓ 通过');
