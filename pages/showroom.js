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
import { createDust } from './dust.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { clone as cloneSkeleton } from 'three/addons/utils/SkeletonUtils.js';
import { HomeRenderer } from '3d-home-renderer';
import { createMood, moodAt } from './mood.js';
import { createLightGizmos, rotFromTarget } from './lights.js';
import { createLampEditor } from './lampedit.js';
import { applyStoredShape, createWoodTune } from './woodtune.js';

/* 木纹形状调参（临时）：必须在 new HomeRenderer 之前把面板存的值挂到 globalThis，
   库初始化材质 uniform 时读它。固化后连同 woodtune.js 一起删。 */
applyStoredShape();

const hud = document.getElementById('hud');
const canvas = document.getElementById('view');
/* no-store：场景文件是"仓库里的当前真相"，浏览器缓存一份旧的会造成
   "刷新后还是上一版材质、重选一次才对"这种假象（拉取/保存后尤其明显）。 */
const spec = await (await fetch('../scenes/showroom.json', { cache: 'no-store' })).json();
/* 落盘快照：复制视角时判断"场景有没有未保存的改动"（改了的话贴给我的机位也对不上） */
let specAtLoad = JSON.stringify(spec);
/* 观看设置单独一份文件（机位 / 渲染参数 / 时刻）。旧版把它们混在场景文件里，
   所以读不到时退回用 spec.env 里那几个字段当初始值 —— 旧仓库照样能开。 */
const savedView = await loadViewFile();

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

/* ── 墙体：轴对齐盒 + 洞口 + 可挖掉的面 ──────────────────────────
 *
 * 一面墙中间开了窗/门就**不要**拆成几个盒子：拆开会在洞口四周留下一圈背靠背
 * 贴合的面（两个盒子各一个面在同一平面上），透明材质下就是两层叠加。
 *
 * 为什么自写网格而不用 `ExtrudeGeometry`：`ExtrudeGeometry` 的盖面是 earcut 三角化的，
 * 挖不掉"大面上一条通高的矩形带"（切割线不会正好落在三角形边上，只能后处理筛三角形，
 * 而条带接触外轮廓边界时 earcut 不接受）。墙体所有面都是轴对齐矩形，
 * "矩形减矩形条带"按切割线切成网格单元、丢掉落在条带内的单元就够了。
 *
 * 坐标口径：几何**直接用场景坐标**（库把 Y-up 转 Z-up 是 `world = (gx, −gz, gy)`，
 * 所以这里要写成 gx = x、gy = z、gz = −y），item 的 pos 归零。
 * UV 天然是米制（矩形面的 UV 就是坐标），`uvMeters` 给 [1,1]，不再过 scaleUv。 */

const WALL_AXES = { x: 0, y: 1, z: 2 };

/** `wallQuad` 内部用的面内两轴（轴号升序）：ax=0 → (y,z)，ax=1 → (x,z)，ax=2 → (x,y) */
const quadAxes = (ax) => [ax === 0 ? 1 : 0, ax === 2 ? 1 : 2];

/** 墙体在世界里的轴对齐包围盒（场景坐标） */
function wallBox(d) {
  return { lo: d.lo.slice(), hi: d.hi.slice(), thin: WALL_AXES[d.thin] ?? 0 };
}

/**
 * 一个矩形面：轴 `ax` 固定在 `c`，另两轴取 [a0,a1] × [b0,b1]（顺序见 `quadAxes`）。
 * `skip` 是同平面上的矩形条带数组（[[u0,u1,v0,v1], ...]，与 a/b 同序），落在条带内的单元不生成。
 * UV = 该面在另两轴上的坐标（米），与 ExtrudeGeometry 的口径一致。
 */
function wallQuad(out, ax, c, sign, a0, a1, b0, b1, skip) {
  const [ua, va] = quadAxes(ax);
  /* 切割线：把条带边界并进坐标序列，单元中心落在条带内就丢 */
  const cuts = (lo, hi, which) => {
    const s = new Set([lo, hi]);
    for (const r of skip ?? []) {
      for (const v of [r[which * 2], r[which * 2 + 1]]) if (v > lo + 1e-9 && v < hi - 1e-9) s.add(v);
    }
    return [...s].sort((p, q) => p - q);
  };
  const us = cuts(a0, a1, 0), vs = cuts(b0, b1, 1);
  for (let i = 0; i + 1 < us.length; i++) {
    for (let j = 0; j + 1 < vs.length; j++) {
      const uc = (us[i] + us[i + 1]) / 2, vc = (vs[j] + vs[j + 1]) / 2;
      if ((skip ?? []).some((r) => uc > r[0] && uc < r[1] && vc > r[2] && vc < r[3])) continue;
      const p = (u, v) => { const q = [0, 0, 0]; q[ax] = c; q[ua] = u; q[va] = v; return q; };
      const q00 = p(us[i], vs[j]), q10 = p(us[i + 1], vs[j]);
      const q01 = p(us[i], vs[j + 1]), q11 = p(us[i + 1], vs[j + 1]);
      /* 绕向：法线 = sign × 轴向。u × v 的手性取决于 (ua, va, ax) 是不是循环排列：
         ax=0 → (y,z) 循环 → 正；ax=1 → (x,z) 反循环 → 负；ax=2 → (x,y) 循环 → 正。
         所以 ccw 顺序给出的是 +axis（ax≠1）或 −axis（ax=1）。 */
      const ccw = (sign > 0) === (ax !== 1);
      const tris = ccw ? [q00, q10, q11, q00, q11, q01] : [q00, q11, q10, q00, q01, q11];
      for (const q of tris) out.push({ p: q, n: [0, 0, 0], uv: [q[ua], q[va]] });
      for (let k = 0; k < 6; k++) out[out.length - 1 - k].n[ax] = sign;
    }
  }
}

/**
 * 生成一面墙的几何。
 * @param d      形状定义（lo / hi / thin / holes）
 * @param cuts   要挖掉的区域：{ 面: [[u0,u1,v0,v1], ...] }，键是 `'+x' '-x' '+y' '-y' '+z' '-z'`
 * @param drops  整个不生成的面：Set，内容同 cuts 的键
 */
function makeWall(d, cuts = {}, drops = new Set()) {
  const { lo, hi, thin } = wallBox(d);
  const out = [];
  /* 6 个外表面。洞口在厚度轴的两个大面上要挖掉 —— 洞口矩形本来就定义在
     垂直于 thin 的平面里，而 `quadAxes(thin)` 正是这两个轴，可以直接当 skip 用。 */
  for (const ax of [0, 1, 2]) {
    for (const sign of [1, -1]) {
      const key = `${sign > 0 ? '+' : '-'}${'xyz'[ax]}`;
      if (drops.has(key)) continue;
      const c = sign > 0 ? hi[ax] : lo[ax];
      const [ua, va] = quadAxes(ax);
      const skip = ax === thin ? [...(cuts[key] ?? []), ...(d.holes ?? [])] : cuts[key];
      wallQuad(out, ax, c, sign, lo[ua], hi[ua], lo[va], hi[va], skip);
    }
  }
  /* 洞口四壁：法线朝向洞内（把洞口围出一个"井"）。
     每条壁的平面轴是洞口平面的某一轴，另两轴由 `quadAxes` 决定 ——
     必须按它的顺序取值，否则 thin 不是 y 时 x/y 会传反（面直接横到墙外）。 */
  const [hu, hv] = quadAxes(thin);      // 洞口定义所在的两个轴
  for (const [h0, h1, h2, h3] of d.holes ?? []) {
    const range = (axis) => (axis === thin ? [lo[thin], hi[thin]]
      : axis === hu ? [h0, h1] : [h2, h3]);
    for (const [c, sign] of [[h0, 1], [h1, -1]]) {        // 洞口的两条 u 边
      const [qa, qb] = quadAxes(hu);
      wallQuad(out, hu, c, sign, ...range(qa), ...range(qb));
    }
    for (const [c, sign] of [[h2, 1], [h3, -1]]) {        // 洞口的两条 v 边
      const [qa, qb] = quadAxes(hv);
      wallQuad(out, hv, c, sign, ...range(qa), ...range(qb));
    }
  }
  const pos = new Float32Array(out.length * 3);
  const nor = new Float32Array(out.length * 3);
  const uv = new Float32Array(out.length * 2);
  out.forEach((v, i) => {
    /* 库换轴：world = (gx, −gz, gy) */
    pos[i * 3] = v.p[0]; pos[i * 3 + 1] = v.p[2]; pos[i * 3 + 2] = -v.p[1];
    nor[i * 3] = v.n[0]; nor[i * 3 + 1] = v.n[2]; nor[i * 3 + 2] = -v.n[1];
    uv[i * 2] = v.uv[0]; uv[i * 2 + 1] = v.uv[1];
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}

/** 墙体洞口在世界坐标里的矩形（沿厚度轴展开成完整厚度） */
function wallHoles(d) {
  const { lo, hi, thin } = wallBox(d);
  const ua = thin === 0 ? 1 : 0, va = thin === 2 ? 1 : 2;
  return (d.holes ?? []).map(([u0, u1, v0, v1]) => ({ ua, va, u0, u1, v0, v1, t0: lo[thin], t1: hi[thin] }));
}

/* ── 墙 × 墙的贴合面分析 ───────────────────────────────────────
 *
 * 两面墙各有一个面落在同一平面上、法线相反（背靠背）、贴合区域非空时，
 * 这块区域在两个材质都双面渲染时是**两层半透明叠加**。
 *
 * 处理规则：
 *   · 小面（大面上一块局部）整个不生成，大面挖掉重叠的那一块
 *   · 两面等大（互相完全落在对方内）→ 两个面都不生成
 *
 * 判据必须带"法线相反"：同向共面是**拼接**（两块地板的顶面首尾相接），
 * 挖掉任何一块都会露洞。只有背靠背才跳。
 *
 * 挖大面之后那个位置没有任何面了，视线会穿进墙体内部、撞上对面的面。
 * 所以只在两边材质都是双面时才用挖过的几何 —— 单面材质下背面被剔除，墙会被看穿。 */
const WALL_EPS = 1e-6;

/** 两个墙体在世界里的贴合面列表：`[{ a, b, ax, c, rect }]`，rect = [u0,u1,v0,v1]（另两轴） */
function wallContacts(walls) {
  const out = [];
  const ids = Object.keys(walls);
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const A = wallBox(walls[ids[i]]), B = wallBox(walls[ids[j]]);
      for (const ax of [0, 1, 2]) {
        /* A 的 +ax 面 贴着 B 的 −ax 面，或者反过来 */
        const pairs = [[A.hi[ax], B.lo[ax], 1, -1], [A.lo[ax], B.hi[ax], -1, 1]];
        for (const [c, c2, sa, sb] of pairs) {
          if (Math.abs(c - c2) > WALL_EPS) continue;
          const ua = ax === 0 ? 1 : 0, va = ax === 2 ? 1 : 2;
          const u0 = Math.max(A.lo[ua], B.lo[ua]), u1 = Math.min(A.hi[ua], B.hi[ua]);
          const v0 = Math.max(A.lo[va], B.lo[va]), v1 = Math.min(A.hi[va], B.hi[va]);
          if (u1 - u0 <= WALL_EPS || v1 - v0 <= WALL_EPS) continue;   // 只共享一条棱，不是贴合
          out.push({ a: ids[i], b: ids[j], ax, c, sa, sb, ua, va, rect: [u0, u1, v0, v1] });
        }
      }
    }
  }
  return out;
}

/** 贴合区域是否等于 A 的那个整个面（差值在容差内） */
function coversWholeFace(box, ua, va, rect) {
  return Math.abs(rect[0] - box.lo[ua]) < WALL_EPS && Math.abs(rect[1] - box.hi[ua]) < WALL_EPS
    && Math.abs(rect[2] - box.lo[va]) < WALL_EPS && Math.abs(rect[3] - box.hi[va]) < WALL_EPS;
}

/**
 * 要挖的矩形条带 = 贴合矩形 **减去** 洞口。
 * 洞口里本来就没有面，再挖一次是空操作；而且洞口四壁在洞口边界上，
 * 挖掉贴合区里紧邻洞口的条带时，边界不能越过洞口边缘。
 * 一个矩形减若干矩形按"u 方向切片"处理：把贴合矩形按洞口的 u 边界切开，
 * 每一段再按 v 边界切，只留下真正在洞口外的那些块。
 */
function cutRectsMinusHoles(d, ua, va, rect) {
  const holes = wallHoles(d).filter((h) => h.ua === ua && h.va === va);
  let pieces = [rect];
  for (const h of holes) {
    const next = [];
    for (const [u0, u1, v0, v1] of pieces) {
      const hu0 = Math.max(u0, h.u0), hu1 = Math.min(u1, h.u1);
      const hv0 = Math.max(v0, h.v0), hv1 = Math.min(v1, h.v1);
      if (hu1 - hu0 <= WALL_EPS || hv1 - hv0 <= WALL_EPS) { next.push([u0, u1, v0, v1]); continue; }
      /* 洞口的 u 范围外侧：整段保留 */
      if (hu0 - u0 > WALL_EPS) next.push([u0, hu0, v0, v1]);
      if (u1 - hu1 > WALL_EPS) next.push([hu1, u1, v0, v1]);
      /* 洞口的 u 范围内：v 方向上下两段保留 */
      if (hv0 - v0 > WALL_EPS) next.push([hu0, hu1, v0, hv0]);
      if (v1 - hv1 > WALL_EPS) next.push([hu0, hu1, hv1, v1]);
    }
    pieces = next;
  }
  return pieces;
}

/**
 * 给每面墙算出两套"挖法"：
 *   full —— 不挖（单面材质用，任何时候都不漏）
 *   cut  —— 按贴合关系挖（两边都双面时用）
 * 返回 `{ id: { full, cut } }`，cut 为 null 表示这面墙没有贴合面，两套一样。
 */
function buildWallGeometries(walls) {
  const contacts = wallContacts(walls);
  const cuts = {}, drops = {};
  for (const id of Object.keys(walls)) { cuts[id] = {}; drops[id] = new Set(); }
  for (const k of contacts) {
    const boxA = wallBox(walls[k.a]), boxB = wallBox(walls[k.b]);
    const keyA = `${k.sa > 0 ? '+' : '-'}${'xyz'[k.ax]}`, keyB = `${k.sb > 0 ? '+' : '-'}${'xyz'[k.ax]}`;
    const wholeA = coversWholeFace(boxA, k.ua, k.va, k.rect);
    const wholeB = coversWholeFace(boxB, k.ua, k.va, k.rect);
    if (wholeA) drops[k.a].add(keyA);
    else (cuts[k.a][keyA] ??= []).push(...cutRectsMinusHoles(walls[k.a], k.ua, k.va, k.rect));
    if (wholeB) drops[k.b].add(keyB);
    else (cuts[k.b][keyB] ??= []).push(...cutRectsMinusHoles(walls[k.b], k.ua, k.va, k.rect));
  }
  const out = {};
  for (const [id, d] of Object.entries(walls)) {
    const full = makeWall(d);
    const touched = drops[id].size > 0 || Object.keys(cuts[id]).length > 0;
    out[id] = { full, cut: touched ? makeWall(d, cuts[id], drops[id]) : null, contacts: contacts.filter((k) => k.a === id || k.b === id) };
  }
  return out;
}

function makeShape(d) {
  let g;
  /* 场景尺寸 (w,h,d)：x=宽、y=进深、z=高；库几何是 Y-up，要换成 (w,d,h) */
  if (d.type === 'plane') g = new THREE.PlaneGeometry(d.w, d.h);
  else if (d.type === 'sphere') g = new THREE.SphereGeometry(d.r ?? 0.05, 20, 14);
  /* 墙体不在这里生成：它要按"相邻墙体"决定挖哪一面，见 buildFromSpec 里的 wallGeo */
  else if (d.type === 'wall') return null;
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

/* ── 坐标：库的世界就是场景坐标（Z-up）──────────────────────────────
   库内部一律 Z-up（XY 是地面、Z 是高度），和场景文件同一套坐标 —— 转换层整体消失，
   矩阵 / 灯位 / 雾盒 / 相机 / 拾取全部直接用场景坐标。

   唯一还要乘一次修正的是**资产几何**：GLB 是 glTF 规范写死的 Y-up，程序化几何的
   高度也在 y，示例统一声明 `up:'y'`，由库自己转进 Z-up 世界（绕 X +90°）。
   库外的代理盒与 actors 节点树是同一批几何，得乘同一个修正才能和库的 mesh 重合。 */
const ASSET_Y_TO_Z = new THREE.Matrix4().makeRotationX(Math.PI / 2);

/** 场景项 → 世界矩阵（列主序）。pos / rot（欧拉 XYZ，度）/ scale 都在场景坐标里 */
function matrixOf(p) {
  const t = new THREE.Vector3(...(p.pos ?? [0, 0, 0]));
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(
    ...(p.rot ?? [0, 0, 0]).map((v) => v * Math.PI / 180), 'XYZ'));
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

/**
 * 没有 UV 的 GLB 补一套 UV：按顶点法线做**盒式投影**，单位是米。
 *
 * 为什么不能填 0（原来那版就是填 0）：程序化基底的纹样全部按 `uv × uvMeters` 取样，
 * 所有顶点 UV 都是 (0,0) 时整个面取到的是同一个点 —— 换什么材质都是纯色，
 * 贴图也一样（永远采样那张图的同一个 texel）。而"Blender 里没展 UV 直接导出"
 * 是很常见的情况（当前场景的 wardrobe-100 就是这样，只有 POSITION/NORMAL）。
 *
 * 米制口径与 `makeShape` 一致：写进去的 uv 满足 `uv × uvMeters = 米`，
 * 所以一块料在柜子上和在茶几上一样大。法线选主轴（|x|/|y|/|z| 谁大用谁），
 * 其余两轴直接拿位置当 UV —— 盒子类家具没有拉伸，斜面上会有轻微接缝，
 * 但没有 UV 的时候这是唯一不需要展 UV 的通用解。
 */
function boxUv(g, uvMeters) {
  const pos = g.getAttribute('position');
  const nrm = g.getAttribute('normal');
  const uv = new Float32Array(pos.count * 2);
  const [mx, my] = uvMeters;
  for (let i = 0; i < pos.count; i++) {
    const ax = Math.abs(nrm.getX(i)), ay = Math.abs(nrm.getY(i)), az = Math.abs(nrm.getZ(i));
    let u, v;
    if (ax >= ay && ax >= az) { u = pos.getZ(i); v = pos.getY(i); }
    else if (ay >= az) { u = pos.getX(i); v = pos.getZ(i); }
    else { u = pos.getX(i); v = pos.getY(i); }
    uv[i * 2] = u / mx;
    uv[i * 2 + 1] = v / my;
  }
  return new THREE.BufferAttribute(uv, 2);
}

/**
 * 这一段动画到底能不能让东西动起来。
 *
 * Sketchfab 导出的资产常带一段"什么都没动"的 Take：单通道、单关键帧，时间轴只有一个点。
 * 留着它是有代价的 —— 有 clip 就走 actors 节点树渲染（见下面 hierarchy 的注释），
 * 而节点树用的是 GLB 原始 three 材质，面板里的槽位材质永远不生效。
 * 判定用"有没有第二个关键时刻"：不会动的片段当没有。
 */
const canAnimate = (clip) => clip.tracks.some((t) => t.times.length > 1);

/**
 * 把 KHR_materials_pbrSpecularGlossiness 补成金属-粗糙度。
 *
 * 这个扩展 Khronos 已归档，three 从 r155 起不再解析：GLTFLoader 会静默跳过它，
 * 留下一个"基色纯白 + metalness 1 + 没有贴图"的默认材质，画面上就是一块白模
 * （控制台只有一句 `Unknown extension "KHR_materials_pbrSpecularGlossiness"`）。
 * 文件本身并不缺贴图 —— diffuse 图还在 GLB 里，只是没人去取。
 *
 * 这里用 loader 自己的 parser（json + associations）把 diffuse 贴图与光泽度捞回来，
 * 在遍历 asset 之前写进那三个材质，后面 fileMats 的读取逻辑不用动。
 *
 * ponytail: 只取 diffuse 与 glossiness；彩色 specular（真金属）会被当成介质，
 * 金属件偏哑。要精确转换就在导出侧换成 metallic-roughness。
 */
async function recoverSpecGloss(gltf) {
  const parser = gltf.parser;
  const defs = parser?.json?.materials ?? [];
  const KEY = 'KHR_materials_pbrSpecularGlossiness';
  if (!defs.some((d) => d.extensions?.[KEY])) return 0;

  const targets = [];
  gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
    for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
      if (!m) continue;
      const i = parser.associations.get(m)?.materials;
      const ext = typeof i === 'number' ? defs[i]?.extensions?.[KEY] : null;
      if (ext) targets.push([m, ext]);
    }
  });

  for (const [m, ext] of targets) {
    const [r, g, b] = ext.diffuseFactor ?? [1, 1, 1];
    m.color.setRGB(r, g, b);
    /* 白 specular 是介质高光；当金属处理会让整件发灰。只有彩色 specular 才算金属 */
    const spec = ext.specularFactor ?? [1, 1, 1];
    const colored = Math.abs(spec[0] - spec[1]) > 0.02 || Math.abs(spec[1] - spec[2]) > 0.02;
    m.metalness = colored ? Math.max(...spec) : 0;
    m.roughness = 1 - (typeof ext.glossinessFactor === 'number' ? ext.glossinessFactor : 1);
    if (ext.diffuseTexture) m.map = await parser.getDependency('texture', ext.diffuseTexture.index);
  }
  console.info(`[glb] ${targets.length} 个材质用了已归档的 specular-glossiness，已按 diffuse 转换`);
  return targets.length;
}

