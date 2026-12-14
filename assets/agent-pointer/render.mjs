// 渲染 PCWork agent 指针与操作标记：8 张 32 位透明 PNG（直通 alpha，其中两张柔光层铺满覆盖层窗口）
// 和 2 个忙状态滚动动效 APNG。
// 造型参数集中在 AGENT / MARKER / GLOW 三组配置里，改完重跑：node render.mjs [输出目录]
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEG = Math.PI / 180;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const hex = (s) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16));
const mix = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];

export const C = {
  navy: hex('#0B1E44'),
  white: hex('#FFFFFF'),
  ice: hex('#DCE8FF'),
  frost: hex('#C9DBFF'),
  blueP: hex('#9BB4E8'),
  blueL: hex('#5B8DEF'),
  blue: hex('#2F7DE1'),
  deep: hex('#1E5FC4'),
  aqua: hex('#A9E6FF'),
  glow: hex('#7DB2FF'),
};

// ---------- 画布：预乘浮点 RGBA，按像素中心采样 ----------
export class Canvas {
  constructor(size) {
    this.size = size;
    this.data = new Float32Array(size * size * 4);
  }

  // sdf < 0 为形状内；color(x, y) 返回 [r, g, b, a]（0..255, 0..1）
  paint(sdf, color, mask) {
    const n = this.size;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        let cov = clamp(0.5 - sdf(px, py), 0, 1);
        if (cov <= 0) continue;
        if (mask) {
          cov *= mask(px, py);
          if (cov <= 0) continue;
        }
        const c = color(px, py);
        const sa = c[3] * cov;
        const i = (y * n + x) * 4;
        const k = 1 - sa;
        this.data[i] = (c[0] / 255) * sa + this.data[i] * k;
        this.data[i + 1] = (c[1] / 255) * sa + this.data[i + 1] * k;
        this.data[i + 2] = (c[2] / 255) * sa + this.data[i + 2] * k;
        this.data[i + 3] = sa + this.data[i + 3] * k;
      }
    }
  }

  // 软阴影：形状平移 (dx, dy) 后按 blur 半宽羽化
  shade(sdf, { dx = 0, dy = 0, blur = 8, alpha = 0.3, color = C.navy }, mask) {
    const n = this.size;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const px = x + 0.5;
        const py = y + 0.5;
        let a = alpha * (1 - smoothstep(-blur, blur, sdf(px - dx, py - dy)));
        if (mask) a *= mask(px, py);
        if (a <= 0) continue;
        const i = (y * n + x) * 4;
        const k = 1 - a;
        this.data[i] = (color[0] / 255) * a + this.data[i] * k;
        this.data[i + 1] = (color[1] / 255) * a + this.data[i + 1] * k;
        this.data[i + 2] = (color[2] / 255) * a + this.data[i + 2] * k;
        this.data[i + 3] = a + this.data[i + 3] * k;
      }
    }
  }

  // 柔光：t = r / radius，alpha 从光心的峰值按 (1 - t²)² 衰减，radius 处恰好归零。
  // 不用 shade 的边界羽化：那把 alpha 在半径一半以内都算峰值，画出来是一枚实心盘
  glow(cx, cy, radius, color, alpha) {
    const n = this.size;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const t = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / radius;
        if (t >= 1) continue;
        const a = alpha * (1 - t * t) ** 2;
        if (a <= 0) continue;
        const i = (y * n + x) * 4;
        const k = 1 - a;
        this.data[i] = (color[0] / 255) * a + this.data[i] * k;
        this.data[i + 1] = (color[1] / 255) * a + this.data[i + 1] * k;
        this.data[i + 2] = (color[2] / 255) * a + this.data[i + 2] * k;
        this.data[i + 3] = a + this.data[i + 3] * k;
      }
    }
  }

  // 预乘 → 直通 8 位；边缘 8px 渐隐到 0，透明像素向外扩色以免缩放时出暗边
  toRgba8(edgeFade = 8) {
    const n = this.size;
    const out = new Uint8Array(n * n * 4);
    const known = new Uint8Array(n * n);
    const acc = new Float32Array(n * n * 3);
    const cnt = new Uint16Array(n * n);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const p = y * n + x;
        const i = p * 4;
        const fade = smoothstep(0, edgeFade, Math.min(x, y, n - 1 - x, n - 1 - y));
        const a = this.data[i + 3] * fade;
        if (a < 0.5 / 255) continue;
        out[i] = Math.round(clamp(this.data[i] / this.data[i + 3], 0, 1) * 255);
        out[i + 1] = Math.round(clamp(this.data[i + 1] / this.data[i + 3], 0, 1) * 255);
        out[i + 2] = Math.round(clamp(this.data[i + 2] / this.data[i + 3], 0, 1) * 255);
        out[i + 3] = Math.round(a * 255);
        known[p] = 1;
      }
    }
    for (let pass = 0; pass < 32; pass++) {
      let added = 0;
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const p = y * n + x;
          if (known[p]) continue;
          for (let oy = -1; oy <= 1; oy++) {
            for (let ox = -1; ox <= 1; ox++) {
              const q = (y + oy) * n + (x + ox);
              if (x + ox < 0 || y + oy < 0 || x + ox >= n || y + oy >= n || !known[q]) continue;
              acc[p * 3] += out[q * 4];
              acc[p * 3 + 1] += out[q * 4 + 1];
              acc[p * 3 + 2] += out[q * 4 + 2];
              cnt[p]++;
            }
          }
          if (cnt[p]) added++;
        }
      }
      if (!added) break;
      for (let p = 0; p < n * n; p++) {
        if (known[p] || !cnt[p]) continue;
        out[p * 4] = Math.round(acc[p * 3] / cnt[p]);
        out[p * 4 + 1] = Math.round(acc[p * 3 + 1] / cnt[p]);
        out[p * 4 + 2] = Math.round(acc[p * 3 + 2] / cnt[p]);
        known[p] = 1;
      }
    }
    for (let p = 0; p < n * n; p++) {
      if (known[p]) continue;
      out[p * 4] = C.navy[0];
      out[p * 4 + 1] = C.navy[1];
      out[p * 4 + 2] = C.navy[2];
    }
    return out;
  }
}

