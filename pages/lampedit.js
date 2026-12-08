/**
 * 光源编辑器：选中一盏灯，调它自己的参数，再给这条灯一条**环境时间曲线**。
 *
 * 亮度语义（这块最容易搞混，先写清楚）：
 *
 *     画面上的亮度 = 这盏灯的**设置亮度**（这里改，存进场景文件）
 *                  × 曲线在"此刻"的值（mood 的职责，0~1 的倍率）
 *
 * 也就是说 mood 只**乘比例**，永远不改灯自己设成多少。把曲线拉平到 1，
 * 这盏灯就是恒定亮度；拉到 0.3，它在任何时刻都只有三成。太阳/月亮不参与
 * 编辑也不参与曲线（它们由天文曲线全权驱动）。
 *
 * 顶部的环境时间**一直可拖**（不提供"锁定"）：拖到哪一刻，画面和曲线画布上那条
 * 当前时刻竖线就走到哪儿 —— 你调曲线时看到的就是这一刻的实际结果。
 *
 * 曲线拟合：关键点之间用单调三次 Hermite（PCHIP，不会过冲、不会掉到 0 以下），
 * 右边的垂直条是**拟合强度**：0 = 折线（每段直线），1 = 完全平滑。中间线性混合。
 */
import * as THREE from 'three';

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const round = (v, n = 3) => {
  const p = 10 ** n;
  return Math.round(v * p) / p;
};
/** 库里的角度都是弧度；编辑器的数字框按度数显示与拖动 */
const degOf = (rad) => round((rad * 180) / Math.PI, 2);
const radOf = (deg) => (deg * Math.PI) / 180;
/** 小时 → "14:30"，曲线读数用来对齐顶部那根时间条 */
const hhmm = (h) => {
  const m = Math.round(clamp(h, 0, 24) * 60);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/* ── 曲线 ─────────────────────────────────────────────── */

/**
 * 某种灯的出厂曲线。`always`（常驻补光）白天也亮，其余室内灯天黑才亮。
 * 这些数字不是随手写的：它复刻了以前 mood 里那两条公式
 * （`lamp = 1 - smooth(4,15,alt)`、`fill = 0.45 + 0.95·dayK`）的形状，
 * 换成可编辑的关键点之后，默认画面和以前一致。
 */
export function defaultCurve(kind = 'lamp') {
  if (kind === 'always') {
    return { fit: 2, points: [[0, 0.45], [6, 1], [12, 1], [18, 0.6], [24, 0.45]] };
  }
  return { fit: 2, points: [[0, 1], [6.5, 1], [8, 0.15], [16, 0], [18, 0.45], [20.5, 1], [24, 1]] };
}

/**
 * 归一化一条曲线。
 *
 * 规矩里的三条都在这里落：
 *   · 点按 x 排序、夹进 0..24 / 0..1，至少两个点；
 *   · **0 点和 24 点是同一个时刻**（次日 0 点就是今天的 0 点），所以两个端点共用
 *     一个值：拖其中一个，另一个跟着走（编辑器里也这么锁），首尾一定补齐；
 *   · `fit` 上限 4（见 `curveAt`）：**越高越平滑**，0 是折线、4 是最缓的三次曲线。
 */
export const FIT_MAX = 4;

export function normalizeCurve(curve) {
  let pts = (curve?.points ?? [])
    .filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .map((p) => [clamp(p[0], 0, 24), clamp(p[1], 0, 1)])
    .sort((a, b) => a[0] - b[0]);
  if (pts.length < 2) pts = defaultCurve().points.map((p) => [...p]);
  if (pts[0][0] > 0) pts.unshift([0, pts[0][1]]);
  if (pts[pts.length - 1][0] < 24) pts.push([24, pts[pts.length - 1][1]]);
  /* 端点值取 0 点那个；24 点是它的副本，不是一个独立可拖的点 */
  pts[pts.length - 1] = [24, pts[0][1]];
  return { fit: clamp(Number(curve?.fit ?? 1), 0, FIT_MAX), points: pts };
}

/**
 * 切线：两套，拟合强度在它们之间过渡。
 *
 *   · `round`：中心差分 `(y[i+1] − y[i−1]) / (x[i+1] − x[i−1])`（Catmull-Rom 那一套）。
 *     过渡较圆，但相邻两点的切线可能差得很远 —— 尖峰两侧会出现轻微的 S 形。
 *   · `smooth`：**高斯加权的割线**，左右各看 3 个点（权重 exp(−d²/2σ²)，σ=1.5h）。
 *     看得更远、权重连续，相邻切线差得小，所以拐弯更缓、没有 S 形小波浪。
 *
 * 试过又被否掉的两种（写在这里免得以后重复踩）：
 *   · 自然三次样条（C2、总曲率最小）：**会振铃**。在
 *     [[16,0],[18,0.45],[20.5,1],[24,1]] 这种密集转折上鼓出可见的小包。
 *   · 左右各两点最小二乘斜率：权重不连续（中间那次观测权重为 0），
 *     尖峰附近切线可能反向，出来是一段一段的 S 形。
 *
 * 一切按 24 小时周期取邻居，午夜处的切线两边一致。
 */
function tangents(xs, ys) {
  const n = xs.length;
  const at = (k) => ((k % n) + n) % n;
  const xsExt = (k) => (k < 0 ? xs[at(k)] - 24 : k >= n ? xs[at(k)] + 24 : xs[k]);
  const round = [];
  for (let i = 0; i < n; i++) {
    const h0 = xs[i] - xsExt(i - 1);
    const h1 = xsExt(i + 1) - xs[i];
    round.push((ys[at(i + 1)] - ys[at(i - 1)]) / (h0 + h1 || 1e-9));
  }
  /* 高斯权重：半径 3，σ = 1.5 小时。权重连续，不会出现"某个方向突然没资格投票" */
  const R = 3;
  const weights = [];
  for (let d = -R; d <= R; d++) {
    if (d === 0) continue;
    weights.push([d, Math.exp(-(d * d) / (2 * 1.5 * 1.5))]);
  }
  const smooth = [];
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let wsum = 0;
    for (const [d, w] of weights) {
      const j = i + d;
      const dx = xsExt(j) - xs[i];
      if (Math.abs(dx) < 1e-9) continue;
      sum += w * ((ys[at(j)] - ys[i]) / dx);
      wsum += w;
    }
    let m = wsum > 1e-9 ? sum / wsum : 0;
    /* **极值点切平**：左右两侧的割线方向相反 = 这是个尖（峰/谷），切线必须归零。
       不这么做的话，宽窗平均会把两侧的斜率混成一个"半上不下"的值，
       曲线在谷底下面继续往下走、被 clamp 成一段贴地直线，看着像画坏了
       （这就是最高档难看的真正原因）。PCHIP 的这条判据在这里同样成立，
       而且它只管极值点，不影响单调段上的"看得更远"。 */
    const dPrev = (ys[i] - ys[at(i - 1)]) / (xs[i] - xsExt(i - 1) || 1e-9);
    const dNext = (ys[at(i + 1)] - ys[i]) / (xsExt(i + 1) - xs[i] || 1e-9);
    if (dPrev * dNext <= 0) m = 0;
    smooth.push(m);
  }
  return { round, smooth };
}

