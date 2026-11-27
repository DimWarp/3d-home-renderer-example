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
 * 这一块**完全在调用者侧**，库一行没改。原因是能力边界：
 * describe().capabilities 里 selection = 0、overlay = 0，库也不暴露内部场景，
 * 所以既没有"给某个 item 加轮廓"的接口，也没有把额外对象塞进渲染流程的办法。
 *
 * 于是高亮做成**屏幕空间选框**：把选中物件的包围盒八个角投影到屏幕，画一组角标。
 *   · 不往库里塞对象，不触发重建，解耦关系不动
 *   · 物件被沙发挡住时选框照样可见（世界空间的轮廓反而会看不见）
 *   · 代价：它不是"物件本身发光"。要后者得给库加 selection 通道（M3 的
 *     setSelection + 轮廓 pass），那属于库的里程碑，需要单独拍板。
 */
const selSvg = document.getElementById('sel');
const selTag = document.getElementById('sel-tag');
const cardEl = document.getElementById('card');
const SVGNS = 'http://www.w3.org/2000/svg';

const selFrame = document.createElementNS(SVGNS, 'rect');
selFrame.setAttribute('class', 'frame');
const selCorners = Array.from({ length: 4 }, () => {
  const p = document.createElementNS(SVGNS, 'path');
  p.setAttribute('class', 'corner');
  return p;
});
selSvg.append(selFrame, ...selCorners);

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
    selSvg.classList.add('hide');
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
  selSvg.classList.remove('hide');
  selTag.classList.remove('hide');
  posEl = cardEl.querySelector('[data-pos]');
}

/* 选框：每帧跟着相机和矩阵走，拖动物件时也跟得上 */
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _inv = new THREE.Matrix4();

/* 直接投 AABB 的八个角，透视下前下角会被拉到很低，框套得比家具大一圈。
   改成先在局部空间取 26 个方向的极值点（近似凸包），只投这些点：
   对凸出部分贴合得多，成本是每件资产加载时一遍顶点扫描，之后每帧 26 次投影。 */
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

  const pts = hullPoints(selectedId, asset.geometry);
  const m = proxy.matrix;
  _inv.copy(camera.matrixWorldInverse);
  const W = canvas.clientWidth || 1;
  const H = canvas.clientHeight || 1;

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
  if (!front || minX > maxX) { selSvg.classList.add('hide'); selTag.classList.add('hide'); return; }
  selSvg.classList.remove('hide');
  selTag.classList.remove('hide');

  const w = Math.max(2, maxX - minX);
  const h = Math.max(2, maxY - minY);
  selFrame.setAttribute('x', minX.toFixed(1));
  selFrame.setAttribute('y', minY.toFixed(1));
  selFrame.setAttribute('width', w.toFixed(1));
  selFrame.setAttribute('height', h.toFixed(1));

  const L = Math.min(16, w * 0.35, h * 0.35);
  const p = [
    `M${minX},${minY + L}L${minX},${minY}L${minX + L},${minY}`,
    `M${maxX - L},${minY}L${maxX},${minY}L${maxX},${minY + L}`,
    `M${maxX},${maxY - L}L${maxX},${maxY}L${maxX - L},${maxY}`,
    `M${minX + L},${maxY}L${minX},${maxY}L${minX},${maxY - L}`,
  ];
  for (const [i, c] of selCorners.entries()) c.setAttribute('d', p[i]);

  /* 标签压在选框上沿；顶到屏幕边缘就翻到框内 */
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
  select: (id) => { setSelected(id); updateSelectionUi(); },
  card: () => ({
    visible: !cardEl.classList.contains('hide'),
    text: cardEl.textContent.replace(/\s+/g, ' ').trim(),
    pos: posEl?.textContent ?? null,
  }),
  frame: () => {
    const r = selFrame.getBoundingClientRect();
    return { visible: !selSvg.classList.contains('hide'), w: r.width, h: r.height, x: r.x, y: r.y };
  },
  renderer: null,
};
