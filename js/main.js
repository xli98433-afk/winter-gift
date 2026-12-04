import * as THREE from "three";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";

const QUERY = new URLSearchParams(location.search);
const PARAMS = {
  id: QUERY.get("g"),
  preview: QUERY.get("preview") === "1",
  mock: QUERY.get("mock") === "1"
};
const COARSE = window.matchMedia("(pointer: coarse)").matches;
const SMALL = window.matchMedia("(max-width: 768px)").matches;
const CORES = navigator.hardwareConcurrency || 8;
const MEMORY = navigator.deviceMemory || 8;
const REDUCED = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const DEMO = QUERY.get("demo") === "1";
const DEBUG_START = QUERY.get("debug") === "1";

const QUALITY_TIERS = {
  high: { dust: 52000, garland: 10000, glints: 1200, snow: 1200, bokeh: 40, stars: 1500, ripple: 7, dpr: 2, bloom: 1.0 },
  medium: { dust: 45000, garland: 9000, glints: 800, snow: 900, bokeh: 30, stars: 1100, ripple: 5, dpr: 2, bloom: 0.85 },
  low: { dust: 24000, garland: 5500, glints: 500, snow: 560, bokeh: 18, stars: 700, ripple: 4, dpr: 1.85, bloom: 0.75 }
};

function detectQuality() {
  const forced = QUERY.get("quality");
  if (forced && Object.prototype.hasOwnProperty.call(QUALITY_TIERS, forced)) return forced;
  if (COARSE && (SMALL || CORES <= 4 || MEMORY <= 4)) return "low";
  if (COARSE || CORES <= 4 || MEMORY <= 4) return "medium";
  return "high";
}

const QUALITY = detectQuality();
const TIER = QUALITY_TIERS[QUALITY];
const LOW_POWER = QUALITY !== "high";

// ---------- 渲染分辨率（手机相纸锯齿的根因：dpr 被压到 1.3 + 全场景无抗锯齿） ----------
const DPR_CAP = Math.min(window.devicePixelRatio || 1, TIER.dpr);
const DPR_FLOOR = Math.min(DPR_CAP, 1.5);
let pixelRatio = DPR_CAP;
let dprGoodStreak = 0;
let dprNextAdjust = 0;
let dprFrameTime = 0;
let dprFrameCount = 0;

const COUNT = {
  dust: TIER.dust,
  garland: TIER.garland,
  glints: TIER.glints,
  photos: 12,
  snow: TIER.snow,
  bokeh: TIER.bokeh,
  stars: TIER.stars,
  ripple: TIER.ripple
};

const PALETTE = [0xffffff, 0x409ef5, 0xe7f5ff, 0x72bdff, 0xffffff, 0x287edb, 0x99ceff];
// 蓝白冷杉配色（参考 GestureChristmasTree silver 主题）
const TREE_COLORS = ['#ffffff', '#409ef5', '#e7f5ff', '#72bdff', '#ffffff', '#287edb', '#99ceff'];
const NEEDLE_DEEP = new THREE.Color('#183866');
const NEEDLE_MID = new THREE.Color('#6a99de');
const NEEDLE_TIP = new THREE.Color('#d6e6ff');
const BULB_WARM = new THREE.Color('#ffc98a');
const BULB_COOL = new THREE.Color('#9ac8ff');
const STAR_TINT = new THREE.Color('#f8fcff');

// ---------- 冰晶树的世界尺寸（参考 GestureChristmasTree：细高蓝白冷杉） ----------
const TREE_H = 17.6;         // 树高（细高，高径比≈2.4）
const TREE_Y0 = -5.4;        // 树底位置
const TREE_R = 7.2;          // 底部最大半径
const SPIRAL_TURNS = 4.25;   // 螺旋圈数（参考文件 4.25 圈）
const SPIRAL_OPEN = 0.15;    // 螺旋顶端收敛幅度

function smoothstep(a, b, x) {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

// 可复现随机数（同一棵树每次生成一致）
function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- 树形骨架：30 层分层下垂的枝条（参考 tree-form.js） ----
const FOLIAGE_STYLE = {
  tiers: 30, skirt: 0.1, tierJitter: 0.5, droop: [0.24, 0.44],
  trunkGap: 0.3, spread: 0.4, contrast: 0.9,
  needles: 220000, needleLength: [0.05, 0.12], needleAlpha: 0.082,
  dots: 46000, dotAlpha: 0.19, haze: 16000,
  bulbStrands: 3, bulbsPerStrand: 230, bulbCoolShare: 0.3, bulbGain: 1.25,
};

// 归一化高度 h（0 树底 → 1 树顶）处的外轮廓半径：线性细高锥形
function envelopeRadius(h) {
  return TREE_R * (1 - Math.min(1, Math.max(0, h))) + 0.22;
}
function heightOf(y) {
  return (y - TREE_Y0) / TREE_H;
}

function buildBranches(rand, style = FOLIAGE_STYLE) {
  const branches = [];
  let totalLength = 0;
  for (let i = 0; i < style.tiers; i++) {
    const f = i / (style.tiers - 1);
    const reach = TREE_R * Math.pow(1 - f * 0.97, 1.04) + 0.14;
    const tierY = TREE_Y0 + TREE_H * (style.skirt + (0.955 - style.skirt) * Math.pow(f, 0.95))
      + (rand() - 0.5) * style.tierJitter;
    const count = Math.max(4, Math.round((7 + 15 * (1 - f)) * (0.8 + rand() * 0.4)));
    const offset = rand() * Math.PI * 2;
    for (let b = 0; b < count; b++) {
      const angle = offset + ((b + rand() * 0.85) / count) * Math.PI * 2;
      const length = reach * (0.7 + rand() * 0.35);
      branches.push({
        angle, length, f,
        y: tierY + (rand() - 0.5) * (0.3 + style.tierJitter * 0.5),
        droop: style.droop[0] + rand() * (style.droop[1] - style.droop[0]),
      });
      totalLength += length;
    }
  }
  let acc = 0;
  for (const br of branches) { acc += br.length / totalLength; br.cumulative = acc; }
  return { branches, totalLength };
}

function pickBranch(form, rand) {
  const u = rand(), list = form.branches;
  let low = 0, high = list.length - 1;
  while (low < high) { const mid = (low + high) >> 1; if (list[mid].cumulative < u) low = mid + 1; else high = mid; }
  return list[low];
}

function spinePoint(br, s, out, style = FOLIAGE_STYLE) {
  const r = style.trunkGap + s * br.length;
  out[0] = Math.cos(br.angle) * r;
  out[1] = br.y - br.length * (0.06 * s + br.droop * s * s);
  out[2] = Math.sin(br.angle) * r;
  return out;
}

// 枝条周围扁平体积内的一个点；返回 [x, y, z, s, 亮度 0..1]
function foliagePoint(br, s, rand, out, style = FOLIAGE_STYLE) {
  spinePoint(br, s, out, style);
  const width = (0.06 + 0.32 * s) * br.length * style.spread;
  const lateral = (rand() * 2 - 1) * width, vertical = (rand() * 2 - 1) * width * 0.35;
  out[0] += -Math.sin(br.angle) * lateral;
  out[2] += Math.cos(br.angle) * lateral;
  out[1] += vertical;
  const radial = Math.min(1, Math.hypot(out[0], out[2]) / envelopeRadius(heightOf(out[1])));
  const raw = (0.45 + 0.55 * s) * (0.7 + 0.3 * radial) * (0.8 + 0.35 * rand()) + vertical * 0.4;
  out[3] = s;
  out[4] = Math.min(1, Math.max(0, 0.6 + (raw - 0.6) * style.contrast));
  return out;
}

// 螺旋光带（领航星上升轨迹）：沿细高锥面缠绕
function spiralPoint(u, phase) {
  const height = Math.max(0, Math.min(1, u));
  const unit = Math.max(0, Math.min(1, height / SPIRAL_OPEN));
  const spread = unit * unit * unit * (unit * (unit * 6 - 15) + 10);
  const radius = TREE_R * 1.12 * (1 - height) * spread;
  const angle = height * Math.PI * 2 * SPIRAL_TURNS + phase;
  return [Math.cos(angle) * radius, TREE_Y0 + height * (TREE_H + 0.52), Math.sin(angle) * radius];
}

// 兼容旧的 coneRadius/coneY 调用（若还有残留引用）
function coneRadius(u) { return envelopeRadius(1 - u); }
function coneY(u) { return TREE_Y0 + u * TREE_H; }

function galaxyPosition(scale = 1) {
  // 散开成星云：以照片环为中心的两条旋臂 + 一层稀薄球壳晕。
  // 早期版本是半径 10~24 的均匀球壳，桌面看着还行，手机竖屏可视宽度只有 ~14 个单位，
  // 结果大半粒子直接飞出画外，散完只剩黑背景 —— 这才是"不惊艳"的真正原因。
  if (Math.random() < 0.26) {
    // 球壳晕：给星云一点纵深，避免看起来像贴纸
    const r = (8 + Math.pow(Math.random(), 0.7) * 8) * scale;
    const theta = Math.random() * Math.PI * 2;
    const cosPhi = Math.random() * 2 - 1;
    const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
    return [
      r * sinPhi * Math.cos(theta),
      r * cosPhi * 0.62 + 3.6,
      r * sinPhi * Math.sin(theta * 0.9)
    ];
  }
  // 旋臂盘：绕照片环铺开，胳膊随半径拧过去，一眼能看出"星系"。
  // 盘面必须倾斜 —— 正对相机的水平盘在竖屏里会变成一条贯穿屏幕的亮带（试过，很丑）
  const r = (5.2 + Math.pow(Math.random(), 0.62) * 7.4) * scale;
  const arm = (Math.random() < 0.5 ? 0 : Math.PI) + r * 0.3 + (Math.random() - 0.5) * 0.78;
  const tilt = 0.62;
  const z0 = Math.sin(arm) * r;
  return [
    Math.cos(arm) * r,
    3.6 + z0 * Math.sin(tilt) + (Math.random() - 0.5) * 2.4,
    z0 * Math.cos(tilt) * 0.9
  ];
}

function iceColor(random, bright) {
  const c = new THREE.Color();
  const t = random;
  c.setRGB(
    0.74 + 0.26 * t + bright * 0.1,
    0.86 + 0.14 * t + bright * 0.06,
    0.99
  );
  return c;
}

// ---------- 统一的冰晶点云着色器 ----------
const POINT_VERT = `
  attribute vec3 aTree;
  attribute vec3 aGalaxy;
  attribute float aSize;
  attribute float aBright;
  attribute vec3 aColor;
  attribute float aPhase;
  attribute float aU;
  attribute float aDelay;
  attribute float aKind;
#ifdef USE_BOX
  // 礼物盒目标点：与树、星云共用同一批粒子，只是换一组落点，零新增开销
  attribute vec3 aBox;
  attribute float aPart;   // 0 = 盒身, 1 = 盒盖（打开时向上翻飞）
  attribute float aEdge;   // 0 = 面内, 0.5 = 丝带, 1 = 棱
#endif

  uniform float uTime;
  uniform float uProgress;
  uniform float uGrowth;
  uniform float uOpacity;
  uniform float uPixelRatio;
  uniform float uSizeScale;
  uniform float uBack;
  uniform float uHighlight;
  uniform float uTurns;
  uniform float uSwirl;
  uniform float uFlash;
  uniform vec3 uCamXZ;
  uniform float uFacing;
  uniform float uBox;    // 0 = 星云, 1 = 盒子成形
  uniform float uOpen;   // 0 = 盒盖闭合, 1 = 完全散尽
  uniform float uSolid;  // 实体盒体不透明度（1 = 实心还在，0 = 已化掉）

  varying vec3 vColor;
  varying float vAlpha;
  varying float vKind;

  void main() {
    vKind = aKind;
    // 错峰扩散：每个粒子在 delay 之后的 0.3 进度内完成散开。
    // delay 范围 0.15~0.7（按高度），progress 0.15 前树保持完整，之后从下往上分批散开
    float t = clamp((uProgress - aDelay) / 0.3, 0.0, 1.0);
    float q = 1.0 - pow(1.0 - t, 5.0);
    float p1 = t - 1.0;
    float bk = 1.0 + 2.05 * p1 * p1 * p1 + 1.05 * p1 * p1;
    float e = mix(q, bk, uBack);
    vec3 pos = mix(aTree, aGalaxy, e);

    // 旋涡：散开途中整片云绕 Y 轴旋进，像树被"拧"开；t=1 时 arc 归零，落点精确不跑偏。
    // 只改位置不改数量，所以惊艳感是白拿的，不额外烧 GPU。
    float arc = sin(3.14159265 * t);
    if (uSwirl > 0.001 && arc > 0.001) {
      float ang = uSwirl * arc;
      float ca = cos(ang);
      float sa = sin(ang);
      pos.xz = vec2(pos.x * ca - pos.z * sa, pos.x * sa + pos.z * ca);
    }

#ifdef USE_BOX
    // ——— 第三形态：整片星云收拢成一只礼物盒 ———
    float bt = clamp(uBox, 0.0, 1.0);
    float be = 1.0 - pow(1.0 - bt, 4.0);
    // 汇聚途中整团再绕中心旋进一次，落点靠 be=1 时旋转归零保证精确
    float bArc = sin(3.14159265 * bt) * 1.5;
    float bc = cos(bArc);
    float bs = sin(bArc);
    pos.xz = vec2(pos.x * bc - pos.z * bs, pos.x * bs + pos.z * bc);
    pos = mix(pos, aBox, be);
    // 成形后极轻的呼吸，让盒子像"活的"而不是一块静态点阵
    pos.y += sin(uTime * 1.1 + aPhase * 6.2831) * 0.016 * bt;

    // 打开：盒盖先被顶飞，盒身随后炸成雾。
    // 只做"整体等比外扩"会看起来像盒子在膨胀，必须给每颗粒子一个随机方向才会散开
    float ot = clamp(uOpen, 0.0, 1.0);
    float lid = step(0.5, aPart);
    if (ot > 0.0005) {
      vec3 dir = normalize(aBox - vec3(0.0, 3.6, 0.0) + vec3(0.0001));
      // 每个粒子一条自己的逃逸方向（用已有的 aPhase 生成，不必新增属性）
      vec3 jitter = normalize(vec3(
        sin(aPhase * 27.31 + 1.7),
        sin(aPhase * 41.77 + 0.4),
        sin(aPhase * 13.93 + 2.9)
      ) + vec3(0.0001));
      // Let the knot loosen before the lid follows.
      float lidT = clamp((ot - 0.14) / 0.42, 0.0, 1.0);
      float lidK = pow(lidT, 1.7);
      float bodyT = clamp((ot - 0.1) / 0.6, 0.0, 1.0);
      // 平方缓动：前段几乎不动，攒到后半段才真正炸开。
      // 用 ease-out 会让盒子在 0.3 秒内就散成一团星尘，看不到"盒子空了"那一下
      float bodyK = bodyT * bodyT;
      // 棱线是盒子的"骨架"，让它比盒面更晚散：盒子会像是先裂开再解体，
      // 而不是一瞬间糊成一团看不出形状的星尘
      float jitterScale = aEdge > 0.75 ? 0.22 : 1.0;
      // 盖面粒子的抬升量要和实体盖子对齐（原来 9.5 会飞到实体盖子上面，
      // 画面上变成"飞碟 + 下面还有个盖子"）
      pos += dir * mix(bodyK * 5.5, lidK * 1.8, lid);
      // 随机位移要等盒子先"撑大"之后才起作用：一上来就雾化会让方形在两三帧内变成一团圆云
      pos += jitter * mix(bodyK * bodyK * 5.0 * jitterScale, lidK * 1.5, lid);
      pos.y += lid * lidK * 5.4;
      pos.y -= (1.0 - lid) * bodyK * 1.8;
      // 缎带上的粒子比盒面更早、更垂直地"被抽走" —— 几万颗一起炸开时，
      // 只有这一小撮先往上飘，才能在画面里读出一道银色的上升带
      float rib = step(0.25, aEdge) * (1.0 - step(0.75, aEdge));
      pos.y += rib * pow(clamp((ot - 0.04) / 0.7, 0.0, 1.0), 1.4) * 7.0 * (0.55 + 0.75 * aBright);
      pos.xz += rib * dir.xz * pow(clamp((ot - 0.04) / 0.7, 0.0, 1.0), 1.6) * 1.6;
    }

    // 打开瞬间的一记闷响式闪光（很短，只亮一下就散）
    float burst = exp(-pow((ot - 0.055) / 0.075, 2.0)) * 0.85 * bt;
#endif

    // 点火闪光：粒子离枝的瞬间亮一下，配合错峰延迟形成自下而上扫过的光浪
    float flash = uFlash * exp(-pow((t - 0.2) / 0.11, 2.0));

    // 星云态增益：越接近星云，颗粒越大越亮。
    // 散开后粒子被摊到半径 20+ 的球壳里，单颗粒在屏幕上只有 1~2px，不放大就会"散完就空"
    // 盒子态关掉：粒子重新挤进 5.6 见方的空间，再放大就糊成一片白
    float gb = smoothstep(0.28, 0.9, uProgress) * (1.0 - uBox);

    float g = uGrowth;
    float vis = 1.0 - smoothstep(g - 0.035, g, aU);
    float edge = exp(-pow((aU - g) / 0.055, 2.0)) * (1.0 - step(0.998, g));
#ifdef USE_BOX
    // 盒子态不受"树长到哪亮到哪"影响，也不该有生长边缘的光晕
    vis = mix(vis, 1.0, bt);
    edge = edge * (1.0 - bt);
#endif

    vec3 outward = normalize(vec3(pos.x, 0.0, pos.z) + vec3(0.0001));
    float face = dot(outward, uCamXZ);
    float shade = mix(1.0, smoothstep(-0.9, 0.5, face) * 0.7 + 0.3, uFacing);

    float tw = 0.86 + 0.14 * sin(uTime * 1.55 + aPhase * 6.2831);
    float hl = 0.0;
    if (uHighlight > 0.0) {
      float wave = sin((aU * uTurns - uTime * 0.34) * 6.2831);
      hl = pow(max(0.0, wave), 12.0) * uHighlight;
    }

    vec4 mv = modelViewMatrix * vec4(pos, 1.0);
    float size = aSize * uSizeScale * (1.0 + edge * 2.4 + hl * 0.45 + flash * 0.85 + gb * 0.95) * (300.0 / max(0.001, -mv.z));
#ifdef USE_BOX
    // 丝带颗粒少，靠"大而柔"而不是"小而亮"才能保住金属感（小而亮的点叠起来一定是白的）
    // 盒面颗粒缩到 1.2 倍：52k 颗挤在 4.9 米的盒子上，1.55 倍的点径会让点彼此叠成一片白雾
    float ribbonBoost = aEdge > 0.25 && aEdge < 0.75 ? 0.34 : 0.12;
    size *= 1.0 + bt * ribbonBoost;
#endif
    gl_PointSize = max(1.15, size) * uPixelRatio;
    gl_Position = projectionMatrix * mv;

    vColor = mix(aColor, vec3(0.34, 0.62, 1.0), 0.2 + edge * 0.3);
    vAlpha = (aBright + hl * 1.7 + edge * 2.6) * tw * vis * uOpacity * shade * (1.0 + gb * 0.45)
           + flash * 0.5 * uOpacity * vis;
#ifdef USE_BOX
    // Let the box finish forming before the wrapping takes over from the dust.
    float assembled = smoothstep(0.64, 0.98, bt) * uSolid;
    float boxLight = aEdge > 0.75 ? 0.23 : (aEdge > 0.25 ? 0.23 : 0.065);
    boxLight *= mix(1.0 + (1.0 - uSolid) * 1.65, 0.014 + aBright * 0.08, assembled);
    vColor = mix(vColor, vec3(0.86, 0.94, 1.0), bt * 0.6);
    if (aEdge > 0.25 && aEdge < 0.75) vColor = mix(vColor, vec3(1.0, 0.75, 0.45), bt);
    vAlpha = vAlpha * (1.0 - bt) + (boxLight + burst) * tw * uOpacity * bt;
    // 打开后整盒淡出，最后只剩干净的夜空。
    // 晚一点才开始淡：先让粒子飞出去被看见，飞远了自然就暗了，比一边飞一边消失更像"散开"
    vAlpha *= 1.0 - smoothstep(0.45, 0.95, ot);
#endif
  }
`;

const POINT_FRAG = `
  varying vec3 vColor;
  varying float vAlpha;
  varying float vKind;
  void main() {
    vec2 c = gl_PointCoord - vec2(0.5);
    float d = length(c) * 2.0;
    if (d > 1.0) discard;
    float core = exp(-d * d * 12.0);
    float halo = exp(-d * d * 3.0) * 0.18;
    float star = 0.0;
    if (vKind > 0.5) {
      float ax = exp(-abs(c.y) * 30.0) * exp(-abs(c.x) * 3.2);
      float ay = exp(-abs(c.x) * 30.0) * exp(-abs(c.y) * 3.2);
      star = (ax + ay) * 1.1;
    }
    float alpha = (core * 0.95 + halo + star) * vAlpha;
    if (alpha < 0.003) discard;
    // 冷白：粒子锐利，靠 bloom 产生柔和辉光（参考 GestureChristmasTree 的做法）
    vec3 tint = mix(vColor, vec3(0.85, 0.93, 1.0), 0.35);
    gl_FragColor = vec4(tint * (0.82 + 0.35 * core), alpha);
  }
`;

function makePointMaterial(overrides = {}, defines = null) {
  return new THREE.ShaderMaterial({
    uniforms: Object.assign({
      uTime: { value: 0 },
      uProgress: { value: 0 },
      uGrowth: { value: 1 },
      uOpacity: { value: 1 },
      uPixelRatio: { value: 1 },
      uSizeScale: { value: 1 },
      uBack: { value: 0 },
      uHighlight: { value: 0 },
      uTurns: { value: SPIRAL_TURNS },
      uSwirl: { value: 0.85 },
      uFlash: { value: 0 },
      uBox: { value: 0 },
      uOpen: { value: 0 },
      uSolid: { value: 1 },
      uCamXZ: { value: new THREE.Vector3(0, 0, 1) },
      uFacing: { value: 0 }
    }, overrides),
    defines: defines || {},
    vertexShader: POINT_VERT,
    fragmentShader: POINT_FRAG,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    toneMapped: false
  });
}

const CAPTION_FONT = '"Segoe Script", "Comic Sans MS", "Snell Roundhand", "Brush Script MT", "KaiTi", "STKaiti", "Kaiti SC", cursive';

const GIFT = {
  to: "",
  from: "",
  date: "2026.12.25",
  message: "",
  captions: [],
  photos: []
};

let CAPTIONS = [
  "第一次见你",
  "一起看的雪",
  "你笑的样子",
  "冬天很快乐",
  "想和你过年",
  "我们的小事",
  "记住这一刻",
  "下次还要来",
  "给你留的",
  "新年快乐",
  "一直在一起",
  "未完待续"
];

const app = {
  mode: "tree",
  progress: 0,
  target: 0,
  focusIndex: -1,
  focusAmount: 0,
  time: 0,
  growth: 0,
  started: false,
  // 第三幕：照片看完 → 粒子收拢成礼物盒 → 点开 → 散尽
  box: 0,          // 0 星云形态，1 盒子成形
  boxTarget: 0,
  open: 0,         // 0 盒盖闭合，1 完全散尽
  openTarget: 0,
  seen: new Set(), // 已看过的照片索引（全部看过才放出礼物入口）
  giftReady: false,
  opened: false
};

let finaleShown = false;
let giftHintShown = false;

const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
const cameraOrbit = { theta: 0.7, phi: 1.18, targetTheta: 0.7, targetPhi: 1.18 };
const hand = { x: 0.5, y: 0.5, active: false };

const $ = id => document.getElementById(id);
const toastEl = $("toast");
let toastTimer = 0;
function toast(text) {
  toastEl.textContent = text;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2600);
}

