/**
 * 环境时间（Set the Mood）：一根拖到底的滑轨，把画面从深夜拖到正午再拖回深夜。
 *
 * 这块**不是库的一部分**——库只认"灯槽里第几盏灯是什么颜色/强度/方向"和
 * "环境强度/曝光是多少"，"几点钟该是什么样"是家装业务的语义，归调用者。
 * 所以这里把整件事收成一个模块：一条时间曲线（太阳/月亮把位置、颜色、强度一起带过去）
 * + 一根 UI 滑轨，中间不经过任何中间状态。
 *
 * 三件事必须同时动，否则会出现"太阳落山了，屋里还是白天"的假夜景：
 *   1. 主光（太阳白天 / 月亮夜里）→ `renderer.setLights({ slot: sun })`
 *   2. 环境底子（IBL 强度、曝光、半球光）→ `renderer.setRender` + `setLights({ slot: hemi })`
 *   3. 窗光（假装是天空的那块自发光板）与室内灯 → `patch({ materialParams })` / `setLights`
 *
 * 曲线为什么按**太阳高度角**算，而不是按小时查表：
 * 高度角是"天亮没亮"的唯一原因。查表意味着太阳落山后环境还亮着、黄昏只有十分钟宽；
 * 用高度角推导，色温、强度、环境光、室内灯全都自动跟着同一个数走，改一处全对。
 */

import * as THREE from 'three';

/* ── 曲线工具 ─────────────────────────────────────────── */

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
/** 三次平滑（Hermite）。a > b 时区间反向，同样成立 —— 反向淡出不用另写一个函数 */
const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a || 1e-6));
  return t * t * (3 - 2 * t);
};

/* ── 天光：太阳 / 月亮的位置 ─────────────────────────────
 *
 * 库的 `sun.dir` 是**库口径**的 [方位角, 仰角]（度）：
 *   dir = (cos(el)·sin(az), sin(el), cos(el)·cos(az))
 *
 * 这是有完整壳体的双房间（场景口径 +y 是窗墙，转成库口径即 -z）：太阳走
 * 112° → 180°（正午）→ 248°，整个白天都待在**窗外**，光从窗洞斜射进来 ——
 * 地面有窗形光斑、门洞附近也被照亮。0° 是库 +z 的剖切面，从那儿打光等于把窗
 * 当挡板、屋里全靠正面光；那种"平光"以前用在单面墙的样板间，现在不再用。
 */
const SUN = { rise: 6, peak: 58, az0: 112, az1: 248 };
/* 月亮走一条自己的弧：黄昏从太阳落下的那一侧升起，天亮前落到另一侧。
   高度更低（46°）、存在更久（11.2 小时）—— 夜里那点冷光要够撑住画面。 */
const MOON = { rise: 18.8, span: 11.2, peak: 46, az0: 258, az1: 102 };

const sunAt = (h) => ({
  alt: SUN.peak * Math.sin((Math.PI * (h - SUN.rise)) / 12),
  az: SUN.az0 + ((h - SUN.rise) / 12) * (SUN.az1 - SUN.az0),
});

const moonAt = (h) => {
  /* 月亮 18.8 升起、次日 6:00 落下（共 11.2 小时）。用"距升起时刻的有符号距离"取，
     跨午夜不用分情况：h=2 点 → 7.2 小时前升起；h=12 点 → 还没到（负值，clamp 到 0）。 */
  let d = h - MOON.rise;
  if (d < -12) d += 24;
  if (d > 12) d -= 24;
  const t = clamp01(d / MOON.span);
  return { alt: MOON.peak * Math.sin(Math.PI * t), az: MOON.az0 + t * (MOON.az1 - MOON.az0) };
};

/* ── 色板（都在线性工作空间里插值：直接对 sRGB 数字做 lerp 会发灰） ── */
const C = (hex) => new THREE.Color(hex);
const SUN_LOW = C('#ff6a28');     // 贴地平线：橙红
const SUN_MID = C('#ffca8e');     // 上午/下午：暖白
const SUN_HIGH = C('#fff3e4');    // 正午：接近白，但仍留一点暖（全白会让木地板发灰）
const MOON_LOW = C('#6b7fb8');    // 刚升起：偏蓝紫
const MOON_HIGH = C('#a6c0f0');   // 中天：冷白
const HEMI_NIGHT = C('#39456b');
const HEMI_DAY = C('#a9bdd8');
/* 程序化天空的三个端点。和库 describe().renderPresets 里那四组取值点同源，
   但这里按太阳高度角连续插值 —— 拖时间条时天空是**渐变**的，不是跳档。 */
