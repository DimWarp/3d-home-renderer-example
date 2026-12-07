/**
 * 浮尘：空气里那些缓慢飘动的小亮点。
 *
 * 参考 `legacy/scene.html` 的实现，但去掉了"灯近场"那一项 —— 库没有"哪盏是灯"的
 * 概念，硬认一个槽位只会把场景结构写死在这里。现在它只被**窗光**和**环境光**照亮，
 * 白天在光柱里能看到，夜里基本看不见（真实情况也是这样）。
 *
 * 做"像尘"而不是"像星空"，靠四件事（都是踩过坑的）：
 *   1. 只被照到的才亮 —— 窗光锥里才有，其余近乎全黑；
 *   2. 极慢：主漂移 2~6cm/s，再叠一层 20~40 秒周期的摆动；
 *   3. 每颗自己的明暗呼吸相位，不允许整片一起闪；
 *   4. **最小 2.8px 的软斑**，不做刀锐的小白点 —— 小于 1px 的点在像素中心之间
 *      飘时，覆盖率会在 0 和 1 之间翻，整片空气会"滋滋"闪。
 *
 * CPU 每帧零开销：位置全在顶点着色器里算，绕着房间盒取模循环。
 */
import * as THREE from 'three';

/* 确定性伪随机：同一份种子每次刷新出来是同一片尘，截图对比才有意义 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DUST_N = 700;

/**
 * @param {object} o
 * @param {{min:number[], max:number[]}} o.box 房间体积盒（世界坐标，Y-up）
 * @param {{normal:number[], u:number[], v:number[], at:number, rect:number[], soft:number}} o.window
 *        窗洞：法向、面内两轴、平面位置、矩形、边缘过渡（和雾用同一份，见 FogShader）
 * @param {{gain?:number, size?:number, speed?:number}} [o.params]
 */