let debugEnabled = DEBUG_START;
let gestureDebug = "—";

function setDebug(text) {
  gestureDebug = text;
  const el = document.getElementById("debug");
  if (!el) return;
  el.textContent = "quality " + QUALITY + "\n" + text;
  el.classList.toggle("hidden", !debugEnabled);
}

let renderer, scene, camera, composer, bloomPass;
let starGlowTexture;
let particleSystem, sparkleSystem, garlandSystem, hazeSystem;
let ornamentSystem = null, giftSystem = null, ribbonSystem = null;
let needleSystem = null, bulbSystem = null;
let starMesh, starGlow, starFlare;
let snowSystem, starField, groundPlane, atmosphere, rippleSystem, bokehSystem, bokehGroup, baseGlow;
let glowTexture, bokehTexture, starTexture, flareTexture, diamondTexture;

let photoSystem;
let focusLight;
let captionGroup;
let captionSets = [];
let captionProgress = 0;
let captionIndex = -1;
const lookAt = new THREE.Vector3(0, 3.6, 0);
const cameraPosition = new THREE.Vector3(0, 3.6, 30);

function makeGlowTexture(inner = 1) {
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, "rgba(220,244,255,1)");
  g.addColorStop(0.22, "rgba(186,224,255,0.85)"); 
  g.addColorStop(0.55, `rgba(150,206,255,${0.22 * inner})`);
  g.addColorStop(1, "rgba(120,180,255,0)");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function makeBokehTexture() {
  const size = 128;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  // 严格的高斯衰减：旧版 0→0.35 几乎没掉，叠出来是个"平顶灰圆盘"，看着像脏了。
  // 现在峰值压低、边缘一路平滑收到 0，才是光斑该有的样子
  const stops = [
    [0.00, 0.200], [0.20, 0.170], [0.40, 0.106], [0.60, 0.047],
    [0.75, 0.021], [0.88, 0.009], [0.96, 0.002], [1.00, 0.000]
  ];
  stops.forEach(([r, a]) => g.addColorStop(r, `rgba(232,243,255,${a})`));
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
  ctx.fill();
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function makeStarTexture() {
  const S = 512;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = S;
  const ctx = canvas.getContext("2d");
  const cx = S / 2, cy = S / 2;
  const outer = S * 0.40;
  const inner = outer * 0.40;
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const radius = i % 2 === 0 ? outer : inner;
    const angle = -Math.PI / 2 + i * Math.PI / 5;
    pts.push([cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius]);
  }
  const path = () => {
    ctx.beginPath();
    pts.forEach((pt, i) => i ? ctx.lineTo(pt[0], pt[1]) : ctx.moveTo(pt[0], pt[1]));
    ctx.closePath();
  };

  // 核心柔光（很轻，避免糊成一团）
  const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, S * 0.5);
  halo.addColorStop(0, "rgba(214,236,255,0.34)");
  halo.addColorStop(0.45, "rgba(178,214,255,0.10)");
  halo.addColorStop(1, "rgba(140,190,255,0)");
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, S, S);

  // 主体：五角星，边缘极轻发光
  ctx.save();
  ctx.shadowColor = "rgba(198,228,255,0.85)";
  ctx.shadowBlur = S * 0.045;
  path();
  const body = ctx.createRadialGradient(cx, cy - outer * 0.2, 0, cx, cy, outer * 1.02);
  body.addColorStop(0, "rgba(255,255,255,1)");
  body.addColorStop(0.55, "rgba(246,251,255,1)");
  body.addColorStop(1, "rgba(214,234,255,1)");
  ctx.fillStyle = body;
  ctx.fill();
  ctx.restore();

  // 折面：让星有实体感，不是一片白
  ctx.save();
  path();
  ctx.clip();
  for (let i = 0; i < 10; i++) {
    const p1 = pts[i], p2 = pts[(i + 1) % 10];
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(p1[0], p1[1]);
    ctx.lineTo(p2[0], p2[1]);
    ctx.closePath();
    ctx.fillStyle = i % 2 === 0 ? "rgba(176,210,246,0.42)" : "rgba(255,255,255,0.10)";
    ctx.fill();
  }
  // 中心高光核
  const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, outer * 0.42);
  core.addColorStop(0, "rgba(255,255,255,0.95)");
  core.addColorStop(0.5, "rgba(255,255,255,0.35)");
  core.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = core;
  ctx.fillRect(0, 0, S, S);
  ctx.restore();

  // 锐利亮边
  path();
  ctx.strokeStyle = "rgba(255,255,255,1)";
  ctx.lineWidth = S * 0.009;
  ctx.lineJoin = "miter";
  ctx.stroke();

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function makeDiamondTexture() {
  // 视频树顶：菱形/钻石形发光体（上端宽圆、下端收尖，倒水滴状）
  const S = 256;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = S;
  const ctx = canvas.getContext("2d");
  const cx = S / 2, cy = S / 2;
  // 菱形：上尖、下尖、左右尖，但上端更宽圆、下端更收尖（纵向拉长）
  const topY = cy - S * 0.42;      // 上尖
  const bottomY = cy + S * 0.46;   // 下尖（更长，收尖）
  const leftX = cx - S * 0.24;
  const rightX = cx + S * 0.24;
  const path = () => {
    ctx.beginPath();
    ctx.moveTo(cx, topY);
    ctx.quadraticCurveTo(rightX, cy, cx, bottomY);
    ctx.quadraticCurveTo(leftX, cy, cx, topY);
    ctx.closePath();
  };

  // 外层柔光
  const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, S * 0.5);
  halo.addColorStop(0, "rgba(224,240,255,0.30)");
  halo.addColorStop(0.5, "rgba(190,220,255,0.10)");
  halo.addColorStop(1, "rgba(150,200,255,0)");
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, S, S);

  // 主体：银白菱形，带碎钻颗粒质感
  ctx.save();
  ctx.shadowColor = "rgba(210,234,255,0.9)";
  ctx.shadowBlur = S * 0.06;
  path();
  const body = ctx.createRadialGradient(cx, cy - S * 0.12, 0, cx, cy, S * 0.48);
  body.addColorStop(0, "rgba(255,255,255,1)");
  body.addColorStop(0.55, "rgba(246,251,255,1)");
  body.addColorStop(1, "rgba(216,236,255,1)");
  ctx.fillStyle = body;
  ctx.fill();
  ctx.restore();

  // 碎钻颗粒：随机小亮点，营造闪烁感
  ctx.save();
  path();
  ctx.clip();
  for (let i = 0; i < 40; i++) {
    const a = Math.random() * Math.PI * 2;
    const rr = Math.sqrt(Math.random()) * S * 0.4;
    const px = cx + Math.cos(a) * rr;
    const py = cy + Math.sin(a) * rr;
    const sz = 0.5 + Math.random() * 1.6;
    ctx.fillStyle = Math.random() < 0.4 ? "rgba(255,255,255,0.9)" : "rgba(210,232,255,0.6)";
    ctx.beginPath();
    ctx.arc(px, py, sz, 0, Math.PI * 2);
    ctx.fill();
  }
  // 中心高光核
  const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, S * 0.3);
  core.addColorStop(0, "rgba(255,255,255,0.95)");
  core.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = core;
  ctx.fillRect(0, 0, S, S);
  ctx.restore();

  // 锐利亮边
  path();
  ctx.strokeStyle = "rgba(255,255,255,1)";
  ctx.lineWidth = S * 0.012;
  ctx.lineJoin = "round";
  ctx.stroke();

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function makeFlareTexture() {
  const S = 256;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = S;
  const ctx = canvas.getContext("2d");
  ctx.translate(S / 2, S / 2);
  const draw = (angle, len, width, alpha) => {
    ctx.save();
    ctx.rotate(angle);
    const g = ctx.createLinearGradient(-len, 0, len, 0);
    g.addColorStop(0, "rgba(255,255,255,0)");
    g.addColorStop(0.5, "rgba(226,240,255," + alpha + ")");
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.moveTo(-len, 0);
    ctx.lineTo(0, -width);
    ctx.lineTo(len, 0);
    ctx.lineTo(0, width);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  };
  draw(0, S * 0.5, S * 0.012, 0.65);
  draw(Math.PI / 2, S * 0.34, S * 0.01, 0.5);
  draw(Math.PI / 4, S * 0.18, S * 0.006, 0.3);
  draw(-Math.PI / 4, S * 0.18, S * 0.006, 0.3);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// ============ 开场动画：极光星降（金色流星划入 → 落地 → 螺旋上升点亮树） ============
// 参考 GestureChristmasTree 的 intro.js / falling-star.js，精简内联版。
const INTRO = {
  emerge: 2.4,       // 流星出现（画外）
  fall: 6.0,         // 下落时长
  landing: 0.9,      // 落地停顿
  rise: 4.6,         // 螺旋上升时长（点亮树）
  startX: 30, startY: 44, curve: -4,
  spiralOpen: SPIRAL_OPEN,
};

function introStarTrajectory(t) {
  // 返回 [x,y,z]：流星在开场时间 t 的位置
  const fallEnd = INTRO.emerge + INTRO.fall;          // 落地时刻
  const riseStart = fallEnd + INTRO.landing;          // 开始螺旋上升
  const riseEnd = riseStart + INTRO.rise;             // 到树顶
  const base = [0, TREE_Y0, 0];
  const top = spiralPoint(1.0, 0);

  if (t < INTRO.emerge) {
    // 画外待命（右上角远处）
    return [INTRO.startX + 4, INTRO.startY + 6, -2];
  }
  if (t < fallEnd) {
    // 下落：从右上斜向落到树底，弧线（受重力弯曲）
    const p = (t - INTRO.emerge) / INTRO.fall;
    const e = 1 - Math.pow(1 - p, 2.4);   // 加速下落
    const x = (1 - e) * INTRO.startX + Math.sin(e * Math.PI) * INTRO.curve;
    const y = INTRO.startY + (TREE_Y0 - INTRO.startY) * e;
    const z = -Math.sin(e * Math.PI) * 2;
    return [x, y, z];
  }
  if (t < riseStart) {
    return base;
  }
  if (t < riseEnd) {
    // 螺旋上升：沿 spiralPoint 从底到顶，点亮树
    const p = (t - riseStart) / INTRO.rise;
    // 缓动：先慢后快再收（类似参考 grow = 0.25p + 0.75*(0.5-0.5cos(pi*p))）
    const grow = 0.25 * p + 0.75 * (0.5 - 0.5 * Math.cos(p * Math.PI));
    return spiralPoint(Math.max(0.0001, grow), 0);
  }
  return top;
}

function introGrowth(t) {
  // 树点亮进度 0→1（与流星螺旋上升同步）
  const riseStart = INTRO.emerge + INTRO.fall + INTRO.landing;
  const riseEnd = riseStart + INTRO.rise;
  if (t < riseStart) return 0;
  if (t >= riseEnd) return 1;
  const p = (t - riseStart) / INTRO.rise;
  return 0.25 * p + 0.75 * (0.5 - 0.5 * Math.cos(p * Math.PI));
}

function makeGoldGlowTexture() {
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  const image = ctx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5) / size * 2 - 1, dy = (y + 0.5) / size * 2 - 1;
      const d = Math.min(1, Math.hypot(dx, dy));
      const value = Math.pow(1 - d, 2.4) * Math.exp(-d * d * 3.2);
      const i = (y * size + x) * 4;
      // 暖金：核心偏白，外圈金黄
      image.data[i] = 255;
      image.data[i + 1] = Math.round(255 * (0.85 + 0.15 * (1 - d)));
      image.data[i + 2] = Math.round(255 * (0.55 + 0.45 * (1 - d)));
      image.data[i + 3] = Math.round(255 * Math.min(1, value * 1.25));
    }
  }
  ctx.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

let meteorGroup = null;
let meteorGlow = null, meteorCore = null, meteorFlare = null;
let meteorTail = null;
let meteorTailPositions = null;
let introTime = 0;
let introDone = false;
let progressLock = false;   // 调试：锁定 progress 便于观察散开/回收中途帧

function buildIntroMeteor() {
  const goldGlow = makeGoldGlowTexture();
  meteorGroup = new THREE.Group();
  meteorGroup.visible = false;
  scene.add(meteorGroup);

  meteorCore = new THREE.Sprite(new THREE.SpriteMaterial({
    map: goldGlow, color: 0xfff7e6, transparent: true, opacity: 1,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, toneMapped: false
  }));
  meteorCore.scale.setScalar(0.9);
  meteorCore.renderOrder = 6;
  meteorGroup.add(meteorCore);

  meteorGlow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: goldGlow, color: 0xffd46b, transparent: true, opacity: 0.85,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, toneMapped: false
  }));
  meteorGlow.scale.setScalar(3.2);
  meteorGlow.renderOrder = 5;
  meteorGroup.add(meteorGlow);

  meteorFlare = new THREE.Sprite(new THREE.SpriteMaterial({
    map: flareTexture, color: 0xffe9a8, transparent: true, opacity: 0.6,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, toneMapped: false
  }));
  meteorFlare.scale.setScalar(5.0);
  meteorFlare.renderOrder = 6;
  meteorGroup.add(meteorFlare);

  // 光带拖尾（沿轨迹回溯的渐细光带）
  const segments = 40;
  const rows = segments + 1;
  meteorTailPositions = new Float32Array(rows * 2 * 3);
  const tailCoord = new Float32Array(rows * 2 * 2);
  const index = new Uint16Array(segments * 6);
  for (let i = 0; i < rows; i++) {
    const u = i / segments;
    tailCoord[i * 4] = u; tailCoord[i * 4 + 1] = -1; tailCoord[i * 4 + 2] = u; tailCoord[i * 4 + 3] = 1;
    if (i < segments) {
      const a = i * 2, o = i * 6;
      index[o] = a; index[o + 1] = a + 1; index[o + 2] = a + 2; index[o + 3] = a + 1; index[o + 4] = a + 3; index[o + 5] = a + 2;
    }
  }
  const tailGeometry = new THREE.BufferGeometry();
  tailGeometry.setAttribute("position", new THREE.BufferAttribute(meteorTailPositions, 3));
  tailGeometry.setAttribute("aCoord", new THREE.BufferAttribute(tailCoord, 2));
  tailGeometry.setIndex(new THREE.BufferAttribute(index, 1));
  const tailMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uHot: { value: new THREE.Color('#fff7e6') },
      uGold: { value: new THREE.Color('#ffd46b') },
      uEmber: { value: new THREE.Color('#ff8f3a') },
      uOpacity: { value: 0 },
      uTime: { value: 0 }
    },
    vertexShader: `
      attribute vec2 aCoord; varying vec2 vCoord;
      void main() { vCoord = aCoord; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
    `,
    fragmentShader: `
      uniform vec3 uHot, uGold, uEmber; uniform float uOpacity, uTime; varying vec2 vCoord;
      void main() {
        float u = vCoord.x, v = vCoord.y;
        float along = pow(1.0 - u, 1.7);
        float core = exp(-v * v * 26.0);
        float sheath = exp(-v * v * 4.5);
        float edge = 1.0 - smoothstep(0.82, 1.0, abs(v));
        float flow = 0.88 + 0.12 * sin(u * 34.0 - uTime * 11.0) * sin(u * 13.0 + uTime * 3.0);
        vec3 color = mix(uEmber, uGold, smoothstep(0.0, 0.55, along));
        color = mix(color, uHot, core * smoothstep(0.25, 0.95, along));
        float alpha = (core * 0.95 * along + sheath * 0.42 * along * along) * edge * flow * uOpacity;
        gl_FragColor = vec4(color * alpha, alpha);
      }
    `,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor
  });
  meteorTail = new THREE.Mesh(tailGeometry, tailMaterial);
  meteorTail.frustumCulled = false;
  meteorTail.renderOrder = 4;
  scene.add(meteorTail);
}

