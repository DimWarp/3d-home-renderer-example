/**
 * 木纹形状调参面板（**临时工具**）。
 *
 * 用途：把木材内核里 8 个形状常量放出来，一次调一组、刷新看效果，选定后由我写死回
 * `bases.ts` 的 `WOOD_SHAPE`，然后删掉这个文件与库里的覆盖读取。
 *
 * 为什么是"改完刷新"而不是实时拖动：基底在 WebGL 下会被**烘焙**成贴图（一次离屏渲染，
 * 为了远处的 mipmap 不闪），改形状常量必须重烘；而重烘只在建材质时发生，运行时没有
 * 公开的通道。所以流程是"调值 → 存 localStorage → 刷新页面（约 17 秒）"。
 *
 * 值存在 localStorage，key 见 STORE；库侧通过 `globalThis.__H3D_WOOD_SHAPE` 逐字段覆盖。
 */

const STORE = 'h3d.woodShape';

/** 字段：key、标签、最小、最大、步长、说明 */
export const WOOD_FIELDS = [
  ['wf', '扭曲纵频', 0.5, 8, 0.1, '板长方向几个周期。小 = 年轮平直，大 = 弯得急'],
  ['wt', '扭曲横频', 1, 16, 0.1, '板宽方向几个周期。大 = 局部环距起伏明显（会出现白斑）'],
  ['wamp', '扭曲幅度', 0, 2, 0.02, '缺省 1 = legacy 的 ×0.9。0 = 完全平直的年轮'],
  ['w2a', '顺纹波幅度', 0, 1, 0.01, '第二条沿板长方向的缓波，缺省 0.35'],
  ['w2f', '顺纹波纵频', 0.2, 5, 0.1, '缺省 1（一块料内一个周期）'],
  ['w2g', '顺纹波横频', 0.5, 10, 0.1, '缺省 3'],
  ['early', '晚材起点', 0, 0.8, 0.01, '缺省 0.45。小 = 条纹更粗更黑'],
  ['figA', '顺纹对比', 0, 1.5, 0.01, '缺省 0.6。大 = 条纹更花'],
];

/** 缺省值（与库 bases.ts 的 WOOD_SHAPE 一致；面板"重置"回到这份） */
export const WOOD_DEFAULTS = {
  wf: 2, wt: 6, wamp: 1, w2a: 0.35,
  w2f: 1, w2g: 3, early: 0.45, figA: 0.6,
};

export function loadShape() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE) ?? '{}');
    const out = { ...WOOD_DEFAULTS };
    for (const [k] of WOOD_FIELDS) {
      if (Number.isFinite(raw?.[k])) out[k] = raw[k];
    }
    return out;
  } catch { return { ...WOOD_DEFAULTS }; }
}

/**
 * 在**创建 renderer 之前**调用：把面板里存的值挂到 `globalThis`，
 * 库在初始化材质 uniform 时逐字段覆盖。
 */
export function applyStoredShape() {
  const shape = loadShape();
  globalThis.__H3D_WOOD_SHAPE = shape;
  return shape;
}

/**
 * 面板上多一根**不写进形状常量**的滑杆：年轮疏密（基底第 0 个参数，`uP.x`）。
 *
 * 为什么它单独走：`shape` 是烘焙输入，改了要重烤；而年轮疏密是基底 params，
 * `patch({op:'materialParams'})` 只写 uniform，能实时拖。多数时候"看不到纹路"
 * 是这一根造成的（太密，几毫米一条，糊成均匀色），所以它必须能立刻调。
 */
export const RING_FIELD = ['ring', '年轮疏密', 2, 24, 0.5, '一块料（0.4m）内几条年轮。越大越密，太密会糊成一片'];

/**
 * 纹深浅：晚材色与导管色相对早材的**对比倍率**（1 = 场景里的原配色）。
 * 0.3 是几乎一片浅色，2 是深筋很重。它改的是 `surface.colors`，不是形状常量。
 */
export const TONE_FIELD = ['tone', '纹深浅', 0.2, 2.5, 0.02, '晚材/导管相对早材的深浅对比。1 = 原配色，越大条纹越重'];

