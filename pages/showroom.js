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
      renderState: p.renderState ?? {},
    };
  }),
  lights: spec.lights,
  env: spec.env,
  atmosphere: spec.atmosphere,
};

/* ── 渲染 ─────────────────────────────────────────── */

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

let frames = 0;
const clock = new THREE.Clock();
const loop = () => {
  controls.update();
  renderer.render(clock.getDelta());
  if (++frames % 20 === 0) {
    const s = renderer.stats;
    hud.textContent = `客厅 + 书房 · meshes ${s.meshes} · 材质 ${s.materials} · 灯 ${s.lights} · draw ${s.drawCalls}\n`
      + `三角 ${s.triangles} · 告警 ${warnings.length}`;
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
  renderer: null,
};