// ---------- 几何 ----------
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const mul = (a, k) => [a[0] * k, a[1] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const unit = (a) => mul(a, 1 / Math.hypot(a[0], a[1]));

export function sdPolygon(pts, x, y) {
  let d = Infinity;
  let s = 1;
  const n = pts.length;
  for (let i = 0, j = n - 1; i < n; j = i, i++) {
    const ex = pts[j][0] - pts[i][0];
    const ey = pts[j][1] - pts[i][1];
    const wx = x - pts[i][0];
    const wy = y - pts[i][1];
    const t = clamp((wx * ex + wy * ey) / (ex * ex + ey * ey), 0, 1);
    const bx = wx - ex * t;
    const by = wy - ey * t;
    d = Math.min(d, bx * bx + by * by);
    const c1 = y >= pts[i][1];
    const c2 = y < pts[j][1];
    const c3 = ex * wy > ey * wx;
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) s = -s;
  }
  return s * Math.sqrt(d);
}

function signedArea(pts) {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

// 斜接内缩：每条边向内平移 k，相邻边交点为新顶点
export function insetPolygon(pts, k) {
  const n = pts.length;
  const sgn = signedArea(pts) > 0 ? 1 : -1;
  const inward = (e) => [-e[1] * sgn, e[0] * sgn];
  return pts.map((c, i) => {
    const e1 = unit(sub(c, pts[(i + n - 1) % n]));
    const e2 = unit(sub(pts[(i + 1) % n], c));
    const n1 = inward(e1);
    const n2 = inward(e2);
    const m = k / (1 + dot(n1, n2));
    return [c[0] + (n1[0] + n2[0]) * m, c[1] + (n1[1] + n2[1]) * m];
  });
}

// 圆环带：内缘 ri、外缘 ro
export function ringBand(cx, cy, ri, ro) {
  return (x, y) => {
    const r = Math.hypot(x - cx, y - cy);
    return Math.max(r - ro, ri - r);
  };
}

// 扫光强度：deg 是落后亮头的角度，亮头沿顺时针方向在前。
// 头前 edge 度内收到 0，亮核保持 core 度，之后在 tail 度内按幂次衰减
function sweep(deg, { edge, core, tail, power }) {
  if (deg < edge) return smoothstep(0, edge, deg);
  if (deg < edge + core) return 1;
  if (deg >= tail) return 0;
  return (1 - (deg - edge - core) / (tail - edge - core)) ** power;
}

// 扫光环：蓝色玻璃底，亮头沿环顺时针走，尾部拖在后面
function paintSweepRing(c, cx, cy, ri, ro, headDeg, spec) {
  const body = ringBand(cx, cy, ri, ro);
  const u = (x, y) => clamp((Math.hypot(x - cx, y - cy) - ri) / (ro - ri), 0, 1);
  const behind = (x, y) => (((headDeg - Math.atan2(y - cy, x - cx) / DEG) % 360) + 360) % 360;
  c.paint(body, (x, y) => {
    const k = sweep(behind(x, y), spec);
    const rgb = k > 0.6 ? mix(C.aqua, C.white, (k - 0.6) / 0.4) : mix(C.blue, C.aqua, k / 0.6);
    return [...rgb, lerp(spec.trackAlpha, 1, k ** 0.8)];
  });
  // 管状体积：内缘提亮、外缘压暗，中线一道柔光
  c.paint(body, (x, y) => [255, 255, 255, 0.2 * (1 - smoothstep(0, 0.5, u(x, y)))]);
  c.paint(body, (x, y) => [...C.navy, 0.18 * smoothstep(0.55, 1, u(x, y))]);
  c.paint(body, (x, y) => [255, 255, 255, 0.24 * Math.exp(-(((u(x, y) - 0.42) / 0.2) ** 2))]);
}

// 箭头形体：poly = [A 尖端, L 左翼尖, N 缺口, R 右翼尖]。
// 填充多边形 = poly 内缩 band；外轮廓 = 填充多边形外扩 band（翼尖圆角半径正好是 band，
// 白边与描边在翼尖处保持等宽）；尖端三层都保持锐利，尖端像素就是热点。
export function makeDelta(poly, band, filletR) {
  const [A, L, N, R] = poly;
  const sgn = signedArea(poly) > 0 ? 1 : -1;
  const inward = (e) => [-e[1] * sgn, e[0] * sgn];
  const eL = unit(sub(L, A));
  const eR = unit(sub(R, A));
  // 尖端角平分线指向形体内部；sinHalf 是尖端半角的正弦
  const bis = unit(add(eL, eR));
  const sinHalf = Math.sqrt((1 - dot(eL, eR)) / 2);
  const F = insetPolygon(poly, band);

  // 缺口圆角：各层同心，圆心在缺口外侧
  const e1 = unit(sub(N, L));
  const e2 = unit(sub(R, N));
  const n1 = inward(e1);
  const n2 = inward(e2);
  const b = unit(add(mul(n1, -1), mul(n2, -1)));
  const sinHalfPsi = Math.sqrt((1 - dot(mul(e1, -1), e2)) / 2);
  const cf = add(N, mul(b, filletR / sinHalfPsi));

  const tip = (k) => {
    const p = add(A, mul(bis, k / sinHalf));
    return [p, add(p, mul(eL, 44)), add(p, mul(eR, 44))];
  };
  // k：从外轮廓向内收的距离（0 = 外轮廓，band = 填充）
  const layer = (k) => {
    // 缺口圆角各层同心：越往里半径越大
    const rr = filletR + k;
    const Nk = add(N, mul(b, -k / sinHalfPsi));
    const tri = tip(k);
    return (x, y) => {
      let d = Math.min(sdPolygon(F, x, y) - (band - k), sdPolygon(tri, x, y));
      const qx = x - Nk[0];
      const qy = y - Nk[1];
      const chord = (x - cf[0]) * b[0] + (y - cf[1]) * b[1] + rr;
      if (chord <= 0) {
        const patch = Math.max(qx * n1[0] + qy * n1[1], qx * n2[0] + qy * n2[1], rr - Math.hypot(x - cf[0], y - cf[1]));
        d = Math.min(d, patch);
      }
      return d;
    };
  };
  const ridge = unit(sub(N, A));
  const fill = layer(band);
  const side = (x, y) => ridge[0] * (y - A[1]) - ridge[1] * (x - A[0]);
  return {
    outline: layer(0),
    rim: layer(band / 2),
    fill,
    left: (x, y) => Math.max(fill(x, y), -side(x, y)),
    right: (x, y) => Math.max(fill(x, y), side(x, y)),
    notchDir: b,
    notch: N,
    notchHalfSin: sinHalfPsi,
  };
}

// ---------- 造型 ----------
const HOT = [64, 64];
const EDGE_DEG = 40; // 右侧边相对水平的下倾角，尖端夹角 = 90 - EDGE_DEG

function deltaPoly(scale, notchDepth) {
  const L = [HOT[0], HOT[1] + 150 * scale];
  const R = [HOT[0] + 160 * scale * Math.cos(EDGE_DEG * DEG), HOT[1] + 160 * scale * Math.sin(EDGE_DEG * DEG)];
  const M = [(L[0] + R[0]) / 2, (L[1] + R[1]) / 2];
  const toA = unit(sub(HOT, M));
  return [HOT, L, add(M, mul(toA, notchDepth)), R];
}

// 沿右翼边方向（从尖端指向 R）的归一化进度
const along = (x, y) => clamp(((x - HOT[0]) * Math.cos(EDGE_DEG * DEG) + (y - HOT[1]) * Math.sin(EDGE_DEG * DEG)) / 120, 0, 1);
const down = (y) => clamp((y - HOT[1]) / 128, 0, 1);
// 斜向高光带：玻璃反光
const sheen = (x, y, from, to, peak) => {
  const s = x - HOT[0] + (y - HOT[1]);
  return peak * smoothstep(from, from + 12, s) * (1 - smoothstep(to - 12, to, s));
};

// 忙状态挂在缺口下的扫光环：环不断开，亮头沿环滚动；turn 是首帧亮头从正上方顺时针转过的角度
const SPINNER = { inner: 16, outer: 28.5, rim: 4, outline: 3.5, turn: 40, edge: 12, core: 14, tail: 240, power: 2.2, trackAlpha: 0.85 };

export const AGENT = {
  idle: {
    poly: deltaPoly(1, 42),
    band: 10,
    fillet: 7,
    left: (x, y) => [...mix(C.white, C.frost, down(y)), lerp(0.95, 0.88, down(y))],
    right: (x, y) => [...mix(C.blueL, C.blue, along(x, y)), lerp(0.93, 0.88, along(x, y))],
    gloss: (x, y) => [255, 255, 255, sheen(x, y, 30, 70, 0.3)],
    edgeLight: 0.42,
  },
  drag: {
    poly: deltaPoly(0.86, 6),
    band: 12,
    fillet: 8,
    left: (x, y) => [...mix(C.blueL, [72, 138, 238], down(y)), 1],
    right: (x, y) => [...mix(C.blue, C.deep, along(x, y)), 1],
    gloss: (x, y) => [255, 255, 255, sheen(x, y, 22, 56, 0.3)],
    edgeLight: 0.5,
  },
  busy: {
    poly: deltaPoly(1, 42),
    band: 10,
    fillet: 7,
    left: (x, y) => [...mix(C.white, C.ice, down(y)), lerp(0.86, 0.74, down(y))],
    right: (x, y) => [...mix(C.blueP, C.blueL, along(x, y)), lerp(0.66, 0.58, along(x, y))],
    gloss: (x, y) => [255, 255, 255, sheen(x, y, 30, 70, 0.22)],
    edgeLight: 0.36,
    spinner: true,
  },
};

export function renderAgent(state, phase = 0) {
  const spec = AGENT[state];
  const c = new Canvas(256);
  const d = makeDelta(spec.poly, spec.band, spec.fillet);
  const shadow = { dx: 0, dy: 5, blur: 7, alpha: 0.3 };
  // 阴影不越过左缘和尖端，尖端像素的 alpha 才能保持干净
  const tipMask = (x, y) => smoothstep(HOT[0], HOT[0] + 8, x) * smoothstep(0, 14, x - HOT[0] + (y - HOT[1]));

  let spin = null;
  if (spec.spinner) {
    const reach = SPINNER.outer + SPINNER.rim + SPINNER.outline;
    // 挂在缺口下方：到两侧翼边的距离都留出 5px
    const ctr = add(d.notch, mul(d.notchDir, reach / d.notchHalfSin + 5));
    spin = { ctr, reach };
  }

  c.shade(d.outline, shadow, tipMask);
  if (spin) c.shade(ringBand(spin.ctr[0], spin.ctr[1], SPINNER.inner - SPINNER.rim - SPINNER.outline, spin.reach), shadow);
  c.paint(d.outline, () => [...C.navy, 1]);
  c.paint(d.rim, () => [...C.white, 1]);
  // 先铺满右翼色，再叠左翼，棱线处两色直接相接
  c.paint(d.fill, spec.right);
  c.paint(d.left, spec.left);
  c.paint(d.fill, spec.gloss);
  // 沿右翼边内侧的受光柔光，带出玻璃厚度
  c.paint(d.fill, (x, y) => {
    const below = (y - HOT[1]) * Math.cos(EDGE_DEG * DEG) - (x - HOT[0]) * Math.sin(EDGE_DEG * DEG);
    return [255, 255, 255, spec.edgeLight * (1 - smoothstep(1, 9, below))];
  });
  if (spin) {
    const [sx, sy] = spin.ctr;
    c.paint(ringBand(sx, sy, SPINNER.inner - SPINNER.rim - SPINNER.outline, spin.reach), () => [...C.navy, 1]);
    c.paint(ringBand(sx, sy, SPINNER.inner - SPINNER.rim, SPINNER.outer + SPINNER.rim), () => [...C.white, 1]);
    paintSweepRing(c, sx, sy, SPINNER.inner, SPINNER.outer, SPINNER.turn + phase - 90, SPINNER);
  }
  return { rgba: c.toRgba8(), size: 256, hotspot: HOT, band: spin && { cx: spin.ctr[0], cy: spin.ctr[1], ri: SPINNER.inner, ro: SPINNER.outer } };
}

const CENTER = 192;
// marker 取 Aero 玻璃环的样式：上亮下深的蓝色玻璃、弯月高光、底部反光、外发光。
// 忙状态换成不断开的扫光环，内缘比 idle 往里加粗 3px
export const MARKER = {
  idle: { inner: 120, outer: 136, rim: 5, outline: 4 },
  drag: { inner: 115, outer: 135, rim: 6, outline: 5 },
  busy: { inner: 117, outer: 136, rim: 5, outline: 4, glow: 0.34, sweep: { turn: 30, edge: 4, core: 10, tail: 250, power: 2.4, trackAlpha: 0.88 } },
};

// idle 的外发光单独成层：本体图不再烤进去，光晕图与本体图叠起来与拆之前一致
const MARKER_GLOW = { blur: 12, alpha: 0.34, spread: 6 };

export function renderMarker(state, phase = 0) {
  const spec = MARKER[state];
  const c = new Canvas(384);
  const mid = (spec.inner + spec.outer) / 2;
  const edgeIn = spec.inner - spec.rim - spec.outline;
  const edgeOut = spec.outer + spec.rim + spec.outline;
  const outline = ringBand(CENTER, CENTER, edgeIn, edgeOut);
  const rim = ringBand(CENTER, CENTER, spec.inner - spec.rim, spec.outer + spec.rim);
  const body = ringBand(CENTER, CENTER, spec.inner, spec.outer);
  // v：自上而下 0..1；u：从环体内缘到外缘 0..1
  const v = (x, y) => clamp((y - (CENTER - mid)) / (2 * mid), 0, 1);
  const u = (x, y) => clamp((Math.hypot(x - CENTER, y - CENTER) - spec.inner) / (spec.outer - spec.inner), 0, 1);
  // 弯月高光：贴着上缘外侧的一道亮面，沿环向两端收尖
  const crescent = (x, y, w0, reach, peak) => {
    const theta = Math.abs(Math.atan2(x - CENTER, CENTER - y)) / DEG;
    if (theta >= reach) return 0;
    const k = 1 - (theta / reach) ** 2;
    const inner = 1 - w0 * k;
    return peak * smoothstep(inner - 0.07, inner + 0.07, u(x, y)) * lerp(1, 0.6, 1 - k);
  };
  const glass = (x, y) => {
    const t = v(x, y);
    const rgb = t < 0.45 ? mix(C.blueL, C.blue, t / 0.45) : mix(C.blue, C.deep, (t - 0.45) / 0.55);
    return [...rgb, lerp(0.92, 0.86, t)];
  };
  const looks = {
    idle: glass,
    // 按下：玻璃压进表面，整体换成更深的蓝
    drag: (x, y) => {
      const t = v(x, y);
      return [...(t < 0.5 ? mix(C.blueL, C.blue, t / 0.5) : mix(C.blue, C.deep, (t - 0.5) / 0.5)), 1];
    },
  };

  // 阴影和发光都同心：整张图绕中心旋转时只有亮头在走。阴影不进入中心半径 100 以内
  const holeMask = (x, y) => smoothstep(100, 108, Math.hypot(x - CENTER, y - CENTER));
  if (spec.glow) c.shade(ringBand(CENTER, CENTER, edgeIn + 6, edgeOut + 6), { blur: 12, alpha: spec.glow, color: C.glow });
  c.shade(outline, spec.sweep ? { blur: 8, alpha: 0.26 } : { dx: 0, dy: 4, blur: 8, alpha: 0.26 }, holeMask);
  c.paint(outline, () => [...C.navy, 1]);
  c.paint(rim, () => [...C.white, 1]);
  if (spec.sweep) {
    paintSweepRing(c, CENTER, CENTER, spec.inner, spec.outer, spec.sweep.turn + phase - 90, spec.sweep);
    return { rgba: c.toRgba8(), size: 384, hotspot: [CENTER, CENTER], band: { cx: CENTER, cy: CENTER, ri: spec.inner, ro: spec.outer } };
  }
  c.paint(body, looks[state]);
  // 管状体积：内缘提亮、外缘压暗
  c.paint(body, (x, y) => [255, 255, 255, 0.2 * (1 - smoothstep(0, 0.5, u(x, y)))]);
  c.paint(body, (x, y) => [...C.navy, 0.18 * smoothstep(0.55, 1, u(x, y))]);
  // 沿中线的柔光，上半圈更亮
  c.paint(body, (x, y) => [255, 255, 255, 0.26 * lerp(1, 0.4, v(x, y)) * Math.exp(-(((u(x, y) - 0.42) / 0.2) ** 2))]);
  // 底部内缘的反光
  c.paint(body, (x, y) => [...C.aqua, 0.5 * smoothstep(0.55, 1, v(x, y)) * (1 - smoothstep(0.15, 0.6, u(x, y)))]);
  c.paint(body, (x, y) => [255, 255, 255, crescent(x, y, state === 'drag' ? 0.45 : 0.75, state === 'drag' ? 45 : 62, state === 'drag' ? 0.6 : 0.85)]);
  if (state === 'drag') {
    // 压住后上缘失去光泽，留一道内凹的暗部
    c.paint(body, (x, y) => [...C.navy, 0.22 * (1 - smoothstep(0, 0.4, v(x, y))) * smoothstep(0.3, 0.9, u(x, y))]);
  }
  return { rgba: c.toRgba8(), size: 384, hotspot: [CENTER, CENTER] };
}

// ---------- 柔光层 ----------
// 柔光与本体分开出图，运行时才能对光晕单独做呼吸缩放和按下收紧。
// 画布是整个覆盖层窗口，不是本体画布：agent 窗口 64 + 两侧各 40 = 144，光心在窗内 56；
// marker 窗口 128 + 80 = 208，光心在正中 104。光心落在热点上，缩放才不会把光拖偏。
const GLOW = {
  centre: { agent: 56 / 144, marker: 0.5 },
  // 峰值 0.32：(1 - t²)² 在 t = 0.5 处剩 0.56 倍、t = 0.8 处剩 0.13 倍，是柔光不是实心盘
  alpha: 0.32,
  color: mix(C.glow, C.blue, 0.35),
};

// 半径取光心到最近边界的距离，alpha 在该处归零，窗口四边与四角不会被切出硬边
function drawGlow(c, centre) {
  const cx = centre * c.size;
  const cy = centre * c.size;
  c.glow(cx, cy, Math.min(cx, cy, c.size - cx, c.size - cy), GLOW.color, GLOW.alpha);
}

export function renderAgentGlow() {
  const c = new Canvas(256);
  drawGlow(c, GLOW.centre.agent);
  return { rgba: c.toRgba8(), size: 256, hotspot: HOT };
}

export function renderMarkerGlow() {
  const c = new Canvas(384);
  drawGlow(c, GLOW.centre.marker);
  return { rgba: c.toRgba8(), size: 384, hotspot: [CENTER, CENTER] };
}

export const FILES = {
  'agent-idle.png': () => renderAgent('idle'),
  'agent-drag.png': () => renderAgent('drag'),
  'agent-busy.png': () => renderAgent('busy'),
  'agent-idle-glow.png': () => renderAgentGlow(),
  'marker-idle.png': () => renderMarker('idle'),
  'marker-drag.png': () => renderMarker('drag'),
  'marker-busy.png': () => renderMarker('busy'),
  'marker-idle-glow.png': () => renderMarkerGlow(),
};

// ---------- PNG 编码（8 位 RGBA，非隔行） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function ihdrChunk(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return chunk('IHDR', ihdr);
}