function updateIntro(dt) {
  introTime += dt;
  const endTime = INTRO.emerge + INTRO.fall + INTRO.landing + INTRO.rise;
  const active = introTime < endTime + 0.6;

  // 树点亮进度由开场驱动
  const growth = introGrowth(introTime);
  if (growth > app.growth) app.growth = growth;
  if (introTime >= endTime + 0.6) {
    introDone = true;
    app.growth = 1;
  }

  if (!meteorGroup) return;

  const fadeIn = smoothstep(0, 0.6, introTime - INTRO.emerge + 1.0);
  const crownFade = 1 - smoothstep(endTime - 0.6, endTime + 0.4, introTime);
  const alive = active && introTime > INTRO.emerge - 0.3 && crownFade > 0.01;

  meteorGroup.visible = alive;
  meteorTail.visible = alive;

  if (!alive) return;

  const pos = introStarTrajectory(introTime);
  meteorGroup.position.set(pos[0], pos[1], pos[2]);

  // 亮度呼吸
  const breathe = 1 + 0.05 * Math.sin(introTime * 5.1) * Math.sin(introTime * 3.3);
  meteorCore.material.opacity = fadeIn * crownFade;
  meteorGlow.material.opacity = 0.85 * fadeIn * crownFade * breathe;
  meteorGlow.scale.setScalar(3.2);
  meteorFlare.material.opacity = 0.6 * fadeIn * crownFade * (0.9 + 0.1 * Math.sin(introTime * 7.3));
  meteorFlare.scale.setScalar(5.0);
  meteorFlare.material.rotation = introTime * 0.4;

  // 光带拖尾：沿轨迹回溯
  const tailDuration = 0.9;
  const segments = meteorTailPositions.length / 6 - 1;
  const rows = segments + 1;
  const prevPos = introStarTrajectory(Math.max(INTRO.emerge - 0.3, introTime - tailDuration));
  for (let i = 0; i < rows; i++) {
    const back = tailDuration * Math.pow(i / segments, 1.35);
    const tt = Math.max(INTRO.emerge - 0.3, introTime - back);
    const p = i === 0 ? pos : introStarTrajectory(tt);
    // 尾端向上一帧位置收窄
    const o = i * 6;
    meteorTailPositions[o] = p[0]; meteorTailPositions[o + 1] = p[1]; meteorTailPositions[o + 2] = p[2];
    meteorTailPositions[o + 3] = p[0]; meteorTailPositions[o + 4] = p[1]; meteorTailPositions[o + 5] = p[2];
  }
  // 用 camera up/right 撑开光带宽度（简化：用固定横向偏移）
  const eye = camera.position;
  for (let i = 0; i < rows; i++) {
    const u = i / segments;
    const width = 0.4 * (0.35 + 0.65 * smoothstep(0, 0.06, u)) * Math.pow(1 - u, 0.85);
    const o = i * 6;
    const px = meteorTailPositions[o], py = meteorTailPositions[o + 1], pz = meteorTailPositions[o + 2];
    // 垂直于视线的方向（近似：屏幕横向）
    const dx = px - eye.x, dz = pz - eye.z;
    const len = Math.hypot(dx, dz) || 1;
    const sx = -dz / len, sz = dx / len;
    meteorTailPositions[o] = px - sx * width; meteorTailPositions[o + 2] = pz - sz * width;
    meteorTailPositions[o + 3] = px + sx * width; meteorTailPositions[o + 5] = pz + sz * width;
  }
  meteorTail.geometry.attributes.position.needsUpdate = true;
  meteorTail.material.uniforms.uOpacity.value = fadeIn * crownFade * 0.9;
  meteorTail.material.uniforms.uTime.value = introTime;
}

function buildRenderer() {
  renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, powerPreference: "high-performance", preserveDrawingBuffer: true });
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.setClearColor(0x000000, 1);
  $("stage").appendChild(renderer.domElement);
}

// 真实探测「半浮点 + 多重采样」帧缓冲是否可用：老设备上直接开 MSAA 会整屏黑掉，
// 所以按 4x → 2x → 关 的顺序逐级降级，保证任何机器都不黑屏。
function canUseMultisample(samples) {
  if (!samples || !renderer || !renderer.capabilities.isWebGL2) return 0;
  const chain = samples >= 4 ? [4, 2] : [2];
  for (let i = 0; i < chain.length; i++) {
    const level = chain[i];
    let probe = null;
    try {
      probe = new THREE.WebGLRenderTarget(8, 8, { type: THREE.HalfFloatType, samples: level });
      renderer.setRenderTarget(probe);
      const gl = renderer.getContext();
      const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      renderer.setRenderTarget(null);
      probe.dispose();
      if (ok) return level;
    } catch (error) {
      if (probe) probe.dispose();
      try { renderer.setRenderTarget(null); } catch (e) {}
    }
  }
  return 0;
}

// 运行时切换分辨率：渲染器 + 合成器（含 bloom 各级 mip）一起改，避免画面与后处理错位
function applyPixelRatio(ratio) {
  pixelRatio = Math.max(DPR_FLOOR, Math.min(DPR_CAP, ratio));
  if (!renderer) return;
  if (Math.abs(renderer.getPixelRatio() - pixelRatio) < 0.001) return;
  renderer.setPixelRatio(pixelRatio);
  if (composer) {
    composer.setPixelRatio(pixelRatio);
    composer.setSize(window.innerWidth, window.innerHeight);
  }
}

// 帧率监测：低于阈值降一点分辨率，长时间富余再慢慢升回去（散文式自适应，不抖动）
function monitorPerformance(deltaSeconds) {
  if (!renderer || !composer) return;
  if (app.time < 4 || progressLock) return;
  dprFrameTime += deltaSeconds;
  dprFrameCount++;
  if (dprFrameTime < 1) return;
  const fps = dprFrameCount / dprFrameTime;
  dprFrameTime = 0;
  dprFrameCount = 0;
  if (app.time < dprNextAdjust) return;
  if (fps < 44 && pixelRatio > DPR_FLOOR + 0.01) {
    applyPixelRatio(pixelRatio - 0.15);
    dprGoodStreak = 0;
    dprNextAdjust = app.time + 1.5;
  } else if (fps > 57 && pixelRatio < DPR_CAP - 0.01) {
    if (++dprGoodStreak >= 3) {
      applyPixelRatio(pixelRatio + 0.15);
      dprGoodStreak = 0;
      dprNextAdjust = app.time + 4;
    }
  } else {
    dprGoodStreak = 0;
  }
}

function buildScene() {
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  scene.fog = null;

  camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.1, 400);
  camera.position.copy(cameraPosition);
  camera.lookAt(lookAt);

  // 多重采样渲染目标：几何边缘（相纸圆角、照片方框、针叶线段）由 MSAA 做硬件抗锯齿，
  // 比拉高分辨率便宜得多。桌面/中端 4x，低端 2x；探测失败逐级退化，绝不留黑屏。
  const msaaPref = QUERY.get("msaa") === "0" ? 0 : (QUALITY === "low" ? 2 : 4);
  const msaaSamples = canUseMultisample(msaaPref);
  const rtScale = renderer.getPixelRatio();
  const sceneTarget = new THREE.WebGLRenderTarget(
    Math.max(1, Math.floor(window.innerWidth * rtScale)),
    Math.max(1, Math.floor(window.innerHeight * rtScale)),
    { type: THREE.HalfFloatType, samples: msaaSamples }
  );
  composer = new EffectComposer(renderer, sceneTarget);
  composer.setPixelRatio(rtScale);
  composer.addPass(new RenderPass(scene, camera));
  bloomPass = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.42, 0.45, 0.8);
  composer.addPass(bloomPass);

  focusLight = new THREE.PointLight(0xdceeff, 0, 20);
  focusLight.position.set(0, 3.4, 8);
  scene.add(focusLight);

  glowTexture = makeGlowTexture(1.2);
  starGlowTexture = glowTexture;
  bokehTexture = makeBokehTexture();
  starTexture = makeStarTexture();
  diamondTexture = makeDiamondTexture();
  flareTexture = makeFlareTexture();
}

function buildStars() {
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array(COUNT.stars * 3);
  const colors = new Float32Array(COUNT.stars * 3);
  const warm = new THREE.Color(0xe8f2ff);
  const cool = new THREE.Color(0xa8c8ee);
  for (let i = 0; i < COUNT.stars; i++) {
    const radius = 55 + Math.random() * 90;
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    positions[i * 3] = radius * Math.sin(phi) * Math.cos(theta);
    positions[i * 3 + 1] = radius * Math.sin(phi) * Math.sin(theta);
    positions[i * 3 + 2] = radius * Math.cos(phi);
    const color = Math.random() < 0.7 ? warm : cool;
    colors[i * 3] = color.r;
    colors[i * 3 + 1] = color.g;
    colors[i * 3 + 2] = color.b;
  }
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  const material = new THREE.PointsMaterial({
    size: 0.3, map: glowTexture, vertexColors: true, transparent: true,
    opacity: 0.6, depthWrite: false, blending: THREE.AdditiveBlending, fog: false, toneMapped: false
  });
  starField = new THREE.Points(geometry, material);
  scene.add(starField);
}

// ---- 树体：细针叶线段 + 枝梢霜晶碎钻 + 内部薄雾 + 螺旋小灯（参考 GestureChristmasTree） ----
const TREE_RAND = seededRandom(20261225);
let TREE_FORM = null;

