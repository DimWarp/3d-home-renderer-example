#!/usr/bin/env node
/* 扫描 assets/ 里的 glb，输出一张"体检表"：面数、材质槽、动画、贴图、包围盒尺寸。

   只解析 GLB 的 JSON chunk，不读二进制 —— 快，且不需要任何依赖。

   用法：
     node tools/inspect-assets.mjs                  # 打印到终端
     node tools/inspect-assets.mjs --out .cache/inv.md
*/
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const ASSETS = path.join(ROOT, 'assets');
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? path.resolve(ROOT, args[outIdx + 1]) : null;

const EXT = new Set(['.glb', '.gltf']);

async function walk(dir, acc = []) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(p, acc);
    else if (EXT.has(path.extname(e.name).toLowerCase())) acc.push(p);
  }
  return acc;
}

function readGlbJson(buf) {
  if (buf.readUInt32LE(0) !== 0x46546c67) throw new Error('magic 不是 glTF');
  const len = buf.readUInt32LE(12);
  const type = buf.readUInt32LE(16);
  if (type !== 0x4e4f534a) throw new Error('第一个 chunk 不是 JSON');
  return JSON.parse(buf.subarray(20, 20 + len).toString('utf8'));
}

const fmt = n => (n >= 10000 ? (n / 1000).toFixed(0) + 'k' : String(n));

function inspect(file, buf) {
  const g = readGlbJson(buf);
  const meshes = g.meshes ?? [];
  const prims = meshes.reduce((a, m) => a + (m.primitives?.length ?? 0), 0);
  const materials = (g.materials ?? []).length;
  const skins = (g.skins ?? []).length;
  const anims = g.animations ?? [];
  const morph = meshes.some(m => m.primitives?.some(p => p.targets?.length));

  let tris = 0;
  for (const m of meshes) {
    for (const p of m.primitives ?? []) {
      const acc = p.indices != null ? g.accessors[p.indices] : g.accessors[p.attributes?.POSITION];
      if (acc?.count) tris += Math.round(acc.count / (p.indices != null ? 3 : 3));
    }
  }

  // 包围盒：并集所有 POSITION accessor 的 min/max（网格局部空间）
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const m of meshes) {
    for (const p of m.primitives ?? []) {
      const a = g.accessors[p.attributes?.POSITION];
      if (!a?.min || !a?.max) continue;
      for (let i = 0; i < 3; i++) {
        mn[i] = Math.min(mn[i], a.min[i]);
        mx[i] = Math.max(mx[i], a.max[i]);
      }
    }
  }
  const dims = mn[0] === Infinity ? null : [0, 1, 2].map(i => +(mx[i] - mn[i]).toFixed(3));

  // 节点缩放：判断是不是导出时用了 0.001
  const scales = new Set();
  for (const n of g.nodes ?? []) {
    if (n.scale) scales.add(n.scale.map(v => +v.toFixed(4)).join(','));
  }

  const images = (g.images ?? []).length;
  const imgBytes = (g.bufferViews ?? []).filter((_, i) => (g.images ?? []).some(im => im.bufferView === i))
    .reduce((a, bv) => a + (bv.byteLength ?? 0), 0);

  let animDur = null;
  for (const a of anims) {
    for (const s of a.samplers ?? []) {
      const acc = g.accessors[s.input];
      if (acc?.max?.[0] != null) animDur = Math.max(animDur ?? 0, acc.max[0]);
    }
  }

  return {
    prims, materials, skins, anims: anims.length, animDur, morph,
    animNames: anims.map(a => a.name || '(unnamed)'),
    tris, dims, scales: [...scales], images, imgMB: +(imgBytes / 1048576).toFixed(1),
    meshes: meshes.length, nodes: (g.nodes ?? []).length,
  };
}

const files = (await walk(ASSETS)).sort();
const rows = [];
let totalMB = 0;

for (const f of files) {
  const buf = await fs.readFile(f);
  const mb = +(buf.length / 1048576).toFixed(1);
  totalMB += mb;
  const rel = path.relative(ASSETS, f).replace(/\\/g, '/');
  try {
    rows.push({ rel, mb, ...inspect(f, buf) });
  } catch (e) {
    rows.push({ rel, mb, error: e.message });
  }
}

const guessUnit = r => {
  if (!r.dims) return '?';
  const m = Math.max(...r.dims);
  if (m > 20) return 'mm?';
  if (m < 0.02) return 'tiny?';
  return 'm';
};