// 自适应滤波：每行在 5 种滤波里取绝对值和最小的一种
function filterScanlines(rgba, width, height) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    let best = null;
    let bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      const buf = Buffer.alloc(stride);
      let sum = 0;
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? row[i - 4] : 0;
        const b = y > 0 ? prev[i] : 0;
        const c = i >= 4 && y > 0 ? prev[i - 4] : 0;
        let v = row[i];
        if (f === 1) v -= a;
        else if (f === 2) v -= b;
        else if (f === 3) v -= (a + b) >> 1;
        else if (f === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v -= pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        buf[i] = v & 255;
        sum += buf[i] < 128 ? buf[i] : 256 - buf[i];
      }
      if (sum < bestSum) {
        bestSum = sum;
        best = { f, buf };
      }
    }
    raw[y * (stride + 1)] = best.f;
    best.buf.copy(raw, y * (stride + 1) + 1);
    prev = Buffer.from(row);
  }
  return raw;
}

export function encodePng(width, height, rgba) {
  return Buffer.concat([
    PNG_SIG,
    ihdrChunk(width, height),
    chunk('IDAT', deflateSync(filterScanlines(rgba, width, height), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// APNG：第 0 帧是默认图像，不支持 APNG 的解码器只看到它；之后的帧只写变化区域
export function encodeApng(width, height, frames, delayMs) {
  const parts = [PNG_SIG, ihdrChunk(width, height)];
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(frames.length, 0); // num_plays 留 0，循环播放
  parts.push(chunk('acTL', actl));
  let seq = 0;
  frames.forEach((f, i) => {
    const ctl = Buffer.alloc(26);
    ctl.writeUInt32BE(seq++, 0);
    ctl.writeUInt32BE(f.w, 4);
    ctl.writeUInt32BE(f.h, 8);
    ctl.writeUInt32BE(f.x, 12);
    ctl.writeUInt32BE(f.y, 16);
    ctl.writeUInt16BE(delayMs, 20);
    ctl.writeUInt16BE(1000, 22);
    ctl[25] = f.blend ?? 0; // 0 = SOURCE 覆盖，1 = OVER 叠在上一帧上
    parts.push(chunk('fcTL', ctl));
    const data = deflateSync(filterScanlines(f.rgba, f.w, f.h), { level: 9 });
    if (i === 0) {
      parts.push(chunk('IDAT', data));
    } else {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(seq++, 0);
      parts.push(chunk('fdAT', Buffer.concat([head, data])));
    }
  });
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// 动效帧只重画扫光环体：环体底下是不透明的白边，所以环体像素取合成后的颜色并整格盖上去，
// 其余保持透明，发光、阴影、描边和指针本体沿用上一帧
function bandPatch(rgba, size, { cx, cy, ri, ro }) {
  const x0 = Math.max(0, Math.floor(cx - ro - 1));
  const y0 = Math.max(0, Math.floor(cy - ro - 1));
  const x1 = Math.min(size - 1, Math.ceil(cx + ro + 1));
  const y1 = Math.min(size - 1, Math.ceil(cy + ro + 1));
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const r = Math.hypot(x0 + x + 0.5 - cx, y0 + y + 0.5 - cy);
      if (Math.max(r - ro, ri - r) >= 0.5) continue; // 与 paint 的覆盖率判定一致
      const s = ((y0 + y) * size + x0 + x) * 4;
      const d = (y * w + x) * 4;
      out[d] = rgba[s];
      out[d + 1] = rgba[s + 1];
      out[d + 2] = rgba[s + 2];
      out[d + 3] = 255;
    }
  }
  return { rgba: out, x: x0, y: y0, w, h, blend: 1 };
}

// 忙状态的滚动动效：18 帧一圈，每帧 60ms
const ANIM = { frames: 18, delayMs: 60 };
const ANIMS = { 'agent-busy.apng': renderAgent, 'marker-busy.apng': renderMarker };

export function renderAll(outDir) {
  mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const [name, make] of Object.entries(FILES)) {
    const { rgba, size } = make();
    const file = join(outDir, name);
    writeFileSync(file, encodePng(size, size, rgba));
    written.push(file);
  }
  for (const [name, make] of Object.entries(ANIMS)) {
    const frames = [];
    let size = 0;
    for (let k = 0; k < ANIM.frames; k++) {
      const { rgba, size: s, band } = make('busy', (k * 360) / ANIM.frames);
      size = s;
      frames.push(k === 0 ? { rgba, x: 0, y: 0, w: s, h: s } : bandPatch(rgba, s, band));
    }
    const file = join(outDir, name);
    writeFileSync(file, encodeApng(size, size, frames, ANIM.delayMs));
    written.push(file);
  }
  return written;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const outDir = process.argv[2] ?? dirname(fileURLToPath(import.meta.url));
  for (const file of renderAll(outDir)) console.log(file);
}
