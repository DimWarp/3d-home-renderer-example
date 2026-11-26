/**
 * 主用例：把 scenes/room.json 组装成 IR，交给库渲染。
 *
 * 这一页同时是"调用者怎么接"的最短示范：
 *   1. 从自己的数据源拼 IR（这里从 JSON 还原 BufferGeometry）
 *   2. new HomeRenderer(canvas) → setScene(ir) → setCamera(cam) → raf 里 render()
 *   3. 相机、交互、UI 全在这一侧，库不参与
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { HomeRenderer } from '3d-home-renderer';

const hud = document.getElementById('hud');
const canvas = document.getElementById('view');

/* ── 1. 数据 → IR ───────────────────────────────── */
const res = await fetch('../scenes/room.json');
const data = await res.json();

const geometryOf = (a) => {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(a.geometry.position), 3));
  if (a.geometry.normal) {
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(a.geometry.normal), 3));
  }
  if (a.geometry.uv) {
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(a.geometry.uv), 2));
  }
  g.setIndex(new THREE.BufferAttribute(new Uint32Array(a.geometry.index), 1));
  return g;
};

const ir = {
  version: 1,
  units: data.units,
  up: data.up,
  assets: {},
  materials: data.materials,
  items: data.items,
  lights: data.lights,
  env: data.env,
  atmosphere: data.atmosphere,
};

for (const [id, a] of Object.entries(data.assets)) {
  ir.assets[id] = {
    geometry: geometryOf(a),
    bounds: a.bounds,
    uvMeters: a.uvMeters ?? undefined,
    slots: 1,
  };
}

// 调试用：?lights=sun 只看某几盏灯，用来定位"这块亮是哪个光源贡献的"
const q = new URLSearchParams(location.search);
if (q.has('noenv')) ir.env = { ...ir.env, intensity: 0 };
// ?nodetail：关掉世界空间细节层，用来判断"画面变暗/发灰"是不是这一层造成的
if (q.has('nodetail')) {
  for (const m of Object.values(ir.materials)) delete m.bump;
}
if (q.has('noshadow')) {
  for (const it of ir.items) it.renderState.castShadow = false;
  for (const s of ir.lights.slots) if (s) s.shadow = false;
}
const only = q.get('lights');
if (only) {
  const keep = new Set(only.split(','));
  ir.lights.slots = ir.lights.slots.filter(s => !s || keep.has(s.type));
}

/* ── 2. 渲染 ─────────────────────────────────────── */
const renderer = new HomeRenderer(canvas);
const warnings = renderer.setScene(ir);

const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 200);
camera.position.set(10.5, 9, 13);

const controls = new OrbitControls(camera, canvas);
controls.target.set(-0.4, 1.1, -0.2);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 2.2;
controls.maxDistance = 26;
controls.maxPolarAngle = Math.PI / 2 - 0.05;
controls.update();
renderer.setCamera(camera);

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
  const dt = clock.getDelta();
  controls.update();
  renderer.render(dt);
  if (++frames % 20 === 0) {
    const s = renderer.stats;
    hud.textContent = `meshes ${s.meshes} · 材质 ${s.materials} · 灯 ${s.lights} · draw ${s.drawCalls}\n`
      + `三角 ${s.triangles} · 告警 ${warnings.length}`;
  }
  requestAnimationFrame(loop);
};
requestAnimationFrame(loop);

/* ── 3. 给截图工具留的钩子（页面不知道自己被测试，只暴露只读状态） ── */
window.__dbg = {
  THREE,
  renderer: null,
  scene: null,
  camera,
  controls,
  ir,
  objects: ir.items,
  warnings,
  stats: () => renderer.stats,
};
