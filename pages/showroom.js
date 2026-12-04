/**
 * 自建双房间示例：客厅 + 书房。
 *
 * 与 interior 页不同，这里不是照着冻结参考场景复刻，而是按库现有能力重新设计：
 *   · 房间壳体、窗框、家具中的桌/架由本页生成几何（Y-up、UV 以米计）
 *   · 沙发 / 椅子 / 地毯 / 绿植按需加载 assets/ 下的 GLB
 *   · 材质全部走库的基底：oak + plank、plaster、boucle、rug
 *   · 灯光走灯槽 + IBL + 体积雾，调用者只给相机和 raf
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { clone as cloneSkeleton } from 'three/addons/utils/SkeletonUtils.js';
import { HomeRenderer } from '3d-home-renderer';
import { createMood, moodAt } from './mood.js';

const hud = document.getElementById('hud');
const canvas = document.getElementById('view');
/* no-store：场景文件是"仓库里的当前真相"，浏览器缓存一份旧的会造成
   "刷新后还是上一版材质、重选一次才对"这种假象（拉取/保存后尤其明显）。 */
const spec = await (await fetch('../scenes/showroom.json', { cache: 'no-store' })).json();
/* 落盘快照：复制视角时判断"场景有没有未保存的改动"（改了的话贴给我的机位也对不上） */
let specAtLoad = JSON.stringify(spec);

/* ── 几何工具 ─────────────────────────────────────── */

/** UV 直接以米为单位写进属性，IR 里 uvMeters=[1,1]：一块料多大就是多大。
 *  box 六个面的物理尺寸不同（地板顶面 8×4m、侧边 8×0.12m），必须**逐面**按真实尺寸
 *  缩放 UV。统一乘 [8,4] 会把 0.12m 厚的侧边沿 V 拉成 4 个 UV 单位 —— 骨料被压扁
 *  33 倍，低机位看到的就是横向长条。判面用 normal，不依赖顶点顺序。 */
function scaleUv(g, d) {
  const uv = g.getAttribute('uv');
  if (!uv) return g;
  if (g.type === 'BoxGeometry') {
    const normal = g.getAttribute('normal');
    /* BoxGeometry(w=d.w, h=d.d, d=d.h)：±X 面 u=z/v=y，±Y 面 u=x/v=z，±Z 面 u=x/v=y */
    for (let i = 0; i < uv.count; i++) {
      const nx = Math.abs(normal.getX(i)), ny = Math.abs(normal.getY(i));
      const su = nx > 0.5 ? d.h : d.w;                       // ±X 用进深，其余用宽度
      const sv = nx > 0.5 ? d.d : ny > 0.5 ? d.h : d.d;      // ±Y 用进深，其余用高度
      uv.setXY(i, uv.getX(i) * su, uv.getY(i) * sv);
    }
  } else {
    const m = d.uvMeters ?? [1, 1];
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * m[0], uv.getY(i) * m[1]);
  }
  uv.needsUpdate = true;
  return g;
}

function makeShape(d) {
  let g;
  /* 场景尺寸 (w,h,d)：x=宽、y=进深、z=高；库几何是 Y-up，要换成 (w,d,h) */
  if (d.type === 'plane') g = new THREE.PlaneGeometry(d.w, d.h);
  else if (d.type === 'sphere') g = new THREE.SphereGeometry(d.r ?? 0.05, 20, 14);
  else g = new THREE.BoxGeometry(d.w, d.d, d.h);
  return scaleUv(g, d);
}

function boundsOf(g) {
  const p = g.getAttribute('position');
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.count; i++) {
    for (let k = 0; k < 3; k++) {
      const v = p.getComponent(i, k);
      if (v < lo[k]) lo[k] = v;
      if (v > hi[k]) hi[k] = v;
    }
  }
  return [lo, hi];
}

/* ── 场景坐标（Z-up：XY 是地面，Z 是高度）↔ 库坐标（Y-up）──────────
   库只要求 item.matrix 是"米 + Y-up"，并自己把资产的几何绕 X -90° 转成
   Y-up（IR.up:'z'）。所以这里给库的矩阵要先做一次同样的换轴：
   场景 (x,y,z) → 库 (x,z,-y)。代理、线框、拾取也用库矩阵，和库 mesh 同一空间。 */
const ZFIX = new THREE.Matrix4().makeRotationX(-Math.PI / 2);   // 场景 Z-up → 库 Y-up
const ZFIX_INV = ZFIX.clone().invert();
const FQ = new THREE.Quaternion().setFromRotationMatrix(ZFIX);
const FQi = FQ.clone().invert();

/** 场景点 → 库点（列向量） */
const toLib = (p) => new THREE.Vector3(p[0], p[2], -p[1]);
const toLibArray = (p) => toLib(p).toArray();
/** 库点 → 场景点：库 (x,y,z) → 场景 (x,-z,y) */
const toSceneArray = (p) => [round4(p[0]), round4(-p[2]), round4(p[1])];
/** 场景旋转（欧拉 XYZ，度）→ 库旋转四元数：q_lib = fix · q_scene · fix⁻¹ */
const toLibQuat = (rotDeg) => {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(
    ...rotDeg.map((v) => v * Math.PI / 180), 'XYZ'));
  return FQ.clone().multiply(q).multiply(FQi);
};
/** 库旋转四元数 → 场景欧拉 XYZ（度） */
const fromLibQuat = (qLib) => {
  const q = FQi.clone().multiply(qLib).multiply(FQ);
  const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
  const r = (v) => Math.round(v * 180 / Math.PI * 1e4) / 1e4;
  return [r(e.x), r(e.y), r(e.z)];
};

function matrixOf(p) {
  const t = new THREE.Vector3(...toLibArray(p.pos ?? [0, 0, 0]));
  const q = toLibQuat(p.rot ?? [0, 0, 0]);
  const s = new THREE.Vector3(...(p.scale ?? [1, 1, 1]));
  return new THREE.Matrix4().compose(t, q, s).toArray();
}

/**
 * GLB → 单个可分组 BufferGeometry。
 *
 * 库用 groups + 材质槽，所以这里把每个 primitive 转成非索引、追加成一段 group；
 * 不做这一步，多材质资产会只剩第一个材质的颜色。
 */
const loader = new GLTFLoader();

/**
 * 一次装配用一套贴图 id。
 *
 * 为什么不放全局：`setScene` 是**所有权移交**，换场景时库会把旧 `Texture` 全部释放；
 * 重新装配必须重新解析 GLB、重新发号，否则会拿着已释放的贴图去 `setScene`（黑图）。
 */
function makeTexIds() {
  const map = new Map();
  const textures = {};
  return {
    textures,
    texId(t) {
      if (!t) return null;
      let id = map.get(t);
      if (!id) {
        id = `tex-${map.size}`;
        map.set(t, id);
        textures[id] = { source: t };
      }
      return id;
    },
  };
}

/**
 * `assets/` 下的相对路径（场景文件里就存这个），解析成页面能取到的 URL。
 *
 * 场景 JSON 里 **只写相对路径**（`furniture/sofa.glb`），不写磁盘绝对路径、也不写 blob: URL ——
 * 这样把 assets/ 提交进仓库之后，别人 clone 下来直接能跑，模型不会缺。
 * 也接受写成 `assets/xxx.glb` 的旧格式，前缀会被剥掉。
 */
const ASSET_ROOT = '../assets/';
const assetRel = (file) => String(file ?? '').trim().replace(/\\/g, '/')
  .replace(/^(\.\.?\/)+/, '')
  .replace(/^\/+/, '')
  .replace(/^assets\//i, '')
  .replace(/^\/+/, '');
const assetUrl = (file) => new URL(ASSET_ROOT + assetRel(file), location.href).href;

/* ── 素材加载：并发 + 进度 ───────────────────────────────
 *
 * 为什么要自己做下载：GLTFLoader.loadAsync 只有 onProgress 回调，没有
 * "正在下哪个、下了多少"的全局视图，而 HUD 需要后者。所以先自己 fetch
 * 拿到 ArrayBuffer 与字节数，再用 loader.parseAsync 解析（不二次下载）。
 *
 * 并发数取 4：模型合计 ~28MB，串行（旧实现）在网络差的环境下要几分钟，
 * HUD 还会一直停在第一个文件名上——到底是"在下"还是"卡死"看不出来。
 * 4 路并发能把总时长压到 1/4 左右，又不至于把小水管彻底挤爆
 * （12 路全开时每个连接的吞吐都会掉，总时间反而更长）。
 */
const GLB_CONCURRENCY = 4;

/** 一次装配的加载进度。HUD 每帧从它取数字，不靠事件 */
const loadStats = {
  total: 0,        // 待下载的资产数
  done: 0,         // 已就绪数
  bytes: 0,        // 已收字节
  bytesTotal: 0,   // 总字节；由 head-request 阶段预先填满，拿不到时留 0 只影响分母
  probe: false,    // 正在预取 Content-Length（此时进度条只有分母、没有分子）
  files: [],       // [{ file, done }]，给"正在下哪个"用
  t0: 0,           // 开始下载的时刻（performance.now），用来估剩余时间
  settled: false,  // 收尾阶段（成功或失败）：true 之后不再刷加载进度
};

/** 更新 HUD 的加载进度行。60ms 节流：每收到一个 chunk 就重排文本太浪费 */
let lastHudPaint = 0;
/** 秒 → "12s" / "1m20s"。剩余时间只需要粗略量级，不必精确到毫秒 */
const fmtSec = (s) => (s >= 60 ? `${Math.floor(s / 60)}m${Math.round(s % 60)}s` : `${Math.round(s)}s`);

function paintLoadHud(force = false) {
  /* 一旦进入"失败"或"成功"的收尾阶段就别再刷了。
     原因：mapLimit 里某个 worker 抛错后 Promise.all 立刻 reject，
     但**其它 worker 还在跑自己的 finally**，它们会继续调这里，
     把 showFatal 写的错误信息盖回"加载素材 12/12 · 82%"。 */
  if (loadStats.settled) return;
  const now = performance.now();
  if (!force && now - lastHudPaint < 60) return;
  lastHudPaint = now;
  const { total, done, bytes, bytesTotal, files, probe, t0 } = loadStats;
  const cur = files.filter((f) => !f.done).map((f) => f.file);
  const mb = (n) => (n / 1048576).toFixed(1);

  /* 分母的含义要一次说清：所有文件的 Content-Length 事先就用 HEAD 取齐，
     所以它从第一帧起就是最终值，不会像"边下边长"那样 14.2→20.2→28.2 乱跳。
     分子钳到分母，避免 Content-Length 与实际字节数不一致时出现 30/28 MB。 */
  const shown = Math.min(bytes, bytesTotal || bytes);
  /* 百分比按**字节**算，不按文件个数：一个 10.9MB 的沙发在小水管下要下很久，
     "0/12" 会长时间不动，看着像卡死；"1.9/28.2 MB (7%)" 才说明真的在走。 */
  const pct = bytesTotal > 0 ? Math.floor((shown / bytesTotal) * 100) : -1;
  const size = probe
    ? `共 ${total} 个，正在取体积…`   /* 此时 bytesTotal 还没满，报它只有 0.0 MB */
    : bytesTotal > 0
      ? `${mb(shown)}/${mb(bytesTotal)} MB${pct >= 0 ? ` (${pct}%)` : ''}`
      : `${mb(bytes)} MB`;

  /* 慢网下"还要多久"比百分比更有用。用平均速率线性外推：
     前几秒噪声大，下够 1MB 且过了 2 秒才算，避免出现 "剩余 999s" 这种吓人的数。 */
  let eta = '';
  if (!probe && bytesTotal > 0 && shown > 1048576 && t0 > 0) {
    const el = (now - t0) / 1000;
    if (el > 2) {
      const remain = (bytesTotal - shown) / (shown / el);
      if (remain > 0) eta = ` · 约剩 ${fmtSec(remain)}`;
    }
  }

  const head = `加载素材 ${probe ? '…' : `${done}/${total}`} · ${size}${eta}`;
  hud.textContent = probe || !cur.length
    ? head
    : `${head}\n正在下：${cur.slice(0, 4).join('、')}${cur.length > 4 ? ` 等 ${cur.length} 个` : ''}`;
}

/**
 * 下载一个 GLB 并解析成 three 的对象树。
 * @returns gltf 结构（scene/animations），与 GLTFLoader.loadAsync 一致
 */
async function fetchGlb(desc) {
  const url = assetUrl(desc.file);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  /* 这里**不再累加 bytesTotal**：分母已由 probeSizes() 用 HEAD 一次取齐。
     边下边长会给出 14.2/14.2 → 20.2/20.2 这种自相矛盾的读数。 */

  if (!res.body) {
    /* 老浏览器没有流式 body：退化成一次性读完，进度就没有细粒度了 */
    const buf = await res.arrayBuffer();
    loadStats.bytes += buf.byteLength;
    paintLoadHud();
    return loader.parseAsync(buf, url.slice(0, url.lastIndexOf('/') + 1));
  }

  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;          // **本文件**已收字节（loadStats.bytes 是全局的，不能当它用）
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.byteLength;
    loadStats.bytes += value.byteLength;
    paintLoadHud();
  }
  /* 拼成一整块再交给解析器：GLTFLoader 需要随机访问 GLB 头与 buffer 段 */
  const buf = new Uint8Array(got);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return loader.parseAsync(buf.buffer, url.slice(0, url.lastIndexOf('/') + 1));
}

/** 并发受限的 map：4 路同时跑，按输入顺序返回结果数组 */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * 用 HEAD 一次性取齐所有文件的 Content-Length。
 *
 * 为什么值得多这一轮：不给分母的进度条在慢网下几乎没用 —— 用户看到
 * "已下 5.2 MB" 无法判断还剩多久。边下边收集分母则更糟，会出现
 * 14.2/14.2 → 20.2/20.2 这种自相矛盾的读数（分母跟着分子涨）。
 * HEAD 只走头部，12 个请求并发很快，且能命中 CDN 缓存。
 *
 * 取不到（CORS、chunked、server 不支持 HEAD）就留 0，HUD 退化成只报已下量。
 */
async function probeSizes(list) {
  loadStats.probe = true;
  loadStats.bytesTotal = 0;
  paintLoadHud(true);
  let total = 0;
  await mapLimit(list, 6, async ([, d]) => {
    try {
      const r = await fetch(assetUrl(d.file), { method: 'HEAD' });
      if (!r.ok) return;
      const n = Number(r.headers.get('content-length'));
      if (Number.isFinite(n) && n > 0) total += n;
    } catch { /* 取不到就少算一个，只影响分母精度 */ }
  });
  loadStats.bytesTotal = total;
  loadStats.probe = false;
  paintLoadHud(true);
}

/**
 * 进度心跳。paintLoadHud 平时只在收到数据时触发 —— 网络彻底停住时
 * 就一帧都不刷，"卡在 3/12" 和"真的死了"又分不出来了。
 * 这个定时器每秒重画一次：数字不动至少说明页面还活着，剩余时间也在更新。
 * 装配结束一定要 clearInterval，否则会一直改 HUD、盖掉"就绪"。
 */
let loadBeat = 0;
function startLoadBeat() {
  stopLoadBeat();
  loadBeat = setInterval(() => paintLoadHud(true), 1000);
}
function stopLoadBeat() {
  if (loadBeat) { clearInterval(loadBeat); loadBeat = 0; }
}

async function loadGlb(desc, texId) {
  /* 自己 fetch 再 parse：要拿字节数做进度（见 fetchGlb 的注释）。
     loader.parseAsync 与 loadAsync 返回同一种对象，后面完全不变。 */
  const gltf = await fetchGlb(desc);
  gltf.scene.updateMatrixWorld(true);

  /* 轨道绑定用 node.name，没名字就用 node.uuid（见 GLTFLoader._createAnimationTracks）。
     clone() 会换 uuid，所以没名字的节点先补一个稳定名字，并同步改轨道名 ——
     否则播放时 PropertyBinding 找不到目标，画面一动不动。 */
  if (gltf.animations.length) {
    const renamed = new Map();
    let nodeNo = 0;
    gltf.scene.traverse((o) => {
      if (o.name) return;
      const name = `h3d_node_${nodeNo++}`;
      renamed.set(o.uuid, name);
      o.name = name;
    });
    for (const clip of gltf.animations) {
      for (const track of clip.tracks) {
        for (const [uuid, name] of renamed) {
          if (track.name === uuid || track.name.startsWith(`${uuid}.`)) {
            track.name = name + track.name.slice(uuid.length);
            break;
          }
        }
      }
    }
  }

  const parts = [];
  /* 槽名：优先 GLB 材质名（美术就是按它认部件的），其次网格名。
     面板的槽位列表用它显示，"20 号槽"才找得到是灯罩还是灯臂。 */
  const slotNames = [];
  /* 每个 primitive 自带的材质：下拉里的"文件"就是它，贴图原样用。
     glTF 的 metallicRoughness 与 occlusion 通常是同一张图（ORM 打包），
     所以按 `orm` 一张喂三槽，剩下的不与它重合的 AO 才单独给。 */
  const fileMats = [];
  gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
    /* GLTFLoader 每个 primitive 建一个 Mesh，所以 material 不会是数组；
       这里仍按数组兜底取第一个，保证 fileMats / slotNames 与 parts 一一对齐 */
    const src = Array.isArray(o.material) ? o.material[0] : o.material;
    if (!src) { fileMats.push(null); slotNames.push(o.name || null); }
    else {
      const ormSrc = src.roughnessMap ?? src.metalnessMap ?? null;
      const aoStrength = typeof src.aoMapIntensity === 'number' ? src.aoMapIntensity : 1;
      fileMats.push({
        /* 注意层级：IR 里只有 `map` 在材质顶层，法线/ORM/AO/自发光都在 `pbr` 里面 */
        map: texId(src.map),
        pbr: {
          color: `#${src.color ? src.color.getHexString() : 'cccccc'}`,
          tint: 'multiply',
          roughness: typeof src.roughness === 'number' ? src.roughness : 1,
          metalness: typeof src.metalness === 'number' ? src.metalness : 0,
          /* glTF 的透明度在 baseColorFactor[3]（磨砂灯罩 0.25 这类）。
             GLTFLoader 把它放进 material.opacity —— 不带上的话，
             blend 只有开关没有强度，透明件会渲染成不透明的固有色。 */
          opacity: typeof src.opacity === 'number' ? src.opacity : 1,
          normal: src.normalMap ? {
            map: texId(src.normalMap),
            /* glTF 是 OpenGL 朝上；加载器若已经翻过（normalScale.y < 0），翻回来交给库的 flipY */
            scale: Math.abs(src.normalScale?.y ?? 1),
            flipY: (src.normalScale?.y ?? 1) < 0,
          } : null,
          orm: ormSrc ? { map: texId(ormSrc), aoStrength } : null,
          ao: src.aoMap && src.aoMap !== ormSrc ? { map: texId(src.aoMap), strength: aoStrength } : null,
          emissive: src.emissiveMap ? {
            color: `#${src.emissive ? src.emissive.getHexString() : '000000'}`,
            map: texId(src.emissiveMap),
            intensity: typeof src.emissiveIntensity === 'number' ? src.emissiveIntensity : 1,
          } : null,
          alpha: src.transparent ? 'blend' : (src.alphaTest > 0 ? 'mask' : 'opaque'),
          alphaCutoff: src.alphaTest > 0 ? src.alphaTest : 0.5,
          doubleSided: src.side === THREE.DoubleSide,
        },
      });
      slotNames.push(src.name || o.name || null);
    }
    let g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    g.applyMatrix4(o.matrixWorld);
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    if (!g.getAttribute('uv')) {
      const n = g.getAttribute('position').count;
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    }
    parts.push(g);
  });
  if (!parts.length) throw new Error(`GLB 里没有网格：${desc.file}`);

  /* 统一枢轴：让家具立在 y=0（或 z=0，Z-up 资产），水平居中。
     这一步在 up 修正之前做，所以 Z-up 的"地板"是 z 的最小值。 */
  const whole = parts[0].clone();
  // 只求整体包围盒，不真的合并第二份几何
  const all = new THREE.BufferGeometry();
  let total = 0;
  for (const g of parts) total += g.getAttribute('position').count;
  const pos = new Float32Array(total * 3);
  let off = 0;
  for (const g of parts) {
    const a = g.getAttribute('position').array;
    pos.set(a, off);
    off += a.length;
  }
  all.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const [lo, hi] = boundsOf(all);

  const shift = [0, 0, 0];
  if (desc.center === 'xz-floor-z') {
    shift[0] = -(lo[0] + hi[0]) / 2;
    shift[1] = -(lo[1] + hi[1]) / 2;
    shift[2] = -lo[2];
  } else if (desc.center === 'xz-floor-y') {
    shift[0] = -(lo[0] + hi[0]) / 2;
    shift[1] = -lo[1];
    shift[2] = -(lo[2] + hi[2]) / 2;
  }
  for (const g of parts) g.translate(shift[0], shift[1], shift[2]);
  whole.dispose();
  all.dispose();

  /* 拼接：非索引，所以 group 的 start/count 直接是顶点下标 */
  const count = parts.reduce((s, g) => s + g.getAttribute('position').count, 0);
  const outPos = new Float32Array(count * 3);
  const outNor = new Float32Array(count * 3);
  const outUv = new Float32Array(count * 2);
  const groups = [];
  let cursor = 0;
  for (const [i, g] of parts.entries()) {
    const p = g.getAttribute('position'), n = g.getAttribute('normal'), u = g.getAttribute('uv');
    outPos.set(p.array, cursor * 3);
    outNor.set(n.array, cursor * 3);
    outUv.set(u.array, cursor * 2);
    groups.push({ start: cursor, count: p.count, materialIndex: i });
    cursor += p.count;
    g.dispose();
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(outPos, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(outNor, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(outUv, 2));
  for (const g of groups) geometry.addGroup(g.start, g.count, g.materialIndex);

  return {
    geometry,
    bounds: boundsOf(geometry),
    slots: parts.length,
    slotNames,
    uvMeters: desc.uvMeters ?? [1, 1],
    up: desc.up ?? 'y',
    fileMats,
    /* 动画片段：这一段是**资产级**元数据，来自 GLB 的 animations[]。
       three 给的是 AnimationClip[]，名字可能是空的，也可能带奇怪字符
       （示例的 ceiling_fan_free 里就有 `3|PlaneAction`）—— 所以对外用下标做稳定 key，
       名字只拿来显示。 */
    animations: gltf.animations.map((clip, i) => ({
      key: String(i),
      name: clip.name || `animation_${i}`,
      duration: clip.duration,
      tracks: clip.tracks.length,
    })),
    /* 有动画就保留节点树：合并后的 geometry 已经拍平，AnimationClip 的轨道目标
       （节点 TRS / morph）在里面找不到对应物。带动画的物件改由 actors 挂载点渲染。 */
    hierarchy: gltf.animations.length ? {
      scene: gltf.scene,
      clips: gltf.animations,
      shift: [...shift],
    } : null,
  };
}

/* ── 场景装配：spec(JSON) → 资产 → IR → 库 ─────────────────────────────
 *
 * 这一段是**可以反复执行**的：导入 GLB、或改完场景文件重新载入时，整条链重来一遍。
 *
 * 为什么必须重载而不能"往旧场景里加一件"：`setScene` 是所有权移交 —— 几何与贴图交给库，
 * 换场景就由库释放。旧的 BufferGeometry / Texture 不能第二次交给库（会黑图），
 * 所以重新装配 = 重新解析 GLB + 重新发贴图号，再把整份 IR 交上去。
 * 代价是几百毫秒；收益是"导入一件家具"不需要任何增量 API，也不会有半新半旧的状态。
 */

const renderer = new HomeRenderer(canvas);

let assets = {};
let materials = {};
let textures = {};
let ir = { items: [] };
let pickables = [];
let proxies = new Map();
let itemsById = new Map();
let labels = new Map();
let warnings = [];
let fileMaterialIds = new Set();
/** 装配完成后由界面层接一段（清选中、清缓存）；装配本身不认识 UI */
let onSceneReloaded = null;
/** 环境时间（太阳/月亮）。底部才建，装配回调里用可选链 —— 初始装配早于它 */
let mood = null;

/* ── 动画（B 方案：调用者给节点树，库管时间轴）────────────────────────
 * 调用者只负责 clone 带动画 GLB 的节点树、挂到 renderer.actors，并把每件的 root
 * 通过 IRItem.animationRoot 交给库。mixer、播放状态、逐帧推进全在库里：
 *   renderer.setAnimations([...]) 改状态，renderer.render(dt) 推进，
 *   renderer.describe().animations 给 UI 列片段，renderer.animations 读回状态。
 * 场景 JSON 只存 { clip, on, loop } 这类引用，不采样矩阵。 */
/** 换场景前清掉 actors：几何/材质由调用者释放，贴图归库（随 setScene 释放） */
function clearActors() {
  const geos = new Set();
  const mats = new Set();
  for (const child of [...renderer.actors.children]) {
    child.traverse((o) => {
      if (!o.isMesh) return;
      if (o.geometry) geos.add(o.geometry);
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m) mats.add(m);
    });
    renderer.actors.remove(child);
  }
  for (const g of geos) g.dispose();
  for (const m of mats) m.dispose();
}

