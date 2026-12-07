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
  /* 整体凹凸现在有**类别预设**（库的 bases.ts 的 detailPreset）：没写 bump 等于
     "用这一类出厂的凹凸"，删字段不再表示关闭 —— 要关就显式写 amount:0。 */
  for (const m of Object.values(ir.materials)) m.bump = { scale: 1, amount: 0 };
}
// ?nopattern：关掉拼缝层，用来判断"那些虚线是板缝还是别的 pass"
if (q.has('nopattern')) {
  for (const m of Object.values(ir.materials)) delete m.pattern;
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
/* ?blit=ao|fog ：把某张中间缓冲直接贴屏，用来判断"这条纹是 AO 画的还是后面合成的"。
   只在调试时打开内部句柄。 */
const blit = q.get('blit');
if (blit) globalThis.__H3D_DEBUG = true;

const renderer = new HomeRenderer(canvas);
const warnings = renderer.setScene(ir);

const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 200);
/* 世界是 Z-up（room.json 已按 Z-up 存）。**必须在建 OrbitControls 之前设**：
   它在构造时就把 object.up 折成内部 +Y，之后再改 camera.up 不会重新折算。 */
camera.up.set(0, 0, 1);
camera.position.set(10.5, -13, 9);

const controls = new OrbitControls(camera, canvas);
controls.target.set(-0.4, 0.2, 1.1);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 2.2;
controls.maxDistance = 26;
controls.maxPolarAngle = Math.PI / 2 - 0.05;
controls.update();
renderer.setCamera(camera);

/* 管线开关。语义和 legacy 页面的 #ao/#bloom 按钮一致：
   截图工具的 views.json 用 `off: ["dof"]` 就关它，用来看材质细节。
   景深对焦跟着 controls.target 走 —— 库只认识包围盒中心，
   而"用户正在看哪里"只有调用者知道（这也是 legacy 的做法）。 */
/* 调色没有总开关了：关掉这一趟什么都省不到，"关"就是五系数归中性。
   这里保留一个页面级的 grade 开关，落地时写中性值 —— 语义和以前一样，代价不同。 */
const GRADE = { contrast: 1.06, saturation: 0.95, temperature: 0, lift: 0.024, vignette: 0.28 };
const GRADE_OFF = { contrast: 1, saturation: 1, temperature: 0, lift: 0, vignette: 0 };
const gradePatch = (on) => {
  const g = on ? GRADE : GRADE_OFF;
  return {
    gradeContrast: g.contrast, gradeSaturation: g.saturation, gradeTemperature: g.temperature,
    gradeLift: g.lift, gradeVignette: g.vignette,
  };
};

const passes = { ao: true, bloom: true, grade: true, dof: true, fog: true };
const syncPasses = () => renderer.setRender({
  aoStrength: passes.ao ? 2.6 : 0,
  bloomOn: passes.bloom,
  ...gradePatch(passes.grade),
  dofOn: passes.dof,
  fogOn: passes.fog,
  dofFocus: Math.max(0.5, camera.position.distanceTo(controls.target)),
});
if (q.has('nodof')) passes.dof = false;
if (q.has('nofog')) passes.fog = false;
if (q.has('noao')) passes.ao = false;
if (q.has('nobloom')) passes.bloom = false;
syncPasses();
controls.addEventListener('change', () => {
  renderer.setRender({ dofFocus: Math.max(0.5, camera.position.distanceTo(controls.target)) });
});

/* ── 参数面板：全部从 describe() 生成 ─────────────────────────────
   页面不写"滑杆表"，库改了参数范围/代价，这里自动跟着变。
   uniform 用 input 实时提交，regroup 用 change 松手再提交——
   正好对应 describe() 的 affects 字段。 */
const desc = renderer.describe();
const ui = document.getElementById('ui');
/* 参数名不再带前缀：describe 的 key 就是 setRender 的键 */
const state = Object.fromEntries(desc.params
  .filter(p => p.scope === 'render')
  .map(p => [p.key, Array.isArray(p.value) ? [...p.value] : p.value]));

const patchKey = key => key;
const fmt = v => typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(2) : String(v);
const commit = (key, value) => {
  state[key] = value;
  renderer.setRender({ [patchKey(key)]: value });
  const k = patchKey(key);
  if (k === 'aoStrength') passes.ao = value > 0;
  if (k === 'bloomOn') passes.bloom = Boolean(value);
  if (k === 'fogOn') passes.fog = Boolean(value);
  if (k === 'dofOn') passes.dof = Boolean(value);
  if (k === 'gradeContrast') passes.grade = true;
  refreshRequires();
};

