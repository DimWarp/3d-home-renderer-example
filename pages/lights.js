/**
 * 光源实体：把灯画成能在视口里找到的线框（"显示光源"按钮）。
 *
 * 为什么需要它：灯没有几何，藏在灯罩里、墙后面、吊顶上面。想调一盏灯，
 * 先得看见它在哪、朝哪、照多远。用库的 `renderer.overlay` 挂（不被遮挡、
 * 不吃 AO/雾/辉光/调色、不进 draw call 统计里的"物件"）。
 *
 * 画法分两种尺度，这是有意的：
 *   · **图标**（恒定像素）：点/箭头的"这就是一盏灯"标记。远近视角一样大，
 *     缩到远处也点得中。点光用经典的那个"米"字：3 条轴 + 8 条斜线共 14 条
 *     半线交于一点；锥光和面光在顶点处放一个更小的同款。
 *   · **范围**（真实米数）：点光的衰减半径画成地面高度上的圆环，锥光画成真的
 *     锥体（母线 + 底圈），面光画成真实的矩形。范围是做决定时才看得懂的量，
 *     它必须和场景同尺度，不能跟着视距缩。
 *
 * 太阳/月亮不画：它们没有位置（只有方向），画出来是个假点；半球光同理（没有位置）。
 */
import * as THREE from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';

/** 图标"半径"的目标像素（半线长度）。和选中框同一个数量级，不抢眼 */
const ICON_PX = 30;
/** 圆环/锥底再细一点，别抢主体 */
const RANGE_WIDTH = 1.4;
const ICON_WIDTH = 2;
const RING_SEGS = 32;
const CONE_SPOKES = 8;
/** 锥光没写 distance 时的展示长度（米）：只是给个"朝这边照"的提示 */
const CONE_FALLBACK = 3.5;

const AXES = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const DIAG = [];
for (const sx of [-1, 1]) {
  for (const sy of [-1, 1]) {
    for (const sz of [-1, 1]) {
      /* 8 条对角线只取一个象限符号组合的一半，避免和轴重复；
         这里按 (sx, sy, sz) 全组合取 8 条，但每条只从中心画到 +r 方向 */
      DIAG.push([sx / Math.sqrt(3), sy / Math.sqrt(3), sz / Math.sqrt(3)]);
    }
  }
}
/** 8 条斜线：上面那 8 个方向正好是"立方体 8 个角"，两两成对反向，取 8 条即可 */
const RAYS = [...AXES.flatMap(([x, y, z]) => [[x, y, z], [-x, -y, -z]]), ...DIAG];

/**
 * "米"字图标：3 条穿心轴（6 条半线）+ 8 条斜线 = 14 条线段，交于原点。
 * 单位半径，由调用者按屏幕像素缩放。
 */
export function asteriskPositions(r = 1) {
  const out = [];
  for (const [x, y, z] of RAYS) out.push(0, 0, 0, x * r, y * r, z * r);
  return new Float32Array(out);
}

/** 水平圆环（半径 r，高度 y）：点光的衰减半径 */
export function ringPositions(r, y = 0, segs = RING_SEGS) {
  const out = [];
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    out.push(Math.cos(a0) * r, y, Math.sin(a0) * r, Math.cos(a1) * r, y, Math.sin(a1) * r);
  }
  return new Float32Array(out);
}

/**
 * 锥体：顶点在原点、沿 +Z 张开。`distance` 是长度（米），`angleDeg` 是**半角**
 * （与库的 light.angle 同口径：three 的 spot 角度是半角）。
 * 画母线 + 底圈，不画半影（半影不是空间量）。
 */
export function conePositions(angleDeg, distance, spokes = CONE_SPOKES, segs = RING_SEGS) {
  const r = Math.tan((angleDeg * Math.PI) / 180) * distance;
  const out = [];
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    out.push(Math.cos(a0) * r, Math.sin(a0) * r, distance, Math.cos(a1) * r, Math.sin(a1) * r, distance);
  }
  for (let i = 0; i < spokes; i++) {
    const a = (i / spokes) * Math.PI * 2;
    out.push(0, 0, 0, Math.cos(a) * r, Math.sin(a) * r, distance);
  }
  return { positions: new Float32Array(out), radius: r };
}

/**
 * 面光：真实的矩形边框 + 一条法线短箭头（面光没有朝向就没意义）。
 * 箭头朝 **-Z**：three 的 `light.lookAt(target)` 是让灯的 -Z 面向目标。
 */