const isFileAlias = (v) => v === 'file';

/** 拾取代理：库不做 pick，调用者自己拿 IR 的 bounds + matrix 建隐形盒。
    拖的是代理，最终只把新矩阵写回库，不把代理加进库场景。 */
function buildProxies(nextIr, nextAssets) {
  const nextPickables = [];
  const nextProxies = new Map();
  for (const p of nextIr.items) {
    /* 壳体（地板/墙/窗/门）也建拾取盒：它们**能选中**（改材质、开门），
       只是不能拖动 —— 拖动由 pointerdown 里的 fixed 判断挡掉。 */
    const a = nextAssets[p.asset];
    const b = a?.bounds;
    if (!b) continue;
    const w = Math.max(0.01, b[1][0] - b[0][0]);
    const h = Math.max(0.01, b[1][1] - b[0][1]);
    const d = Math.max(0.01, b[1][2] - b[0][2]);
    const g = new THREE.BoxGeometry(w, h, d);
    g.translate((b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2, (b[0][2] + b[1][2]) / 2);
    /* 资产几何本来就是库 Y-up（程序化 BoxGeometry 的 h 是高度、GLB 也是 Y-up），
       代理盒直接照 bounds 建即可，不能再绕 X -90° */
    const proxy = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }));
    proxy.name = p.id;
    proxy.matrixAutoUpdate = false;
    proxy.matrix.fromArray(p.matrix);
    proxy.updateMatrixWorld(true);
    nextPickables.push(proxy);
    nextProxies.set(p.id, proxy);
  }
  return { pickables: nextPickables, proxies: nextProxies };
}

/* ── 隔断门：一个物件、三个子部件 ─────────────────────────────────────
 * 门框 / 门板 / 把手是同一件 `door` 的三个子部件 —— 和 GLB 家具同一形态：
 * 一件物件、一套资产、三个材质槽（框 / 板 / 把手）。
 *
 * 门板要能单独转，所以走**层级**路径（renderer.actors）：三者烤成一份静态
 * 几何只有一个矩阵，门就开不了。层级里框是静止 mesh，门板 + 把手挂在 `hinge`
 * 下；两条 clip（开门 / 关门）驱动 hinge 的旋转，和 GLB 动画走同一条通道。
 *
 * 尺寸写死在这里（固定壳体，只有一扇门）；三个槽的材质存在 item.door.mats 里。 */
const DOOR_W = 0.9;        // 门洞净宽（场景 y）
const DOOR_H = 2.25;       // 门洞净高（场景 z）
const DOOR_FW = 0.05;      // 框宽（贴洞边那一圈）
const DOOR_FD = 0.18;      // 框深（比墙厚，两面各凸出一点）
const DOOR_LW = 0.79;      // 门板宽
const DOOR_LH = 2.17;      // 门板高
const DOOR_LD = 0.04;      // 门板厚
const DOOR_KR = 0.03;      // 把手球半径
const DOOR_MS = 720;
const DOOR_OPEN_DEG = -90; // 负 = 往 +x 开（俯视顺时针）
const DOOR_SLOT_NAMES = ['框', '板', '把手'];
const DOOR_SLOT_KEYS = ['frame', 'leaf', 'knob'];

/** 三个槽的默认材质；item.door.mats 里存覆盖值 */
const DOOR_MAT_DEFAULTS = {
  frame: { color: '#e3ddd1', roughness: 0.6, metalness: 0 },
  leaf: { color: '#e3ddd1', roughness: 0.6, metalness: 0 },
  knob: { color: '#3c3f45', roughness: 0.35, metalness: 0.8 },
};

const door = {
  angle: 0,       // 当前角度（度，0 = 关），每帧从 hinge 采样
  hinge: null,    // clone 出来的 hinge 节点（动画驱动它）
  mats: null,     // { frame, leaf, knob } 三个 three 材质
};

/** 门的一段旋转 clip：绕**库 Y 轴**（= 场景竖直轴）的四元数关键帧。
 *  用 easeInOutQuad 采样成 9 个关键帧；用四元数而不是欧拉，避免插值走远路。 */
function doorClip(name, fromDeg, toDeg, ms) {
  const N = 8;
  const times = [];
  const values = [];
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const e = t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
    const deg = fromDeg + (toDeg - fromDeg) * e;
    const half = (deg * Math.PI) / 360;
    times.push(t * (ms / 1000));
    values.push(0, Math.sin(half), 0, Math.cos(half));
  }
  return new THREE.AnimationClip(name, ms / 1000, [
    new THREE.QuaternionKeyframeTrack('hinge.quaternion', times, values),
  ]);
}

/** 建门的层级资产：框（三根合并）/ 门板 / 把手（两个球合并）。
 *  局部坐标是**库 Y-up**：场景 (x, y, z) → (x, z, −y)，z 都相对门洞中心。 */
function buildDoorAsset(item) {
  const mats = {};
  for (const [k, def] of Object.entries(DOOR_MAT_DEFAULTS)) {
    mats[k] = new THREE.MeshStandardMaterial({ ...def, ...(item.door?.mats?.[k] ?? {}) });
  }

  const halfW = DOOR_W / 2;
  const halfH = DOOR_H / 2;
  const innerY = halfW - DOOR_FW;     // 门板靠合页那条边（场景 y）
  const lib = (x, y, z) => [x, z, -y];

  /* 框：左右两根 + 上框，合并成一份几何（一个槽） */
  const frameParts = [];
  for (const s of [-1, 1]) {
    const g = new THREE.BoxGeometry(DOOR_FD, DOOR_H - DOOR_FW, DOOR_FW);
    const p = lib(0, s * (halfW - DOOR_FW / 2), (DOOR_H - DOOR_FW) / 2 - halfH);
    g.translate(p[0], p[1], p[2]);
    frameParts.push(g);
  }
  {
    const g = new THREE.BoxGeometry(DOOR_FD, DOOR_FW, DOOR_W);
    const p = lib(0, 0, DOOR_H - DOOR_FW / 2 - halfH);
    g.translate(p[0], p[1], p[2]);
    frameParts.push(g);
  }
  const frameGeo = mergeGeometries(frameParts, false);
  for (const g of frameParts) g.dispose();

  /* 门板：box 的库尺寸 = (厚, 高, 宽) */
  const leafGeo = new THREE.BoxGeometry(DOOR_LD, DOOR_LH, DOOR_LW);
  /* 把手：两个球，各在门板一侧 */
  const knobParts = [];
  for (const s of [-1, 1]) {
    const g = new THREE.SphereGeometry(DOOR_KR, 16, 12);
    const p = lib(s * (DOOR_LD / 2 + DOOR_KR / 2 + 0.01), 0, 0);
    g.translate(p[0], p[1], p[2]);
    knobParts.push(g);
  }
  const knobGeo = mergeGeometries(knobParts, false);
  for (const g of knobParts) g.dispose();

  const root = new THREE.Group();
  root.name = 'door-asset';
  const frameMesh = new THREE.Mesh(frameGeo, mats.frame);
  frameMesh.name = 'door-frame';
  root.add(frameMesh);

  /* hinge 在门板靠洞边那条竖轴上；门板与把手相对它定位 */
  const hinge = new THREE.Group();
  hinge.name = 'hinge';
  const hp = lib(0, innerY, 0);
  hinge.position.set(hp[0], hp[1], hp[2]);

  const leafMesh = new THREE.Mesh(leafGeo, mats.leaf);
  leafMesh.name = 'door-leaf';
  const lp = lib(0, DOOR_LW / 2, DOOR_LH / 2 + 0.005 - halfH);
  leafMesh.position.set(lp[0], lp[1], lp[2]);

  const knobMesh = new THREE.Mesh(knobGeo, mats.knob);
  knobMesh.name = 'door-knobs';
  const kp = lib(0, DOOR_LW - 0.09, 1.0 - halfH);
  knobMesh.position.set(kp[0], kp[1], kp[2]);

  hinge.add(leafMesh, knobMesh);
  root.add(hinge);
  root.traverse((o) => {
    if (!o.isMesh) return;
    o.castShadow = true;
    o.receiveShadow = true;
  });

  return {
    /* 占位几何：IR 条目 visible:false，只用来让库建可寻址的 mesh 与算 bounds */
    geometry: frameGeo,
    bounds: [[-DOOR_FD / 2, -halfH, -halfW], [DOOR_FD / 2, halfH, halfW]],
    slots: 3,
    slotNames: DOOR_SLOT_NAMES,
    uvMeters: [1, 1],
    doorMats: mats,
    hierarchy: {
      scene: root,
      shift: [0, 0, 0],
      clips: [
        doorClip('开门', 0, DOOR_OPEN_DEG, DOOR_MS),
        doorClip('关门', DOOR_OPEN_DEG, 0, DOOR_MS),
      ],
    },
  };
}

/** 每帧从 hinge 采角度：只给面板与回归读，渲染由节点动画直接驱动 */
function tickDoor() {
  if (!door.hinge) return;
  const q = door.hinge.quaternion;
  /* 纯 Y 轴旋转：q = (0, sin(θ/2), 0, cos(θ/2))；q 与 −q 等价，归一化到 [−180,180] */
  let deg = (2 * Math.atan2(q.y, q.w) * 180) / Math.PI;
  while (deg > 180) deg -= 360;
  while (deg < -180) deg += 360;
  door.angle = deg;
}

/** 场景文件里的整件覆盖（example 自己的扩展字段，不是库的概念）接回库 */
function applyOverridesFromSpec() {
  const list = [];
  for (const p of spec.items) {
    if (p.overrides) list.push({ id: p.id, params: p.overrides });
  }
  if (list.length) renderer.setOverrides(list);
}

async function buildFromSpec() {
  /* 旧 actors 里引用的是上一批 GLB 的贴图；必须在 setScene 释放它们之前摘掉 */
  clearActors();
  const nextAssets = {};
  for (const [id, d] of Object.entries(spec.shapes)) {
    const g = makeShape(d);
    /* makeShape 里 scaleUv 已把 UV 乘到米（8×4 的地板 UV 就是 0~8 / 0~4），
       所以 IR 的 uvMeters 必须是 [1,1] —— 库 shader 还会再乘一次 uvMeters，
       照抄 spec 的 [8,4] 会变成 64×16 米，骨料/木纹在 x 方向多铺 4 倍被拉长。
       spec.shapes[id].uvMeters 是"这块面多少米"，只用来生成几何，不是 IR 口径。 */
    nextAssets[id] = { geometry: g, bounds: boundsOf(g), slots: 1, uvMeters: [1, 1] };
  }

  const texIds = makeTexIds();
  /* 只加载**还有物件在用**的 GLB。删除物件时只删了 item，spec.glb 那条资产
     定义还留着（可能被多个 item 共用，不能跟着删）；可用户随后把磁盘文件
     删了 —— 旧版无条件加载所有条目，孤儿条目 404 后 Promise 挂掉，
     HUD 永远停在"加载素材…"。孤儿不参与渲染，根本不需要加载。 */
  const usedAssets = new Set(spec.items.map((p) => p.asset));
  const pending = Object.entries(spec.glb).filter(([id]) => usedAssets.has(id));

  /* 并发加载（原来是一个一个 await）。总数/字节数先摆进 loadStats，
     HUD 才能显示 "3/12 · 5.2/28.1 MB" 而不是只报一个文件名。 */
  loadStats.total = pending.length;
  loadStats.done = 0;
  loadStats.bytes = 0;
  loadStats.settled = false;   // 每次装配重新开始一轮
  loadStats.files = pending.map(([, d]) => ({ file: d.file, done: false }));

  /* 先把分母取齐再开下：进度条从第一帧起就是准的 */
  await probeSizes(pending);
  loadStats.t0 = performance.now();   // 剩余时间从这里开始算
  startLoadBeat();

  try {
    await mapLimit(pending, GLB_CONCURRENCY, async ([id, d], i) => {
      const row = loadStats.files[i];
      try {
        nextAssets[id] = await loadGlb(d, texIds.texId);
      } catch (e) {
        /* 在用的资产真的缺文件：把问题说清楚，让顶层 catch 显示错误，别再静默卡死 */
        throw new Error(`素材 ${d.file} 加载失败（资产 ${id}）：${e.message}。请恢复该文件，或在场景里删掉使用它的物件。`);
      } finally {
        row.done = true;
        loadStats.done += 1;
        paintLoadHud(true);
      }
    });
  } finally {
    /* 收尾（成功或失败）之后加载进度就作废了。单靠 stopLoadBeat 不够：
       某个 worker 抛错时 Promise.all 立刻 reject，但**其它 worker 还在跑**，
       它们各自 finally 里的 paintLoadHud 会在 reject 之后继续触发，把
       showFatal 写下的错误信息盖回"加载素材 12/12 · 82%"。置位之后
       paintLoadHud 直接早退，谁再调都改不动 HUD。 */
    loadStats.settled = true;
    /* 无论成败都要停：心跳会一直改 HUD，把"就绪"或错误信息盖掉 */
    stopLoadBeat();
  }

  /* 隔断门：一个物件三块子部件，走层级路径（和带动画 GLB 一模一样） */
  const doorItem = spec.items.find((i) => i.asset === 'door-asset');
  if (doorItem) nextAssets['door-asset'] = buildDoorAsset(doorItem);

  /* GLB 的"文件"材质也登记成 IR 材质：这样物件能像引用内建材质一样引用它，
     一个 `materials: ['file']` 就表示"这个物件的每个槽都用 GLB 原材质"。
     文件材质的编辑（颜色/粗糙度）只存**乘数**在 `spec.glb[id].slotTint` 里 ——
     贴图 id 是每次装配现场发的号，存进 JSON 下次就对不上了。 */
  /* IR 资产级 clip 定义：three 的 AnimationClip 只是普通对象，和 geometry/texture
     一样现场构造；每件物件各自的节点树在下面建，库用 animationRoot 逐件建 mixer。 */
  for (const a of Object.values(nextAssets)) {
    if (!a.hierarchy) continue;
    a.clips = a.hierarchy.clips.map((clip, i) => ({
      key: String(i), clip, name: a.animations?.[i]?.name ?? clip.name ?? String(i),
    }));
  }

  /* 带动画的物件：节点树挂进 actors，必须在 setScene 之前挂好（库算包围盒时要算进去）。
     同资产的多件必须各自 clone —— 一件一个 mixer，共用 root 会互相写同一棵树。 */
  const animationRoots = new Map();
  /* 门的真实几何也要参与拾取：开 90° 后门板已经不在 AABB 里，只靠代理盒点不中 */
  const doorPickMeshes = [];
  door.hinge = null;
  door.mats = null;

  for (const p of spec.items) {
    const asset = nextAssets[p.asset];
    if (!asset?.hierarchy) continue;
    const root = new THREE.Group();
    root.name = `actor:${p.id}`;
    root.matrixAutoUpdate = false;
    root.matrix.fromArray(matrixOf(p));
    /* SkeletonUtils.clone 会连骨骼一起复制；普通 Object3D.clone 对 SkinnedMesh 是错的 */
    const inner = cloneSkeleton(asset.hierarchy.scene);
    /* loadGlb 为了让家具立在 y=0 做过枢轴平移，层级这份要做同样的平移才对齐 */
    inner.position.add(new THREE.Vector3(...asset.hierarchy.shift));
    root.add(inner);
    root.traverse((o) => {
      if (!o.isMesh) return;
      o.castShadow = true;
      o.receiveShadow = true;
    });
    animationRoots.set(p.id, root);
    renderer.actors.add(root);

    if (p.asset === 'door-asset') {
      /* 门：记住动画驱动的 hinge 与三个槽的材质；真实几何进拾取 */
      door.hinge = root.getObjectByName('hinge');
      door.mats = asset.doorMats;
      root.traverse((o) => {
        if (!o.isMesh) return;
        o.name = p.id;
        doorPickMeshes.push(o);
      });
    }
  }

  const nextMaterials = { ...spec.materials };
  const nextFileIds = new Set();
  for (const [aid, a] of Object.entries(nextAssets)) {
    (a.fileMats ?? []).forEach((raw, i) => {
      if (!raw) return;
      let fm = raw;
      const tint = spec.glb[aid]?.slotTint?.[i];
      if (tint) {
        fm = {
          ...fm,
          pbr: {
            ...fm.pbr,
            color: tint.color ?? fm.pbr.color,
            roughness: typeof tint.roughness === 'number' ? tint.roughness : fm.pbr.roughness,
          },
        };
      }
      const id = `file-${aid}-${i}`;
      nextMaterials[id] = fm;
      nextFileIds.add(id);
    });
  }

  const nextIr = {
    version: 1,
    units: 'm',
    /* 场景是 Z-up（XY 地面 / Z 高度），但几何和 item.matrix 都已在示例侧
       转成库 Y-up（matrixOf / makeShape / loadGlb 都不带 fix）。
       这里必须写 'y' —— 写 'z' 会让库再给几何做一次 -90°，墙就躺倒了。 */
    up: 'y',
    assets: nextAssets,
    materials: nextMaterials,
    textures: texIds.textures,
    items: spec.items.map((p) => {
      const asset = nextAssets[p.asset];
      const slots = asset?.slots ?? 1;
      const slotMats = Array.from({ length: slots }, (_, i) => {
        const list = p.materials ?? [];
        const v = list.length ? list[Math.min(i, list.length - 1)] : null;
        return isFileAlias(v) ? `file-${p.asset}-${i}` : v;
      });
      /* 有动画的件由 actors 里的节点树渲染；IR 这条只保留 id / 矩阵 / 包围盒，
         visible:false 让库建出可寻址的 Mesh 但不画、也不进实例组。 */
      const animated = Boolean(asset?.hierarchy);
      /* 窗光板是"假天空"：它既不投影、也不该接影子 —— 是一块发光的面，
         不是玻璃。让它吃阴影，太阳/月亮从背面打过来时会在边缘压出一圈虚线
         （阴影贴图在薄框边上的走样），夜里尤其明显。 */
      const isSkyCard = p.asset === 'window';
      /* 门的两条 clip 是"动作"不是"循环"：默认 loop=false，播完停在末帧 */
      const isDoor = p.asset === 'door-asset';
      return {
        id: p.id,
        asset: p.asset,
        matrix: matrixOf(p),
        materials: slotMats,
        fixed: p.fixed === true,
        renderState: {
          ...(p.renderState ?? {}),
          ...(animated ? { visible: false } : {}),
          ...(isSkyCard ? { castShadow: false, receiveShadow: false } : {}),
        },
        animationRoot: animationRoots.get(p.id),
        animation: isDoor
          ? { clips: [{ clip: '0', on: false, loop: false }, { clip: '1', on: false, loop: false }] }
          : p.animation,
      };
    }),
    /* 场景文件里的灯 pos / target / shadowFocus 是 Z-up 场景坐标，
       库按 Y-up 用，组装 IR 时统一换算（sun.dir 是角度对，库自己的口径，不动） */
    lights: {
      ...spec.lights,
      slots: spec.lights.slots.map((s) => ({
        ...s,
        ...(s.pos ? { pos: toLibArray(s.pos) } : {}),
        ...(s.target ? { target: toLibArray(s.target) } : {}),
      })),
      ...(spec.lights.shadowFocus ? { shadowFocus: toLibArray(spec.lights.shadowFocus) } : {}),
    },
    env: spec.env,
    atmosphere: {
      ...spec.atmosphere,
      fog: spec.atmosphere.fog ? {
        ...spec.atmosphere.fog,
        box: spec.atmosphere.fog.box?.map(toLibArray),
      } : null,
    },
  };

  const next = buildProxies(nextIr, nextAssets);

  /* 旧的拾取代理是普通 Mesh，不归库管，得自己释放 */
  for (const p of proxies.values()) {
    p.geometry.dispose();
    p.material.dispose();
  }

  assets = nextAssets;
  materials = nextMaterials;
  textures = texIds.textures;
  ir = nextIr;
  pickables = next.pickables.concat(doorPickMeshes);
  proxies = next.proxies;
  fileMaterialIds = nextFileIds;
  itemsById = new Map(nextIr.items.map((it) => [it.id, it]));
  /* 变换重置的基准在这里定格：之后保存改写的 spec 不算"原值" */
  scaleBase.clear();
  posBase.clear();
  rotBase.clear();
  for (const p of spec.items) {
    scaleBase.set(p.id, p.scale ? [...p.scale] : [1, 1, 1]);
    posBase.set(p.id, p.pos ? [...p.pos] : [0, 0, 0]);
    rotBase.set(p.id, p.rot ? [...p.rot] : [0, 0, 0]);
    rotEdit.set(p.id, p.rot ? [...p.rot] : [0, 0, 0]);
  }
  labels = new Map(spec.items.map((it) => [it.id, it.label ?? it.id]));

  warnings = renderer.setScene(nextIr);
  applyOverridesFromSpec();
}

async function reloadScene() {
  hud.textContent = '装配场景…';
  try {
    await buildFromSpec();
  } catch (e) {
    /* 任何装配失败都要留下可见的现场 —— 不能让 HUD 停在「加载素材 …」。
       调用者（删除/复制/导入）的 catch 负责回滚 spec，这里只负责"说清楚"。 */
    showFatal(e);
    throw e;
  }
  /* 装配成功：解除冻结。上一次可能是失败的（错误信息还在屏上），
     这次成功就该让统计重新接管 HUD。 */
  hudFrozen = false;
  onSceneReloaded?.();
  hud.textContent = '就绪';
}

/** 装配失败：HUD 必须说清楚是哪一步出错、怎么恢复。
 *  以前顶层 `await reloadScene()` 没有 catch —— GLB 404 后 unhandled rejection，
 *  HUD 就永远停在「加载素材 …」，用户只能刷新，刷新还是一样。 */