export function createDust({ box, window: win, params = {} }) {
  const LO = new THREE.Vector3(...box.min);
  const HI = new THREE.Vector3(...box.max);
  const rnd = mulberry32(20240127);

  const u = {
    uTime: { value: 0 },
    uCamPos: { value: new THREE.Vector3() },
    uSunDir: { value: new THREE.Vector3(0, 0.3, -1).normalize() },
    uSunK: { value: 1 },
    uAmb: { value: 1 },
    uSizeScale: { value: 1400 },
    uColor: { value: new THREE.Color(1.0, 0.97, 0.92) },
    uGain: { value: params.gain ?? 0.16 },
    uSizeMul: { value: params.size ?? 1 },
    uSpeedMul: { value: params.speed ?? 1 },
    uDofOn: { value: 0 },
    uFocus: { value: 6 },
    uAperture: { value: 1.6 },
    uMaxCoC: { value: 7 },
    uWinN: { value: new THREE.Vector3(...win.normal) },
    uWinU: { value: new THREE.Vector3(...win.u) },
    uWinV: { value: new THREE.Vector3(...win.v) },
    uWinAt: { value: win.at },
    uWinRect: { value: new THREE.Vector4(...win.rect) },
    uWinSoft: { value: win.soft },
  };

  const pos = new Float32Array(DUST_N * 3);
  const vel = new Float32Array(DUST_N * 3);
  const seed = new Float32Array(DUST_N);
  const size = new Float32Array(DUST_N);
  for (let i = 0; i < DUST_N; i++) {
    pos[i * 3] = LO.x + rnd() * (HI.x - LO.x);
    pos[i * 3 + 1] = LO.y + rnd() * (HI.y - LO.y);
    pos[i * 3 + 2] = LO.z + rnd() * (HI.z - LO.z);
    /* 速度 2~6cm/s。竖直分量略偏上：屋里有热气，尘长期是往上浮的 */
    const sp = 0.02 + rnd() * 0.04;
    vel[i * 3] = (rnd() - 0.5) * sp * 2.0;
    vel[i * 3 + 1] = (rnd() - 0.38) * sp;
    vel[i * 3 + 2] = (rnd() - 0.5) * sp * 2.0;
    seed[i] = rnd();
    /* 真实灰尘 1~5mm，但 2cm 以外投影就不到 1 像素。放大到 14~40mm，
       不是物理正确，是让远处也能读出"一点点亮" */
    size[i] = 0.014 + rnd() * 0.026;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aVel', new THREE.BufferAttribute(vel, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
  geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));

  const mat = new THREE.ShaderMaterial({
    uniforms: u,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,   // 不写深度：尘不能互相遮挡
    depthTest: true,     // 但要被沙发、墙挡住
    vertexShader: /* glsl */ `
      attribute vec3 aVel;
      attribute float aSeed;
      attribute float aSize;

      uniform float uTime;
      uniform vec3 uCamPos;
      uniform vec3 uSunDir;
      uniform float uSunK;
      uniform float uAmb;
      uniform float uSizeScale;
      uniform float uSizeMul;
      uniform float uSpeedMul;
      uniform float uGain;
      uniform float uDofOn;
      uniform float uFocus;
      uniform float uAperture;
      uniform float uMaxCoC;
      uniform vec3 uWinN;
      uniform vec3 uWinU;
      uniform vec3 uWinV;
      uniform float uWinAt;
      uniform vec4 uWinRect;
      uniform float uWinSoft;

      varying float vAlpha;
      varying float vFlat;

      const vec3 LO = vec3(${LO.x.toFixed(3)}, ${LO.y.toFixed(3)}, ${LO.z.toFixed(3)});
      const vec3 HI = vec3(${HI.x.toFixed(3)}, ${HI.y.toFixed(3)}, ${HI.z.toFixed(3)});

      /* 与体积雾同一套解析遮挡：从尘粒朝太阳走，看是否穿过窗口矩形。
         尘的亮暗和光柱必须同源，各写一套的话两者会错位。 */
      float windowMask(vec3 p) {
        float denom = dot(uSunDir, uWinN);
        if (abs(denom) < 1e-4) return 0.0;
        float t = (uWinAt - dot(p, uWinN)) / denom;
        if (t <= 0.0) return 0.0;
        vec3 h = p + uSunDir * t;
        vec2 uv = vec2(dot(h, uWinU), dot(h, uWinV));
        float mx = smoothstep(uWinRect.x, uWinRect.x + uWinSoft, uv.x)
                 * (1.0 - smoothstep(uWinRect.z - uWinSoft, uWinRect.z, uv.x));
        float my = smoothstep(uWinRect.y, uWinRect.y + uWinSoft, uv.y)
                 * (1.0 - smoothstep(uWinRect.w - uWinSoft, uWinRect.w, uv.y));
        return mx * my;
      }

      void main() {
        float t = uTime;
        float td = uTime * uSpeedMul;

        vec3 p = position + aVel * td;
        /* 摆动周期 20~40 秒、幅度 18cm：房间里没有匀速直线运动的尘 */
        p += vec3(
          sin(td * 0.16 + aSeed * 43.1),
          sin(td * 0.11 + aSeed * 71.7) * 0.6,
          cos(td * 0.14 + aSeed * 27.3)
        ) * 0.18;
        p = mod(p - LO, HI - LO) + LO;

        vec3 e = min(p - LO, HI - p);
        float edge = smoothstep(0.0, 0.28, min(min(e.x, e.z), e.y));

        /* 亮度：窗光锥 × 相位（逆光最亮 —— 尘是散射体，顺着光看才看得见）
           + 环境散射。基础项只给 0.03：没有光直射的尘本来就该几乎看不见。 */
        vec3 vd = normalize(p - uCamPos);
        float cosT = dot(vd, uSunDir);
        float phase = 0.30 + 2.2 * pow(max(cosT, 0.0), 6.0);
        float lit = 0.03 * uAmb + windowMask(p) * uSunK * phase;
        lit *= 0.55 + 0.9 * aSeed;

        /* 呼吸：周期 8~25 秒、幅度 ±18%。整片一起闪会像"滋滋"跳 */
        float twk = 0.82 + 0.18 * sin(t * (0.15 + aSeed * 0.45) + aSeed * 40.0);

        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;

        float pxSize = aSize * uSizeMul * uSizeScale / max(-mv.z, 0.25);
        /* 最小 2.8px 软斑：再小就会在像素中心之间"翻倍增亮又减半"地闪 */
        const float MIN_PX = 2.8;
        float areaK = clamp(pow(pxSize / MIN_PX, 1.2), 0.08, 1.0);
        float nearFade = smoothstep(0.10, 0.55, -mv.z);

        vAlpha = clamp(lit * twk * uGain, 0.0, 1.0) * edge * areaK * nearFade;
        float dpx = clamp(pxSize, MIN_PX, 9.0);
        vFlat = clamp(dpx / MIN_PX - 1.0, 0.0, 1.0);

        /* 焦外：尘自己算弥散圆。它不写深度，拿墙的深度去糊会糊错地方。
           直径给 3×coc：合成的抽样点间距约 coc/3，光斑必须明显大于它才连得成一片。 */
        if (uDofOn > 0.5) {
          float vz = max(-mv.z, 0.05);
          float coc = clamp(abs(vz - uFocus) / vz * uAperture, 0.0, 1.0) * uMaxCoC;
          float blurPx = min(max(coc * 3.0, dpx), 32.0);
          if (blurPx > dpx) {
            vAlpha *= pow((dpx * dpx) / (blurPx * blurPx), 0.6);
            vFlat = max(vFlat, clamp(blurPx / dpx - 0.5, 0.0, 1.0));
            dpx = blurPx;
          }
        }
        gl_PointSize = dpx;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      varying float vAlpha;
      varying float vFlat;
      void main() {
        vec2 c = gl_PointCoord - 0.5;
        float d2 = dot(c, c);
        if (d2 > 0.25) discard;                    // 圆形软边；方点一眼假
        float soft = smoothstep(0.25, 0.02, d2);   // 合焦：中心亮
        float disc = smoothstep(0.25, 0.185, d2);  // 焦外：平顶圆盘
        float a = mix(soft, disc, vFlat);
        gl_FragColor = vec4(uColor * (a * vAlpha), 1.0);
      }
    `,
  });

  const points = new THREE.Points(geo, mat);
  points.name = 'h3d-dust';
  points.frustumCulled = false;    // 位置在着色器里改，包围盒不可信
  points.renderOrder = 5;

  return {
    points,
    /** 每帧推一次时间与相机 */
    update(dt, camera) {
      u.uTime.value += Math.max(0, dt);
      u.uCamPos.value.setFromMatrixPosition(camera.matrixWorld);
    },
    /** 太阳方向（指向太阳）与强度系数 0~1；夜里传 0 */
    setSun(dir, k) {
      u.uSunDir.value.copy(dir).normalize();
      u.uSunK.value = k;
    },
    setAmb(k) { u.uAmb.value = k; },
    setDof({ on, focus, aperture, maxCoC }) {
      u.uDofOn.value = on ? 1 : 0;
      u.uFocus.value = focus;
      u.uAperture.value = aperture;
      u.uMaxCoC.value = maxCoC;
    },
    setParams(p) {
      if (p.gain !== undefined) u.uGain.value = p.gain;
      if (p.size !== undefined) u.uSizeMul.value = p.size;
      if (p.speed !== undefined) u.uSpeedMul.value = p.speed;
    },
    /** 点直径换算要用绘制缓冲高度和相机 fov，窗口/相机变了要重算 */
    setViewport(bufferHeight, fovDeg) {
      u.uSizeScale.value = (bufferHeight * 0.5) / Math.tan((fovDeg * Math.PI) / 360);
    },
    dispose() {
      geo.dispose();
      mat.dispose();
    },
  };
}