export function rectPositions(w, h, arrowLen = 0.4) {
  const x = w / 2, y = h / 2;
  const out = [
    -x, -y, 0, x, -y, 0,
    x, -y, 0, x, y, 0,
    x, y, 0, -x, y, 0,
    -x, y, 0, -x, -y, 0,
    /* 法线：沿 -Z 出去，末端两笔当箭头 */
    0, 0, 0, 0, 0, -arrowLen,
    0, 0, -arrowLen, -x * 0.18, 0, -arrowLen * 0.7,
    0, 0, -arrowLen, x * 0.18, 0, -arrowLen * 0.7,
  ];
  return new Float32Array(out);
}

/**
 * 一盏灯要画什么（纯数据，node 里可测）。
 *
 * @param {object} entry 库坐标：{slot,type,color,pos,target?,quaternion?,angleDeg,distance,size}
 * @returns {{icon:Float32Array|null, range:Float32Array|null, radius:number}}
 */
export function gizmoGeometry(entry) {
  const icon = asteriskPositions(1);
  switch (entry.type) {
    case 'point': {
      if (!(entry.distance > 0)) return { icon, range: null, radius: 0 };
      /* 圆环画在**地面**上，不是灯所在的高度：用户要看的是"这盏灯照到地上多大一片"，
         而且还挂在灯的高度上画，半径 5m 的环会一路穿过天花板，看着像画错的辅助线。 */
      const h = Math.max(0, entry.pos?.[1] ?? 0);
      const r = Math.sqrt(Math.max(0, entry.distance ** 2 - h * h));
      return { icon, range: ringPositions(r, 0), radius: r, ringWorld: true };
    }
    case 'spot': {
      const len = entry.distance > 0 ? entry.distance : CONE_FALLBACK;
      const { positions, radius } = conePositions(entry.angleDeg ?? 30, len);
      return { icon, range: positions, radius };
    }
    case 'area': {
      const [w, h] = entry.size ?? [1, 0.5];
      return { icon: null, range: rectPositions(w, h, Math.max(0.25, Math.min(w, h) * 0.5)), radius: 0 };
    }
    default:
      /* sun / moon / hemi：没有位置，不画。它们的方向属于"环境时间"那条路 */
      return { icon: null, range: null, radius: 0 };
  }
}

/** 这个槽位要不要画 */
export const gizmoWanted = (type) => type === 'point' || type === 'spot' || type === 'area';

/**
 * 光源实体管理器。
 *
 * `sync(entries)` 换一批灯（场景重装配后调用）；`update(camera)` 每帧把图标的
 * 缩放拉到恒定像素；`setVisible(v)` 是那个按钮。
 */