function buildNeedles() {
  // 针叶线段：分层下垂枝条上的短针叶（LineSegments，双位置散开）
  const n = LOW_POWER ? 80000 : FOLIAGE_STYLE.needles;
  const pos = new Float32Array(n * 6);
  const treeArr = new Float32Array(n * 6);
  const galArr = new Float32Array(n * 6);
  const uAttr = new Float32Array(n * 2);
  const brights = new Float32Array(n * 2);
  const rand = TREE_RAND;
  const point = new Float32Array(5);
  const tangent = [0, 0, 0];
  const leader = Math.round(n * 0.006);

  for (let i = 0; i < n; i++) {
    let bx, by, bz, dx, dy, dz, length;
    if (i < leader) {
      const topY = TREE_Y0 + TREE_H;
      const y = topY - 1.2 + rand() * 1.5, a = rand() * Math.PI * 2, r = 0.05 + rand() * 0.2 * Math.max(0, topY + 0.4 - y);
      bx = Math.cos(a) * r * 0.3; by = y; bz = Math.sin(a) * r * 0.3;
      dx = Math.cos(a) * r * 0.7; dy = -0.12; dz = Math.sin(a) * r * 0.7; length = 1;
    } else {
      const br = pickBranch(TREE_FORM, rand), s = Math.pow(rand(), 0.75);
      foliagePoint(br, s, rand, point);
      bx = point[0]; by = point[1]; bz = point[2];
      tangent[0] = Math.cos(br.angle); tangent[1] = -(0.06 + 2 * br.droop * s); tangent[2] = Math.sin(br.angle);
      const tl = Math.hypot(...tangent);
      const u = rand() * 2 - 1, phi = rand() * Math.PI * 2, q = Math.sqrt(1 - u * u);
      dx = q * Math.cos(phi) * 0.75 + tangent[0] / tl * 0.55;
      dy = u * 0.75 + tangent[1] / tl * 0.55 - 0.25;
      dz = q * Math.sin(phi) * 0.75 + tangent[2] / tl * 0.55;
      const dl = Math.hypot(dx, dy, dz) || 1; dx /= dl; dy /= dl; dz /= dl;
      length = (FOLIAGE_STYLE.needleLength[0] + rand() * (FOLIAGE_STYLE.needleLength[1] - FOLIAGE_STYLE.needleLength[0])) * (1 - br.f * 0.4);
    }
    const j = i * 6;
    const b = heightOf(by);
    pos[j] = bx; pos[j + 1] = by; pos[j + 2] = bz;
    pos[j + 3] = bx + dx * length; pos[j + 4] = by + dy * length; pos[j + 5] = bz + dz * length;
    treeArr[j] = bx; treeArr[j + 1] = by; treeArr[j + 2] = bz;
    treeArr[j + 3] = bx + dx * length; treeArr[j + 4] = by + dy * length; treeArr[j + 5] = bz + dz * length;
    const g1 = galaxyPosition(1.0), g2 = galaxyPosition(1.0);
    galArr[j] = g1[0]; galArr[j + 1] = g1[1]; galArr[j + 2] = g1[2];
    galArr[j + 3] = g2[0]; galArr[j + 4] = g2[1]; galArr[j + 5] = g2[2];
    uAttr[i * 2] = uAttr[i * 2 + 1] = Math.min(1, Math.max(0, b));
    const bright = 0.6 + 0.4 * rand();
    brights[i * 2] = brights[i * 2 + 1] = bright;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  geometry.setAttribute("aTree", new THREE.BufferAttribute(treeArr, 3));
  geometry.setAttribute("aGalaxy", new THREE.BufferAttribute(galArr, 3));
  geometry.setAttribute("aU", new THREE.BufferAttribute(uAttr, 1));
  geometry.setAttribute("aBright", new THREE.BufferAttribute(brights, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 26);

  const material = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 }, uProgress: { value: 0 }, uGrowth: { value: 1 }, uOpacity: { value: 1 },
      uBack: { value: 0 }, uDeep: { value: NEEDLE_DEEP.clone() }, uMid: { value: NEEDLE_MID.clone() },
      uTip: { value: NEEDLE_TIP.clone() }
    },
    vertexShader: `
      attribute vec3 aTree;
      attribute vec3 aGalaxy;
      attribute float aU;
      attribute float aBright;
      uniform float uTime;
      uniform float uProgress;
      uniform float uGrowth;
      uniform float uOpacity;
      uniform float uBack;
      uniform vec3 uDeep;
      uniform vec3 uMid;
      uniform vec3 uTip;
      varying vec3 vCol;
      varying float vAlpha;
      void main() {
        // 针叶按高度错峰淡出：树底(aU≈0)先、树顶(aU≈1)后，与 dust 的扩散波一致。
        // 基础延迟 0.15，progress 早期针叶保持完整。
        // 针叶散开时只淡出、不飞散（星云形态由 dust 撑起），避免 44 万顶点飞向随机位置形成杂乱光团
        float t = clamp((uProgress - (0.15 + aU * 0.55)) / 0.3, 0.0, 1.0);
        vec3 pos = aTree;
        float g = uGrowth;
        float vis = 1.0 - smoothstep(g - 0.035, g, aU);
        float shimmer = 0.9 + 0.1 * sin(uTime * (0.7 + aBright * 1.5) + aU * 60.0);
        float aTone = aBright;
        vec3 base = mix(uDeep, uMid, 0.25 + aTone * 0.6) * 0.6;
        vec3 tip = mix(uMid, uTip, aTone * 0.7) * (0.6 + 0.45 * aTone);
        vCol = mix(base, tip, aBright) * shimmer;
        // 按高度错峰淡出（二次方让针叶更快消失），树底先淡、树顶后淡
        float fade = 1.0 - t;
        vAlpha = vis * uOpacity * 0.12 * (fade * fade * 0.92 + 0.08);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
      }
    `,
    fragmentShader: `
      varying vec3 vCol;
      varying float vAlpha;
      void main() { gl_FragColor = vec4(vCol, vAlpha); }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending
  });
  needleSystem = new THREE.LineSegments(geometry, material);
  needleSystem.frustumCulled = false;
  scene.add(needleSystem);
}

// ---------- 礼物盒（第三形态） ----------
const BOX = { w: 4.9, h: 3.65, d: 4.55, y: 3.6, ribbon: 0.55 };
const LID_H = 0.48;
const BOX_LIP = 0.12;
const BOX_TOP = BOX.y + BOX.h / 2;
const BOX_SEAM = BOX_TOP - LID_H;
const BOX_BOTTOM = BOX_TOP - BOX.h;

let giftBoxGroup, giftBody, giftLid;
const ribbonPieces = [];
const BOW_LOOPS = [-1, 1].map(side => {
  const shape = [
    [0.04, 0.19, 0], [0.45, 0.52, -0.10], [1.03, 0.61, -0.04],
    [1.22, 0.35, 0.17], [0.84, 0.17, 0.26], [0.09, 0.17, 0.07]
  ];
  return new THREE.CatmullRomCurve3(shape.map(([x, y, z]) =>
    new THREE.Vector3(side * x, BOX_TOP + y, z + side * x * 0.19)
  ));
});

function makeGiftShell(width, height, depth, lid = false) {
  const bevel = lid ? 0.10 : 0.14;
  const x = width / 2 - bevel;
  const z = depth / 2 - bevel;
  const corner = 0.10;
  const outline = new THREE.Shape()
    .moveTo(-x + corner, -z)
    .lineTo(x - corner, -z)
    .quadraticCurveTo(x, -z, x, -z + corner)
    .lineTo(x, z - corner)
    .quadraticCurveTo(x, z, x - corner, z)
    .lineTo(-x + corner, z)
    .quadraticCurveTo(-x, z, -x, z - corner)
    .lineTo(-x, -z + corner)
    .quadraticCurveTo(-x, -z, -x + corner, -z);

  const core = height - 2 * bevel;
  const geometry = new THREE.ExtrudeGeometry(outline, {
    depth: core, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 3, curveSegments: 4
  });
  geometry.rotateX(-Math.PI / 2);
  geometry.translate(0, -core / 2, 0);
  if (!lid) {
    // Keep the bottom and the inside of the walls visible when the lid lifts.
    const caps = geometry.groups[0];
    const vertices = geometry.getAttribute("position");
    const indices = [];
    for (let i = 0; i < vertices.count; i += 3) {
      if (i < caps.start + caps.count && vertices.getY(i) > 0) continue;
      indices.push(i, i + 1, i + 2);
    }
    geometry.setIndex(indices);
    geometry.clearGroups();
  }

  const material = new THREE.ShaderMaterial({
    uniforms: { uOpacity: { value: 0 }, uHeight: { value: height }, uLid: { value: Number(lid) } },
    vertexShader: `
      varying vec3 vPosition;
      varying vec3 vNormal;
      void main() {
        vPosition = position;
        vNormal = normal;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uOpacity;
      uniform float uHeight;
      uniform float uLid;
      varying vec3 vPosition;
      varying vec3 vNormal;
      void main() {
        vec3 n = normalize(vNormal);
        float height = clamp(vPosition.y / uHeight + 0.5, 0.0, 1.0);
        float key = max(dot(n, normalize(vec3(-0.48, 0.74, 0.65))), 0.0);
        float fill = max(dot(n, normalize(vec3(0.58, 0.21, -0.62))), 0.0);
        float light = 0.19 + 0.54 * key + 0.27 * fill;
        float grain = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
        vec3 navy = mix(vec3(0.010, 0.019, 0.043), vec3(0.031, 0.068, 0.119), height);
        vec3 color = navy * light + (grain - 0.5) * 0.0016;
        color += uLid * vec3(0.004, 0.008, 0.015);
        if (!gl_FrontFacing) color *= 0.36;
        gl_FragColor = vec4(color, uOpacity);
      }
    `,
    transparent: true,
    depthWrite: true,
    toneMapped: false,
    side: lid ? THREE.FrontSide : THREE.DoubleSide,
    forceSinglePass: true
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.renderOrder = -1;
  return mesh;
}

function makeRibbonTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 4;
  const ctx = canvas.getContext("2d");
  const gradient = ctx.createLinearGradient(0, 0, canvas.width, 0);
  gradient.addColorStop(0, "#967a55");
  gradient.addColorStop(0.06, "#d1b58a");
  gradient.addColorStop(0.24, "#a98e68");
  gradient.addColorStop(0.58, "#e7d4b3");
  gradient.addColorStop(0.77, "#d7bd96");
  gradient.addColorStop(0.95, "#a48660");
  gradient.addColorStop(1, "#dac29a");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function ribbonGeometry(curve, across, width, taper = 0) {
  const positions = [], uvs = [], indices = [];
  const segments = 36;
  const offset = new THREE.Vector3();
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    const center = curve.getPointAt(t);
    const tangent = curve.getTangentAt(t);
    const halfWidth = width * (1 - taper * Math.abs(2 * t - 1)) / 2;
    offset.copy(across).addScaledVector(tangent, -across.dot(tangent)).normalize().multiplyScalar(halfWidth);
    positions.push(center.x - offset.x, center.y - offset.y, center.z - offset.z);
    positions.push(center.x + offset.x, center.y + offset.y, center.z + offset.z);
    uvs.push(0, t, 1, t);
    if (i) {
      const v = i * 2;
      indices.push(v - 2, v - 1, v, v, v - 1, v + 1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

function wrapCurve(normal, radius) {
  const point = (distance, y) => new THREE.Vector3(normal.x * distance, y, normal.z * distance);
  const body = radius - BOX_LIP + 0.012;
  const outer = radius + 0.016;
  const bend = 0.12;
  const curve = new THREE.CurvePath();
  const bottom = point(body, BOX_BOTTOM + 0.08);
  const seam = point(body, BOX_SEAM - 0.23);
  const lid = point(outer, BOX_SEAM + 0.11);
  const shoulder = point(outer, BOX_TOP - bend);
  const top = point(outer - bend, BOX_TOP + 0.018);
  curve.add(new THREE.LineCurve3(bottom, seam));
  curve.add(new THREE.QuadraticBezierCurve3(seam, point(outer, BOX_SEAM - 0.08), lid));
  curve.add(new THREE.LineCurve3(lid, shoulder));
  curve.add(new THREE.QuadraticBezierCurve3(shoulder, point(outer, BOX_TOP + 0.018), top));
  curve.add(new THREE.LineCurve3(top, point(0, BOX_TOP + 0.018)));
  return curve;
}

function buildGiftBox() {
  giftBoxGroup = new THREE.Group();
  giftBoxGroup.visible = false;
  ribbonPieces.length = 0;

  const bodyHeight = BOX.h - LID_H + 0.07;
  giftBody = makeGiftShell(BOX.w - 2 * BOX_LIP, bodyHeight, BOX.d - 2 * BOX_LIP);
  giftBody.position.y = BOX_BOTTOM + bodyHeight / 2;
  giftLid = makeGiftShell(BOX.w, LID_H, BOX.d, true);
  giftLid.position.y = BOX_TOP - LID_H / 2;
  giftBoxGroup.add(giftBody, giftLid);

  const ribbonMaterial = new THREE.MeshBasicMaterial({
    map: makeRibbonTexture(), side: THREE.DoubleSide, transparent: true, opacity: 0,
    depthWrite: false, toneMapped: false, forceSinglePass: true
  });
  const addRibbon = (geometry, normal, side, delay, order = 1) => {
    geometry.computeBoundingBox();
    const pivot = geometry.boundingBox.getCenter(new THREE.Vector3());
    geometry.translate(-pivot.x, -pivot.y, -pivot.z);
    const mesh = new THREE.Mesh(geometry, ribbonMaterial.clone());
    mesh.position.copy(pivot);
    mesh.renderOrder = order;
    const wrapsBox = normal.y === 0;
    const vertices = geometry.getAttribute("position");
    if (wrapsBox) vertices.setUsage(THREE.DynamicDrawUsage);
    mesh.userData.ribbon = {
      basePos: pivot, normal, side, delay,
      restVertices: wrapsBox ? vertices.array.slice() : null
    };
    if (wrapsBox) mesh.frustumCulled = false;
    giftBoxGroup.add(mesh);
    ribbonPieces.push(mesh);
  };

  const up = new THREE.Vector3(0, 1, 0);
  const bowWidth = new THREE.Vector3(-0.18, 0.23, 1).normalize();
  [-1, 1].forEach((side, i) => {
    const front = new THREE.Vector3(0, 0, side);
    const flank = new THREE.Vector3(side, 0, 0);
    addRibbon(ribbonGeometry(wrapCurve(front, BOX.d / 2), new THREE.Vector3(1, 0, 0), BOX.ribbon), front, side, 0.045, 2);
    addRibbon(ribbonGeometry(wrapCurve(flank, BOX.w / 2), new THREE.Vector3(0, 0, 1), BOX.ribbon), flank, -side, 0.07);
    addRibbon(ribbonGeometry(BOW_LOOPS[i], bowWidth, 0.35, 0.56), up, side, 0.0, 4);

    const tail = new THREE.CatmullRomCurve3([
      new THREE.Vector3(side * 0.06, BOX_TOP + 0.19, 0.04),
      new THREE.Vector3(side * 0.34, BOX_TOP + 0.12, 0.37),
      new THREE.Vector3(side * 0.67, BOX_TOP + 0.06, 0.84),
      new THREE.Vector3(side * 0.86, BOX_TOP + 0.05, 1.08)
    ]);
    addRibbon(ribbonGeometry(tail, new THREE.Vector3(1, 0, -side * 0.45).normalize(), 0.29, 0.14), up, side, 0.03, 3);
  });

  const knot = new THREE.SphereGeometry(1, 20, 12);
  knot.scale(0.20, 0.135, 0.23);
  knot.rotateY(-0.2);
  knot.translate(0, BOX_TOP + 0.19, 0);
  addRibbon(knot, up, 0.35, 0.015, 5);
  scene.add(giftBoxGroup);
}

// 点击判定用包围盒，比逐粒子射线检测便宜得多
const BOX_BOUNDS = new THREE.Box3(
  new THREE.Vector3(-BOX.w / 2 - 0.35, BOX.y - BOX.h / 2 - 0.35, -BOX.d / 2 - 0.35),
  new THREE.Vector3(BOX.w / 2 + 0.35, BOX.y + BOX.h / 2 + 0.8, BOX.d / 2 + 0.35)
);

const BOX_EDGES = (() => {
  const hx = BOX.w / 2, hy = BOX.h / 2, hz = BOX.d / 2;
  const lo = BOX.y - hy, hi = BOX.y + hy;
  return [
    [[-hx, lo, -hz], [-hx, hi, -hz]], [[hx, lo, -hz], [hx, hi, -hz]],
    [[hx, lo, hz], [hx, hi, hz]], [[-hx, lo, hz], [-hx, hi, hz]],
    [[-hx, hi, -hz], [hx, hi, -hz]], [[hx, hi, -hz], [hx, hi, hz]],
    [[hx, hi, hz], [-hx, hi, hz]], [[-hx, hi, hz], [-hx, hi, -hz]],
    [[-hx, lo, -hz], [hx, lo, -hz]], [[hx, lo, -hz], [hx, lo, hz]],
    [[hx, lo, hz], [-hx, lo, hz]], [[-hx, lo, hz], [-hx, lo, -hz]]
  ];
})();

// out = [x, y, z, part(0 盒身 / 1 盒盖), edge(0 面内 / 0.5 丝带 / 1 棱)]
function giftBoxPoint(rand, out) {
  const hx = BOX.w / 2, hy = BOX.h / 2, hz = BOX.d / 2, cy = BOX.y;
  const lo = cy - hy, hi = cy + hy;
  const r = rand();
  let part = 0;
  let edge = 0;

  if (r < 0.055) {
    // 棱线：点云盒子能不能被一眼认出是盒子，全靠这 12 条边
    const e = BOX_EDGES[(rand() * 12) | 0];
    const t = rand();
    out[0] = e[0][0] + (e[1][0] - e[0][0]) * t;
    out[1] = e[0][1] + (e[1][1] - e[0][1]) * t;
    out[2] = e[0][2] + (e[1][2] - e[0][2]) * t;
    part = out[1] > hi - 0.02 ? 1 : 0;
    edge = 1;
  } else if (r < 0.072) {
    // Sample the same curves as the fabric bow so its dust doesn't form a second silhouette.
    edge = 0.5;
    const point = BOW_LOOPS[rand() < 0.5 ? 0 : 1].getPoint(rand());
    out[0] = point.x;
    out[1] = point.y;
    out[2] = point.z + (rand() - 0.5) * 0.16;
    part = 1;
  } else {
    // 盒面：六个面均匀铺点
    const f = rand() * 6;
    const u = rand() * 2 - 1;
    const v = rand() * 2 - 1;
    if (f < 1) { out[0] = -hx; out[1] = cy + v * hy; out[2] = u * hz; }
    else if (f < 2) { out[0] = hx; out[1] = cy + v * hy; out[2] = u * hz; }
    else if (f < 3) { out[0] = u * hx; out[1] = cy + v * hy; out[2] = -hz; }
    else if (f < 4) { out[0] = u * hx; out[1] = cy + v * hy; out[2] = hz; }
    else if (f < 5) { out[0] = u * hx; out[1] = hi; out[2] = v * hz; part = 1; }
    else { out[0] = u * hx; out[1] = lo; out[2] = v * hz; part = 0; }

    // Side particles follow the lid step and the actual width of the wrapping.
    if (f < 4) {
      const normalAxis = f < 2 ? 0 : 2;
      const crossAxis = f < 2 ? 2 : 0;
      if (out[1] < BOX_SEAM) out[normalAxis] -= Math.sign(out[normalAxis]) * BOX_LIP;
      else part = 1;
      if (Math.abs(out[crossAxis]) < BOX.ribbon / 2) edge = 0.5;
    } else if (f < 5 && Math.min(Math.abs(out[0]), Math.abs(out[2])) < BOX.ribbon / 2) {
      edge = 0.5;
    }
  }

  out[3] = part;
  out[4] = edge;
}

function buildDust() {
  // 枝梢霜晶碎钻（主粒子）
  const count = COUNT.dust;
  const tree = new Float32Array(count * 3);
  const gal = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const brights = new Float32Array(count);
  const colors = new Float32Array(count * 3);
  const uAttr = new Float32Array(count);
  const phases = new Float32Array(count);
  const delays = new Float32Array(count);
  const kinds = new Float32Array(count);
  const color = new THREE.Color();
  const rand = TREE_RAND;
  const point = new Float32Array(5);

  // 盒子用独立随机源：复用 TREE_RAND 会挪动后续所有粒子的随机数位置，
  // 整棵树的形态会跟着变（已经调好的观感不能因为加功能而走样）
  const boxes = new Float32Array(count * 3);
  const parts = new Float32Array(count);
  const edges = new Float32Array(count);
  const boxPoint = new Float32Array(5);
  let bseed = 20261225;
  const brand = () => {
    bseed = (bseed + 0x6d2b79f5) | 0;
    let x = Math.imul(bseed ^ (bseed >>> 15), 1 | bseed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };

  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const br = pickBranch(TREE_FORM, rand);
    foliagePoint(br, Math.pow(rand(), 0.7), rand, point);
    const u = Math.min(0.99, Math.max(0, heightOf(point[1])));
    uAttr[i] = u;
    tree[i3] = point[0]; tree[i3 + 1] = point[1]; tree[i3 + 2] = point[2];

    const g = galaxyPosition(1.05);
    gal[i3] = g[0]; gal[i3 + 1] = g[1]; gal[i3 + 2] = g[2];

    giftBoxPoint(brand, boxPoint);
    boxes[i3] = boxPoint[0]; boxes[i3 + 1] = boxPoint[1]; boxes[i3 + 2] = boxPoint[2];
    parts[i] = boxPoint[3];
    edges[i] = boxPoint[4];

    const spark = rand();
    sizes[i] = 0.010 + Math.pow(spark, 2.4) * 0.032;
    brights[i] = 0.10 + Math.pow(rand(), 1.5) * 0.26;
    if (rand() < 0.025) brights[i] += 0.5;   // 少量亮钻

    const t = rand();
    color.set(TREE_COLORS[Math.floor(rand() * TREE_COLORS.length)]);
    colors[i3] = color.r; colors[i3 + 1] = color.g; colors[i3 + 2] = color.b;

    phases[i] = rand();
    // delay 按高度错峰 + 基础延迟：树底(u≈0) delay≈0.15 先散，树顶(u≈1) delay≈0.7 后散，
    // 形成"从下往上"扩散波；所有粒子都有基础延迟，progress 早期树保持完整
    delays[i] = Math.min(0.98, 0.15 + u * 0.55 + rand() * 0.12);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(tree.slice(), 3));
  geometry.setAttribute("aTree", new THREE.BufferAttribute(tree, 3));
  geometry.setAttribute("aGalaxy", new THREE.BufferAttribute(gal, 3));
  geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
  geometry.setAttribute("aBright", new THREE.BufferAttribute(brights, 1));
  geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute("aU", new THREE.BufferAttribute(uAttr, 1));
  geometry.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));
  geometry.setAttribute("aDelay", new THREE.BufferAttribute(delays, 1));
  geometry.setAttribute("aKind", new THREE.BufferAttribute(kinds, 1));
  geometry.setAttribute("aBox", new THREE.BufferAttribute(boxes, 3));
  geometry.setAttribute("aPart", new THREE.BufferAttribute(parts, 1));
  geometry.setAttribute("aEdge", new THREE.BufferAttribute(edges, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 26);

  particleSystem = new THREE.Points(geometry, makePointMaterial({
    uSizeScale: { value: LOW_POWER ? 1.15 : 1 },
    uFacing: { value: 0.55 }
  }, { USE_BOX: "" }));
  particleSystem.frustumCulled = false;
  scene.add(particleSystem);

  dustData = { tree, gal, count };
}

function buildBulbs() {
  // 螺旋小灯：沿领航星走过的螺旋排布，暖金 + 冷色点缀
  const total = FOLIAGE_STYLE.bulbStrands * FOLIAGE_STYLE.bulbsPerStrand;
  const count = total;
  const tree = new Float32Array(count * 3);
  const gal = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const brights = new Float32Array(count);
  const colors = new Float32Array(count * 3);
  const uAttr = new Float32Array(count);
  const phases = new Float32Array(count);
  const delays = new Float32Array(count);
  const kinds = new Float32Array(count);
  const rand = TREE_RAND;
  const warm = BULB_WARM.clone();
  const cool = BULB_COOL.clone();
  const white = warm.clone().lerp(new THREE.Color('#fff8ec'), 0.7);

  let idx = 0;
  for (let strand = 0; strand < FOLIAGE_STYLE.bulbStrands; strand++) {
    for (let i = 0; i < FOLIAGE_STYLE.bulbsPerStrand; i++) {
      const i3 = idx * 3;
      const h = Math.min(0.97, 0.02 + ((i + rand() * 0.8) / FOLIAGE_STYLE.bulbsPerStrand) * 0.95 + (rand() - 0.5) * 0.03);
      const angle = h * Math.PI * 2 * SPIRAL_TURNS + strand * Math.PI * 2 / FOLIAGE_STYLE.bulbStrands + (rand() - 0.5) * 0.22;
      const r = envelopeRadius(h) * (0.84 + 0.12 * rand());
      const y = TREE_Y0 + h * TREE_H;
      tree[i3] = Math.cos(angle) * r;
      tree[i3 + 1] = y;
      tree[i3 + 2] = Math.sin(angle) * r;
      uAttr[idx] = h;

      const g = galaxyPosition(1.0);
      gal[i3] = g[0]; gal[i3 + 1] = g[1]; gal[i3 + 2] = g[2];

      sizes[idx] = 0.03 + rand() * 0.02;
      brights[idx] = 1.2 + rand() * 0.6;
      const pick = rand();
      const c = pick < FOLIAGE_STYLE.bulbCoolShare ? cool : pick < FOLIAGE_STYLE.bulbCoolShare + 0.3 ? white : warm;
      colors[i3] = c.r; colors[i3 + 1] = c.g; colors[i3 + 2] = c.b;
      phases[idx] = rand();
      delays[idx] = Math.min(0.98, 0.15 + h * 0.55 + rand() * 0.1);
      kinds[idx] = 1;   // 星芒
      idx++;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(tree.slice(), 3));
  geometry.setAttribute("aTree", new THREE.BufferAttribute(tree, 3));
  geometry.setAttribute("aGalaxy", new THREE.BufferAttribute(gal, 3));
  geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
  geometry.setAttribute("aBright", new THREE.BufferAttribute(brights, 1));
  geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute("aU", new THREE.BufferAttribute(uAttr, 1));
  geometry.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));
  geometry.setAttribute("aDelay", new THREE.BufferAttribute(delays, 1));
  geometry.setAttribute("aKind", new THREE.BufferAttribute(kinds, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 26);

  bulbSystem = new THREE.Points(geometry, makePointMaterial({ uSizeScale: { value: 1.1 }, uFacing: { value: 0.4 } }));
  bulbSystem.frustumCulled = false;
  scene.add(bulbSystem);
}

function buildGarland() {
  // 螺旋光带：领航星上升轨迹，细高锥面缠绕，紧致锐利
  const count = COUNT.garland;
  const tree = new Float32Array(count * 3);
  const gal = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const brights = new Float32Array(count);
  const colors = new Float32Array(count * 3);
  const uAttr = new Float32Array(count);
  const phases = new Float32Array(count);
  const delays = new Float32Array(count);
  const kinds = new Float32Array(count);
  const color = new THREE.Color();

  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const u = i / (count - 1);
    uAttr[i] = u;
    const point = spiralPoint(u, 0);
    const jitter = 0.01;
    tree[i3] = point[0] + (Math.random() - 0.5) * jitter * 2;
    tree[i3 + 1] = point[1] + (Math.random() - 0.5) * jitter * 2;
    tree[i3 + 2] = point[2] + (Math.random() - 0.5) * jitter * 2;

    const g = galaxyPosition(1.0);
    gal[i3] = g[0]; gal[i3 + 1] = g[1]; gal[i3 + 2] = g[2];

    sizes[i] = 0.012 + Math.random() * 0.014;
    brights[i] = (1.0 + Math.random() * 0.4) * (0.9 + 0.1 * Math.sin(u * 13.0 + 1.7));
    color.setRGB(0.8 + Math.random() * 0.1, 0.9 + Math.random() * 0.07, 1.0);
    colors[i3] = color.r; colors[i3 + 1] = color.g; colors[i3 + 2] = color.b;

    phases[i] = Math.random();
    delays[i] = Math.min(0.98, 0.15 + u + Math.random() * 0.1);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(tree.slice(), 3));
  geometry.setAttribute("aTree", new THREE.BufferAttribute(tree, 3));
  geometry.setAttribute("aGalaxy", new THREE.BufferAttribute(gal, 3));
  geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
  geometry.setAttribute("aBright", new THREE.BufferAttribute(brights, 1));
  geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute("aU", new THREE.BufferAttribute(uAttr, 1));
  geometry.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));
  geometry.setAttribute("aDelay", new THREE.BufferAttribute(delays, 1));
  geometry.setAttribute("aKind", new THREE.BufferAttribute(kinds, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 26);

  garlandSystem = new THREE.Points(geometry, makePointMaterial({
    uHighlight: { value: 1.2 },
    uFacing: { value: 1 },
    uSizeScale: { value: 1 },
    uTurns: { value: SPIRAL_TURNS }
  }));
  garlandSystem.frustumCulled = false;
  scene.add(garlandSystem);
}

function buildGlints() {
  const count = COUNT.glints;
  const tree = new Float32Array(count * 3);
  const gal = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const brights = new Float32Array(count);
  const colors = new Float32Array(count * 3);
  const uAttr = new Float32Array(count);
  const phases = new Float32Array(count);
  const delays = new Float32Array(count);
  const kinds = new Float32Array(count);
  const color = new THREE.Color();
  const total = COUNT.dust;

  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const src = Math.floor(Math.random() * total) * 3;
    tree[i3] = dustData.tree[src];
    tree[i3 + 1] = dustData.tree[src + 1];
    tree[i3 + 2] = dustData.tree[src + 2];
    const g = galaxyPosition(1.05);
    gal[i3] = g[0]; gal[i3 + 1] = g[1]; gal[i3 + 2] = g[2];
    uAttr[i] = Math.min(1, Math.max(0, (tree[i3 + 1] - TREE_Y0) / TREE_H));
    sizes[i] = 0.045 + Math.pow(Math.random(), 2) * 0.09;
    brights[i] = 0.9 + Math.random() * 1.2;
    kinds[i] = Math.random() < 0.72 ? 1 : 0;
    color.setRGB(0.9, 0.97, 1.0);
    colors[i3] = color.r; colors[i3 + 1] = color.g; colors[i3 + 2] = color.b;
    phases[i] = Math.random();
    delays[i] = Math.min(0.98, 0.15 + uAttr[i] * 0.55 + Math.random() * 0.1);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(tree.slice(), 3));
  geometry.setAttribute("aTree", new THREE.BufferAttribute(tree, 3));
  geometry.setAttribute("aGalaxy", new THREE.BufferAttribute(gal, 3));
  geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
  geometry.setAttribute("aBright", new THREE.BufferAttribute(brights, 1));
  geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute("aU", new THREE.BufferAttribute(uAttr, 1));
  geometry.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));
  geometry.setAttribute("aDelay", new THREE.BufferAttribute(delays, 1));
  geometry.setAttribute("aKind", new THREE.BufferAttribute(kinds, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 26);

  sparkleSystem = new THREE.Points(geometry, makePointMaterial({ uSizeScale: { value: 1.1 }, uFacing: { value: 0.5 } }));
  sparkleSystem.frustumCulled = false;
  scene.add(sparkleSystem);
}

let dustData = { tree: null, gal: null, count: 0 };

function buildHaze() {
  // 内部薄雾：让树有体积感，不糊
  const count = LOW_POWER ? 8000 : FOLIAGE_STYLE.haze;
  const tree = new Float32Array(count * 3);
  const gal = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const brights = new Float32Array(count);
  const colors = new Float32Array(count * 3);
  const uAttr = new Float32Array(count);
  const phases = new Float32Array(count);
  const delays = new Float32Array(count);
  const kinds = new Float32Array(count);
  const rand = TREE_RAND;

  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const h = 0.03 + rand() * 0.9;
    const a = rand() * Math.PI * 2;
    const radius = envelopeRadius(h) * 0.85 * Math.sqrt(rand());
    const y = TREE_Y0 + h * TREE_H;
    uAttr[i] = h;
    tree[i3] = Math.cos(a) * radius;
    tree[i3 + 1] = y;
    tree[i3 + 2] = Math.sin(a) * radius;

    const g = galaxyPosition(1.1);
    gal[i3] = g[0]; gal[i3 + 1] = g[1]; gal[i3 + 2] = g[2];

    sizes[i] = 0.05 + rand() * 0.11;
    brights[i] = 0.005 + rand() * 0.011;
    colors[i3] = 0.5; colors[i3 + 1] = 0.62; colors[i3 + 2] = 0.9;
    phases[i] = rand();
    // delay 按高度错峰 + 基础延迟：树底先散、树顶后散，形成"从下往上"扩散波，
    // 所有粒子都有基础延迟，progress 早期树保持完整
    delays[i] = Math.min(0.98, 0.15 + h * 0.55 + rand() * 0.12);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(tree.slice(), 3));
  geometry.setAttribute("aTree", new THREE.BufferAttribute(tree, 3));
  geometry.setAttribute("aGalaxy", new THREE.BufferAttribute(gal, 3));
  geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
  geometry.setAttribute("aBright", new THREE.BufferAttribute(brights, 1));
  geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute("aU", new THREE.BufferAttribute(uAttr, 1));
  geometry.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));
  geometry.setAttribute("aDelay", new THREE.BufferAttribute(delays, 1));
  geometry.setAttribute("aKind", new THREE.BufferAttribute(kinds, 1));
  geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), 26);

  hazeSystem = new THREE.Points(geometry, makePointMaterial({ uSizeScale: { value: 1 } }));
  hazeSystem.frustumCulled = false;
  scene.add(hazeSystem);
}

function buildParticles() {
  TREE_FORM = buildBranches(TREE_RAND, FOLIAGE_STYLE);
  buildNeedles();
  buildHaze();
  buildDust();
  buildBulbs();
  buildGarland();
  buildGlints();
}

function buildOrnaments() {}
function buildGifts() {}
function buildRibbon() {}

function buildStar() {
  // 树顶：银白五角星（立体折纸感，带星芒）
  const starMaterial = new THREE.SpriteMaterial({
    map: starTexture, color: 0xffffff, transparent: true, opacity: 1.0,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true, toneMapped: false
  });
  starMesh = new THREE.Sprite(starMaterial);
  starMesh.position.set(0, TREE_Y0 + TREE_H + 0.55, 0);
  starMesh.scale.setScalar(1.6);
  scene.add(starMesh);

  starGlow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glowTexture, color: 0xeaf4ff, transparent: true, opacity: 0.4,
    blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
  }));
  starGlow.position.copy(starMesh.position);
  starGlow.scale.setScalar(3.2);
  scene.add(starGlow);

  starFlare = new THREE.Sprite(new THREE.SpriteMaterial({
    map: flareTexture, color: 0xeaf4ff, transparent: true, opacity: 0.28,
    blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false
  }));
  starFlare.position.copy(starMesh.position);
  starFlare.scale.setScalar(4.6);
  scene.add(starFlare);
}

function buildRipples() {
  rippleSystem = new THREE.Group();
  const rings = COUNT.ripple;
  for (let k = 0; k < rings; k++) {
    // 树底光环：从树底半径向外扩散，扁平椭圆（透视），明显可见
    const radius = TREE_R * (0.6 + k * 0.3);
    const dots = 500;
    const positions = new Float32Array(dots * 3);
    let n = 0;
    for (let i = 0; i < dots; i++) {
      if (Math.random() < 0.08) continue;
      const a = (i / dots) * Math.PI * 2 + Math.random() * 0.006;
      positions[n * 3] = Math.cos(a) * radius * (1 + (Math.random() - 0.5) * 0.01);
      positions[n * 3 + 1] = TREE_Y0 + Math.random() * 0.04;
      positions[n * 3 + 2] = Math.sin(a) * radius * 0.5;   // z 压扁成椭圆
      n++;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions.slice(0, n * 3), 3));
    // 内圈最亮，外圈渐弱
    const op = 1.0 - k * 0.1;
    const material = new THREE.PointsMaterial({
      size: 0.07, color: 0xf0f8ff, map: glowTexture, transparent: true,
      opacity: Math.max(0.2, op), depthWrite: false, blending: THREE.AdditiveBlending,
      fog: false, toneMapped: false, sizeAttenuation: true
    });
    const ring = new THREE.Points(geometry, material);
    ring.userData = { base: Math.max(0.2, op), phase: k * 0.9 };
    rippleSystem.add(ring);
  }
  scene.add(rippleSystem);
}

function buildSnow() {
  const geometry = new THREE.BufferGeometry();
  const positions = new Float32Array(COUNT.snow * 3);
  const speeds = new Float32Array(COUNT.snow);
  const phases = new Float32Array(COUNT.snow);
  for (let i = 0; i < COUNT.snow; i++) {
    positions[i * 3] = (Math.random() - 0.5) * 48;
    positions[i * 3 + 1] = (Math.random() - 0.5) * 30 + 3.6;
    positions[i * 3 + 2] = (Math.random() - 0.5) * 34;
    speeds[i] = 0.25 + Math.random() * 0.75;
    phases[i] = Math.random() * Math.PI * 2;
  }
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  const material = new THREE.PointsMaterial({
    size: 0.09, color: 0xf0f8ff, map: glowTexture, transparent: true,
    opacity: 0.7, depthWrite: false, blending: THREE.AdditiveBlending, fog: false, toneMapped: false
  });
  snowSystem = new THREE.Points(geometry, material);
  snowSystem.userData = { positions, speeds, phases, count: COUNT.snow };
  scene.add(snowSystem);

  bokehGroup = new THREE.Group();
  for (let i = 0; i < COUNT.bokeh; i++) {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: bokehTexture, color: 0xe8f4ff, transparent: true,
      opacity: 0.16 + Math.random() * 0.18, depthWrite: false, depthTest: false,
      blending: THREE.AdditiveBlending, toneMapped: false
    }));
    const scale = 0.7 + Math.pow(Math.random(), 1.6) * 2.2;
    sprite.scale.setScalar(scale);
    sprite.position.set(
      (Math.random() - 0.5) * 48,
      (Math.random() - 0.5) * 30 + 3.6,
      -6.0 + Math.random() * 12
    );
    // 注意：material.opacity 每帧会被 userData.alpha 覆写，真正生效的是这里的值
    sprite.userData = { speed: 0.08 + Math.random() * 0.2, phase: Math.random() * 6.28, alpha: 0.16 + Math.random() * 0.18 };
    bokehGroup.add(sprite);
  }
  scene.add(bokehGroup);

  baseGlow = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glowTexture, color: 0xbfe2ff, transparent: true, opacity: 0.022,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, toneMapped: false
  }));
  baseGlow.position.set(0, TREE_Y0 - 0.4, 0);
  baseGlow.scale.set(8, 2.4, 1);
  scene.add(baseGlow);

  atmosphere = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glowTexture, color: 0x1c4f74, transparent: true, opacity: 0.5,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, toneMapped: false
  }));
  atmosphere.position.set(0, 3.6, -6);
  atmosphere.scale.set(20, 22, 1);
  scene.add(atmosphere);

  groundPlane = new THREE.Sprite(new THREE.SpriteMaterial({
    map: glowTexture, color: 0x5f9fc8, transparent: true, opacity: 0.035,
    blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, toneMapped: false
  }));
  groundPlane.position.set(0, TREE_Y0 - 0.6, 0);
  groundPlane.scale.set(22, 2.2, 1);
  scene.add(groundPlane);
}

function buildGround() {}

// 相纸外轮廓：用一张高分辨率「圆角遮罩」贴图做透明度，而不是靠几何体走曲线。
// 几何圆角在低分辨率下永远会有阶梯（多分段也只是把阶梯变小），贴图走双线性+mipmap 采样，
// 边缘在任意 DPR 下都是亚像素级柔和过渡 —— 这是手机端锯齿最直接的解法。
function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function makeCardAlphaTexture() {
  const size = 1024;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "#ffffff";
  ctx.beginPath();
  // 2px 内缩：避免最外圈像素被裁剪，也让过滤后的边缘不会半透明"缺角"
  roundRectPath(ctx, 2, 2, size - 4, size - 4, size * 0.046);
  ctx.fill();
  const texture = new THREE.CanvasTexture(canvas);
  texture.anisotropy = bestAniso();
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  return texture;
}

// 各向异性过滤拉满：相纸是斜着朝向镜头的，各向异性不足会让纹理边缘发糊发毛
function bestAniso() {
  const max = renderer && renderer.capabilities ? renderer.capabilities.getMaxAnisotropy() : 4;
  return Math.max(4, Math.min(8, max));
}

function makeWhiteTexture() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 512;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, 512, 512);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = bestAniso();

  return texture;
}

function makeDemoTexture(index) {
  const size = 512;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d");
  const palettes = [["#e8455f", "#ffb3c1"], ["#2f6fb5", "#8fd3ff"], ["#b03a8f", "#ffc2e8"], ["#b07a12", "#ffe08a"]];
  const pair = palettes[index % palettes.length];
  const gradient = ctx.createLinearGradient(0, 0, size, size);
  gradient.addColorStop(0, pair[0]);
  gradient.addColorStop(1, pair[1]);
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.font = "bold 64px Georgia, serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("MEMORY", size / 2, size / 2);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function makePlateTexture(text) {
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 200;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "rgba(74,66,52,0.82)";
  ctx.font = '400 96px Georgia, "Times New Roman", serif';
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  if ("letterSpacing" in ctx) ctx.letterSpacing = "12px";
  ctx.fillText(text, canvas.width / 2, canvas.height / 2 + 4, 900);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = bestAniso();
  return texture;
}

function photoRingPosition(index, total) {
  const t = total > 1 ? index / (total - 1) : 0;
  const angle = t * Math.PI * 1.9 + 0.2;
  const radius = 9.0 + t * 8.0;
  return [Math.cos(angle) * radius, 3.6 + t * 6.0, Math.sin(angle) * radius * 0.75];
}

function photoTreePosition(index, total) {
  const t = (index + 0.5) / total;
  const y = TREE_Y0 + t * (TREE_H + 0.5) + 0.3;
  const radius = (TREE_R * (1 - t) + 0.44) * 1.04;
  const angle = (index / total) * Math.PI * 2 + 0.6;
  return [Math.cos(angle) * radius, y, Math.sin(angle) * radius];
}

function featuredPhotoIndices(total) {
  if (total <= 4) return Array.from({ length: total }, (_, i) => i);
  const picks = [Math.round(total * 0.26), Math.round(total * 0.5), Math.round(total * 0.74)];
  return Array.from(new Set(picks.filter(i => i >= 0 && i < total))).slice(0, 3);
}

function buildPhotos() {
  const white = makeWhiteTexture();
  const cardGeometry = new THREE.PlaneGeometry(1, 1.25);
  const cardAlpha = makeCardAlphaTexture();
  const photoGeometry = new THREE.PlaneGeometry(0.82, 0.72);
  const hitGeometry = new THREE.PlaneGeometry(1.06, 1.32);
  const cards = [];
  const group = new THREE.Group();
  const urls = GIFT.photos.slice(0, COUNT.photos);
  const total = urls.length || COUNT.photos;
  const featured = new Set(featuredPhotoIndices(total));
  const plateTexture = makePlateTexture(GIFT.date || "2026.12.25");
  while (CAPTIONS.length < total) CAPTIONS.push("");
  const textureLoader = new THREE.TextureLoader();
  textureLoader.setCrossOrigin("anonymous");
  for (let i = 0; i < total; i++) {
    const card = new THREE.Group();
    const frameMaterial = new THREE.MeshBasicMaterial({
      color: 0xdde6f0, alphaMap: cardAlpha, side: THREE.DoubleSide, transparent: true, opacity: 0.96, toneMapped: false
    });
    const photoMaterial = new THREE.MeshBasicMaterial({
      map: white, color: 0xededed, side: THREE.DoubleSide, transparent: true, opacity: 1, toneMapped: false, depthTest: false
    });
    const hitMaterial = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0, depthWrite: false });
    const frame = new THREE.Mesh(cardGeometry, frameMaterial);
    const photoMesh = new THREE.Mesh(photoGeometry, photoMaterial);
    photoMesh.position.set(0, 0.115, 0.006);
    const hit = new THREE.Mesh(hitGeometry, hitMaterial);
    hit.position.z = 0.01;
    const plateMaterial = new THREE.MeshBasicMaterial({
      map: plateTexture, transparent: true, opacity: 1, depthTest: false, depthWrite: false, toneMapped: false
    });
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(0.66, 0.14), plateMaterial);
    plate.position.set(0, -0.42, 0.007);
    plate.renderOrder = 22;
    card.add(frame, photoMesh, plate, hit);
    frame.renderOrder = 10;
    photoMesh.renderOrder = 11;
    const treePos = photoTreePosition(i, total);
    const galaxyPos = photoRingPosition(i, total);
    card.position.set(treePos[0], treePos[1], treePos[2]);
    card.scale.setScalar(0.62);
    hit.userData.index = i;
    const data = {
      index: i,
      group: card,
      frameMaterial,
      photoMaterial,
      hit,
      treePos: new THREE.Vector3(...treePos),
      galaxyPos: new THREE.Vector3(...galaxyPos),
      position: new THREE.Vector3(...treePos),
      velocity: new THREE.Vector3(),
      scale: 0.62,
      scaleVelocity: 0,
      placeholder: !urls[i],
      frameMesh: frame,
      photoMesh,
      plateMaterial,
      featured: featured.has(i),
      tilt: (Math.random() - 0.5) * 0.075,
      phase: Math.random() * Math.PI * 2,
      heightNorm: (i + 0.5) / total
    };
    card.userData.data = data;
    group.add(card);
    cards.push(data);
    if (DEMO && !urls[i]) {
      photoMaterial.map = makeDemoTexture(i);
      photoMaterial.color.setHex(0xffffff);
      photoMaterial.needsUpdate = true;
      data.placeholder = false;
    }
    if (urls[i]) {
      textureLoader.load(urls[i], texture => {
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.anisotropy = bestAniso();
        coverTexture(texture, 0.82 / 0.72);
        photoMaterial.map = texture;
        photoMaterial.color.setHex(0xffffff);
        photoMaterial.needsUpdate = true;
        data.placeholder = false;
      }, undefined, () => {});
    }
  }
  scene.add(group);
  photoSystem = { group, cards, hitMeshes: cards.map(card => card.hit), total };
}

function makeCaptionSet(text) {
  const canvas = document.createElement("canvas");
  canvas.width = 1600;
  canvas.height = 300;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  if ("letterSpacing" in ctx) ctx.letterSpacing = "2px";
  let fontSize = 72;
  ctx.font = 'italic 700 ' + fontSize + 'px ' + CAPTION_FONT;
  const measured = ctx.measureText(text).width;
  if (measured > 1450) {
    fontSize = Math.floor(fontSize * 1450 / measured);
    ctx.font = 'italic 700 ' + fontSize + 'px ' + CAPTION_FONT;
  }
  ctx.fillText(text, 800, 150);

  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const raw = [];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const step = LOW_POWER ? 2 : 1;
  for (let y = 0; y < canvas.height; y += step) {
    for (let x = 0; x < canvas.width; x += step) {
      if (data[(y * canvas.width + x) * 4 + 3] > 110) {
        raw.push([x, y]);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!raw.length) return null;
  const widthPx = Math.max(1, maxX - minX);
  const heightPx = Math.max(1, maxY - minY);
  const scale = Math.min(3.0 / widthPx, 0.8 / heightPx, 0.01);
  const cap = LOW_POWER ? 4000 : 7000;
  const stride = Math.max(1, Math.floor(raw.length / cap));
  const chosen = [];
  for (let i = 0; i < raw.length; i += stride) chosen.push(raw[i]);
  const count = chosen.length;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const positions = new Float32Array(count * 3);
  const sources = new Float32Array(count * 3);
  const targets = new Float32Array(count * 3);
  const delays = new Float32Array(count);
  const colors = new Float32Array(count * 3);
  const light = new THREE.Color(0xfff5d8);
  const deep = new THREE.Color(0xffb35c);
  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const px = chosen[i][0];
    const py = chosen[i][1];
    const tx = (px - cx) * scale;
    const ty = (cy - py) * scale + 6.0;
    targets[i3] = tx;
    targets[i3 + 1] = ty;
    targets[i3 + 2] = 2.65;
    sources[i3] = (Math.random() - 0.5) * 5.2;
    sources[i3 + 1] = 6.0 + (Math.random() - 0.5) * 2.4;
    sources[i3 + 2] = 2.1 + Math.random() * 1.3;
    positions[i3] = sources[i3];
    positions[i3 + 1] = sources[i3 + 1];
    positions[i3 + 2] = sources[i3 + 2];
    const mix = THREE.MathUtils.clamp((ty - 5.6) / 0.8, 0, 1);
    const color = deep.clone().lerp(light, mix);
    colors[i3] = color.r;
    colors[i3 + 1] = color.g;
    colors[i3 + 2] = color.b;
    delays[i] = Math.random();
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  const material = new THREE.PointsMaterial({
    size: LOW_POWER ? 0.042 : 0.03, map: starGlowTexture, vertexColors: true,
    transparent: true, opacity: 0, depthWrite: false,
    blending: THREE.AdditiveBlending, fog: false, toneMapped: false
  });
  const points = new THREE.Points(geometry, material);
  points.visible = false;
  points.frustumCulled = false;
  return { points, material, sources, targets, delays, count };
}

function buildCaptions() {
  captionGroup = new THREE.Group();
  captionSets = CAPTIONS.map(text => {
    const set = makeCaptionSet(text);
    if (!set) return { points: new THREE.Points(), material: { opacity: 0 }, sources: new Float32Array(0), targets: new Float32Array(0), delays: new Float32Array(0), count: 0 };
    captionGroup.add(set.points);
    return set;
  });
  scene.add(captionGroup);
}

function rebuildCaptions() {
  const keepIndex = captionIndex;
  const keepProgress = captionProgress;
  if (captionGroup) {
    captionGroup.children.forEach(child => {
      if (child.geometry) child.geometry.dispose();
      if (child.material) child.material.dispose();
    });
    scene.remove(captionGroup);
  }
  captionSets = [];
  buildCaptions();
  if (keepIndex >= 0) {
    activateCaption(keepIndex, true);
    captionProgress = keepProgress;
    applyCaption(captionProgress);
  }
}

function activateCaption(index, instant) {
  const i = Math.max(0, Math.min(captionSets.length - 1, index));
  captionIndex = i;
  captionSets.forEach((set, n) => {
    if (!set.points) return;
    set.points.visible = n === i;
    set.material.opacity = 0;
  });
  captionProgress = instant ? 1 : 0;
  if (instant) applyCaption(1);
}

function applyCaption(progress) {
  const set = captionSets[captionIndex];
  if (!set || !set.points.geometry) return;
  const attr = set.points.geometry.attributes.position;
  if (!attr) return;
  const array = attr.array;
  for (let i = 0; i < set.count; i++) {
    const i3 = i * 3;
    const local = Math.min(1, Math.max(0, (progress - set.delays[i] * 0.3) / 0.7));
    const eased = easeOutQuint(local);
    array[i3] = set.sources[i3] + (set.targets[i3] - set.sources[i3]) * eased;
    array[i3 + 1] = set.sources[i3 + 1] + (set.targets[i3 + 1] - set.sources[i3 + 1]) * eased;
    array[i3 + 2] = set.sources[i3 + 2] + (set.targets[i3 + 2] - set.sources[i3 + 2]) * eased;
  }
  attr.needsUpdate = true;
  set.material.opacity = THREE.MathUtils.smoothstep(progress, 0.05, 0.45);
}

function updateCaption(dt) {
  if (captionIndex < 0) return;
  const target = app.mode === "focus" ? 1 : 0;
  captionProgress = Math.min(1, Math.max(0, captionProgress + (target ? dt / 1.1 : -dt / 0.5)));
  if (captionProgress > 0) applyCaption(captionProgress);
  if (captionProgress <= 0 && target === 0) {
    captionSets.forEach(set => { if (set.points) set.points.visible = false; });
    captionIndex = -1;
  }
}

function showLock(message) {
  const lock = document.getElementById("lock");
  const error = document.getElementById("lockError");
  const input = document.getElementById("lockInput");
  if (!lock) return;
  error.textContent = message || "";
  input.value = "";
  lock.classList.remove("hidden");
  setTimeout(() => input.focus(), 60);
}

function askCode(message) {
  return new Promise(resolve => {
    showLock(message);
    const input = document.getElementById("lockInput");
    const button = document.getElementById("lockBtn");
    const submit = () => {
      const value = input.value.trim();
      if (!value) return;
      cleanup();
      document.getElementById("lock").classList.add("hidden");
      resolve(value);
    };
    const onKey = event => { if (event.key === "Enter") submit(); };
    const cleanup = () => {
      button.removeEventListener("click", submit);
      input.removeEventListener("keydown", onKey);
    };
    button.addEventListener("click", submit);
    input.addEventListener("keydown", onKey);
  });
}

async function fetchGift(password) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  const headers = { Accept: "application/json" };
  if (password) headers["X-Gift-Password"] = password;
  try {
    const response = await fetch("/api/gifts/" + encodeURIComponent(PARAMS.id), {
      signal: controller.signal,
      headers
    });
    let body = null;
    try { body = await response.json(); } catch (error) {}
    return { status: response.status, body };
  } catch (error) {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
}

// 草稿/本地演示数据存在 IndexedDB（localStorage 5MB 装不下几张 1600px 照片）
const DRAFT_DB = "xmas-gift";
const DRAFT_STORE = "drafts";

function openDraftDb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error("no idb")); return; }
    const request = indexedDB.open(DRAFT_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(DRAFT_STORE)) request.result.createObjectStore(DRAFT_STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("idb open failed"));
  });
}

async function readDraft(key) {
  try {
    const db = await openDraftDb();
    const value = await new Promise((resolve, reject) => {
      const tx = db.transaction(DRAFT_STORE, "readonly");
      const request = tx.objectStore(DRAFT_STORE).get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
    db.close();
    if (value) return value;
  } catch (error) {}
  try { return JSON.parse(localStorage.getItem(key) || "null"); } catch (error) { return null; }
}

async function loadGift() {
  // gift 参数是礼物盒阶段的调试入口，不该被"没有 id 就跳去创作页"拦下
  if (!PARAMS.id && !PARAMS.preview && !DEMO && !QUERY.get("gift")) {
    location.replace("create.html");
    return;
  }
  let data = null;
  if (PARAMS.preview) {
    data = await readDraft("gift-draft");
  } else if (PARAMS.id) {
    if (PARAMS.mock) {
      data = await readDraft("gift:" + PARAMS.id);
    } else {
      let password = "";
      try { password = sessionStorage.getItem("gift-pw:" + PARAMS.id) || ""; } catch (error) {}
      for (let attempt = 0; attempt < 5; attempt++) {
        const result = await fetchGift(password);
        if (result.status === 200) {
          data = result.body;
          if (password) {
            try { sessionStorage.setItem("gift-pw:" + PARAMS.id, password); } catch (error) {}
          }
          break;
        }
        if (result.status === 401 && result.body && result.body.protected) {
          password = await askCode(password ? "访问码不正确" : "");
          continue;
        }
        if (result.status === 429) {
          showLock("尝试次数过多，请稍后再试");
        }
        break;
      }
    }
  }

  if (data) {
    GIFT.to = typeof data.to === "string" ? data.to : "";
    GIFT.from = typeof data.from === "string" ? data.from : "";
    GIFT.date = typeof data.date === "string" && data.date ? data.date : GIFT.date;
    GIFT.message = typeof data.message === "string" ? data.message : "";
    GIFT.captions = Array.isArray(data.captions) ? data.captions : [];
    GIFT.photos = Array.isArray(data.photos) ? data.photos : [];
  }
  if (GIFT.captions.length) CAPTIONS = GIFT.captions.slice();

  const subtitle = document.getElementById("subtitle");
  if (subtitle) {
    const parts = [];
    if (GIFT.to) parts.push("给 " + GIFT.to);
    if (GIFT.date) parts.push(GIFT.date);
    subtitle.textContent = parts.join(" · ");
  }
  const message = document.getElementById("messageLine");
  if (message) {
    const missing = !data && !!PARAMS.id && !PARAMS.mock && !PARAMS.preview;
    message.textContent = missing ? "这份礼物不存在或已过期" : (GIFT.message || "");
  }
  const signature = document.getElementById("signature");
  if (signature) signature.textContent = GIFT.from ? "—— " + GIFT.from : "";
}


function startDemo() {
  document.body.classList.add("demo");
  const run = () => {
    setMode("tree");
    setTimeout(() => setMode("galaxy"), 2400);
    setTimeout(() => {
      const total = photoSystem ? photoSystem.cards.length : 1;
      focusPhoto(Math.floor(Math.random() * total));
    }, 5400);
    setTimeout(() => clearFocus(), 9000);
    setTimeout(() => setMode("tree"), 10000);
    setTimeout(run, 13000);
  };
  run();
}

const CODE_SNIPPET = ` 1  import math, random
 2  from math import sin, cos, exp, tau, pi
 3
 4  W, H   = 1080, 1920
 5  FROST  = "#c7e8ff"
 6  ICE    = "#c8edff"
 7  HEIGHT = 482
 8  RADIUS = 254
 9  TURNS  = 5.4
10
11  def growth(time):
12      return min(1.0, time / 5.8)
13
14  def ribbon(u, phase):
15      angle  = tau * TURNS * u + phase
16      radius = RADIUS * u
17      x = radius * cos(angle)
18      z = radius * sin(angle)
19      y = HEIGHT * u + z * 0.16
20      return x, y, z
21
22  def shimmer(t, seed):
23      wave = sin(t * 2 + seed)
24      return (1 + wave) / 2
25
26  def lantern(u, t):
27      x, y, z = ribbon(u, t / 4)
28      glow = shimmer(t, u * tau)
29      return x, y, z, glow
30
31  def ignite(t, start):
32      elapsed = max(0, t - start)
33      return 1 - exp(-2 * elapsed)
34
35  def ember(speed, angle, age):
36      reach = 1 - exp(-1.6 * age)
37      x = speed * cos(angle) * reach
38      y = speed * sin(angle) * reach
39      return x, y + 14 * age ** 2
40
41  def bloom(distance, radius):
42      falloff = distance / radius
43      return exp(-falloff ** 2)
44
45  def starlight(angle, t):
46      pulse = 0.8 + 0.2 * cos(t)
47      rays  = abs(cos(4 * angle))
48      return pulse * rays ** 12
49
50  def garland(u, t):
51      phase = t * 0.25
52      return ribbon(u, phase)
53
54  def snowflake(seed):
55      rng  = random.Random(seed)
56      drift = rng.uniform(-1, 1)
57      fall  = rng.uniform(0.4, 1.6)
58      return drift, fall`;

function setupOverlays() {
  const code = document.getElementById("codeLayer");
  if (code) {
    code.textContent = CODE_SNIPPET;
    setTimeout(() => code.classList.add("on"), 900);
  }
}

function buildAll() {
  buildRenderer();
  buildScene();
  buildStars();
  buildParticles();
  buildOrnaments();
  buildGifts();
  buildRibbon();
  buildStar();
  buildRipples();
  buildSnow();
  buildGround();
  buildPhotos();
  buildGiftBox();
  buildCaptions();
  buildIntroMeteor();
  bindUI();
  bindPointer();
  setupOverlays();
  onResize();
  window.addEventListener("resize", onResize);
  document.addEventListener("visibilitychange", () => { paused = document.hidden; });
  applyQueryState();
  requestAnimationFrame(loop);
  setTimeout(() => $("loader").classList.add("hidden"), 500);
}

let paused = false;
let verseShown = false;

function applyQueryState() {
  const requested = QUERY.get("state");
  if (requested) {
    // 显式指定 state 时跳过开场动画，直接进入对应状态
    app.growth = 1;
    introDone = true;
    if (meteorGroup) meteorGroup.visible = false;
    if (meteorTail) meteorTail.visible = false;
  }
  if (QUERY.get("growth")) app.growth = Number(QUERY.get("growth"));
  if (QUERY.get("nobloom") === "1" && bloomPass) bloomPass.enabled = false;
  if (requested === "galaxy" || requested === "focus") {
    if (requested === "galaxy") updateHint();
    if (requested === "focus") updateHint();
    app.mode = requested;
    document.body.classList.toggle("focus-mode", requested === "focus");
    app.progress = 1;
    app.target = 1;
    if (requested === "focus") {
      const total = photoSystem.cards.length;
      app.focusIndex = Math.min(total - 1, Math.max(0, Number(QUERY.get("photo") || 0)));
      app.focusAmount = 1;
      if (CAPTIONS[app.focusIndex]) activateCaption(app.focusIndex, true);
      else hideCaption();
    }
    snapScene();
  }
  if (requested === "tree") {
    app.mode = "tree";
    document.body.classList.remove("focus-mode");
    app.progress = 0;
    app.target = 0;
  }
  // 调试用：直接进礼物盒。?gift=1 已成形待点击，?gift=1&open=1 已开箱散尽，
  // ?gift=1&open=1&op=0.4 可以停在开箱过程中间的任意一帧
  if (QUERY.get("gift")) {
    app.growth = 1;
    introDone = true;
    progressLock = true;
    if (meteorGroup) meteorGroup.visible = false;
    if (meteorTail) meteorTail.visible = false;
    setMode("gift");
    app.progress = 1;
    app.target = 1;
    app.boxTarget = QUERY.get("box") !== null ? Number(QUERY.get("box")) : 1;
    app.box = app.boxTarget;
    if (QUERY.get("open") === "1") {
      // 给了 op 就停在那一帧（相当于锁定），方便逐帧检查开箱过程
      const op = QUERY.get("op");
      app.openTarget = op !== null ? Number(op) : 1;
      app.open = app.openTarget;
      app.opened = app.openTarget > 0;
      $("hint").textContent = "";
      if (app.open > 0.62) {
        finaleShown = true;
        $("finale").classList.add("show");
      }
    }
    snapScene();
  }
  // 调试用：直接指定散开/回收进度（0=树，1=星云），便于观察错峰过渡。
  // 放在最后，覆盖 state 的默认 progress；锁定后 loop 不再自动更新 progress。
  if (QUERY.get("progress") !== null) {
    app.progress = Math.min(1, Math.max(0, Number(QUERY.get("progress"))));
    app.mode = app.progress > 0.5 ? "galaxy" : "tree";
    document.body.classList.toggle("galaxy-mode", app.mode === "galaxy");
    app.growth = 1;   // 直接显示完整树，避免 growth=0 导致只显示底部
    progressLock = true;
    introDone = true;
    if (meteorGroup) meteorGroup.visible = false;
    if (meteorTail) meteorTail.visible = false;
  }
}

function snapScene() {
  photoSystem.cards.forEach(card => {
    const target = photoTarget(card);
    card.position.copy(target.position);
    card.scale = target.scale;
    card.velocity.set(0, 0, 0);
    card.scaleVelocity = 0;
    card.group.position.copy(card.position);
    card.group.scale.setScalar(card.scale);
    card.group.lookAt(camera.position);
  });
  updateTransforms(0);
}

function onResize() {
  if (!renderer) return;
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(pixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight);
  if (composer) {
    composer.setPixelRatio(pixelRatio);
    composer.setSize(window.innerWidth, window.innerHeight);
  }
  bloomPass.resolution.set(window.innerWidth / 2, window.innerHeight / 2);
}

function setMode(mode) {
  if (app.mode === mode) return;
  app.mode = mode;
  document.body.classList.toggle("focus-mode", mode === "focus");
  document.body.classList.toggle("galaxy-mode", mode === "galaxy");
  document.body.classList.toggle("gift-mode", mode === "gift");
  if (mode === "tree") {
    app.target = 0;
    app.focusIndex = -1;
    updateHint();
  } else if (mode === "galaxy") {
    app.target = 1;
    app.focusIndex = -1;
    updateHint();
  } else if (mode === "focus") {
    app.target = 1;
    updateHint();
  } else if (mode === "gift") {
    app.target = 1;
    app.focusIndex = -1;
    // Begin at a three-quarter view so both the lid and the wrapping are readable.
    cameraOrbit.theta = 0.56;
    cameraOrbit.phi = 1.09;
    updateHint();
  }
}

function updateHint() {
  const gestures = !!camStream;
  let text = "";
  if (app.mode === "focus") {
    const back = gestures ? "捏合或点击返回" : "点击返回";
    text = photoSystem.cards.length > 1 ? "右滑下一张 · 左滑上一张 · " + back : back;
  }
  else if (app.mode === "gift") {
    if (app.opened) text = "";
    else if (app.box < 0.72) text = "";
    else text = gestures ? "捏合打开礼物" : "点击盒子，打开礼物";
  }
  else if (app.mode === "galaxy") text = gestures ? "张开手掌环绕 · 捏合看照片 · 握拳收回" : "拖拽旋转 · 点击照片放大";
  else text = gestures ? "张开手掌散开 · 握拳收回" : "点击空白处散开 · 点击照片查看";
  $("hint").textContent = text;
}

function focusPhoto(index) {
  const total = photoSystem ? photoSystem.cards.length : COUNT.photos;
  if (index < 0 || index >= total) return;
  app.focusIndex = index;
  setMode("focus");
  app.mode = "focus";
  if (CAPTIONS[index]) activateCaption(index, false);
  else hideCaption();
  updateHint();
  markSeen(index);
}

// ---- 第三幕：看完照片后的礼物盒 ----
function markSeen(index) {
  if (app.giftReady || DEMO) return;
  app.seen.add(index);
  const total = photoSystem ? photoSystem.cards.length : COUNT.photos;
  if (app.seen.size < total) return;
  app.giftReady = true;
  // 等这张照片被看几秒再浮出入口，否则字一冒出来就把她注意力抢走了
  setTimeout(maybeShowCue, 2200);
}

function maybeShowCue() {
  if (!app.giftReady || app.opened || app.mode === "gift") return;
  const cue = $("giftCue");
  if (cue) cue.classList.remove("hidden");
  // 入口浮出后底部只留一句祝福，否则提示语会压在 Merry Christmas 上
  document.body.classList.add("cue-mode");
}

function enterGift() {
  if (app.mode === "gift" || app.opened) return;
  hideCaption();
  const cue = $("giftCue");
  if (cue) cue.classList.add("hidden");
  document.body.classList.remove("cue-mode");
  setMode("gift");
  app.boxTarget = 1;
  updateHint();
}

function openGift() {
  if (app.mode !== "gift" || app.opened || app.box < 0.72) return;
  app.opened = true;
  app.openTarget = 1;
  $("hint").textContent = "";
}

function hideCaption() {
  captionSets.forEach(set => { if (set.points) set.points.visible = false; });
  captionIndex = -1;
  captionProgress = 0;
}

function clearFocus() {
  if (app.mode !== "focus") return;
  app.focusIndex = -1;
  app.mode = "galaxy";
  app.target = 1;
  document.body.classList.remove("focus-mode");
  updateHint();
  maybeShowCue();
}

function photoTarget(card) {
  if (app.mode === "tree") {
    // 照片随树点亮逐步挂上：树长到照片高度时才显现
    const h = card.heightNorm ?? 0.5;
    const show = app.growth >= h - 0.04 ? 0.55 : 0.001;
    return { position: card.treePos, scale: show, opacity: 0 };
  }
  if (app.mode === "gift") {
    // 盒子成形时照片让位：边缩边淡，把画面完整交给盒子
    const keep = Math.max(0, 1 - app.box * 2.4);
    return { position: card.galaxyPos, scale: 1.4 * (0.02 + keep * 0.98), opacity: keep };
  }
  if (app.mode === "focus" && app.focusIndex === card.index) return { position: FOCUS_POS, scale: 3.2, opacity: 1 };
  const dim = app.mode === "focus" ? 0.08 : 1;
  return { position: card.galaxyPos, scale: 1.4, opacity: dim };
}

const FOCUS_POS = new THREE.Vector3(0, 3.4, 2.4);

function updatePhotos(dt) {
  const stiffness = 26;
  const damping = 8.4;
  const scaleStiffness = 30;
  const scaleDamping = 9.5;
  const dimTarget = app.focusIndex >= 0 ? 1 : 0;
  app.focusAmount += (dimTarget - app.focusAmount) * Math.min(1, dt * 5);
  photoSystem.cards.forEach(card => {
    const target = photoTarget(card);
    const displacement = card.position.clone().sub(target.position);
    const acceleration = displacement.multiplyScalar(-stiffness).add(card.velocity.clone().multiplyScalar(-damping));
    card.velocity.add(acceleration.multiplyScalar(dt));
    card.position.add(card.velocity.clone().multiplyScalar(dt));
    const scaleDelta = card.scale - target.scale;
    card.scaleVelocity += (-scaleStiffness * scaleDelta - scaleDamping * card.scaleVelocity) * dt;
    card.scale += card.scaleVelocity * dt;
    card.group.position.copy(card.position);
    card.group.position.y += Math.sin(app.time * 0.9 + card.phase) * 0.012;
    card.group.scale.setScalar(card.scale);
    card.group.lookAt(camera.position);
    card.group.rotateZ(card.tilt);
    const focusedCard = app.mode === "focus" && app.focusIndex === card.index;
    card.group.visible = app.mode !== "focus" || focusedCard;
    card.hit.visible = app.mode === "gift" ? false : (app.mode !== "tree" ? true : (card.featured && !card.placeholder));
    card.frameMesh.renderOrder = focusedCard ? 20 : 10;
    card.photoMesh.renderOrder = focusedCard ? 21 : 11;
    card.frameMaterial.opacity = 0.96 * (target.opacity ?? 1);
    card.photoMaterial.opacity = (target.opacity ?? 1);
    card.plateMaterial.opacity = (target.opacity ?? 1);
  });
}

const STAGGER = 0.26;

function easeOutQuint(t) {
  return 1 - Math.pow(1 - t, 5);
}

function easeOutBack(t) {
  const c1 = 1.05;
  const c3 = c1 + 1;
  const p = t - 1;
  return 1 + c3 * p * p * p + c1 * p * p;
}

function easeFor(t) {
  return app.mode === "tree" ? easeOutQuint(t) : easeOutBack(t);
}

function updateTransforms(dt) {
  const progress = app.progress;
  const focusDim = 1 - 0.92 * app.focusAmount;
  const time = app.time;
  const ratio = renderer.getPixelRatio();
  // 亮度只在"飞行途中"压一点（密度最高的时刻），两端恢复满亮：
  // 树态不该发灰，星云态更不该发灰 —— 之前单调衰减的做法把星云压成了黑背景
  const transit = Math.sin(Math.min(1, Math.max(0, progress)) * Math.PI);
  const spread = 1 - 0.3 * transit;

  // 盒子成形时，树的其他粒子（薄雾/灯泡/光带/晶芒）必须让位，否则一圈杂点围着盒子转
  const boxRaw = Math.max(0, Math.min(1, (app.box - 0.06) / 0.5));
  const boxFade = 1 - (boxRaw * boxRaw * (3 - 2 * boxRaw));

  const pump = (system, opacity) => {
    if (!system) return;
    const uniforms = system.material.uniforms;
    uniforms.uTime.value = time;
    uniforms.uProgress.value = progress;
    uniforms.uGrowth.value = app.growth;
    uniforms.uOpacity.value = opacity * spread;
    uniforms.uPixelRatio.value = ratio;
    // uBack 二值选择缓动方向：散开(galaxy)用回弹曲线，收拢(tree)用单调曲线
    uniforms.uBack.value = app.mode === "tree" ? 0 : 1;
    // 点火闪光只在散开时给：回收时同款闪光会让画面"收拢瞬间突然变亮"（之前踩过的坑）
    if (uniforms.uFlash) uniforms.uFlash.value = app.mode === "tree" ? 0 : 1;
    if (uniforms.uCamXZ) uniforms.uCamXZ.value.copy(camDir);
    if (uniforms.uBox) uniforms.uBox.value = app.box;
    if (uniforms.uOpen) uniforms.uOpen.value = app.open;
    // 与实体盒体的淡出同一条曲线，粒子亮度正好补上实心消失那一下
    if (uniforms.uSolid) uniforms.uSolid.value = 1 - Math.min(1, Math.max(0, app.open / 0.38));
  };

  const camDir = new THREE.Vector3(cameraPosition.x, 0, cameraPosition.z).normalize();

  pump(hazeSystem, focusDim * 0.9 * boxFade);
  pump(particleSystem, focusDim);
  pump(bulbSystem, focusDim * boxFade);
  pump(garlandSystem, focusDim * boxFade);
  pump(sparkleSystem, focusDim * 0.95 * boxFade);
  // 针叶线段：单独 pump（uniforms 结构相同，缺 uCamXZ/uPixelRatio 等，做兼容处理）
  if (needleSystem) {
    const un = needleSystem.material.uniforms;
    un.uTime.value = time;
    un.uProgress.value = progress;
    un.uGrowth.value = app.growth;
    un.uOpacity.value = focusDim * spread * boxFade;
    un.uBack.value = app.mode === "tree" ? 0 : 1;
  }

  // 性能优化：散开时（progress 过半）针叶/薄雾已淡出到不可见，提前隐藏省掉约 45 万顶点渲染
  // 针叶在 uBack 下 vAlpha × 0.08（散开时只剩 8% 亮度），薄雾是树的内部雾，散开时视觉贡献≈0
  // 阈值 0.45：散开动画 45% 时两系统已基本看不见，立即隐藏避免过渡期白跑 44 万顶点
  const treeHidden = progress > 0.45;
  if (needleSystem && needleSystem.visible !== !treeHidden) needleSystem.visible = !treeHidden;
  if (hazeSystem && hazeSystem.visible !== !treeHidden) hazeSystem.visible = !treeHidden;

  const bloomOn = app.growth;
  const starFade = Math.max(0, Math.min(1, (bloomOn - 0.9) / 0.1)) * Math.max(0, 1 - progress * 1.7) * (1 - 0.8 * app.focusAmount);
  if (starMesh) {
    starMesh.material.opacity = 1.0 * starFade;
    starGlow.material.opacity = 0.3 * starFade;
    starFlare.material.opacity = 0.2 * starFade * (0.8 + 0.2 * Math.sin(time * 0.9));
    starMesh.visible = starFade > 0.01;
    starGlow.visible = starMesh.visible;
    starFlare.visible = starMesh.visible;
    if (starMesh.visible) {
      // 五角星呼吸 + 轻微摆动
      const breathe = 1.6 + Math.sin(time * 1.15) * 0.08;
      starMesh.scale.setScalar(breathe);
      starMesh.material.rotation = Math.sin(time * 0.35) * 0.06;
      starGlow.scale.setScalar(3.2 + Math.sin(time * 1.05) * 0.2);
      starFlare.scale.setScalar(4.6 + Math.sin(time * 1.4) * 0.35);
      starFlare.material.rotation = time * 0.1;
    }
  }

  const ringFade = Math.max(0, 1 - progress * 2.0) * (1 - app.focusAmount * 0.9);
  if (rippleSystem) {
    rippleSystem.children.forEach((ring, k) => {
      const base = ring.userData.base || 0.4;
      const shimmer = 0.66 + 0.34 * Math.sin(time * 0.9 - k * 1.1);
      ring.material.opacity = base * ringFade * shimmer;
      const scale = 1 + Math.sin(time * 0.35 - k * 0.5) * 0.012;
      ring.scale.set(scale, 1, scale);
    });
    rippleSystem.rotation.y = time * 0.02;
  }

  if (atmosphere) {
    atmosphere.material.opacity = (0.05 + 0.012 * Math.sin(time * 0.5)) * (1 - progress * 0.25);
    const s1 = 14 + Math.sin(time * 0.32) * 0.8;
    atmosphere.scale.set(s1, s1 * 0.92, 1);
  }
  if (groundPlane) {
    groundPlane.material.opacity = 0.035 * Math.max(0, 1 - progress * 2.2);
  }
  if (baseGlow) {
    baseGlow.material.opacity = (0.03 + 0.006 * Math.sin(time * 0.8)) * Math.max(0, 1 - progress * 1.4) * (1 - app.focusAmount * 0.8);
  }

  focusLight.intensity = app.focusAmount * 1.6;

  // 性能/过曝优化：散开↔回收过渡期间（progress 处于中间）临时压 bloom 强度，
  // 避免粒子收拢/散开瞬间密度骤增导致过曝。两端稳定态（树/星云）恢复完整 bloom。
  if (bloomPass) {
    const transition = Math.sin(Math.min(1, Math.max(0, progress)) * Math.PI); // 0 两端 → 1 中间
    // 过渡期只轻压 bloom：光浪靠粒子各自的闪光做"点状高光"，不需要整体过曝
    // 盒子态再压一档：几万颗粒子挤在 5 米见方，bloom 不降会把棱线糊成一团光
    bloomPass.strength = 0.42 * (1 - 0.24 * transition) * (1 - 0.22 * app.box);
  }

  if (giftBoxGroup) {
    const solid = smoothstep(0.45, 1, app.box);
    const lidT = THREE.MathUtils.clamp((app.open - 0.14) / 0.42, 0, 1);
    const lidK = Math.pow(lidT, 1.7);
    const bodyOpacity = solid * (1 - smoothstep(0.14, 0.37, app.open));
    const lidOpacity = solid * (1 - smoothstep(0.17, 0.40, app.open));
    giftBoxGroup.visible = solid > 0.002 && app.open < 0.62;
    giftBody.material.uniforms.uOpacity.value = bodyOpacity;
    giftBody.visible = bodyOpacity > 0.002;
    giftLid.material.uniforms.uOpacity.value = lidOpacity;
    giftLid.visible = lidOpacity > 0.002;
    giftLid.position.y = BOX_TOP - LID_H / 2 + lidK * 5.2;
    giftLid.rotation.set(-0.5 * lidK, 0, 0.34 * lidK);
    updateRibbons();
  }
}

function updateRibbons() {
  const appear = smoothstep(0.56, 0.95, app.box);
  for (let i = 0; i < ribbonPieces.length; i++) {
    const mesh = ribbonPieces[i];
    const { basePos, normal, side, delay, restVertices } = mesh.userData.ribbon;
    const k = THREE.MathUtils.clamp((app.open - delay) / 0.55, 0, 1);
    const fade = 1 - smoothstep(0.58, 0.96, k);
    mesh.material.opacity = appear * fade;
    mesh.visible = mesh.material.opacity > 0.002;
    if (!mesh.visible || k === 0) continue;

    // The free end leaves the knot first, then tension travels down each side.
    const flight = smoothstep(restVertices ? 0.34 : 0.08, 1, k);
    if (restVertices) {
      const positions = mesh.geometry.getAttribute("position");
      const uvs = mesh.geometry.getAttribute("uv");
      for (let j = 0; j < positions.count; j++) {
        const along = uvs.getY(j);
        const start = (1 - along) * 0.32;
        const peel = smoothstep(start, start + 0.30, k);
        const wave = Math.sin(along * 6.0 - k * 9.0) * flight * 0.37;
        const lift = peel * (0.14 + along * 0.65);
        const away = peel * (0.27 + 0.1 * along) + wave;
        const v = j * 3;
        positions.setXYZ(j, restVertices[v] + normal.x * away,
          restVertices[v + 1] + lift + wave * 0.66, restVertices[v + 2] + normal.z * away);
      }
      positions.needsUpdate = true;
    }

    const drift = Math.sin(k * Math.PI * 2 + i) * flight * 0.34;
    mesh.position.set(
      basePos.x + side * (1.9 * flight + drift) + normal.x * flight * 0.85,
      basePos.y + 4.9 * flight,
      basePos.z + side * 0.65 * flight + normal.z * flight * 0.85
    );
    mesh.rotation.set(
      side * 0.91 * flight + drift * 0.58,
      side * 1.72 * flight,
      side * 0.94 * flight + drift * 0.42
    );
  }
}

function updateSnow(dt) {
  const data = snowSystem.userData;
  for (let i = 0; i < data.count; i++) {
    const i3 = i * 3;
    data.positions[i3 + 1] -= data.speeds[i] * dt;
    data.positions[i3] += Math.sin(app.time * 0.32 + data.phases[i]) * dt * 0.12;
    if (data.positions[i3 + 1] < -11) {
      data.positions[i3 + 1] = 19;
      data.positions[i3] = (Math.random() - 0.5) * 48;
      data.positions[i3 + 2] = (Math.random() - 0.5) * 34;
    }
  }
  snowSystem.geometry.attributes.position.needsUpdate = true;

  if (bokehGroup) {
    // 盒子态要把背景大光斑收掉：它们本来是树的氛围，这时候只会显得画面脏。
    // 星云/看照片态也压一半，否则会在颗粒背景上糊出一团团灰斑
    const calm = app.mode === "galaxy" || app.mode === "focus" || app.mode === "gift" ? 0.5 : 1;
    const bokehDim = (1 - Math.min(1, app.box * 1.7)) * calm;
    bokehGroup.children.forEach(sprite => {
      sprite.position.y -= sprite.userData.speed * dt;
      sprite.position.x += Math.sin(app.time * 0.18 + sprite.userData.phase) * dt * 0.16;
      if (sprite.position.y < -8) {
        sprite.position.y = 16;
        sprite.position.x = (Math.random() - 0.5) * 48;
        sprite.position.z = -6.0 + Math.random() * 12;
      }
      sprite.material.opacity = sprite.userData.alpha * bokehDim;
    });
  }
}

function updateCamera(dt) {
  const targetPos = new THREE.Vector3();
  const targetLook = new THREE.Vector3(0, 0.1, 0);
  if (app.mode === "focus") {
    targetPos.set(0, 3.4, 12.5);
    targetLook.copy(FOCUS_POS);
  } else if (app.mode === "galaxy") {
    const radius = camera.aspect > 1.15 ? 30 : (LOW_POWER ? 26 : 28);
    const phi = cameraOrbit.phi;
    targetPos.set(
      radius * Math.sin(phi) * Math.sin(cameraOrbit.theta),
      radius * Math.cos(phi) + 3.6,
      radius * Math.sin(phi) * Math.cos(cameraOrbit.theta)
    );
    targetLook.set(0, 3.6, 0);
  } else if (app.mode === "gift") {
    // Keep the box comfortably inside narrower portrait viewports.
    const portraitAspect = 390 / 844;
    const radius = camera.aspect > 1.15 ? 13 : 15 * Math.max(1, portraitAspect / camera.aspect);
    const phi = Math.min(1.38, Math.max(1.02, cameraOrbit.phi));
    targetPos.set(
      radius * Math.sin(phi) * Math.sin(cameraOrbit.theta),
      radius * Math.cos(phi) + 3.6,
      radius * Math.sin(phi) * Math.cos(cameraOrbit.theta)
    );
    targetLook.set(0, 3.55, 0);
  } else {
    const wide = camera.aspect > 1.15;
    const radius = camera.aspect > 1.15 ? 27 : 29;
    targetPos.set(
      Math.sin(cameraOrbit.theta) * radius,
      3.6 + Math.sin(app.time * 0.25) * 0.2,
      Math.cos(cameraOrbit.theta) * radius
    );
    targetLook.set(0, wide ? 2.8 : 3.8, 0);
  }
  targetPos.x += pointer.x * 0.35;
  targetPos.y += pointer.y * 0.25;
  const smooth = 1 - Math.exp(-(app.mode === "focus" ? 3.4 : 2.2) * dt);
  cameraPosition.lerp(targetPos, smooth);
  lookAt.lerp(targetLook, smooth);
  camera.position.copy(cameraPosition);
  camera.lookAt(lookAt);
}

function updateOrbit(dt) {
  if (app.mode === "focus") return;
  if (app.mode === "gift") {
    // 盒子要让人"看清并点中"，自动旋转放得很慢
    cameraOrbit.theta += dt * 0.016;
    return;
  }
  if (app.mode === "galaxy" && hand.active) {
    cameraOrbit.theta += ((0.7 + (hand.x - 0.5) * 2.6) - cameraOrbit.theta) * Math.min(1, dt * 3.5);
    cameraOrbit.phi += ((1.15 - (hand.y - 0.5) * 0.7) - cameraOrbit.phi) * Math.min(1, dt * 3.5);
    return;
  }
  cameraOrbit.theta += dt * (app.mode === "tree" ? 0.045 : 0.05);
}

function updateIntroCamera(dt) {
  // 开场镜头：跟随流星轨迹，落地后拉远看整棵树点亮
  const pos = introStarTrajectory(introTime);
  const fallEnd = INTRO.emerge + INTRO.fall;
  const riseStart = fallEnd + INTRO.landing;
  const endTime = riseStart + INTRO.rise;

  let targetPos, targetLook;
  if (introTime < fallEnd) {
    // 下落阶段：镜头在流星右后方跟随，让流星在画面中
    targetPos = new THREE.Vector3(pos[0] * 0.6 + 4, pos[1] * 0.7 + 6, pos[2] + 22);
    targetLook = new THREE.Vector3(pos[0] * 0.6, pos[1] * 0.7, pos[2]);
  } else if (introTime < riseStart) {
    // 落地停顿：镜头下移到树底
    targetPos = new THREE.Vector3(0, 2, 22);
    targetLook = new THREE.Vector3(0, TREE_Y0 + 2, 0);
  } else {
    // 螺旋上升：镜头平滑拉远到最终视角，看整棵树点亮
    const p = (introTime - riseStart) / INTRO.rise;
    const finalPos = new THREE.Vector3(0, 3.6, 28);
    const finalLook = new THREE.Vector3(0, 3.2, 0);
    const startPos = new THREE.Vector3(0, 2, 22);
    const startLook = new THREE.Vector3(0, TREE_Y0 + 2, 0);
    targetPos = startPos.clone().lerp(finalPos, smoothstep(0, 0.7, p));
    targetLook = startLook.clone().lerp(finalLook, smoothstep(0, 0.7, p));
  }

  const smooth = 1 - Math.exp(-2.5 * dt);
  cameraPosition.lerp(targetPos, smooth);
  lookAt.lerp(targetLook, smooth);
  camera.position.copy(cameraPosition);
  camera.lookAt(lookAt);
}

function loop(now) {
  requestAnimationFrame(loop);
  if (paused) return;
  const rawDelta = Math.max(0, (now - (loop.last || now)) / 1000);
  const dt = Math.min(0.033, rawDelta || 0.016);
  loop.last = now;
  app.time += dt;
  monitorPerformance(rawDelta);

  if (!progressLock) {
    if (app.mode === "tree") {
      // 回收稍快一点：收拢过程不需要太多戏剧性，别让等待变长
      app.progress = Math.max(0, app.progress - dt / 1.15);
    } else {
      // 散开放慢：2.2s 太快，粒子还没看清就散完了，"惊艳"全靠这 0.6s 的观赏时间
      app.progress = Math.min(1, app.progress + dt / 2.8);
    }
  }

  // 两段进度改成固定时长线性推进：指数趋近到最后几秒会越来越慢，
  // "盒子已经空了但动画还在磨"是观感上最难受的部分。曲率交给着色器做
  app.box = Math.min(app.boxTarget, app.box + dt / 2.6);
  app.open = Math.min(app.openTarget, app.open + dt / 3.2);

  if (app.mode === "gift" && app.box >= 0.96 && !giftHintShown) {
    // 盒子真正成形后才提示可点：过早提示会让人去点一团还没成型的粒子
    giftHintShown = true;
    updateHint();
  }
  // 打开到六成、粒子已经散得差不多时，才浮出那句把视线交给现实的话
  if (app.opened && app.open > 0.62 && !finaleShown) {
    finaleShown = true;
    const finale = $("finale");
    if (finale) finale.classList.add("show");
  }

  // 开场动画驱动树点亮（生长），结束后 app.growth 保持 1
  if (!introDone) {
    updateIntro(dt);
  } else if (app.growth < 1) {
    const speed = DEBUG_START ? 4 : 0.235;
    app.growth = Math.min(1, app.growth + dt * speed);
  }
  if (app.growth >= 1 && !verseShown) {
    verseShown = true;
    const verse = document.getElementById("verse");
    if (verse) verse.classList.add("on");
  }

  pointer.x += (pointer.tx - pointer.x) * 0.05;
  pointer.y += (pointer.ty - pointer.y) * 0.05;

  updateOrbit(dt);
  if (!introDone) {
    updateIntroCamera(dt);
  } else {
    updateCamera(dt);
  }
  updateTransforms(dt);
  updatePhotos(dt);
  updateCaption(dt);
  updateSnow(dt);

  if (starField) starField.rotation.y += dt * 0.004;

  composer.render();
}

function bindUI() {
  const cue = $("giftCue");
  if (cue) cue.addEventListener("click", enterGift);
  $("closeShot").addEventListener("click", () => $("shotModal").classList.add("hidden"));
  $("saveBtn").addEventListener("click", takeShot);
  $("shareBtn").addEventListener("click", sharePage);
  $("soundBtn").addEventListener("click", () => {
    if (music.playing) { music.stop(); $("soundBtn").classList.add("off"); }
    else { music.start(); $("soundBtn").classList.remove("off"); }
  });
  $("camBtn").addEventListener("click", startGestures);
  window.addEventListener("keydown", event => {
    if (event.key === "d" || event.key === "D") {
      debugEnabled = !debugEnabled;
      setDebug(gestureDebug);
    }
  });
}

function coverTexture(texture, targetAspect) {
  const image = texture.image;
  if (!image || !image.width || !image.height) return;
  const aspect = image.width / image.height;
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  if (aspect > targetAspect) {
    texture.repeat.x = targetAspect / aspect;
    texture.offset.x = (1 - texture.repeat.x) / 2;
  } else {
    texture.repeat.y = aspect / targetAspect;
    texture.offset.y = (1 - texture.repeat.y) / 2;
  }
}

function bindPointer() {
  const element = renderer.domElement;
  let down = null;
  let dragged = false;
  let lastX = 0, lastY = 0;
  const raycaster = new THREE.Raycaster();
  const pointerNDC = new THREE.Vector2();

  element.addEventListener("pointerdown", event => {
    if (!introDone || !event.isPrimary || event.button !== 0) return;
    down = { x: event.clientX, y: event.clientY, t: performance.now(), id: event.pointerId };
    dragged = false;
    lastX = event.clientX;
    lastY = event.clientY;
    element.setPointerCapture(event.pointerId);
  });

  element.addEventListener("pointermove", event => {
    pointer.tx = (event.clientX / window.innerWidth - 0.5) * 2;
    pointer.ty = (event.clientY / window.innerHeight - 0.5) * 2;
    if (down?.id !== event.pointerId || !introDone) return;
    if (Math.hypot(event.clientX - down.x, event.clientY - down.y) > 8) dragged = true;
    if (dragged && (app.mode === "galaxy" || app.mode === "gift")) {
      cameraOrbit.theta -= (event.clientX - lastX) * 0.006;
      cameraOrbit.phi = Math.min(1.55, Math.max(0.75, cameraOrbit.phi - (event.clientY - lastY) * 0.004));
      lastX = event.clientX;
      lastY = event.clientY;
    }
  });

  element.addEventListener("pointerup", event => {
    if (down?.id !== event.pointerId || !introDone) return;
    const elapsed = performance.now() - down.t;
    const dx = event.clientX - down.x;
    const dy = event.clientY - down.y;
    const wasDrag = dragged || Math.hypot(dx, dy) > 8;
    down = null;
    if (wasDrag) {
      if (app.mode === "focus" && Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        const total = photoSystem.cards.length;
        if (total > 1) focusPhoto((app.focusIndex + Math.sign(dx) + total) % total);
      }
      return;
    }
    if (elapsed > 700) return;
    pointerNDC.set(
      (event.clientX / window.innerWidth) * 2 - 1,
      -(event.clientY / window.innerHeight) * 2 + 1
    );
    raycaster.setFromCamera(pointerNDC, camera);
    // 礼物盒：点中盒子就开箱，点空白不做任何事（绝不能退回树，那会让盒子凭空消失）
    if (app.mode === "gift") {
      if (raycaster.ray.intersectsBox(BOX_BOUNDS)) openGift();
      return;
    }
    const hits = app.mode === "tree" ? [] : raycaster.intersectObjects(photoSystem.hitMeshes, false);
    if (hits.length) {
      const index = hits[0].object.userData.index;
      if (app.mode === "focus") { clearFocus(); return; }
      if (app.mode === "tree") {
        setMode("galaxy");
        setTimeout(() => focusPhoto(index), 850);
      } else {
        focusPhoto(index);
      }
      return;
    }
    if (app.mode === "focus") clearFocus();
    else if (app.mode === "tree") setMode("galaxy");
    else setMode("tree");
  });

  const cancelPointer = event => {
    if (down?.id === event.pointerId) down = null;
  };
  element.addEventListener("pointercancel", cancelPointer);
  element.addEventListener("lostpointercapture", cancelPointer);
}

function takeShot() {
  composer.render();
  const source = renderer.domElement;
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(source, 0, 0);
  const w = canvas.width;
  const h = canvas.height;
  const topShade = ctx.createLinearGradient(0, 0, 0, h * 0.26);
  topShade.addColorStop(0, "rgba(3,2,5,0.62)");
  topShade.addColorStop(1, "rgba(3,2,5,0)");
  ctx.fillStyle = topShade;
  ctx.fillRect(0, 0, w, h * 0.26);
  const bottomShade = ctx.createLinearGradient(0, h * 0.78, 0, h);
  bottomShade.addColorStop(0, "rgba(3,2,5,0)");
  bottomShade.addColorStop(1, "rgba(3,2,5,0.9)");
  ctx.fillStyle = bottomShade;
  ctx.fillRect(0, h * 0.78, w, h * 0.22);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const titleSize = Math.max(18, Math.round(w * 0.04));
  ctx.fillStyle = "#f4d089";
  ctx.font = "400 " + titleSize + 'px Georgia, "Times New Roman", serif';
  if ("letterSpacing" in ctx) ctx.letterSpacing = Math.round(titleSize * 0.22) + "px";
  ctx.fillText("MERRY CHRISTMAS", w / 2, h * 0.075);
  if ("letterSpacing" in ctx) ctx.letterSpacing = "0px";
  const parts = [];
  if (GIFT.to) parts.push("给 " + GIFT.to);
  if (GIFT.date) parts.push(GIFT.date);
  if (parts.length || GIFT.from) {
    const bandW = w * 0.62;
    const bandH = h * 0.085;
    const bandX = (w - bandW) / 2;
    const bandY = h * 0.855;
    ctx.fillStyle = "rgba(3,2,5,0.55)";
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(bandX, bandY, bandW, bandH, bandH * 0.24);
    else ctx.rect(bandX, bandY, bandW, bandH);
    ctx.fill();
    ctx.strokeStyle = "rgba(244,208,137,0.18)";
    ctx.lineWidth = Math.max(1, w * 0.001);
    ctx.stroke();
    if (parts.length && GIFT.from) {
      ctx.font = "400 " + Math.round(titleSize * 0.44) + 'px "Songti SC", "STSong", serif';
      ctx.fillStyle = "rgba(247,241,227,0.85)";
      ctx.fillText(parts.join(" · "), w / 2, bandY + bandH * 0.34);
      ctx.font = "400 " + Math.round(titleSize * 0.38) + 'px "Songti SC", "STSong", serif';
      ctx.fillStyle = "rgba(244,208,137,0.75)";
      ctx.fillText("—— " + GIFT.from, w / 2, bandY + bandH * 0.68);
    } else if (parts.length) {
      ctx.font = "400 " + Math.round(titleSize * 0.44) + 'px "Songti SC", "STSong", serif';
      ctx.fillStyle = "rgba(247,241,227,0.85)";
      ctx.fillText(parts.join(" · "), w / 2, bandY + bandH * 0.5);
    } else {
      ctx.font = "400 " + Math.round(titleSize * 0.38) + 'px "Songti SC", "STSong", serif';
      ctx.fillStyle = "rgba(244,208,137,0.75)";
      ctx.fillText("—— " + GIFT.from, w / 2, bandY + bandH * 0.5);
    }
  }
  ctx.font = "400 " + Math.max(8, Math.round(w * 0.012)) + "px Georgia, serif";
  ctx.fillStyle = "rgba(247,241,227,0.38)";
  ctx.fillText(GIFT.date || "2026.12.25", w / 2, h * 0.975);
  ctx.strokeStyle = "rgba(244,208,137,0.28)";
  ctx.lineWidth = Math.max(1, w * 0.0015);
  ctx.strokeRect(w * 0.02, h * 0.02, w * 0.96, h * 0.96);
  $("shotImg").src = canvas.toDataURL("image/png");
  $("shotModal").classList.remove("hidden");
}

async function sharePage() {
  const canonical = PARAMS.id && !PARAMS.preview
    ? location.origin + location.pathname + "?g=" + encodeURIComponent(PARAMS.id) + (PARAMS.mock ? "&mock=1" : "")
    : location.href;
  const payload = {
    title: GIFT.to ? GIFT.to + "，有一棵圣诞树等你拆开" : "有一棵圣诞树等你拆开",
    text: "张开手掌，让圣诞树散开。",
    url: canonical
  };
  if (navigator.share) {
    try { await navigator.share(payload); return; } catch (error) { if (error && error.name === "AbortError") return; }
  }
  try {
    await navigator.clipboard.writeText(canonical);
    toast("链接已复制");
  } catch (error) {
    toast("复制失败，请手动复制地址栏链接");
  }
}

class MusicBox {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.bellTimer = 0;
    this.playing = false;
  }
  ensure() {
    if (this.ctx) {
      if (this.ctx.state === "suspended") this.ctx.resume();
      return;
    }
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return;
    const ctx = new Ctor();
    const master = ctx.createGain();
    master.gain.value = 0;
    master.connect(ctx.destination);
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 760;
    filter.connect(master);
    [146.83, 220.0, 293.66, 369.99].forEach((freq, index) => {
      const osc = ctx.createOscillator();
      osc.type = index % 2 ? "sine" : "triangle";
      osc.frequency.value = freq;
      osc.detune.value = index * 4 - 6;
      const gain = ctx.createGain();
      gain.gain.value = 0.05 / (1 + index * 0.35);
      osc.connect(gain).connect(filter);
      osc.start();
    });
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.05;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 240;
    lfo.connect(lfoGain).connect(filter.frequency);
    lfo.start();
    this.ctx = ctx;
    this.master = master;
  }
  start() {
    this.ensure();
    if (!this.ctx) return;
    this.playing = true;
    this.master.gain.cancelScheduledValues(this.ctx.currentTime);
    this.master.gain.setTargetAtTime(0.15, this.ctx.currentTime, 1.2);
    this.scheduleBell();
  }
  stop() {
    if (!this.ctx) return;
    this.playing = false;
    this.master.gain.setTargetAtTime(0, this.ctx.currentTime, 0.4);
    clearTimeout(this.bellTimer);
  }
  scheduleBell() {
    clearTimeout(this.bellTimer);
    if (!this.playing) return;
    this.bellTimer = setTimeout(() => {
      if (!this.playing) return;
      this.bell();
      this.scheduleBell();
    }, 2100 + Math.random() * 3200);
  }
  bell() {
    const notes = [587.33, 659.25, 739.99, 880.0, 987.77, 1174.66];
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.value = notes[Math.floor(Math.random() * notes.length)];
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.085, now + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 3.0);
    osc.connect(gain).connect(this.master);
    osc.start(now);
    osc.stop(now + 3.2);
  }
}

const music = new MusicBox();

let camStream = null;
let handsInstance = null;
let gestureFrame = 0;
let handsBusy = false;

async function loadScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[data-src="${src}"]`);
    if (existing) { resolve(); return; }
    const script = document.createElement("script");
    script.src = src;
    script.crossOrigin = "anonymous";
    script.dataset.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error("load failed"));
    document.head.appendChild(script);
  });
}

