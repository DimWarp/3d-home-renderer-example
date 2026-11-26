#!/usr/bin/env node
/* 把参考场景导出成 IR 的几何与材质数据（一次性转换，产物入库）。

   为什么用"从运行时导出"而不是手工转录：
     参考场景里的几何是代码拼出来的（box / bevelBox / pillowBox），手工抄尺寸必然出错；
     从 __dbg.objects 取合并后的顶点，能保证与基准画面同源。

   产物 scenes/room.json 只含**数据**（顶点数组、材质参数、灯、机位），不含 three 对象。
   示例页面负责把数组重新组装成 BufferGeometry 再交给库。

   用法：
     node tools/export-scene.mjs
     node tools/export-scene.mjs --out scenes/room.json --precision 4
*/
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';
import { resolveBrowser, argsFor } from './browser.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) out[k] = true;
    else { out[k] = v; i++; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const outPath = path.resolve(ROOT, String(args.out ?? 'scenes/room.json'));
const url = pathToFileURL(path.join(ROOT, 'legacy/scene.html')).href;

const browser = await puppeteer.launch({
  executablePath: resolveBrowser(),
  headless: 'new',
  args: argsFor({}),
  defaultViewport: { width: 640, height: 360, deviceScaleFactor: 1 },
});
const page = await browser.newPage();
const errors = [];
page.on('pageerror', e => errors.push(e.message));

await page.evaluateOnNewDocument(() => { performance.now = () => 0; });
await page.goto(url, { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => window.__dbg && window.__dbg.objects.length > 0, { timeout: 90000, polling: 250 });

const data = await page.evaluate((precision) => {
  const d = window.__dbg;
  const r = v => Math.round(v * 10 ** precision) / 10 ** precision;
  const hex = c => (c && c.getHexString ? '#' + c.getHexString() : '#ffffff');

  /** 贴图的平均色：把图画到 1×1 canvas 上取像素。没有贴图就用材质本色 */
  const avgColor = (mat) => {
    const img = mat?.map?.image;
    if (!img) return null;
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, 1, 1);
      const p = ctx.getImageData(0, 0, 1, 1).data;
      return '#' + [p[0], p[1], p[2]].map(v => v.toString(16).padStart(2, '0')).join('');
    } catch { return null; }
  };

  /** 把一个物件的所有 parts 合并成一套属性数组（参考场景里每个物件只有一种材质） */
  const mergeParts = (geos) => {
    let nPos = 0, nIdx = 0, hasUV = false;
    for (const g of geos) {
      nPos += g.attributes.position.count;
      nIdx += g.index ? g.index.count : g.attributes.position.count;
      if (g.attributes.uv) hasUV = true;
    }
    const position = new Float32Array(nPos * 3);
    const normal = new Float32Array(nPos * 3);
    const uv = hasUV ? new Float32Array(nPos * 2) : null;
    const index = new Uint32Array(nIdx);

    let vo = 0, io = 0;
    for (const g of geos) {
      const p = g.attributes.position, n = g.attributes.normal, t = g.attributes.uv;
      for (let i = 0; i < p.count; i++) {
        position[(vo + i) * 3] = p.getX(i);
        position[(vo + i) * 3 + 1] = p.getY(i);
        position[(vo + i) * 3 + 2] = p.getZ(i);
        if (n) {
          normal[(vo + i) * 3] = n.getX(i);
          normal[(vo + i) * 3 + 1] = n.getY(i);
          normal[(vo + i) * 3 + 2] = n.getZ(i);
        }
        if (uv) {
          uv[(vo + i) * 2] = t ? t.getX(i) : 0;
          uv[(vo + i) * 2 + 1] = t ? t.getY(i) : 0;
        }
      }
      if (g.index) {
        for (let i = 0; i < g.index.count; i++) index[io + i] = g.index.getX(i) + vo;
        io += g.index.count;
      } else {
        for (let i = 0; i < p.count; i++) index[io + i] = i + vo;
        io += p.count;
      }
      vo += p.count;
    }

    // 包围盒
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < position.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = position[i + k];
        if (v < mn[k]) mn[k] = v;
        if (v > mx[k]) mx[k] = v;
      }
    }
    return {
      geometry: {
        position: Array.from(position, r),
        normal: Array.from(normal, r),
        uv: uv ? Array.from(uv, r) : null,
        index: Array.from(index),
      },
      bounds: [mn.map(r), mx.map(r)],
      triangles: index.length / 3,
    };
  };

  const assets = {};
  const materials = {};
  const items = [];
  const matIdByUUID = new Map();
  const usedIds = new Set();
  const slug = (name, i) => {
    const base = 'o' + String(i).padStart(2, '0') + '-' + name.replace(/[^\w\u4e00-\u9fa5]+/g, '-').replace(/^-|-$/g, '');
    let id = base, n = 1;
    while (usedIds.has(id)) id = base + '-' + (++n);
    usedIds.add(id);
    return id;
  };

  d.objects.forEach((o, i) => {
    const geos = (o.parts && o.parts.length ? o.parts : (o.mesh?.geometry ? [o.mesh.geometry] : []))
      .filter(g => g && g.attributes && g.attributes.position);
    if (!geos.length) return;

    const id = slug(o.name || 'object', i);
    const merged = mergeParts(geos);
    assets[id] = {
      geometry: merged.geometry,
      bounds: merged.bounds,
      uvMeters: o.uvM || null,
      triangles: merged.triangles,
    };

    // 材质去重
    let mid = null;
    const m = o.mat;
    if (m) {
      if (!matIdByUUID.has(m.uuid)) {
        const avg = avgColor(m);
        const matId = 'mat-' + String(matIdByUUID.size + 1).padStart(2, '0');
        matIdByUUID.set(m.uuid, matId);

        /* 程序化基底：只有库真的实现了的才声明，其余一律 generic。
             k=1 是木材（年轮 + 导管孔），库里的基底名 oak；胡桃木/深色木只是配色不同。
             cat='paint' 是墙面涂料（参考场景里是 canvas 贴图，我们换成石灰洗基底 +
             平色配色：墙面要的是"一大片不均匀的哑光"，不是一张 1.4m 的贴图）。 */
        const def = m.userData?.def || {};
        const cat = def.cat;
        const isWood = def.k === 1;
        const isPaint = cat === 'paint';
        /* k=8 圈绒（沙发）、k=13 短绒（地毯）：织物也走程序化基底，
           不再是"平色 + 一层世界空间噪声"的塑料。 */
        const isFabric = cat === 'fabric' && (def.k === 8 || def.k === 13);
        const baseName = isWood
          ? (['oak', 'walnut', 'darkwood', 'whiteoak'].includes(def.id) ? def.id : 'oak')
          : isPaint ? (def.id === 'limewash' || def.id === 'clay' ? def.id : 'plaster')
          : isFabric ? (def.k === 8 ? 'boucle' : 'rug')
          : 'generic';

        /* 涂料没有调色板：从平色推三个（底色 / 偏深 / 偏浅）。
           石灰洗本来就只有一个色号，明暗差来自刷痕，不由配色给。
           直接按 sRGB 的 0~255 缩放，不引入 THREE（这段跑在页面里，作用域里没有它）。 */
        const shade = (hexColor, k) => {
          const n = parseInt(String(hexColor).replace('#', ''), 16);
          const f = v => Math.max(0, Math.min(255, Math.round(v * k)));
          const r = f((n >> 16) & 255), g = f((n >> 8) & 255), b = f(n & 255);
          return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
        };
        let surface;
        if (isWood && Array.isArray(def.c)) {
          surface = { size: def.size, colors: def.c, params: def.p, seed: def.seed ?? 0 };
        } else if (isPaint && avg) {
          surface = {
            size: def.size ?? [1.4, 1.4],
            colors: [shade(avg, 0.97), shade(avg, 0.94), shade(avg, 1.03)],
            /* 斑驳强度 0.35：参考的石灰洗只有 ±15 个灰阶，墙是大面积，
               1.0 在这套灯光下会变成一团团云。 */
            params: [0.35, 1, 0.30, 0.94],
            seed: (def.seed ?? 7) % 97,
          };
        } else if (isFabric && Array.isArray(def.c)) {
          /* 圈绒一块料 0.2m（repeat 5/m）；地毯的 repeat [4.6,3.2] 是按
             毯面真实长宽给的，也就是 1m 一块——不能拿 1/repeat 当地毯块大小，
             否则 96 簇会缩到 2cm 里，绒头密成砂纸。 */
          const rep = Array.isArray(def.repeat) ? def.repeat : null;
          const size = def.k === 13
            ? [1, 1]
            : (rep && rep[0] > 0 && rep[1] > 0 ? [1 / rep[0], 1 / rep[1]] : (def.size ?? [0.2, 0.2]));
          surface = {
            size,
            colors: def.c,
            params: def.k === 13
              ? [def.p?.[0] || 96, 14, 460, 0.97]
              : [34, 1, 0.95, 1],
            seed: def.seed ?? 0,
          };
        }

        /* 拼缝层（板条 / 方砖）：参数从运行时已经解算好的 uniform 里读，
           比在导出器里再猜一遍 PAT_DEF 可靠 —— 页面上滑过的滑块也能带出来。 */
        const pu = m.userData?.patU;
        const patId = m.userData?.p?.pat;
        let pattern;
        if (pu && (patId === 'plank' || patId === 'tile')) {
          const randomRows = pu.uPatSRand.value > 0.5;
          const rows = Math.max(1, pu.uPatSRow.value);
          pattern = {
            kind: patId,
            cell: [pu.uPatCell.value.x, pu.uPatCell.value.y],
            /* 随机错位 = 每行一个整板长的随机相位（jitter 1）；
               规则错位 = 每行平移 距离/行数 个板长 */
            offset: randomRows ? 0 : pu.uPatSDist.value / rows,
            jitter: randomRows ? 1 : 0,
            seam: pu.uPatSeam.value,
            depth: pu.uPatDepth.value,
            /* 每块色差：参考场景是 mul = 1 + (r-0.5)*jit，幅度就是 jit/2 */
            tint: pu.uPatJit.value * 0.5,
            color: '#' + pu.uPatColor.value.getHexString(),
          };
        }

        /* 世界空间细节层：所有材质都有（涂料 22 / 木 30 / 织物 85 周期每米），
           它就是"表面颗粒"的来源，少了这层纯色材质会像塑料 */
        const patch = def.patch;
        const bump = patch && patch.detail > 0
          ? { scale: patch.detailScale, amount: patch.detail, aspect: patch.aspect || [1, 1, 1] }
          : undefined;

        materials[matId] = {
          base: baseName,
          ...(surface ? { surface } : {}),
          ...(pattern ? { pattern } : {}),
          ...(bump ? { bump } : {}),
          pbr: {
            // 有程序化基底时配色在 surface 里，这里必须是白：否则两层颜色相乘
            color: surface ? '#ffffff' : (avg ?? hex(m.color)),
            roughness: m.roughness ?? 1,
            metalness: m.metalness ?? 0,
            alpha: m.transparent ? 'blend' : 'opaque',
            doubleSided: m.side === 2,
            emissive: (m.emissive && m.emissiveIntensity > 0)
              ? { color: hex(m.emissive), intensity: m.emissiveIntensity }
              : null,
          },
          _source: { color: hex(m.color), hasMap: !!m.map, avgColor: avg, name: m.name || null },
        };
      }
      mid = matIdByUUID.get(m.uuid);
    }

    const mesh = o.mesh;
    const matrix = mesh ? mesh.matrixWorld.toArray() : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

    items.push({
      id,
      asset: id,
      matrix: matrix.map(r),
      materials: mid ? [mid] : [],
      // 单件物件（solo）有真实的投影开关；合并件（batch）读不到，按"遮挡体"处理
      renderState: mesh
        ? { visible: mesh.visible, castShadow: mesh.castShadow, receiveShadow: mesh.receiveShadow }
        : { visible: true, castShadow: true, receiveShadow: true },
      dynamic: o.grp === 'furn',
      _source: { name: o.name, grp: o.grp },
    });
  });

  // ── 灯 ──
  const v3 = v => [+v.x.toFixed(4), +v.y.toFixed(4), +v.z.toFixed(4)];
  const deg = rad => +(rad * 180 / Math.PI).toFixed(3);
  const slots = [];

  if (d.sun) {
    const p = d.sun.position, t = d.sun.target.position;
    const dx = p.x - t.x, dy = p.y - t.y, dz = p.z - t.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    const elev = Math.asin(dy / len) * 180 / Math.PI;
    const azim = Math.atan2(dx, dz) * 180 / Math.PI;
    slots.push({
      type: 'sun', dir: [+azim.toFixed(3), +elev.toFixed(3)],
      color: hex(d.sun.color), intensity: d.sun.intensity, shadow: !!d.sun.castShadow,
    });
  }
  if (d.winLight) {
    const m = new d.THREE.Matrix4().compose(
      d.winLight.position.clone(), d.winLight.quaternion.clone(), d.winLight.scale.clone(),
    );
    slots.push({
      type: 'area', matrix: m.toArray().map(r),
      size: [d.winLight.width, d.winLight.height],
      color: hex(d.winLight.color), intensity: d.winLight.intensity,
    });
  }
  if (d.lamp) {
    slots.push({
      type: 'spot', pos: v3(d.lamp.position), color: hex(d.lamp.color),
      intensity: d.lamp.intensity, distance: d.lamp.distance ?? 0,
      decay: d.lamp.decay ?? 2, shadow: !!d.lamp.castShadow,
      angle: d.lamp.angle, penumbra: d.lamp.penumbra,
      target: v3(d.lamp.target.position),
    });
  }
  if (d.fill) {
    slots.push({
      type: 'point', pos: v3(d.fill.position), color: hex(d.fill.color),
      intensity: d.fill.intensity, distance: d.fill.distance ?? 0, decay: d.fill.decay ?? 2,
    });
  }
  if (d.hemi) {
    slots.push({
      type: 'hemi', color: hex(d.hemi.color), skyColor: hex(d.hemi.color),
      groundColor: hex(d.hemi.groundColor), intensity: d.hemi.intensity,
    });
  }

  /* ── 空气：体积盒 + 窗口矩形 ──
     这两样在参考场景里是写死在 shader 里的常数，库不能假设户型，所以必须随场景导出：
     - 体积盒：只取"壳"（墙 / 地板），不含底座；y 从地面起算
     - 窗口矩形：窗框的并集（外沿），shader 从边沿向内做 softness 过渡

     注意不能拿 o.mesh 去算包围盒：合批过的物件没有 mesh（几何在 parts 里），
     所以统一用"资产包围盒 × item 矩阵"来算世界包围盒。 */
  const T = d.THREE;
  const worldBox = (re) => {
    const out = new T.Box3();
    const tmp = new T.Box3();
    const mat = new T.Matrix4();
    for (const it of items) {
      if (!re.test(it._source.name)) continue;
      const a = assets[it.asset];
      if (!a) continue;
      mat.fromArray(it.matrix);
      tmp.set(new T.Vector3(...a.bounds[0]), new T.Vector3(...a.bounds[1]));
      out.union(tmp.applyMatrix4(mat));
    }
    return out;
  };

  let atmosphere = null;
  const shellBox = worldBox(/^(墙|地板)/);
  const frameBox = worldBox(/^窗框/);
  if (!shellBox.isEmpty()) {
    const bmin = shellBox.min, bmax = shellBox.max;
    atmosphere = {
      fog: {
        density: 0.012, shaftGain: 0.16, uniform: 0.45,
        box: [
          [r(bmin.x), r(Math.max(0, bmin.y)), r(bmin.z)],
          [r(bmax.x), r(bmax.y), r(bmax.z)],
        ],
      },
    };
    if (!frameBox.isEmpty()) {
      atmosphere.fog.aperture = {
        axis: 'z',
        at: r((frameBox.min.z + frameBox.max.z) / 2),
        rect: [r(frameBox.min.x), r(frameBox.max.x), r(frameBox.min.y), r(frameBox.max.y)],
        softness: 0.25,
      };
    }
  }

  return {
    meta: {
      note: '由 tools/export-scene.mjs 从参考场景导出；几何在构建时已烘焙到世界空间，因此 item.matrix 基本为单位矩阵',
      generatedAt: new Date().toISOString(),
      objects: d.objects.length,
    },
    units: 'm',
    up: 'y',
    assets,
    materials,
    items,
    lights: { slots },
    // 参考场景按材质把 envMapIntensity 设为 0.7，这里统一折成环境强度
    env: { preset: 'interior-day', intensity: 0.7, rotation: 0, exposure: 1 },
    ...(atmosphere ? { atmosphere } : {}),
  };
}, Number(args.precision ?? 4));

await browser.close();

await fs.mkdir(path.dirname(outPath), { recursive: true });
const json = JSON.stringify(data);
await fs.writeFile(outPath, json + '\n');

const tris = Object.values(data.assets).reduce((a, x) => a + x.triangles, 0);
console.log(`[export] ${path.relative(ROOT, outPath)}  ${(json.length / 1024 / 1024).toFixed(2)}MB`);
console.log(`[export] 资产 ${Object.keys(data.assets).length} · 物件 ${data.items.length} · 材质 ${Object.keys(data.materials).length} · 三角 ${tris}`);
console.log(`[export] 灯槽 ${data.lights.slots.map(s => s.type).join(' / ')}`);
if (errors.length) { console.log('[export] 页面错误:', errors.slice(0, 3)); process.exitCode = 1; }