/**
 * 曲线在 `h` 时刻的值（0~1）。
 *
 * `fit`（0~4）是**平滑度，越高越平滑**，一条轴走完三档：
 *   0 → 折线（段段直线，最硬、最贴点）
 *   1 → 中心差分切线（圆起来了）
 *   4 → 宽窗切线 + 全三次基（最缓：拐弯远远地开始、远远地结束）
 *
 * 任何档位都**精确穿过**每个关键点 —— 变的只是点与点之间的走法。
 * 按 24 小时周期算：0 点与 24 点同值、切线从对面邻居借，午夜两侧一阶导连续。
 */
export function curveAt(h, curve) {
  const { points, fit } = normalizeCurve(curve);
  const n = points.length - 1;                  // 去掉与 0 点重复的 24 点
  const xs = points.slice(0, n).map((p) => p[0]);
  const ys = points.slice(0, n).map((p) => p[1]);
  const x = ((h % 24) + 24) % 24;               // h 可以是负数或 >24

  /* 落在哪一段：最后一段跨午夜（xs[n-1] → xs[0]+24） */
  let i = n - 1;
  for (let k = 0; k < n; k++) {
    const x0 = xs[k];
    const x1 = k + 1 < n ? xs[k + 1] : xs[0] + 24;
    if (x >= x0 && x < x1) { i = k; break; }
  }
  const x0 = xs[i];
  const x1 = i + 1 < n ? xs[i + 1] : xs[0] + 24;
  const y0 = ys[i];
  const y1 = i + 1 < n ? ys[i + 1] : ys[0];
  const h0 = x1 - x0 || 1e-9;
  const t = clamp((x - x0) / h0, 0, 1);
  const linear = y0 + (y1 - y0) * t;

  /* 平滑度：0 = 纯折线，1 = 全三次基 */
  const s = clamp(fit / FIT_MAX, 0, 1);
  if (s <= 0) return clamp(linear, 0, 1);

  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  const { round, smooth } = tangents(xs, ys);
  /* 切线本身也随 fit 从"中心差分"过渡到"高斯宽窗"：平滑度越高，看得越远 */
  const u = clamp((fit - 1) / (FIT_MAX - 1), 0, 1);
  const j = (i + 1) % n;
  const m0 = round[i] * (1 - u) + smooth[i] * u;
  const m1 = round[j] * (1 - u) + smooth[j] * u;
  const hermite = h00 * y0 + h10 * h0 * m0 + h01 * y1 + h11 * h0 * m1;
  /* 端点处两种基都等于点值，所以混多少都不会离开关键点 */
  return clamp(linear + (hermite - linear) * s, 0, 1);
}

/* ── 编辑器 ───────────────────────────────────────────── */

const ROW = (label, inner) => `<div class="lrow"><span class="llab">${label}</span>${inner}</div>`;
const num = (k, v, step = 0.01, min = -Infinity, max = Infinity) =>
  `<input type="number" data-param="${k}" value="${round(v, 4)}" step="${step}" min="${min}" max="${max}">`;
/** 三轴向量；传 locks 时在每个输入框旁边放一个锁定勾选框（只给位置用） */
const vec = (k, v, step = 0.01, locks = null) => `<span class="lvec">${
  ['x', 'y', 'z'].map((a, i) => `<span class="laxis">`
    + `<input type="number" data-param="${k}" data-axis="${i}" value="${round(v[i], 4)}" step="${step}"`
    + ` title="${a}${locks?.[i] ? '（已锁定）' : ''}"${locks?.[i] ? ' disabled' : ''}>`
    + (locks ? `<label class="lck" title="锁定 ${a} 位置"><input type="checkbox" data-lock-axis="${i}"${locks[i] ? ' checked' : ''}>锁</label>` : '')
    + '</span>').join('')
}</span>`;
/** 面光的宽 / 长：两个数字，标签写清楚是哪两个轴 */
const vec2 = (k, v, step = 0.01, labels = ['x', 'y']) => `<span class="lvec">${
  labels.map((a, i) => `<input type="number" data-param="${k}" data-axis="${i}" value="${round(v[i], 4)}" step="${step}" title="${a}">`).join('')
}</span>`;

