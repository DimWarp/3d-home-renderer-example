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
  if (d.type === 'plane') g = new THREE.PlaneGeometry(d.w, d.h);
  else g = new THREE.BoxGeometry(d.w, d.h, d.d);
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

function matrixOf(p) {
  const o = new THREE.Object3D();
  o.position.fromArray(p.pos ?? [0, 0, 0]);
  const r = (p.rot ?? [0, 0, 0]).map(v => v * Math.PI / 180);
  o.rotation.set(r[0], r[1], r[2]);
  o.scale.fromArray(p.scale ?? [1, 1, 1]);
  o.updateMatrix();
  return o.matrix.toArray();
}

/**
 * GLB → 单个可分组 BufferGeometry。
 *
 * 库用 groups + 材质槽，所以这里把每个 primitive 转成非索引、追加成一段 group；
 * 不做这一步，多材质资产会只剩第一个材质的颜色。
 */
const loader = new GLTFLoader();

async function loadGlb(desc) {
  const gltf = await loader.loadAsync(`../assets/${desc.file}`);
  gltf.scene.updateMatrixWorld(true);

  const parts = [];
  gltf.scene.traverse((o) => {
    if (!o.isMesh) return;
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
    uvMeters: desc.uvMeters ?? [1, 1],
    up: desc.up ?? 'y',
  };
}

/* ── 组装 IR ──────────────────────────────────────── */

const assets = {};
for (const [id, d] of Object.entries(spec.shapes)) {
  const g = makeShape(d);
  assets[id] = { geometry: g, bounds: boundsOf(g), slots: 1, uvMeters: d.uvMeters ?? [1, 1] };
}
for (const [id, d] of Object.entries(spec.glb)) {
  hud.textContent = `加载素材 ${d.file}…`;
  assets[id] = await loadGlb(d);
}

const ir = {
  version: 1,
  units: 'm',
  up: 'y',
  assets,
  materials: spec.materials,
  items: spec.items.map((p) => {
    const slots = assets[p.asset]?.slots ?? 1;
    const materials = Array.from({ length: slots }, (_, i) => {
      const list = p.materials ?? [];
      return list.length ? list[Math.min(i, list.length - 1)] : null;
    });
    return {
      id: p.id,
      asset: p.asset,
      matrix: matrixOf(p),
      materials,
      fixed: p.fixed === true,
      renderState: p.renderState ?? {},
    };
  }),
  lights: spec.lights,
  env: spec.env,
  atmosphere: spec.atmosphere,
};

/* ── 渲染 ─────────────────────────────────────────── */

/* 拾取代理：库不做 pick，调用者自己拿 IR 的 bounds + matrix 建隐形盒。
   拖的是代理，最终只把新矩阵写回库，不把代理加进库场景。 */
const pickables = [];
const proxies = new Map();
for (const p of ir.items) {
  /* 壳体固定：地板、墙、窗、门洞不参与拾取，也不允许拖动。
     拾取代理只给可移动家具建。 */
  if (p.fixed) continue;
  const a = assets[p.asset];
  const b = a?.bounds;
  if (!b) continue;
  const w = Math.max(0.01, b[1][0] - b[0][0]);
  const h = Math.max(0.01, b[1][1] - b[0][1]);
  const d = Math.max(0.01, b[1][2] - b[0][2]);
  const g = new THREE.BoxGeometry(w, h, d);
  g.translate((b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2, (b[0][2] + b[1][2]) / 2);
  const proxy = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false }));
  proxy.name = p.id;
  proxy.matrixAutoUpdate = false;
  proxy.matrix.fromArray(p.matrix);
  proxy.updateMatrixWorld(true);
  pickables.push(proxy);
  proxies.set(p.id, proxy);
}

const renderer = new HomeRenderer(canvas);
const warnings = renderer.setScene(ir);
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

/* ── 选中高亮 + 信息卡片 ─────────────────────────────────────────────
 *
 * 高亮走库的 overlay 挂载点（M3-1 之后新增）：`renderer.overlay` 是库挂在
 * 渲染场景里的 Group，我们把线框放进去，于是它和场景一起过相机、过透视、
 * 跟着物件矩阵走 —— 这才是世界空间里的选中框，不是贴在屏幕上的二维框。
 *
 * 分工：
 *   · 库负责挂载与渲染，不读不改不 dispose 里面的东西
 *   · "什么被选中"、"框长什么样"全在调用者（这里）
 */
const selTag = document.getElementById('sel-tag');
const cardEl = document.getElementById('card');