function showFatal(err) {
  const msg = err?.message ?? String(err);
  /* 冻结统计刷新：渲染循环每 20 帧会用 `物件 N → mesh M …` 覆盖 hudBase，
     把这条错误信息冲掉，屏幕上就只剩一个"空场景"的统计，看着像没报错。
     失败之后场景本来也没装配成功，那些统计数字没有意义。 */
  hudFrozen = true;
  hudBase = `场景装配失败：${msg}\n恢复方法：把报错的 GLB 放回 assets/ 对应路径，`;
  hudBase += '或在场景 JSON 里删掉使用它的物件与该资产条目。';
  hud.textContent = hudBase;
  console.error('[showroom] 装配失败', err);
  edStatus?.(`装配失败：${msg}`, 'err');
}

/* 降档演示：`?q=low` 打开一组"最省又最不伤观感"的参数。
   这不是库自动降的档 —— 库只暴露能省什么，换不换由调用者按实测决定。 */
const LOW_Q = new URLSearchParams(location.search).get('q') === 'low';
if (LOW_Q) {
  renderer.setQuality({
    dprCap: 1,          // 高分屏上这是填充率的第一杀手
    aoScale: 0.35,      // AO 半分辨率 → 三分之一
    shadowSize: 1024,   // 影子本来就软，1024 够
    shadowUpdateHz: 15, // 影子不必跟着每一帧重算
    msaa: 0,
  });
}

const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 200);
camera.position.set(5.4, 5, 9.6);
const controls = new OrbitControls(camera, canvas);
controls.target.set(-1, 0.85, 0.3);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.minDistance = 2;
controls.maxDistance = 28;
controls.maxPolarAngle = Math.PI / 2 - 0.04;
controls.update();
renderer.setCamera(camera);
/* AO 默认 2.6 会把墙角/接触处压得像黑洞，和 sense legacy（1.0）的柔和感差一大截。
   这是示例的审美口径，不写进库的 DEFAULT_PIPELINE（那是全局默认，别的调用者不该被改）。 */
renderer.setPipeline({ dofFocus: camera.position.distanceTo(controls.target), aoStrength: 1.2 });
/* 阴影边缘保持 PCF：实测 VSM 半径 0.6~2 的收益（半影只有 1~2px）抵不过 light
   bleeding（窗框上冒亮线）+ 每盏灯两遍模糊。sense 的柔和感主要来自抬天光/补光，
   不是 PCFSoft 的边缘。需要 VSM 时 setQuality({shadowSoftness:1, shadowRadius}) 即可。 */
controls.addEventListener('change', () => {
  renderer.setPipeline({ dofFocus: Math.max(0.5, camera.position.distanceTo(controls.target)) });
});

/* 画布尺寸变了要让帧窗口重新开始测（窗口拉大 = 填充率直接翻倍）。
   用钩子而不是直接调：这里在模块求值中途，帧计时/自适应那段还没定义。 */
let onCanvasResize = null;
const resize = () => {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  camera.aspect = w / Math.max(1, h);
  camera.updateProjectionMatrix();
  onCanvasResize?.();
};
resize();
addEventListener('resize', resize);

/* ── 选中高亮（三维角标）───────────────────────────────────────────────
 *
 * 高亮走库的 overlay 挂载点：`renderer.overlay` 是库挂在渲染场景里的 Group，
 * 我们把线框放进去，于是它和场景一起过相机、过透视、跟着物件矩阵走。
 * 分工：库只挂载与渲染；"什么被选中"、"框长什么样"全在调用者这边。
 *
 * 形状：**8 个角各三段短棱**，不是整圈线框 —— 不糊住材质，又能看出这个框在空间里
 * 的朝向（整圈线框看起来仍像贴图的东西，角标才像三维）。
 *
 * 画法：addons 的 fat line（`LineSegments2` + `LineMaterial`），线宽按屏幕像素给，
 * 远近都是 2px。早先是用"细方条 + 顶点沿法线外偏 1 像素"求屏幕恒定粗细，
 * 但方条有 4 个侧面、各偏各的：侧面看过去就是**两条平行棱**——也就是肉眼看到的
 * 重影。fat line 直接在屏幕空间给一条带，本来就是单线，也省掉自定义着色器。
 */
const cardEl = document.getElementById('card');

const SEL_COLOR = 0x3b82f6;
const SLOT_COLOR = 0xd98f00;

/* 蓝框：跟着物件走，开深度测试——被家具挡住的棱自动消失，像"隐线消除" */
const selMat = new LineMaterial({
  color: SEL_COLOR,
  linewidth: 2,
  transparent: true,
  opacity: 0.95,
  depthWrite: false,
});
/* 黄框：圈的是"这个槽是哪块"，它贴着自己的包围盒、前后都有东西，
   开深度测试就只剩几段碎线（实测几乎看不见）。所以画在最上层，
   代价是隔着家具也能看到——这是提示，不是几何。 */
const slotMat = new LineMaterial({
  color: SLOT_COLOR,
  linewidth: 2,
  transparent: true,
  opacity: 0.95,
  depthTest: false,
  depthWrite: false,
});

/* fat line 的线宽按像素算，画布尺寸一变就得同步 resolution。
   单独挂监听而不是写进上面的 resize()：那个函数在本块之前就定义并调用过，
   引用这些材质会撞上 TDZ。 */
const syncLineResolution = () => {
  const w = canvas.clientWidth || 1;
  const h = canvas.clientHeight || 1;
  selMat.resolution.set(w, h);
  slotMat.resolution.set(w, h);
};
syncLineResolution();
addEventListener('resize', syncLineResolution);

/** 8 个角各三段短棱（从角点向内侧收到 L），返回 LineSegmentsGeometry 的端点数组 */
function bracketPositions(w, h, d) {
  /* L 带下限：薄底板那种高度 4cm 的部件，按比例算出来的棱只有 1cm，等于看不见 */
  const L = Math.max(0.02, Math.min(0.22, Math.min(w, h, d) * 0.3));
  const out = [];
  const half = [w / 2, h / 2, d / 2];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const c = [sx * half[0], sy * half[1], sz * half[2]];
        for (let axis = 0; axis < 3; axis++) {
          const s = axis === 0 ? sx : axis === 1 ? sy : sz;
          const inner = [c[0], c[1], c[2]];
          inner[axis] = c[axis] - s * L;
          out.push(c[0], c[1], c[2], inner[0], inner[1], inner[2]);
        }
      }
    }
  }
  return out;
}

/* 按尺寸缓存：蓝框（整件）与黄框（某个槽）共用同一份几何，同尺寸只建一次 */
const bracketGeoCache = new Map();
function bracketGeometry(w, h, d) {
  const key = `${w.toFixed(3)}|${h.toFixed(3)}|${d.toFixed(3)}`;
  let g = bracketGeoCache.get(key);
  if (!g) {
    g = new LineSegmentsGeometry().setPositions(bracketPositions(w, h, d));
    bracketGeoCache.set(key, g);
  }
  return g;
}

const selRoot = new THREE.Group();
selRoot.matrixAutoUpdate = false;   // 矩阵由调用者每帧写
const selSolid = new LineSegments2(new LineSegmentsGeometry(), selMat);
selSolid.frustumCulled = false;     // 手写矩阵，别让 three 按旧包围球剔掉
selSolid.renderOrder = 20;
selRoot.add(selSolid);
selRoot.visible = false;
renderer.overlay.add(selRoot);

/* 自身深度代理：用选中物件的**真实几何**只写深度、不写颜色。
   叠加层由库在主链之后、干净深度上单独渲染 —— 没有它，蓝框谁都不被挡；
   有了它，只有框落在物件背面时才消失，也就是"只被自己遮挡"。
   不能拿拾取盒（AABB）顶替：它和蓝框共面，会 z-fighting 出条纹。 */
/* 没有选中时占位用的空几何（真正渲染时换成选中物件的 asset.geometry） */
const SHARED_EMPTY_GEO = new THREE.BufferGeometry();
const selDepthMat = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
const selDepth = new THREE.Mesh(SHARED_EMPTY_GEO, selDepthMat);
selDepth.frustumCulled = false;
selDepth.matrixAutoUpdate = false;
selDepth.renderOrder = 18;          // 先写深度，蓝框（20）再按它做 depthTest
const selDepthRoot = new THREE.Group();
selDepthRoot.matrixAutoUpdate = false;
selDepthRoot.add(selDepth);
selDepthRoot.visible = false;
renderer.overlay.add(selDepthRoot);

/* ── 槽位示意框（黄）──────────────────────────────────────────────────
 *
 * 材质槽是库的概念，画面上本来没有对应物。一件 GLB 合并后是一套几何 + groups，
 * 每个 group 就是某个槽的三角形范围；程序化壳体没有 groups，整件就是 0 号槽。
 * 所以按 group 求局部包围盒，在它八个角上画短棱，"我现在改的是哪块"就看得见了。
 *
 * 只在面板里点槽时出现，画面里点选仍是整件 —— 拾取粒度不跟槽走。
 * 尺寸比蓝色角标内收 6mm（角标外扩 12mm），细看是两层，不会糊在一起。
 */
const slotMesh = new LineSegments2(new LineSegmentsGeometry(), slotMat);
slotMesh.frustumCulled = false;
slotMesh.renderOrder = 19;          // 压在蓝色角标之下
const slotRoot = new THREE.Group();
slotRoot.matrixAutoUpdate = false;
slotRoot.add(slotMesh);
slotRoot.visible = false;
renderer.overlay.add(slotRoot);

/* 槽位局部包围盒：合并几何的 group.start/count 是顶点范围（非索引），
   索引几何则是下标范围 —— 两种都认。 */
const slotBoundsCache = new Map();
function slotBounds(assetId, asset, slot) {
  const key = `${assetId}:${slot}`;
  const hit = slotBoundsCache.get(key);
  if (hit) return hit;

  const g = asset.geometry;
  const pos = g.getAttribute('position');
  const idx = g.index;
  const ranges = (g.groups ?? []).filter((x) => x.materialIndex === slot);
  let lo, hi;
  if (!ranges.length) {
    lo = [...asset.bounds[0]];
    hi = [...asset.bounds[1]];
  } else {
    lo = [Infinity, Infinity, Infinity];
    hi = [-Infinity, -Infinity, -Infinity];
    for (const r of ranges) {
      for (let k = 0; k < r.count; k++) {
        const vi = idx ? idx.getX(r.start + k) : r.start + k;
        for (let c = 0; c < 3; c++) {
          const v = pos.getComponent(vi, c);
          if (v < lo[c]) lo[c] = v;
          if (v > hi[c]) hi[c] = v;
        }
      }
    }
  }
  const out = { lo, hi };
  slotBoundsCache.set(key, out);
  return out;
}

let slotKey = '';
let slotLocal = new THREE.Matrix4();   // 槽位包围盒：中心 + 尺寸（局部空间）

/** 按当前选中槽重画黄框；没有物件、或没有选中任何槽就隐藏 */
function updateSlotBox() {
  const it = itemsById.get(selectedId);
  const asset = it && assets[it.asset];
  const proxy = selectedId != null ? proxies.get(selectedId) : null;
  if (!it || !asset || !proxy || activeSlot < 0) {
    slotRoot.visible = false;
    return;
  }
  const slot = activeSlot;
  const b = slotBounds(it.id, asset, slot);
  slotKey = `${it.id}:${slot}`;
  /* 外扩 6mm：贴着部件表面画会一半埋进去；蓝色角标是外扩 12mm，正好是两层 */
  const size = [0, 1, 2].map((i) => Math.max(0.01, b.hi[i] - b.lo[i]) + 0.012);
  const c = [0, 1, 2].map((i) => (b.hi[i] + b.lo[i]) / 2);
  slotMesh.geometry = bracketGeometry(size[0], size[1], size[2]);
  slotLocal = new THREE.Matrix4().makeTranslation(c[0], c[1], c[2]);
  slotRoot.matrix.copy(proxy.matrix).multiply(slotLocal);
  slotRoot.matrixWorldNeedsUpdate = true;
  slotRoot.visible = true;
}

let selLocal = new THREE.Matrix4();   // 局部包围盒：中心平移
let selGeoKey = '';

/* 材质**大分类**的中文名：库的 `describe().baseCategory` 给类别（wood/stone/…），
   这里只负责翻成界面文案。下拉显示成「木-蜜色橡木」——同一类挨在一起，
   隔着几屏也能看出"这是木还是石"，不用去记每个 legacy 名字。 */
const BASE_CATEGORY_NAMES = {
  wood: '木', stone: '石', metal: '金属', fabric: '织物', paint: '涂料', transparent: '透明',
};

/* 内建材质的显示名（id 来自库的材质目录 = legacy 的材质目录）。
   名字不能撞：baseOptions 按名字去重，撞了后一项就从下拉里消失、显示成"无"。 */
const BASE_NAMES = {
  oak: '蜜色橡木', whiteoak: '白橡木', walnut: '胡桃木', smoked: '烟熏橡木', ash: '黑梣木',
  darkwood: '深色木器',
  concrete: '混凝土', terrazzo: '水磨石', travertine: '洞石', marble: '大理石', slate: '板岩',
  metal: '金属',
  linen: '亚麻', wool: '灰羊毛', boucle: '圈绒', rust: '锈红羊毛', knit: '燕麦针织',
  velvet: '藏青丝绒', ochre: '赭黄丝绒', leather: '干邑皮革', felt: '炭灰毛毡',
  rug: '短绒地毯', shortpile: '短绒地毯', fabric: '织物',
  paint: '乳胶漆', chalk: '白灰墙', limewash: '石灰洗', clay: '陶土', plaster: '石膏灰泥',
  glass: '玻璃', pane: '玻璃', generic: '纯色',
};


let selectedId = null;
let posEl = null;

/* ── 左侧：场景级渲染参数（内容全部来自 describe()）────────────────────
 *
 * 这一块不写死任何滑杆：`renderer.describe()` 给出参数名、范围、步长、
 * `affects`（uniform = 即时，regroup = 松手再提交）和依赖关系。
 * 加参数只需在库里加一行 schema，页面不用动。
 */
const panelEl = document.getElementById('panel');
const panelBody = document.getElementById('panelBody');
document.getElementById('panelHead').addEventListener('click', () => {
  panelEl.classList.toggle('collapsed');
});

const caps = renderer.describe();
/* 参数按**大项**（`describe().sections`）分组：一节 = 一个特性（AO / 阴影 / 辉光…），
   标题右侧是这一节的总开关，点标题折叠。以前按"即时生效 / 需要重建"分两段，
   结果 AO 半径和阴影预算挤在同一个筐里 —— 那是**代价**的分类，不是特性的分类。 */
const renderParams = caps.params.filter((p) => p.scope === 'render' && p.type !== 'enum');
const paramState = Object.fromEntries(renderParams.map(
  (p) => [p.key, Array.isArray(p.def) ? [...p.def] : p.def],
));
const paramRows = new Map();
/* 每一节的折叠态；记忆在 localStorage 里，刷新后保持 */
const SEC_STORE = 'showroom.sections';
let secOpen = {};
try { secOpen = JSON.parse(localStorage.getItem(SEC_STORE) ?? '{}') ?? {}; } catch { secOpen = {}; }
const saveSec = () => {
  try { localStorage.setItem(SEC_STORE, JSON.stringify(secOpen)); } catch { /* 隐私模式 */ }
};

const fmtNum = (v) => (typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(2) : String(v));

/* ── 大项总开关 ────────────────────────────────────────────────────────
 * 值由库定义（`sections[].toggle`：bool 的关 = false，强度的关 = 0），页面不自己挑
 * "哪个参数算开关"。关掉时把原值记下来，再打开就回到刚才那一档 —— 关一下再开
 * 发现强度回到默认值，比没有开关更糟。
 * 关掉只写一个参数：AO 写强度 0（摘 pass）、阴影写预算 0（所有灯不投影）。
 */
const toggleSlot = new Map();     // section.key -> { input, body }
const lastOn = new Map();         // section.key -> 关掉之前的值

const secIsOn = (sec) => {
  if (!sec.toggle) return true;
  const v = paramState[sec.toggle.key];
  return typeof sec.toggle.off === 'boolean'
    ? v !== sec.toggle.off
    : Number(v) > Number(sec.toggle.off);
};

/** 每节的子项是否可点：这一节开着 + 参数自己的 requires 满足 */
const rowEnabled = (p) => {
  const sec = caps.sections.find((s) => s.key === p.section);
  if (sec && !secIsOn(sec)) return false;
  return !p.requires || p.requires.every((k) => {
    const v = paramState[k];
    return typeof v === 'boolean' ? v : Number(v) > 0;
  });
};

const refreshDeps = () => {
  for (const p of renderParams) {
    const row = paramRows.get(p.key);
    if (!row) continue;
    const ok = rowEnabled(p);
    row.classList.toggle('dis', !ok);
    /* 一行可能有多个控件（辉光的三联数字就是三个）：只禁第一个的话，
       整节关掉以后还能接着拖后两个 */
    for (const el of row.querySelectorAll('input, select')) el.disabled = !ok;
  }
};

/* 面板项分两类：管线（setPipeline）与画质（setQuality）。
   两边都有校验，页面不替库决定 clamp —— 传原值、让库告警。 */
/** 把一行的控件值刷成 paramState（总开关改写参数时，滑杆不能还停在旧值上） */
const syncRowValue = (p) => {
  const row = paramRows.get(p.key);
  if (!row) return;
  const v = paramState[p.key];
  if (p.type === 'bool') {
    const cb = row.querySelector('input[type=checkbox]');
    if (cb) cb.checked = Boolean(v);
  } else if (p.type === 'vec3') {
    [...row.querySelectorAll('input')].forEach((inp, i) => { inp.value = fmtNum(v[i]); });
  } else if (isSelect(p)) {
    const sel = row.querySelector('select');
    if (sel) sel.value = String(v);
  } else {
    const range = row.querySelector('input');
    const val = row.querySelector('.val');
    if (range) range.value = String(v);
    if (val) val.textContent = fmtNum(Number(v)) + (p.unit ?? '');
  }
};

const applyParam = (p, value) => {
  paramState[p.key] = value;
  const key = p.key.replace(/^(pipeline|quality)\./, '');
  if (p.key.startsWith('quality.')) renderer.setQuality({ [key]: value });
  else renderer.setPipeline({ [key]: value });
  syncRowValue(p);
  syncToggles();          // 改的可能正是某节的总开关（bool / 强度型都算）
  refreshDeps();
};

/** 把每个总开关的勾选态刷成当前值（外部改了参数时也要对得上） */
const syncToggles = () => {
  for (const sec of caps.sections) {
    const slot = toggleSlot.get(sec.key);
    if (!slot) continue;
    const on = secIsOn(sec);
    slot.input.checked = on;
    slot.wrap.classList.toggle('off', !on);
    const tx = slot.wrap.querySelector('span');
    if (tx) tx.textContent = on ? '开' : '关';
  }
};

/** 写一个总开关：关 → 记下原值再写 off；开 → 回到关之前那一档（没有就回默认） */
const setSection = (sec, on) => {
  if (!sec.toggle) return;
  const p = renderParams.find((x) => x.key === sec.toggle.key);
  if (!p) return;
  if (!on) {
    if (secIsOn(sec)) lastOn.set(sec.key, paramState[p.key]);
  }
  const back = lastOn.get(sec.key);
  const value = on
    ? (back !== undefined && back !== sec.toggle.off ? back : p.def)
    : sec.toggle.off;
  if (value === paramState[p.key]) { syncToggles(); refreshDeps(); return; }
  applyParam(p, value);
};

/* `type:'int'` 且给了 options 的项是"几选一"（MSAA、阴影贴图边长），
   用下拉而不是滑杆：滑杆会产生 1536 这种不在 2 的幂上的值，库还得回头 snap。 */
const isSelect = (p) => p.type === 'int' && Array.isArray(p.options) && p.options.length > 0;

const rowHtml = (p) => {
  if (p.type === 'bool') {
    return { cls: 'row chk', html: `<label><input type="checkbox"><span>${p.label}</span></label>` };
  }
  if (p.type === 'vec3') {
    return { cls: 'row vec', html: `<span title="${p.label}">${p.label}</span><div class="vec3">${[0, 1, 2]
      .map((i) => `<input type="number" step="0.01" data-i="${i}">`).join('')}</div>` };
  }
  if (isSelect(p)) {
    return { cls: 'row', html: `<span title="${p.label}">${p.label}</span><select>${p.options
      .map((o) => `<option value="${o}">${o}</option>`).join('')}</select><span class="val"></span>` };
  }
  return { cls: 'row', html: `<span title="${p.label}">${p.label}</span><input type="range" min="${p.min ?? 0}" `
    + `max="${p.max ?? 1}" step="${p.step ?? 0.01}"><span class="val"></span>` };
};

/** 布尔型的"本节总开关"由标题上的勾选框承担，行内不再画第二个 */
const isBoolToggle = (p) => p.type === 'bool'
  && caps.sections.some((sec) => sec.toggle?.key === p.key);

const buildRow = (p) => {
  const { cls, html } = rowHtml(p);
  const row = document.createElement('div');
  row.className = cls;
  row.innerHTML = html;
  if (p.type === 'bool') {
    const cb = row.querySelector('input');
    if (!cb) return row;                 // 总开关那行只有文字
    cb.checked = Boolean(paramState[p.key]);
    cb.addEventListener('change', () => applyParam(p, cb.checked));
  } else if (p.type === 'vec3') {
    const inputs = [...row.querySelectorAll('input')];
    inputs.forEach((inp, i) => {
      inp.value = fmtNum(paramState[p.key][i]);
      inp.addEventListener('change', () => applyParam(p, inputs.map((x) => Number(x.value))));
    });
  } else if (isSelect(p)) {
    const sel = row.querySelector('select');
    sel.value = String(paramState[p.key]);
    const val = row.querySelector('.val');
    if (val) val.textContent = '';
    sel.addEventListener('change', () => applyParam(p, Number(sel.value)));
  } else {
    const range = row.querySelector('input');
    const val = row.querySelector('.val');
    range.value = String(paramState[p.key]);
    const show = () => { val.textContent = fmtNum(Number(range.value)) + (p.unit ?? ''); };
    show();
    /* uniform 级的即时生效；regroup 会重建 composer，等松手 */
    range.addEventListener('input', () => {
      show();
      if (p.affects === 'uniform') applyParam(p, Number(range.value));
    });
    range.addEventListener('change', () => {
      if (p.affects !== 'uniform') applyParam(p, Number(range.value));
    });
  }
  return row;
};

/* 按 sections 顺序建折叠节；没有 section 的参数（以后新加的）收进"其他"，
   不至于悄悄从面板上消失 */
const secOrder = [...caps.sections];
const orphans = renderParams.filter((p) => !secOrder.some((s) => s.key === p.section));
if (orphans.length) secOrder.push({ key: '__other', label: '其他' });