export function createLightGizmos({ renderer, camera, canvas }) {
  const root = new THREE.Group();
  root.name = 'lights-gizmo';
  root.visible = false;
  renderer.overlay.add(root);

  const iconMat = new LineMaterial({
    vertexColors: true,
    linewidth: ICON_WIDTH,
    transparent: true,
    depthWrite: false,
    /* 灯常在灯罩里、墙后面。开深度测试的话"显示光源"点下去什么也看不见 */
    depthTest: false,
  });
  const rangeMat = new LineMaterial({
    vertexColors: true,
    linewidth: RANGE_WIDTH,
    transparent: true,
    opacity: 0.4,
    depthWrite: false,
    depthTest: false,
  });
  const syncResolution = () => {
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    for (const m of [iconMat, rangeMat]) m.resolution.set(w, h);
  };
  syncResolution();

  /** slot → {icon, range, world} */
  let items = [];

  const lineOf = (positions, material) => {
    const geo = new LineSegmentsGeometry();
    geo.setPositions(positions);
    const line = new LineSegments2(geo, material);
    line.renderOrder = 12;
    line.frustumCulled = false;
    return line;
  };

  const vertexColor = (positions, hex) => {
    /* fat line 支持逐顶点色（几何属性 instanceColorStart/End）；同一盏灯一个色就够了 */
    const c = new THREE.Color(hex);
    const n = positions.length / 3;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b;
    }
    return arr;
  };

  const dispose = () => {
    for (const it of items) {
      for (const line of [it.icon, it.range]) {
        if (!line) continue;
        root.remove(line);
        line.geometry.dispose();
      }
    }
    items = [];
  };

  const sync = (entries) => {
    dispose();
    for (const e of entries) {
      if (!gizmoWanted(e.type)) continue;
      const { icon, range } = gizmoGeometry(e);
      const holder = new THREE.Group();
      holder.name = `light:${e.slot}`;
      holder.position.set(e.pos[0], e.pos[1], e.pos[2]);
      /* 朝向：有矩阵的（面光）用它，有靶点的（锥光）从 pos→target，点光无所谓 */
      if (e.quaternion) holder.quaternion.fromArray(e.quaternion);
      else if (e.target) {
        const dir = new THREE.Vector3(e.target[0] - e.pos[0], e.target[1] - e.pos[1], e.target[2] - e.pos[2]);
        if (dir.lengthSq() > 1e-9) holder.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir.normalize());
      }
      const item = {
        slot: e.slot, type: e.type, icon: null, range: null, holder, entry: e,
        /** 点光的衰减环是**世界坐标**（贴地），要跟着灯的水平位置走 */
        ringWorld: false,
      };
      if (icon) {
        const line = lineOf(icon, iconMat);
        line.geometry.setColors(vertexColor(icon, e.color ?? '#ffffff'));
        /* 图标是恒定屏幕尺寸：局部单位 1，按每帧的相机距离缩放 */
        item.icon = line;
        holder.add(line);
      }
      if (range) {
        const line = lineOf(range, rangeMat);
        line.geometry.setColors(vertexColor(range, e.color ?? '#ffffff'));
        item.range = line;
        /* 点光的衰减环是"地上多大一片"，几何在世界坐标里（贴地、绕原点画的），
           所以要挪到灯的正下方；锥体/面光贴在灯上，跟着 holder 走。 */
        if (gizmoGeometry(e).ringWorld) {
          item.ringWorld = true;
          line.position.set(e.pos[0], 0, e.pos[2]);
          root.add(line);
        } else {
          holder.add(line);
        }
      }
      root.add(holder);
      items.push(item);
    }
    return items.length;
  };

  /** 每帧：图标拉到恒定像素；关掉的灯线变暗（一眼看出哪盏没开） */
  const update = () => {
    if (!root.visible) return;
    const h = canvas.clientHeight || 1;
    const k = (2 * Math.tan((camera.fov * Math.PI) / 360)) / h;
    for (const it of items) {
      if (!it.icon) continue;
      const d = camera.position.distanceTo(it.holder.position);
      it.icon.scale.setScalar(Math.max(1e-4, d * k * ICON_PX));
    }
  };

  /**
   * 屏幕点选一盏灯：按"到图标中心的像素距离"判，比射线打细线框稳得多
   * （线框只有 2px 宽，还叠了一堆斜线；按圆判定手感才对）。
   * 返回 slot 或 null。没显示光源时就别抢物件的点击。
   */
  /**
   * 拖动一盏灯：**只挪已经画好的东西**，不重建几何（拖动是每帧一次）。
   * 图标 + 锥体在 holder 上，点光的衰减环单独在世界里，两处都要动。
   */
  const moveTo = (slot, pos) => {
    const it = items.find((x) => x.slot === slot);
    if (!it) return;
    it.entry.pos = [pos[0], pos[1], pos[2]];
    it.holder.position.set(pos[0], pos[1], pos[2]);
    if (!it.range || !it.ringWorld) return;
    /* 环半径随灯高变化：灯抬高了，同样照射距离落到地上的圈就变小 */
    const h = Math.max(0, pos[1]);
    const r = Math.sqrt(Math.max(0, (it.entry.distance ?? 0) ** 2 - h * h));
    it.range.position.set(pos[0], 0, pos[2]);
    if (Math.abs((it.ringRadius ?? -1) - r) > 1e-3) {
      it.ringRadius = r;
      it.range.geometry.setPositions(ringPositions(r, 0));
    }
  };

  const hitTest = (x, y) => {
    if (!root.visible) return null;
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    const v = new THREE.Vector3();
    let best = null;
    for (const it of items) {
      v.copy(it.holder.position).project(camera);
      const sx = (v.x * 0.5 + 0.5) * w;
      const sy = (-v.y * 0.5 + 0.5) * h;
      const d = Math.hypot(sx - x, sy - y);
      if (d <= ICON_PX * 0.9 && (!best || d < best.d)) best = { slot: it.slot, d };
    }
    return best ? best.slot : null;
  };

  return {
    sync,
    update,
    syncResolution,
    moveTo,
    hitTest,
    setVisible(v) { root.visible = Boolean(v); },
    get visible() { return root.visible; },
    /** 验收用：画了哪些槽、每种多少条线 */
    info: () => ({
      visible: root.visible,
      slots: items.map((it) => ({
        slot: it.slot,
        type: it.type,
        iconSegments: it.icon ? it.icon.geometry.attributes.instanceStart.count : 0,
        rangeSegments: it.range ? it.range.geometry.attributes.instanceStart.count : 0,
      })),
    }),
    dispose() {
      dispose();
      renderer.overlay.remove(root);
      iconMat.dispose();
      rangeMat.dispose();
    },
  };
}