const SEL_COLOR = 0x3b82f6;

/* 角标是三维方条，但**厚度按屏幕像素恒定**：
   WebGL 的 LineSegments 线宽恒为 1px（近景太细、还不能调），
   而固定世界厚度的方条在 12m 外只有 0.4 像素、等于消失（这是实测踩到的）。
   所以顶点沿法线偏移 2*depth/(P11*H) * 半宽像素 —— 远近都是 2 像素粗的棱。
   只画一层、开深度测试：被家具挡住的棱自动消失，像"隐线消除"。
   试过再加一层关深度测试的透视层，但薄线在物体轮廓附近会被切成断续的虚线，
   看着像 bug，不如只留实体层 —— 物件整个被挡住时靠标签和卡片仍然知道选中了谁。 */
const selVertex = /* glsl */ `
  uniform float uHalfPx;      // 半宽（像素）
  uniform float uWorldPerPx;  // 深度 1 处，1 像素对应多少世界单位
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vec3 n = normalize(normalMatrix * normal);
    mv.xyz += n * (uHalfPx * uWorldPerPx * -mv.z);
    gl_Position = projectionMatrix * mv;
  }`;

const selFragment = /* glsl */ `
  uniform vec3 uColor;
  uniform float uAlpha;
  void main() { gl_FragColor = vec4(uColor, uAlpha); }`;

const makeSelMat = (alpha, depthTest) => new THREE.ShaderMaterial({
  vertexShader: selVertex,
  fragmentShader: selFragment,
  transparent: true,
  depthWrite: false,
  depthTest,
  uniforms: {
    uHalfPx: { value: 1.2 },
    uWorldPerPx: { value: 0.001 },
    uColor: { value: new THREE.Color(SEL_COLOR) },
    uAlpha: { value: alpha },
  },
});

const selSolidMat = makeSelMat(0.95, true);
const selRoot = new THREE.Group();
selRoot.matrixAutoUpdate = false;   // 矩阵由调用者每帧写
const selSolid = new THREE.Mesh(new THREE.BufferGeometry(), selSolidMat);
selSolid.frustumCulled = false;     // 手写矩阵，别让 three 按旧包围球剔掉
selSolid.renderOrder = 20;
selRoot.add(selSolid);
selRoot.visible = false;
renderer.overlay.add(selRoot);

/**
 * 三维角标：八个角各三段短棱。比整圈线框克制 —— 不糊住材质，又能看出
 * 这个框在空间里的朝向（整圈线框看起来仍像贴图，角标才像三维）。
 */
function bracketGeometry(w, h, d) {
  const L = Math.min(0.22, Math.min(w, h, d) * 0.3);
  const t = 0.004;                    // 只决定基准厚度，实际粗细由着色器按像素补足
  const parts = [];
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      for (const sz of [-1, 1]) {
        for (let axis = 0; axis < 3; axis++) {
          const g = new THREE.BoxGeometry(
            axis === 0 ? L : t, axis === 1 ? L : t, axis === 2 ? L : t,
          );
          const c = [sx * w / 2, sy * h / 2, sz * d / 2];
          c[axis] -= (axis === 0 ? sx : axis === 1 ? sy : sz) * L / 2;
          g.translate(c[0], c[1], c[2]);
          parts.push(g);
        }
      }
    }
  }
  const merged = mergeGeometries(parts, false);
  for (const g of parts) g.dispose();
  return merged;
}

let selLocal = new THREE.Matrix4();   // 局部包围盒：中心平移
let selGeoKey = '';

const BASE_NAMES = {
  oak: '橡木', walnut: '胡桃木', darkwood: '深色木', whiteoak: '白橡',
  plaster: '石灰洗', limewash: '石灰洗', clay: '黏土涂料', paint: '乳胶漆',
  boucle: '圈绒', rug: '短绒', shortpile: '短绒', fabric: '织物',
  linen: '亚麻', velvet: '丝绒', generic: '纯色',
};

const itemsById = new Map(ir.items.map((it) => [it.id, it]));
const labels = new Map(spec.items.map((it) => [it.id, it.label ?? it.id]));

let selectedId = null;
let posEl = null;

const setSelected = (id) => {
  if (id === selectedId) return;
  selectedId = id;
  posEl = null;
  if (id == null) {
    selRoot.visible = false;
    selTag.classList.add('hide');
    cardEl.classList.add('hide');
    return;
  }
  renderCard();
};