const ZEN_NIGHT = C('#050a18');   // 天顶
const ZEN_DAY = C('#4a7fc1');
/* 黄昏的天顶：往**紫蓝**走，不是往橙色走 —— 蓝 + 橙 = 灰紫，那是脏色。
   真实的日落天顶本来就是蓝紫压深，橙色只在地平线那一带。 */
const ZEN_DUSK = C('#2f3d72');
const HOR_NIGHT = C('#0d1730');   // 地平线
const HOR_DAY = C('#c9d9ea');

const PHASES = [
  [4.6, '深夜'], [6.2, '黎明'], [9, '清晨'], [11, '上午'],
  [13.2, '正午'], [16.6, '午后'], [18.6, '黄昏'], [20.4, '入夜'], [24, '深夜'],
];
const phaseOf = (h) => PHASES.find(([end, name]) => h < end)?.[1] ?? '深夜';

const pad = (n) => String(Math.floor(n)).padStart(2, '0');
const hhmm = (h) => {
  const total = Math.round((((h % 24) + 24) % 24) * 60) % 1440;
  return `${pad(total / 60)}:${pad(total % 60)}`;
};
/** 库的颜色参数收 `#rrggbb` 字符串：Color 对象在传之前转一次，别让库猜色彩空间 */
const hex = (c) => `#${c.getHexString()}`;

/* ── 一条时间曲线的全部输出 ─────────────────────────────
 *
 * 只算数、不碰 three、不碰 DOM：check 脚本能直接把 24 小时扫一遍验证单调性/连续性。
 */
export function moodAt(hour) {
  const h = ((hour % 24) + 24) % 24;
  const sun = sunAt(h);
  const moon = moonAt(h);

  /* 主光强度：太阳按高度角起，月亮按自己的高度角起，各自淡入淡出。
     太阳这条**不能用 0→1 的平滑阶梯** —— 那样早上八点还只有一半亮、金色时段
     （高度 5~10°）会暗得像阴天。用开方：贴近地平线时也有光，升到 20° 才满值。
     日出的照度本来就爬得快，10 分钟一档看着会"跳"，那是真实的曲线。 */
  const sunI = 2.85 * smooth(0, 20, sun.alt) ** 0.55;
  const moonI = 0.62 * smooth(2, 18, moon.alt) * smooth(2, -2, sun.alt);
  /* 谁亮算谁；两个都还没亮（日落/日出之间那十几分钟的空档）按太阳在地平线上下判断 ——
     否则"一点光都没有"的那几分钟里，光标还亮着暖橙色，看着像太阳还在照。 */
  const isSun = sunI > 0 && sunI >= moonI ? true : moonI > 0 ? false : sun.alt > -6;
  const key = isSun ? sun : moon;

  const sunColor = new THREE.Color();
  if (sun.alt < 16) sunColor.copy(SUN_LOW).lerp(SUN_MID, smooth(-1, 16, sun.alt));
  else sunColor.copy(SUN_MID).lerp(SUN_HIGH, smooth(16, 46, sun.alt));
  const moonColor = new THREE.Color().copy(MOON_LOW).lerp(MOON_HIGH, smooth(4, 26, moon.alt));

  /* 天光（IBL + 半球光）跟"太阳在不在天上"走，不跟主光走 ——
     否则月亮一出来整间屋子就跟着亮成白天。 */
  const dayK = smooth(-6, 14, sun.alt);
  /* 金色时段：太阳贴着地平线的那个窄带，窗光与主光都偏橙 */
  const warmK = smooth(-4, 8, sun.alt) * (1 - smooth(22, 40, sun.alt));

  const hemi = new THREE.Color().copy(HEMI_NIGHT).lerp(HEMI_DAY, dayK);
  /* 天顶吃多少黄昏色：**按太阳高度单独算**。用 warmK 的话，高度 22° 以下都一样，
     早上十点和大中午前一刻的天顶会是同一个色 —— 那是"时间没走"的假象。 */
  const duskK = smooth(-14, -2, sun.alt) * (1 - smooth(0, 22, sun.alt));
  /* 天空：天顶往蓝紫压（不是往橙走），地平线吃太阳的橙色 */
  const zenith = new THREE.Color().copy(ZEN_NIGHT).lerp(ZEN_DAY, dayK).lerp(ZEN_DUSK, duskK);
  const horizon = new THREE.Color().copy(HOR_NIGHT).lerp(HOR_DAY, dayK).lerp(SUN_LOW, warmK * 0.85);

  return {
    hour: h,
    phase: phaseOf(h),
    key: isSun ? 'sun' : 'moon',
    /* 主光：位置（方位角/仰角）、颜色、强度 */
    dir: [round(key.az, 2), round(Math.max(isSun ? 1.2 : 4, key.alt), 2)],
    color: (isSun ? sunColor : moonColor).clone(),
    intensity: round(isSun ? sunI : moonI, 3),
    /* 环境底子。
       半球光白天必须给足（sense legacy 的 day 预设 hemi=1.7）：太阳在窗外时室内
       只有窗洞那一片被直射，其余全靠天光撑。给少了阴影区就黑成死灰、和照亮区
       拉出硬对比 —— 这跟阴影边缘柔不柔是两件事。 */
    env: round(0.1 + 0.92 * dayK, 3),
    /* 乘 0.93：以前这一份曝光之外，调色 pass 里还硬乘了 0.93。
       两处合成一处之后（见库 docs/render-params.md），那 0.93 只能落在调用者这边，
       否则整条时间曲线会比原来亮 7%。 */
    exposure: round((1 + 0.07 * (1 - dayK)) * 0.93, 3),
    hemi: { color: hemi, intensity: round(0.1 + 1.55 * dayK, 3) },
    /* 程序化天空的三个参数。band 夜里宽（天光散）、正午窄（晴空一条线） */
    sky: {
      zenith: hex(zenith),
      horizon: hex(horizon),
      band: round(0.55 - 0.3 * dayK, 2),
    },
    /* 灯不在这里算：每盏灯有**自己的**时刻曲线（pages/lampedit.js），
       画面亮度 = 灯的设置亮度 × 曲线在此时的倍率。mood 只负责天光/环境/曝光。 */
    sunAlt: round(sun.alt, 2),
    moonAlt: round(moon.alt, 2),
  };
}