for (const sec of secOrder) {
  const own = renderParams.filter((p) => p.section === sec.key
    || (sec.key === '__other' && !p.section));
  if (!own.length) continue;
  /* 只有总开关本身的一节（调色）没有子项可折：标题行就是全部，别给一个点了没反应的箭头 */
  const rows = own.filter((p) => !isBoolToggle(p));
  const flat = rows.length === 0;

  const open = secOpen[sec.key] !== false;   // 缺省展开
  const wrap = document.createElement('div');
  wrap.className = 'sec' + (flat ? ' flat' : '') + (open ? '' : ' collapsed');
  const hd = document.createElement('div');
  hd.className = 'sechd';
  hd.innerHTML = (flat ? '' : '<span class="caret">▾</span>')
    + `<span class="seclab">${sec.label}</span>`;
  const body = document.createElement('div');
  body.className = 'secbody';

  if (sec.toggle) {
    /* 总开关：自绘小方框（和参数行的勾选同一套观感），点它不折叠 */
    const tog = document.createElement('label');
    tog.className = 'sectog';
    tog.title = '整节开关';
    tog.innerHTML = '<input type="checkbox"><span>开</span>';
    const inp = tog.querySelector('input');
    inp.addEventListener('click', (e) => e.stopPropagation());
    inp.addEventListener('change', () => setSection(sec, inp.checked));
    /* 勾选态与「开 / 关」文字都由 syncToggles 统一刷，这里只登记 */
    tog.addEventListener('click', (e) => e.stopPropagation());
    hd.appendChild(tog);
    toggleSlot.set(sec.key, { input: inp, wrap: tog });
  }

  if (!flat) {
    hd.addEventListener('click', () => {
      const collapsed = wrap.classList.toggle('collapsed');
      secOpen[sec.key] = !collapsed;
      saveSec();
    });
  }
  wrap.append(hd, body);
  panelBody.appendChild(wrap);

  for (const p of rows) {
    const row = buildRow(p);
    paramRows.set(p.key, row);
    body.appendChild(row);
  }
}
syncToggles();
refreshDeps();

/* ── 自适应像素比（`quality.dprCap`）────────────────────────────────────
 *
 * 为什么需要：AO / 雾 / 辉光 / 调色都是**全屏 pass**，成本 ≈ 像素数。窗口拉到 2K、
 * 或者高分屏（dpr=2）下，光栅化面积是 1280 窗口的 4~9 倍 —— 实测同一机位
 * 从 1280² 的 6ms 涨到 3840² 的 23ms。**掉帧不是因为场景重，是因为填充率。**
 *
 * 库不替调用者降档（它只暴露 `dprCap`，见 quality.ts 的头注释），所以降不降在
 * 这一层按**实测 raf 间隔**决定。
 *
 * 判据用 **p50 / p75 而不是 p95**：截图、切标签页、GC 都会在 p95 上留下几十毫秒的
 * 尖峰，拿 p95 决策会被一次截图带偏（实测连拍 8 张就掉到 0.75，而帧率其实一直 60）。
 *   · p50 > 1.15×刷新间隔，连续两次 → 降 0.25（只改像素比，不重建、不重编译）
 *   · p75 贴着刷新间隔（还有余量），连续八次且过了冷静期 → 升 0.25
 * 刷新间隔用窗口里最快那 5% 的帧估（60Hz≈16.7，144Hz≈6.9），别硬编码。
 * 降档后回升有"冷静期"（5s 起步、逐次翻倍到 60s），避免在临界点来回跳。
 *
 * 手动拖过「像素比上限」滑杆、或者 `setView` 复原过画质，就停用自动（HUD 显示"手动"）——
 * 用户接管了就不该再被改回去。
 */
const dprParam = renderParams.find((p) => p.key === 'quality.dprCap');
/* 上限不超过 2：再高只是把同一个像素画四遍，家装材质看不出差别 */
const dprCeil = () => Math.min(2, Math.max(1, window.devicePixelRatio || 1));
/* 下限到 0.75：dpr=1 的 4K 窗口没有别的地板可退，再往上就只能关效果了。
   0.75 的画面只是轻微发软，换来的填充率是 1.8 倍 */
const DPR_MIN = 0.75;
const DPR = {
  auto: !LOW_Q,
  /* 起手先压到 1.5：dpr=2 的屏幕少花一半填充率，画面上只是极轻微的发软 */
  value: LOW_Q ? 1 : Math.min(dprCeil(), 1.5),
  at: 0,
  down: 0,
  up: 0,
  /* 降档后的"冷静期"：每次降档翻倍（5s → 10s → … → 60s），
     防止在临界点上反复升降（画面忽清忽糊比稳定低一档更难受） */
  hold: 0,
  /* 在这台机器上"跑不动过"的档位：升档跳过它们，不再交学费 */
  bad: new Set(),
};

/** 写像素比 + 把面板滑杆同步过去（程序赋值不触发 input 事件，所以不会被当成"手动"） */
const setDpr = (v) => {
  const value = Math.round(v * 100) / 100;
  if (dprParam) {
    paramState[dprParam.key] = value;
    const row = paramRows.get(dprParam.key);
    const inp = row?.querySelector('input');
    const val = row?.querySelector('.val');
    if (inp) inp.value = String(value);
    if (val) val.textContent = fmtNum(value);
  }
  renderer.setQuality({ dprCap: value });
};

if (dprParam) {
  /* 手动改 = 停用自动。拖到 0（不设限）也一样 —— 那是明确的选择 */
  const inp = paramRows.get(dprParam.key)?.querySelector('input');
  inp?.addEventListener('input', () => { DPR.auto = false; });
  inp?.addEventListener('change', () => { DPR.auto = false; });
}
if (!LOW_Q) setDpr(DPR.value);

/** 只统计"正常帧"的分位数：截图（readback 要几十毫秒）、GC、切标签页都会留下 100ms+ 的
 *  假帧，把它们算进 p50 会让自适应误判成"渲染跟不上"。真渲染慢是**整片**都慢。 */
const ftPctClean = (q) => {
  const a = [];
  for (let i = 0; i < ftCount; i++) if (ftMs[i] > 0 && ftMs[i] < 100) a.push(ftMs[i]);
  if (a.length < 40) return 0;
  a.sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.round(q * (a.length - 1)))];
};

/** 每 600ms 看一次帧窗口；返回 true 表示刚改过档
 *
 * 判据用 **p50 / p75 而不是 p95**：截图、切标签页、GC 都会在 p95 上留下 50~100ms 的尖峰，
 * 拿 p95 决策会被一次截图带偏（实测连拍 8 张就掉到 0.75，而帧率其实一直是 60）。
 * p50 回答的是"多数帧有多快"，正是分辨率该跟的量。
 */
const adaptDpr = (now) => {
  if (!DPR.auto || ftCount < 60 || now - DPR.at < 600) return false;
  /* 刷新间隔：窗口里最快那 5% 的帧，夹在 6.9（144Hz）~16.7（60Hz）之间 */
  const vsync = Math.min(16.7, Math.max(6.9, ftPctClean(0.05)));
  const p50 = ftPctClean(0.5);
  const p75 = ftPctClean(0.75);
  if (!vsync || !p50) return false;
  /* "慢"有两种形态，都得抓：
     · 整片慢：p50 本身超过 1.15 个刷新间隔；
     · 混合帧（GPU 卡在 vsync 边缘）：raf 把 p50 钉在 16.7，但一半以上的帧
       在跳票（16.7 / 33.3 各一半）—— 此时 p75 已经溢出，p50 却看不出来。
       实测 dpr=1.25 的虚拟机就是这种形态：fps 40、p50 16.8、p95 34.9。 */
  const slow = p50 > vsync * 1.15 || p75 > vsync * 1.5;
  const fast = p75 > 0 && p75 <= vsync * 1.06;   // 四分之三的帧贴着 vsync = 还有余量
  let up = false;
  if (slow && DPR.value > DPR_MIN + 0.001) {
    DPR.up = 0;
    if (++DPR.down < 2) return false;
  } else if (fast && DPR.value < dprCeil() - 0.001) {
    /* 这台机器刚才在这一档跑不动过 → 升回去只会再降一次（忽清忽糊）。
       手动接管后 bad 不再生效；用户想试更高的档位，自己拖滑杆。 */
    const nextLevel = Math.round((DPR.value + 0.25) * 100) / 100;
    if (DPR.bad.has(nextLevel)) { DPR.up = 0; return false; }
    DPR.down = 0;
    if (now - DPR.at < DPR.hold) return false;
    if (++DPR.up < 8) return false;
    up = true;
  } else {
    DPR.down = 0;
    DPR.up = 0;
    return false;
  }
  const next = up
    ? Math.min(dprCeil(), DPR.value + 0.25)
    : Math.max(DPR_MIN, DPR.value - 0.25);
  DPR.down = 0;
  DPR.up = 0;
  DPR.at = now;
  if (!up) {
    /* 降过一次，下次尝试回升就多等一会儿：反复升降比一直低一档更难受 */
    DPR.hold = DPR.hold ? Math.min(60000, DPR.hold * 2) : 5000;
    /* 被降掉的这一档记为"在这台机器上跑不动"，不再升回去 */
    DPR.bad.add(DPR.value);
  }
  DPR.value = Math.round(next * 100) / 100;
  setDpr(DPR.value);
  /* 换档后旧样本（按旧分辨率测的）没有参考价值 */
  ftReset();
  return true;
};

/* 窗口尺寸变了：帧窗口与迟滞计数一起清零，下一轮按新面积重测 */
onCanvasResize = () => {
  DPR.down = 0;
  DPR.up = 0;
  DPR.at = 0;
  ftReset();
};

/* ── 场景文件：导入本地 GLB / 把编辑保存回本地 ─────────────────────────
 *
 * 这个页面是**开发期编辑器**：场景本身就是仓库里的 `scenes/showroom.json`，
 * 模型是 `assets/` 下的文件。所以要能落回磁盘，否则改完就没了 ——
 * 而且场景里只写**相对路径**（`furniture/sofa.glb`，相对 `assets/`），
 * 绝不写磁盘绝对路径、也不写 blob: URL：assets 提交进仓库后，别人 clone 下来直接能跑。
 *
 * 落盘走 vite 开发服务器上的一小段中间件（`tools/vite-editor-fs.mjs`）：
 *   POST /__editor/scene?path=scenes/showroom.json   校验 JSON + 2 空格缩进写回
 *   POST /__editor/asset?path=assets/<子目录>/<名>.glb  原样写二进制
 * 没有这个接口时（静态预览、别人只是打开看）降级：场景下载成 JSON，
 * 导入则提示手动放文件 —— 页面不假装自己能写磁盘。
 */
const edStatus = (text, kind = '') => {
  const el = document.getElementById('edStatus');
  if (!el) return;
  el.textContent = text;
  el.dataset.kind = kind;
};

const editorApi = await (async () => {
  try {
    /* 静态服务器对未知路径常回 200 + index.html，所以验内容而不只看状态码 */
    const r = await fetch('/__editor/ping', { cache: 'no-store' });
    return r.ok && (await r.text()).trim() === 'h3d-editor';
  } catch { return false; }
})();

const round4 = (v) => {
  const n = Math.round(v * 1e4) / 1e4;
  return Object.is(n, -0) ? 0 : n;
};
const EPS = 1e-9;
/** 全部 16 个分量一致（同一套输入算出来的矩阵应逐位相等，eps 只是保险） */
const matricesEqual = (a, b) => a.elements.every((v, i) => Math.abs(v - b.elements[i]) < EPS);
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '').slice(0, 40) || 'asset';
const uniqueId = (seed, taken) => {
  let id = seed;
  for (let n = 2; taken.has(id); n++) id = `${seed}-${n}`;
  return id;
};

/**
 * 把运行时的编辑写回 `spec`（场景 JSON 的唯一真相）。
 *
 * 三类编辑各有各的落点：
 *   · 拖动 / 缩放 → 分解"作者写的"与"现在的"两份矩阵逐项对比，pos / rot / scale 哪项变了写哪项
 *   · 槽位材质 → 内建基底写成一个具名材质条目（`<item>-s<slot>`），文件材质只存乘数
 *   · 整件覆盖 → `items[].overrides`（example 自己的扩展字段，装配时再交给 setOverrides）
 *
 * 变换只写"真的动过的"：四元数分解出的欧拉角和手写的 `[0, 170, 0]` 数学上是同一个
 * 旋转，但字符串差很多（`-180, 10, -180`）—— 没编辑过的东西不应被规范化的格式洗掉。
 */
function syncSpec() {
  const animStatus = new Map(renderer.animations.map((a) => [a.id, a]));
  for (const p of spec.items) {
    const proxy = proxies.get(p.id);
    /* 固定壳体不写回变换：它们的代理只是拾取盒，位置由场景文件固定
       （门板还会被开门动画摆到别的角度） */
    if (proxy && !p.fixed) {
      const authored = new THREE.Matrix4().fromArray(matrixOf(p));
      const current = proxy.matrix;
      if (!matricesEqual(current, authored)) {
        /* 分解"作者写的"和"现在的"两份矩阵逐项对比：哪项变了写哪项，
           没变的保留原样 —— 欧拉角的等价表示不止一种（y=170° 分解出 -180/10/-180），
           整矩阵规范化会把没动过的旋转也洗掉。 */
        const pa = new THREE.Vector3();
        const qa = new THREE.Quaternion();
        const sa = new THREE.Vector3();
        const pc = new THREE.Vector3();
        const qc = new THREE.Quaternion();
        const sc = new THREE.Vector3();
        authored.decompose(pa, qa, sa);
        current.decompose(pc, qc, sc);

        /* 矩阵是库坐标（Y-up），写回场景要换成 Z-up：场景 (x,y,z)=(lib.x,-lib.z,lib.y) */
        const posJson = toSceneArray(pc.toArray());
        if (posJson.some((v, i) => v !== p.pos?.[i])) p.pos = posJson;

        /* rot 用面板的权威角度（rotEdit），不用矩阵分解 —— 分解出的等价形式
           （[0,170,0] → [-180,10,-180]）会让没动过的旋转被"洗掉"。
           基准是"当前 spec 里的 rot"（上次保存的值），和 rot 重置的装配基准不同 ——
           重置按钮回到最初，保存只认这次编辑的结果。 */
        const rotC = rotEdit.get(p.id) ?? eulerDeg(qc);
        const authoredRot = p.rot ?? [0, 0, 0];
        if (rotC.some((v, i) => v !== authoredRot[i])) {
          if (rotC.some((v) => v !== 0)) p.rot = rotC;
          else delete p.rot;
        }
        const sclA = [round4(sa.x), round4(sa.y), round4(sa.z)];
        const sclC = [round4(sc.x), round4(sc.y), round4(sc.z)];
        if (sclC.some((v, i) => v !== sclA[i])) {
          if (sclC.every((v) => v === 1)) delete p.scale;
          else p.scale = sclC;
        }
      }
    }

    const asset = assets[p.asset];
    if (!asset) continue;
    const slots = Math.max(1, asset.slots);
    const outMats = [];
    let materialsChanged = false;
    for (let i = 0; i < slots; i++) {
      const prev = p.materials?.[i] ?? null;
      const entry = slotEdits.get(`${p.id}:${i}`);
      if (!entry?.edited) { outMats.push(prev); continue; }
      materialsChanged = true;
      if (entry.kind === 'none') { outMats.push(null); continue; }
      if (entry.kind === 'file') {
        outMats.push('file');
        /* 文件材质只存乘数：贴图 id（tex-3）是每次装配现场发的号，写进 JSON 下次对不上 */
        const g = spec.glb[p.asset];
        if (g) {
          const pbr = entry.desc.pbr ?? {};
          (g.slotTint ??= {})[i] = { color: pbr.color, roughness: pbr.roughness };
        }
        continue;
      }
      const mid = `${p.id}-s${i}`;
      spec.materials[mid] = entry.desc;
      outMats.push(mid);
    }
    /* 没动过槽位就别重写：`['file']` 会被展开成 6 个同样的字符串，diff 全是噪声 */
    if (materialsChanged) p.materials = outMats;

    const set = wholeEdited.get(p.id);
    if (set?.size) {
      const info = wholeInfo.get(p.id);
      const ov = {};
      if (set.has('color')) ov.color = info.color;
      if (set.has('roughness')) ov.roughness = info.roughness;
      if (set.has('metalness')) ov.metalness = info.metalness;
      p.overrides = ov;
    } else {
      delete p.overrides;
    }

    /* 动画只存引用和播放参数：clip key 是 GLB 里的下标，不是采样出来的矩阵。
       状态从库读回；全默认（没播、都循环、speed=1）就不写，避免 diff 噪声。
       **time 不落盘**：它是 mixer 的瞬时播放位置，每帧都在走，写进去会让连续两次
       保存必然不一致（editor-check 的幂等断言就是这么抓到的）。重新装配时 clip 的
       on/loop 才是意图，从哪儿开始播是运行时的事。 */
    const ast = animStatus.get(p.id);
    const dirty = ast && (ast.clips.some((c) => c.on || !c.loop)
      || ast.speed !== 1);
    /* 门的两条 clip 天生 loop=false，不能因此判成"用户改过"；
       而且开合状态本来就不落盘（重新装配即关门），所以门一律不写 animation。 */
    const isDoorItem = p.asset === 'door-asset';
    if (asset.hierarchy && !isDoorItem && dirty) {
      p.animation = {
        clips: ast.clips.map((c) => ({ clip: c.clip, on: c.on, loop: c.loop })),
        ...(ast.speed !== 1 ? { speed: round4(ast.speed) } : {}),
      };
    } else {
      delete p.animation;
    }
  }
}