async function loadGlb(desc, texId) {
  /* 自己 fetch 再 parse：要拿字节数做进度（见 fetchGlb 的注释）。
     loader.parseAsync 与 loadAsync 返回同一种对象，后面完全不变。 */
  const gltf = await fetchGlb(desc);
  gltf.scene.updateMatrixWorld(true);
  await recoverSpecGloss(gltf);

  /* 不会动的片段先摘掉：它决定这件走哪条渲染路径（见返回值的 hierarchy） */
  const clips = gltf.animations.filter(canAnimate);

  /* 轨道绑定用 node.name，没名字就用 node.uuid（见 GLTFLoader._createAnimationTracks）。
     clone() 会换 uuid，所以没名字的节点先补一个稳定名字，并同步改轨道名 ——
     否则播放时 PropertyBinding 找不到目标，画面一动不动。 */
  if (clips.length) {
    const renamed = new Map();
    let nodeNo = 0;
    gltf.scene.traverse((o) => {
      if (o.name) return;
      const name = `h3d_node_${nodeNo++}`;
      renamed.set(o.uuid, name);
      o.name = name;
    });
    for (const clip of clips) {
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
  /* 没有 UV 的网格数：下面要按位置补一套米制投影，顺便报一行（见 boxUv） */
  let noUv = 0;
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
      g.setAttribute('uv', boxUv(g, desc.uvMeters ?? [1, 1]));
      noUv += 1;
    }
    parts.push(g);
  });
  if (noUv) {
    console.info(`[glb] ${desc.file}: ${noUv} 个网格没有 UV，已按位置生成米制盒式投影`);
  }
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
    /* 资产自带哪套 uv。GLB 里的 uv 是美术给文件贴图的摊平图（atlas 岛、任意尺度与朝向），
       内建材质用它铺木纹毫无意义 —— 同一块"1.6×0.4m 橡木"在柜门上和在茶几上会变成
       两种大小。声明 'box' 之后库按顶点位置做米制盒式投影（写进 uv1），只给内建材质用；
       文件贴图照旧走资产自己的 uv。 */
    uv: 'box',
    up: desc.up ?? 'y',
    fileMats,
    /* 动画片段：这一段是**资产级**元数据，来自 GLB 的 animations[]。
       three 给的是 AnimationClip[]，名字可能是空的，也可能带奇怪字符
       （示例的 ceiling_fan_free 里就有 `3|PlaneAction`）—— 所以对外用下标做稳定 key，
       名字只拿来显示。 */
    animations: clips.map((clip, i) => ({
      key: String(i),
      name: clip.name || `animation_${i}`,
      duration: clip.duration,
      tracks: clip.tracks.length,
    })),
    /* 有动画就保留节点树：合并后的 geometry 已经拍平，AnimationClip 的轨道目标
       （节点 TRS / morph）在里面找不到对应物。带动画的物件改由 actors 挂载点渲染。 */
    hierarchy: clips.length ? {
      scene: gltf.scene,
      clips,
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
/** 墙体几何：`{ id: { full, cut, contacts } }`，装配时由 buildWallGeometries 填。
 *  cut 是"按贴合关系挖掉重叠面"的那一份，只有两边材质都双面时才换上。 */
let wallGeos = {};
/** 装配完成后由界面层接一段（清选中、清缓存）；装配本身不认识 UI */
let onSceneReloaded = null;
/** 环境时间（太阳/月亮）。底部才建，装配回调里用可选链 —— 初始装配早于它 */
let mood = null;
let lampEditor = null;
/** 场景装配好了没有：灯还没建出来之前 setLights 只会刷警告 */
let lampsReady = false;

/* ── 动画（B 方案：调用者给节点树，库管时间轴）────────────────────────
 * 调用者只负责 clone 带动画 GLB 的节点树、挂到 renderer.actors，并把每件的 root
 * 通过 IRItem.animationRoot 交给库。mixer、播放状态、逐帧推进全在库里：
 *   renderer.setAnimations([...]) 改状态，renderer.render(dt) 推进，
 *   renderer.describe().animations 给 UI 列片段，renderer.animations 读回状态。
 * 场景 JSON 只存 { clip, on, loop } 这类引用，不采样矩阵。 */
/* 浮尘挂在 actors 上，但它不是场景内容：换场景不该把它连人带材质一起释放掉。
   名字在这里写死一次，清 actors 时跳过它。 */
const PERSISTENT_ACTOR = new Set(['h3d-dust']);

/** 换场景前清掉 actors：几何/材质由调用者释放，贴图归库（随 setScene 释放） */
function clearActors() {
  const geos = new Set();
  const mats = new Set();
  for (const child of [...renderer.actors.children]) {
    if (PERSISTENT_ACTOR.has(child.name)) continue;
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
    /* bounds 是**资产坐标**（Y-up）。库按 `up:'y'` 把同一份几何转进 Z-up 世界，
       代理盒也得转 —— 否则代理和库里的 mesh 差 90°，点在墙上的其实是天花板。
       转的是几何而不是矩阵：矩阵要留给 item.matrix（场景坐标），分解出来才是
       面板要的那套 pos / rot / scale。 */
    g.applyMatrix4(ASSET_Y_TO_Z);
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
  /* 合页在哪根门框上（场景 y）：**负数** = 靠 −y 那根立柱。
     写成正数的话，门板从 +0.40 再往 +y 铺 0.79m，整个门板落到洞外 0.8m，
     正好卡进隔断里 —— 看起来就是"门穿墙了"。 */
  const innerY = -(halfW - DOOR_FW);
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

/* ── 绑定光源：物件内部的光源（调用者层的概念，库不知道）────────────
 *
 * `spec.items[].light` 是嵌在物件里的光源：它没有绝对位置，只有一个**相对物件自己**的
 * 位置与朝向。装配时展平成库要的扁平 `lights.slots`，运行时物件一动就重算一次发回去。
 *
 * 为什么嵌套在物件里（而不是给灯加 `attach: itemId` 反向引用）：
 *   · 「台灯没有灯罩发光」在家装里是荒唐的，删掉灯具模型，光就该一起消失；
 *   · 一处真相：相对偏移写在父物件上，不会出现「灯存绝对位置、obj 存位置」两份。
 *
 * 为什么装配时还是扁平的（而不是 three 父子节点）：
 *   进了实例组的物件**不是独立 Mesh**，只是 InstancedMesh 里的一条实例，
 *   没有节点可挂灯。世界位姿只能自己算：`item.matrix × 相对偏移`。
 */

/** 灯型的中文名。光源编辑器自己有一份（它在另一个模块），这里给物件卡片用 */
const LIGHT_TYPE_NAMES = { point: '点光', spot: '聚光', area: '面光', sun: '太阳', hemi: '半球光' };

/** 绑定灯在扁平槽位表里的 id：`lamp:<物件 id>`。稳定 —— 物件 id 变了光也就该重绑 */
const boundLampId = (itemId) => `lamp:${itemId}`;

/** 物件条目上那条光源（没有就是 null） */
const boundLightOf = (item) => (item && item.light && typeof item.light === 'object' ? item.light : null);

/**
 * 绑定灯的**相对偏移 → 世界位姿**。
 *
 * 输入是物件自己的世界矩阵（场景坐标，Z-up）和光源的相对量：
 *   · `pos`：相对物件自身坐标系（米）。用户填 [0,0,0.3] 就是"物件自己上方 30cm"，
 *   · `rot`：相对朝向（弧度）。spot = [rx,ry]，area = [rx,ry,rz]。
 *
 * 返回库口径的绝对值 —— `setLights` 与 IR 认的就是这一套，不需要第二套转换。
 * 注意**不乘 `ASSET_Y_TO_Z`**：相对量是用户对着画面填的，画面已经是 Z-up；
 * 资产换轴只影响几何本身，不该把用户填的偏移再转一次。
 */
function boundLightWorld(itemMatrix, light) {
  const m = new THREE.Matrix4().fromArray(itemMatrix);
  const pos = new THREE.Vector3(...(light.pos ?? [0, 0, 0])).applyMatrix4(m);
  /* 朝向：相对旋转与物件自身旋转复合。物件转了，灯的朝向跟着转 —— 这是"绑定"的核心语义 */
  /* 三项**补齐**再交给 Euler：聚光的 rot 只有 [rx, ry] 两项，直接展开的话
     第三个实参是字符串 `'YXZ'`（被当成 z 角度），quaternion 立刻变成 NaN ——
     表现就是"改了相对位置，整组光源线框消失"。 */
  const rel = [0, 1, 2].map((i) => light.rot?.[i] ?? 0);
  const lq = new THREE.Quaternion().setFromEuler(new THREE.Euler(rel[0], rel[1], rel[2], 'YXZ'));
  const wq = new THREE.Quaternion().setFromRotationMatrix(m).multiply(lq);
  /* 库的角口径：spot/area 都是欧拉 YXZ 的三轴弧度（spot 只用前两轴） */
  const e = new THREE.Euler().setFromQuaternion(wq, 'YXZ');
  return {
    pos: [pos.x, pos.y, pos.z],
    rot: [e.x, e.y, e.z],
  };
}

/**
 * 把场景文件展平成库要的扁平槽位表，并给每个槽位一个稳定 id。
 *
 * 顺序**定死**：先所有自由灯（`spec.lights.slots`，原下标不动），
 * 再按 `spec.items` 的顺序追加每件的绑定灯。这样：
 *   · 老场景（没有绑定灯）的槽位下标与以前完全一致，零迁移；
 *   · 展平结果只由"场景文件里的顺序"决定，不用对象 key 遍历，可复现。
 *
 * 顺带把绑定灯的世界位姿算好写进槽位 —— 库只认绝对值。
 */
function flattenLights() {
  const slots = (spec.lights?.slots ?? []).map((s) => (s ? { ...s } : null));
  for (const it of spec.items) {
    const b = boundLightOf(it);
    if (!b) continue;
    const w = boundLightWorld(matrixOf(it), b);
    const { pos: _relPos, rot: _relRot, ...rest } = b;
    slots.push({
      ...rest,
      id: boundLampId(it.id),
      pos: w.pos,
      ...(rest.type === 'spot' ? { rot: [w.rot[0], w.rot[1]] }
        : rest.type === 'area' ? { rot: w.rot } : {}),
    });
  }
  return slots;
}

/**
 * 扁平槽位表 → **场景文件里那个活对象**。
 *
 * 全页只有这一份映射：`lampedit` 读它、`syncSpec` 写它、gizmo 与增删查它。
 * 如果每个地方自己算一遍「第几个是绑定灯」，四处口径迟早对不上。
 *
 * 返回项：
 *   · `slot`  扁平下标（库的槽位号）
 *   · `id`    稳定 id（绑定灯是 `lamp:<物件 id>`，自由灯用它自己写的 id 或 null）
 *   · `spec`  场景文件里的对象，**可直接改**（自由灯是 `lights.slots[i]`，
 *             绑定灯是 `items[j].light`）
 *   · `owner` 宿主物件条目；自由灯是 null
 */
function flatLightRefs() {
  const out = [];
  (spec.lights?.slots ?? []).forEach((s, i) => {
    if (!s) return;
    out.push({ slot: i, id: s.id ?? null, spec: s, owner: null });
  });
  const base = (spec.lights?.slots ?? []).length;
  let n = base;
  for (const it of spec.items) {
    if (!boundLightOf(it)) continue;
    out.push({ slot: n, id: boundLampId(it.id), spec: it.light, owner: it });
    n++;
  }
  return out;
}

/** 扁平下标 → 那一项（找不到 null）。增删灯、换型、编辑器回填都走它 */
const flatLightAt = (slot) => flatLightRefs().find((r) => r.slot === slot) ?? null;

/** 按物件 id 找它的绑定灯那一项 */
const boundLightRef = (itemId) => flatLightRefs().find((r) => r.owner?.id === itemId) ?? null;

/* ── 绑定灯跟随：物件一动，光跟着动 ────────────────────────────────
 *
 * 为什么用"每帧比对矩阵"而不是在拖动的 pointermove 里挂钩子：
 * 物件会动的路径有六条 —— 视口拖动、面板输入、输入框内拖动、重置、动画 clip、
 * 门的开合。每条都插一次必然漏掉一两条（漏掉的表现是"拖完光还停在原地"）。
 * 矩阵比对只有一处，且 diff 为空时不发补丁，静止场景零开销。
 */
/** 上一帧每个绑定物件算过的世界矩阵（JSON 字符串）。key = 物件 id */
const boundMatSeen = new Map();

/**
 * 这物件要发的补丁：把它的绑定灯推到当前位置。`w` 是算出来的世界位姿。
 *
 * 两个寻址键都给：**id 是主张**（`lamp:<物件 id>`），slot 只是顺带 ——
 * 场景里插一件物件，slot 会整体漂，id 不会。
 */
function boundLightPatch(itemId, slot, type, w) {
  const patch = { id: boundLampId(itemId), slot, pos: w.pos };
  if (type === 'spot') patch.rot = [w.rot[0], w.rot[1]];
  else if (type === 'area') patch.rot = w.rot;
  return patch;
}

/**
 * 同步所有绑定灯。返回发了几个补丁（0 = 这一帧什么都没动）。
 *
 * 逐灯用 id 寻址：场景里插一件物件会让下标漂移，id 才是"这盏灯"。
 */
function syncBoundLights() {
  if (!lampsReady) return 0;
  const patches = [];
  for (const it of spec.items) {
    const b = boundLightOf(it);
    if (!b) continue;
    const proxy = proxies.get(it.id);
    if (!proxy) continue;
    /* 代理矩阵就是世界矩阵（含拖动、面板输入、重置的结果） */
    const key = proxy.matrix.toArray().join(',');
    if (boundMatSeen.get(it.id) === key) continue;
    boundMatSeen.set(it.id, key);
    const slot = flatLightRefs().find((r) => r.owner?.id === it.id)?.slot;
    if (slot == null) continue;
    patches.push(boundLightPatch(it.id, slot, b.type, boundLightWorld(proxy.matrix.toArray(), b)));
  }
  if (!patches.length) return 0;
  const w = renderer.setLights({ slots: patches });
  if (w.length) warnings.push(...w);
  /* 辅助线也得跟着走，否则框还停在旧位置 */
  for (const p of patches) lightGizmos.updateSlot(p.slot, p);
  return patches.length;
}

/**
 * 装配完成后重建基线：把当前矩阵记成"已同步"。
 *
 * 直接 clear 会在下一帧把所有绑定灯重推一遍（`setScene` 刚按同一套矩阵算好，
 * 白推一次还会顺手把 shadowDirty 置位）。所以这里**播种**而不是清空：
 * 让第一帧的 diff 就是空的。
 */
function resetBoundBaseline() {
  boundMatSeen.clear();
  for (const it of spec.items) {
    if (!boundLightOf(it)) continue;
    const proxy = proxies.get(it.id);
    if (proxy) boundMatSeen.set(it.id, proxy.matrix.toArray().join(','));
  }
}

/**
 * 光源实体要画的槽位（**库坐标**）。
 *
 * 太阳/月亮/半球光不参与：它们没有位置，只有一个方向，画出来是个假点。
 * 位置/朝向/尺寸优先取 `describe().lights` 的当前值（编辑器改完立刻画对），
 * 场景文件里的 `lights.slots` 只用来兜底老数据和拿颜色。
 */
function lightGizmoEntries() {
  const slots = ir.lights?.slots ?? [];
  const live = new Map((renderer.describe?.().lights ?? []).map((l) => [l.slot, l]));
  const dbg = new Map((renderer.lightsDebug ?? []).map((l) => [l.slot, l]));
  const out = [];
  for (let slot = 0; slot < slots.length; slot++) {
    const sl = slots[slot];
    if (!sl) continue;
    if (sl.type !== 'point' && sl.type !== 'spot' && sl.type !== 'area') continue;
    const d = live.get(slot);
    const v = d?.value ?? {};
    /* 库的世界就是场景坐标，describe 里的 pos / rot / size 原样可用 */
    const pos = v.pos ?? dbg.get(slot)?.position ?? sl.pos ?? null;
    if (!pos) continue;
    const e = {
      slot,
      type: sl.type,
      color: sl.color ?? '#ffffff',
      intensity: dbg.get(slot)?.intensity ?? sl.intensity ?? 1,
      pos,
      /* 库的口径就是 three 的口径：锥角是**弧度** */
      angleDeg: ((v.angle ?? sl.angle ?? Math.PI / 6) * 180) / Math.PI,
      distance: v.distance ?? sl.distance ?? 0,
      size: v.size ?? sl.size ?? undefined,
    };
    if (sl.type === 'spot') {
      /* 新场景只有 rot；老场景留下 target 就换算成同一套 XY 角度 */
      e.rot = v.rot ?? (sl.rot ? sl.rot.slice(0, 2) : rotFromTarget(pos, sl.target));
    } else if (sl.type === 'area') {
      e.rot = v.rot ?? (sl.rot ? sl.rot : (() => {
        if (!sl.matrix) return [0, 0, 0];
        const m = new THREE.Matrix4().fromArray(sl.matrix);
        const q = new THREE.Quaternion().setFromRotationMatrix(m);
        const eu = new THREE.Euler().setFromQuaternion(q, 'YXZ');
        return [eu.x, eu.y, eu.z];
      })());
    }
    out.push(e);
  }
  return out;
}

/** 场景换了就重建光源实体（和 proxies 一样，属于"场景的一份呈现"） */
function syncLightGizmos() {
  lightGizmos.sync(lightGizmoEntries());
}

/**
 * 按当前材质决定每面墙用哪份几何：与某个邻居贴合、且**两边都是双面**时换挖过的那份。
 *
 * 为什么两边都要双面：挖掉之后那个位置没有任何面，视线会穿进墙体内部撞上对面的面。
 * 单面材质下背面被剔除，墙就被看穿了。双面才安全（看到的是墙外侧的里子，颜色一样）。
 *
 * 换材质走 `patch({op:'materials'})`，不重建 mesh，所以这里直接改 `mesh.geometry`。
 * 装配后、每次换材质后都要调一次。
 */
function syncWallGeometry() {
  const root = renderer.actors?.parent;
  if (!root) return;
  const meshOf = (id) => {
    let m = null;
    root.traverse((o) => { if (!m && o.isMesh && o.name === id) m = o; });
    return m;
  };
  const doubleSided = (id) => {
    const m = meshOf(id);
    const mat = m && (Array.isArray(m.material) ? m.material[0] : m.material);
    return Boolean(mat && mat.side === THREE.DoubleSide);
  };
  for (const [id, g] of Object.entries(wallGeos)) {
    if (!g.cut) continue;
    const mesh = meshOf(id);
    if (!mesh) continue;
    const want = doubleSided(id) && g.contacts.some((k) => doubleSided(k.a === id ? k.b : k.a));
    const next = want ? g.cut : g.full;
    if (mesh.geometry !== next) mesh.geometry = next;
  }
}

/**
 * 固定布光：把灯按**场景文件里写的值**原样推回，关掉时刻曲线。
 *
 * 为什么需要它：mood 会按时刻重算太阳颜色/强度（16 点是一盏暖橙的落日），
 * 而参考场景 legacy/scene.html 用的是场景文件那套冷白太阳。两边色温差这么远，
 * 同一块蜜色橡木当然不像同一种料。关掉"跟随时间"就回到场景文件，和参考场景一致。
 */
function restoreSceneLights() {
  /* 走展平后的表：绑定灯的位置是算出来的，不是场景文件里那个相对值 */
  const slots = flattenLights().flatMap((s, slot) => (s ? [{
    slot,
    intensity: s.intensity ?? 0,
    ...(s.color ? { color: s.color } : {}),
    ...(s.dir ? { dir: s.dir } : {}),
    /* 展平结果已经是库口径（米 / Z-up），不需要再转一次 */
    ...(s.pos ? { pos: s.pos } : {}),
    ...(s.target ? { target: s.target } : {}),
    ...(typeof s.angle === 'number' ? { angle: s.angle } : {}),
    ...(typeof s.distance === 'number' ? { distance: s.distance } : {}),
    ...(typeof s.penumbra === 'number' ? { penumbra: s.penumbra } : {}),
  }] : []));
  const w = renderer.setLights({ slots });
  if (w.length) warnings.push(...w);
  renderer.setRender({
    environmentIntensity: spec.env?.intensity ?? 1,
    exposure: spec.env?.exposure ?? 0.93,
  });
  /* 曲线这时也不能参与，否则灯还是被时刻倍率乘着 */
  lampEditor?.setCurvesEnabled(false);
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
  /* 墙体要**一起**算：挖哪一面取决于相邻墙体，所以先收集全部定义再分析 */
  const wallShapes = Object.fromEntries(
    Object.entries(spec.shapes).filter(([, d]) => d.type === 'wall'));
  wallGeos = buildWallGeometries(wallShapes);
  for (const [id, d] of Object.entries(spec.shapes)) {
    const g = d.type === 'wall' ? wallGeos[id].full : makeShape(d);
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
    /* 节点树是 GLB 的原始层级（Y-up），库的世界是 Z-up：乘和库同一个修正 */
    root.matrix.fromArray(matrixOf(p)).multiply(ASSET_Y_TO_Z);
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
    /* 资产几何全是 Y-up 的（glTF 规范 / 程序化 BoxGeometry 的高度在 y），
       库的世界是 Z-up —— 写 'y' 让库自己把几何转进来。
       item.matrix / 灯位 / 雾盒本来就和场景同坐标，不带 fix。 */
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
    /* 灯位 / 靶点 / 阴影中心 / 雾盒都在场景坐标里，库的世界也是 Z-up —— 原样交给库。
       绑定灯在这里被展平进来（`items[].light` → 绝对 `pos`/`rot`），
       库只看见一条扁平槽位表，不知道"灯属于哪件家具"。 */
    lights: { ...spec.lights, slots: flattenLights() },
    env: spec.env,
    atmosphere: spec.atmosphere,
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
  syncLightGizmos();
  syncWallGeometry();
  /* setScene 把灯重置成 IR 里的初值，曲线那一步得重来一遍。
     亮度与曲线来自场景文件，所以先 reinit 再从当前时刻落值。 */
  lampsReady = true;
  /* 新场景的矩阵全部要重新记一遍，否则 follow 的第一帧不会推（基线还是上一个场景的） */
  resetBoundBaseline();
  lampEditor?.reinit(editableLampSlots());
  /* 跟随时间关着的时候，装配完要回到场景文件的布光（含灯曲线不参与） */
  if (mood && mood.enabled === false) restoreSceneLights();
  else lampEditor?.applyAt();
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
  renderer.setRender({
    dprCap: 1,          // 高分屏上这是填充率的第一杀手
    aoScale: 0.35,      // AO 半分辨率 → 三分之一
    shadowSize: 1024,   // 影子本来就软，1024 够
    shadowUpdateHz: 15, // 影子不必跟着每一帧重算
    msaa: 0,
  });
}

const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 200);
/* 世界是 Z-up（库、场景、相机同坐标）。**必须在建 OrbitControls 之前设**：
   它在构造时就把 `object.up` 折成自己内部的 +Y（`setFromUnitVectors(object.up, (0,1,0))`），
   之后再改 camera.up 不会让它重新折一次，轨道会绕着错的轴转。 */
camera.up.set(0, 0, 1);
camera.position.set(5.4, -9.6, 5);
/* 光源实体（"显示光源"按钮）：默认关，挂在库的 overlay 上，不进物件统计 */
const lightGizmos = createLightGizmos({ renderer, camera, canvas });
const controls = new OrbitControls(camera, canvas);
controls.target.set(-1, -0.3, 0.85);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.minDistance = 2;
controls.maxDistance = 28;
controls.maxPolarAngle = Math.PI / 2 - 0.04;
controls.update();
renderer.setCamera(camera);
/* AO 默认 2.6 会把墙角/接触处压得像黑洞，和 sense legacy（1.0）的柔和感差一大截。
   这是示例的审美口径，不写进库的 DEFAULT_PIPELINE（那是全局默认，别的调用者不该被改）。 */
renderer.setRender({ dofFocus: camera.position.distanceTo(controls.target), aoStrength: 1.2 });
/* 阴影边缘保持 PCF：实测 VSM 半径 0.6~2 的收益（半影只有 1~2px）抵不过 light
   bleeding（窗框上冒亮线）+ 每盏灯两遍模糊。sense 的柔和感主要来自抬天光/补光，
   不是 PCFSoft 的边缘。需要 VSM 时 setRender({shadowSoftness:1, shadowRadius}) 即可。 */
controls.addEventListener('change', () => {
  renderer.setRender({ dofFocus: Math.max(0.5, camera.position.distanceTo(controls.target)) });
});

/* 画布尺寸变了要让帧窗口重新开始测（窗口拉大 = 填充率直接翻倍）。
   用钩子而不是直接调：这里在模块求值中途，帧计时/自适应那段还没定义。 */
let onCanvasResize = null;
const resize = () => {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  camera.aspect = w / Math.max(1, h);
  camera.updateProjectionMatrix();
  /* fat line 的线宽按像素算，画布尺寸变了要同步 resolution */
  lightGizmos.syncResolution();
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
  /* 同样是资产坐标 → 世界坐标，跟蓝框补同一次换轴 */
  slotRoot.matrix.copy(proxy.matrix).multiply(ASSET_Y_TO_Z).multiply(slotLocal);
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

/* ── 多选（Ctrl/⌘ + 点击）──────────────────────────────────────────────
   多选只为一件事：把一个材质**覆盖到一批物件的全部槽位**。所以多选态下：
   · 不拖动（拖动要一份"拖谁、拖到哪"的定义，多选没有）
   · 不显示单件的那些东西（尺寸/位置/缩放/整件覆盖/动画）
   · 卡片上只有一个材质槽，初值恒为「请选择覆盖材质」——不管各件原来是什么料，
     下拉都不预选任何项，否则用户会以为"已经是这个材质了"。 */
const multiIds = new Set();
/** 多选时那个覆盖槽当前选中的值：`null` = 还没选（占位项） */
let multiBase = null;
const isMulti = () => multiIds.size > 0;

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
/* 面板收哪些参数：render 作用域、不是派生值（对焦距离跟相机走，没有滑杆的意义）、
   不是多态参数（`background` 有四种填法，需要一个专门的控件，收在"导出/导入"那一块）。
   enum 要收 —— 色调映射、环境图都是下拉，漏掉它们等于库里加了参数面板看不见。 */
const HIDE_FROM_PANEL = new Set(['background']);
const renderParams = caps.params.filter((p) => p.scope === 'render'
  && !p.derived && !HIDE_FROM_PANEL.has(p.key));
const paramState = Object.fromEntries(renderParams.map(
  (p) => [p.key, Array.isArray(p.value) ? [...p.value] : p.value],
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

/* 枚举值的**显示名**。库给的是曲线名（aces / agx…），这些是渲染圈的黑话；
   面板上给人看的中文在这里，库不该为了某个界面把所有语言的文案都塞进 schema。 */
const OPTION_LABELS = {
  toneMapping: {
    aces: 'ACES（电影感，最通用）',
    agx: 'AgX（高光不糊、保饱和）',
    neutral: 'Neutral（最接近所见即所得）',
    linear: 'Linear（不压高光，会过曝）',
    cineon: 'Cineon（老胶片）',
    reinhard: 'Reinhard（对比软）',
    custom: '自定义（可调系数）',
  },
  shadowAlgorithm: {
    pcf: 'PCF（硬边，便宜）',
    vsm: 'VSM（宽半影）',
  },
  environment: {
    'interior-day': '室内·白天',
    'interior-night': '室内·夜晚',
  },
};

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
  if (p.requiresValue) {
    for (const [k, v] of Object.entries(p.requiresValue)) {
      if (paramState[k] !== v) return false;
    }
  }
  return !p.requires || p.requires.every((k) => {
    /* 不在面板上的依赖（比如 background：它有四种填法，收在导出那一块）
       不能当成"关着"——否则依赖它的滑杆会永远置灰 */
    if (!(k in paramState)) return true;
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
    for (const el of row.querySelectorAll('input, select')) el.disabled = !ok;
  }
};

/* 面板只调一个入口：`renderer.setRender({ [key]: value })`。
   参数名就是 describe 的 key（不带前缀），校验与 clamp 都在库里 —— 传原值、让库告警。 */
/** 把一行的控件值刷成 paramState（总开关改写参数时，滑杆不能还停在旧值上） */
const syncRowValue = (p) => {
  const row = paramRows.get(p.key);
  if (!row) return;
  const v = paramState[p.key];
  if (p.type === 'bool') {
    const cb = row.querySelector('input[type=checkbox]');
    if (cb) cb.checked = Boolean(v);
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
  renderer.setRender({ [p.key]: value });
  syncRowValue(p);
  if (p.key === 'toneMapping') refreshToneInfo?.();
  syncToggles();          // 改的可能正是某节的总开关（bool / 强度型都算）
  refreshDeps();
};

/** 一批参数一次提交（重置一整节用）：只调一次 setRender，避免五个滑杆重建五次 */
const applyBatch = (patch) => {
  for (const p of renderParams) {
    if (!(p.key in patch)) continue;
    const v = patch[p.key];
    paramState[p.key] = Array.isArray(v) ? [...v] : v;
    syncRowValue(p);
  }
  renderer.setRender(patch);
  syncToggles();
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
  /* 打开时回到"关掉之前那一档"；没有记忆就给一个**真的开着**的值。
     以前这里回落到 `p.def` —— def 是出厂默认，景深出厂就是关，于是点开关等于
     又写了一次关，看起来像"开关坏了"。 */
  const onValue = typeof sec.toggle.off === 'boolean'
    ? !sec.toggle.off
    : (Number(p.def) > Number(sec.toggle.off) ? p.def : Number(sec.toggle.off) + 1);
  const value = on
    ? (back !== undefined && back !== sec.toggle.off ? back : onValue)
    : sec.toggle.off;
  if (value === paramState[p.key]) { syncToggles(); refreshDeps(); return; }
  applyParam(p, value);
};

/* `type:'int'` 且给了 options 的项是"几选一"（MSAA、阴影贴图边长），
   用下拉而不是滑杆：滑杆会产生 1536 这种不在 2 的幂上的值，库还得回头 snap。 */
const isSelect = (p) => (p.type === 'int' || p.type === 'enum')
  && Array.isArray(p.options) && p.options.length > 0;

const rowHtml = (p) => {
  if (p.type === 'bool') {
    return { cls: 'row chk', html: `<label><input type="checkbox"><span>${p.label}</span></label>` };
  }
  if (p.type === 'color') {
    return { cls: 'row', html: `<span title="${p.label}">${p.label}</span>`
      + `<input type="color"><span class="val"></span>` };
  }
  if (isSelect(p)) {
    const labels = OPTION_LABELS[p.key] ?? {};
    return { cls: 'row', html: `<span title="${p.label}">${p.label}</span><select>${p.options
      .map((o) => `<option value="${o}">${labels[o] ?? o}</option>`).join('')}</select><span class="val"></span>` };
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
  } else if (p.type === 'color') {
    const inp = row.querySelector('input');
    inp.value = String(paramState[p.key]);
    inp.addEventListener('input', () => applyParam(p, inp.value));
  } else if (isSelect(p)) {
    const sel = row.querySelector('select');
    sel.value = String(paramState[p.key]);
    const val = row.querySelector('.val');
    if (val) val.textContent = '';
    sel.addEventListener('change', () => applyParam(
      p, p.type === 'enum' ? sel.value : Number(sel.value),
    ));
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

/* 第一层是大桶（调色 / 环境&光影 / 后处理 / 分辨率与抗锯齿）。
   桶标题只在换桶时画一次 —— 参数被拆成九节以后，没有这层就是九个平铺的标题。
   （桶和节的名字由库保证不同：桶"调色"下面是节"影调"。）
 */
const bucketLabel = Object.fromEntries(caps.buckets.map((b) => [b.key, b.label]));
let lastBucket = '';
for (const sec of secOrder) {
  const own = renderParams.filter((p) => p.section === sec.key
    || (sec.key === '__other' && !p.section));
  if (!own.length) continue;
  if (sec.bucket && sec.bucket !== lastBucket && bucketLabel[sec.bucket]) {
    lastBucket = sec.bucket;
    const bh = document.createElement('div');
    bh.className = 'bucket';
    bh.textContent = bucketLabel[sec.bucket];
    panelBody.appendChild(bh);
  }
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

  /* 本节重置：写回 describe 的 def（出厂值）。调色尤其需要 —— 五个系数拖乱了
     很难一格格调回去，而那套中性值（1/1/0/0/0）就是"不调色" */
  {
    const rb = document.createElement('button');
    rb.type = 'button';
    rb.className = 'secreset';
    rb.textContent = '重置';
    rb.title = `「${sec.label}」全部回到出厂值`;
    rb.addEventListener('click', (e) => {
      e.stopPropagation();          // 别顺手把这一节折叠了
      const patch = {};
      for (const p of own) patch[p.key] = Array.isArray(p.def) ? [...p.def] : p.def;
      applyBatch(patch);
    });
    hd.appendChild(rb);
  }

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

/* ── 色调映射：曲线说明（只读） ─────────────────────────────────────
 * 六条内置曲线的系数写死在 three 的 shader 里，改不了 —— 但用户有权知道自己在选什么。
 * 选 custom 时这一行会说明"出厂值 = ACES 的拟合系数"，并放开下面六个系数滑杆。
 */
let refreshToneInfo = null;
{
  const row = paramRows.get('toneMapping');
  if (row) {
    const info = document.createElement('div');
    info.className = 'toneinfo';
    row.after(info);
    refreshToneInfo = () => {
      const c = caps.toneCurves?.[paramState.toneMapping];
      if (!c) { info.textContent = ''; return; }
      const nums = c.curve
        ? `A=${c.curve.a} B=${c.curve.b} C=${c.curve.c}\nD=${c.curve.d} E=${c.curve.e} F=${c.curve.f}\n`
        : '';
      info.textContent = `${nums}${c.note}`;
    };
    refreshToneInfo();
  }
}

/* ── 背景：一个多态参数，需要自己的控件 ────────────────────────────────
 *
 * `background` 是唯一一个"值可以是四种类型"的参数，滑杆画不出来，所以库把它
 * 排除在自动面板之外（`describe()` 里 type 是 texture，note 里写着四种填法），
 * 由调用者自己搭控件 —— 这里就是那个控件。
 *
 * 三种填法对应三种意图：
 *   纯色          不关心外面是什么（摄影棚背景纸）
 *   程序化天空    窗户是真的洞、要看到天的时候。**时间条会驱动它的三个参数**，
 *                 拖时间就是看不同时刻的天
 *   自定义贴图    有真实素材（全景图 → 3D 天空盒；普通图 → 铺满的平面）
 */
const bgState = {
  kind: 'color',
  color: '#000000',
  sky: { zenith: '#4a7fc1', horizon: '#c9d9ea', band: 0.35 },
  texture: null,
  equirect: true,
};
let bgTexLoader = null;

const bgKindEl = document.createElement('div');
bgKindEl.className = 'row bgr';
bgKindEl.innerHTML = `<span title="没有东西画的地方显示什么">背景</span>
  <select id="bgKind">
    <option value="color">纯色</option>
    <option value="sky">程序化天空</option>
    <option value="texture">自定义贴图</option>
  </select><span class="val" id="bgVal"></span>`;

const bgColorEl = document.createElement('div');
bgColorEl.className = 'row bgp';
bgColorEl.innerHTML = '<span>底色</span><input type="color" id="bgColorIn"><span class="val"></span>';

const bgSkyEl = document.createElement('div');
bgSkyEl.className = 'bgp bgsky';
bgSkyEl.innerHTML = `
  <div class="row"><span>天空预设</span><div class="bgbtns" id="bgPresets"></div></div>
  <div class="row"><span>天顶</span><input type="color" id="bgZenith"></div>
  <div class="row"><span>地平线</span><input type="color" id="bgHorizon"></div>
  <div class="row"><span>渐变带</span><input type="range" id="bgBand" min="0" max="1" step="0.01">
    <span class="val"></span></div>`;

const bgTexEl = document.createElement('div');
bgTexEl.className = 'row bgp';
bgTexEl.innerHTML = `<span>贴图</span>
  <button class="edbtn" id="bgUpload" type="button">选择图片</button>
  <span class="edhint" id="bgTexName">未选</span>
  <label class="bgequi" title="全景图（等距柱状）会贴在球上，转身能看到四周；普通图铺满屏幕">
    <input type="checkbox" id="bgEqui" checked>全景</label>
  <input id="bgFile" type="file" accept="image/*" hidden>`;

/** 把当前控件状态拼成 background 的值（贴图类型返回 Texture 对象） */
const bgValue = () => {
  if (bgState.kind === 'texture') return bgState.texture;
  if (bgState.kind === 'sky') return { ...bgState.sky };
  return bgState.color;
};

const applyBackground = () => {
  const bg = bgValue();
  if (bg === null) return;                 // 选了"贴图"但还没上传：什么都不改
  renderer.setRender({ background: bg });
  /* 贴图类型不导出（Texture 进不了 JSON），面板上得说清楚 */
  document.getElementById('bgVal').textContent = bgState.kind === 'texture'
    ? '（不导出）' : '';
  syncBgUi();
};

/** 控件可见性 + 回显：由当前 kind 决定，外部改了（比如加载视角）也要调它 */
function syncBgUi() {
  bgKindEl.querySelector('select').value = bgState.kind;
  bgColorEl.classList.toggle('hide', bgState.kind !== 'color');
  bgSkyEl.classList.toggle('hide', bgState.kind !== 'sky');
  bgTexEl.classList.toggle('hide', bgState.kind !== 'texture');
  bgColorEl.querySelector('input').value = bgState.color;
  bgSkyEl.querySelector('#bgZenith').value = bgState.sky.zenith;
  bgSkyEl.querySelector('#bgHorizon').value = bgState.sky.horizon;
  const band = bgSkyEl.querySelector('#bgBand');
  band.value = String(bgState.sky.band);
  band.nextElementSibling.textContent = Number(bgState.sky.band).toFixed(2);
  /* 预设按钮高亮：和当前值完全一致才点亮 */
  for (const b of bgSkyEl.querySelectorAll('#bgPresets button')) {
    const p = caps.renderPresets[b.dataset.preset];
    const s = p && p.background;
    b.classList.toggle('on', Boolean(s) && s.zenith === bgState.sky.zenith
      && s.horizon === bgState.sky.horizon && Math.abs((s.band ?? 0.35) - bgState.sky.band) < 1e-6);
  }
  /* 亮度/虚化只对图类背景有意义：纯色时置灰，别让人拖了没反应 */
  const imageBg = bgState.kind === 'sky' || bgState.kind === 'texture';
  for (const key of ['backgroundIntensity', 'backgroundBlurriness']) {
    const row = paramRows.get(key);
    if (!row) continue;
    row.classList.toggle('dis', !imageBg);
    for (const el of row.querySelectorAll('input, select')) el.disabled = !imageBg;
  }
}

/**
 * 时间条 → 程序化天空。只有当前背景是程序化天空时才跟着变：
 * 选了纯色/贴图的人，不该因为拖时间被改掉背景。
 *
 * 天空参数由 mood.js 那条时间曲线算（同一套太阳高度角），所以拖时间条时
 * 天顶/地平线/渐变带是连续变的，不是跳档。
 */
const applySkyFromMood = (s) => {
  if (bgState.kind !== 'sky' || !s?.sky) return;
  bgState.sky = { ...s.sky };
  renderer.setRender({ background: { ...s.sky } });
  syncBgUi();
};

/** 把库里的背景值反解回控件状态（加载视角、外部 setRender 之后都要走一遍） */
function readBackground() {
  const bg = renderer.imaging.background;
  if (typeof bg === 'string') {
    bgState.kind = 'color';
    bgState.color = bg;
  } else if (bg && bg.isTexture) {
    bgState.kind = 'texture';
    bgState.texture = bg;
    document.getElementById('bgTexName').textContent = bg.name || '已选';
  } else if (bg && typeof bg === 'object') {
    bgState.kind = 'sky';
    bgState.sky = {
      zenith: bg.zenith, horizon: bg.horizon, band: bg.band ?? 0.35,
      ...(bg.ground ? { ground: bg.ground } : {}),
    };
  }
  syncBgUi();
}

/* 预设按钮：取自库的 describe().renderPresets（建议搭配表）。
   点一下把"这一刻"的天空 + 建议的环境图 + 强度一起落 —— 这是用户主动点的，
   不是库在背后联动（库本身各管各的）。 */
for (const [key, p] of Object.entries(caps.renderPresets)) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'edbtn';
  b.dataset.preset = key;
  b.textContent = p.label;
  b.title = `天空 ${p.background.zenith} → ${p.background.horizon} · 环境图 ${p.environment} · 强度 ${p.environmentIntensity}`;
  b.addEventListener('click', () => {
    bgState.kind = 'sky';
    bgState.sky = {
      zenith: p.background.zenith,
      horizon: p.background.horizon,
      band: p.background.band ?? 0.35,
    };
    renderer.setRender({
      background: { ...bgState.sky },
      environment: p.environment,
      environmentIntensity: p.environmentIntensity,
    });
    /* 环境图变了，面板上的两个滑杆也要跟上 */
    syncPanelFromRenderer();
    syncBgUi();
  });
  bgSkyEl.querySelector('#bgPresets').append(b);
}

bgKindEl.querySelector('select').addEventListener('change', (e) => {
  bgState.kind = e.target.value;
  /* 切到"贴图"但还没上传时先不改，等用户选图 */
  if (bgState.kind !== 'texture') applyBackground();
  else syncBgUi();
});
bgColorEl.querySelector('input').addEventListener('input', (e) => {
  bgState.color = e.target.value;
  applyBackground();
});
bgSkyEl.querySelector('#bgZenith').addEventListener('input', (e) => {
  bgState.sky.zenith = e.target.value;
  applyBackground();
});
bgSkyEl.querySelector('#bgHorizon').addEventListener('input', (e) => {
  bgState.sky.horizon = e.target.value;
  applyBackground();
});
bgSkyEl.querySelector('#bgBand').addEventListener('input', (e) => {
  bgState.sky.band = Number(e.target.value);
  e.target.nextElementSibling.textContent = bgState.sky.band.toFixed(2);
  applyBackground();
});
bgTexEl.querySelector('#bgEqui').addEventListener('change', (e) => {
  bgState.equirect = e.target.checked;
  if (bgState.kind === 'texture' && bgState.texture) {
    bgState.texture.mapping = bgState.equirect
      ? THREE.EquirectangularReflectionMapping : THREE.UVMapping;
    bgState.texture.needsUpdate = true;
    applyBackground();
  }
});
bgTexEl.querySelector('#bgUpload').addEventListener('click', () => {
  bgTexEl.querySelector('#bgFile').click();
});
bgTexEl.querySelector('#bgFile').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  bgTexLoader ??= new THREE.TextureLoader();
  const url = URL.createObjectURL(file);
  bgTexLoader.load(url, (tex) => {
    URL.revokeObjectURL(url);
    tex.name = file.name;
    tex.colorSpace = THREE.SRGBColorSpace;
    /* 全景图贴在球上（转身能看到四周）；普通图铺满屏幕 */
    tex.mapping = bgState.equirect
      ? THREE.EquirectangularReflectionMapping : THREE.UVMapping;
    tex.needsUpdate = true;
    bgState.texture = tex;
    bgState.kind = 'texture';
    bgTexEl.querySelector('#bgTexName').textContent = file.name;
    applyBackground();
  }, undefined, () => {
    URL.revokeObjectURL(url);
    bgTexEl.querySelector('#bgTexName').textContent = '读取失败';
  });
});

/* 插在"成像"这一节里、背景亮度那行之前：四填法的选择 + 它的参数挨着放 */
{
  const sec = [...document.querySelectorAll('#panelBody .sec')]
    .find((x) => x.querySelector('.seclab')?.textContent === '背景');
  const body = sec?.querySelector('.secbody');
  if (body) {
    const intRow = [...body.querySelectorAll('.row')]
      .find((r) => r.querySelector('span')?.textContent === '背景亮度');
    /* 一次插一段：逐个 insertBefore 同一个参照节点会把顺序插反（后插的在前） */
    const frag = document.createDocumentFragment();
    frag.append(bgKindEl, bgColorEl, bgSkyEl, bgTexEl);
    body.insertBefore(frag, intRow ?? null);
  } else {
    panelBody.append(bgKindEl, bgColorEl, bgSkyEl, bgTexEl);
  }
}
readBackground();

/* ── 像素比（`quality.dprCap`）────────────────────────────────────────────
 *
 * 语义就是"渲染分辨率 = CSS 尺寸 × 这个数"，**不再有自适应**：
 * 拖到多少就是多少，拖到 2 就是超采样（比设备像素比还高），拖到 0.5 就是半分辨率。
 * 之前那套按 raf 间隔自动升降档，结果是"用户拖完还会被改回去"，而且低分辨率下
 * 纹样的缝会发虚——现在由人决定。库那边也是精确比例（见 quality.ts 的 dprCap）。
 *
 * 默认取设备像素比（不缩也不放大）。窗口尺寸变化不用管：three 自己会按新 CSS 尺寸
 * 乘同一个比例重设缓冲。
 */
const dprParam = renderParams.find((p) => p.key === 'dprCap');
const dprDefault = Math.min(2, Math.max(0.5, window.devicePixelRatio || 1));

/** 写像素比 + 把面板滑杆同步过去（程序赋值不触发 input，所以不会被当成手动拖动） */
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
  renderer.setRender({ dprCap: value });
};
if (!LOW_Q) setDpr(dprDefault);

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

        /* 矩阵与场景同坐标，写回场景只要取整 */
        const posJson = pc.toArray().map(round4);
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

  /* ── 灯 ──────────────────────────────────────────────
   * 亮度与时刻曲线归光源编辑器（state 里那一份）；其余可编辑项（颜色/位置/靶点/
   * 锥角/距离/半影）从渲染器读回 —— 那是"画面上现在这盏灯"的唯一真相。
   * **太阳/半球光不写**：它们的强度/颜色/方向是 mood 每时每刻算出来的，
   * 写回场景文件等于把某一刻的天光冻住（下次打开就和时间对不上了）。 */
  if (lampEditor) {
    const live = new Map(renderer.describe().lights.map((l) => [l.slot, l]));
    for (const l of lampEditor.info().slots) {
      const ref = flatLightAt(l.slot);
      const st = ref?.spec;
      if (!st) continue;
      if (st.intensity !== l.base) st.intensity = l.base;
      if (JSON.stringify(st.mood ?? null) !== JSON.stringify(l.curve)) st.mood = l.curve;
      const d = live.get(l.slot);
      if (!d) continue;
      if (d.value.color && st.color !== d.value.color) st.color = d.value.color;
      /* 位置与朝向：**绑定灯一律不写**。它存的是相对量，而 describe 给的是
         物件矩阵乘出来的绝对值 —— 写回去等于把"相对"洗成"绝对"，物件一动就露馅。 */
      if (!ref.owner) {
        if (d.value.pos) {
          const p = d.value.pos.map(round4);
          if (!sameVec(p, st.pos)) st.pos = p;
        }
        if (d.value.rot) {
          /* 聚光只写 XY 两轴，面光写三轴；target 不再是用户数据 */
          const r = d.value.rot.map(round4);
          if (!sameVec(r, st.rot)) st.rot = r;
          delete st.target;
        }
      } else {
        delete st.target;
        /* 老字段顺手清掉：绑定灯没有绝对 matrix，留着会让下次装配当成老场景 */
        delete st.matrix;
      }
      if (d.value.size) {
        const sz = d.value.size.map(round4);
        if (!sameVec(sz, st.size)) st.size = sz;
      }
      /* 面光的 matrix 是老场景的写法：保留一份与当前 pos/rot 同步的矩阵，
         既兼容旧读取，也让导出的场景文件自洽。绑定灯不写（它没有绝对位姿）。 */
      if (!ref.owner && st.type === 'area' && d.value.pos && d.value.rot) {
        const p = d.value.pos.map(round4);
        const r = d.value.rot.map(round4);
        const q = new THREE.Quaternion().setFromEuler(
          new THREE.Euler(r[0], r[1], r[2] ?? 0, 'YXZ'),
        );
        const m = new THREE.Matrix4().compose(
          new THREE.Vector3(...p), q, new THREE.Vector3(1, 1, 1),
        ).toArray().map(round4);
        if (!sameVec(m, st.matrix)) st.matrix = m;
      }
      for (const k of ['angle', 'distance', 'decay', 'penumbra']) {
        if (typeof d.value[k] !== 'number') continue;
        const v = round4(d.value[k]);
        if (st[k] !== v) st[k] = v;
      }
      /* 投影开关是逐灯的：关掉的那盏写 false，没投影能力的灯不该混进来 */
      if (typeof d.value.shadow === 'boolean' && st.shadow !== d.value.shadow) {
        st.shadow = d.value.shadow;
      }
    }
  }
}

/** 两个坐标数组是否（近似）相同：落盘幂等靠它别抖 */
function sameVec(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((v, i) => Math.abs(v - b[i]) < 1e-4);
}

/* ── 视角：单独一份文件、单独两个出口 ──────────────────────────────
 *
 * 为什么拆开：**同一个房间要出不同的图**。机位、后处理、此刻的天色都是"看的方式"，
 * 场景文件是"房间本身"。混在一份文件里，改个机位就等于改了场景，git 里也看不清改了啥。
 * 判断口径在库里（`describe().params[].persist`），这里只按它分文件。
 */

/** 读视角文件；没有就返回 null（第一次跑、或者只看场景文件的老仓库） */
async function loadViewFile() {
  try {
    const r = await fetch('../scenes/showroom.view.json', { cache: 'no-store' });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/** 落盘/导出的视角：只留能复现画面的东西，去掉"有没有未保存改动"这类现场状态 */
function viewForDisk() {
  const v = currentView();
  return { cam: v.cam, render: v.render, mood: v.mood };
}

/**
 * 场景文件里**不该有**观看设置。
 *
 * `env` 只保留 `preset`（它就是"这个房间的光"）。强度 / 曝光 / 正 / 背景都归视角文件 ——
 * 两处都写就一定会有一天不一致，而那种不一致没人查得出来。
 * 其余字段原样带下去。
 */
function sceneForDisk(sp) {
  return { ...sp, env: { preset: sp.env?.preset ?? 'interior-day' } };
}

/** 一份完整的配置：场景 + 视角。复制与下载共用它，免得两个出口慢慢长歪 */
function exportBundle() {
  syncSpec();
  return { version: 1, scene: sceneForDisk(spec), view: viewForDisk() };
}

async function saveView() {
  syncSpec();
  const json = `${JSON.stringify({ version: 1, ...viewForDisk() }, null, 2)}\n`;
  if (editorApi) {
    try {
      const r = await fetch(`/__editor/scene?path=${encodeURIComponent('scenes/showroom.view.json')}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: json,
      });
      if (!r.ok) throw new Error(await r.text());
      edStatus(`已写回 scenes/showroom.view.json · ${(json.length / 1024).toFixed(1)} KB`, 'ok');
    } catch (e) {
      edStatus(`写回失败：${e.message}`, 'err');
    }
    return;
  }
  downloadJson('showroom.view.json', { version: 1, ...viewForDisk() });
  edStatus('已下载 showroom.view.json（无写接口，需手动替换 scenes/）', 'warn');
}

/* ── 复制 / 下载 ─────────────────────────────────────────────────────── */

/** 复制文本。剪贴板 API 在非安全上下文或大文本上会失败，退回到 execCommand */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

function downloadJson(name, data) {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(data, null, 2)}\n`],
    { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  /* 不 revoke 会每下载一次漏一份内存：反复导出的人会攒出几百 MB */
  URL.revokeObjectURL(url);
}

let flashTimer = 0;
function flashBtn(btn, text, ok) {
  const back = btn.dataset.label ?? btn.textContent;
  btn.dataset.label = back;
  btn.textContent = text;
  btn.classList.toggle('ok', ok);
  btn.classList.toggle('err', !ok);
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    btn.textContent = back;
    btn.classList.remove('ok', 'err');
  }, 1400);
}

async function saveScene() {
  syncSpec();
  /* 观看设置不写进场景文件（见 sceneForDisk），它归"保存视角" */
  const json = `${JSON.stringify(sceneForDisk(spec), null, 2)}\n`;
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
  downloadJson('showroom.json', sceneForDisk(spec));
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
  /* GLB 是 glTF 标准 Y-up，写 up:'y' 让库自己转进 Z-up 世界 */
  spec.glb[id] = { file: rel, up: 'y', uvMeters: [1, 1], center: 'xz-floor-y' };
  const itemId = uniqueId(id, new Set(spec.items.map((it) => it.id)));
  /* 落点 = 相机 target 落到地面（场景坐标） */
  const at = controls.target.toArray().map(round4);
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

/* ── 木纹调参（临时）──────────────────────────────────────────────
 *
 * 应用时必须基于**地板当前生效的描述符**（`slotEdits` 里那份），不能拿
 * `spec.materials['floor-oak']` 原样重发 —— 那份是场景文件里的初始值，
 * 用户在槽位面板里把拼缝改成"无"的记录在 slotEdits 里，用旧描述符重发
 * 等于把缝又变回来（实测过）。所以这里取当前描述符，只改我关心的两个字段。
 */
/** 两块地板（客厅 / 书房）。木纹形状是库里的全局常量，改了要**两块都重烤**，
 *  否则同一块料在两间房会画出两种木纹（面板只重烤一块时就是这个毛病）。 */
const FLOOR_IDS = ['floor', 'floor-study'];
/** 某块地板的**原始**配色（纹深浅以它为基准来回拖，不会累积漂移） */
const toneBaseOf = (id) => {
  const mid = spec.items.find((p) => p.id === id)?.materials?.[0];
  return spec.materials?.[mid]?.surface?.colors?.slice() ?? null;
};
const hex2rgb = (h) => {
  const s = String(h).replace('#', '');
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16));
};
const rgb2hex = (c) => `#${c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;
/** 晚材/导管相对早材的对比倍率（1 = 原配色，0.3 几乎一片浅色，2 深筋很重） */
const toneColors = (tone, base) => {
  if (!base || base.length < 3) return null;
  const [c0, c1, c2] = base.map(hex2rgb);
  const mix = (a, b) => a.map((v, i) => Math.round(v + (b[i] - v) * tone));
  return [c0, mix(c0, c1), mix(c0, c2)].map(rgb2hex);
};

/** 某块地板 0 号槽当前生效的描述符（含用户在面板里做过的改动） */
function floorDescNow(id) {
  const item = spec.items.find((p) => p.id === id);
  if (!item) return null;
  return deepClone(slotEntry(item, assets[item.asset], 0).desc);
}

const woodTune = createWoodTune({
  /* 应用：形状挂 globalThis（库读它），再把环数与配色写进**当前描述符**重烤。
     `fresh: true` 跳过 patch 的材质缓存 —— 描述符可能没变，变的是烘焙输入。 */
  onApply: ({ shape, ring, tone }) => {
    globalThis.__H3D_WOOD_SHAPE = { ...shape };
    for (const id of FLOOR_IDS) {
      const desc = floorDescNow(id);
      if (!desc?.surface) continue;
      /* 年轮疏密必须重烤：烘焙路径下 uP.x 已经烤进贴图，只写 uniform 不起作用
         （实测环数 4→18 平均像素差 0.11，等于没变） */
      desc.surface.params = [...(desc.surface.params ?? [])];
      desc.surface.params[0] = ring;
      const colors = toneColors(tone, toneBaseOf(id));
      if (colors) desc.surface.colors = colors;
      /* 缝归用户：重发时把这块地板在面板里改过的纹样层带上，否则"关掉的缝"会回来 */
      const ov = floorOverlays.get(id);
      if (ov?.texture) desc.overlay = { ...ov };
      /* 记回 slotEdits：下次进槽位面板看到的是这一份，不是场景文件里的初始值 */
      slotEdits.set(`${id}:0`, { kind: 'base', base: desc.base, desc: deepClone(desc) });
      renderer.patch([{ op: 'materials', id, slots: [desc], fresh: true }]);
    }
  },
});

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
    <button class="edbtn" id="edSaveView" type="button" title="机位 / 渲染参数 / 时刻写到 scenes/showroom.view.json">保存视角</button>
    <span id="edStatus">${editorApi ? '开发服务器已接写接口' : '只读模式（无写接口）'}</span>
  </div>
  <div class="edrow">
    <button class="edbtn" id="edCopyAll" type="button">复制配置</button>
    <button class="edbtn" id="edDownload" type="button">下载配置</button>
    <span class="edhint">场景 + 视角，一份 JSON；下载下来的文件名是 showroom.json</span>
  </div>
  <div class="edrow">
    <button class="edbtn" id="edLights" type="button" title="开关光源编辑：视口里画出灯的位置、朝向和照亮范围（L）">开启光源编辑</button>
    <button class="edbtn" id="edAddLight" type="button" disabled title="先开启光源编辑">添加光源</button>
    <span class="edhint">开启后可点选灯、增删灯、改灯型与参数；太阳/半球光仍由顶部时间条管理</span>
  </div>
  <input id="edFile" type="file" accept=".glb" multiple hidden>`;
panelBody.prepend(edSect);

document.getElementById('edImport').addEventListener('click', () => document.getElementById('edFile').click());

/** 光源编辑开关：线框可见 + 允许点选/增删/改参数。关闭时连详情卡一起收起 */
const edLightsBtn = document.getElementById('edLights');
const edAddLightBtn = document.getElementById('edAddLight');
const toggleLights = (on = !lightGizmos.visible) => {
  lightGizmos.setVisible(on);
  lightGizmos.update();          // 打开的那一帧就要有正确的屏幕尺寸
  edLightsBtn.classList.toggle('on', lightGizmos.visible);
  edLightsBtn.textContent = lightGizmos.visible ? '关闭光源编辑' : '开启光源编辑';
  edAddLightBtn.disabled = !lightGizmos.visible;
  if (!lightGizmos.visible) lampEditor?.select(null);
};
edLightsBtn.addEventListener('click', () => toggleLights());
edAddLightBtn.addEventListener('click', () => addLight());
document.getElementById('edFile').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  for (const f of files) await importGlbFile(f);
});
document.getElementById('edSave').addEventListener('click', () => { saveScene(); });
document.getElementById('edSaveView').addEventListener('click', () => { saveView(); });
document.getElementById('edCopyAll').addEventListener('click', async () => {
  const btn = document.getElementById('edCopyAll');
  const ok = await copyText(`${JSON.stringify(exportBundle(), null, 2)}\n`);
  flashBtn(btn, ok ? '已复制 ✓' : '复制失败', ok);
});
document.getElementById('edDownload').addEventListener('click', () => {
  const btn = document.getElementById('edDownload');
  downloadJson('showroom.json', exportBundle());
  flashBtn(btn, '已下载 ✓', true);
});
/** 输入框/下拉里按 Del 或 Backspace 是编辑文本，不能顺手把物件删了 */
const isTypingTarget = (el) => el instanceof HTMLElement && (
  el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveScene();
  }
  if (e.key.toLowerCase() === 'l' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target)) {
    toggleLights();
    return;
  }
  /* W：木纹形状调参面板（临时工具） */
  if (e.key.toLowerCase() === 'w' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target)) {
    woodTune.toggle();
    return;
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
  /* 材质换了 side 可能跟着变（玻璃强制双面），墙体要重新决定用哪份几何 */
  syncWallGeometry();
};

/**
 * 用户在地板材质面板里改过的纹样层（拼缝）设置。
 *
 * 为什么要单独记：纹样层是**材质参数**，走 `materialParams` 只写 uniform，描述符里
 * 的 `pattern` 从不更新。而"重烤贴图"必须重发描述符 —— 于是用户关掉的缝会回来。
 * 这里把每次改动并进一个 overlay 对象，重烤时一起带上。
 */
/** id → 该地板改过的纹样层。两块地板各记各的，互不串。 */
const floorOverlays = new Map(FLOOR_IDS.map((id) => [id, { texture: null, strength: null }]));

const OVERLAY_PATCH_KEYS = {
  overlayTexture: 'texture', overlayStrength: 'strength',
  overlaySeam: 'seam', overlayDepth: 'depth', overlayTint: 'tint', overlayColor: 'color',
  overlayLength: 'length', overlayWidth: 'width', overlayBand: 'band',
  overlayStagger: 'stagger', overlayRows: 'rows', overlayDist: 'dist',
  overlayRotate: 'rotate', overlayPose: 'pose',
};

const applyParams = (item, i, params) => {
  const entry = slotEdits.get(`${item.id}:${i}`);
  if (entry) entry.edited = true;
  const ov = floorOverlays.get(item.id);
  if (ov) {
    for (const [k, v] of Object.entries(OVERLAY_PATCH_KEYS)) {
      if (k in params) ov[v] = params[k];
    }
  }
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
      case 'blockLight': return pbr.blockLight ?? p.def;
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
      case 'blockLight': pbr.blockLight = v; break;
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
/** 场景文件里那条（`spec.items[]`）。锁、材质覆盖这些"场景配置"都存它，不存 IR。 */
const specItemOf = (id) => spec.items.find((p) => p.id === id) ?? null;
/**
 * 逐轴位置锁：读的是**场景条目**的 `lockPos`，缺省三轴都开放。
 *
 * 传进来的通常是 IR 条目（`itemsById`），而 `buildFromSpec` 不会把 `lockPos`
 * 带进 IR —— 它只是编辑器约束，不是渲染数据。因此这里按 id 回查 spec：
 * 写进 IR 的锁会在下次 `reloadScene()` 整份重建时消失，保存也写不到文件里。
 */
const posLocksOf = (item) => {
  const sp = item ? specItemOf(item.id) : null;
  return [0, 1, 2].map((i) => sp?.lockPos?.[i] === true);
};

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
    /* 面板与场景同坐标：代理矩阵分解出来就是 pos / rot / scale */
    pos: p.toArray().map(round4),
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
  if (kind === 'pos') {
    /* 锁住的轴保持原值：面板输入 / 框内拖动 / 重置都走这里，一处挡住就够了 */
    const locks = posLocksOf(item);
    p.set(...vals.map((v, i) => (locks[i] ? t.pos[i] : v)));
  } else if (kind === 'rot') {
    const deg = vals.map(round4);
    rotEdit.set(item.id, deg);            // 写权威角度，下次读回原样
    qScene.setFromEuler(new THREE.Euler(...deg.map((v) => v * Math.PI / 180), 'XYZ'));
  } else s.set(...vals);
  /* 面板写的就是世界坐标，矩阵原样合成 */
  const m = new THREE.Matrix4().compose(p, qScene, s);
  proxy.matrix.copy(m);
  proxy.updateMatrixWorld(true);
  renderer.setTransforms([{ id: item.id, matrix: m.toArray() }]);
};

/**
 * 通用三轴输入绑定（平移 / 旋转共用）：框内左右拖动实时调 + 直接输入。
 * `withLocks` 只给平移用：每轴旁边一个勾选框，锁住后输入、框内拖动、重置都改不动它。
 */
function bindVecInputs(item, proxy, { rowId, resetId, kind, base, perPx, digits, clamp, withLocks = false }) {
  const row = cardEl.querySelector(`#${rowId}`);
  if (!row) return;
  const inputs = [...row.querySelectorAll('input[data-axis]')];
  const lockBoxes = [...row.querySelectorAll('input[data-lock-axis]')];
  const resetBtn = cardEl.querySelector(`#${resetId}`);
  const locksOf = () => (withLocks ? posLocksOf(item) : [false, false, false]);
  let dragInput = null;
  const same = (a, b) => Math.abs(a - b) < 1e-4;

  const read = () => readTransform(proxy, item)[kind];
  const show = (vals) => {
    const locks = locksOf();
    inputs.forEach((inp, i) => {
      inp.disabled = locks[i];
      inp.title = locks[i] ? '已锁定：取消旁边的锁才能改' : inp.title.replace(/（已锁定.*$/, '');
      if (document.activeElement === inp && inp !== dragInput) return;   // 打字中别抢
      inp.value = vals[i].toFixed(digits);
    });
    lockBoxes.forEach((box, i) => { box.checked = locks[i]; });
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
      if (e.button !== 0 || locksOf()[i]) return;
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
      if (locksOf()[i]) { show(read()); return; }
      const v = Number(inp.value);
      if (!Number.isFinite(v)) { show(read()); return; }
      const next = read();
      next[i] = clamp ? clamp(v) : round4(v);
      apply(next);
    });
  });
  lockBoxes.forEach((box, i) => {
    box.addEventListener('change', () => {
      const next = locksOf();
      next[i] = box.checked;
      /* 落在场景条目上：IR 只是装配产物，锁进那里既存不下来、也活不过一次重载 */
      const sp = specItemOf(item.id);
      if (sp) {
        /* 三轴都开放就别留字段：场景文件里的 `lockPos` 只表示"这里被锁过" */
        if (next.some(Boolean)) sp.lockPos = next;
        else delete sp.lockPos;
      }
      /* 锁住的轴要立刻挡住输入；同时把当前值写回去，避免刚才打进去的数留在框里 */
      show(read());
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
  rowId: 'posRow', resetId: 'posReset', kind: 'pos', withLocks: true,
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

/* ── 多选卡片：只有一个「覆盖材质」槽 ─────────────────────────────────
   下拉初值是占位项「请选择覆盖材质」—— 不管各件原来是什么料都不预选，
   预选任何一项都会让人以为"已经是这个材质了"。

   选完之后下拉**停在这个基底上**，下面出它的参数面；调参会同时落到全部
   选中物件的全部槽位。但这个"覆盖上下文"只对**当前这批物件**有效：
   多选集合一变（增/减一件）就失效，下拉回占位项 —— 界面上不再暗示
   "这些物件现在是这个材质"，要重新选一次才能继续同步调整。 */
function renderMultiCard() {
  const ids = [...multiIds];
  const totalSlots = ids.reduce((n, id) => {
    const it = itemsById.get(id);
    return n + (it ? Math.max(1, assets[it.asset]?.slots ?? 1) : 0);
  }, 0);
  /* 层级物件（门、吊扇）：IR 里的 item 是 visible:false 的占位，画面渲染的是节点树里
     GLB 自带材质，patch 改不到它们。覆盖对它们无效，得在卡片上说清楚。 */
  const hier = ids.filter((id) => assets[itemsById.get(id)?.asset]?.hierarchy);
  const names = ids.map((id) => labels.get(id) ?? id);
  const opts = baseOptions()
    .map(([v, l]) => `<option value="base:${v}"${multiBase === v ? ' selected' : ''}>${l}</option>`)
    .join('');
  cardEl.innerHTML = `
    <div class="hd">
      <div class="meta"><span class="nm">多选 ${ids.length} 件</span><span class="id">${totalSlots} 个槽位</span></div>
    </div>
    <div class="sub">${names.map(escHtml).join(' · ')}</div>
    <div class="sect">覆盖材质<b id="slotHead">${
      multiBase ? baseLabel(multiBase) : '请选择覆盖材质'
    }</b></div>
    <div class="slot on">
      <span class="no">全</span>
      <select id="multiSel"><option value=""${multiBase ? '' : ' selected'}>请选择覆盖材质</option>${opts}</select>
    </div>
    <div class="params" id="slotParams"><div class="empty">${
      multiBase ? '' : `选一个材质，覆盖这 ${ids.length} 件的全部 ${totalSlots} 个槽位。`
    }</div></div>
    ${hier.length ? `<div class="empty">${hier.map((id) => escHtml(labels.get(id) ?? id)).join('、')}
      是带动画的层级物件，画面用 GLB 自带材质，覆盖对它无效。</div>` : ''}
    <div class="foot"><b>多选</b><span>Ctrl/⌘ + 点击增减 · 点空白取消 · 不能拖动</span></div>`;
  cardEl.classList.remove('hide');
  posEl = null;
  cardEl.querySelector('#multiSel')?.addEventListener('change', (e) => {
    const v = e.target.value;
    if (!v) return;
    applyMultiMaterial(v.slice(5));
  });
  /* 参数面：只有一个基底时按它渲染；写值时广播到全部选中物件 */
  if (multiBase) renderMultiParams();
}

/** 多选下的参数面：schema 与单选同一个来源，写值时**广播**到所有选中物件的全部槽位 */
function renderMultiParams() {
  const host = cardEl.querySelector('#slotParams');
  if (!host) return;
  host.textContent = '';
  const base = multiBase;
  const bp = caps.baseParams[base];
  /* 值从"这一批的描述符"读：覆盖时写的是同一份，参数面板不需要再猜 */
  const first = [...multiIds][0];
  const d = first != null ? slotEdits.get(`${first}:0`)?.desc : null;
  if (!d) return;
  const schema = [...(caps.materialParams[base] ?? [])];
  const OVERLAY_FIELD = {
    overlaySeam: 'seam', overlayDepth: 'depth', overlayTint: 'tint', overlayColor: 'color',
    overlayLength: 'length', overlayWidth: 'width', overlayBand: 'band',
    overlayStagger: 'stagger', overlayRows: 'rows', overlayDist: 'dist',
    overlayRotate: 'rotate', overlayPose: 'pose',
  };
  const pbr = d.pbr ?? (d.pbr = {});
  const ovCfg = overlayOf(d);
  const ovKind = ovCfg && ovCfg.texture !== 'none' ? ovCfg.texture : null;
  if (ovKind && caps.overlayParams?.[ovKind]) {
    const at = schema.findIndex((p) => p.ir === 'overlayStrength');
    schema.splice(at >= 0 ? at + 1 : schema.length, 0, ...caps.overlayParams[ovKind]);
  }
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
      case 'blockLight': return pbr.blockLight ?? p.def;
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
  /* 写描述符（每件每槽一份，保证"存盘 → 重开"是同一份值）+ 广播 patch */
  const put = (ir, v) => {
    for (const id of multiIds) {
      const it = itemsById.get(id);
      if (!it) continue;
      const n = Math.max(1, assets[it.asset]?.slots ?? 1);
      for (let i = 0; i < n; i++) {
        const dd = slotEdits.get(`${id}:${i}`)?.desc;
        if (!dd) continue;
        const f = OVERLAY_FIELD[ir];
        if (f) { putOverlay(dd, { [f]: v }); continue; }
        const pp = dd.pbr ?? (dd.pbr = {});
        switch (ir) {
          case 'color': pp.color = v; break;
          case 'roughness': pp.roughness = v; break;
          case 'metalness': pp.metalness = v; break;
          case 'emissive.intensity': pp.emissive = { ...(pp.emissive ?? {}), intensity: v }; break;
          case 'emissive.color': pp.emissive = { ...(pp.emissive ?? {}), color: v }; break;
          case 'textureScale': pp.textureScale = v; break;
          case 'textureRotation': pp.textureRotation = v; break;
          case 'normalScale': pp.normal = { ...(pp.normal ?? {}), map: pp.normal?.map ?? null, scale: v }; break;
          case 'unevennessScale': dd.unevenness = { ...(dd.unevenness ?? {}), scale: v }; break;
          case 'unevennessRotate90': dd.unevenness = { ...(dd.unevenness ?? {}), rotate90: v }; break;
          case 'unevennessAmount': dd.unevenness = { ...(dd.unevenness ?? {}), amount: v }; break;
          case 'overlayTexture': {
            const prev = overlayOf(dd);
            dd.overlay = { texture: v, strength: prev?.strength ?? 100 };
            delete dd.pattern;
            delete dd.patternAmount;
            break;
          }
          case 'overlayStrength': putOverlay(dd, { strength: v }); break;
          case 'clearcoat': pp.clearcoat = v; break;
          case 'clearcoatRoughness': pp.clearcoatRoughness = v; break;
          case 'transmission': pp.transmission = v; break;
          case 'thickness': pp.thickness = v; break;
          case 'attenuationColor': pp.attenuationColor = v; break;
          case 'ior': pp.ior = v; break;
          case 'blockLight': pp.blockLight = v; break;
          case 'sheen': pp.sheen = v; break;
          case 'sheenColor': pp.sheenColor = v; break;
          case 'sheenRoughness': pp.sheenRoughness = v; break;
          case 'anisotropy': pp.anisotropy = v; break;
          case 'anisotropyRotation': pp.anisotropyRotation = v; break;
          case 'specularIntensity': pp.specularIntensity = v; break;
          case 'specularColor': pp.specularColor = v; break;
          default: return;
        }
      }
    }
  };
  const broadcast = (ir, v) => {
    const params = ir === 'emissive.intensity' ? { emissive: { intensity: v } }
      : ir === 'emissive.color' ? { emissive: { color: v } }
      : { [ir]: v };
    const ops = [];
    for (const id of multiIds) {
      const it = itemsById.get(id);
      if (!it) continue;
      const n = Math.max(1, assets[it.asset]?.slots ?? 1);
      for (let i = 0; i < n; i++) ops.push({ op: 'materialParams', id, slot: i, params });
    }
    if (ops.length) renderer.patch(ops);
  };
  const reRender = () => renderMultiParams();

  let lastGroup = null;
  const rowOf = new Map();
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
    const on = (v) => { put(p.ir, v); broadcast(p.ir, v); };
    if (p.type === 'color') {
      el = document.createElement('div');
      el.className = 'prow colors';
      el.innerHTML = `<span>${p.label}</span><div class="swatches"><input type="color" value="${value}"></div>`;
      el.querySelector('input').addEventListener('input', (e) => on(e.target.value));
    } else if (p.type === 'enum') {
      el = document.createElement('div');
      el.className = 'prow';
      el.innerHTML = `<span>${p.label}</span><select>${(p.options ?? [])
        .map((o) => `<option value="${o}"${o === value ? ' selected' : ''}>${p.optionLabels?.[o] ?? o}</option>`)
        .join('')}</select>`;
      el.querySelector('select').addEventListener('change', (e) => {
        on(e.target.value);
        if (p.ir === 'overlayTexture' || p.ir === 'overlayStagger') reRender();
      });
    } else if (p.type === 'bool') {
      el = document.createElement('div');
      el.className = 'prow check';
      el.innerHTML = `<span>${p.label}</span><input type="checkbox"${value === true ? ' checked' : ''}>`;
      el.querySelector('input').addEventListener('change', (e) => on(e.target.checked));
    } else {
      el = rangeRow(p.label, value, p.min ?? 0, p.max ?? 1, p.step ?? 0.01, on,
        fmtMeters(p.unit, p.step ?? 0.01));
    }
    rowOf.set(p.ir, el);
    host.appendChild(el);
  }
  const staggerNow = ovCfg?.stagger ?? caps.overlayDefault?.[ovKind]?.stagger ?? 'rows';
  if (staggerNow === 'random') {
    for (const ir of ['overlayRows', 'overlayDist']) {
      const row = rowOf.get(ir);
      if (!row) continue;
      row.style.opacity = '0.35';
      row.querySelectorAll('input').forEach((inp) => { inp.disabled = true; });
    }
  }
  void bp;
}

/** 把一个基底覆盖到多选物件的全部槽位，并停在这个基底上（进入可调参状态） */
function applyMultiMaterial(base) {
  const bp = caps.baseParams[base];
  const ids = [...multiIds];
  const ops = [];
  for (const id of ids) {
    const it = itemsById.get(id);
    const asset = it && assets[it.asset];
    if (!it || !asset) continue;
    const slotCount = Math.max(1, asset.slots);
    for (let i = 0; i < slotCount; i++) {
      const entry = {
        kind: 'base',
        base,
        desc: {
          base,
          surface: {
            size: [...(bp?.size ?? [1, 1])],
            colors: [...(bp?.colors ?? ['#cccccc'])],
            params: [...(bp?.params ?? [0])],
            seed: bp?.seed ?? (7 + i * 13),
          },
        },
        edited: true,
      };
      slotEdits.set(`${id}:${i}`, entry);
      ops.push({ op: 'materials', id, slots: Object.assign(
        new Array(it.materials.length).fill(undefined), { [i]: entry.desc }) });
    }
  }
  if (ops.length) renderer.patch(ops);
  multiBase = base;
  syncWallGeometry();
  renderCard();
}

/**
 * 物件卡片上的「光源」区块。
 *
 * 只放**绑定关系**与相对位姿：灯型（这件东西是不是灯具）、相对平移、相对旋转。
 * 亮度/颜色/锥角/投影都在光源卡片里 —— 一套参数只有一个家。
 */
function wireBindBox(irItem, proxy, asset) {
  const box = cardEl.querySelector('#bindBox');
  const tag = cardEl.querySelector('#bindTag');
  if (!box) return;
  /* 传进来的是 IR 条目（`itemsById`），而 `light` 是**场景配置**，挂在
     `spec.items[]` 上 —— IR 只带渲染数据，`buildFromSpec` 不会把 `light` 搬进去。
     拿 IR 条目去读 `item.light` 永远是 undefined，卡片就会一直显示"未绑定"。
     和位置锁（`posLocksOf`）是同一个坑：凡"场景配置"都得回查 spec。 */
  const it = specItemOf(irItem.id) ?? irItem;

  const b = boundLightOf(it);
  const slot = b ? (flatLightRefs().find((r) => r.owner?.id === it.id)?.slot ?? null) : null;

  if (!b) {
    tag.textContent = '未绑定';
    box.innerHTML = `
      <div class="bindrow">
        <label class="bindon" title="把这件物件当灯具：光会出现在它的包围盒顶上，拖动物件时光跟着走">
          <input type="checkbox" id="bindOn"> 作为光源
        </label>
        <select id="bindType" disabled title="先勾上「作为光源」">
          <option value="point">点光</option>
          <option value="spot">聚光（筒灯）</option>
          <option value="area">面光（灯罩）</option>
        </select>
      </div>
      <div class="bindhint">勾选后会在物件顶面生成一盏光，位置/朝向相对物件，
        可以在这里微调；亮度、颜色、锥角等进光源编辑里调。</div>`;
    const on = box.querySelector('#bindOn');
    const type = box.querySelector('#bindType');
    on.addEventListener('change', () => {
      if (on.checked) {
        type.disabled = false;
        /* 立刻绑：先按当前选中的类型建一盏，参数之后在物件卡片上继续改 */
        bindLightToItem(it.id, type.value);
      } else {
        type.disabled = true;
      }
    });
    type.addEventListener('change', () => {
      if (on.checked) bindLightToItem(it.id, type.value);
    });
    return;
  }

  tag.textContent = `已绑定 · ${LIGHT_TYPE_NAMES[b.type] ?? b.type}`;
  const pos = b.pos ?? [0, 0, 0];
  /* 补齐三项：聚光的 rot 只有两项（Z 对它没意义）。不补的话下面按 [0,1,2]
     渲染时 `rot[2].toFixed` 会抛，`box.innerHTML` 根本执行不到 —— 表现为
     "换了灯型，区块整个空白"（tag 已经改好了，看着像只成功了一半）。 */
  const rot = [0, 1, 2].map((i) => ((b.rot?.[i] ?? 0) * 180) / Math.PI);
  const typeOpts = Object.entries(LIGHT_TYPE_NAMES)
    .filter(([k]) => k === 'point' || k === 'spot' || k === 'area')
    .map(([k, label]) => `<option value="${k}"${k === b.type ? ' selected' : ''}>${label}</option>`)
    .join('');
  box.innerHTML = `
    <div class="bindrow">
      <label class="bindon on"><input type="checkbox" id="bindOn" checked> 作为光源</label>
      <select id="bindType" title="换灯型：相对位姿保留，其余参数按灯型给默认值">${typeOpts}</select>
    </div>
    <div class="bindrow">
      <button class="abtn" id="bindPick" type="button" title="跳到光源编辑，调亮度 / 颜色 / 锥角 / 投影">去调光参数</button>
    </div>
    <div class="bindrows">
      <div class="bindlab">相对平移</div>
      <div class="bindvec" id="bindPos">
        ${['X', 'Y', 'Z'].map((a, i) => `<span class="ax">${a}</span>
          <input type="number" step="0.01" data-baxis="${i}" value="${pos[i].toFixed(3)}" title="米；相对物件自己">`).join('')}
      </div>
      <div class="bindlab">相对旋转</div>
      <div class="bindvec" id="bindRot">
        ${['X', 'Y', 'Z'].map((a, i) => `<span class="ax">${a}</span>
          <input type="number" step="1" data-baxis="${i}" value="${rot[i].toFixed(1)}"
            title="度；相对物件自己。${b.type === 'spot' ? '聚光只有 X/Y' : ''}"
            ${b.type === 'spot' && i === 2 ? 'disabled' : ''}>`).join('')}
      </div>
      <div class="bindhint">相对物件自己的坐标：填 [0,0,0.1] 就是"物件上方 10cm"。
        拖动或旋转这件物件，光会一起动。Z 旋转${b.type === 'spot' ? '对聚光无意义' : '跟着物件走'}。</div>
    </div>`;

  /* 取消勾选 = 解绑（烘焙成绝对灯，和光源卡片上的「解绑」是同一条路） */
  box.querySelector('#bindOn').addEventListener('change', (e) => {
    if (!e.target.checked && slot != null) unbindLight(slot);
  });
  /* 绑定态换灯型：走光源编辑同一条 `changeLightType`（它知道绑定灯要写回
     `items[].light` 并保住相对位姿），不要在物件卡片上另写一份 */
  box.querySelector('#bindType')?.addEventListener('change', (e) => {
    if (slot != null) changeLightType(slot, e.target.value, { keepItemCard: true });
  });
  box.querySelector('#bindPick')?.addEventListener('click', () => {
    if (slot != null) {
      lightGizmos.setVisible(true);
      edLightsBtn.classList.toggle('on', true);
      edLightsBtn.textContent = '关闭光源编辑';
      edAddLightBtn.disabled = false;
      selectLamp(slot);
    }
  });

  const writePos = (i, v) => {
    const next = [...(boundLightOf(it)?.pos ?? [0, 0, 0])];
    next[i] = v;
    setBoundLightRel(it.id, { pos: next });
    showPos(proxy);
  };
  const writeRot = (i, deg) => {
    const next = [...(boundLightOf(it)?.rot ?? [0, 0, 0])];
    next[i] = (deg * Math.PI) / 180;
    /* 聚光只留 XY：Z 分量恒 0，别让一个无意义的角度漂进来 */
    setBoundLightRel(it.id, { rot: b.type === 'spot' ? [next[0], next[1]] : next });
  };

  const showPos = (p) => {
    const el = cardEl.querySelector('[data-pos]');
    if (el) el.textContent = fmtPos(p.matrix.toArray());
  };

  for (const inp of box.querySelectorAll('#bindPos input')) {
    const i = Number(inp.dataset.baxis);
    inp.addEventListener('change', () => {
      const v = Number(inp.value);
      if (Number.isFinite(v)) writePos(i, v);
    });
    /* 长按左右拖动：和别处的数字框同一套手感 */
    inp.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const x0 = e.clientX;
      const v0 = Number(inp.value);
      let moved = false;
      inp.setPointerCapture(e.pointerId);
      inp.classList.add('dragging');
      const move = (ev) => {
        const dx = ev.clientX - x0;
        if (!moved && Math.abs(dx) < 2) return;
        moved = true;
        ev.preventDefault();
        const v = Math.round((v0 + dx * 0.01) * 1000) / 1000;
        inp.value = v.toFixed(3);
        writePos(i, v);
      };
      const up = () => {
        inp.removeEventListener('pointermove', move);
        inp.classList.remove('dragging');
      };
      inp.addEventListener('pointermove', move);
      inp.addEventListener('pointerup', up, { once: true });
      inp.addEventListener('pointercancel', up, { once: true });
    });
  }
  for (const inp of box.querySelectorAll('#bindRot input')) {
    const i = Number(inp.dataset.baxis);
    if (inp.disabled) continue;
    inp.addEventListener('change', () => {
      const v = Number(inp.value);
      if (Number.isFinite(v)) writeRot(i, v);
    });
  }
}

function renderCard() {
  /* 多选：一块覆盖槽，覆盖这批物件的全部槽位 */
  if (isMulti()) { renderMultiCard(); return; }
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
    <div class="scale lockrow" id="posRow">
      <span class="ax">X</span><input type="number" step="0.01" data-axis="x" title="米；按住左右拖动实时调（1px=0.01m）"><label class="lck" title="锁定 X 位置"><input type="checkbox" data-lock-axis="0">锁</label>
      <span class="ax">Y</span><input type="number" step="0.01" data-axis="y" title="米；按住左右拖动实时调（1px=0.01m）"><label class="lck" title="锁定 Y 位置"><input type="checkbox" data-lock-axis="1">锁</label>
      <span class="ax">Z</span><input type="number" step="0.01" data-axis="z" title="米；按住左右拖动实时调（1px=0.01m）"><label class="lck" title="锁定 Z 位置"><input type="checkbox" data-lock-axis="2">锁</label>
    </div>
    <div class="sect">旋转<b><button class="rbtn" id="rotZ90" type="button" title="沿场景 Z 轴（竖直轴）从上方看顺时针转 90°">Z旋转90</button><button class="rbtn" id="rotReset" type="button" title="回到场景文件里记的旋转">重置</button></b></div>
    <div class="scale" id="rotRow">
      <span class="ax">X</span><input type="number" step="1" data-axis="x" title="度；按住左右拖动实时调（1px=0.5°）">
      <span class="ax">Y</span><input type="number" step="1" data-axis="y" title="度；绕 Y 轴旋转">
      <span class="ax">Z</span><input type="number" step="1" data-axis="z" title="度；绕 Z 轴旋转">
    </div>
    <div class="sect">整件<b id="wholeTag">跟随材质</b></div>
    <div id="wholeParams"></div>
    <div class="sect">光源<b id="bindTag">未绑定</b></div>
    <div id="bindBox"></div>`;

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
    wireBindBox(it, proxy, asset);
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
  /* bounds / bracket 几何都在**资产坐标**（Y-up），代理矩阵是世界坐标（Z-up）。
     和库里 mesh 的 `item.matrix × asset.fix` 一样，中间必须补一次资产换轴，
     否则中心平移会落到进深轴、框的"高"也会躺在进深方向。 */
  selRoot.matrix.copy(proxy.matrix).multiply(ASSET_Y_TO_Z).multiply(selLocal);
  selRoot.matrixWorldNeedsUpdate = true;
  selRoot.visible = true;
  /* 深度代理用真实几何 + 同一份资产换轴（不外扩），自遮挡才准 */
  selDepth.geometry = asset.geometry;
  selDepthRoot.matrix.copy(proxy.matrix).multiply(ASSET_Y_TO_Z);
  selDepthRoot.matrixWorldNeedsUpdate = true;
  selDepthRoot.visible = true;
  updateSlotBox();
}

const setSelected = (id) => {
  /* 单选会清掉多选：两套选中态不能并存（卡片只有一块，语义也互斥） */
  if (multiIds.size) {
    multiIds.clear();
    multiBase = null;
    updateMultiBoxes();
  }
  if (id === selectedId) return;
  selectedId = id;
  posEl = null;
  /* 物件和灯共用右侧同一块位置：选了物件就收起灯卡 */
  if (id != null) lampEditor?.select(null);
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

/** 多选态下切换一件：已选则移出，未选则加入。灯卡随之收起。
 *
 *  从单选进入多选时，**当前单选的那件也算进来** —— 用户的心智是"我已经选了 A，
 *  再加 B 和 C"，不是"A 被顶掉了"。第一版没带，导致覆盖材质时 A 不生效
 *  （表现：只有第 2 个及以后的变了）。 */
const toggleMulti = (id) => {
  const wasEmpty = multiIds.size === 0;
  if (wasEmpty && selectedId != null && selectedId !== id) multiIds.add(selectedId);
  if (multiIds.has(id)) multiIds.delete(id); else multiIds.add(id);
  /* 多选集合变了 → 之前那次覆盖的选择框失效（见 multiBase 的注释） */
  multiBase = null;
  lampEditor?.select(null);
  if (multiIds.size === 0) {
    /* 退到 0 件：回到"什么都没选"，卡片收起 */
    selRoot.visible = false;
    selDepthRoot.visible = false;
    slotRoot.visible = false;
    cardEl.classList.add('hide');
    updateMultiBoxes();
    return;
  }
  selRoot.visible = false;
  selDepthRoot.visible = false;
  slotRoot.visible = false;
  selectedId = null;
  renderCard();
  updateMultiBoxes();
};

/** 多选时每件各画一个角标（复用选中的那套蓝框材质与几何缓存）。
 *  尺寸必须用**局部**包围盒 + 外扩 12mm，和单选完全一个口径：代理矩阵里本来就带
 *  缩放/旋转，用世界尺寸再乘矩阵等于把缩放乘两次（旋转过的物件框会飞到别处）。 */
const multiRoots = [];
function updateMultiBoxes() {
  const ids = [...multiIds];
  while (multiRoots.length < ids.length) {
    const g = new THREE.Group();
    g.matrixAutoUpdate = false;
    const solid = new LineSegments2(new LineSegmentsGeometry(), selMat);
    solid.frustumCulled = false;
    solid.renderOrder = 20;
    g.add(solid);
    g.visible = false;
    renderer.overlay.add(g);
    multiRoots.push({ g, solid });
  }
  multiRoots.forEach((m, i) => {
    const id = ids[i];
    const proxy = id != null ? proxies.get(id) : null;
    const item = id != null ? itemsById.get(id) : null;
    const asset = proxy && item ? assets[item.asset] : null;
    if (!proxy || !asset) { m.g.visible = false; return; }
    const b = asset.bounds;
    const local = [0, 1, 2].map((k) => Math.abs(b[1][k] - b[0][k]) + 0.024);
    m.solid.geometry = bracketGeometry(local[0], local[1], local[2]);
    const c = [0, 1, 2].map((k) => (b[1][k] + b[0][k]) / 2);
    m.g.matrix.copy(proxy.matrix).multiply(ASSET_Y_TO_Z)
      .multiply(new THREE.Matrix4().makeTranslation(c[0], c[1], c[2]));
    m.g.matrixWorldNeedsUpdate = true;
    m.g.visible = true;
  });
}

/* ── 删除 / 复制物件 ───────────────────────────────────────────────────
 * 两者都改的是"场景 JSON 这份真相"，然后照例整场重装配：setScene 是所有权
 * 移交，旧几何/贴图不能复用，所以没有"往库里插一件/删一件"的增量接口。
 * 动 spec 之前先 syncSpec()：拖动、材质、覆盖这些还没落盘的编辑要一起带到
 * 拷贝里，原件的编辑也不能因为删掉另一件而丢。
 */
let sceneMutating = false;

/** 相机正前方与地面（场景 z=0）的交点，返回场景坐标的 [x,y,0] */
function cameraGroundPoint() {
  camera.updateMatrixWorld();
  const dir = new THREE.Vector3();
  camera.getWorldDirection(dir);
  let hit = null;
  if (dir.z < -1e-4) {
    const t = -camera.position.z / dir.z;
    if (t > 0 && t < 1e4) hit = camera.position.clone().addScaledVector(dir, t);
  }
  /* 相机几乎平视 / 朝上时射线打不到地面：退到相机目标点的地面投影 */
  if (!hit) hit = new THREE.Vector3(controls.target.x, controls.target.y, 0);
  return [round4(hit.x), round4(hit.y), 0];
}

/** 把物件的最低点贴到地面：bounds 的 8 个角过一遍完整矩阵（含旋转/缩放） */
function restOnGround(item) {
  const b = assets[item.asset]?.bounds;
  if (!b) return;
  const m = new THREE.Matrix4().fromArray(matrixOf(item)).multiply(ASSET_Y_TO_Z);
  const v = new THREE.Vector3();
  let minZ = Infinity;
  for (const x of [b[0][0], b[1][0]]) {
    for (const y of [b[0][1], b[1][1]]) {
      for (const z of [b[0][2], b[1][2]]) {
        minZ = Math.min(minZ, v.set(x, y, z).applyMatrix4(m).z);
      }
    }
  }
  if (Number.isFinite(minZ)) item.pos[2] = round4(item.pos[2] - minZ);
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
  /* 绑定光源跟着复制：它是物件的一部分（`deepClone(src)` 已经拷了一份），
     不需要重映射 —— 它靠"自己是哪个物件的 light"定位，不靠 id 反查。 */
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

/** 世界尺寸：局部包围盒 × 矩阵各轴缩放。
    bounds 是资产坐标（Y-up：y 是进深、z 是高度），面板显示的是世界 Z-up，
   所以 y / z 的跨度要先对调，否则"0.75 × 0.97"会显示成"0.97 × 0.75"。 */
const worldSize = (matrixArr, b) => {
  const m = new THREE.Matrix4().fromArray(matrixArr);
  const s = [0, 0, 0].map((_, i) => new THREE.Vector3().setFromMatrixColumn(m, i).length());
  const span = [
    Math.abs(b[1][0] - b[0][0]),
    Math.abs(b[1][2] - b[0][2]),
    Math.abs(b[1][1] - b[0][1]),
  ];
  return span.map((v, i) => v * s[i]);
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
  selRoot.matrix.copy(proxy.matrix).multiply(ASSET_Y_TO_Z).multiply(selLocal);
  selRoot.matrixWorldNeedsUpdate = true;
  /* 深度代理跟着走同一份矩阵，否则拖完物件后自遮挡会错位 */
  selDepthRoot.matrix.copy(proxy.matrix).multiply(ASSET_Y_TO_Z);
  selDepthRoot.matrixWorldNeedsUpdate = true;
  if (slotRoot.visible) {
    slotRoot.matrix.copy(proxy.matrix).multiply(ASSET_Y_TO_Z).multiply(slotLocal);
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
    /* 顶点取自资产几何（Y-up），先转进世界 Z-up 再乘物件矩阵 */
    _v.copy(pt).applyMatrix4(ASSET_Y_TO_Z).applyMatrix4(m);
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

/* ── 灯的选中与拖动 ─────────────────────────────────────
 * 和物件共用同一套指针流程，但没有"模式"：按下时先问灯的图标（它画在最上层、
 * 又小又精确），没打中再走物件那条路。所以一只鼠标既能摆家具也能拖灯。 */
let lampDrag = null;   // { slot, plane, startPoint, startPos }

function selectLamp(slot) {
  /* 不同时选中灯和物件：卡片只有一张，两个选中态会让"Del 删的是谁"变得含糊 */
  setSelected(null);
  lampEditor?.select(slot);
}

/* ── 灯的增删与换型 ─────────────────────────────────────────────
 * 库把灯槽数量和类型钉在 setScene（setLights 只能改参数），所以这三件事都要
 * 先把编辑中的值同步回场景文件，再整场重建；重建后 lampEditor.reinit 会从
 * 新槽位表重新认亮度与曲线。太阳/半球光归顶部时间条，不在这里增删。 */
function editableLampSlots() {
  /* 太阳/半球光归顶部时间条，不在这里增删；绑定灯也照样能在这个列表里选 */
  return flatLightRefs()
    .filter((r) => r.spec.type !== 'sun' && r.spec.type !== 'hemi')
    .map((r) => r.slot);
}

async function addLight() {
  if (!lightGizmos.visible || sceneMutating) return;
  sceneMutating = true;
  try {
    syncSpec();
    const p = cameraGroundPoint();
    /* 新灯插在**自由灯表的末尾**，不是扁平表的末尾 —— 扁平表后面是绑定灯，
       插到那里会变成一个没有宿主的"绑定灯"，展平时直接消失。 */
    spec.lights.slots.push({
      type: 'point',
      color: '#ffd2a1',
      intensity: 5,
      pos: [p[0], p[1], 2.2],
      distance: 4.5,
      decay: 2,
    });
    const slot = spec.lights.slots.length - 1;
    await reloadScene();
    selectLamp(slot);
    edStatus('已添加点光源（相机前方地面上方 2.2 m）', 'ok');
  } catch (e) {
    edStatus(`添加光源失败：${e.message}`, 'err');
  } finally {
    sceneMutating = false;
  }
}

async function deleteLight(slot = lampEditor?.selected) {
  if (!lightGizmos.visible || sceneMutating || slot == null) return;
  const ref = flatLightAt(slot);
  const old = ref?.spec;
  if (!old || old.type === 'sun' || old.type === 'hemi') return;
  /* 绑定灯只能从物件卡片上解绑（它属于那件物件）；这里只删自由灯，
     而且是在**自由灯表**里删，不碰扁平下标。 */
  if (ref.owner) {
    edStatus(`这盏灯跟着「${ref.owner.label ?? ref.owner.id}」，请在物件卡片上解绑`, 'warn');
    return;
  }
  const freeIdx = spec.lights.slots.indexOf(old);
  if (freeIdx < 0) return;
  sceneMutating = true;
  try {
    syncSpec();
    spec.lights.slots.splice(freeIdx, 1);
    lampEditor?.select(null);
    await reloadScene();
    const left = editableLampSlots();
    const next = left[Math.min(freeIdx, left.length - 1)] ?? null;
    if (next != null) selectLamp(next);
    edStatus('已删除光源', 'ok');
  } catch (e) {
    edStatus(`删除光源失败：${e.message}`, 'err');
  } finally {
    sceneMutating = false;
  }
}

/**
 * 换灯型。`keepItemCard` = 这次是从**物件卡片**发起的，重装配之后要把物件选回来
 * 而不是转去选灯：卡片是从那儿打开的，转走等于把用户刚做的操作从眼前抽走。
 */
async function changeLightType(slot, type, { keepItemCard = false } = {}) {
  /* `lightGizmos.visible` 这条门禁只对**光源卡片**有意义（那个入口本身就在
     光源编辑里）。从物件卡片换灯型时用户根本没收看光源实体，不该被拦住。 */
  if (!keepItemCard && !lightGizmos.visible) return;
  if (sceneMutating || slot == null) return;
  if (!['point', 'spot', 'area'].includes(type)) return;
  const ref = flatLightAt(slot);
  const old = ref?.spec;
  if (!old || old.type === type || old.type === 'sun' || old.type === 'hemi') return;
  sceneMutating = true;
  try {
    syncSpec();
    const live = renderer.describe().lights.find((l) => l.slot === slot)?.value ?? {};
    const pos = old.pos ?? live.pos ?? [0, 0, 2.2];
    const next = {
      type,
      color: old.color ?? '#ffffff',
      intensity: old.intensity ?? 5,
      /* 位置锁是用户意图，不随灯型切换丢掉 */
      ...(old.lockPos ? { lockPos: [...old.lockPos] } : {}),
      ...(old.mood ? { mood: old.mood } : {}),
    };
    if (type === 'point') {
      next.pos = pos;
      /* 点光现在也能投影；从聚光换过来时保留用户的投影意愿，别偷偷改掉 */
      next.shadow = old.shadow === true;
      next.distance = old.distance ?? 5;
      next.decay = old.decay ?? 2;
    } else if (type === 'spot') {
      next.pos = pos;
      /* 朝向只由 XY 旋转量控制；旧场景留下 target 就换算一次，之后不再写 target */
      next.rot = old.rot ? old.rot.slice(0, 2)
        : (old.target ? rotFromTarget(pos, old.target) : [0, 0]);
      /* 投影意愿跟着走；从面光换过来时 old.shadow 不存在，默认关 */
      next.shadow = old.shadow === true;
      next.angle = old.angle ?? Math.PI / 6;
      next.penumbra = old.penumbra ?? 0.4;
      next.distance = old.distance ?? 8;
      next.decay = old.decay ?? 2;
    } else {
      /* 面光：位置 + 宽长 + 三轴旋转；matrix 同步留一份给老读取路径 */
      next.pos = pos;
      next.size = old.size ?? [1.2, 0.8];
      next.rot = old.rot ?? [0, 0, 0];
      next.matrix = new THREE.Matrix4().compose(
        new THREE.Vector3(...pos),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(next.rot[0], next.rot[1], next.rot[2] ?? 0, 'YXZ')),
        new THREE.Vector3(1, 1, 1),
      ).toArray();
    }
    /* 换型只换参数集：绑定灯换型后仍然是绑定灯（相对位姿保留），
       所以写回它自己那一格，不搬去自由灯表。 */
    if (ref.owner) {
      /* 相对位姿留着；绝对量不能带进 items[].light */
      const rel = {
        ...next,
        pos: ref.spec.pos,
        ...(ref.spec.rot ? { rot: ref.spec.rot } : {}),
      };
      delete rel.matrix;
      delete rel.target;
      ref.owner.light = rel;
    } else {
      spec.lights.slots[spec.lights.slots.indexOf(old)] = next;
    }
    lampEditor?.select(null);
    await reloadScene();
    if (keepItemCard && ref.owner) setSelected(ref.owner.id);
    /* 换型后相对位姿保留，槽位号也不变（展平顺序只由 items 顺序决定），照原槽选回去 */
    else selectLamp(slot);
    edStatus(`已切换为${{ point: '点光', spot: '聚光', area: '面光' }[type]}`, 'ok');
  } catch (e) {
    edStatus(`切换灯型失败：${e.message}`, 'err');
  } finally {
    sceneMutating = false;
  }
}

/* ── 物件内嵌光源：绑定 / 解绑 / 绑定态参数 ───────────────────────
 *
 * 绑定 = 在 `spec.items[j].light` 上放一条相对位姿。**不需要重建场景**：
 * 展平只是在装配时把绑定灯追加到槽位表末尾，而灯的数量变了就要 setScene……
 * 所以「作为光源」这一次操作仍然要整场重建（库不允许运行时增删灯槽），
 * 之后拖动物件、改相对偏移都只走 setLights，是流畅的。
 */

/** 新绑定光源的出厂值：按灯型给一套能看见的默认 */
function defaultBoundLight(type) {
  const common = { type, color: '#ffd2a1', intensity: 5 };
  if (type === 'point') return { ...common, pos: [0, 0, 0.15], distance: 4.5, decay: 2, shadow: false };
  if (type === 'spot') {
    /* 筒灯：默认朝下（rot 0,0 → 局部 -Z，Z-up 下就是 -z） */
    return { ...common, pos: [0, 0, 0.08], rot: [0, 0], angle: Math.PI / 4, penumbra: 0.4, distance: 6, decay: 2, shadow: true };
  }
  /* 面光：灯罩。宽高先给个中性值，用户可以用「用物件尺寸」一键灌进去 */
  return { ...common, pos: [0, 0, 0.05], rot: [0, 0, 0], size: [0.4, 0.4], shadow: false };
}

/**
 * 物件挂一盏光源（或改它的灯型）。
 *
 * 位置基准用**物件包围盒的顶面中心**，不是原点：原点常常在脚底，
 * 灯挂在原点会钻进地板。用户填的是相对偏移，所以这只是个起点，能随手改。
 */
async function bindLightToItem(itemId, type) {
  if (sceneMutating || !itemId) return;
  const it = spec.items.find((p) => p.id === itemId);
  if (!it) return;
  const asset = assets[it.asset];
  const proxy = proxies.get(itemId);
  if (!asset || !proxy) return;

  sceneMutating = true;
  try {
    syncSpec();
    const light = defaultBoundLight(type);
    /* 顶面中心（局部坐标）：包围盒在资产坐标（Y-up）里，换轴后 z 才是高度 */
    const b = asset.bounds;
    if (b) {
      const [, max] = b;
      const top = new THREE.Vector3(
        (b[0][0] + max[0]) / 2, (b[0][1] + max[1]) / 2, max[2],
      ).applyMatrix4(ASSET_Y_TO_Z);
      light.pos = [top.x, top.y, top.z];
    }
    /* 框内尺寸直接灌进面光：灯罩的发光面就是这个面 */
    if (type === 'area' && b) {
      const size = worldSize(proxy.matrix.toArray(), b);
      light.size = [Math.max(0.05, size[0] * 0.9), Math.max(0.05, size[1] * 0.9)];
    }
    it.light = light;
    await reloadScene();
    /* 装配会清掉选中（`onSceneReloaded` → setSelected(null)）。绑定是在**这件物件**
       上做的操作，用户的注意力还在这张卡片上 —— 把它选回来，否则卡片当场消失，
       看起来像"点了勾选什么都没发生"。 */
    setSelected(itemId);
    updateSelectionUi();
    /* 这里**故意不**调 `selectLamp`：绑定是从物件卡片发起的，卡片要留在物件上、
       就地变成"已绑定"的样子。转去选灯会让这张卡片消失，等于把用户刚做的操作
       从眼前抽走。想看灯的配置，卡片里有"去光源编辑"的入口。 */
    edStatus(`「${it.label ?? itemId}」已作为${{ point: '点光', spot: '聚光', area: '面光' }[type]}`
      + '（拖动这件物件，光会跟着走）', 'ok');
  } catch (e) {
    delete it.light;
    edStatus(`绑定光源失败：${e.message}`, 'err');
  } finally {
    sceneMutating = false;
  }
}

/**
 * 解绑：把当前**派生出来的世界位姿**烘焙成绝对灯，再塞回自由灯表。
 *
 * 不烘焙的话灯会当场跳回场景文件里那个相对值 —— 用户看到的是"点了解绑，灯飞了"。
 * 插到 `lights.slots` 末尾而不是原位：`items` 的顺序就是展平顺序，往回插会
 * 让所有绑定灯的下标整体前移。
 */
async function unbindLight(slot) {
  if (sceneMutating) return;
  const ref = flatLightAt(slot);
  if (!ref?.owner) return;
  const { owner } = ref;
  sceneMutating = true;
  try {
    syncSpec();
    /* 当前位置与朝向：优先用库里的真值（可能刚被拖动/曲线改过），退回展平结果 */
    const live = renderer.describe().lights.find((l) => l.slot === slot)?.value ?? {};
    const w = boundLightWorld(proxyMatrixOf(owner.id), ref.spec);
    const baked = { ...ref.spec };
    delete baked.pos;
    delete baked.rot;
    baked.pos = live.pos ?? w.pos;
    if (ref.spec.type === 'spot') baked.rot = (live.rot ?? w.rot).slice(0, 2);
    else if (ref.spec.type === 'area') baked.rot = live.rot ?? w.rot;

    delete owner.light;
    spec.lights.slots.push(baked);
    await reloadScene();
    selectLamp(spec.lights.slots.length - 1);
    edStatus(`已解绑「${owner.label ?? owner.id}」的光源，位置与朝向已保留`, 'ok');
  } catch (e) {
    edStatus(`解绑失败：${e.message}`, 'err');
  } finally {
    sceneMutating = false;
  }
}

/** 物件的世界矩阵（场景坐标）。没有代理（已删除/未装配）时退回场景文件里的值 */
const proxyMatrixOf = (itemId) => {
  const proxy = proxies.get(itemId);
  if (proxy) return proxy.matrix.toArray();
  const it = spec.items.find((p) => p.id === itemId);
  return it ? matrixOf(it) : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
};

/** 改绑定灯的相对位姿（物件卡片上那几个输入框）。只改 spec + 立刻推一次 */
function setBoundLightRel(itemId, rel) {
  const it = spec.items.find((p) => p.id === itemId);
  const b = boundLightOf(it);
  if (!b) return;
  Object.assign(b, rel);
  syncBoundLights();
  /* 基线被上一步更新过，这里强制再推一次：相对量改了但物件没动，
     只靠矩阵 diff 是发现不了的（矩阵没变，灯却该动） */
  const slot = flatLightRefs().find((r) => r.owner?.id === itemId)?.slot;
  if (slot == null) return;
  const w = boundLightWorld(proxyMatrixOf(itemId), b);
  const patch = boundLightPatch(itemId, slot, b.type, w);
  const w2 = renderer.setLights({ slots: [patch] });
  if (w2.length) warnings.push(...w2);
  lightGizmos.updateSlot(slot, patch);
}

const planeHit = (e, plane) => {
  setRay(e);
  const p = new THREE.Vector3();
  return raycaster.ray.intersectPlane(plane, p) ? p : null;
};

/** 拖动平面：过目标点、**面向相机**。射线交点在三个世界轴上都有分量，
 *  逐轴锁掩码才能真的挡住被锁的轴；钉在水平面上时 Z 恒为常量，Z 永远拖不动。 */
const facingPlane = (point) => {
  const n = new THREE.Vector3();
  camera.getWorldDirection(n);
  return new THREE.Plane().setFromNormalAndCoplanarPoint(n, point);
};

function startLampDrag(e, slot) {
  const d = renderer.describe().lights.find((l) => l.slot === slot);
  if (!d?.value.pos) return;
  /* 绑定灯的绝对位置是**算出来的**（物件矩阵 × 相对量），在视口里拖它没有意义：
     要么改相对量、要么动物件。放过它，就走下面那条"只选中、不拖"的路。
     判据用扁平表，不看 `describe()` —— 后者只认渲染数据，不知道"灯属于谁"。 */
  if (flatLightAt(slot)?.owner) return;
  const pos = d.value.pos;
  const plane = facingPlane(new THREE.Vector3(...pos));
  const hit = planeHit(e, plane);
  if (!hit) return;
  lampDrag = {
    slot, plane, startPoint: hit, startPos: [...pos],
    locks: lampEditor?.locks(slot) ?? [false, false, false],
  };
  controls.enabled = false;
  canvas.setPointerCapture(e.pointerId);
  e.stopPropagation();
}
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
  /* 灯优先：图标画在最上层、又小又精确，用户看到它在哪儿就会去点它。
     没显示光源时 hitTest 恒为 null，物件的老路子一点不受影响（不互斥是这个意思）。 */
  const lampSlot = lightGizmos.hitTest(e.clientX, e.clientY);
  if (lampSlot != null) {
    selectLamp(lampSlot);
    /* 按下就选中并准备拖动这盏灯：不进物件那条"按下只做预备"的路。
       绑定灯不动（`startLampDrag` 会自己放过）：它的位置属于宿主物件，
       在视口里拖等于改一个下次装配就会被覆盖的临时值。选中照常，好去看它的参数。 */
    startLampDrag(e, lampSlot);
    return;
  }
  setRay(e);
  const hit = raycaster.intersectObjects(pickables, false)[0];
  if (!hit) {
    /* 空白处按下：**不能**立刻取消选中 —— 这一次手势很可能只是转视角。
       和点未选中物件同一个口径：按下只做预备，松手时没越过阈值才算"点击空白"
       （这时才取消选中），越过阈值就是转视角，选中状态原样留着。 */
    press = { id: null, mode: 'blank', x: e.clientX, y: e.clientY, moved: false };
    return;
  }

  const proxy = hit.object;
  /* Ctrl/⌘ + 点击：多选增减。多选态下**一律**走这条路 —— 拖动在多选里没有定义，
     所以按下时不关相机、不捕获指针，和"没选中"一样交给 OrbitControls。 */
  if (e.ctrlKey || e.metaKey) {
    press = { id: proxy.name, mode: 'multi', x: e.clientX, y: e.clientY, moved: false };
    return;
  }
  /* 固定壳体：能点选（改材质 / 开关门），但**不能拖** ——
     按下时和"没选中"一样交给 OrbitControls，拖动就是转视角。 */
  const fixed = itemsById.get(proxy.name)?.fixed === true;
  /* 多选态下点普通物件 = 退出多选、选中这一件（setSelected 会清多选） */
  if (proxy.name !== selectedId || fixed) {
    /* 没选中：让 OrbitControls 照常接管这次按下 —— 一动就是转视角。
       我们不能关 controls，也不能吞掉 pointerdown。 */
    press = { id: proxy.name, mode: 'camera', x: e.clientX, y: e.clientY, moved: false };
    return;
  }

  /* 已选中：准备拖动物体。先算好面向相机的拖动平面，再挡掉 OrbitControls 的按下，
     否则同一次手势会既拖物体又转相机。 */
  const startMatrix = proxy.matrix.clone();
  const plane = facingPlane(new THREE.Vector3().setFromMatrixPosition(startMatrix));
  const startPoint = new THREE.Vector3();
  if (!raycaster.ray.intersectPlane(plane, startPoint)) return;
  press = {
    id: proxy.name, mode: 'object', proxy, startMatrix, startPoint, plane,
    locks: posLocksOf(itemsById.get(proxy.name)),
    x: e.clientX, y: e.clientY, moved: false,
  };
  controls.enabled = false;               // 拖动物体时相机不转（松手恢复）
  canvas.setPointerCapture(e.pointerId);
  e.stopPropagation();                    // capture 阶段挡住 canvas 上的 OrbitControls
}, true);

canvas.addEventListener('pointermove', (e) => {
  if (lampDrag) {
    const p = planeHit(e, lampDrag.plane);
    if (p) {
      /* 面向相机的平面：位移在三个世界轴上都有分量，锁哪轴就把哪轴分量抹掉。
         于是「没锁的轴都能拖」——垂直拖能抬 Z，锁 XY 后只剩 Z 在动。 */
      const delta = p.sub(lampDrag.startPoint);
      const locks = lampDrag.locks;
      const pos = [
        locks[0] ? lampDrag.startPos[0] : lampDrag.startPos[0] + delta.x,
        locks[1] ? lampDrag.startPos[1] : lampDrag.startPos[1] + delta.y,
        locks[2] ? lampDrag.startPos[2] : lampDrag.startPos[2] + delta.z,
      ];
      /* 只拖位置：聚光朝向由 rot 决定，库会把派生 target 一起平移 */
      lampEditor?.dragTo(lampDrag.slot, pos);
      /* 把图上那盏灯和卡片上的数字一起挪过去：拖的时候"画到哪就是哪" */
      lightGizmos.moveTo(lampDrag.slot, pos);
      lampEditor?.refreshPos(pos);
    }
    return;
  }
  if (!press) {
    /* 悬停反馈：能拖的显示抓手，已选中的显示"可抓"，其余指针（壳体不可拖，只给 pointer） */
    /* 灯图标在最上层，先判它：绑定灯不可拖，给的不是抓手而是普通指针 */
    const hoverLamp = lightGizmos.hitTest(e.clientX, e.clientY);
    if (hoverLamp != null) {
      canvas.style.cursor = flatLightAt(hoverLamp)?.owner ? 'pointer' : 'grab';
      return;
    }
    setRay(e);
    const hit = raycaster.intersectObjects(pickables, false)[0];
    canvas.style.cursor = !hit ? 'default' : (hit.object.name === selectedId ? 'grab' : 'pointer');
    return;
  }
  if (!press.moved) {
    const dx = e.clientX - press.x, dy = e.clientY - press.y;
    if (dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return;   // 3px 内仍算"还没动"
    press.moved = true;
    if (press.mode === 'camera' || press.mode === 'multi' || press.mode === 'blank') {
      /* 没选中的物件（以及所有固定壳体、多选手势、空白处按下）：这点位移归
         OrbitControls，既不动物体也不改选中 */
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
  /* 面向相机的平面：三个世界轴都有位移分量。锁哪轴抹掉哪轴，没锁的轴照常拖。 */
  const locks = drag.locks ?? [false, false, false];
  const dx = locks[0] ? 0 : delta.x;
  const dy = locks[1] ? 0 : delta.y;
  const dz = locks[2] ? 0 : delta.z;
  const m = new THREE.Matrix4().makeTranslation(dx, dy, dz).multiply(drag.startMatrix);
  drag.proxy.matrix.copy(m);
  /* 拾取代理不在场景图里，没人替它更新矩阵 —— 只写 matrix 的话，
     matrixWorld 会一直停在拖动前的位置，松手后射线仍打旧位置
     （表现：再选中必须在原地点一下，然后才"跳"到新位置）。
     所以这里必须自己调一次 updateMatrixWorld。 */
  drag.proxy.updateMatrixWorld(true);
  renderer.setTransforms([{ id: drag.id, matrix: m.toArray() }]);
}, true);

const endPointer = (e) => {
  if (lampDrag) {
    /* 拖灯结束：恢复相机、落盘、刷新卡片上的坐标数字 */
    if (e?.pointerId != null && canvas.hasPointerCapture(e.pointerId)) {
      canvas.releasePointerCapture(e.pointerId);
    }
    controls.enabled = true;
    lampDrag = null;
    lampEditor?.endDrag();
    return;
  }
  if (!press && !drag) return;
  if (drag) renderer.endInteractive();
  /* Ctrl/⌘ + 点击：多选增减（越过阈值的那次是转视角，不改选中） */
  if (press && press.mode === 'multi' && !press.moved && e?.type !== 'pointercancel') {
    toggleMulti(press.id);
  }
  /* 空白处：只有"松手时还没越过阈值"才算点击空白（取消选中）；
     越过阈值的那次是转视角，选中状态原样留着。 */
  if (press && press.mode === 'blank' && !press.moved && e?.type !== 'pointercancel') {
    setSelected(null);
  }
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
  controls.update();
  const dt = clock.getDelta();
  tickDoor();
  /* 动画件的整件矩阵来自代理（拖动/面板改的），每帧同步给节点树根；
     节点动画由库的 render(dt) 内部 mixer 推进，这里不再自己算时间。 */
  for (const root of renderer.actors.children) {
    if (!root.name.startsWith('actor:')) continue;
    const proxy = proxies.get(root.name.slice(6));
    if (!proxy) continue;
    /* 代理矩阵是世界矩阵（场景坐标），节点树是 Y-up 的资产层级：
       同步时必须补上资产换轴，否则每帧都把挂载时乘的那次冲掉（吊扇会立起来）。 */
    root.matrix.copy(proxy.matrix).multiply(ASSET_Y_TO_Z);
    root.matrixWorldNeedsUpdate = true;
  }
  /* 绑定灯跟随：物件这一帧动过（拖动 / 面板输入 / 动画 / 门）就重算一次光的世界位姿。
     diff 为空时不发补丁 —— 静止场景零开销。必须在 render 之前：不然光的位移会晚一帧。 */
  syncBoundLights();
  updateDust(dt);
  lightGizmos.update();
  renderer.render(dt);
  updateSelectionUi();
  if (++frames % 20 === 0 && !hudFrozen) {
    const s = renderer.stats;
    /* 缓冲尺寸 = CSS × 像素比：它才是 GPU 真正的填充量，"掉帧"的大头都在这 */
    const bw = canvas.width, bh = canvas.height;
    hudBase = `客厅 + 书房 · 物件 ${s.items} → mesh ${s.meshes}（实例组 ${s.groups}，${s.instances} 件）· 材质 ${s.materials} · draw ${s.drawCalls}`
      + ` · 动画 ${s.animations.active}/${s.animations.items}\n`
      + `缓冲 ${bw}×${bh} · 像素比 ${(bw / Math.max(1, canvas.clientWidth)).toFixed(2)}`
      + ` · 三角 ${s.triangles} · 重建 ${s.rebuilds} · 告警 ${warnings.length}\n`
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

/* ── 浮尘 ────────────────────────────────────────────────────────────
 *
 * 挂在 `renderer.actors` 上：它参与遮挡（被沙发/墙挡住）和 draw call 统计，
 * 但不进 IR 的账 —— 正是"库表达不了、又要跟场景一起渲染"的那一类东西。
 *
 * 体积盒按这个房间的墙定死（x 4.06、层高 2.6、进深 2.06）。窗洞参数和雾用同一份
 * （IR 的 atmosphere.fog.aperture，库已经把它换算到世界口径），这样尘和光柱同源，
 * 不会出现"光柱在左边、浮尘亮在右边"。
 */
const dust = createDust({
  box: { min: [-4.02, -2.02, 0.02], max: [4.02, 2.02, 2.58] },
  window: {
    normal: [0, 1, 0], u: [1, 0, 0], v: [0, 0, 1],
    at: 1.98, rect: [-3.42, 0.88, -0.98, 2.22], soft: 0.3,
  },
  params: { gain: 0.16, size: 1, speed: 1 },
});
renderer.actors.add(dust.points);
const dustState = { on: true, gain: 0.16, size: 1, speed: 1 };
dust.points.visible = dustState.on;

/* ── 浮尘：自定义控件（不在 describe 里，它是场景道具不是渲染参数） ──
 *
 * 放"雾与光轴"那一节里：它和光柱是同一件事（被窗光照亮的空气）。
 * 三个滑杆都是 uniform，拖动零成本。
 */
{
  const sec = [...document.querySelectorAll('#panelBody .sec')]
    .find((x) => x.querySelector('.seclab')?.textContent === '雾与光轴');
  const body = sec?.querySelector('.secbody');
  if (body) {
    const wrap = document.createElement('div');
    wrap.className = 'bgp';
    wrap.innerHTML = `
      <div class="row chk"><label><input type="checkbox" id="dustOn" checked><span>浮尘</span></label></div>
      <div class="row"><span>浮尘亮度</span><input type="range" id="dustGain" min="0" max="1" step="0.01"><span class="val"></span></div>
      <div class="row"><span>浮尘粒径</span><input type="range" id="dustSize" min="0.3" max="3" step="0.1"><span class="val"></span></div>
      <div class="row"><span>浮尘速度</span><input type="range" id="dustSpeed" min="0" max="3" step="0.1"><span class="val"></span></div>`;
    body.appendChild(wrap);

    const onEl = wrap.querySelector('#dustOn');
    const gainEl = wrap.querySelector('#dustGain');
    const sizeEl = wrap.querySelector('#dustSize');
    const speedEl = wrap.querySelector('#dustSpeed');
    const sync = () => {
      onEl.checked = dustState.on;
      gainEl.value = String(dustState.gain);
      sizeEl.value = String(dustState.size);
      speedEl.value = String(dustState.speed);
      gainEl.nextElementSibling.textContent = dustState.gain.toFixed(2);
      sizeEl.nextElementSibling.textContent = dustState.size.toFixed(1);
      speedEl.nextElementSibling.textContent = dustState.speed.toFixed(1);
      for (const el of [gainEl, sizeEl, speedEl]) el.disabled = !dustState.on;
      wrap.classList.toggle('off', !dustState.on);
    };
    onEl.addEventListener('change', () => {
      dustState.on = onEl.checked;
      dust.points.visible = dustState.on;
      sync();
    });
    gainEl.addEventListener('input', () => {
      dustState.gain = Number(gainEl.value);
      dust.setParams({ gain: dustState.gain });
      sync();
    });
    sizeEl.addEventListener('input', () => {
      dustState.size = Number(sizeEl.value);
      dust.setParams({ size: dustState.size });
      sync();
    });
    speedEl.addEventListener('input', () => {
      dustState.speed = Number(speedEl.value);
      dust.setParams({ speed: dustState.speed });
      sync();
    });
    sync();
  }
}


/** 把相机/视口/景深/太阳全推给浮尘。太阳方向从时间曲线拿，和主光同一个数 */
function updateDust(dt) {
  if (!dustState.on) return;
  dust.update(dt, camera);
  const s = mood?.snapshot;
  if (s) {
    const el = (s.dir[1] * Math.PI) / 180;
    const az = (s.dir[0] * Math.PI) / 180;
    /* 和库的 directionFromAngles 同一个口径（Z-up：仰角沿 +Z） */
    dust.setSun(new THREE.Vector3(
      Math.cos(el) * Math.sin(az), -Math.cos(el) * Math.cos(az), Math.sin(el),
    ), Math.min(1, s.intensity / 2.6));
    dust.setAmb(s.env);
  }
  const r = renderer.getRenderState().params;
  dust.setDof({
    on: r.dofOn,
    focus: Math.max(0.5, camera.position.distanceTo(controls.target)),
    aperture: r.dofAperture,
    maxCoC: r.dofMaxCoC,
  });
  dust.setViewport(canvas.height, camera.fov);
}

/* ── 复制相机视角 ────────────────────────────────────────────────────
   "我看到什么"要能原样复现：机位、视口、后期/画质参数、选中态、门的开合、
   正在播的动画，一起塞进一段 JSON。贴给协作方后 `__dbg.setView(json)` 就能
   还原同一张图 —— 只报一个"我在沙发前"，两边看到的构图基本对不上。 */
const r3 = (v) => Math.round(v * 1000) / 1000;

/**
 * 渲染参数的**当前值**（扁平一份，键就是 `setRender` 的键）。
 *
 * 以前这里按 `pipeline.` / `quality.` 前缀拆成两份，再交回两个 setter —— 于是
 * 环境与成像那一整块从来没被导出过（发出去别人收到的视角天色是错的）。
 * 现在库自己给快照：`getRenderState()` 每次现算、不缓存，加参数也不用改这里。
 */
function renderNow() {
  return renderer.getRenderState();
}

/** 观看设置：机位 + 渲染参数 + 时刻。**不含场景内容**，发给同事能复现同一张图 */
function currentView() {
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
    render: renderNow(),
    /* 环境时间是画面的一部分：同一个机位、不同时刻，出来是两张完全不同的图 */
    mood: { hour: r3(mood?.hour ?? 0), on: Boolean(mood?.enabled) },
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
  if (v.render) renderer.setRenderState(v.render);
  /* 旧视角（`pipeline` / `quality` 两份）照旧认：老 JSON 贴过来还得能用 */
  if (v.pipeline) renderer.setRender(v.pipeline);
  if (v.quality) renderer.setRender(v.quality);
  /* 时刻要在机位之后、选中之前落：它只写灯与环境，和相机无关，但先摆好画面再截图 */
  if (v.mood && typeof v.mood.hour === 'number') {
    /* 老视角文件没有 `on` 字段：那时只有"跟随时间"这一种，按 true 处理 */
    const follow = v.mood.on !== false;
    mood?.setHour(v.mood.hour, { auto: false });
    mood?.setEnabled(follow);
  }
  /* 对焦距离是派生值（不进快照），恢复后按相机距离重算 */
  renderer.setRender({ dofFocus: Math.max(0.5, camera.position.distanceTo(controls.target)) });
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
  /* 面板回显：外部改了渲染参数以后，滑杆不能还停在旧值上 */
  syncPanelFromRenderer();
  return true;
}

/**
 * 快照里的值回填到面板。**只回填面板显示的那批**（派生参数与 background 不在面板上），
 * 没有滑杆的参数由导出的 JSON 负责带走，面板不管。
 */
function syncPanelFromRenderer() {
  const r = renderer.getRenderState().params;
  for (const p of renderParams) {
    if (!(p.key in r)) continue;
    const v = r[p.key];
    paramState[p.key] = Array.isArray(v) ? [...v] : v;
    syncRowValue(p);
  }
  syncToggles();
  refreshDeps();
  /* 背景是自定义控件，不在 renderParams 里，得单独回显 */
  readBackground();
  /* 背景种类变了，亮度/虚化两行的可用性也跟着变 */
  syncBgUi();
}

document.getElementById('copyView')?.addEventListener('click', async () => {
  const btn = document.getElementById('copyView');
  const v = currentView();
  const ok = await copyText(`${viewLine(v)}\n${JSON.stringify(v)}`);
  flashBtn(btn, ok ? '已复制 ✓' : '复制失败', ok);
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
  /* 灯的可编辑槽：除去太阳与半球光，其余（点/锥/面）都归光源编辑器。
     它们各自的"时刻曲线 × 设置亮度"由 lampEditor.applyAt 落值，mood 不碰。
     增删灯后槽位表会变，重建时用同一个函数重算。 */
  const lampSlots = editableLampSlots();
  if (sun >= 0) {
    mood = createMood({
      renderer,
      slots: { sun, hemi },
      hour: 16.2,
      /* 进来先用**场景文件的布光**（和参考场景一致）；拖时间条或按开关才跟随时间 */
      enabled: false,
      onEnabledChange: (onNow) => {
        if (!onNow) { restoreSceneLights(); return; }
        lampEditor?.setCurvesEnabled(true);
        lampEditor?.applyAt();
      },
      /* 选了程序化天空时，拖时间条就连天空一起变（背景是纯色/贴图时不动） */
      onApply: applySkyFromMood,
      /* 时刻变了：每盏灯按自己的曲线落一次（只写 uniform，拖时间条一帧一次也不贵），
         曲线画布上那条"当前时刻"竖线也跟着走 —— 调曲线时看到的就是这一刻的结果 */
      onLamps: () => {
        lampEditor?.applyAt();
        lampEditor?.redraw();
      },
    });
    lampEditor = createLampEditor({
      renderer,
      slots: lampSlots,
      /* 扁平槽位 → 场景文件里那个活对象：绑定灯落在 `items[].light` 上，
         自由灯落在 `lights.slots[i]`。编辑器不自己猜这个映射。 */
      lightAt: (slot) => flatLightAt(slot),
      isBound: (slot) => Boolean(flatLightAt(slot)?.owner),
      onUnbind: (slot) => unbindLight(slot),
      describeSlot: (slot) => renderer.describe().lights.find((l) => l.slot === slot) ?? null,
      getHour: () => mood?.hour ?? 16.2,
      isReady: () => lampsReady,
      /* 灯的形状参数变了 → 只重画那一盏的辅助线。
         角度在编辑器里是**弧度**（库口径），辅助线要的是度（gizmoGeometry 的 angleDeg）。 */
      onGeomChange: (slot, sent) => {
        const patch = {};
        for (const k of ['distance', 'color', 'pos', 'rot', 'size']) {
          if (k in sent) patch[k] = sent[k];
        }
        if ('angle' in sent) patch.angleDeg = (sent.angle * 180) / Math.PI;
        if (Object.keys(patch).length) lightGizmos.updateSlot(slot, patch);
      },
      /* 增减槽位 / 换灯型必须整场 setScene，库不允许运行时改这两件事 */
      onDelete: (slot) => deleteLight(slot),
      onTypeChange: (slot, type) => changeLightType(slot, type),
    });
    lampEditor.applyAt();
  }
}

await reloadScene().catch(showFatal);
/* 视角在场景之后落：setScene 会把环境重置成 IR 里的值，机位与参数得在它之后才算数 */
if (savedView) applyView(savedView);
else if (spec.env) {
  /* 老仓库没有视角文件：把混在场景里的那几个字段当初始视角（有则用，没有就不动） */
  const legacy = {};
  if (typeof spec.env.background === 'string' || typeof spec.env.background === 'object') {
    legacy.background = spec.env.background;
  }
  if (typeof spec.env.intensity === 'number') legacy.environmentIntensity = spec.env.intensity;
  if (Object.keys(legacy).length) renderer.setRender(legacy);
  syncPanelFromRenderer();
}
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
  /* 绑定光源：验收脚本要能把整条链走一遍（绑 → 拖 → 改相对量 → 解绑）。
     `toggleLights` 不在这里重复定义 —— 下面原有的那一处才是唯一的家，
     对象字面量重复键会静默覆盖，多一份只会误导。 */
  bindLight: (itemId, type) => bindLightToItem(itemId, type),
  unbindLight: (slot) => unbindLight(slot),
  setBoundRel: (itemId, patch) => setBoundLightRel(itemId, patch),
  /** 扁平槽位表：{ slot, id, ownerId }。脚本用它把"哪盏灯"翻译成槽位号 */
  flatLights: () => flatLightRefs().map((r) => ({ slot: r.slot, id: r.id, ownerId: r.owner?.id ?? null })),
  /** 把物件挪到某个世界坐标（等价于一次拖动落点）。只改 x/y，z 保持不变 */
  moveItem: (id, dxy) => {
    const proxy = proxies.get(id);
    const it = spec.items.find((x) => x.id === id);
    if (!proxy || !it) return false;
    const m = proxy.matrix.clone();
    m.elements[12] += dxy[0];
    m.elements[13] += dxy[1];
    proxy.matrix.copy(m);
    proxy.updateMatrixWorld(true);
    renderer.setTransforms([{ id, matrix: m.toArray() }]);
    return true;
  },
  saveView: () => saveView(),
  /* 导出配置：场景 + 视角一份 JSON（复制/下载按钮共用它），检查脚本按它断言往返一致 */
  exportBundle: () => exportBundle(),
  view: () => currentView(),
  syncSpec: () => syncSpec(),
  /* 环境时间：hour() 读当前时刻，set() 摆到某个时刻，snapshot() 是这一刻的全部输出
     （主光方向/颜色/强度、环境强度、曝光、窗光、室内灯系数），检查脚本与出图都用它 */
  mood: {
    hour: () => mood?.hour ?? null,
    /** 是否跟随时间（false = 用场景文件的布光，和参考场景一致） */
    enabled: () => mood?.enabled ?? null,
    follow: (on) => mood?.setEnabled(on),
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
  /** 多选（Ctrl/⌘ + 点击）：toggle 增减一件，ids 读当前多选，clear 清空 */
  multi: {
    toggle: (id) => toggleMulti(id),
    ids: () => [...multiIds],
    clear: () => { multiIds.clear(); multiBase = null; selRoot.visible = false;
      selDepthRoot.visible = false; slotRoot.visible = false; cardEl.classList.add('hide');
      updateMultiBoxes(); },
    base: () => multiBase,
    apply: (base) => applyMultiMaterial(base),
  },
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
  setView: (v) => applyView(v),
  /** 墙体几何：挖孔版本的切换（UI 换材质会自动调；调试口直接 patch 之后要手动调一次） */
  syncWallGeometry: () => syncWallGeometry(),
  wallContacts: () => wallContacts(Object.fromEntries(
    Object.entries(spec.shapes).filter(([, d]) => d.type === 'wall'))),
  wallGeoInfo: () => Object.fromEntries(Object.entries(wallGeos).map(([id, g]) => [id, {
    full: g.full.getAttribute('position').count / 3,
    cut: g.cut ? g.cut.getAttribute('position').count / 3 : null,
    contacts: g.contacts.map((k) => `${k.a}|${k.b}@${'xyz'[k.ax]}=${k.c.toFixed(2)}`),
  }])),
  slotFrame: () => ({
    visible: slotRoot.visible,
    slot: activeSlot,
    key: slotKey,
  }),
  /* 光源实体：验收要能问"画了哪几盏、每种几条线、开没开" */
  lightsGizmos: () => lightGizmos.info(),
  toggleLights: (on) => toggleLights(on),
  /* 临时：木纹调参验证用，等价于在槽位面板里拖一根参数 */
  applySlotParams: (id, slot, params) => {
    const item = spec.items.find((p) => p.id === id);
    if (item) applyParams(item, slot, params);
  },
  /* 光源编辑器：选中一盏灯、锁定 mood、读回每盏灯的"设置亮度 × 曲线" */
  lamp: {
    select: (slot) => selectLamp(slot),
    /* 增删/换型：槽位数量与类型在 setScene 时定死，调试口走和 UI 同一条重建路径 */
    add: () => addLight(),
    remove: (slot) => deleteLight(slot),
    setType: (slot, type) => changeLightType(slot, type),
    slots: () => editableLampSlots(),
    selected: () => lampEditor?.selected ?? null,
    info: () => lampEditor?.info() ?? null,
    curveAt: (h) => lampEditor?.curveAt(h) ?? null,
    /* 当前灯的真实参数（库口径）：验收 rot / size、确认 target 不再暴露 */
    describe: () => renderer.describe().lights.filter((l) => l.type !== 'sun' && l.type !== 'hemi'),
  },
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
  setRender: (patch) => renderer.setRender(patch),
  setLights: (patch) => renderer.setLights(patch),
  lightsDebug: () => renderer.lightsDebug,
  getRenderState: () => renderer.getRenderState(),
  setRenderState: (st) => renderer.setRenderState(st),
  describe: () => renderer.describe(),
  overlay: () => ({
    children: renderer.overlay.children.length,
    visible: selRoot.visible,
    drawCalls: renderer.stats.drawCalls,
    meshes: renderer.stats.meshes,
    rebuilds: renderer.stats.rebuilds,
  }),
  quality: () => renderer.quality,
  imaging: () => renderer.imaging,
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
    dpr: renderer.quality.dprCap,
    buffer: renderer.stats.buffer,
  }),
  resetFrameTimes: () => ftReset(),
};