/** 面包板：8 根形状滑杆 + 年轮疏密 + 纹深浅 + 应用/重置/关闭 */
export function createWoodTune({ onApply } = {}) {
  let shape = loadShape();

  const el = document.createElement('div');
  el.id = 'woodTune';
  el.className = 'hide';
  const row = ([k, label, min, max, step, note], v) => `
    <div class="wtrow" title="${note}">
      <span class="wtlab">${label}</span>
      <input type="range" data-k="${k}" min="${min}" max="${max}" step="${step}" value="${v}">
      <span class="wtval" data-v="${k}">${v}</span>
    </div>`;
  const rows = WOOD_FIELDS.map((f) => row(f, shape[f[0]])).join('');
  let ring = 8;
  let tone = 1;
  el.innerHTML = `
    <div class="wthd">木纹形状（临时）<b id="wtHint">年轮疏密实时；其余拖完点应用</b></div>
    <div class="wtsep">年轮疏密 / 纹深浅（改烘焙输入，点应用重烤）</div>
    ${row(RING_FIELD, 8)}
    ${row(TONE_FIELD, 1)}
    <div class="wtsep">形状（改烘焙输入，点应用重烤）</div>
    ${rows}
    <div class="wtbtns">
      <button type="button" id="wtApply">应用</button>
      <button type="button" id="wtReset">重置</button>
      <button type="button" id="wtClose">关闭</button>
    </div>
    <div class="wtnote">这 8 个数决定"这块木料长什么样"，不是终端用户的参数。
      选定后交给库固化成常量，本面板会被删除。</div>`;
  document.body.appendChild(el);

  el.addEventListener('input', (e) => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement)) return;
    const k = input.dataset.k;
    if (!k) return;
    const v = Number(input.value);
    const shown = el.querySelector(`[data-v="${k}"]`);
    if (shown) shown.textContent = String(v);
    if (k === TONE_FIELD[0]) {
      tone = v;
      setHint('有未应用的改动');
      return;
    }
    shape[k] = v;
    setHint('有未应用的改动');
  });

  const setHint = (t) => {
    const hint = el.querySelector('#wtHint');
    if (hint) hint.textContent = t;
  };
  el.querySelector('#wtApply').addEventListener('click', () => {
    localStorage.setItem(STORE, JSON.stringify(shape));
    onApply?.({ shape, ring, tone });
    setHint('已应用');
  });
  el.querySelector('#wtReset').addEventListener('click', () => {
    localStorage.removeItem(STORE);
    shape = { ...WOOD_DEFAULTS };
    for (const input of el.querySelectorAll('input[data-k]')) {
      input.value = String(shape[input.dataset.k]);
      const shown = el.querySelector(`[data-v="${input.dataset.k}"]`);
      if (shown) shown.textContent = String(shape[input.dataset.k]);
    }
    ring = 8; tone = 1;
    for (const k of [RING_FIELD[0], TONE_FIELD[0]]) {
      const input = el.querySelector(`input[data-k="${k}"]`);
      const shown = el.querySelector(`[data-v="${k}"]`);
      if (input) input.value = String(k === RING_FIELD[0] ? ring : tone);
      if (shown) shown.textContent = String(k === RING_FIELD[0] ? ring : tone);
    }
    onApply?.({ shape, ring, tone });
    setHint('已重置');
  });
  el.querySelector('#wtClose').addEventListener('click', () => el.classList.add('hide'));

  return {
    el,
    get shape() { return { ...shape }; },
    get ring() { return ring; },
    get tone() { return tone; },
    setRing(v) {
      ring = Number(v) || ring;
      const input = el.querySelector(`input[data-k="ring"]`);
      if (input) input.value = String(ring);
      const shown = el.querySelector('[data-v="ring"]');
      if (shown) shown.textContent = String(ring);
    },
    toggle(on = el.classList.contains('hide')) {
      el.classList.toggle('hide', !on);
      return !el.classList.contains('hide');
    },
  };
}