async function saveScene() {
  syncSpec();
  const json = `${JSON.stringify(spec, null, 2)}\n`;
  if (editorApi) {
    try {
      const r = await fetch(`/__editor/scene?path=${encodeURIComponent('scenes/showroom.json')}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: json,
      });
      if (!r.ok) throw new Error(await r.text());
      specAtLoad = JSON.stringify(spec);
      edStatus(`已写回 scenes/showroom.json · ${(json.length / 1024).toFixed(1)} KB`, 'ok');
    } catch (e) {
      edStatus(`写回失败：${e.message}`, 'err');
    }
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  a.download = 'showroom.json';
  a.click();
  URL.revokeObjectURL(a.href);
  specAtLoad = JSON.stringify(spec);   // 下载出来的就是当前内存里的场景
  edStatus('已下载 showroom.json（无写接口，需手动替换 scenes/）', 'warn');
}

async function importGlbFile(file) {
  const dir = document.getElementById('edDir').value;
  const stem = file.name.replace(/\.glb$/i, '');
  const rel = `${dir}/${slug(stem)}.glb`;
  const takenAssets = new Set([...Object.keys(spec.shapes), ...Object.keys(spec.glb)]);
  const id = uniqueId(slug(stem), takenAssets);

  if (editorApi) {
    try {
      const r = await fetch(`/__editor/asset?path=${encodeURIComponent(`assets/${rel}`)}`, {
        method: 'POST',
        body: file,
      });
      if (!r.ok) throw new Error(await r.text());
    } catch (e) {
      edStatus(`写入 assets/${rel} 失败：${e.message}`, 'err');
      return;
    }
  }

  /* 先记住当前编辑，再往 spec 里加；装配失败就回滚，别留下一条打不开的资产 */
  syncSpec();
  const prevItemCount = spec.items.length;
  /* GLB 是 glTF 标准 Y-up，up:'y' 不给 fix；只有本页按场景 Z-up 建的
     程序化几何才需要 IR.up:'z' 的 -90° 换算。 */
  spec.glb[id] = { file: rel, up: 'y', uvMeters: [1, 1], center: 'xz-floor-y' };
  const itemId = uniqueId(id, new Set(spec.items.map((it) => it.id)));
  /* 落点 = 相机 target（库 Y-up 坐标）换成场景 Z-up */
  const at = toSceneArray([controls.target.x, controls.target.y, controls.target.z]);
  spec.items.push({
    id: itemId,
    asset: id,
    pos: [at[0], at[1], 0],
    rot: [0, 0, 0],
    materials: ['file'],
    label: stem,
  });

  try {
    await reloadScene();
  } catch (e) {
    delete spec.glb[id];
    spec.items.length = prevItemCount;
    edStatus(`这个 GLB 装配失败：${e.message}`, 'err');
    return;
  }
  setSelected(itemId);
  edStatus(editorApi
    ? `已写入 assets/${rel} · 场景里新增 ${itemId}`
    : `请把 ${file.name} 放到 assets/${rel}（开发服务器未开写接口）`, editorApi ? 'ok' : 'warn');
}

/* 面板最上面一块：目录选择 + 导入 + 保存。内容不多，直接拼 HTML。 */
const dirs = [...new Set([
  'imported',
  ...Object.values(spec.glb).map((g) => assetRel(g.file).split('/')[0]).filter((d) => d && !d.includes('.')),
])];
const edSect = document.createElement('div');
edSect.className = 'ed';
edSect.innerHTML = `
  <div class="edgrp">场景文件（assets/ 相对路径）</div>
  <div class="edrow">
    <select id="edDir" title="新模型放进哪个子目录">${dirs.map((d) => `<option value="${d}">assets/${d}/</option>`).join('')}</select>
    <button class="edbtn" id="edImport" type="button">导入 GLB</button>
  </div>
  <div class="edrow">
    <button class="edbtn" id="edSave" type="button">保存场景</button>
    <span id="edStatus">${editorApi ? '开发服务器已接写接口' : '只读模式（无写接口）'}</span>
  </div>
  <input id="edFile" type="file" accept=".glb" multiple hidden>`;
panelBody.prepend(edSect);

document.getElementById('edImport').addEventListener('click', () => document.getElementById('edFile').click());
document.getElementById('edFile').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  for (const f of files) await importGlbFile(f);
});
document.getElementById('edSave').addEventListener('click', () => { saveScene(); });
/** 输入框/下拉里按 Del 或 Backspace 是编辑文本，不能顺手把物件删了 */
const isTypingTarget = (el) => el instanceof HTMLElement && (
  el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveScene();
  }
  if ((e.key === 'Delete' || e.key === 'Backspace')
      && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target)
      && selectedId != null) {
    e.preventDefault();          // Backspace 在有些浏览器里会触发后退
    deleteSelected();
  }
});

/* ── HUD：性能分段（库 M4-4 的 stats.segments）常驻左下角卡片 ─────────
   每段一行「中文名 提交p50 / GPU p50」，没有样本的段（平时 resize）不显示。
   统计开关也收进卡片：#hud 本身 pointer-events:none 不接指针，
   开关那一行单独放开。 */
const SEG_NAMES = {
  shadow: '阴影', resize: '换画布', scene: '主渲染', ao: '接触阴影', fog: '体积雾',
  composite: '合成', bloom: '辉光', grade: '调色', output: '输出',
};
const perfState = { enabled: false, gpu: false };
const escHtml = (s) => s.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]));
let hudBase = '';   // 正文（纯文本），loop 每 20 帧更新一次
/** 装配失败后置 true：渲染循环不再覆盖 hudBase，否则错误信息会被统计刷掉 */
let hudFrozen = false;

const renderHud = () => {
  const seg = renderer.stats.segments;
  let perf;
  if (!seg) {
    perf = '性能分段：统计已关（勾下方「统计」开启）';
  } else {
    perf = '性能分段 ms（提交/GPU）';
    for (const [key, p] of Object.entries(seg.passes)) {
      if (!p.cpu.samples) continue;
      perf += `\n  ${SEG_NAMES[key] ?? key}  ${p.cpu.p50.toFixed(2)} / ${p.gpu ? p.gpu.p50.toFixed(2) : '—'}`;
    }
    if (seg.frame) perf += `\n  GPU 整帧  — / ${seg.frame.p50.toFixed(2)}`;
  }
  hud.innerHTML = `${escHtml(hudBase)}\n${escHtml(perf)}\n`
    + `<span class="ptg"><label><input type="checkbox" id="statOn"${perfState.enabled ? ' checked' : ''}>统计</label>`
    + `<label><input type="checkbox" id="statGpu"${perfState.gpu ? ' checked' : ''}>GPU</label>`
    + `<span class="phint">库内每帧耗时 / 分段</span></span>`;
};

/* 开关用事件委托（innerHTML 每 20 帧重建节点，直接绑会丢） */
hud.addEventListener('change', (e) => {
  if (e.target.id === 'statOn') { perfState.enabled = e.target.checked; renderer.setStats({ enabled: perfState.enabled }); }
  else if (e.target.id === 'statGpu') { perfState.gpu = e.target.checked; renderer.setStats({ gpu: perfState.gpu }); }
  else return;
  renderHud();
});

/* ── 右侧卡片：物件信息 + 每个材质槽的选材质与调参 ─────────────────────
 *
 * 槽位换材质走 `renderer.patch({op:'materials'})`：只换这个物件的这个槽，
 * 不重建场景；调参走 `{op:'materialParams'}`：只写 uniform，滑杆实时生效。
 * 两个都不会让重建计数动。 */
const slotEdits = new Map();      // `${itemId}:${slot}` → { kind, base, desc }
/* 整件覆盖（库 M3-4 的 `setOverrides`）：id → { color, roughness, metalness,
   roughEditable, base }
   `base` 是第一次改动前记下的原值，「还原」用它。 */
const wholeInfo = new Map();
/* 哪些维度被整件覆盖过（只用来在标题上标「已覆盖」） */
const wholeEdited = new Map();
/* -1 = 没有选中任何槽。选中物件、切换物件、卡片每次展开都回到 -1：
   槽位是「我要编辑哪一块」的显式动作，不该由上一次的残留决定。 */
let activeSlot = -1;
let seedCounter = 0;

const deepClone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

/**
 * 纹样层的现值（§8.8 的 `overlayTexture*`）。
 *
 * IR 里有两条通到同一层的路：产品级的 `overlay`（下拉 + 强度 + 逐项工艺量）
 * 和工艺级的 `pattern`（cell / offset / jitter / seam / tint 全手写，老场景与
 * patch 的 seam* 用的就是它）。面板只编辑产品级那一份，所以读值必须先看
 * `overlay`、没有再按 `pattern` 反推 —— 否则自带板缝的地板（scenes 里只写了
 * `pattern`）会显示"纹样：无"而画面明明有缝，看起来就像叠加层关不掉。
 * 归一化里 `normalizeMaterial` 用的是同一条规则（`NormalizedMaterial.overlay`）。
 */
const overlayOf = (d) => {
  if (!d.overlay && !d.pattern) return null;
  /* 产品级字段优先；只有工艺级 `pattern` 的老数据按它反推（含逐项值）——
     反推出来的数和画面里那条缝是同一份，面板拖一下不会跳。 */
  let o;
  if (d.overlay) {
    o = { ...d.overlay };
  } else {
    const pt = d.pattern;
    o = {
      texture: pt.kind,
      strength: Math.round((typeof d.patternAmount === 'number' ? d.patternAmount : 1) * 100),
      seam: pt.seam,
      depth: pt.depth,
      tint: pt.tint,
      color: pt.color,
      stagger: pt.jitter > 0 ? 'random' : 'rows',
      rows: pt.rows,
      /* 姿态只在非"无"时写：JSON 里不该留没意义的 "pose": "none" */
      ...(pt.rotate === true ? { rotate: true } : {}),
      ...(pt.pose && pt.pose !== 'none' ? { pose: pt.pose } : {}),
    };
    /* 随机错缝时 offset 不参与画面（写的是 0 也没意义），别把它当成"错位距离"——
       面板显示 0 会让人以为"切到规则就没有错位"，其实该看的是出厂值 1 个板长。 */
    if (!(pt.jitter > 0)) o.dist = pt.offset;
    /* 条纹的"格子"只有条带宽一个维度，别把它写成板宽 */
    if (pt.kind === 'stripe') o.band = pt.cell?.[1];
    else { o.length = pt.cell?.[0]; o.width = pt.cell?.[1]; }
  }
  return o;
};

/** 写产品级 `overlay`：只改这一项，其它原样带上；`pattern` 摘掉（一次只留一个真相） */
const putOverlay = (d, patchObj) => {
  const cur = overlayOf(d) ?? { texture: 'none', strength: 100 };
  d.overlay = { ...cur, ...patchObj };
  delete d.pattern;
  delete d.patternAmount;
};

const fillBaseDefaults = (entry) => {
  /* 兜底基底没有程序化层（库对 base:'generic' 不注入任何 shader），
     补一套 surface 只会让存盘的描述符里多一段永远不生效的数据 */
  if (entry.base === 'generic') return;
  const bp = caps.baseParams[entry.base];
  if (!bp) return;
  const s = entry.desc.surface ?? (entry.desc.surface = {});
  if (!s.size || s.size[0] <= 0 || s.size[1] <= 0) s.size = [...bp.size];
  if (!s.colors?.length) s.colors = [...bp.colors];
  if (!s.params?.length) s.params = [...bp.params];
  /* 出厂种子来自材质目录（describe().baseParams[].seed）。以前写死 7，
     和场景文件里的 seed 16 不是同一个，换材质后木纹会"变一张"。 */
  if (typeof s.seed !== 'number') s.seed = bp.seed ?? 7;
  /* 整体凹凸**不在这里补值**：缺省由库按基底类别给（木 = scene 那套拉长的丝状噪声，
     石/金属/涂料 = 同一套等向砂粒，织物没有这一层）。页面以前一律写
     `{ scale: 28, amount: 1 }`，等于所有材质都被按"最重的一档"做了一遍 ——
     这就是"不管换什么材质，整体凹凸都是一套、而且很脏"的来源。 */
};

const slotEntry = (item, asset, i) => {
  const key = `${item.id}:${i}`;
  const hit = slotEdits.get(key);
  if (hit) return hit;

  const mid = item.materials[i];
  const raw = mid ? ir.materials[mid] : null;
  let entry;
  if (raw && mid && fileMaterialIds.has(mid)) {
    /* 文件材质：贴图与参数原样来自 GLB，不当内建基底处理 */
    entry = { kind: 'file', base: null, desc: deepClone(raw) };
  } else if (raw) {
    const base = raw.base ?? 'generic';
    entry = { kind: 'base', base, desc: deepClone(raw) };
  } else if (asset.fileMats?.[i]) {
    entry = { kind: 'file', base: null, desc: deepClone(asset.fileMats[i]) };
  } else {
    entry = { kind: 'none', base: null, desc: null };
  }
  /* 基底缺省值补全：IR 里可能只写了 base，滑杆需要具体数值 */
  if (entry.kind === 'base') fillBaseDefaults(entry);
  slotEdits.set(key, entry);
  return entry;
};

const applySlotMaterial = (item, i, entry) => {
  const slots = new Array(item.materials.length).fill(undefined);
  slots[i] = entry.desc;
  renderer.patch([{ op: 'materials', id: item.id, slots }]);
};

const applyParams = (item, i, params) => {
  const entry = slotEdits.get(`${item.id}:${i}`);
  if (entry) entry.edited = true;
  renderer.patch([{ op: 'materialParams', id: item.id, slot: i, params }]);
};

/** 基底下拉里显示的名字：大分类做前缀（`木-蜜色橡木`）。
 *  分类来自库的 `describe().baseCategory`（与参数面裁剪同一口径），页面不自己判。
 *  拿不到分类时退回裸名 —— 老库 / 兜底基底不该让下拉变成空白项。 */
const baseLabel = (name) => {
  const label = BASE_NAMES[name] ?? name;
  const cat = caps.baseCategory?.[name];
  const prefix = cat ? BASE_CATEGORY_NAMES[cat] ?? cat : '';
  return prefix ? `${prefix}-${label}` : label;
};

/** 基底下拉里可选的项（别名重复的中文名只留一个） */
const baseOptions = () => {
  const seen = new Set();
  const out = [];
  for (const name of caps.bases) {
    if (!caps.baseParams[name]) continue;
    /* 去重仍按**裸名**：两个 base 指向同一块料时（rug / shortpile）它们的分类也一样，
       但按带前缀的串去重会让"名字相同、分类不同"的第三种情况悄悄漏掉一项 */
    const key = BASE_NAMES[name] ?? name;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push([name, baseLabel(name)]);
  }
  return out;
};

const slotSelectHtml = (item, asset, i, entry) => {
  const current = entry.kind === 'file' ? 'file' : entry.kind === 'none' ? 'none' : `base:${entry.base}`;
  const opts = [];
  /* 文件自带材质：有才给"文件"，没有就是"无"（库的默认中性材质） */
  if (asset.fileMats?.[i]) opts.push(['file', '文件']);
  opts.push(['none', '无']);
  for (const [name, label] of baseOptions()) opts.push([`base:${name}`, label]);
  /* 兜底：当前基底必须出现在下拉里。显示名撞车被去重时，没有这一项浏览器会
     自动落到第一项上 —— 看着像"材质丢了"，其实是下拉没有这个值。 */
  if (!opts.some(([v]) => v === current)) {
    const name = current.replace(/^base:/, '');
    opts.unshift([current, baseLabel(name)]);
  }
  return opts.map(([v, l]) => `<option value="${v}"${v === current ? ' selected' : ''}>${l}</option>`).join('');
};

const onSlotChange = (item, asset, i, select) => {
  const v = select.value;
  let entry;
  if (v === 'none') {
    entry = { kind: 'none', base: null, desc: null };
  } else if (v === 'file') {
    entry = { kind: 'file', base: null, desc: deepClone(asset.fileMats[i]) };
  } else {
    const base = v.slice(5);
    const bp = caps.baseParams[base];
    /* 换基底 = 换"这块料是什么"，**不动这一层的纹样**：
       以前这里从零新建描述符，地板选一次材质就把板缝弄没了 —— 加载时的地板
       （场景里带 pattern）与重选后的地板（无纹样）看起来是两种材质。 */
    const prev = slotEdits.get(`${item.id}:${i}`)?.desc;
    const keepOverlay = prev?.overlay ? deepClone(prev.overlay) : undefined;
    const keepPattern = prev?.pattern ? deepClone(prev.pattern) : undefined;
    const keepUneven = prev?.unevenness ? deepClone(prev.unevenness) : undefined;
    entry = {
      kind: 'base',
      base,
      desc: {
        base,
        surface: {
          size: [...(bp?.size ?? [1, 1])],
          colors: [...(bp?.colors ?? ['#cccccc'])],
          params: [...(bp?.params ?? [0])],
          /* 出厂种子：同一块料每次选出来木纹一致（以前每次随机，重开页面又变回场景里的，
             "刚加载是老的、重选才正常"有一半来自这里） */
          seed: bp?.seed ?? (7 + i * 13),
        },
        ...(keepOverlay ? { overlay: keepOverlay } : {}),
        ...(keepPattern ? { pattern: keepPattern } : {}),
        ...(keepUneven ? { unevenness: keepUneven } : {}),
        /* bump 不写：让库按基底类别取预设（见 fillBaseDefaults 的注释）。
           面板上的「整体凹凸」三根滑杆是**倍率**，1 = 该类别出厂值。 */
      },
    };
  }
  slotEdits.set(`${item.id}:${i}`, entry);
  entry.edited = true;
  activeSlot = i;
  applySlotMaterial(item, i, entry);
  /* 换槽位材质会重建这一件的材质，覆盖值（在旧材质/旧实例属性上）随之丢掉。
     整件覆盖是"这一件的意图"，重建后再接一遍，别让用户刚调好的颜色消失。 */
  reapplyWhole(item);
  renderCard();
};

const pr = (label, html) => `<div class="prow"><span>${label}</span>${html}</div>`;

const rangeRow = (label, raw, min, max, step, onInput, fmt = fmtNum) => {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : min;
  const el = document.createElement('div');
  el.className = 'prow';
  el.innerHTML = `<span>${label}</span><input type="range" min="${min}" max="${max}" `
    + `step="${step}" value="${value}"><span class="val">${fmt(value)}</span>`;
  const range = el.querySelector('input');
  const val = el.querySelector('.val');
  range.addEventListener('input', () => {
    val.textContent = fmt(Number(range.value));
    onInput(Number(range.value));
  });
  return el;
};

/**
 * 米制滑杆的读数：**按步长换单位**。
 * 缝宽 5.5mm 用"0.01 m"显示等于骗人（看着像 10mm），而板宽 0.4m 用"400.0 mm"
 * 又太长。规则和 legacy 一样：步长 ≥1cm 用米、<1mm 用毫米、中间用厘米 ——
 * 数字永远停在 3 位有效量级内，滑杆拖一格读数就变一位。
 */
const trimNum = (v, digits) => {
  const s2 = v.toFixed(digits);
  return s2.includes('.') ? s2.replace(/\.?0+$/, '') : s2;
};
const fmtMeters = (unit, step) => (v) => {
  if (unit === 'm') {
    /* 整数就不带小数位：40 cm 比 40.0 cm 短，读数列不会折行 */
    if (step >= 0.01) return `${trimNum(v, 2)} m`;
    if (step <= 0.001) return `${trimNum(v * 1000, 1)} mm`;
    return `${trimNum(v * 100, 1)} cm`;
  }
  if (unit === '%') return `${trimNum(v, 0)}%`;
  if (unit) return `${fmtNum(v)} ${unit}`;
  return fmtNum(v);
};

function renderSlotParams(item, asset, i) {
  const host = cardEl.querySelector('#slotParams');
  if (!host) return;
  host.textContent = '';
  const entry = slotEntry(item, asset, i);

  if (entry.kind === 'none') {
    host.innerHTML = '<div class="empty">默认中性材质，没有可调参数。选一个内建材质试试。</div>';
    return;
  }

  if (entry.kind === 'file') {
    /* 无基底材质（GLB 原材质）能调什么**由库报**：describe().fileMaterialParams。
       页面不自己猜"文件材质支持颜色/粗糙度/贴图缩放" —— 库以后多一项（比如自发光），
       这里自动出现。 */
    const pbr = entry.desc.pbr ?? (entry.desc.pbr = {});
    const curFile = (ir) => {
      switch (ir) {
        case 'color': return pbr.color ?? '#cccccc';
        case 'roughness': return pbr.roughness ?? 1;
        case 'metalness': return pbr.metalness ?? 0;
        case 'textureScale': return pbr.textureScale ?? 1;
        case 'textureRotation': return pbr.textureRotation ?? 0;
        case 'normalScale': return pbr.normal?.scale ?? 1;
        case 'emissive.intensity': return pbr.emissive?.intensity ?? 0;
        case 'emissive.color': return pbr.emissive?.color ?? '#000000';
        default: return 1;
      }
    };
    const putFile = (ir, v) => {
      switch (ir) {
        case 'color': pbr.color = v; break;
        case 'roughness': pbr.roughness = v; break;
        case 'metalness': pbr.metalness = v; break;
        case 'textureScale': pbr.textureScale = v; break;
        case 'textureRotation': pbr.textureRotation = v; break;
        case 'normalScale': pbr.normal = { ...(pbr.normal ?? {}), scale: v }; break;
        case 'emissive.intensity': pbr.emissive = { ...(pbr.emissive ?? {}), intensity: v }; break;
        case 'emissive.color': pbr.emissive = { ...(pbr.emissive ?? {}), color: v }; break;
        default: return;
      }
      if (ir === 'emissive.intensity') applyParams(item, i, { emissive: { intensity: v } });
      else if (ir === 'emissive.color') applyParams(item, i, { emissive: { color: v } });
      else applyParams(item, i, { [ir]: v });
    };

    let lastGroup = null;
    for (const p of caps.fileMaterialParams ?? []) {
      const value = curFile(p.ir);
      if (p.group !== lastGroup) {
        lastGroup = p.group;
        const grp = document.createElement('div');
        grp.className = 'grp';
        grp.textContent = p.group;
        host.appendChild(grp);
      }
      if (p.type === 'color') {
        const row = document.createElement('div');
        row.className = 'prow colors';
        row.innerHTML = `<span>${p.label}</span><div class="swatches"><input type="color" value="${value}"></div>`;
        row.querySelector('input').addEventListener('input', (e) => putFile(p.ir, e.target.value));
        host.appendChild(row);
      } else {
        host.appendChild(rangeRow(p.label, value, p.min ?? 0, p.max ?? 1, p.step ?? 0.01, (v) => putFile(p.ir, v)));
      }
    }

    const note = document.createElement('div');
    note.className = 'empty';
    const maps = [
      entry.desc.map ? '颜色' : null,
      pbr.normal ? '法线' : null,
      pbr.orm ? 'ORM' : null,
      pbr.emissive?.map ? '自发光' : null,
    ].filter(Boolean);
    note.textContent = maps.length
      ? `贴图取自 GLB 原文件：${maps.join(' / ')}。贴图缩放/旋转与法线强度是乘数。`
      : '这件资产的 GLB 没有贴图，只有平色与粗糙度。';
    host.appendChild(note);
    return;
  }

  /* ── §8.8 参数面 ────────────────────────────────────────────────
   * 每个基底能调什么由库按六类「有/无」矩阵裁剪好（describe().materialParams），
   * 页面只把 schema 渲染成控件 —— 这里不硬编码任何一项，也不放"年轮数/扭曲"
   * 那种内核工艺参数（它们已收进基底内部）。
   *
   * 读值顺序：descriptor 里写过的 → schema 的 def（基底的出厂值）。
   * 写值一次做两件事：更新 descriptor（保存场景要用）+ patch（画面立刻变）。 */
  const d = entry.desc;
  /* 纹样层的逐项参数按**当前种类**插在"纹样强度"后面（库的 describe().overlayParams）。
     全塞一张表的话，方砖上会挂着"板长/错缝行数"，拖了没反应 —— 和控件坏了长得一样。 */
  const ovCfg = overlayOf(d);
  const ovKind = ovCfg && ovCfg.texture !== 'none' ? ovCfg.texture : null;
  const schema = [...(caps.materialParams[entry.base] ?? [])];
  if (ovKind && caps.overlayParams?.[ovKind]) {
    const at = schema.findIndex((p) => p.ir === 'overlayStrength');
    schema.splice(at >= 0 ? at + 1 : schema.length, 0, ...caps.overlayParams[ovKind]);
  }
  /* schema 的 ir → overlay 里的字段名 */
  const OVERLAY_FIELD = {
    overlaySeam: 'seam', overlayDepth: 'depth', overlayTint: 'tint', overlayColor: 'color',
    overlayLength: 'length', overlayWidth: 'width', overlayBand: 'band',
    overlayStagger: 'stagger', overlayRows: 'rows', overlayDist: 'dist',
    overlayRotate: 'rotate', overlayPose: 'pose',
  };
  const pbr = d.pbr ?? (d.pbr = {});
  const cur = (p) => {
    const f = OVERLAY_FIELD[p.ir];
    if (f) return ovCfg?.[f] ?? p.def;
    switch (p.ir) {
      case 'color': return pbr.color ?? p.def;
      case 'roughness': return pbr.roughness ?? p.def;
      case 'metalness': return pbr.metalness ?? p.def;
      case 'emissive.intensity': return pbr.emissive?.intensity ?? p.def;
      case 'emissive.color': return pbr.emissive?.color ?? p.def;
      case 'textureScale': return pbr.textureScale ?? p.def;
      case 'textureRotation': return pbr.textureRotation ?? p.def;
      case 'normalScale': return pbr.normal?.scale ?? p.def;
      case 'unevennessScale': return d.unevenness?.scale ?? p.def;
      case 'unevennessRotate90': return d.unevenness?.rotate90 ?? p.def;
      case 'unevennessAmount': return d.unevenness?.amount ?? p.def;
      case 'overlayTexture': return overlayOf(d)?.texture ?? p.def;
      case 'overlayStrength': return overlayOf(d)?.strength ?? p.def;
      case 'clearcoat': return pbr.clearcoat ?? p.def;
      case 'clearcoatRoughness': return pbr.clearcoatRoughness ?? p.def;
      case 'transmission': return pbr.transmission ?? p.def;
      case 'thickness': return pbr.thickness ?? p.def;
      case 'attenuationColor': return pbr.attenuationColor ?? p.def;
      case 'ior': return pbr.ior ?? p.def;
      case 'sheen': return pbr.sheen ?? p.def;
      case 'sheenColor': return pbr.sheenColor ?? p.def;
      case 'sheenRoughness': return pbr.sheenRoughness ?? p.def;
      case 'anisotropy': return pbr.anisotropy ?? p.def;
      case 'anisotropyRotation': return pbr.anisotropyRotation ?? p.def;
      case 'specularIntensity': return pbr.specularIntensity ?? p.def;
      case 'specularColor': return pbr.specularColor ?? p.def;
      default: return p.def;
    }
  };
  const put = (ir, v) => {
    const f = OVERLAY_FIELD[ir];
    if (f) { putOverlay(d, { [f]: v }); return; }
    switch (ir) {
      case 'color': pbr.color = v; break;
      case 'roughness': pbr.roughness = v; break;
      case 'metalness': pbr.metalness = v; break;
      case 'emissive.intensity': pbr.emissive = { ...(pbr.emissive ?? {}), intensity: v }; break;
      case 'emissive.color': pbr.emissive = { ...(pbr.emissive ?? {}), color: v }; break;
      case 'textureScale': pbr.textureScale = v; break;
      case 'textureRotation': pbr.textureRotation = v; break;
      case 'normalScale': pbr.normal = { ...(pbr.normal ?? {}), map: pbr.normal?.map ?? null, scale: v }; break;
      case 'unevennessScale': d.unevenness = { ...(d.unevenness ?? {}), scale: v }; break;
      case 'unevennessRotate90': d.unevenness = { ...(d.unevenness ?? {}), rotate90: v }; break;
      case 'unevennessAmount': d.unevenness = { ...(d.unevenness ?? {}), amount: v }; break;
      /* 纹样层：写的是产品级 `overlay`，并把老字段 `pattern` 摘掉 ——
         一次只留一个真相，否则"存盘 → 重开"会看到两套参数打架（overlay 赢，
         但 JSON 里多出一段谁也看不懂的 pattern）。kind 从现值继承，
         这样只调缩放/强度时不会把纹样悄悄换成"无"。 */
      /* 换种类 = 换一套参数：板条的板长/错缝/姿态开关不该带到方砖上（legacy 同语义） */
      case 'overlayTexture': {
        const prev = overlayOf(d);
        d.overlay = { texture: v, strength: prev?.strength ?? 100 };
        delete d.pattern;
        delete d.patternAmount;
        break;
      }
      case 'overlayStrength': putOverlay(d, { strength: v }); break;
      case 'clearcoat': pbr.clearcoat = v; break;
      case 'clearcoatRoughness': pbr.clearcoatRoughness = v; break;
      case 'transmission': pbr.transmission = v; break;
      case 'thickness': pbr.thickness = v; break;
      case 'attenuationColor': pbr.attenuationColor = v; break;
      case 'ior': pbr.ior = v; break;
      case 'sheen': pbr.sheen = v; break;
      case 'sheenColor': pbr.sheenColor = v; break;
      case 'sheenRoughness': pbr.sheenRoughness = v; break;
      case 'anisotropy': pbr.anisotropy = v; break;
      case 'anisotropyRotation': pbr.anisotropyRotation = v; break;
      case 'specularIntensity': pbr.specularIntensity = v; break;
      case 'specularColor': pbr.specularColor = v; break;
      default: return;
    }
  };
  /* patch 的字段名与 schema 的 ir 一致，只有自发光是嵌套对象 */
  const applyOne = (ir, v) => {
    if (ir === 'emissive.intensity') applyParams(item, i, { emissive: { intensity: v } });
    else if (ir === 'emissive.color') applyParams(item, i, { emissive: { color: v } });
    else applyParams(item, i, { [ir]: v });
  };

  let lastGroup = null;
  /* 行元素按 ir 记下来：错缝选"随机"时要把"行数/距离"置灰（legacy 的做法）——
     留着可拖但没反应，比灰掉更让人以为坏了。 */
  const rowOf = new Map();
  const reRender = () => renderSlotParams(item, asset, i);
  for (const p of schema) {
    const value = cur(p);
    if (p.group !== lastGroup) {
      lastGroup = p.group;
      const grp = document.createElement('div');
      grp.className = 'grp';
      grp.textContent = p.group;
      host.appendChild(grp);
    }
    let el;
    if (p.type === 'color') {
      el = document.createElement('div');
      el.className = 'prow colors';
      el.innerHTML = `<span>${p.label}</span><div class="swatches"><input type="color" value="${value}"></div>`;
      el.querySelector('input').addEventListener('input', (e) => {
        put(p.ir, e.target.value);
        applyOne(p.ir, e.target.value);
      });
    } else if (p.type === 'enum') {
      el = document.createElement('div');
      el.className = 'prow';
      el.innerHTML = `<span>${p.label}</span><select>${(p.options ?? [])
        .map((o) => `<option value="${o}"${o === value ? ' selected' : ''}>${p.optionLabels?.[o] ?? o}</option>`)
        .join('')}</select>`;
      el.querySelector('select').addEventListener('change', (e) => {
        put(p.ir, e.target.value);
        applyOne(p.ir, e.target.value);
        /* 换纹样种类 = 换一整套参数；换成"随机/规则"错缝 = 行数与距离要启用/置灰。
           两种都得按新状态重建这一块面板。 */
        if (p.ir === 'overlayTexture' || p.ir === 'overlayStagger') reRender();
      });
    } else if (p.type === 'bool') {
      /* 勾选项（legacy 的 CHK）：自己一行，标签在左、方框在右 */
      el = document.createElement('div');
      el.className = 'prow check';
      el.innerHTML = `<span>${p.label}</span>`
        + `<input type="checkbox"${value === true ? ' checked' : ''}>`;
      el.querySelector('input').addEventListener('change', (e) => {
        put(p.ir, e.target.checked);
        applyOne(p.ir, e.target.checked);
      });
    } else {
      el = rangeRow(p.label, value, p.min ?? 0, p.max ?? 1, p.step ?? 0.01, (v) => {
        put(p.ir, v);
        applyOne(p.ir, v);
      }, fmtMeters(p.unit, p.step ?? 0.01));
    }
    rowOf.set(p.ir, el);
    host.appendChild(el);
  }

  /* 随机错缝下"行数/距离"不起作用（规则错缝才用），置灰并说明一句。
     注意要回退到出厂值：刚切换种类时 overlay 里还没写 stagger，读不到就当"随机"。 */
  const staggerNow = ovCfg?.stagger ?? caps.overlayDefault?.[ovKind]?.stagger ?? 'rows';
  if (staggerNow === 'random') {
    for (const ir of ['overlayRows', 'overlayDist']) {
      const row = rowOf.get(ir);
      if (!row) continue;
      row.style.opacity = '0.35';
      row.querySelectorAll('input').forEach((inp) => { inp.disabled = true; });
    }
  }
}

/* ── 整件覆盖（库 M3-4 的 `setOverrides`）──────────────────────────────
 *
 * 槽位是「某一块」，整件是「这个物件」。库的逐实例参数天生是整件粒度的：
 * 一个实例只有一个颜色/粗糙度/金属度，所以这块面板不问「第几槽」。
 * 好处是它写 `instanceColor` / `aSurf` 属性 —— 拖滑杆不拆组、不重建、不重编译。
 *
 * 两个必须记住的边界：
 * - **粗糙度对有程序化基底的材质无效**。基底在 shader 里直接 `roughnessFactor = h3dRough`，
 *   材质上那个数根本不参与，覆盖它不会有任何反应 —— 这种件索性禁用这一行，不装作能调。
 * - **库没有"撤销覆盖"**：覆盖写的是实例属性，清不掉。所以「还原」是把第一次改动前
 *   记下的原值再覆盖回去（多槽不同色时，原值取 0 号槽）。
 */

/** 这件在整件覆盖里的初值（第一次问就记下来，之后复用） */
const wholeInfoOf = (item, asset) => {
  const hit = wholeInfo.get(item.id);
  if (hit) return hit;
  const slots = Math.max(1, asset.slots);
  const entries = Array.from({ length: slots }, (_, i) => slotEntry(item, asset, i));
  const first = entries[0] ?? { kind: 'none', desc: null };
  const d = first.desc ?? {};
  const pbr = d.pbr ?? {};
  const color = pbr.color ?? d.surface?.colors?.[0] ?? '#cccccc';
  const roughness = typeof pbr.roughness === 'number' ? pbr.roughness : 1;
  const metalness = typeof pbr.metalness === 'number' ? pbr.metalness : 0;
  const info = {
    color,
    roughness,
    metalness,
    /* 有一个槽是基底，粗糙度就不归材质管 —— 整件也一起锁 */
    roughEditable: entries.every((e) => e.kind !== 'base'),
    base: { color, roughness, metalness },
  };
  wholeInfo.set(item.id, info);
  return info;
};

const setWholeTag = (item) => {
  const on = (wholeEdited.get(item.id)?.size ?? 0) > 0;
  const tag = cardEl.querySelector('#wholeTag');
  if (tag) {
    tag.textContent = on ? '已覆盖' : '跟随材质';
    tag.classList.toggle('on', on);
  }
  /* 「还原」跟着一起开关：没覆盖过就没什么可还原的 */
  const reset = cardEl.querySelector('#wholeParams .reset');
  if (reset) reset.disabled = !on;
};

/** 提交一次整件覆盖；只传改到的那一维，其余留给库（undefined = 不动） */
const applyWhole = (item, params) => {
  renderer.setOverrides([{ id: item.id, params }]);
  const set = wholeEdited.get(item.id) ?? new Set();
  for (const k of Object.keys(params)) set.add(k);
  wholeEdited.set(item.id, set);
  setWholeTag(item);
};

/** 材质被重建之后，把整件覆盖再接一遍 */
const reapplyWhole = (item) => {
  const info = wholeInfo.get(item.id);
  if (!info || !(wholeEdited.get(item.id)?.size ?? 0)) return;
  renderer.setOverrides([{
    id: item.id,
    params: { color: info.color, roughness: info.roughness, metalness: info.metalness },
  }]);
};

function renderWholeParams(item, asset) {
  const host = cardEl.querySelector('#wholeParams');
  if (!host) return;
  host.textContent = '';
  const info = wholeInfoOf(item, asset);

  const colors = document.createElement('div');
  colors.className = 'prow colors';
  colors.innerHTML = `<span>颜色</span><div class="swatches one"><input type="color" value="${
    info.color}"></div>`;
  const picker = colors.querySelector('input');
  picker.addEventListener('input', () => {
    info.color = picker.value;
    applyWhole(item, { color: picker.value });
  });
  host.appendChild(colors);

  if (info.roughEditable) {
    host.appendChild(rangeRow('粗糙度', info.roughness, 0, 1, 0.01, (v) => {
      info.roughness = v;
      applyWhole(item, { roughness: v });
    }));
  }
  host.appendChild(rangeRow('金属度', info.metalness, 0, 1, 0.01, (v) => {
    info.metalness = v;
    applyWhole(item, { metalness: v });
  }));

  const note = document.createElement('div');
  note.className = 'empty';
  note.textContent = info.roughEditable
    ? '整件一个值：多槽会统一成同一个颜色/粗糙度/金属度。'
    : '这件用的是程序化基底，粗糙度由基底自己决定（覆盖无效），只开放颜色与金属度。';
  host.appendChild(note);

  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'reset';
  reset.textContent = '还原为原值';
  reset.disabled = (wholeEdited.get(item.id)?.size ?? 0) === 0;
  reset.addEventListener('click', () => {
    /* 库没有"撤销覆盖"，所以这里是"把原值再覆盖回去"。 */
    Object.assign(info, info.base);
    wholeEdited.delete(item.id);
    renderer.setOverrides([{ id: item.id, params: { ...info.base } }]);
    setWholeTag(item);
    renderWholeParams(item, asset);
  });
  host.appendChild(reset);
}

/**
 * 动画片段列表（资产级 clip 元数据 + 物件级播放状态）。
 *
 * 和材质槽的区别要在 UI 上说清：槽是"第几块用什么料"，动画是"整棵节点树按哪个
 * 片段动"。默认全关，列表只是把 GLB 里存在的片段摆出来，不自动播。
 * 家装场景不暴露权重：勾选 = 完整播放。这里只改动画容器，不重建整张卡片
 * —— 否则刚点开的材质下拉会被关掉。
 */
/** 动画片段：一行一段，**播放 / 停止**两个按钮（不再用勾选表示播放）。
 *  clip 清单与状态都从库读。点播放时先把同一物件的其它片段停掉 ——
 *  两条 clip 同时驱动一棵节点树只会互相覆盖（门就是典型：开门 / 关门互斥）。
 *  循环是"播完要不要重来"的开关，也做成按钮，整行没有勾选框。 */
function renderAnimations(item, asset) {
  const host = cardEl.querySelector('#animList');
  if (!host) return;
  const clips = renderer.describe().animations[item.asset] ?? [];
  if (!clips.length) {
    host.innerHTML = '<div class="empty">这个物件没有动画片段。</div>';
    return;
  }

  const stateOf = (key) => renderer.animations.find((a) => a.id === item.id)
    ?.clips.find((x) => x.clip === key) ?? { on: false, loop: true, playing: false };

  /* 每次操作后整块重画：按钮状态（在播 / 可停 / 循环）全部由库读回，不自己缓存 */
  const paint = () => {
    host.textContent = '';
    for (const c of clips) {
      const st = stateOf(c.key);
      const row = document.createElement('div');
      row.className = 'animrow';
      row.innerHTML = `<span class="anm" title="${escHtml(c.name)} · ${c.tracks} 条轨道">${escHtml(c.name)}</span>`
        + `<span class="adur">${c.duration.toFixed(1)}s</span>`
        + `<button class="abtn play${st.on ? ' on' : ''}" type="button" data-play="${c.key}" title="从头播放这一段">播放</button>`
        + `<button class="abtn" type="button" data-stop="${c.key}"${st.on ? '' : ' disabled'} title="停止（停在当前帧，再播从头开始）">停止</button>`
        + `<button class="abtn loop${st.loop ? ' on' : ''}" type="button" data-loop="${c.key}" title="播完是否重头再来">循环</button>`;
      host.appendChild(row);
    }

    host.querySelectorAll('button[data-play]').forEach((b) => {
      b.addEventListener('click', () => {
        const patches = clips
          .filter((c) => c.key !== b.dataset.play)
          .map((c) => ({ id: item.id, clip: c.key, on: false }));
        patches.push({ id: item.id, clip: b.dataset.play, on: true });
        renderer.setAnimations(patches);
        paint();
      });
    });
    host.querySelectorAll('button[data-stop]').forEach((b) => {
      b.addEventListener('click', () => {
        renderer.setAnimations([{ id: item.id, clip: b.dataset.stop, on: false }]);
        paint();
      });
    });
    host.querySelectorAll('button[data-loop]').forEach((b) => {
      b.addEventListener('click', () => {
        renderer.setAnimations([{ id: item.id, clip: b.dataset.loop, loop: !stateOf(b.dataset.loop).loop }]);
        paint();
      });
    });
  };
  paint();
}

/** 轻量切槽：只更新行高亮、标题、槽参数与黄框，**不重建下拉本身**。
 *  点开下拉那一刻就要选中这一槽，可重建 DOM 会把正在展开的原生下拉关掉。 */
function selectSlot(i) {
  const it = itemsById.get(selectedId);
  const asset = it && assets[it.asset];
  if (!it || !asset || activeSlot === i) return;
  activeSlot = i;
  cardEl.querySelectorAll('.slot').forEach((row) => {
    row.classList.toggle('on', Number(row.dataset.slot) === i);
  });
  const head = cardEl.querySelector('#slotHead');
  if (head) {
    head.textContent = asset.slotNames?.[i] ? `${i} · ${asset.slotNames[i]}` : `${i} 号槽`;
  }
  renderSlotParams(it, asset, i);
  updateSlotBox();
}

/* ── 缩放：输入框 + 框内左右拖动 ─────────────────────────────────────
 *
 * 输入框两种用法并存：直接打字（change 提交），或**按住框内左右拖**实时调
 * （1px = 0.01，2px 起步才算拖 —— 否则一次点击就把值带走了）。
 * 拖动用 pointer capture：鼠标移出输入框也继续生效，松手即停。
 *
 * 应用走 `setTransforms`（只写矩阵）：不重建、不重编译、不拆实例组 ——
 * 实例化物件缩放其中一件就是写那一行 instanceMatrix。
 * 保存时 `syncSpec` 从代理矩阵取回 scale，旋转/位置保留各自的原样。
 */
let uniformScale = true;          // 等比缩放：默认开
const MIN_SCALE = 0.01;
const SCALE_PER_PX = 0.01;
let scaleDragInput = null;        // 正在拖的那个框：实时刷新它的值

const clampScale = (v) => Math.max(MIN_SCALE, Math.round(v * 100) / 100);

/* 「重置」的基准：**装配时**场景文件里记的 pos / rot / scale（不是当前 spec ——
   保存会把编辑过的值写回去，lazy 取就会把编辑值当成原值）。每场景重建清一次。 */
const scaleBase = new Map();
const posBase = new Map();
const rotBase = new Map();
/* 面板里"人写的"旋转角度（度）才是权威：XYZ 欧拉有无数等价表示，three 的
   setFromQuaternion 会把 Y 归一到 ±90 —— 每次从矩阵读回再"还原"都会在
   X 过 ±90 时把 Y/Z 翻成 180/-180。旋转控件读写这份状态，不读矩阵。 */
const rotEdit = new Map();
const scaleBaseOf = (item) => scaleBase.get(item.id) ?? [1, 1, 1];
const posBaseOf = (item) => posBase.get(item.id) ?? [0, 0, 0];
const rotBaseOf = (item) => rotBase.get(item.id) ?? [0, 0, 0];

const eulerDeg = (q) => {
  const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
  return [round4(e.x * 180 / Math.PI), round4(e.y * 180 / Math.PI), round4(e.z * 180 / Math.PI)];
};

/**
 * 从代理矩阵读回当前 pos / scale；**rot 从 rotEdit 读**（人写的角度才是权威）。
 * XYZ 欧拉有无数等价表示，three 的 setFromQuaternion 会把 Y 归一到 ±90；
 * 任何"从矩阵分解再猜回原形式"的做法都会在 X 过 ±90 时翻转 Y/Z。
 * 所以角度存在 rotEdit 里，矩阵只是它的输出。
 */
const readTransform = (proxy, item) => {
  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  proxy.matrix.decompose(p, q, s);
  return {
    /* 面板是场景口径：pos 从库矩阵换回 Z-up（rot 已经是场景角度，scale 通用） */
    pos: toSceneArray(p.toArray()),
    rot: item ? [...(rotEdit.get(item.id) ?? [0, 0, 0])] : eulerDeg(q),
    scale: [round4(s.x), round4(s.y), round4(s.z)],
  };
};

/** 把某一项变换写回代理和库。kind: 'pos' | 'rot' | 'scale'，rot 单位是度 */
const applyTransform = (item, proxy, kind, vals) => {
  const t = readTransform(proxy, item);
  const p = new THREE.Vector3(...t.pos);          // 场景坐标（Z-up）
  const qScene = new THREE.Quaternion().setFromEuler(new THREE.Euler(
    ...t.rot.map((v) => v * Math.PI / 180), 'XYZ',
  ));
  const s = new THREE.Vector3(...t.scale);
  if (kind === 'pos') p.set(...vals);
  else if (kind === 'rot') {
    const deg = vals.map(round4);
    rotEdit.set(item.id, deg);            // 写权威角度，下次读回原样
    qScene.setFromEuler(new THREE.Euler(...deg.map((v) => v * Math.PI / 180), 'XYZ'));
  } else s.set(...vals);
  /* 面板写的是场景坐标，写回库矩阵要换轴 */
  const q = FQ.clone().multiply(qScene).multiply(FQi);
  const libPos = toLibArray(p.toArray());
  const m = new THREE.Matrix4().compose(new THREE.Vector3(...libPos), q, s);
  proxy.matrix.copy(m);
  proxy.updateMatrixWorld(true);
  renderer.setTransforms([{ id: item.id, matrix: m.toArray() }]);
};

/**
 * 通用三轴输入绑定（平移 / 旋转共用）：框内左右拖动实时调 + 直接输入，
 * 三个轴都是 unlocked —— 场景里被渲染画面拖动限制的轴，面板里照样能改。
 */
function bindVecInputs(item, proxy, { rowId, resetId, kind, base, perPx, digits, clamp }) {
  const row = cardEl.querySelector(`#${rowId}`);
  if (!row) return;
  const inputs = [...row.querySelectorAll('input[data-axis]')];
  const resetBtn = cardEl.querySelector(`#${resetId}`);
  let dragInput = null;
  const same = (a, b) => Math.abs(a - b) < 1e-4;

  const read = () => readTransform(proxy, item)[kind];
  const show = (vals) => {
    inputs.forEach((inp, i) => {
      if (document.activeElement === inp && inp !== dragInput) return;   // 打字中别抢
      inp.value = vals[i].toFixed(digits);
    });
    if (resetBtn) resetBtn.disabled = vals.every((v, i) => same(v, base[i]));
    const t = readTransform(proxy);
    if (posEl) posEl.textContent = fmtPos(proxy.matrix.toArray());
    const asset = assets[item.asset];
    const sizeEl = cardEl.querySelector('[data-size]');
    if (sizeEl && asset) {
      sizeEl.textContent = `${worldSize(proxy.matrix.toArray(), asset.bounds).map((v) => v.toFixed(2)).join(' × ')} m`;
    }
    void t;
  };
  const apply = (vals) => { applyTransform(item, proxy, kind, vals); show(vals); };

  inputs.forEach((inp, i) => {
    inp.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const startX = e.clientX;
      const v0 = read()[i];
      let moved = false;
      inp.setPointerCapture(e.pointerId);
      inp.classList.add('dragging');
      dragInput = inp;
      const move = (ev) => {
        const dx = ev.clientX - startX;
        if (!moved && Math.abs(dx) < 2) return;      // 区分点击定位光标与拖动
        moved = true;
        ev.preventDefault();
        const v = clamp ? clamp(v0 + dx * perPx) : round4(v0 + dx * perPx);
        const next = read();
        next[i] = v;
        apply(next);
      };
      const up = () => {
        inp.removeEventListener('pointermove', move);
        inp.classList.remove('dragging');
        dragInput = null;
      };
      inp.addEventListener('pointermove', move);
      inp.addEventListener('pointerup', up, { once: true });
      inp.addEventListener('pointercancel', up, { once: true });
    });
    inp.addEventListener('change', () => {
      const v = Number(inp.value);
      if (!Number.isFinite(v)) { show(read()); return; }
      const next = read();
      next[i] = clamp ? clamp(v) : round4(v);
      apply(next);
    });
  });
  resetBtn?.addEventListener('click', () => {
    /* 拖过输入框后它还是 activeElement，show() 的"打字中别抢"会跳过它 ——
       重置是显式操作，先把焦点让出去，保证三轴都刷新 */
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    apply([...base]);
  });
  show(read());
  return { read, apply, show };
}