const entries = [];
const rowFor = p => {
  const row = document.createElement('label');
  row.className = 'row';
  const name = document.createElement('span');
  name.textContent = p.label;
  name.title = p.note || p.key;
  const box = document.createElement('span');
  let input;

  if (p.type === 'bool') {
    input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = Boolean(state[p.key]);
    input.addEventListener('change', () => commit(p.key, input.checked));
  } else if (p.type === 'float' || p.type === 'int') {
    input = document.createElement('input');
    input.type = 'range';
    input.min = p.min ?? 0;
    input.max = p.max ?? 1;
    input.step = p.step ?? (p.type === 'int' ? 1 : 0.01);
    input.value = String(state[p.key]);
    const val = document.createElement('span');
    val.className = 'val';
    const show = () => { val.textContent = p.unit ? `${fmt(Number(input.value))}${p.unit}` : fmt(Number(input.value)); };
    show();
    input.addEventListener('input', () => { show(); commit(p.key, Number(input.value)); });
    box.append(input, val);
  } else if (p.type === 'vec3') {
    input = document.createElement('span');
    input.className = 'vec';
    state[p.key].forEach((v, i) => {
      const n = document.createElement('input');
      n.type = 'number';
      n.step = String(p.step ?? 0.01);
      n.value = fmt(v);
      n.addEventListener('input', () => {
        const next = [...state[p.key]];
        next[i] = Number(n.value);
        commit(p.key, next);
      });
      input.append(n);
    });
  } else {
    input = document.createElement('input');
    input.type = 'text';
    input.value = fmt(state[p.key]);
    const apply = () => {
      const raw = input.value.trim();
      commit(p.key, raw === 'auto' ? 'auto' : Number(raw));
    };
    input.addEventListener('input', () => {
      /* 文本输入每敲一个字都提交会很吵，只在有把握时即时提交 */
      if (input.value === 'auto' || Number.isFinite(Number(input.value))) apply();
    });
  }

  if (input.parentElement !== box) box.append(input);
  row.append(name, box);
  entries.push({ p, row, input });
  return row;
};

function refreshRequires() {
  for (const { p, row, input } of entries) {
    const ok = !p.requires || p.requires.every(k => {
      const v = state[k];
      return typeof v === 'boolean' ? v : Number(v) > 0;
    });
    input.disabled = !ok;
    row.classList.toggle('off', !ok);
  }
}

if (ui) {
  const title = document.createElement('h2');
  title.textContent = `管线参数 · describe v${desc.version}`;
  ui.append(title);
  for (const p of desc.params) {
    if (p.scope !== 'render') continue;
    ui.append(rowFor(p));
  }
  refreshRequires();
}

const resize = () => {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  camera.aspect = w / Math.max(1, h);
  camera.updateProjectionMatrix();
};
resize();
addEventListener('resize', resize);

let frames = 0;
const clock = new THREE.Clock();

/* 调试贴屏：一张 quad + 采样某个 pass 的 rt.texture */
const blitQuad = blit ? (() => {
  const mat = new THREE.ShaderMaterial({
    uniforms: { tSrc: { value: null }, uGain: { value: 1 }, uLo: { value: 0 } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: 'uniform sampler2D tSrc; uniform float uGain; uniform float uLo; varying vec2 vUv;'
      + 'void main(){ float v = (texture2D(tSrc, vUv).r - uLo) * uGain; gl_FragColor = vec4(vec3(v), 1.0); }',
    depthTest: false,
  });
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
  return { mat, scene, cam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1) };
})() : null;

const loop = () => {
  const dt = clock.getDelta();
  controls.update();
  renderer.render(dt);
  const h3 = globalThis.__h3d;
  if (blitQuad && h3) {
    const src = blit === 'fog' ? h3.fog.rt.texture
      : blit === 'depth' ? h3.composer.renderTarget1.depthTexture
      : h3.ao.rt.texture;
    blitQuad.mat.uniforms.tSrc.value = src;
    /* 缓冲是 0~1 的单通道，墙上大约 0.95~1.0：放大看差异，否则永远是一片白 */
    blitQuad.mat.uniforms.uGain.value = Number(q.get('gain') ?? 1);
    blitQuad.mat.uniforms.uLo.value = Number(q.get('lo') ?? 0);
    h3.renderer.setRenderTarget(null);
    h3.renderer.render(blitQuad.scene, blitQuad.cam);
  }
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
  /* 截图工具用它关 pass（legacy 页面是 DOM 按钮，这里是函数） */
  setToggle: (id, on) => {
    if (!(id in passes)) return false;
    passes[id] = on;
    syncPasses();
    return true;
  },
};