const round = (v, n) => {
  const p = 10 ** n;
  return Math.round(v * p) / p;
};

/* ── UI + 应用 ─────────────────────────────────────────── */

/**
 * @param {object} opts
 * @param {import('3d-home-renderer').HomeRenderer} opts.renderer
 * @param {{sun:number, hemi:number}} opts.slots 天光那两个槽（灯不归 mood）
 * @param {number} [opts.hour] 初始时刻
 * @param {(s:object)=>void} [opts.onApply] 每次落完值回调一次（快照 s 里有 sky）
 * @param {(hour:number)=>void} [opts.onLamps] 时刻变了：调用者去落每盏灯自己的曲线
 * @param {boolean} [opts.enabled] 初始是否"跟随时间"。默认 false：进来用**场景文件里的布光**，
 *   和参考场景一致；拖一下时间条才切到跟随时间（见 setEnabled）
 * @param {(on:boolean)=>void} [opts.onEnabledChange] 开关变了，调用者去换按钮状态/恢复布光
 */
export function createMood({
  renderer, slots, hour = 16.2, onApply, onLamps, enabled = false, onEnabledChange,
}) {
  const el = document.createElement('div');
  el.id = 'mood';
  el.innerHTML = `
    <div class="mrow">
      <span class="mlab">环境时间</span>
      <span class="mtime">--:--</span>
      <span class="mname"></span>
      <span class="mbtns">
        <button type="button" data-h="6.7">清晨</button>
        <button type="button" data-h="12">正午</button>
        <button type="button" data-h="17.7">黄昏</button>
        <button type="button" data-h="22">深夜</button>
      </span>
      <button type="button" class="mtoggle" id="moodFollow"
        title="关：用场景文件里的布光（和参考场景一致）。开：整屋光照跟着时刻变">
        跟随时间</button>
    </div>
    <div class="mtrack">
      <div class="mbar"></div>
      <div class="mknob"><i></i></div>
      <input type="range" min="0" max="1440" step="1" aria-label="环境时间">
    </div>`;
  document.body.appendChild(el);

  const timeEl = el.querySelector('.mtime');
  const nameEl = el.querySelector('.mname');
  const knobEl = el.querySelector('.mknob');
  const rangeEl = el.querySelector('input');
  const btns = [...el.querySelectorAll('.mbtns button')];
  const followBtn = el.querySelector('#moodFollow');

  let current = hour;
  /**
   * 是否"跟随时间"。
   *
   * 关着的时候时间条照样能拖，但**不覆盖场景文件里的布光** —— 这样进来看到的就是
   * 参考场景（legacy/scene.html）那套灯：冷白太阳 2.6、暖射灯、冷补光。
   * 一旦拖时间条就自动打开（拖动 = 你要看这个时刻），按钮也能手动切。
   */
  let on = Boolean(enabled);
  /** 最近一次 apply 的完整快照，给 view()/检查脚本用 */
  let last = null;
  const warnings = [];

  /** 把某个时刻落进渲染器。幂等：同一时刻重复调用只是重写同一批 uniform */
  const apply = (h = current) => {
    if (!on) return last;
    const s = moodAt(h);
    last = s;
    const slotPatches = [
      { slot: slots.sun, dir: s.dir, color: hex(s.color), intensity: s.intensity },
    ];
    /* 场景里没声明半球光也能用：这条只是"天光的第二份补光"，缺了就不发 */
    if (slots.hemi >= 0) {
      slotPatches.push({ slot: slots.hemi, color: hex(s.hemi.color), intensity: s.hemi.intensity });
    }
    const w = [
      ...renderer.setLights({ slots: slotPatches }),
      ...renderer.setRender({ environmentIntensity: s.env, exposure: s.exposure }),
    ];
    if (w.length) warnings.push(...w);
    /* 灯由调用者按"各自的曲线 × 设置亮度"去落（光源编辑器那头）。
       mood 只给时刻，不碰灯的数值 —— 它不该知道哪盏灯是台灯。 */
    onLamps?.(h);
    /* 天空归调用者决定要不要跟着变（页面开了程序化天空才同步）。
       mood.js 自己不知道背景是什么，所以只把算好的值交出去。 */
    onApply?.(s);
    return s;
  };

  const paint = (h) => {
    const s = moodAt(h);
    timeEl.textContent = hhmm(h);
    nameEl.textContent = s.phase;
    nameEl.dataset.key = s.key;
    knobEl.style.left = `${(h / 24) * 100}%`;
    /* 滑块本身用当前主光的颜色发光：不看数字也知道现在是太阳还是月亮 */
    knobEl.style.color = hex(s.color);
    knobEl.querySelector('i').textContent = s.key === 'sun' ? '☀' : '☾';
    for (const b of btns) {
      b.classList.toggle('on', Math.abs(Number(b.dataset.h) - h) < 0.12);
    }
  };

  const paintEnabled = () => {
    el.classList.toggle('follow', on);
    if (followBtn) followBtn.classList.toggle('on', on);
  };

  const setEnabled = (v) => {
    const next = Boolean(v);
    if (next === on) return on;
    on = next;
    paintEnabled();
    /* 先让调用者收拾（关掉时要恢复场景布光），再落时刻 */
    onEnabledChange?.(on);
    if (on) apply(current);
    return on;
  };

  /** `auto:false` 只用于初始化：进来先摆好时间条的 UI，不覆盖场景布光 */
  const setHour = (h, { auto = true } = {}) => {
    /* 拖时间条 = "我要看这个时刻"，自动切到跟随时间（第一次拖动时） */
    if (auto && !on) setEnabled(true);
    current = Math.min(24, Math.max(0, Number(h) || 0));
    rangeEl.value = String(Math.round(current * 60));
    paint(current);
    /* 一次 setLights + 一次 setRender，全是写 uniform、没有重建，
       所以同步应用即可：拖动一帧一次，代价远低于一次 draw call。 */
    apply(current);
  };

  rangeEl.addEventListener('input', () => setHour(Number(rangeEl.value) / 60));
  followBtn?.addEventListener('click', () => setEnabled(!on));
  paintEnabled();
  for (const b of btns) b.addEventListener('click', () => setHour(Number(b.dataset.h)));

  setHour(hour, { auto: false });

  return {
    el,
    get hour() { return current; },
    get enabled() { return on; },
    setEnabled,
    get snapshot() { return last; },
    get warnings() { return warnings; },
    label: () => `${hhmm(current)} · ${phaseOf(current)}`,
    setHour,
    apply: () => apply(current),
    destroy: () => el.remove(),
  };
}