const wirePosition = (item, proxy) => bindVecInputs(item, proxy, {
  rowId: 'posRow', resetId: 'posReset', kind: 'pos',
  base: posBaseOf(item), perPx: 0.01, digits: 2,
});

const wireRotation = (item, proxy) => {
  const api = bindVecInputs(item, proxy, {
    rowId: 'rotRow', resetId: 'rotReset', kind: 'rot',
    base: rotBaseOf(item), perPx: 0.5, digits: 1,
  });
  /* 「Z旋转90」：沿场景 Z 轴（竖直轴）转 90°，从 +Z 往下看是顺时针 ——
     右手的绕 +Z 正角在俯视图里是逆时针，所以取 -90°。
     左乘 = 绕世界轴转，和物件自身朝向无关（先摆正再打转，像在平面图上转方向）；
     转完再分解回面板的 XYZ 角度写进 rotEdit，面板显示与画面一致。 */
  cardEl.querySelector('#rotZ90')?.addEventListener('click', () => {
    /* 焦点先让出去，和「重置」一样：否则正在打字的那个框会被 show() 跳过不刷新 */
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const deg = api.read();
    const q = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(...deg.map((v) => v * Math.PI / 180), 'XYZ'),
    );
    q.premultiply(new THREE.Quaternion().setFromAxisAngle(
      new THREE.Vector3(0, 0, 1), -Math.PI / 2,
    ));
    const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
    api.apply([e.x, e.y, e.z].map((v) => round4(v * 180 / Math.PI)));
  });
};