const pad = (s, n) => String(s).padEnd(n);
const lines = [];
lines.push('| 文件 | MB | 网格/槽 | 材质 | 三角 | 包围盒(m) | 单位 | 动画 | 骨骼 | morph | 贴图 |');
lines.push('|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  if (r.error) { lines.push(`| ${r.rel} | ${r.mb} | — | — | — | — | — | — | — | — | 解析失败: ${r.error} |`); continue; }
  lines.push(`| ${r.rel} | ${r.mb} | ${r.meshes}/${r.prims} | ${r.materials} | ${fmt(r.tris)} | ${r.dims ? r.dims.join(' × ') : '—'} | ${guessUnit(r)} | ${r.anims ? r.anims + ' (' + (r.animDur ?? 0).toFixed(1) + 's)' : '—'} | ${r.skins || '—'} | ${r.morph ? 'Y' : '—'} | ${r.images || '—'}${r.imgMB ? ' / ' + r.imgMB + 'MB' : ''} |`);
}

const sum = {
  n: rows.length, mb: +totalMB.toFixed(1),
  tris: rows.reduce((a, r) => a + (r.tris ?? 0), 0),
  anim: rows.filter(r => r.anims).length,
  skinned: rows.filter(r => r.skins).length,
  morph: rows.filter(r => r.morph).length,
  multiSlot: rows.filter(r => (r.prims ?? 0) > 1).length,
};
lines.push('');
lines.push(`合计 ${sum.n} 个文件 / ${sum.mb} MB / ${fmt(sum.tris)} 三角；带动画 ${sum.anim}、骨骼 ${sum.skinned}、morph ${sum.morph}、多槽 ${sum.multiSlot}`);

const text = lines.join('\n');
console.log(text);

/* ── 生成 assets/manifest.json ────────────────────────────────── */
if (args.includes('--manifest')) {
  const mfPath = path.join(ASSETS, 'manifest.json');
  const prev = JSON.parse(await fs.readFile(mfPath, 'utf8').catch(() => 'null'));
  const metaByFile = new Map((prev?.items ?? []).map(i => [i.file, i]));

  const items = rows.filter(r => !r.error).map(r => {
    const flags = [];
    const unit = guessUnit(r);
    if (unit !== 'm') flags.push(`包围盒最大边 ${Math.max(...r.dims).toFixed(1)}，单位可能不是米`);
    if (r.dims && Math.abs(r.dims[0] - r.dims[1]) < 0.001 && r.dims[0] > 20) {
      flags.push('长宽完全相等且极大，疑似含统一尺寸的辅助物体');
    }
    if (r.prims > 20) flags.push(`槽位极多（${r.prims}），draw call 压力样本`);
    if (r.tris > 50000) flags.push(`面数偏高（${fmt(r.tris)}）`);
    if (r.imgMB > 5) flags.push(`贴图偏大（${r.imgMB}MB）`);
    if (r.skins) flags.push('骨骼');
    if (r.anims) flags.push(`含动画：${r.animNames.join(' / ')}`);

    const old = metaByFile.get(r.rel) ?? {};
    return {
      id: path.basename(r.rel, path.extname(r.rel)).replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase(),
      file: r.rel,
      use: old.use ?? '',
      license: old.license ?? '',
      source: old.source ?? '',
      status: old.status && old.status !== 'missing' ? old.status : 'unvetted',
      mb: r.mb,
      tris: r.tris,
      prims: r.prims,
      materials: r.materials,
      dims: r.dims,
      anims: r.animNames,
      skins: r.skins,
      morph: r.morph,
      flags,
    };
  });

  const gaps = [];
  // 角色不做（家装无人物），骨骼不是缺口。若哪天要验 v2，取消下面这行注释。
  // if (!items.some(i => i.skins)) gaps.push('骨骼角色（人物 / 宠物）');
  if (!items.some(i => i.file.startsWith('glass/'))) gaps.push('玻璃隔断（透明排序、不投影）');
  if (!items.some(i => i.file.startsWith('textures/'))) gaps.push('独立贴图（材质叠加层需要真实贴图才看得出效果）');
  if (!items.some(i => i.morph)) gaps.push('morph 变形（窗帘布褶一类）');

  const out = {
    version: 2,
    note: '自动生成：node tools/inspect-assets.mjs --manifest。手填的 use / license / source / status 会按文件路径保留。',
    generatedAt: new Date().toISOString(),
    items,
    gaps,
  };
  await fs.writeFile(mfPath, JSON.stringify(out, null, 2) + '\n');
  console.log(`\n→ assets/manifest.json  ${items.length} 条，缺口 ${gaps.length} 项`);
  for (const g of gaps) console.log('   缺：' + g);
}

if (outFile) {
  await fs.mkdir(path.dirname(outFile), { recursive: true });
  await fs.writeFile(outFile, text + '\n');
  console.log(`\n→ ${path.relative(ROOT, outFile)}`);
}