/**
 * @param {object} o
 * @param {import('3d-home-renderer').HomeRenderer} o.renderer
 * @param {object} o.spec 场景文件（亮度与曲线落盘在这里）
 * @param {(slot:number)=>object|null} o.describeSlot 库的 describe().lights 里那一项
 * @param {()=>number} o.getHour 当前环境时刻
 * @param {()=>void} [o.onPersist] 改了之后喊一声（页面拿去标"有未保存改动"）。
 *   这里**不直接写盘**：曲线拖动是每帧一次，写盘必须由用户按保存触发。
 * @param {(slot:number, sent:object)=>void} [o.onGeomChange] 灯的形状参数变了
 *   （distance / angle / color / pos / rot / size）。页面拿去重画光源辅助线 ——
 *   不重画的话点光的球线框、锥体、矩形会停在旧形状上，看着像滑杆没生效。
 * @param {(slot:number)=>void} [o.onDelete] 删掉这盏灯：槽位数量变了，页面要整场重建
 * @param {(slot:number, type:string)=>void} [o.onTypeChange] 换灯型：同样要整场重建
 */
export function createLampEditor({
  renderer, slots, describeSlot, getHour, onPersist, onGeomChange, onDelete, onTypeChange,
  onUnbind, onRebind, isReady, lightAt, isBound,
}) {
  let currentSlots = slots;
  const state = new Map();
  let selected = null;
  const warnings = [];
  /** 鼠标悬停在曲线上时的高亮：{ hour, value }；移开就清掉 */
  let hover = null;
  /** 时刻曲线是否参与。关掉 = 固定布光（灯就按设置亮度直出，和场景文件一致） */
  let curvesOn = true;

  /** 扁平槽位 → 场景文件里那个活对象（由页面注入，绑定灯落在 `items[].light`） */
  const slotSpec = (slot) => lightAt?.(slot)?.spec ?? null;
  /** 这盏灯是不是绑在物件上：绑着的时候位置/朝向由宿主驱动，卡片上不给改 */
  const boundOf = (slot) => isBound?.(slot) === true;
  /** 逐轴位置锁：存在场景文件的灯槽上，重开页面还在。绑定灯不需要（跟着宿主走） */
  const locksOf = (slot) => [0, 1, 2].map((i) => slotSpec(slot)?.lockPos?.[i] === true);
  /** 常驻补光：冷色 + 远距离的 point，和场景装配里认的是同一口径 */
  const kindOf = (slot) => {
    const s = slotSpec(slot);
    if (s?.type === 'point' && (s.distance ?? 0) >= 10) return 'always';
    return 'lamp';
  };

  const init = () => {
    state.clear();
    currentSlots.forEach((slot) => {
      const s = slotSpec(slot);
      if (!s) return;
      const base = typeof s.intensity === 'number' ? s.intensity : 1;
      const curve = normalizeCurve(s.mood ?? defaultCurve(kindOf(slot)));
      state.set(slot, { base, curve, type: s.type });
    });
  };

  /** 这盏灯此刻该多亮：设置亮度 × 曲线在此刻的倍率 */
  const intensityOf = (slot, hour = getHour()) => {
    const st = state.get(slot);
    if (!st) return 0;
    return round(st.base * (curvesOn ? curveAt(hour, st.curve) : 1), 4);
  };

  /** 卡片上那个"此刻 X"：拖顶部时间条时它必须跟着跳，不能停在打开卡片那一刻 */
  const refreshNow = () => {
    const now = el.querySelector('.lnow');
    if (!now || selected == null) return;
    now.textContent = `此刻 ${round(intensityOf(selected), 2)}`;
  };

  /** 把所有灯的强度推到渲染器（一条 setLights，只写 uniform） */
  const applyAt = (hour = getHour()) => {
    /* 场景还没装配时灯不存在，setLights 只会刷一堆"未知槽位" */
    if (isReady && !isReady()) return [];
    const patch = [...state.keys()].map((slot) => ({ slot, intensity: intensityOf(slot, hour) }));
    if (!patch.length) return [];
    const w = renderer.setLights({ slots: patch });
    if (w.length) warnings.push(...w);
    refreshNow();
    return w;
  };

  /* ── UI ───────────────────────────────────────────── */
  const el = document.createElement('div');
  el.id = 'lampCard';
  el.className = 'hide';
  document.body.appendChild(el);
  const canvasEl = document.createElement('canvas');
  canvasEl.className = 'lcurve';
  canvasEl.width = 264;
  canvasEl.height = 112;
  /* 右边这条竖带就是"拟合强度"滑条。它必须画在**同一张画布**里：
     单独一个 DOM 滑条会和曲线的 y 轴对不上，用户没法看着曲线判断"我现在多平滑"。 */
  const FIT_W = 22;
  const PAD = 6;
  /** 曲线区（不含右侧竖带）的像素宽 */
  const curveW = () => canvasEl.width - PAD * 2 - FIT_W;

  const drawCurve = () => {
    const g = canvasEl.getContext('2d');
    const W = canvasEl.width;
    const H = canvasEl.height;
    const CW = curveW();
    const st = state.get(selected);
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(255,255,255,0.04)';
    g.fillRect(0, 0, W, H);
    g.strokeStyle = 'rgba(255,255,255,0.12)';
    g.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {           // 0/6/12/18/24 点的竖线
      const x = PAD + (CW * i) / 4;
      g.beginPath(); g.moveTo(x, PAD); g.lineTo(x, H - PAD); g.stroke();
    }
    for (let i = 0; i <= 2; i++) {
      const y = PAD + ((H - PAD * 2) * i) / 2;
      g.beginPath(); g.moveTo(PAD, y); g.lineTo(PAD + CW, y); g.stroke();
    }
    if (!st) return;
    /* 当前时刻的竖线：一眼看出"现在曲线取到多少" */
    const hx = PAD + (CW * clamp(getHour(), 0, 24)) / 24;
    g.strokeStyle = 'rgba(255,214,120,0.55)';
    g.beginPath(); g.moveTo(hx, PAD); g.lineTo(hx, H - PAD); g.stroke();
    /* 曲线本体 */
    g.strokeStyle = '#ffd678';
    g.lineWidth = 1.6;
    g.beginPath();
    for (let px = 0; px <= CW; px++) {
      const h = (px / CW) * 24;
      const v = curveAt(h, st.curve);
      const y = H - PAD - v * (H - PAD * 2);
      if (px === 0) g.moveTo(PAD, y); else g.lineTo(PAD + px, y);
    }
    g.stroke();
    /* 关键点 */
    for (const [h, v] of st.curve.points) {
      const x = PAD + (CW * h) / 24;
      const y = H - PAD - v * (H - PAD * 2);
      g.beginPath();
      g.arc(x, y, 3.2, 0, Math.PI * 2);
      g.fillStyle = '#0f1115';
      g.fill();
      g.strokeStyle = '#ffd678';
      g.lineWidth = 1.6;
      g.stroke();
    }
    /* 悬停白线：跟着鼠标走，告诉你"这一刻曲线给多少"。
       和当前时刻那条黄线是两件事：黄线是"现在几点"，白线是"我在看几点"。 */
    if (hover) {
      const x = PAD + (CW * hover.hour) / 24;
      g.strokeStyle = 'rgba(255,255,255,0.85)';
      g.lineWidth = 1;
      g.beginPath(); g.moveTo(x, PAD); g.lineTo(x, H - PAD); g.stroke();
      const y = H - PAD - hover.value * (H - PAD * 2);
      g.beginPath();
      g.arc(x, y, 2.6, 0, Math.PI * 2);
      g.fillStyle = '#ffffff';
      g.fill();
      /* 读数贴着白线上端，靠右时自动翻到左侧，别被画布边缘切掉 */
      const label = `${hhmm(hover.hour)} · ${round(hover.value, 2)}`;
      g.font = '10px system-ui';
      const tw = g.measureText(label).width;
      const tx = x + tw + 10 < PAD + CW ? x + 4 : x - tw - 4;
      g.fillStyle = 'rgba(10,12,17,0.72)';
      g.fillRect(tx - 2, PAD + 1, tw + 4, 12);
      g.fillStyle = '#ffffff';
      g.fillText(label, tx, PAD + 11);
    }
    /* 右侧：拟合强度竖带（下=折线，上=最平滑） */
    const bx = W - PAD - FIT_W;
    g.fillStyle = 'rgba(255,255,255,0.06)';
    g.fillRect(bx, PAD, FIT_W - 4, H - PAD * 2);
    const fy = PAD + (1 - st.curve.fit / FIT_MAX) * (H - PAD * 2);
    g.fillStyle = 'rgba(255,214,120,0.75)';
    g.fillRect(bx, fy - 1.5, FIT_W - 4, 3);
    g.fillStyle = 'rgba(255,255,255,0.5)';
    g.font = '9px system-ui';
    g.fillText('拟', bx + 4, PAD + 11);
  };

  const html = () => {
    const d = selected == null ? null : describeSlot(selected);
    if (!d) return '';
    const st = state.get(selected);
    const v = d.value;
    const has = (k) => d.fields.some((f) => f.key === k);
    const field = (k) => d.fields.find((f) => f.key === k);
    const rows = [];
    const bound = boundOf(selected);
    const hostLabel = bound ? (lightAt?.(selected)?.owner?.label
      ?? lightAt?.(selected)?.owner?.id ?? '物件') : null;
    /* 绑定灯：位置与朝向由宿主物件驱动，不给改（改了下一秒就被重算覆盖，只会让人困惑）。
       换灯型也只能在物件卡片上做 —— 那是"这件东西是不是灯具"的问题，不是这盏灯的属性。 */
    if (bound) {
      rows.push(ROW('绑定', `<span class="lhost" title="这盏灯跟着物件走：拖动物件，光一起动">跟随「${hostLabel}」</span>
        <button class="abtn" id="lampUnbind" type="button" title="解绑：把当前位置与朝向烘焙成绝对值">解绑</button>`));
    } else {
      /* 类型与删除放在一起：换类型/删灯都改槽位表（数量与类型在 setScene 时定死），
         所以这两件事交给页面整场重建，本模块只把用户的选择喊出去。 */
      rows.push(ROW('类型', `<select data-param="type" title="换灯型会重建场景">
      ${['point', 'spot', 'area'].map((t) => `<option value="${t}"${t === d.type ? ' selected' : ''}>${LIGHT_NAMES[t]}</option>`).join('')}
      </select><button class="abtn" id="lampDelete" type="button" title="删掉这盏灯（会重建场景）">删除</button>`));
    }
    /* 参数分组：前三项每种灯都有，后面几项按灯型从 describe().fields 读，
       不在 UI 里另抄一份类型→字段表。 */
    rows.push('<div class="lsec">通用参数<b>数字框按住左右拖可连续调</b></div>');
    rows.push(ROW('亮度', `<input type="range" min="0" max="${field('intensity')?.max ?? 40}" step="${field('intensity')?.step ?? 0.01}"
      data-param="intensity" data-range="1" value="${round(st.base, 4)}">
      <input type="number" data-param="intensity" value="${round(st.base, 4)}" step="0.01" min="0">
      <b class="lnow" title="乘上曲线之后此刻的实际亮度">此刻 ${round(intensityOf(selected), 2)}</b>`));
    if (has('color')) rows.push(ROW('颜色', `<input type="color" data-param="color" value="${v.color}">`));
    /* 投影是逐灯开关：关掉这盏灯就不做那趟深度渲染，没有全局预算替用户做选择。
       sun/spot/point 的 fields 里有它（由库给，页面不抄类型表）；点光是 6 遍 cube map，更贵。 */
    if (has('shadow')) rows.push(ROW('投影', `<label class="lcheck"><input type="checkbox"
      data-param="shadow" data-bool="1" ${v.shadow ? 'checked' : ''}>投出阴影</label>`));
    /* 位置/朝向：绑定态下是宿主的派生值，输入框只读显示（让人看得见光在哪，但改不了） */
    if (has('pos')) {
      rows.push(ROW('位置', bound
        ? `<span class="lvec lro">${(v.pos ?? [0, 0, 0]).map((x) => round(x, 2)).join(' / ')}</span>
           <b class="lrohint">由宿主驱动</b>`
        : vec('pos', v.pos ?? [0, 0, 0], 0.01, locksOf(selected))));
    }
    rows.push(`<div class="lsec">${LIGHT_NAMES[d.type] ?? d.type}参数</div>`);
    /* 面光：宽/长是 RectAreaLight 自己的 width/height；三轴旋转是欧拉角（度），
       聚光没有 Z 轴——拿掉靶点，直接用 [rx, ry] 控制朝向。 */
    if (has('size')) rows.push(ROW('长宽', vec2('size', v.size ?? [1, 1], 0.05, ['宽', '长'])));
    if (has('rot')) {
      const rot = v.rot ?? [0, 0, 0];
      const two = field('rot')?.type === 'vec2';
      const shown = two
        ? [degOf(rot[0]), degOf(rot[1])]
        : [degOf(rot[0]), degOf(rot[1]), degOf(rot[2])];
      rows.push(ROW(two ? '朝向 XY' : '三轴旋转', bound
        ? `<span class="lvec lro">${shown.map((x) => round(x, 1)).join(' / ')}°</span>
           <b class="lrohint">由宿主驱动</b>`
        : two ? vec2('rot', shown, 0.5, ['绕X', '绕Y']) : vec('rot', shown, 0.5)));
    }
    if (has('angle')) {
      rows.push(ROW('锥角', `<input type="range" min="${degOf(field('angle').min)}" max="${degOf(field('angle').max)}"
        step="0.5" data-param="angle" data-range="1" value="${degOf(v.angle ?? 0.5)}">
        <span class="lval" data-for="angle">${degOf(v.angle ?? 0.5)}°</span>`));
    }
    if (has('distance')) {
      rows.push(ROW('距离', `<input type="range" min="0" max="${field('distance').max}" step="${field('distance').step}"
        data-param="distance" data-range="1" value="${round(v.distance ?? 0, 2)}">
        <span class="lval" data-for="distance">${round(v.distance ?? 0, 2)} m</span>`));
    }
    if (has('decay')) {
      rows.push(ROW('衰减', `<input type="range" min="${field('decay').min}" max="${field('decay').max}" step="${field('decay').step}"
        data-param="decay" data-range="1" value="${round(v.decay ?? 2, 2)}">
        <span class="lval" data-for="decay">${round(v.decay ?? 2, 2)}</span>`));
    }
    if (has('penumbra')) {
      rows.push(ROW('半影', `<input type="range" min="${field('penumbra').min}" max="${field('penumbra').max}" step="${field('penumbra').step}"
        data-param="penumbra" data-range="1" value="${round(v.penumbra ?? 0, 2)}">
        <span class="lval" data-for="penumbra">${round(v.penumbra ?? 0, 2)}</span>`));
    }
    rows.push(`<div class="lsec">环境时间曲线<b class="lfit">随顶部时刻 · 拟合 ${round(st.curve.fit, 2)}</b></div>`);
    rows.push(`<div class="lcurveBox"></div>`);
    rows.push(`<div class="lhint">拖圆点改曲线；空白处点一下加点，双击点删掉。
      0 点和 24 点是同一个时刻（值联动、不可删）。右侧竖条是拟合强度：
      越往上越平滑（拐弯更缓），拉到底就是折线。任何一档都精确穿过每个圆点。
      每个强度下曲线都精确穿过所有点。
      鼠标移到曲线上有白线，显示那一刻的时间与倍率。</div>`);
    return `
      <div class="lhd"><span class="lnm">${LIGHT_NAMES[d.type] ?? d.type}</span>
        <span class="lid">${bound ? '绑定' : `槽 ${d.slot}`}${d.off ? ' · 关着' : ''}</span>
        <button class="abtn" id="lampClose" type="button" title="关掉这张卡片（Esc）">关闭</button></div>
      ${rows.join('')}`;
  };

  const render = () => {
    if (selected == null) { el.classList.add('hide'); return; }
    el.classList.remove('hide');
    el.innerHTML = html();
    const box = el.querySelector('.lcurveBox');
    if (box) box.appendChild(canvasEl), drawCurve();
    wire();
  };

  /** 卡片标题上的"拟合 x.xx"跟着滑条走（render() 会重建整张卡，拖拽时不能重建） */
  const syncFitLabel = () => {
    const b = el.querySelector('.lsec b.lfit');
    const st = state.get(selected);
    if (b && st) b.textContent = `随顶部时刻 · 拟合 ${round(st.curve.fit, 2)}`;
  };

  /* 一次改一个字段 → setLights（只写 uniform）+ 落盘标记 */
  const commit = (params) => {
    if (selected == null) return;
    const send = { slot: selected, ...params };
    if ('angle' in params) send.angle = clamp(params.angle, 0.05, Math.PI / 2);
    const w = renderer.setLights({ slots: [send] });
    if (w.length) warnings.push(...w);
    /* 灯改了，"显示光源"画的那圈/锥体/矩形也得跟着变。
       传增量而不是让对方回读：describe() 太重，滑杆是每帧一次。 */
    onGeomChange?.(selected, send);
    onPersist?.();
    drawCurve();
    const now = el.querySelector('.lnow');
    if (now) now.textContent = `此刻 ${round(intensityOf(selected), 2)}`;
  };

  /**
   * 数字框按住左右拖就能调（1px = 1cm），也可以直接输入。
   *
   * 为什么不用 `input` 事件做拖动：那要求按住时先"选中文字"再左右移，
   * 光标移动/文本选择会跟拖动打架。这里用 pointerdown + 指针捕获，
   * 位移小于 2px 时仍当成"点进来打字"，两种用法不冲突。
   */
  const wireScrub = (key, perPx = 0.01) => {
    const inputs = [...el.querySelectorAll(`[data-param="${key}"][data-axis]`)];
    if (!inputs.length) return;
    inputs.forEach((inp, axis) => {
      inp.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if (key === 'pos' && locksOf(selected)[axis]) return;
        const d = describeSlot(selected);
        /* 库口径是弧度，数字框是度数：拖动全过程都在"显示单位"里算，
           只在写回 setLights 的那一步换算一次。 */
        const raw = d?.value[key] ?? [0, 0, 0];
        const cur = key === 'rot' ? raw.map(degOf) : [...raw];
        const startX = e.clientX;
        const v0 = cur[axis] ?? 0;
        let moved = false;
        let latest = [...cur];
        inp.setPointerCapture(e.pointerId);
        inp.classList.add('dragging');
        const move = (ev) => {
          const dx = ev.clientX - startX;
          if (!moved && Math.abs(dx) < 2) return;      // 2px 内算"点进来打字"
          moved = true;
          ev.preventDefault();
          latest = [...latest];
          const next = key === 'rot' ? clamp(v0 + dx * perPx, -180, 180)
            : key === 'size' ? clamp(v0 + dx * perPx, 0.05, 20)
              : v0 + dx * perPx;
          latest[axis] = round(next, key === 'rot' ? 2 : 4);
          inp.value = String(latest[axis]);
          commit({ [key]: key === 'rot' ? latest.map(radOf) : latest });
        };
        const up = () => {
          inp.removeEventListener('pointermove', move);
          inp.classList.remove('dragging');
        };
        inp.addEventListener('pointermove', move);
        inp.addEventListener('pointerup', up, { once: true });
        inp.addEventListener('pointercancel', up, { once: true });
      });
    });
  };

  const wire = () => {
    el.querySelector('#lampClose')?.addEventListener('click', () => select(null));
    el.querySelector('#lampDelete')?.addEventListener('click', () => {
      if (selected != null) onDelete?.(selected);
    });
    el.querySelector('#lampUnbind')?.addEventListener('click', () => {
      if (selected != null) onUnbind?.(selected);
    });
    el.querySelector('[data-param="type"]')?.addEventListener('change', (e) => {
      if (selected != null) onTypeChange?.(selected, e.target.value);
    });
    /* 位置锁：改的是场景文件里的灯槽，卡片重建后勾选状态仍在。 */
    for (const box of el.querySelectorAll('[data-lock-axis]')) {
      box.addEventListener('change', () => {
        const st = slotSpec(selected);
        if (!st) return;
        const next = locksOf(selected);
        next[Number(box.dataset.lockAxis)] = box.checked;
        /* 三轴都开放就别留字段：`lockPos` 只表示"这里被锁过" */
        if (next.some(Boolean)) st.lockPos = next;
        else delete st.lockPos;
        render();
      });
    }
    for (const input of el.querySelectorAll('[data-param]')) {
      const key = input.dataset.param;
      if (key === 'type') continue;   /* 下拉走上面的 change，不能当数值滑杆处理 */
      const handler = () => {
        if (key === 'intensity') {
          /* 亮度是"设置值"，落进 state.base 再经曲线推到灯上 */
          const base = Math.max(0, Number(input.value) || 0);
          const st = state.get(selected);
          if (st) st.base = base;
          const range = el.querySelector('[data-param="intensity"][data-range]');
          const numberInput = el.querySelector('[data-param="intensity"]:not([data-range])');
          if (range && range !== input) range.value = String(base);
          if (numberInput && numberInput !== input) numberInput.value = String(round(base, 4));
          applyAt();
          onPersist?.();
          drawCurve();
          const now = el.querySelector('.lnow');
          if (now) now.textContent = `此刻 ${round(intensityOf(selected), 2)}`;
          return;
        }
        if (key === 'color') return commit({ color: input.value });
        if (key === 'shadow') return commit({ shadow: input.checked });
        if (input.dataset.axis !== undefined && (key === 'pos' || key === 'rot' || key === 'size')) {
          if (key === 'pos' && locksOf(selected)[Number(input.dataset.axis)]) return;
          const d = describeSlot(selected);
          const cur = d?.value[key] ?? [0, 0, 0];
          const next = [...cur];
          const typed = Number(input.value) || 0;
          next[Number(input.dataset.axis)] = key === 'rot' ? radOf(clamp(typed, -180, 180))
            : key === 'size' ? clamp(typed, 0.05, 20)
              : typed;
          return commit({ [key]: next });
        }
        const value = Number(input.value) || 0;
        const shown = el.querySelector(`[data-for="${key}"]`);
        if (shown) {
          shown.textContent = key === 'angle' ? `${round(value, 2)}°` : (key === 'distance' ? `${round(value, 2)} m` : round(value, 2));
        }
        /* 滑杆上的角度是度数，setLights 要弧度 */
        return commit({ [key]: key === 'angle' ? (value * Math.PI) / 180 : value });
      };
      /* 勾选框只走 change：input+change 会连发两次 setLights */
      if (input.dataset.bool === '1') input.addEventListener('change', handler);
      else {
        input.addEventListener('input', handler);
        input.addEventListener('change', handler);
      }
    }
    wireScrub('pos');
    wireScrub('rot', 0.5);
    wireScrub('size', 0.02);
    wireCurve();
  };

  /* ── 曲线画布的交互 ─────────────────────────────────── */
  let curveDrag = null;   // { point, index } | { fit: true } | null
  /** 屏幕坐标 → 画布像素坐标 */
  const toCanvas = (e) => {
    const r = canvasEl.getBoundingClientRect();
    return [
      ((e.clientX - r.left) * (canvasEl.width / r.width)),
      ((e.clientY - r.top) * (canvasEl.height / r.height)),
    ];
  };
  const inFitStrip = (e) => toCanvas(e)[0] >= canvasEl.width - PAD - FIT_W;
  const toData = (e) => {
    const [px, py] = toCanvas(e);
    const x = (px - PAD) / curveW();
    const y = 1 - (py - PAD) / (canvasEl.height - PAD * 2);
    return [clamp(x, 0, 1) * 24, clamp(y, 0, 1)];
  };
  const nearestPoint = (e) => {
    const st = state.get(selected);
    if (!st) return null;
    const [cpx, cpy] = toCanvas(e);
    const px = cpx - PAD;
    const py = cpy - PAD;
    let best = null;
    st.curve.points.forEach((p, i) => {
      const x = (p[0] / 24) * curveW();
      const y = (1 - p[1]) * (canvasEl.height - PAD * 2);
      const d = Math.hypot(px - x, py - y);
      if (d < 9 && (!best || d < best.d)) best = { index: i, d };
    });
    return best ? best.index : null;
  };

  const wireCurve = () => {
    if (curveDrag) return;         // 只挂一次：canvasEl 是复用的
    canvasEl.addEventListener('pointerdown', (e) => {
      if (selected == null) return;
      const st = state.get(selected);
      if (inFitStrip(e)) {
        /* 竖带：拖它就改拟合强度。不需要加点，也不该抢曲线的拖拽 */
        curveDrag = { fit: true, id: e.pointerId };
        canvasEl.setPointerCapture(e.pointerId);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      const idx = nearestPoint(e);
      if (idx == null) {
        /* 空白处：加点，并立刻开始拖它 */
        const [h, v] = toData(e);
        st.curve.points.push([round(h, 2), round(v, 3)]);
        st.curve.points.sort((a, b) => a[0] - b[0]);
        st.curve = normalizeCurve(st.curve);
        curveDrag = { index: st.curve.points.findIndex((p) => p[0] === round(h, 2)) };
      } else {
        curveDrag = { index: idx };
      }
      canvasEl.setPointerCapture(e.pointerId);
      e.preventDefault();
      e.stopPropagation();
      curveDrag = { ...curveDrag, id: e.pointerId };
      applyAt();
      drawCurve();
    }, true);
    canvasEl.addEventListener('pointermove', (e) => {
      if (!curveDrag) {
        /* 只是悬停：更新白线与读数（不落值、不动曲线） */
        if (selected == null || inFitStrip(e)) { hover = null; drawCurve(); return; }
        const st = state.get(selected);
        if (!st) return;
        const [h] = toData(e);
        hover = { hour: h, value: curveAt(h, st.curve) };
        drawCurve();
        return;
      }
      if (e.pointerId !== curveDrag.id) return;
      const st = state.get(selected);
      if (!st) return;
      if (curveDrag.fit) {
        const [, py] = toCanvas(e);
        st.curve.fit = round(clamp(1 - (py - PAD) / (canvasEl.height - PAD * 2), 0, 1) * FIT_MAX, 2);
        applyAt();
        drawCurve();
        syncFitLabel();
        return;
      }
      const [h, v] = toData(e);
      const p = st.curve.points[curveDrag.index];
      if (!p) return;
      const last = st.curve.points.length - 1;
      const isEnd = curveDrag.index === 0 || curveDrag.index === last;
      /* 首尾两点的 x 钉住（曲线是 0~24 的整段，不能没有端点） */
      p[0] = isEnd ? p[0] : round(h, 2);
      p[1] = round(v, 3);
      /* 0 点和 24 点是同一个时刻：拖一个，另一个跟着走，否则午夜会跳一下 */
      if (isEnd) st.curve.points[curveDrag.index === 0 ? last : 0][1] = p[1];
      st.curve.points.sort((a, b) => a[0] - b[0]);
      st.curve = normalizeCurve(st.curve);
      /* 排序后下标可能变（拖过一个邻居），按"值 + 大致位置"重新认领 */
      curveDrag.index = isEnd
        ? (p[0] === 0 ? 0 : st.curve.points.length - 1)
        : st.curve.points.findIndex((q) => q[1] === p[1] && Math.abs(q[0] - p[0]) < 1e-6);
      applyAt();
      onPersist?.();
      drawCurve();
    }, true);
    const end = (e) => {
      if (!curveDrag || e.pointerId !== curveDrag.id) return;
      curveDrag = null;
      applyAt();
      drawCurve();
      syncFitLabel();
      const now = el.querySelector('.lnow');
      if (now && selected != null) now.textContent = `此刻 ${round(intensityOf(selected), 2)}`;
    };
    canvasEl.addEventListener('pointerup', end, true);
    canvasEl.addEventListener('pointercancel', end, true);
    canvasEl.addEventListener('pointerleave', () => { hover = null; drawCurve(); });
    canvasEl.addEventListener('dblclick', (e) => {
      if (selected == null) return;
      const st = state.get(selected);
      const idx = nearestPoint(e);
      const last = st.curve.points.length - 1;
      /* 端点不可删：没有端点这条曲线就没有 0~24 的整段，也谈不上"午夜接上" */
      if (idx == null || idx === 0 || idx === last || st.curve.points.length <= 3) return;
      st.curve.points.splice(idx, 1);
      st.curve = normalizeCurve(st.curve);
      applyAt();
      onPersist?.();
      drawCurve();
      e.preventDefault();
      e.stopPropagation();
    }, true);
  };

  /**
   * 拖动这盏灯：只改位置。朝向由 rot 决定，库会顺手把派生的 target 平移过去。
   * 每帧一次 `setLights`，只写 uniform；数值不从这里回读（describe() 太重），
   * 由调用者把手势起点记下来自己算。
   */
  const dragTo = (slot, pos) => {
    const w = renderer.setLights({ slots: [{ slot, pos }] });
    if (w.length) warnings.push(...w);
  };

  /**
   * 拖动中：把卡片上的位置数字跟着改。
   *
   * 不走 `render()`：那会重建整张卡片的 DOM（含曲线画布），每帧一次太浪费，
   * 而且正在拖的指针事件会落在被替换掉的节点上。只写三个输入框的值。
   */
  const refreshPos = (pos) => {
    if (selected == null) return;
    const write = (key, v) => {
      const locks = key === 'pos' ? locksOf(selected) : [false, false, false];
      const inputs = el.querySelectorAll(`[data-param="${key}"][data-axis]`);
      inputs.forEach((input, i) => {
        if (locks[i]) return;
        const next = String(round(v[i], 4));
        if (input.value !== next) input.value = next;
      });
    };
    if (pos) write('pos', pos);
  };

  const select = (slot) => {
    selected = slot;
    if (slot != null) {
      const d = describeSlot(slot);
      if (!d) { selected = null; return; }
    }
    render();
  };

  init();
  return {
    el,
    get selected() { return selected; },
    get warnings() { return warnings; },
    select,
    applyAt,
    get curvesEnabled() { return curvesOn; },
    setCurvesEnabled(v) {
      curvesOn = Boolean(v);
      applyAt();
      if (selected != null) render();
    },
    dragTo,
    refreshPos,
    /** 给视口拖动用：当前选中灯的三轴位置锁 */
    locks: (slot = selected) => locksOf(slot),
    /** 拖完了：落盘 + 把卡片上的数字刷新一遍 */
    endDrag() {
      onPersist?.();
      if (selected != null) render();
    },
    /** 场景换过之后重新认一遍槽位（亮度/曲线来自场景文件）。
        增删/换灯型会改变可编辑槽的集合，所以允许页面把新集合传进来。 */
    reinit(nextSlots) {
      if (nextSlots) currentSlots = nextSlots;
      init();
      if (selected != null && !state.has(selected)) selected = null;
      render();
    },
    redraw: drawCurve,
    /** 验收用：选中这条曲线在任意时刻的倍率（白线读数的同一套算法） */
    curveAt(h) {
      const st = state.get(selected);
      return st ? round(curveAt(h, st.curve), 4) : null;
    },
    /** 卡片外（物件卡片的绑定区块）要用：这盏灯此刻的位置/朝向，只读 */
    valueOf: (slot) => describeSlot(slot)?.value ?? null,
    /** 验收用：这盏灯现在设置多少、曲线几个点、此刻实际多少 */
    info: () => ({
      selected,
      hover: hover ? { hour: round(hover.hour, 2), value: round(hover.value, 3) } : null,
      slots: [...state.entries()].map(([slot, st]) => ({
        slot,
        type: st.type,
        lockPos: locksOf(slot),
        base: round(st.base, 3),
        points: st.curve.points.length,
        fit: round(st.curve.fit, 2),
        curve: { fit: round(st.curve.fit, 2), points: st.curve.points.map((p) => [...p]) },
        now: round(intensityOf(slot), 3),
        at: { noon: round(st.base * curveAt(12, st.curve), 3), night: round(st.base * curveAt(22, st.curve), 3) },
      })),
    }),
  };
}

const LIGHT_NAMES = {
  sun: '太阳', spot: '聚光', point: '点光', area: '面光', hemi: '半球光',
};