function wireScale(item, proxy) {
  const row = cardEl.querySelector('#scaleRow');
  if (!row) return;
  const inputs = [...row.querySelectorAll('input[data-axis]')];
  const sizeEl = cardEl.querySelector('[data-size]');
  const asset = assets[item.asset];

  const curScale = () => {
    const s = new THREE.Vector3();
    proxy.matrix.decompose(new THREE.Vector3(), new THREE.Quaternion(), s);
    return s;
  };

  /* 「还原」的基准：装配时场景文件里记的缩放（和整件覆盖的"还原"同一语义） */
  const base = scaleBaseOf(item);
  const resetBtn = cardEl.querySelector('#scaleReset');
  const same = (a, b) => Math.abs(a - b) < 1e-4;

  const show = (s) => {
    inputs.forEach((inp) => {
      if (document.activeElement === inp && inp !== scaleDragInput) return;  // 打字中别抢
      inp.value = (uniformScale ? s.x : s[inp.dataset.axis]).toFixed(2);
    });
    if (sizeEl && asset) {
      sizeEl.textContent = `${worldSize(proxy.matrix.toArray(), asset.bounds).map((v) => v.toFixed(2)).join(' × ')} m`;
    }
    /* 没动过就禁用还原 —— 别装作能还原 */
    if (resetBtn) resetBtn.disabled = same(s.x, base[0]) && same(s.y, base[1]) && same(s.z, base[2]);
  };

  const apply = (sx, sy, sz) => {
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    proxy.matrix.decompose(p, q, new THREE.Vector3());
    const m = new THREE.Matrix4().compose(p, q, new THREE.Vector3(sx, sy, sz));
    proxy.matrix.copy(m);
    /* 拾取代理不在场景图里，没人替它更新矩阵World —— 拖动那块的坑在这里同样成立 */
    proxy.updateMatrixWorld(true);
    renderer.setTransforms([{ id: item.id, matrix: m.toArray() }]);
    show({ x: sx, y: sy, z: sz });
  };

  const setAxis = (axis, v) => {
    const s = curScale();
    const next = { x: s.x, y: s.y, z: s.z };
    if (uniformScale) next.x = next.y = next.z = v;
    else next[axis] = v;
    apply(next.x, next.y, next.z);
  };

  inputs.forEach((inp) => {
    const axis = inp.dataset.axis;
    inp.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const startX = e.clientX;
      const s0 = curScale();
      const v0 = axis === 'x' ? s0.x : axis === 'y' ? s0.y : s0.z;
      let moved = false;
      inp.setPointerCapture(e.pointerId);
      inp.classList.add('dragging');
      scaleDragInput = inp;
      const move = (ev) => {
        const dx = ev.clientX - startX;
        if (!moved && Math.abs(dx) < 2) return;    // 区分"点击定位光标"和"拖动"
        moved = true;
        ev.preventDefault();
        setAxis(axis, clampScale(v0 + dx * SCALE_PER_PX));
        inp.value = clampScale(v0 + dx * SCALE_PER_PX).toFixed(2);
      };
      const up = () => {
        inp.removeEventListener('pointermove', move);
        inp.classList.remove('dragging');
        scaleDragInput = null;
      };
      inp.addEventListener('pointermove', move);
      inp.addEventListener('pointerup', up, { once: true });
      inp.addEventListener('pointercancel', up, { once: true });
    });
    inp.addEventListener('change', () => {
      const v = Number(inp.value);
      if (Number.isFinite(v) && v > 0) setAxis(axis, clampScale(v));
      else show(curScale());
    });
  });

  const cb = cardEl.querySelector('#uniScale');
  if (cb) {
    cb.checked = uniformScale;
    cb.addEventListener('change', () => {
      uniformScale = cb.checked;
      const s = curScale();
      /* 从非等比切回等比：以 X 为准把三个轴对齐（输入顺序 X→Y→Z） */
      if (uniformScale) apply(s.x, s.x, s.x);
      else show(s);
    });
  }

  resetBtn?.addEventListener('click', () => apply(base[0], base[1], base[2]));
  show(curScale());
}

/** 门的槽位编辑：直接改 three 材质（门走层级，不经库的 IR 材质通道），
 *  同时把覆盖值写回 spec.items[].door.mats，保存/重载都带得走。 */
function writeDoorMat(item, key, patch) {
  const p = spec.items.find((x) => x.id === item.id);
  if (!p) return;
  p.door = p.door ?? {};
  p.door.mats = p.door.mats ?? {};
  p.door.mats[key] = { ...(p.door.mats[key] ?? {}), ...patch };
}

function wireDoorSlots(item) {
  cardEl.querySelectorAll('[data-dcolor]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const k = inp.dataset.dcolor;
      if (door.mats?.[k]) door.mats[k].color.set(inp.value);
      writeDoorMat(item, k, { color: inp.value });
    });
  });
  cardEl.querySelectorAll('[data-drough]').forEach((inp) => {
    inp.addEventListener('input', () => {
      const k = inp.dataset.drough;
      const v = Number(inp.value);
      if (door.mats?.[k]) door.mats[k].roughness = v;
      const val = cardEl.querySelector(`[data-dval="${k}"]`);
      if (val) val.textContent = v.toFixed(2);
      writeDoorMat(item, k, { roughness: v });
    });
  });
}

function renderCard() {
  const it = itemsById.get(selectedId);
  const asset = it && assets[it.asset];
  if (!it || !asset) return;

  const proxy = proxies.get(selectedId);
  const size = worldSize(proxy.matrix.toArray(), asset.bounds);
  let tris = Math.round((asset.geometry.getAttribute('position')?.count ?? 0) / 3);
  /* 门：asset.geometry 只是占位（框），真实三角形在层级节点树里 */
  if (asset.doorMats) {
    tris = 0;
    asset.hierarchy.scene.traverse((o) => {
      if (!o.isMesh) return;
      const g = o.geometry;
      const n = g.index ? g.index.count : (g.getAttribute('position')?.count ?? 0);
      tris += Math.round(n / 3);
    });
  }
  const isGlb = Boolean(spec.glb[it.asset]);
  const slotCount = Math.max(1, asset.slots);
  if (activeSlot >= slotCount) activeSlot = -1;

  /** GLB 材质名（其次网格名）：槽位列表里显示它，"20 号槽"才找得到是哪块 */
  const slotName = (i) => asset.slotNames?.[i] ?? null;
  const headName = (i) => (slotName(i) ? `${i} · ${slotName(i)}` : `${i} 号槽`);

  /* 门是层级物件：三个子部件各自一个 three 材质，不走库的 IR 材质通道，
     所以槽位面板换成"每槽一个颜色 + 粗糙度"，直接改 door.mats。 */
  const isDoorAsset = it.asset === 'door-asset';
  const slotsHtml = isDoorAsset
    ? DOOR_SLOT_KEYS.map((k, i) => {
      const m = door.mats?.[k];
      if (!m) return '';
      return `<div class="dslot" data-dslot="${k}">`
        + `<span class="dname">${DOOR_SLOT_NAMES[i]}</span>`
        + `<input type="color" value="#${m.color.getHexString()}" data-dcolor="${k}" title="改这一槽的颜色">`
        + `<input type="range" min="0" max="1" step="0.01" value="${m.roughness}" data-drough="${k}" title="粗糙度">`
        + `<span class="dval" data-dval="${k}">${m.roughness.toFixed(2)}</span></div>`;
    }).join('')
    : Array.from({ length: slotCount }, (_, i) => {
      const entry = slotEntry(it, asset, i);
      const nm = slotName(i);
      return `<div class="slot${nm ? '' : ' nonm'}${i === activeSlot ? ' on' : ''}" data-slot="${i}">`
        + `<span class="no" title="${nm ?? ''}">${i}</span>`
        + (nm ? `<span class="snm" title="${nm}">${nm}</span>` : '')
        + `<select data-slot="${i}">${slotSelectHtml(it, asset, i, entry)}</select></div>`;
    }).join('');

  /* 壳体（地板/墙/窗/门）：不可复制删除、不可变换、没有整件覆盖 ——
     卡片只留基本信息、动画片段和材质槽。 */
  const shell = it.fixed === true;
  const animClips = renderer.describe().animations[it.asset]?.length ?? 0;
  const actHtml = shell ? '' : `
      <div class="act">
        <button class="abtn" id="objCopy" type="button" title="复制一份到相机正前方的地面，保留当前编辑">复制</button>
        <button class="abtn danger" id="objDelete" type="button" title="删除选中物件（Del）">删除</button>
      </div>`;
  const transformHtml = shell ? '' : `
    <div class="sect">缩放<b><button class="rbtn" id="scaleReset" type="button" title="回到场景文件里记的缩放">重置</button><label class="uni" title="勾上后改一个轴，三个轴一起变"><input type="checkbox" id="uniScale">等比</label></b></div>
    <div class="scale" id="scaleRow">
      <span class="ax">X</span><input type="number" step="0.01" min="0.01" data-axis="x" title="按住左右拖动实时调，也可以直接输入">
      <span class="ax">Y</span><input type="number" step="0.01" min="0.01" data-axis="y" title="按住左右拖动实时调，也可以直接输入">
      <span class="ax">Z</span><input type="number" step="0.01" min="0.01" data-axis="z" title="按住左右拖动实时调，也可以直接输入">
    </div>
    <div class="sect">平移<b><button class="rbtn" id="posReset" type="button" title="回到场景文件里记的位置">重置</button></b></div>
    <div class="scale" id="posRow">
      <span class="ax">X</span><input type="number" step="0.01" data-axis="x" title="米；按住左右拖动实时调（1px=0.01m）">
      <span class="ax">Y</span><input type="number" step="0.01" data-axis="y" title="米；面板三轴全开放，画面拖动仍限制在水平面">
      <span class="ax">Z</span><input type="number" step="0.01" data-axis="z" title="米；按住左右拖动实时调（1px=0.01m）">
    </div>
    <div class="sect">旋转<b><button class="rbtn" id="rotZ90" type="button" title="沿场景 Z 轴（竖直轴）从上方看顺时针转 90°">Z旋转90</button><button class="rbtn" id="rotReset" type="button" title="回到场景文件里记的旋转">重置</button></b></div>
    <div class="scale" id="rotRow">
      <span class="ax">X</span><input type="number" step="1" data-axis="x" title="度；按住左右拖动实时调（1px=0.5°）">
      <span class="ax">Y</span><input type="number" step="1" data-axis="y" title="度；绕 Y 轴旋转">
      <span class="ax">Z</span><input type="number" step="1" data-axis="z" title="度；绕 Z 轴旋转">
    </div>
    <div class="sect">整件<b id="wholeTag">跟随材质</b></div>
    <div id="wholeParams"></div>`;

  cardEl.innerHTML = `
    <div class="hd">
      <div class="meta"><span class="nm">${labels.get(it.id) ?? it.id}</span><span class="id">${it.id}</span></div>${actHtml}
    </div>
    <div class="sub">${isGlb ? '外部 GLB' : '程序化几何'} · ${slotCount} 个材质槽${
      shell ? ' · 固定壳体' : ''
    }</div>
    <dl>
      <dt>尺寸</dt><dd data-size>${size.map((v) => v.toFixed(2)).join(' × ')} m</dd>
      <dt>位置</dt><dd data-pos>${fmtPos(proxy.matrix.toArray())}</dd>
      <dt>三角</dt><dd>${tris.toLocaleString('en-US')}</dd>
    </dl>
    ${transformHtml}
    <div class="sect">动画片段<b id="animTag">${animClips} 段</b></div>
    <div id="animList"></div>
    <div class="sect">材质槽<b id="slotHead">${
      isDoorAsset ? `${slotCount} 个槽` : (activeSlot >= 0 ? headName(activeSlot) : '未选槽位')
    }</b></div>
    ${slotsHtml}
    <div class="params" id="slotParams"></div>
    <div class="foot"><b>${shell ? '固定壳体' : '可拖动'}</b><span>${
      shell ? '不能拖动 · 只能改材质与动画' : '已选中才能拖 · 点空白取消'
    }</span></div>`;

  cardEl.classList.remove('hide');
  cardEl.querySelector('#objCopy')?.addEventListener('click', () => copySelected());
  cardEl.querySelector('#objDelete')?.addEventListener('click', () => deleteSelected());
  posEl = cardEl.querySelector('[data-pos]');
  if (!shell) {
    wireScale(it, proxy);
    wirePosition(it, proxy);
    wireRotation(it, proxy);
    renderWholeParams(it, asset);
    setWholeTag(it);
  }
  renderAnimations(it, asset);
  if (isDoorAsset) {
    wireDoorSlots(it);
  } else if (activeSlot >= 0) {
    renderSlotParams(it, asset, activeSlot);
  } else {
    const host = cardEl.querySelector('#slotParams');
    if (host) host.innerHTML = '<div class="empty">点上面某一行的槽位，编辑它的材质。</div>';
  }

  /* 槽位：点行选中，换下拉换材质 */
  cardEl.querySelectorAll('.slot').forEach((row) => {
    const i = Number(row.dataset.slot);
    const select = row.querySelector('select');
    select.addEventListener('change', (e) => onSlotChange(it, asset, i, e.target));
    /* 点开下拉的那一刻就算选中这一槽：在 pointerdown / focus 上切，此时下拉还没弹出来，
       走轻量切槽（不重建 DOM），所以下拉照常展开 —— 之前的做法是"点 select 不算选中"，
       因为重建整个卡片会把刚展开的下拉关掉。 */
    select.addEventListener('pointerdown', () => selectSlot(i));
    select.addEventListener('focus', () => selectSlot(i));
    row.addEventListener('click', (e) => {
      if (e.target.closest('select')) return;
      selectSlot(i);
    });
    row.title = '点这一行编辑这个槽的材质';
  });

  /* 三维角标：几何按**局部**包围盒尺寸生成（矩阵里本来就带缩放），
     同一件家具反复选中时不重建。 */
  const b = asset.bounds;
  /* 外扩 12mm：正好贴着表面画会一半埋进家具里，看起来是断线的 */
  const local = [0, 1, 2].map((i) => Math.abs(b[1][i] - b[0][i]) + 0.024);
  /* 几何按尺寸缓存（蓝框黄框共用同一份），同一件家具反复选中不重建、也不 dispose */
  const key = local.map((v) => v.toFixed(3)).join('|');
  if (key !== selGeoKey) {
    selGeoKey = key;
    selSolid.geometry = bracketGeometry(local[0], local[1], local[2]);
  }
  const c = [0, 1, 2].map((i) => (b[1][i] + b[0][i]) / 2);
  selLocal = new THREE.Matrix4().makeTranslation(c[0], c[1], c[2]);
  selRoot.matrix.copy(proxy.matrix).multiply(selLocal);
  selRoot.matrixWorldNeedsUpdate = true;
  selRoot.visible = true;
  /* 深度代理用真实几何 + 原样矩阵（不外扩），自遮挡才准 */
  selDepth.geometry = asset.geometry;
  selDepthRoot.matrix.copy(proxy.matrix);
  selDepthRoot.matrixWorldNeedsUpdate = true;
  selDepthRoot.visible = true;
  updateSlotBox();
}

const setSelected = (id) => {
  if (id === selectedId) return;
  selectedId = id;
  posEl = null;
  if (id == null) {
    selRoot.visible = false;
    selDepthRoot.visible = false;
    slotRoot.visible = false;
    cardEl.classList.add('hide');
    return;
  }
  activeSlot = -1;
  renderCard();
};

/* ── 删除 / 复制物件 ───────────────────────────────────────────────────
 * 两者都改的是"场景 JSON 这份真相"，然后照例整场重装配：setScene 是所有权
 * 移交，旧几何/贴图不能复用，所以没有"往库里插一件/删一件"的增量接口。
 * 动 spec 之前先 syncSpec()：拖动、材质、覆盖这些还没落盘的编辑要一起带到
 * 拷贝里，原件的编辑也不能因为删掉另一件而丢。
 */
let sceneMutating = false;

/** 相机正前方与地面（场景 z=0 = 库 y=0）的交点，返回场景 Z-up 的 [x,y,0] */
function cameraGroundPoint() {
  camera.updateMatrixWorld();
  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  let hit = null;
  if (dir.y < -1e-4) {
    const t = -camera.position.y / dir.y;
    if (t > 0 && t < 1e4) hit = camera.position.clone().addScaledVector(dir, t);
  }
  /* 相机几乎平视 / 朝上时射线打不到地面：退到相机目标点的地面投影 */
  if (!hit) hit = new THREE.Vector3(controls.target.x, 0, controls.target.z);
  const s = toSceneArray(hit.toArray());
  return [s[0], s[1], 0];
}

/** 把物件的最低点贴到地面：GraphicBounds 的 8 个角过一遍完整矩阵（含旋转/缩放） */
function restOnGround(item) {
  const b = assets[item.asset]?.bounds;
  if (!b) return;
  const m = new THREE.Matrix4().fromArray(matrixOf(item));
  const v = new THREE.Vector3();
  let minY = Infinity;
  for (const x of [b[0][0], b[1][0]]) {
    for (const y of [b[0][1], b[1][1]]) {
      for (const z of [b[0][2], b[1][2]]) {
        minY = Math.min(minY, v.set(x, y, z).applyMatrix4(m).y);
      }
    }
  }
  if (Number.isFinite(minY)) item.pos[2] = round4(item.pos[2] - minY);
}

/** 删掉当前选中的物件（固定壳体不可选，也在这里挡一道） */
function deleteSelected() {
  if (sceneMutating || selectedId == null) return;
  const id = selectedId;
  const it = itemsById.get(id);
  if (!it || it.fixed) return;

  const label = labels.get(id) ?? id;
  syncSpec();
  const idx = spec.items.findIndex((p) => p.id === id);
  if (idx < 0) return;
  const removed = spec.items.splice(idx, 1)[0];
  const prevMaterials = spec.materials;
  /* 具名槽材质 `<item>-s<n>` 只属于这一件；别的具名材质和资产定义都留着 */
  spec.materials = Object.fromEntries(Object.entries(spec.materials ?? {})
    .filter(([k]) => !k.startsWith(`${id}-s`)));
  /* GLB 资产可能被多个物件共用：只有最后一个引用也没了，才删资产定义。
     注意这里只动场景 JSON 的引用，不删磁盘文件 —— 文件归用户管。
     不清的话，用户把文件删了之后下次刷新就会被孤儿条目 404 卡住。 */
  const removedAsset = removed.asset;
  const prevGlb = spec.glb[removedAsset];
  let orphanGlb = null;
  if (prevGlb && !spec.items.some((p) => p.asset === removedAsset)) {
    orphanGlb = prevGlb;
    delete spec.glb[removedAsset];
  }
  slotEdits.clear();
  wholeInfo.delete(id);
  wholeEdited.delete(id);
  rotEdit.delete(id);
  scaleBase.delete(id);
  posBase.delete(id);
  rotBase.delete(id);
  hullCache.delete(id);
  for (const k of [...slotBoundsCache.keys()]) {
    if (k.startsWith(`${id}:`)) slotBoundsCache.delete(k);
  }

  sceneMutating = true;
  setSelected(null);
  reloadScene().then(() => {
    const suffix = orphanGlb
      ? ` · 资产「${removedAsset}」已无引用，场景里也清掉了；磁盘文件可按需手动删除`
      : '';
    edStatus(`已删除 ${label}（保存场景后落盘）${suffix}`, orphanGlb ? 'warn' : 'ok');
  }).catch((e) => {
    spec.items.splice(Math.min(idx, spec.items.length), 0, removed);
    spec.materials = prevMaterials;
    if (orphanGlb) spec.glb[removedAsset] = orphanGlb;
    edStatus(`删除失败：${e.message}`, 'err');
  }).finally(() => { sceneMutating = false; });
}

/**
 * 复制当前选中物件：直接落在相机正前方地面，不需要粘贴。
 * 变换（含还没保存的拖动/缩放/旋转）、槽位材质、整件覆盖都从 syncSpec 之后的
 * spec 条目深拷贝；具名槽材质改成新 id 名下的一份，避免原件后续编辑串到拷贝。
 */
function copySelected() {
  if (sceneMutating || selectedId == null) return;
  const oldId = selectedId;
  const it = itemsById.get(oldId);
  if (!it || it.fixed) return;

  syncSpec();
  const src = spec.items.find((p) => p.id === oldId);
  if (!src) return;
  const newId = uniqueId(`${oldId}-copy`, new Set(spec.items.map((p) => p.id)));
  const copy = deepClone(src);
  copy.id = newId;
  copy.label = `${labels.get(oldId) ?? oldId} 副本`;

  const prefix = `${oldId}-s`;
  const addedMats = [];
  copy.materials = (copy.materials ?? []).map((m) => {
    if (typeof m !== 'string' || !m.startsWith(prefix)) return m;
    const next = `${newId}-s${m.slice(prefix.length)}`;
    if (spec.materials?.[m]) {
      spec.materials[next] = deepClone(spec.materials[m]);
      addedMats.push(next);
    }
    return next;
  });

  const at = cameraGroundPoint();
  copy.pos = [at[0], at[1], 0];
  restOnGround(copy);
  spec.items.push(copy);

  sceneMutating = true;
  setSelected(null);
  reloadScene().then(() => {
    setSelected(newId);
    updateSelectionUi();
    edStatus(`已复制为 ${newId} · 落在相机正前方地面`, 'ok');
  }).catch((e) => {
    spec.items.pop();
    for (const k of addedMats) delete spec.materials[k];
    edStatus(`复制失败：${e.message}`, 'err');
  }).finally(() => { sceneMutating = false; });
}

/** 世界尺寸：局部包围盒 × 矩阵各轴缩放 */
const worldSize = (matrixArr, b) => {
  const m = new THREE.Matrix4().fromArray(matrixArr);
  const s = [0, 0, 0].map((_, i) => new THREE.Vector3().setFromMatrixColumn(m, i).length());
  return [0, 1, 2].map((i) => Math.abs(b[1][i] - b[0][i]) * s[i]);
};

const fmtPos = (matrixArr) => {
  const p = new THREE.Vector3().setFromMatrixPosition(new THREE.Matrix4().fromArray(matrixArr));
  return `${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}`;
};

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _inv = new THREE.Matrix4();
let lastBox = null;

/* 角标是世界空间的，卡片是 DOM 的：位置行每帧跟着矩阵走。
   另外算一个屏幕包围盒，仅用于调试口与"物件是否还在画面里"的判断。 */
const HULL_DIRS = [];
for (let x = -1; x <= 1; x++) {
  for (let y = -1; y <= 1; y++) {
    for (let z = -1; z <= 1; z++) {
      if (x || y || z) HULL_DIRS.push(new THREE.Vector3(x, y, z).normalize());
    }
  }
}

const hullCache = new Map();
function hullPoints(id, geometry) {
  if (hullCache.has(id)) return hullCache.get(id);
  const pos = geometry.getAttribute('position');
  const best = new Array(HULL_DIRS.length).fill(-Infinity);
  const pts = new Array(HULL_DIRS.length).fill(null);
  const v = new THREE.Vector3();
  const stride = Math.max(1, Math.floor(pos.count / 24000));
  for (let i = 0; i < pos.count; i += stride) {
    v.fromBufferAttribute(pos, i);
    for (let d = 0; d < HULL_DIRS.length; d++) {
      const t = v.dot(HULL_DIRS[d]);
      if (t > best[d]) { best[d] = t; pts[d] = v.clone(); }
    }
  }
  const out = pts.filter(Boolean);
  hullCache.set(id, out);
  return out;
}