const materialChips = (item) => {
  const out = [];
  for (const mid of item.materials) {
    const m = mid ? ir.materials[mid] : null;
    if (!m) continue;
    const base = m.base ?? 'generic';
    const color = m.surface?.colors?.[0] ?? m.pbr?.color ?? '#8a8f98';
    if (out.some((x) => x.base === base && x.color === color)) continue;
    out.push({ base, color, name: BASE_NAMES[base] ?? base, pattern: m.pattern?.kind });
  }
  return out;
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

function renderCard() {
  const it = itemsById.get(selectedId);
  const asset = it && assets[it.asset];
  if (!it || !asset) return;

  const proxy = proxies.get(selectedId);
  const size = worldSize(proxy.matrix.toArray(), asset.bounds);
  const tris = Math.round((asset.geometry.getAttribute('position')?.count ?? 0) / 3);
  const chips = materialChips(it);
  const isGlb = Boolean(spec.glb[it.asset]);
  const pattern = chips.find((c) => c.pattern)?.pattern;

  cardEl.innerHTML = `
    <div class="hd"><span class="nm">${labels.get(it.id) ?? it.id}</span><span class="id">${it.id}</span></div>
    <div class="sub">${isGlb ? '外部 GLB' : '程序化几何'} · ${asset.slots} 个材质槽${
      it.fixed ? ' · 固定壳体' : ''
    }</div>
    <dl>
      <dt>尺寸</dt><dd>${size.map((v) => v.toFixed(2)).join(' × ')} m</dd>
      <dt>位置</dt><dd data-pos>${fmtPos(proxy.matrix.toArray())}</dd>
      <dt>三角</dt><dd>${tris.toLocaleString('en-US')}</dd>
      <dt>材质</dt><dd class="mat">${chips.map((c) => `<i><span class="sw" style="background:${c.color}"></span>${
        c.name}${c.pattern ? ` · ${c.pattern === 'plank' ? '板条拼' : '方砖拼'}` : ''
      }</i>`).join('') || '—'}</dd>
    </dl>
    <div class="foot"><b>${it.fixed ? '固定' : '可拖动'}</b><span>${
      it.fixed ? '壳体不参与选中' : '按住拖动 · 点空白取消'
    }</span></div>`;
  cardEl.classList.remove('hide');
  selTag.classList.remove('hide');
  posEl = cardEl.querySelector('[data-pos]');

  /* 三维角标：几何按**局部**包围盒尺寸生成（矩阵里本来就带缩放），
     同一件家具反复选中时不重建。 */
  const b = asset.bounds;
  /* 外扩 12mm：正好贴着表面画会一半埋进家具里，看起来是断线的 */
  const local = [0, 1, 2].map((i) => Math.abs(b[1][i] - b[0][i]) + 0.024);
  const key = local.map((v) => v.toFixed(3)).join('|');
  if (key !== selGeoKey) {
    selGeoKey = key;
    selSolid.geometry.dispose();
    selSolid.geometry = bracketGeometry(local[0], local[1], local[2]);
  }
  const c = [0, 1, 2].map((i) => (b[1][i] + b[0][i]) / 2);
  selLocal = new THREE.Matrix4().makeTranslation(c[0], c[1], c[2]);
  selRoot.matrix.copy(proxy.matrix).multiply(selLocal);
  selRoot.matrixWorldNeedsUpdate = true;
  selRoot.visible = true;
}

const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _inv = new THREE.Matrix4();
let lastBox = null;

/* 角标是世界空间的，标签是 DOM 的：标签要贴住物件上沿，所以还是要算一遍
   屏幕包围盒。投 AABB 八角在透视下会把"前下角"拉得很低，框比家具大一圈；
   改投 26 个方向的极值点（近似凸包），贴得紧，每帧只 26 次投影。 */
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

  /* 标签（DOM）需要屏幕位置，所以还是要投影一遍近似凸包 */
  const pts = hullPoints(selectedId, asset.geometry);
  const m = proxy.matrix;
  _inv.copy(camera.matrixWorldInverse);
  const W = canvas.clientWidth || 1;
  const H = canvas.clientHeight || 1;

  /* 屏幕恒定粗细：深度 1 处 1 像素对应 2/(P11·H) 世界单位 */
  const wpp = 2 / Math.max(1e-6, camera.projectionMatrix.elements[5] * H);
  selSolidMat.uniforms.uWorldPerPx.value = wpp;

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
  if (!front || minX > maxX) { selTag.classList.add('hide'); lastBox = null; return; }
  selTag.classList.remove('hide');
  lastBox = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };

  /* 标签压在物件上沿；顶到屏幕边缘就翻到物件内 */
  const above = minY > 30;
  selTag.style.left = `${Math.min(Math.max((minX + maxX) / 2, 40), W - 40).toFixed(1)}px`;
  selTag.style.top = `${(above ? minY - 4 : minY + 14).toFixed(1)}px`;
  selTag.style.transform = above ? 'translate(-50%,-100%)' : 'translate(-50%,0)';
  selTag.textContent = labels.get(selectedId) ?? selectedId;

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
    pointerMode = null;
    return;
  }

  const proxy = hit.object;
  /* 先选中：这一次按下不拖 */
  if (selectedId !== proxy.name) {
    setSelected(proxy.name);
    pointerMode = 'select';
    drag = null;
    controls.enabled = false;
    canvas.setPointerCapture(e.pointerId);
    return;
  }

  /* 已选中：这才开始拖动 */
  const startMatrix = proxy.matrix.clone();
  const y = new THREE.Vector3().setFromMatrixPosition(startMatrix).y;
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -y);
  const startPoint = new THREE.Vector3();
  if (!raycaster.ray.intersectPlane(plane, startPoint)) return;

  drag = { id: proxy.name, proxy, startMatrix, startPoint, plane };
  pointerMode = 'drag';
  canvas.style.cursor = 'grabbing';
  renderer.beginInteractive();
  controls.enabled = false;
  canvas.setPointerCapture(e.pointerId);
}, true);