async function startGestures() {
  const button = $("camBtn");
  const state = $("camState");
  if (camStream) {
    stopGestures();
    button.classList.remove("on");
    button.textContent = "启用摄像头手势";
    state.textContent = "";
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    state.textContent = "此浏览器不支持摄像头";
    return;
  }
  if (!window.isSecureContext) {
    state.textContent = "摄像头需要 HTTPS，本机预览请用 localhost";
    return;
  }
  state.textContent = "正在请求摄像头…";
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: LOW_POWER ? 320 : 640 }, height: { ideal: LOW_POWER ? 240 : 480 } },
      audio: false
    });
    music.ensure();
  } catch (error) {
    state.textContent = "摄像头被拒绝，可点击/拖拽体验";
    return;
  }
  button.classList.add("on");
  button.textContent = "关闭手势";
  state.textContent = "手势已开启";
  updateHint();
  const video = document.createElement("video");
  video.playsInline = true;
  video.muted = true;
  video.autoplay = true;
  video.srcObject = camStream;
  video.style.display = "none";
  document.body.appendChild(video);
  video.play().catch(() => {});
  let retries = 0;
  while ((video.videoWidth === 0 || video.videoHeight === 0) && retries < 40) {
    await new Promise(resolve => setTimeout(resolve, 100));
    retries++;
  }
  if (!video.videoWidth) {
    state.textContent = "摄像头未就绪";
    stopGestures();
    button.classList.remove("on");
    button.textContent = "启用摄像头手势";
    return;
  }
  const sources = [
    "https://fastly.jsdelivr.net/npm/@mediapipe/hands/hands.js",
    "https://cdn.jsdelivr.net/npm/@mediapipe/hands/hands.js",
    "https://unpkg.com/@mediapipe/hands/hands.js"
  ];
  let loaded = false;
  let base = "https://cdn.jsdelivr.net/npm/@mediapipe/hands";
  for (const src of sources) {
    try {
      await loadScript(src);
      loaded = true;
      base = src.replace(/\/hands\.js$/, "");
      break;
    } catch (error) {}
  }
  if (!loaded || !window.Hands) {
    state.textContent = "手势库加载失败，可点击/拖拽体验";
    stopGestures();
    button.classList.remove("on");
    button.textContent = "启用摄像头手势";
    return;
  }
  const hands = new window.Hands({ locateFile: file => `${base}/${file}` });
  hands.setOptions({
    maxNumHands: 1,
    modelComplexity: 1,
    minDetectionConfidence: 0.6,
    minTrackingConfidence: 0.5
  });
  let gestureState = "closed";
  hands.onResults(results => {
    const marks = results.multiHandLandmarks;
    if (!marks || !marks.length) {
      hand.active = false;
      setDebug("—");
      state.textContent = "手势已开启 · 把手放进画面";
      return;
    }
    const lm = marks[0];
    const wrist = lm[0];
    const middle = lm[9];
    const handSize = Math.hypot(middle.x - wrist.x, middle.y - wrist.y);
    const tips = [lm[8], lm[12], lm[16], lm[20]];
    const avgTip = tips.reduce((sum, tip) => sum + Math.hypot(tip.x - wrist.x, tip.y - wrist.y), 0) / tips.length;
    const extension = avgTip / (handSize || 1);
    const pinch = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / (handSize || 1);
    setDebug("size " + handSize.toFixed(3) + " · ext " + extension.toFixed(2) + " · pinch " + pinch.toFixed(2));
    if (handSize < 0.02) {
      hand.active = false;
      state.textContent = "手势已开启 · 手离得太远";
      return;
    }
    hand.active = true;
    hand.x = 1 - middle.x;
    hand.y = middle.y;
    if (extension < 1.5) {
      if (gestureState !== "closed") {
        gestureState = "closed";
        if (app.mode === "focus") clearFocus();
        else if (app.mode !== "tree") setMode("tree");
      }
      state.textContent = "手势已开启 · 握拳";
    } else if (pinch < 0.35) {
      if (gestureState !== "pinch") {
        gestureState = "pinch";
        if (app.mode === "galaxy") {
          const total = photoSystem ? photoSystem.cards.length : COUNT.photos;
          focusPhoto(Math.floor(Math.random() * total));
        } else if (app.mode === "focus") {
          clearFocus();
        }
      }
      state.textContent = "手势已开启 · 捏合";
    } else if (extension > 1.7) {
      if (gestureState !== "open") {
        gestureState = "open";
        if (app.mode === "tree") setMode("galaxy");
      }
      state.textContent = "手势已开启 · 张开";
    } else {
      state.textContent = "手势已开启 · 保持";
    }
  });
  handsInstance = hands;
  const processFrame = async () => {
    if (!camStream || !handsInstance) return;
    if (!handsBusy && !paused && video.readyState >= 2) {
      handsBusy = true;
      try { await hands.send({ image: video }); } catch (error) {}
      handsBusy = false;
    }
    gestureFrame = requestAnimationFrame(processFrame);
  };
  processFrame();
}

function stopGestures() {
  cancelAnimationFrame(gestureFrame);
  if (camStream) {
    camStream.getTracks().forEach(track => track.stop());
    camStream = null;
  }
  document.querySelectorAll("video").forEach(video => video.remove());
  handsInstance = null;
  hand.active = false;
  setDebug("—");
  updateHint();
}

await loadGift();
try { buildAll(); } catch (error) { const loader = document.getElementById('loader'); loader.querySelector('p').textContent = '浏览器不支持 WebGL，换一个浏览器试试'; console.error(error); }
updateHint();
setDebug("—");
if (DEMO && !QUERY.get("state") && QUERY.get("progress") === null && !QUERY.get("gift")) startDemo();
// 调试钩子：只在 ?debug=1 时挂出去，正常访问完全不存在
if (QUERY.get("debug") === "1") {
  window.__gift = { app, focusPhoto, enterGift, openGift, maybeShowCue, photoSystem, camera, BOX_BOUNDS,
    rag: new THREE.Raycaster(), getMode: () => app.mode,
    gift: () => ({ group: giftBoxGroup, points: particleSystem, needles: needleSystem, body: giftBody, lid: giftLid, ribbons: ribbonPieces }) };
}