function updateSelectionUi() {
  if (selectedId == null) return;
  const proxy = proxies.get(selectedId);
  const item = itemsById.get(selectedId);
  const asset = proxy && item && assets[item.asset];
  if (!proxy || !asset) return;

  /* 三维角标跟着物件矩阵走（拖动时每帧写一次，不重建场景） */
  selRoot.matrix.copy(proxy.matrix).multiply(selLocal);
  selRoot.matrixWorldNeedsUpdate = true;
  /* 深度代理跟着走同一份矩阵，否则拖完物件后自遮挡会错位 */
  selDepthRoot.matrix.copy(proxy.matrix);
  selDepthRoot.matrixWorldNeedsUpdate = true;
  if (slotRoot.visible) {
    slotRoot.matrix.copy(proxy.matrix).multiply(slotLocal);
    slotRoot.matrixWorldNeedsUpdate = true;
  }

  const W = canvas.clientWidth || 1;
  const H = canvas.clientHeight || 1;

  const pts = hullPoints(selectedId, asset.geometry);
  const m = proxy.matrix;
  _inv.copy(camera.matrixWorldInverse);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  let front = 0;
  for (const pt of pts) {
    _v.copy(pt).applyMatrix4(m);
    _w.copy(_v).applyMatrix4(_inv);
    if (_w.z > -camera.near) continue;      // 在相机背后，别投影
    front++;
    _v.project(camera);
    const x = (_v.x * 0.5 + 0.5) * W;
    const y = (-_v.y * 0.5 + 0.5) * H;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  lastBox = front && minX <= maxX
    ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
    : null;

  if (posEl) posEl.textContent = fmtPos(proxy.matrix.toArray());
}

/* ── 选中 / 拖动 / 转视角 ─────────────────────────────────────────────
   交互属于调用者：库不做 pick，也不保存选中态。规则只有一条：

     按下时物件**已经选中** → 越过阈值才拖动物体（按住不放时相机不转）；
     按下时物件**没选中**   → 越过阈值就是转视角（交给 OrbitControls），
                              松手没越过阈值才算点击 → 这时才选中。

   所以"按下"永远不改选中，也不会因为按住一个没选中的家具就顺手把它拖走。
   点空白处取消选中，仍是转视角。 */
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
let drag = null;
let pointerMode = null;      // 'camera' | 'drag'
let press = null;            // 按下后的"预备"状态：还没超过阈值，不知是拖还是点
const DRAG_THRESHOLD = 3;    // 位移超过 3px 才算拖动；松手没超过 = 单击（选中）

const setRay = (e) => {
  const r = canvas.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
};

canvas.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return;
  setRay(e);
  const hit = raycaster.intersectObjects(pickables, false)[0];
  if (!hit) {
    setSelected(null);
    press = null;
    return;
  }

  const proxy = hit.object;
  /* 固定壳体：能点选（改材质 / 开关门），但**不能拖** ——
     按下时和"没选中"一样交给 OrbitControls，拖动就是转视角。 */
  const fixed = itemsById.get(proxy.name)?.fixed === true;
  /* 按下只做"预备"，两条路都等阈值判定，绝不在按下时选中 */
  if (proxy.name !== selectedId || fixed) {
    /* 没选中：让 OrbitControls 照常接管这次按下 —— 一动就是转视角。
       我们不能关 controls，也不能吞掉 pointerdown。 */
    press = { id: proxy.name, mode: 'camera', x: e.clientX, y: e.clientY, moved: false };
    return;
  }

  /* 已选中：准备拖动物体。先算好水平拖动平面，再挡掉 OrbitControls 的按下，
     否则同一次手势会既拖物体又转相机。 */
  const startMatrix = proxy.matrix.clone();
  const y = new THREE.Vector3().setFromMatrixPosition(startMatrix).y;
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -y);
  const startPoint = new THREE.Vector3();
  if (!raycaster.ray.intersectPlane(plane, startPoint)) return;
  press = {
    id: proxy.name, mode: 'object', proxy, startMatrix, startPoint, plane,
    x: e.clientX, y: e.clientY, moved: false,
  };
  controls.enabled = false;               // 拖动物体时相机不转（松手恢复）
  canvas.setPointerCapture(e.pointerId);
  e.stopPropagation();                    // capture 阶段挡住 canvas 上的 OrbitControls
}, true);

canvas.addEventListener('pointermove', (e) => {
  if (!press) {
    /* 悬停反馈：能拖的显示抓手，已选中的显示"可抓"，其余指针（壳体不可拖，只给 pointer） */
    setRay(e);
    const hit = raycaster.intersectObjects(pickables, false)[0];
    canvas.style.cursor = !hit ? 'default' : (hit.object.name === selectedId ? 'grab' : 'pointer');
    return;
  }
  if (!press.moved) {
    const dx = e.clientX - press.x, dy = e.clientY - press.y;
    if (dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return;   // 3px 内仍算"还没动"
    press.moved = true;
    if (press.mode === 'camera') {
      /* 没选中的物件（以及所有固定壳体）：这点位移归 OrbitControls，既不动物体也不改选中 */
      pointerMode = 'camera';
      return;
    }
    drag = press;                          // 已选中的物件才真拖动
    pointerMode = 'drag';
    canvas.style.cursor = 'grabbing';
    renderer.beginInteractive();
  }
  if (press.mode !== 'object') return;     // 转视角后续帧全交给 OrbitControls
  setRay(e);
  const hit = new THREE.Vector3();
  if (!raycaster.ray.intersectPlane(drag.plane, hit)) return;
  const delta = hit.sub(drag.startPoint);
  const m = new THREE.Matrix4().makeTranslation(delta.x, 0, delta.z).multiply(drag.startMatrix);
  drag.proxy.matrix.copy(m);
  /* 拾取代理不在场景图里，没人替它更新矩阵 —— 只写 matrix 的话，
     matrixWorld 会一直停在拖动前的位置，松手后射线仍打旧位置
     （表现：再选中必须在原地点一下，然后才"跳"到新位置）。
     所以这里必须自己调一次 updateMatrixWorld。 */
  drag.proxy.updateMatrixWorld(true);
  renderer.setTransforms([{ id: drag.id, matrix: m.toArray() }]);
}, true);

const endPointer = (e) => {
  if (!press && !drag) return;
  if (drag) renderer.endInteractive();
  /* 没选中的物件：只有"松手时还没越过阈值"才算点击，这一刻才选中；
     已经越过阈值的那次手势是转视角，不改选中。pointercancel 也不当点击。 */
  if (press && press.mode === 'camera' && !press.moved && e?.type !== 'pointercancel'
      && selectedId !== press.id) {
    setSelected(press.id);
  }
  if (press?.mode === 'object') {    controls.enabled = true;                 // 只有拖物体这条路关过相机
    if (e?.pointerId != null && canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
  }
  canvas.style.cursor = 'default';
  press = null;
  drag = null;
  pointerMode = null;
};
canvas.addEventListener('pointerup', endPointer, true);
canvas.addEventListener('pointercancel', endPointer, true);

/* 端到端帧时间：`renderer.stats.frame` 只量库自己那一段（JS 提交，不含 vsync 与
   GPU 真正画完），而验收要的 p95 ≤ 16.7ms 是"两次 raf 的间隔"。这里自己量一份。
   窗口 120 帧，超过 250ms 的间隔（切标签页、断点）不算数。 */
const FT_N = 120;
const ftMs = new Float32Array(FT_N);
let ftAt = 0;
let ftCount = 0;
let ftPrev = performance.now();
const ftPct = (q) => {
  const n = ftCount;
  if (!n) return 0;
  const a = Array.from(ftMs.subarray(0, n)).sort((x, y) => x - y);
  return a[Math.min(n - 1, Math.max(0, Math.round(q * (n - 1))))];
};
const ftPush = (gap) => {
  if (!(gap > 0) || gap > 250) return;
  ftMs[ftAt] = gap;
  ftAt = (ftAt + 1) % FT_N;
  ftCount = Math.min(ftCount + 1, FT_N);
};
const ftReset = () => { ftAt = 0; ftCount = 0; };
/**
 * "掉帧"的门槛：**1.5 个刷新间隔**。
 *
 * 刷新间隔取窗口里**最快那 5%** 的帧（p05），并夹在 6.9~16.7ms 之间 ——
 * 也就是"假设最慢 60Hz、最快 144Hz"。用 p05 而不是 p50，是因为 p50 会被慢帧拖高：
 * 一台稳定跑 44fps 的机器 p50=22.7，按 p50×1.5 算门槛变成 34ms，于是一帧都不算掉，
 * 而实际每一帧都错过了 vsync —— 这正是"fps 44 但掉帧 0"的由来。
 */
const ftBudget = () => Math.min(16.7, Math.max(6.9, ftPct(0.05))) * 1.5;
const ftAvg = () => {
  if (!ftCount) return 0;
  let sum = 0;
  for (let i = 0; i < ftCount; i++) sum += ftMs[i];
  return sum / ftCount;
};
const ftInstant = () => {
  const last = ftCount ? ftMs[(ftAt - 1 + FT_N) % FT_N] : 0;
  return last > 0 ? 1000 / last : 0;
};
const ftDrops = () => {
  const budget = ftBudget();
  let n = 0;
  for (let i = 0; i < ftCount; i++) if (ftMs[i] > budget) n++;
  return n;
};

let frames = 0;
const clock = new THREE.Clock();
const loop = () => {
  const now = performance.now();
  ftPush(now - ftPrev);
  ftPrev = now;
  adaptDpr(now);
  controls.update();
  const dt = clock.getDelta();
  tickDoor();
  /* 动画件的整件矩阵来自代理（拖动/面板改的），每帧同步给节点树根；
     节点动画由库的 render(dt) 内部 mixer 推进，这里不再自己算时间。 */
  for (const root of renderer.actors.children) {
    if (!root.name.startsWith('actor:')) continue;
    const proxy = proxies.get(root.name.slice(6));
    if (!proxy) continue;
    root.matrix.copy(proxy.matrix);
    root.matrixWorldNeedsUpdate = true;
  }
  renderer.render(dt);
  updateSelectionUi();
  if (++frames % 20 === 0 && !hudFrozen) {
    const s = renderer.stats;
    /* 缓冲尺寸 = CSS × 像素比：它才是 GPU 真正的填充量，"掉帧"的大头都在这 */
    const bw = canvas.width, bh = canvas.height;
    hudBase = `客厅 + 书房 · 物件 ${s.items} → mesh ${s.meshes}（实例组 ${s.groups}，${s.instances} 件）· 材质 ${s.materials} · draw ${s.drawCalls}`
      + ` · 动画 ${s.animations.active}/${s.animations.items}\n`
      + `缓冲 ${bw}×${bh} · 像素比 ${(bw / Math.max(1, canvas.clientWidth)).toFixed(2)}`
      + `（${DPR.auto ? '自适应' : '手动'}）· 三角 ${s.triangles} · 重建 ${s.rebuilds} · 告警 ${warnings.length}\n`
      + `帧 p50 ${ftPct(0.5).toFixed(1)}ms · p95 ${ftPct(0.95).toFixed(1)}ms`
      + `（库内 ${s.frame.samples ? `${s.frame.p95.toFixed(2)}ms / ${s.frame.samples} 帧` : '统计已关'}）\n`
      + `fps ${ftInstant().toFixed(0)} · 均 ${ftAvg().toFixed(1)}`
      + ` · 掉帧 ${ftDrops()}/${ftCount}（>${ftBudget().toFixed(1)}ms）\n`
      + `选中 ${selectedId ? (labels.get(selectedId) ?? selectedId) : '无'} · ${
        drag ? '拖动中' : '单击选中 · 已选中才能拖'}`;
    renderHud();
  }
  requestAnimationFrame(loop);
};

/* 装配完成后的界面复位：清掉上一个场景的选中与缓存，
   再把场景文件里存的"整件覆盖"接回 UI 状态（库那边已由 applyOverridesFromSpec 接好）。 */
onSceneReloaded = () => {
  setSelected(null);
  selRoot.visible = false;
  selDepthRoot.visible = false;
  slotRoot.visible = false;
  cardEl.classList.add('hide');
  slotEdits.clear();
  wholeInfo.clear();
  wholeEdited.clear();
  slotBoundsCache.clear();
  hullCache.clear();
  /* 基准表由 buildFromSpec 在装配时定格，这里不能清 —— 否则重置会回退到
     硬编码默认值（旋转 [0,170,0] 会被洗成 [0,0,0]） */
  selGeoKey = '';
  for (const p of spec.items) {
    if (!p.overrides) continue;
    wholeEdited.set(p.id, new Set(Object.keys(p.overrides)));
    /* 覆盖值也要回显到面板：wholeInfo 第一次取时才按材质算初值，
       不先把 spec 里的覆盖填进去，重载后滑杆会显示材质原值而不是当前值
       （库已经按覆盖渲染了，只有面板在骗人）。base 保留材质原值供「还原」用。 */
    Object.assign(wholeInfoOf(p, assets[p.asset]), p.overrides);
  }
  syncLineResolution();
  /* setScene 会把灯与环境重置成 IR 里的值 —— 时间滑杆选的那一刻要重新落一遍，
     否则导入一件家具之后画面会"跳回白天"（窗光板的材质也换了新的，同样要补） */
  mood?.apply();
};

/* ── 复制相机视角 ────────────────────────────────────────────────────
   "我看到什么"要能原样复现：机位、视口、后期/画质参数、选中态、门的开合、
   正在播的动画，一起塞进一段 JSON。贴给协作方后 `__dbg.setView(json)` 就能
   还原同一张图 —— 只报一个"我在沙发前"，两边看到的构图基本对不上。 */
const VIEW_BTN_TEXT = '复制相机视角';
const r3 = (v) => Math.round(v * 1000) / 1000;

/** 管线 / 画质参数的**当前值**：describe() 里的 def 就是活值 */
function renderParamsNow() {
  const pipeline = {};
  const quality = {};
  for (const p of renderer.describe().params) {
    /* 对焦距离跟机位绑定（controls change 时重算），不参与复制 */
    if (p.key === 'pipeline.dofFocus') continue;
    if (p.key.startsWith('pipeline.')) pipeline[p.key.slice(9)] = p.def;
    else if (p.key.startsWith('quality.')) quality[p.key.slice(8)] = p.def;
  }
  return { pipeline, quality };
}

function currentView() {
  const { pipeline, quality } = renderParamsNow();
  return {
    page: 'showroom',
    size: [canvas.clientWidth, canvas.clientHeight],
    dpr: r3(window.devicePixelRatio || 1),
    cam: {
      pos: camera.position.toArray().map(r3),
      target: controls.target.toArray().map(r3),
      fov: camera.fov,
      near: camera.near,
      far: camera.far,
    },
    pipeline,
    quality,
    /* 环境时间是画面的一部分：同一个机位、不同时刻，出来是两张完全不同的图 */
    mood: { hour: r3(mood?.hour ?? 0) },
    scene: {
      items: spec.items.length,
      selected: selectedId,
      door: r3(door.angle),
      anim: renderer.animations
        .flatMap((a) => a.clips.filter((c) => c.on).map((c) => ({ id: a.id, clip: c.clip }))),
      dirty: JSON.stringify(spec) !== specAtLoad,
    },
  };
}

/** 人读的一行摘要（JSON 那一行才是给工具用的） */
const viewLine = (v) => `showroom ${v.size[0]}×${v.size[1]} dpr${v.dpr} · `
  + `cam[${v.cam.pos.join(', ')}] → target[${v.cam.target.join(', ')}] · fov ${v.cam.fov}`
  + (v.mood ? ` · ${moodAt(v.mood.hour).phase}` : '')
  + (v.scene.dirty ? ' · ⚠ 场景有未保存改动' : '');

function applyView(v) {
  if (!v || !v.cam) return false;
  camera.position.set(...v.cam.pos);
  controls.target.set(...v.cam.target);
  if (v.cam.fov) camera.fov = v.cam.fov;
  if (v.cam.near) camera.near = v.cam.near;
  if (v.cam.far) camera.far = v.cam.far;
  camera.updateProjectionMatrix();
  controls.update();
  if (v.pipeline) renderer.setPipeline(v.pipeline);
  /* 复原画质时里面可能带着当时的像素比 —— 那是"手工设定"，从此不再自动改 */
  if (v.quality?.dprCap !== undefined) DPR.auto = false;
  if (v.quality) renderer.setQuality(v.quality);
  /* 时刻要在机位之后、选中之前落：它只写灯与环境，和相机无关，但先摆好画面再截图 */
  if (v.mood && typeof v.mood.hour === 'number') mood?.setHour(v.mood.hour);
  /* 对焦距离与页面里的 controls 监听保持一致 */
  renderer.setPipeline({ dofFocus: Math.max(0.5, camera.position.distanceTo(controls.target)) });
  if (v.scene) {
    if (typeof v.scene.door === 'number') {
      /* 门的角度由 clip 驱动：先停掉两条，再把 hinge 直接摆到目标角度 */
      renderer.setAnimations([{ id: 'door', on: false }]);
      const half = (v.scene.door * Math.PI) / 360;
      if (door.hinge) door.hinge.quaternion.set(0, Math.sin(half), 0, Math.cos(half));
      door.angle = v.scene.door;
    }
    setSelected(v.scene.selected ?? null);
    updateSelectionUi();
  }
  return true;
}

let copyViewTimer = 0;
document.getElementById('copyView')?.addEventListener('click', async () => {
  const btn = document.getElementById('copyView');
  const v = currentView();
  const text = `${viewLine(v)}\n${JSON.stringify(v)}`;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    /* 非安全上下文 / 没有权限：退回 execCommand */
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  btn.textContent = ok ? '已复制 ✓' : '复制失败';
  btn.classList.toggle('ok', ok);
  btn.classList.toggle('err', !ok);
  clearTimeout(copyViewTimer);
  copyViewTimer = setTimeout(() => {
    btn.textContent = VIEW_BTN_TEXT;
    btn.classList.remove('ok', 'err');
  }, 1400);
});

/* ── 环境时间（set the mood）────────────────────────────────────────────
 *
 * 一根滑轨把 0~24 点拖一遍：太阳/月亮的位置、颜色、强度，加上环境底子（IBL、曝光、
 * 半球光）、窗光板和室内灯，全都由同一个时间值推出来（曲线在 pages/mood.js 里）。
 *
 * 这边只负责"哪盏灯是哪盏"：灯槽在场景文件里定死，类型在这里认 ——
 * sun 是主光、hemi 是天光补、其余能调强度的（point/spot/area）当天黑自动亮的室内灯，
 * 基准强度取场景文件里的值，天黑时乘 0~1 的系数，白天回到 0（关着的灯槽还在，不重编译）。
 */
{
  const slots = spec.lights.slots;
  const sun = slots.findIndex((s) => s.type === 'sun');
  const hemi = slots.findIndex((s) => s.type === 'hemi');
  /* 常驻冷色补光槽：场景里第一个"色温偏冷 + 照射距离远"的 point 就是它
     （sense legacy 的 fill：#c2d2ff / distance 20 / decay 2）。它白天不关，
     负责抬阴影区；其余 point 是天黑才亮的暖色室内灯。 */
  const fill = slots.findIndex((s, i) => i !== sun && s.type === 'point'
    && (s.distance ?? 0) >= 10);
  if (sun >= 0) {
    mood = createMood({
      renderer,
      slots: {
        sun,
        hemi,
        fill,
        lamps: slots.flatMap((s, slot) => (
          slot === sun || slot === fill || s.type === 'hemi' ? [] : [{ slot, base: s.intensity ?? 0 }]
        )),
      },
      /* 窗光板是"假天空"：夜里要跟着变深蓝，否则太阳落山了窗还白得晃眼 */
      glow: { id: 'window-glow', slot: 0 },
      hour: 16.2,
    });
  }
}

await reloadScene().catch(showFatal);
requestAnimationFrame(loop);

window.__dbg = {
  THREE,
  camera,
  controls,
  /* 装配会整份换掉这些变量（导入 GLB / 重载），所以用 getter 而不是快照 */
  get ir() { return ir; },
  get objects() { return ir.items; },
  get warnings() { return warnings; },
  get assets() { return assets; },
  get spec() { return spec; },
  saveScene: () => saveScene(),
  syncSpec: () => syncSpec(),
  /* 环境时间：hour() 读当前时刻，set() 摆到某个时刻，snapshot() 是这一刻的全部输出
     （主光方向/颜色/强度、环境强度、曝光、窗光、室内灯系数），检查脚本与出图都用它 */
  mood: {
    hour: () => mood?.hour ?? null,
    set: (h) => mood?.setHour(h),
    label: () => mood?.label() ?? null,
    snapshot: () => mood?.snapshot ?? null,
    warnings: () => mood?.warnings ?? [],
  },
  reload: () => reloadScene(),
  editorApi: () => editorApi,
  stats: () => renderer.stats,
  drag: () => Boolean(drag),
  selected: () => selectedId,
  selRoot,
  selMat,
  slotMat,
  renderer,
  get actors() { return renderer.actors; },
  animationMeta: (id) => {
    const it = itemsById.get(id);
    return (it && renderer.describe().animations[it.asset]) ?? [];
  },
  animState: (id) => {
    const s = renderer.animations.find((a) => a.id === id);
    return s ? { speed: s.speed, time: s.time, clips: Object.fromEntries(
      s.clips.map((c) => [c.clip, { on: c.on, loop: c.loop, playing: c.playing }]),
    ) } : null;
  },
  /** 动画回归用：actor 里每个节点的局部矩阵快照，播放后应发生变化 */
  actorMatrices: (id) => {
    const root = renderer.actors.children.find((c) => c.name === `actor:${id}`);
    if (!root) return null;
    const out = [];
    root.traverse((o) => { if (o !== root) out.push(o.matrix.elements.slice()); });
    return out;
  },
  select: (id) => { setSelected(id); updateSelectionUi(); },
  /* 拖动回归用：拾取代理的 matrix 与 matrixWorld 是否同步。
     只写 matrix 不调 updateMatrixWorld 的话，射线会一直打在拖动前的位置。 */
  proxySync: (id) => {
    const p = proxies.get(id);
    if (!p) return null;
    return p.matrix.elements.every((v, i) => Math.abs(v - p.matrixWorld.elements[i]) < 1e-6);
  },
  proxyCenter: (id) => {
    const p = proxies.get(id);
    if (!p) return null;
    const m = new THREE.Matrix4().copy(p.matrixWorld);
    const c = new THREE.Vector3().setFromMatrixPosition(m);
    return [c.x, c.y, c.z];
  },
  /** 变换回归用：拾取代理的局部矩阵（库口径、列主序） */
  proxyMatrix: (id) => proxies.get(id)?.matrix.elements.slice() ?? null,
  hitAt: (x, y) => {
    const r = canvas.getBoundingClientRect();
    ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const h = raycaster.intersectObjects(pickables, false)[0];
    return h ? h.object.name : null;
  },
  /* 隔断门：当前角度 / 门板中心（场景坐标）。开合本身走动画通道，见 animPlay */
  door: () => ({ angle: door.angle }),
  /* 复制相机视角：view() 是按钮复制的那个对象，setView() 用它把画面摆回去 */
  view: () => currentView(),
  setView: (v) => applyView(v),
  slotFrame: () => ({
    visible: slotRoot.visible,
    slot: activeSlot,
    key: slotKey,
  }),
  card: () => ({
    visible: !cardEl.classList.contains('hide'),
    text: cardEl.textContent.replace(/\s+/g, ' ').trim(),
    pos: posEl?.textContent ?? null,
  }),
  frame: () => ({
    visible: selRoot.visible,
    w: lastBox?.w ?? 0, h: lastBox?.h ?? 0, x: lastBox?.x ?? 0, y: lastBox?.y ?? 0,
  }),
  frameSeg: () => renderer.stats.segments,
  setStats: (opts) => renderer.setStats(opts),
  setPipeline: (patch) => renderer.setPipeline(patch),
  describe: () => renderer.describe(),
  overlay: () => ({
    children: renderer.overlay.children.length,
    visible: selRoot.visible,
    drawCalls: renderer.stats.drawCalls,
    meshes: renderer.stats.meshes,
    rebuilds: renderer.stats.rebuilds,
  }),
  describe: () => renderer.describe(),
  quality: () => renderer.quality,
  /* 走这里 = 手工设定（检查脚本要钉死像素比，不能让自适应在中途改分辨率） */
  setQuality: (p) => { DPR.auto = false; return renderer.setQuality(p); },
  frameTimes: () => {
    const n = ftCount;
    const arr = Array.from(ftMs.subarray(0, n)).sort((a, b) => a - b);
    const at = (q) => (n ? arr[Math.min(n - 1, Math.round(q * (n - 1)))] : 0);
    return { samples: n, p50: at(0.5), p95: at(0.95), max: n ? arr[n - 1] : 0, lib: renderer.stats.frame };
  },
  /* HUD 那行"掉帧"的口径与自适应状态，检查脚本按它断言（UI 里看到的数就是这里出来的） */
  perf: () => ({
    budget: ftBudget(),
    drops: ftDrops(),
    samples: ftCount,
    dpr: DPR.value,
    auto: DPR.auto,
    buffer: renderer.stats.buffer,
  }),
  resetFrameTimes: () => ftReset(),
};