canvas.addEventListener('pointermove', (e) => {
  if (!drag) {
    /* 悬停反馈：能拖的显示抓手，已选中的显示"可抓"，其余指针 */
    setRay(e);
    const hit = raycaster.intersectObjects(pickables, false)[0];
    canvas.style.cursor = !hit ? 'default' : (hit.object.name === selectedId ? 'grab' : 'pointer');
    return;
  }
  setRay(e);
  const hit = new THREE.Vector3();
  if (!raycaster.ray.intersectPlane(drag.plane, hit)) return;
  const delta = hit.sub(drag.startPoint);
  const m = new THREE.Matrix4().makeTranslation(delta.x, 0, delta.z).multiply(drag.startMatrix);
  drag.proxy.matrix.copy(m);
  drag.proxy.matrixWorldNeedsUpdate = true;
  renderer.setTransforms([{ id: drag.id, matrix: m.toArray() }]);
}, true);

const endPointer = (e) => {
  if (!pointerMode) return;
  if (drag) renderer.endInteractive();
  controls.enabled = true;
  canvas.style.cursor = 'default';
  if (e?.pointerId != null && canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
  drag = null;
  pointerMode = null;
};
canvas.addEventListener('pointerup', endPointer, true);
canvas.addEventListener('pointercancel', endPointer, true);

let frames = 0;
const clock = new THREE.Clock();
const loop = () => {
  controls.update();
  renderer.render(clock.getDelta());
  updateSelectionUi();
  if (++frames % 20 === 0) {
    const s = renderer.stats;
    hud.textContent = `客厅 + 书房 · meshes ${s.meshes} · 材质 ${s.materials} · 灯 ${s.lights} · draw ${s.drawCalls}\n`
      + `三角 ${s.triangles} · 重建 ${s.rebuilds} · 告警 ${warnings.length}\n`
      + `选中 ${selectedId ? (labels.get(selectedId) ?? selectedId) : '无'} · ${
        drag ? '拖动中' : '点击选中，再次按住可拖动'}`;
  }
  requestAnimationFrame(loop);
};
requestAnimationFrame(loop);

window.__dbg = {
  THREE,
  camera,
  controls,
  ir,
  objects: ir.items,
  warnings,
  stats: () => renderer.stats,
  drag: () => Boolean(drag),
  selected: () => selectedId,
  selRoot,
  selSolidMat,
  renderer,
  select: (id) => { setSelected(id); updateSelectionUi(); },
  card: () => ({
    visible: !cardEl.classList.contains('hide'),
    text: cardEl.textContent.replace(/\s+/g, ' ').trim(),
    pos: posEl?.textContent ?? null,
  }),
  frame: () => ({
    visible: selRoot.visible,
    w: lastBox?.w ?? 0, h: lastBox?.h ?? 0, x: lastBox?.x ?? 0, y: lastBox?.y ?? 0,
  }),
  overlay: () => ({
    children: renderer.overlay.children.length,
    visible: selRoot.visible,
    drawCalls: renderer.stats.drawCalls,
    meshes: renderer.stats.meshes,
    rebuilds: renderer.stats.rebuilds,
  }),
  describe: () => renderer.describe(),
};
