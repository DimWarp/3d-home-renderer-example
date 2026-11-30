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
import { HomeRenderer } from '3d-home-renderer';

const hud = document.getElementById('hud');
const canvas = document.getElementById('view');
const spec = await (await fetch('../scenes/showroom.json')).json();

/* ── 几何工具 ─────────────────────────────────────── */

/** UV 直接以米为单位写进属性，IR 里 uvMeters=[1,1]：一块料多大就是多大 */
function scaleUv(g, uvMeters) {
  const uv = g.getAttribute('uv');
  if (uv) {
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * uvMeters[0], uv.getY(i) * uvMeters[1]);
    uv.needsUpdate = true;
  }
  return g;
}

function makeShape(d) {
  let g;
  /* 场景尺寸 (w,h,d)：x=宽、y=进深、z=高；库几何是 Y-up，要换成 (w,d,h) */
  if (d.type === 'plane') g = new THREE.PlaneGeometry(d.w, d.h);
  else g = new THREE.BoxGeometry(d.w, d.d, d.h);
  return scaleUv(g, d.uvMeters ?? [1, 1]);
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

async function loadGlb(desc, texId) {
  const gltf = await loader.loadAsync(assetUrl(desc.file));
  gltf.scene.updateMatrixWorld(true);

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

const isFileAlias = (v) => v === 'file';

/** 拾取代理：库不做 pick，调用者自己拿 IR 的 bounds + matrix 建隐形盒。
    拖的是代理，最终只把新矩阵写回库，不把代理加进库场景。 */
function buildProxies(nextIr, nextAssets) {
  const nextPickables = [];
  const nextProxies = new Map();
  for (const p of nextIr.items) {
    /* 壳体固定：地板、墙、窗、门洞不参与拾取，也不允许拖动。
       拾取代理只给可移动家具建。 */
    if (p.fixed) continue;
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

/** 场景文件里的整件覆盖（example 自己的扩展字段，不是库的概念）接回库 */
function applyOverridesFromSpec() {
  const list = [];
  for (const p of spec.items) {
    if (p.overrides) list.push({ id: p.id, params: p.overrides });
  }
  if (list.length) renderer.setOverrides(list);
}

async function buildFromSpec() {
  const nextAssets = {};
  for (const [id, d] of Object.entries(spec.shapes)) {
    const g = makeShape(d);
    nextAssets[id] = { geometry: g, bounds: boundsOf(g), slots: 1, uvMeters: d.uvMeters ?? [1, 1] };
  }

  const texIds = makeTexIds();
  for (const [id, d] of Object.entries(spec.glb)) {
    hud.textContent = `加载素材 ${d.file}…`;
    nextAssets[id] = await loadGlb(d, texIds.texId);
  }

  /* GLB 的"文件"材质也登记成 IR 材质：这样物件能像引用内建材质一样引用它，
     一个 `materials: ['file']` 就表示"这个物件的每个槽都用 GLB 原材质"。
     文件材质的编辑（颜色/粗糙度）只存**乘数**在 `spec.glb[id].slotTint` 里 ——
     贴图 id 是每次装配现场发的号，存进 JSON 下次就对不上了。 */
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
      const slots = nextAssets[p.asset]?.slots ?? 1;
      const slotMats = Array.from({ length: slots }, (_, i) => {
        const list = p.materials ?? [];
        const v = list.length ? list[Math.min(i, list.length - 1)] : null;
        return isFileAlias(v) ? `file-${p.asset}-${i}` : v;
      });
      return {
        id: p.id,
        asset: p.asset,
        matrix: matrixOf(p),
        materials: slotMats,
        fixed: p.fixed === true,
        renderState: p.renderState ?? {},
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
  pickables = next.pickables;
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
  await buildFromSpec();
  onSceneReloaded?.();
  hud.textContent = '就绪';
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
camera.position.set(9, 6.2, 10);
const controls = new OrbitControls(camera, canvas);
controls.target.set(-0.4, 1, -0.5);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.minDistance = 2;
controls.maxDistance = 28;
controls.maxPolarAngle = Math.PI / 2 - 0.04;
controls.update();
renderer.setCamera(camera);
renderer.setPipeline({ dofFocus: camera.position.distanceTo(controls.target) });
controls.addEventListener('change', () => {
  renderer.setPipeline({ dofFocus: Math.max(0.5, camera.position.distanceTo(controls.target)) });
});

const resize = () => {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  camera.aspect = w / Math.max(1, h);
  camera.updateProjectionMatrix();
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

const BASE_NAMES = {
  oak: '橡木', walnut: '胡桃木', darkwood: '深色木', whiteoak: '白橡',
  plaster: '石灰洗', limewash: '石灰洗', clay: '黏土涂料', paint: '乳胶漆',
  boucle: '圈绒', rug: '短绒', shortpile: '短绒', fabric: '织物',
  linen: '亚麻', velvet: '丝绒', generic: '纯色', rust: '锈蚀金属',
  glass: '玻璃', pane: '玻璃',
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
/* 只按"即时生效 / 需要重建"分两段：schema 的顺序是语义顺序（管线→画质→材质），
   直接渲染会在中间插出第二个"即时生效"标题。sort 是稳定的，段内顺序不动。 */
const renderParams = caps.params
  .filter((p) => p.scope === 'render' && p.type !== 'enum')
  .sort((a, b) => (a.affects === 'uniform' ? 0 : 1) - (b.affects === 'uniform' ? 0 : 1));
const paramState = Object.fromEntries(renderParams.map(
  (p) => [p.key, Array.isArray(p.def) ? [...p.def] : p.def],
));
const paramRows = new Map();
const fmtNum = (v) => (typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(2) : String(v));

const refreshDeps = () => {
  for (const p of renderParams) {
    const ok = !p.requires || p.requires.every((k) => {
      const v = paramState[k];
      return typeof v === 'boolean' ? v : Number(v) > 0;
    });
    const row = paramRows.get(p.key);
    if (!row) continue;
    row.classList.toggle('dis', !ok);
    const inp = row.querySelector('input');
    if (inp) inp.disabled = !ok;
  }
};

/* 面板项分两类：管线（setPipeline）与画质（setQuality）。
   两边都有校验，页面不替库决定 clamp —— 传原值、让库告警。 */
const applyParam = (p, value) => {
  paramState[p.key] = value;
  const key = p.key.replace(/^(pipeline|quality)\./, '');
  if (p.key.startsWith('quality.')) renderer.setQuality({ [key]: value });
  else renderer.setPipeline({ [key]: value });
  refreshDeps();
};

/* `type:'int'` 且给了 options 的项是"几选一"（MSAA、阴影贴图边长），
   用下拉而不是滑杆：滑杆会产生 1536 这种不在 2 的幂上的值，库还得回头 snap。 */
const isSelect = (p) => p.type === 'int' && Array.isArray(p.options) && p.options.length > 0;

let lastGroup = '';
for (const p of renderParams) {
  const group = p.affects === 'uniform' ? '即时生效' : '需要重建 pass';
  if (group !== lastGroup) {
    lastGroup = group;
    const head = document.createElement('div');
    head.className = 'grp';
    head.textContent = group;
    panelBody.appendChild(head);
  }
  const row = document.createElement('div');
  if (p.type === 'bool') {
    row.className = 'row chk';
    row.innerHTML = `<label><input type="checkbox"><span>${p.label}</span></label>`;
    const cb = row.querySelector('input');
    cb.checked = Boolean(paramState[p.key]);
    cb.addEventListener('change', () => applyParam(p, cb.checked));
  } else if (p.type === 'vec3') {
    row.className = 'row vec';
    row.innerHTML = `<span title="${p.label}">${p.label}</span><div class="vec3">${[0, 1, 2]
      .map((i) => `<input type="number" step="0.01" data-i="${i}">`).join('')}</div>`;
    const inputs = [...row.querySelectorAll('input')];
    inputs.forEach((inp, i) => {
      inp.value = fmtNum(paramState[p.key][i]);
      inp.addEventListener('change', () => {
        applyParam(p, inputs.map((x) => Number(x.value)));
      });
    });
  } else if (isSelect(p)) {
    row.className = 'row';
    row.innerHTML = `<span title="${p.label}">${p.label}</span><select>${p.options
      .map((o) => `<option value="${o}"${String(paramState[p.key]) === o ? ' selected' : ''}>${o}</option>`)
      .join('')}</select><span class="val"></span>`;
    const sel = row.querySelector('select');
    sel.addEventListener('change', () => applyParam(p, Number(sel.value)));
  } else {
    row.className = 'row';
    row.innerHTML = `<span title="${p.label}">${p.label}</span><input type="range" min="${p.min ?? 0}" `
      + `max="${p.max ?? 1}" step="${p.step ?? 0.01}"><span class="val"></span>`;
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
  paramRows.set(p.key, row);
  panelBody.appendChild(row);
}
refreshDeps();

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
  for (const p of spec.items) {
    const proxy = proxies.get(p.id);
    if (proxy) {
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
addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    saveScene();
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

const fillBaseDefaults = (entry) => {
  const bp = caps.baseParams[entry.base];
  if (!bp) return;
  const s = entry.desc.surface ?? (entry.desc.surface = {});
  if (!s.size || s.size[0] <= 0 || s.size[1] <= 0) s.size = [...bp.size];
  if (!s.colors?.length) s.colors = [...bp.colors];
  if (!s.params?.length) s.params = [...bp.params];
  if (typeof s.seed !== 'number') s.seed = 7;
  if (!entry.desc.bump) entry.desc.bump = { scale: 28, amount: 1 };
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

/** 基底下拉里可选的项（别名重复的中文名只留一个） */
const baseOptions = () => {
  const seen = new Set();
  const out = [];
  for (const name of caps.bases) {
    if (!caps.baseParams[name]) continue;
    const label = BASE_NAMES[name] ?? name;
    if (seen.has(label)) continue;
    seen.add(label);
    out.push([name, label]);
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
    entry = {
      kind: 'base',
      base,
      desc: {
        base,
        surface: {
          size: [...(bp?.size ?? [1, 1])],
          colors: [...(bp?.colors ?? ['#cccccc'])],
          params: [...(bp?.params ?? [0])],
          seed: 7 + i * 13 + (seedCounter++ % 89),
        },
        bump: { scale: 28, amount: 1 },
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

const rangeRow = (label, raw, min, max, step, onInput) => {
  const value = typeof raw === 'number' && Number.isFinite(raw) ? raw : min;
  const el = document.createElement('div');
  el.className = 'prow';
  el.innerHTML = `<span>${label}</span><input type="range" min="${min}" max="${max}" `
    + `step="${step}" value="${value}"><span class="val">${fmtNum(value)}</span>`;
  const range = el.querySelector('input');
  const val = el.querySelector('.val');
  range.addEventListener('input', () => {
    val.textContent = fmtNum(Number(range.value));
    onInput(Number(range.value));
  });
  return el;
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
    const pbr = entry.desc.pbr ?? {};
    const colors = document.createElement('div');
    colors.className = 'prow colors';
    colors.innerHTML = `<span>颜色</span><div class="swatches"><input type="color" value="${
      pbr.color ?? '#cccccc'}"></div>`;
    colors.querySelector('input').addEventListener('input', (e) => {
      pbr.color = e.target.value;
      applyParams(item, i, { color: pbr.color });
    });
    host.appendChild(colors);
    host.appendChild(rangeRow('粗糙度', pbr.roughness ?? 1, 0, 1, 0.01, (v) => {
      pbr.roughness = v;
      applyParams(item, i, { roughness: v });
    }));
    const note = document.createElement('div');
    note.className = 'empty';
    const maps = [
      entry.desc.map ? '颜色' : null,
      pbr.normal ? '法线' : null,
      pbr.orm ? 'ORM' : null,
      pbr.emissive?.map ? '自发光' : null,
    ].filter(Boolean);
    note.textContent = maps.length
      ? `贴图取自 GLB 原文件：${maps.join(' / ')}。下面两个是乘数。`
      : '这件资产的 GLB 没有贴图，只有平色与粗糙度。';
    host.appendChild(note);
    return;
  }

  const bp = caps.baseParams[entry.base];
  const s = entry.desc.surface ?? {};
  const bumpAmt = entry.desc.bump?.amount ?? 1;

  /* 三档配色 */
  if (s.colors?.length) {
    const row = document.createElement('div');
    row.className = 'prow colors';
    row.innerHTML = `<span>配色</span><div class="swatches">${
      [0, 1, 2].map((k) => `<input type="color" data-k="${k}" value="${s.colors[k] ?? '#ffffff'}">`).join('')
    }</div>`;
    row.querySelectorAll('input').forEach((inp) => {
      inp.addEventListener('input', () => {
        s.colors[Number(inp.dataset.k)] = inp.value;
        applyParams(item, i, { colors: [...s.colors] });
      });
    });
    host.appendChild(row);
  }

  /* 一块料多大 */
  if (s.size) {
    const row = document.createElement('div');
    row.className = 'prow size';
    row.innerHTML = `<span>一块料</span><div class="duo">`
      + `<input type="number" min="0.01" step="0.05" data-k="0" value="${s.size[0]}">`
      + `<input type="number" min="0.01" step="0.05" data-k="1" value="${s.size[1]}"></div>`;
    row.querySelectorAll('input').forEach((inp) => {
      inp.addEventListener('change', () => {
        s.size[Number(inp.dataset.k)] = Math.max(0.01, Number(inp.value) || 0.01);
        applyParams(item, i, { size: [...s.size] });
      });
    });
    host.appendChild(row);
  }

  host.appendChild(rangeRow('颗粒', bumpAmt, 0, 1, 0.01, (v) => {
    entry.desc.bump = { ...(entry.desc.bump ?? { scale: 28 }), amount: v };
    applyParams(item, i, { bump: v });
  }));

  /* 基底四个专属参数：名字和范围都来自 describe().baseParams */
  if (bp) {
    for (let k = 0; k < Math.min(4, s.params?.length ?? 0); k++) {
      const [min, max, step] = bp.ranges[k] ?? [0, 1, 0.01];
      host.appendChild(rangeRow(bp.labels[k] ?? `参数 ${k + 1}`, s.params[k], min, max, step, (v) => {
        s.params[k] = v;
        applyParams(item, i, { params: [...s.params] });
      }));
    }
  }

  /* 拼缝（有才显示） */
  if (entry.desc.pattern) {
    const pat = entry.desc.pattern;
    host.appendChild(rangeRow('缝宽', pat.seam ?? 0.0055, 0, 0.02, 0.0005, (v) => {
      pat.seam = v;
      applyParams(item, i, { seam: v });
    }));
    host.appendChild(rangeRow('每块色差', pat.tint ?? 0, 0, 0.5, 0.01, (v) => {
      pat.tint = v;
      applyParams(item, i, { seamTint: v });
    }));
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
}

const wirePosition = (item, proxy) => bindVecInputs(item, proxy, {
  rowId: 'posRow', resetId: 'posReset', kind: 'pos',
  base: posBaseOf(item), perPx: 0.01, digits: 2,
});

const wireRotation = (item, proxy) => bindVecInputs(item, proxy, {
  rowId: 'rotRow', resetId: 'rotReset', kind: 'rot',
  base: rotBaseOf(item), perPx: 0.5, digits: 1,
});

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

function renderCard() {
  const it = itemsById.get(selectedId);
  const asset = it && assets[it.asset];
  if (!it || !asset) return;

  const proxy = proxies.get(selectedId);
  const size = worldSize(proxy.matrix.toArray(), asset.bounds);
  const tris = Math.round((asset.geometry.getAttribute('position')?.count ?? 0) / 3);
  const isGlb = Boolean(spec.glb[it.asset]);
  const slotCount = Math.max(1, asset.slots);
  if (activeSlot >= slotCount) activeSlot = -1;

  /** GLB 材质名（其次网格名）：槽位列表里显示它，"20 号槽"才找得到是哪块 */
  const slotName = (i) => asset.slotNames?.[i] ?? null;
  const headName = (i) => (slotName(i) ? `${i} · ${slotName(i)}` : `${i} 号槽`);

  const slotsHtml = Array.from({ length: slotCount }, (_, i) => {
    const entry = slotEntry(it, asset, i);
    const nm = slotName(i);
    return `<div class="slot${nm ? '' : ' nonm'}${i === activeSlot ? ' on' : ''}" data-slot="${i}">`
      + `<span class="no" title="${nm ?? ''}">${i}</span>`
      + (nm ? `<span class="snm" title="${nm}">${nm}</span>` : '')
      + `<select data-slot="${i}">${slotSelectHtml(it, asset, i, entry)}</select></div>`;
  }).join('');

  cardEl.innerHTML = `
    <div class="hd"><span class="nm">${labels.get(it.id) ?? it.id}</span><span class="id">${it.id}</span></div>
    <div class="sub">${isGlb ? '外部 GLB' : '程序化几何'} · ${slotCount} 个材质槽${
      it.fixed ? ' · 固定壳体' : ''
    }</div>
    <dl>
      <dt>尺寸</dt><dd data-size>${size.map((v) => v.toFixed(2)).join(' × ')} m</dd>
      <dt>位置</dt><dd data-pos>${fmtPos(proxy.matrix.toArray())}</dd>
      <dt>三角</dt><dd>${tris.toLocaleString('en-US')}</dd>
    </dl>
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
    <div class="sect">旋转<b><button class="rbtn" id="rotReset" type="button" title="回到场景文件里记的旋转">重置</button></b></div>
    <div class="scale" id="rotRow">
      <span class="ax">X</span><input type="number" step="1" data-axis="x" title="度；按住左右拖动实时调（1px=0.5°）">
      <span class="ax">Y</span><input type="number" step="1" data-axis="y" title="度；绕 Y 轴旋转">
      <span class="ax">Z</span><input type="number" step="1" data-axis="z" title="度；绕 Z 轴旋转">
    </div>
    <div class="sect">整件<b id="wholeTag">跟随材质</b></div>
    <div id="wholeParams"></div>
    <div class="sect">材质槽<b id="slotHead">${activeSlot >= 0 ? headName(activeSlot) : '未选槽位'}</b></div>
    ${slotsHtml}
    <div class="params" id="slotParams"></div>
    <div class="foot"><b>${it.fixed ? '固定' : '可拖动'}</b><span>${
      it.fixed ? '壳体不参与选中' : '按住拖动 · 点空白取消'
    }</span></div>`;

  cardEl.classList.remove('hide');
  posEl = cardEl.querySelector('[data-pos]');
  wireScale(it, proxy);
  wirePosition(it, proxy);
  wireRotation(it, proxy);
  renderWholeParams(it, asset);
  setWholeTag(it);
  if (activeSlot >= 0) renderSlotParams(it, asset, activeSlot);
  else {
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
  updateSlotBox();
}

const setSelected = (id) => {
  if (id === selectedId) return;
  selectedId = id;
  posEl = null;
  if (id == null) {
    selRoot.visible = false;
    slotRoot.visible = false;
    cardEl.classList.add('hide');
    return;
  }
  activeSlot = -1;
  renderCard();
};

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

/* ── 物件拖动：先点选，再按住已选中的物件拖 ─────────────────────
   交互属于调用者：库不做 pick，也不保存选中态。
   第一次点击只把 id 设为选中；第二次在同一个物件上按下才进入拖动。
   点空白处取消选中。 */
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
let drag = null;
let pointerMode = null;      // 'select' | 'drag'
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

  /* 按下只做"预备"：不选中（否则想拖动的第一下就弹卡片）、不进拖动。
     是拖还是点，等 move 超阈值 / 松手时再定。 */
  const proxy = hit.object;
  const startMatrix = proxy.matrix.clone();
  const y = new THREE.Vector3().setFromMatrixPosition(startMatrix).y;
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -y);
  const startPoint = new THREE.Vector3();
  if (!raycaster.ray.intersectPlane(plane, startPoint)) return;
  press = { id: proxy.name, proxy, startMatrix, startPoint, plane, x: e.clientX, y: e.clientY, moved: false };
  controls.enabled = false;               // 物件上的按下不转相机（松手恢复）
  canvas.setPointerCapture(e.pointerId);
}, true);

canvas.addEventListener('pointermove', (e) => {
  if (!press) {
    /* 悬停反馈：能拖的显示抓手，已选中的显示"可抓"，其余指针 */
    setRay(e);
    const hit = raycaster.intersectObjects(pickables, false)[0];
    canvas.style.cursor = !hit ? 'default' : (hit.object.name === selectedId ? 'grab' : 'pointer');
    return;
  }
  if (!press.moved) {
    const dx = e.clientX - press.x, dy = e.clientY - press.y;
    if (dx * dx + dy * dy < DRAG_THRESHOLD * DRAG_THRESHOLD) return;   // 3px 内仍算"还没动"
    press.moved = true;
    drag = press;                          // 真拖动：不改选中、不弹卡片
    pointerMode = 'drag';
    canvas.style.cursor = 'grabbing';
    renderer.beginInteractive();
  }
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
  /* 松手没超过阈值 = 单击：这时候才选中（想拖动的第一下不会弹卡片） */
  if (press && !press.moved && selectedId !== press.id) setSelected(press.id);
  controls.enabled = true;
  canvas.style.cursor = 'default';
  if (e?.pointerId != null && canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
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
/* FPS（M4-4）：库没有 raf，FPS 只能在调用者这一侧量 —— 这里就是。
   预算自适应：以 p50 为基准 ×1.5 算"掉帧"，120/144Hz 的屏幕不吃亏。 */
const ftBudget = () => Math.max(8, ftPct(0.5) * 1.5);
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
  let n = 0;
  for (let i = 0; i < ftCount; i++) if (ftMs[i] > ftBudget()) n++;
  return n;
};

let frames = 0;
const clock = new THREE.Clock();
const loop = () => {
  const now = performance.now();
  ftPush(now - ftPrev);
  ftPrev = now;
  controls.update();
  renderer.render(clock.getDelta());
  updateSelectionUi();
  if (++frames % 20 === 0) {
    const s = renderer.stats;
    hudBase = `客厅 + 书房 · 物件 ${s.items} → mesh ${s.meshes}（实例组 ${s.groups}，${s.instances} 件）· 材质 ${s.materials} · draw ${s.drawCalls}\n`
      + `三角 ${s.triangles} · 重建 ${s.rebuilds} · 告警 ${warnings.length}\n`
      + `帧 p50 ${ftPct(0.5).toFixed(1)}ms · p95 ${ftPct(0.95).toFixed(1)}ms`
      + `（库内 ${s.frame.samples ? `${s.frame.p95.toFixed(2)}ms / ${s.frame.samples} 帧` : '统计已关'}）\n`
      + `fps ${ftInstant().toFixed(0)} · 均 ${ftAvg().toFixed(1)} · 掉帧 ${ftDrops()}/${ftCount}\n`
      + `选中 ${selectedId ? (labels.get(selectedId) ?? selectedId) : '无'} · ${
        drag ? '拖动中' : '单击选中 · 按住直接拖动'}`;
    renderHud();
  }
  requestAnimationFrame(loop);
};

/* 装配完成后的界面复位：清掉上一个场景的选中与缓存，
   再把场景文件里存的"整件覆盖"接回 UI 状态（库那边已由 applyOverridesFromSpec 接好）。 */
onSceneReloaded = () => {
  setSelected(null);
  selRoot.visible = false;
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
    if (p.overrides) wholeEdited.set(p.id, new Set(Object.keys(p.overrides)));
  }
  syncLineResolution();
};

await reloadScene();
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
  reload: () => reloadScene(),
  editorApi: () => editorApi,
  stats: () => renderer.stats,
  drag: () => Boolean(drag),
  selected: () => selectedId,
  selRoot,
  selMat,
  slotMat,
  renderer,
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
  hitAt: (x, y) => {
    const r = canvas.getBoundingClientRect();
    ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const h = raycaster.intersectObjects(pickables, false)[0];
    return h ? h.object.name : null;
  },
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
  setQuality: (p) => renderer.setQuality(p),
  frameTimes: () => {
    const n = ftCount;
    const arr = Array.from(ftMs.subarray(0, n)).sort((a, b) => a - b);
    const at = (q) => (n ? arr[Math.min(n - 1, Math.round(q * (n - 1)))] : 0);
    return { samples: n, p50: at(0.5), p95: at(0.95), max: n ? arr[n - 1] : 0, lib: renderer.stats.frame };
  },
  resetFrameTimes: () => ftReset(),
};
