import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { CATALOG_ITEMS, CHARACTERS, SCOPES, WEAPONS } from '../src/game/catalog.ts';

const SS = 512; // 2x supersampling buffer
const OUT = 256; // final output PNG size (256x256 RGBA)
const OUT_DIR = path.resolve(process.cwd(), 'public/assets/items');

type RGBA = [number, number, number, number];
type Pt = [number, number];

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

function hexToRgb(hex: string, alpha = 255): RGBA {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, alpha];
}

function mixRgb(a: RGBA, b: RGBA, t: number): RGBA {
  const k = Math.max(0, Math.min(1, t));
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
    Math.round(a[3] + (b[3] - a[3]) * k),
  ];
}

function lighten(c: RGBA, amt: number): RGBA {
  return mixRgb(c, [255, 255, 255, c[3]], amt);
}

function darken(c: RGBA, amt: number): RGBA {
  return mixRgb(c, [8, 12, 20, c[3]], amt);
}

function withAlpha(c: RGBA, a: number): RGBA {
  return [c[0], c[1], c[2], clamp255(a)];
}

class Canvas {
  data: Uint8Array;
  w = SS;
  h = SS;

  constructor() {
    this.data = new Uint8Array(SS * SS * 4);
  }

  blendPixel(x: number, y: number, col: RGBA) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const sa = col[3] / 255;
    if (sa <= 0.002) return;
    const idx = (y * this.w + x) * 4;
    const da = this.data[idx + 3] / 255;
    const outA = sa + da * (1 - sa);
    if (outA <= 0.0001) return;
    this.data[idx] = clamp255((col[0] * sa + this.data[idx] * da * (1 - sa)) / outA);
    this.data[idx + 1] = clamp255((col[1] * sa + this.data[idx + 1] * da * (1 - sa)) / outA);
    this.data[idx + 2] = clamp255((col[2] * sa + this.data[idx + 2] * da * (1 - sa)) / outA);
    this.data[idx + 3] = clamp255(outA * 255);
  }

  radialGlow(cx: number, cy: number, radius: number, col: RGBA, power = 1.6) {
    const x0 = Math.max(0, Math.floor(cx - radius));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + radius));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d >= radius) continue;
        const t = Math.pow(1 - d / radius, power);
        this.blendPixel(x, y, [col[0], col[1], col[2], Math.round(col[3] * t)]);
      }
    }
  }

  fillCircle(cx: number, cy: number, r: number, col: RGBA, gradTop?: RGBA) {
    this.fillEllipse(cx, cy, r, r, col, gradTop);
  }

  fillEllipse(cx: number, cy: number, rx: number, ry: number, col: RGBA, gradTop?: RGBA) {
    const x0 = Math.max(0, Math.floor(cx - rx - 2));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + rx + 2));
    const y0 = Math.max(0, Math.floor(cy - ry - 2));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + ry + 2));
    for (let y = y0; y <= y1; y++) {
      const ny = (y - cy) / ry;
      const gt = Math.max(0, Math.min(1, (ny + 1) * 0.5));
      const base = gradTop ? mixRgb(gradTop, col, gt) : col;
      for (let x = x0; x <= x1; x++) {
        const nx = (x - cx) / rx;
        const d = Math.hypot(nx, ny);
        if (d > 1.02) continue;
        const edge = Math.min(1, Math.max(0, (1 - d) * Math.min(rx, ry) * 0.85 + 0.5));
        this.blendPixel(x, y, [base[0], base[1], base[2], Math.round(base[3] * edge)]);
      }
    }
  }

  strokeCircle(cx: number, cy: number, r: number, thickness: number, col: RGBA) {
    const half = thickness * 0.5;
    const x0 = Math.max(0, Math.floor(cx - r - half - 2));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + r + half + 2));
    const y0 = Math.max(0, Math.floor(cy - r - half - 2));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + r + half + 2));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.abs(Math.hypot(x - cx, y - cy) - r);
        if (d > half + 1) continue;
        const a = Math.min(1, Math.max(0, half + 0.6 - d));
        this.blendPixel(x, y, [col[0], col[1], col[2], Math.round(col[3] * a)]);
      }
    }
  }

  fillRoundRect(x: number, y: number, w: number, h: number, r: number, col: RGBA, gradTop?: RGBA) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    const x0 = Math.max(0, Math.floor(x - 2));
    const x1 = Math.min(this.w - 1, Math.ceil(x + w + 2));
    const y0 = Math.max(0, Math.floor(y - 2));
    const y1 = Math.min(this.h - 1, Math.ceil(y + h + 2));
    const cx = x + w * 0.5;
    const cy = y + h * 0.5;
    const bx = w * 0.5 - rr;
    const by = h * 0.5 - rr;
    for (let py = y0; py <= y1; py++) {
      const gt = Math.max(0, Math.min(1, (py - y) / Math.max(1, h)));
      const base = gradTop ? mixRgb(gradTop, col, gt) : col;
      for (let px = x0; px <= x1; px++) {
        const qx = Math.abs(px - cx) - bx;
        const qy = Math.abs(py - cy) - by;
        const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rr;
        if (sdf > 1.2) continue;
        const cov = Math.min(1, Math.max(0, 0.65 - sdf));
        this.blendPixel(px, py, [base[0], base[1], base[2], Math.round(base[3] * cov)]);
      }
    }
  }

  fillCapsule(x1: number, y1: number, x2: number, y2: number, radius: number, col: RGBA) {
    const pad = radius + 2;
    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - pad));
    const maxX = Math.min(this.w - 1, Math.ceil(Math.max(x1, x2) + pad));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - pad));
    const maxY = Math.min(this.h - 1, Math.ceil(Math.max(y1, y2) + pad));
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy || 1;
    for (let py = minY; py <= maxY; py++) {
      for (let px = minX; px <= maxX; px++) {
        const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
        const d = Math.hypot(px - (x1 + dx * t), py - (y1 + dy * t)) - radius;
        if (d > 1.2) continue;
        const cov = Math.min(1, Math.max(0, 0.65 - d));
        this.blendPixel(px, py, [col[0], col[1], col[2], Math.round(col[3] * cov)]);
      }
    }
  }

  fillPoly(pts: Pt[], col: RGBA, gradTop?: RGBA) {
    if (pts.length < 3) return;
    let minX = SS,
      maxX = 0,
      minY = SS,
      maxY = 0;
    for (const [px, py] of pts) {
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
    }
    const y0 = Math.max(0, Math.floor(minY));
    const y1 = Math.min(this.h - 1, Math.ceil(maxY));
    const hSpan = Math.max(1, maxY - minY);

    for (let y = y0; y <= y1; y++) {
      const scanY = y + 0.5;
      const nodes: number[] = [];
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i];
        const [xj, yj] = pts[j];
        if ((yi <= scanY && yj > scanY) || (yj <= scanY && yi > scanY)) {
          nodes.push(xi + ((scanY - yi) / (yj - yi)) * (xj - xi));
        }
      }
      nodes.sort((a, b) => a - b);
      const gt = Math.max(0, Math.min(1, (y - minY) / hSpan));
      const base = gradTop ? mixRgb(gradTop, col, gt) : col;
      for (let i = 0; i < nodes.length - 1; i += 2) {
        const xStart = Math.max(0, Math.floor(nodes[i]));
        const xEnd = Math.min(this.w - 1, Math.ceil(nodes[i + 1]));
        for (let x = xStart; x <= xEnd; x++) {
          let cov = 1;
          if (x < nodes[i]) cov = Math.max(0, 1 - (nodes[i] - x));
          if (x > nodes[i + 1]) cov = Math.min(cov, Math.max(0, 1 - (x - nodes[i + 1])));
          if (cov > 0) {
            this.blendPixel(x, y, [base[0], base[1], base[2], Math.round(base[3] * cov)]);
          }
        }
      }
    }
  }

  strokePoly(pts: Pt[], width: number, col: RGBA, closed = true) {
    const r = width * 0.5;
    const count = closed ? pts.length : pts.length - 1;
    for (let i = 0; i < count; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      this.fillCapsule(a[0], a[1], b[0], b[1], r, col);
    }
  }

  drawPoly(pts: Pt[], fill: RGBA, stroke: RGBA, strokeW = 6, gradTop?: RGBA) {
    this.fillPoly(pts, fill, gradTop);
    if (strokeW > 0) this.strokePoly(pts, strokeW, stroke, true);
  }

  toDownsampledPngBuffer(): Buffer {
    const raw = Buffer.alloc(OUT * (1 + OUT * 4));
    for (let y = 0; y < OUT; y++) {
      const rowOffset = y * (1 + OUT * 4);
      raw[rowOffset] = 0; // filter None
      const sy = y * 2;
      for (let x = 0; x < OUT; x++) {
        const sx = x * 2;
        const i00 = (sy * SS + sx) * 4;
        const i10 = (sy * SS + (sx + 1)) * 4;
        const i01 = ((sy + 1) * SS + sx) * 4;
        const i11 = ((sy + 1) * SS + (sx + 1)) * 4;
        const aSum =
          this.data[i00 + 3] + this.data[i10 + 3] + this.data[i01 + 3] + this.data[i11 + 3];
        const dst = rowOffset + 1 + x * 4;
        if (aSum === 0) {
          raw[dst] = 0;
          raw[dst + 1] = 0;
          raw[dst + 2] = 0;
          raw[dst + 3] = 0;
        } else {
          const r =
            (this.data[i00] * this.data[i00 + 3] +
              this.data[i10] * this.data[i10 + 3] +
              this.data[i01] * this.data[i01 + 3] +
              this.data[i11] * this.data[i11 + 3]) /
            aSum;
          const g =
            (this.data[i00 + 1] * this.data[i00 + 3] +
              this.data[i10 + 1] * this.data[i10 + 3] +
              this.data[i01 + 1] * this.data[i01 + 3] +
              this.data[i11 + 1] * this.data[i11 + 3]) /
            aSum;
          const b =
            (this.data[i00 + 2] * this.data[i00 + 3] +
              this.data[i10 + 2] * this.data[i10 + 3] +
              this.data[i01 + 2] * this.data[i01 + 3] +
              this.data[i11 + 2] * this.data[i11 + 3]) /
            aSum;
          raw[dst] = clamp255(r);
          raw[dst + 1] = clamp255(g);
          raw[dst + 2] = clamp255(b);
          raw[dst + 3] = clamp255(aSum / 4);
        }
      }
    }

    const compressed = zlib.deflateSync(raw, { level: 9 });
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

    const ihdrData = Buffer.alloc(13);
    ihdrData.writeUInt32BE(OUT, 0);
    ihdrData.writeUInt32BE(OUT, 4);
    ihdrData[8] = 8; // bit depth
    ihdrData[9] = 6; // RGBA
    ihdrData[10] = 0;
    ihdrData[11] = 0;
    ihdrData[12] = 0;

    return Buffer.concat([
      sig,
      makePngChunk('IHDR', ihdrData),
      makePngChunk('IDAT', compressed),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);
  }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

// Helper shapes
function drawCardBacking(c: Canvas, accent: RGBA, _primary: RGBA) {
  c.radialGlow(256, 256, 232, withAlpha(accent, 115), 1.7);
  // Deep obsidian tactical octagonal badge with glowing border
  const pts: Pt[] = [];
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4 + Math.PI / 8;
    pts.push([256 + Math.cos(a) * 214, 256 + Math.sin(a) * 214]);
  }
  c.fillPoly(pts, [12, 16, 28, 228], [22, 28, 46, 228]);
  c.radialGlow(256, 236, 150, withAlpha(accent, 70), 1.4);
  c.strokePoly(pts, 5, withAlpha(accent, 175));
}

function drawSakuraPetal(c: Canvas, cx: number, cy: number, size: number, rot: number, col: RGBA) {
  const cos = Math.cos(rot);
  const sin = Math.sin(rot);
  const rotPt = (x: number, y: number): Pt => [
    cx + x * cos - y * sin,
    cy + x * sin + y * cos,
  ];
  const pts: Pt[] = [
    rotPt(0, -size),
    rotPt(size * 0.62, -size * 0.32),
    rotPt(size * 0.55, size * 0.48),
    rotPt(0, size * 0.85),
    rotPt(-size * 0.55, size * 0.48),
    rotPt(-size * 0.62, -size * 0.32),
  ];
  c.drawPoly(pts, col, lighten(col, 0.5), 2);
}

function drawRifleSilhouette(
  c: Canvas,
  p: RGBA,
  a: RGBA,
  variant: 'ar' | 'smg' | 'shotgun' | 'sniper' | 'pistol' | 'dragon' | 'void' | 'glacier' | 'solar'
) {
  const outline = darken(p, 0.65);
  const steel = lighten(p, 0.28);
  if (variant === 'pistol') {
    // Slide
    c.drawPoly(
      [
        [104, 154],
        [406, 154],
        [412, 206],
        [114, 206],
        [100, 190],
      ],
      p,
      outline,
      6,
      steel
    );
    // Grip
    c.drawPoly(
      [
        [136, 206],
        [204, 206],
        [174, 346],
        [106, 340],
      ],
      darken(p, 0.25),
      outline,
      6
    );
    // Trigger guard + trigger
    c.strokePoly(
      [
        [204, 206],
        [258, 206],
        [258, 252],
        [192, 252],
      ],
      7,
      outline,
      false
    );
    c.fillCapsule(224, 212, 218, 240, 4, a);
    // Slide accent & sights
    c.fillRoundRect(142, 166, 224, 10, 4, a);
    c.fillRoundRect(118, 142, 16, 14, 3, a);
    c.fillRoundRect(382, 142, 14, 14, 3, a);
    for (let i = 0; i < 5; i++) {
      c.fillCapsule(134 + i * 11, 164, 128 + i * 11, 196, 2.5, outline);
    }
    return;
  }

  if (variant === 'smg') {
    // Stock
    c.drawPoly(
      [
        [54, 212],
        [132, 202],
        [132, 240],
        [68, 274],
        [52, 274],
      ],
      darken(p, 0.2),
      outline,
      6
    );
    // Receiver
    c.drawPoly(
      [
        [124, 178],
        [372, 178],
        [378, 244],
        [130, 248],
      ],
      p,
      outline,
      6,
      steel
    );
    // Barrel
    c.fillRoundRect(374, 194, 72, 20, 4, darken(p, 0.3));
    c.fillRoundRect(422, 188, 30, 32, 5, steel);
    // Angled Vector magazine + foregrip
    c.drawPoly(
      [
        [264, 244],
        [302, 244],
        [278, 368],
        [242, 362],
      ],
      darken(p, 0.35),
      outline,
      6
    );
    c.drawPoly(
      [
        [156, 246],
        [192, 246],
        [176, 318],
        [142, 314],
      ],
      p,
      outline,
      6
    );
    // Compact reflex sight
    c.fillRoundRect(204, 144, 72, 34, 6, darken(p, 0.35));
    c.fillCircle(240, 160, 8, a);
    // Neon stripe
    c.fillRoundRect(150, 204, 196, 11, 4, a);
    return;
  }

  if (variant === 'shotgun') {
    // Stock
    c.drawPoly(
      [
        [48, 248],
        [164, 212],
        [172, 256],
        [62, 306],
        [44, 294],
      ],
      hexToRgb('#5c3a28'),
      outline,
      6
    );
    // Receiver
    c.drawPoly(
      [
        [158, 202],
        [314, 202],
        [314, 256],
        [162, 256],
      ],
      p,
      outline,
      6,
      steel
    );
    // Double tube barrel
    c.fillRoundRect(310, 204, 150, 18, 4, steel);
    c.fillRoundRect(310, 224, 134, 16, 4, darken(p, 0.25));
    // Pump forend
    c.fillRoundRect(318, 232, 84, 28, 7, hexToRgb('#5c3a28'));
    c.fillRoundRect(326, 240, 68, 10, 4, a);
    // Shell rack
    for (let i = 0; i < 4; i++) {
      c.fillRoundRect(184 + i * 22, 214, 14, 30, 3, a);
    }
    return;
  }

  if (variant === 'sniper') {
    // Skeleton Sniper Stock
    c.drawPoly(
      [
        [40, 230],
        [142, 222],
        [142, 272],
        [44, 284],
      ],
      darken(p, 0.2),
      outline,
      6
    );
    // Long precision receiver
    c.drawPoly(
      [
        [138, 212],
        [318, 212],
        [318, 258],
        [142, 258],
      ],
      p,
      outline,
      6,
      steel
    );
    // Grip & Mag
    c.drawPoly(
      [
        [144, 258],
        [178, 258],
        [160, 326],
        [128, 320],
      ],
      darken(p, 0.3),
      outline,
      5
    );
    c.drawPoly(
      [
        [224, 258],
        [278, 258],
        [274, 308],
        [222, 302],
      ],
      darken(p, 0.35),
      outline,
      5
    );
    // Long fluted barrel + muzzle brake
    c.fillRoundRect(316, 220, 132, 16, 3, steel);
    c.fillRoundRect(438, 212, 36, 32, 4, a);
    // Bipod legs
    c.fillCapsule(340, 242, 368, 314, 5, darken(p, 0.35));
    c.fillCapsule(340, 242, 324, 314, 5, darken(p, 0.35));
    // Giant Scope
    c.fillRoundRect(162, 166, 152, 30, 10, darken(p, 0.35));
    c.fillRoundRect(142, 160, 34, 42, 8, steel);
    c.fillRoundRect(298, 158, 36, 46, 8, steel);
    c.fillCircle(324, 181, 14, a);
    c.fillCircle(328, 177, 5, lighten(a, 0.7));
    c.fillRoundRect(216, 152, 26, 16, 4, a);
    return;
  }

  // Assault Rifle & Custom Skin Rifles
  if (variant === 'dragon') {
    c.radialGlow(270, 236, 170, withAlpha(a, 145), 1.5);
  } else if (variant === 'glacier') {
    // Ice spikes under barrel
    c.drawPoly(
      [
        [280, 252],
        [308, 314],
        [330, 252],
      ],
      lighten(a, 0.4),
      outline,
      4
    );
    c.drawPoly(
      [
        [342, 252],
        [366, 298],
        [384, 252],
      ],
      a,
      outline,
      4
    );
  } else if (variant === 'solar') {
    c.radialGlow(280, 224, 155, withAlpha(hexToRgb('#f97316'), 130), 1.6);
  } else if (variant === 'void') {
    c.radialGlow(260, 224, 155, withAlpha(a, 130), 1.6);
  }

  // Stock
  c.drawPoly(
    [
      [44, 212],
      [136, 208],
      [136, 250],
      [52, 278],
      [42, 256],
    ],
    darken(p, 0.2),
    outline,
    6
  );
  // Receiver & Handguard
  c.drawPoly(
    [
      [130, 194],
      [388, 194],
      [388, 250],
      [134, 250],
    ],
    p,
    outline,
    6,
    steel
  );
  // Barrel + Muzzle
  c.fillRoundRect(386, 208, 76, 16, 3, steel);
  c.fillRoundRect(444, 203, 28, 26, 4, a);
  // Pistol Grip
  c.drawPoly(
    [
      [142, 250],
      [178, 250],
      [158, 324],
      [126, 318],
    ],
    darken(p, 0.3),
    outline,
    6
  );
  // Curved Rifle Magazine
  c.drawPoly(
    [
      [234, 250],
      [278, 250],
      [304, 344],
      [260, 352],
    ],
    darken(p, 0.32),
    outline,
    6,
    p
  );
  // Top optic rail + Holo
  c.fillRoundRect(166, 174, 140, 20, 4, darken(p, 0.35));
  c.fillRoundRect(198, 150, 62, 26, 5, darken(p, 0.25));
  c.fillCircle(230, 163, 7, a);
  // Skin pattern strip
  c.fillRoundRect(152, 214, 216, 12, 4, a);
  if (variant === 'dragon') {
    c.drawPoly(
      [
        [296, 190],
        [338, 156],
        [356, 194],
      ],
      a,
      outline,
      4
    );
    c.fillCircle(284, 222, 12, lighten(a, 0.45));
  }
  if (variant === 'void') {
    c.drawPoly(
      [
        [256, 196],
        [278, 222],
        [256, 248],
        [234, 222],
      ],
      lighten(a, 0.4),
      outline,
      4
    );
  }
}

function drawOutfitTop(
  c: Canvas,
  p: RGBA,
  a: RGBA,
  style:
    | 'rib_harness'
    | 'barebone'
    | 'parka'
    | 'crimson_armor'
    | 'shadow_jacket'
    | 'valkyrie'
    | 'prism_coat'
    | 'booyah_sakura'
    | 'haori'
) {
  const outline = darken(p, 0.7);
  const topLight = lighten(p, 0.24);
  if (style === 'barebone') {
    // Anatomical Skeleton Ribcage & Spine
    c.fillRoundRect(236, 98, 40, 286, 14, darken(p, 0.2));
    c.strokeCircle(256, 126, 22, 8, p);
    // Clavicles
    c.fillCapsule(142, 152, 248, 138, 12, p);
    c.fillCapsule(370, 152, 264, 138, 12, p);
    // Sternum
    c.fillRoundRect(240, 140, 32, 165, 10, lighten(p, 0.15));
    // 6 pairs of curved ribs
    for (let i = 0; i < 6; i++) {
      const y = 164 + i * 26;
      const span = 96 - Math.abs(i - 2) * 10;
      c.fillCapsule(244, y, 244 - span, y + 12, 9, p);
      c.fillCapsule(268, y, 268 + span, y + 12, 9, p);
    }
    // Glowing amber spinal core
    c.fillRoundRect(248, 160, 16, 140, 6, a);
    return;
  }

  // Sleeves + torso silhouette
  const pts: Pt[] =
    style === 'haori'
      ? [
          [166, 114],
          [214, 100],
          [256, 136],
          [298, 100],
          [346, 114],
          [438, 210],
          [416, 304],
          [356, 294],
          [356, 406],
          [156, 406],
          [156, 294],
          [96, 304],
          [74, 210],
        ]
      : [
          [170, 112],
          [218, 98],
          [256, 132],
          [294, 98],
          [342, 112],
          [428, 198],
          [388, 268],
          [348, 236],
          [350, 406],
          [162, 406],
          [164, 236],
          [124, 268],
          [84, 198],
        ];
  c.drawPoly(pts, p, outline, 7, topLight);

  if (style === 'haori') {
    // Crimson lapel + glowing sakura petals
    c.drawPoly(
      [
        [214, 104],
        [256, 246],
        [298, 104],
        [278, 110],
        [256, 206],
        [234, 110],
      ],
      a,
      outline,
      4
    );
    c.fillRoundRect(160, 326, 192, 22, 5, darken(a, 0.25));
    drawSakuraPetal(c, 202, 244, 18, 0.4, a);
    drawSakuraPetal(c, 314, 278, 16, -0.5, a);
    drawSakuraPetal(c, 214, 372, 15, 0.9, lighten(a, 0.35));
    return;
  }

  if (style === 'shadow_jacket') {
    // High collar + purple lightning bolts
    c.drawPoly(
      [
        [192, 110],
        [218, 80],
        [294, 80],
        [320, 110],
      ],
      a,
      outline,
      5
    );
    c.fillCapsule(256, 136, 256, 402, 5, lighten(p, 0.6));
    c.drawPoly(
      [
        [184, 194],
        [228, 236],
        [204, 246],
        [236, 298],
        [188, 256],
        [212, 244],
      ],
      a,
      lighten(a, 0.5),
      2
    );
    c.drawPoly(
      [
        [328, 194],
        [284, 236],
        [308, 246],
        [276, 298],
        [324, 256],
        [300, 244],
      ],
      a,
      lighten(a, 0.5),
      2
    );
    return;
  }

  if (style === 'crimson_armor' || style === 'prism_coat') {
    // Chest armor plates & shoulder pauldrons
    c.drawPoly(
      [
        [136, 136],
        [196, 120],
        [204, 180],
        [124, 190],
      ],
      a,
      outline,
      5
    );
    c.drawPoly(
      [
        [376, 136],
        [316, 120],
        [308, 180],
        [388, 190],
      ],
      a,
      outline,
      5
    );
    c.fillRoundRect(190, 174, 132, 74, 10, darken(p, 0.25));
    c.fillRoundRect(202, 186, 108, 24, 6, a);
    c.fillCircle(256, 266, 18, a);
    return;
  }

  if (style === 'parka') {
    // Fluffy hood collar + frost cyan stripe
    c.fillRoundRect(184, 92, 144, 48, 20, lighten(p, 0.25));
    c.fillRoundRect(166, 210, 180, 26, 4, a);
    c.fillCapsule(256, 140, 256, 402, 4, outline);
    return;
  }

  if (style === 'valkyrie') {
    // Magenta X-harness
    c.fillCapsule(182, 132, 330, 344, 9, a);
    c.fillCapsule(330, 132, 182, 344, 9, a);
    c.fillCircle(256, 238, 16, lighten(a, 0.4));
    return;
  }

  if (style === 'booyah_sakura') {
    c.fillRoundRect(168, 360, 176, 36, 6, a);
    c.fillCapsule(256, 132, 256, 396, 5, hexToRgb('#fbbf24'));
    drawSakuraPetal(c, 304, 208, 20, 0.3, a);
    return;
  }

  // rib_harness
  c.fillCapsule(180, 136, 246, 354, 10, a);
  c.fillCapsule(332, 136, 266, 354, 10, a);
  c.fillRoundRect(198, 206, 116, 18, 4, a);
  c.fillRoundRect(198, 246, 116, 18, 4, a);
}

function drawPants(
  c: Canvas,
  p: RGBA,
  a: RGBA,
  style: 'cargo' | 'cobalt' | 'shadow' | 'hakama' | 'barebone'
) {
  const outline = darken(p, 0.7);
  if (style === 'barebone') {
    // Pelvis + femur + tibia bones
    c.fillRoundRect(168, 102, 176, 46, 18, p);
    c.fillRoundRect(230, 106, 52, 54, 12, lighten(p, 0.12));
    c.fillCapsule(196, 152, 180, 266, 14, p);
    c.fillCapsule(316, 152, 332, 266, 14, p);
    c.fillCircle(180, 272, 17, lighten(p, 0.2));
    c.fillCircle(332, 272, 17, lighten(p, 0.2));
    c.fillCapsule(180, 286, 174, 404, 12, p);
    c.fillCapsule(332, 286, 338, 404, 12, p);
    return;
  }

  const pts: Pt[] =
    style === 'hakama'
      ? [
          [156, 98],
          [356, 98],
          [396, 412],
          [282, 412],
          [256, 244],
          [230, 412],
          [116, 412],
        ]
      : [
          [156, 98],
          [356, 98],
          [372, 412],
          [284, 412],
          [256, 236],
          [228, 412],
          [140, 412],
        ];
  c.drawPoly(pts, p, outline, 7, lighten(p, 0.2));
  c.fillRoundRect(156, 98, 200, 26, 4, a);
  if (style === 'shadow') {
    // Silver chain arc + purple side trim
    c.fillCapsule(152, 134, 144, 396, 6, a);
    c.fillCapsule(360, 134, 368, 396, 6, a);
    for (let i = 0; i < 6; i++) {
      const t = i / 5;
      const cx = 164 + t * 92;
      const cy = 178 + Math.sin(t * Math.PI) * 38;
      c.strokeCircle(cx, cy, 8, 4, hexToRgb('#cbd5e1'));
    }
  } else if (style === 'cobalt') {
    c.fillRoundRect(142, 200, 84, 18, 4, a);
    c.fillRoundRect(286, 200, 84, 18, 4, a);
  } else if (style === 'hakama') {
    drawSakuraPetal(c, 184, 326, 16, 0.3, a);
    drawSakuraPetal(c, 328, 344, 16, -0.4, a);
  } else {
    // Knee pads + cargo pockets
    c.fillRoundRect(156, 254, 60, 42, 8, a);
    c.fillRoundRect(296, 254, 60, 42, 8, a);
  }
}

function drawShoes(
  c: Canvas,
  p: RGBA,
  a: RGBA,
  style: 'combat' | 'titan' | 'sneaker' | 'barebone'
) {
  const outline = darken(p, 0.7);
  if (style === 'barebone') {
    c.fillCapsule(164, 148, 186, 286, 20, p);
    c.fillRoundRect(136, 286, 240, 46, 20, lighten(p, 0.15));
    for (let i = 0; i < 4; i++) {
      c.fillCircle(310 + i * 24, 312, 11, p);
    }
    return;
  }
  c.drawPoly(
    [
      [112, 140],
      [234, 140],
      [256, 246],
      [402, 276],
      [414, 344],
      [98, 344],
    ],
    p,
    outline,
    7,
    lighten(p, 0.25)
  );
  // Glowing or rugged sole
  c.fillRoundRect(94, 330, 324, 34, 8, a);
  if (style === 'sneaker') {
    c.fillCapsule(178, 224, 312, 274, 8, lighten(a, 0.3));
  } else if (style === 'titan') {
    c.drawPoly(
      [
        [106, 232],
        [192, 232],
        [182, 326],
        [98, 326],
      ],
      a,
      outline,
      4
    );
  } else {
    c.fillRoundRect(128, 178, 92, 14, 4, a);
    c.fillRoundRect(128, 212, 92, 14, 4, a);
  }
}

function drawCustomItem(id: string): Canvas {
  const c = new Canvas();

  // Check if item belongs to WEAPONS
  const w = WEAPONS[id];
  if (w) {
    const p = hexToRgb('#' + w.colorPrimary.toString(16).padStart(6, '0'));
    const a = hexToRgb('#' + w.colorAccent.toString(16).padStart(6, '0'));
    drawCardBacking(c, a, p);

    if (id === 'vx47') drawRifleSilhouette(c, p, a, 'ar');
    else if (id === 'kestrel9') drawRifleSilhouette(c, p, a, 'smg');
    else if (id === 'brimstone12') drawRifleSilhouette(c, p, a, 'shotgun');
    else if (id === 'longbow9') drawRifleSilhouette(c, p, a, 'sniper');
    else if (id === 'p22') drawRifleSilhouette(c, p, a, 'pistol');
    else if (id === 'carbon_blade') {
      const outline = darken(p, 0.7);
      c.drawPoly(
        [
          [380, 108],
          [260, 260],
          [206, 238],
          [344, 118],
        ],
        lighten(p, 0.35),
        outline,
        6
      );
      c.fillCapsule(372, 114, 240, 248, 4, a);
      c.drawPoly(
        [
          [184, 224],
          [276, 268],
          [264, 286],
          [172, 242],
        ],
        a,
        outline,
        4
      );
      c.fillCapsule(212, 268, 136, 366, 18, darken(p, 0.2));
      c.strokeCircle(130, 374, 20, 8, a);
    } else if (id === 'sakura_katana') {
      c.radialGlow(260, 250, 180, withAlpha(a, 145), 1.5);
      const outline = darken(p, 0.7);
      // Curved plasma blade
      c.drawPoly(
        [
          [414, 96],
          [384, 154],
          [228, 294],
          [204, 272],
          [364, 126],
        ],
        lighten(a, 0.45),
        a,
        6
      );
      c.fillCapsule(404, 108, 224, 276, 4, [255, 240, 248, 235]);
      // Tsuba guard
      c.drawPoly(
        [
          [182, 250],
          [252, 314],
          [238, 328],
          [168, 264],
        ],
        hexToRgb('#fbbf24'),
        outline,
        4
      );
      // Tsuka wrapped handle
      c.fillCapsule(196, 298, 104, 392, 15, p);
      for (let i = 0; i < 4; i++) {
        c.fillCapsule(
          180 - i * 20,
          306 + i * 20,
          192 - i * 20,
          320 + i * 20,
          4,
          a
        );
      }
      drawSakuraPetal(c, 158, 174, 19, 0.4, a);
      drawSakuraPetal(c, 354, 324, 17, -0.6, a);
    } else if (id === 'pulse_frag') {
      c.radialGlow(256, 270, 150, withAlpha(a, 130), 1.6);
      const outline = darken(p, 0.7);
      // Pin ring & lever
      c.strokeCircle(194, 144, 22, 7, hexToRgb('#cbd5e1'));
      c.drawPoly(
        [
          [222, 118],
          [294, 118],
          [344, 206],
          [322, 214],
          [282, 144],
          [222, 144],
        ],
        lighten(p, 0.25),
        outline,
        5
      );
      // Grenade oval body
      c.fillEllipse(256, 286, 86, 106, p, lighten(p, 0.25));
      c.strokeCircle(256, 286, 86, 6, outline);
      // Glowing pulse band
      c.fillRoundRect(172, 270, 168, 30, 8, a);
      c.fillRoundRect(216, 152, 80, 34, 6, lighten(p, 0.15));
    }
    return c;
  }

  // Check Scopes
  if (id in SCOPES) {
    const s = SCOPES[id as keyof typeof SCOPES];
    const p = hexToRgb('#1e293b');
    const a = hexToRgb(s.accentColor);
    drawCardBacking(c, a, p);
    const outline = darken(p, 0.7);

    if (id === 'none') {
      // Tactical iron sight post + rear ring
      c.strokeCircle(256, 218, 72, 14, lighten(p, 0.35));
      c.fillRoundRect(174, 290, 164, 38, 6, p);
      c.fillRoundRect(248, 174, 16, 74, 4, a);
      c.fillCircle(256, 174, 8, hexToRgb('#ef4444'));
    } else if (id === 'scope_1x') {
      // Red dot reflex sight
      c.fillRoundRect(138, 304, 236, 40, 8, p);
      c.drawPoly(
        [
          [156, 304],
          [176, 156],
          [336, 156],
          [356, 304],
        ],
        darken(p, 0.2),
        outline,
        7
      );
      c.fillRoundRect(184, 174, 144, 112, 14, hexToRgb('#0b1524'));
      c.strokeCircle(256, 230, 36, 4, withAlpha(a, 170));
      c.fillCircle(256, 230, 11, a);
    } else {
      // Prism / BDC / ACOG Tube Scope
      const len = id === 'scope_4x' ? 148 : id === 'scope_3x' ? 124 : 96;
      c.fillRoundRect(156, 296, 200, 36, 6, p);
      c.fillRoundRect(256 - len, 180, len * 2, 92, 16, p, lighten(p, 0.3));
      c.fillRoundRect(256 + len - 24, 162, 42, 128, 12, darken(p, 0.25));
      c.fillRoundRect(256 - len - 18, 168, 38, 116, 12, darken(p, 0.25));
      // Turret knobs
      c.fillRoundRect(234, 146, 44, 34, 6, a);
      // Glowing objective lens
      c.fillCircle(256 + len + 4, 226, 38, hexToRgb('#09131f'));
      c.fillCircle(256 + len + 4, 226, 26, a);
      c.fillCircle(256 + len - 4, 214, 9, lighten(a, 0.7));
    }
    return c;
  }

  // Check Characters
  const ch = CHARACTERS.find((x) => x.id === id);
  if (ch) {
    const p = hexToRgb(ch.primaryColor);
    const a = hexToRgb(ch.accentColor);
    const v = hexToRgb(ch.visorColor);
    drawCardBacking(c, a, p);
    const outline = darken(p, 0.7);
    // Shoulders & tactical chest
    c.drawPoly(
      [
        [106, 404],
        [136, 274],
        [204, 250],
        [308, 250],
        [376, 274],
        [406, 404],
      ],
      p,
      outline,
      7,
      lighten(p, 0.2)
    );
    // Accent shoulder trim
    c.fillRoundRect(142, 282, 56, 20, 6, a);
    c.fillRoundRect(314, 282, 56, 20, 6, a);
    // Neck + Head/Helmet
    c.fillRoundRect(228, 216, 56, 44, 8, hexToRgb('#d8b49a'));
    c.fillEllipse(256, 172, 68, 78, darken(p, 0.15), lighten(p, 0.2));
    c.strokeCircle(256, 172, 72, 6, outline);
    // Glowing tactical visor
    c.drawPoly(
      [
        [192, 160],
        [320, 160],
        [304, 198],
        [208, 198],
      ],
      v,
      lighten(v, 0.65),
      4
    );
    if (id === 'char_raze') {
      // Heavy crimson crest
      c.fillRoundRect(236, 86, 40, 54, 8, a);
    } else if (id === 'char_nyx') {
      // Recon hood sides
      c.drawPoly(
        [
          [174, 176],
          [208, 100],
          [304, 100],
          [338, 176],
          [314, 232],
          [294, 134],
          [218, 134],
          [198, 232],
        ],
        p,
        a,
        4
      );
    } else if (id === 'char_lyra') {
      // Medic beret + green cross
      c.fillEllipse(264, 104, 72, 28, a);
      c.fillRoundRect(244, 316, 24, 54, 4, a);
      c.fillRoundRect(229, 331, 54, 24, 4, a);
    } else {
      // Kael tactical crest
      c.fillRoundRect(244, 92, 24, 44, 5, a);
    }
    return c;
  }

  // Check CatalogItem
  const item = CATALOG_ITEMS.find((x) => x.id === id);
  if (item) {
    const p = hexToRgb(item.primaryColor);
    const a = hexToRgb(item.accentColor);
    drawCardBacking(c, a, p);
    const outline = darken(p, 0.7);

    if (item.category === 'Weapon Skin') {
      const v =
        id === 'wskin_solar_flare'
          ? 'solar'
          : id === 'wskin_glacier'
          ? 'glacier'
          : id === 'wskin_shadow_dragon'
          ? 'dragon'
          : id === 'wskin_token_void'
          ? 'void'
          : 'ar';
      drawRifleSilhouette(c, p, a, v);
      return c;
    }

    if (item.slot === 'top') {
      const map: Record<string, Parameters<typeof drawOutfitTop>[3]> = {
        top_vanguard: 'rib_harness',
        top_barebone_raw: 'barebone',
        top_arctic_ops: 'parka',
        top_crimson_warden: 'crimson_armor',
        top_shadow_strike: 'shadow_jacket',
        top_valkyrie_violet: 'valkyrie',
        top_incubator_prism: 'prism_coat',
        top_booyah_sakura: 'booyah_sakura',
        top_sakura_ronin: 'haori',
      };
      drawOutfitTop(c, p, a, map[id] || 'rib_harness');
      return c;
    }

    if (item.slot === 'pants') {
      const map: Record<string, Parameters<typeof drawPants>[3]> = {
        pants_tactical: 'cargo',
        pants_cobalt_strike: 'cobalt',
        pants_shadow_strike: 'shadow',
        pants_sakura_ronin: 'hakama',
        pants_barebone_raw: 'barebone',
      };
      drawPants(c, p, a, map[id] || 'cargo');
      return c;
    }

    if (item.slot === 'shoes') {
      const map: Record<string, Parameters<typeof drawShoes>[3]> = {
        shoes_combat: 'combat',
        shoes_titan_greaves: 'titan',
        shoes_shadow_strike: 'sneaker',
        shoes_barebone_raw: 'barebone',
      };
      drawShoes(c, p, a, map[id] || 'combat');
      return c;
    }

    if (item.slot === 'hat') {
      if (id === 'hat_none') {
        c.strokeCircle(256, 224, 96, 18, p);
        c.fillRoundRect(136, 200, 44, 92, 16, a);
        c.fillRoundRect(332, 200, 44, 92, 16, a);
        c.fillCapsule(164, 278, 252, 316, 8, lighten(p, 0.3));
        c.fillRoundRect(242, 304, 34, 24, 8, a);
      } else if (id === 'hat_beret_gold') {
        c.drawPoly(
          [
            [116, 272],
            [140, 154],
            [338, 134],
            [396, 224],
            [368, 276],
          ],
          p,
          outline,
          7,
          lighten(p, 0.25)
        );
        c.fillRoundRect(126, 266, 250, 26, 6, darken(p, 0.45));
        c.fillCircle(286, 212, 26, a);
      } else if (id === 'hat_shadow_hair') {
        // Spiky silver hair + dark half mask
        c.drawPoly(
          [
            [132, 246],
            [156, 138],
            [208, 174],
            [256, 98],
            [304, 174],
            [356, 138],
            [380, 246],
          ],
          p,
          outline,
          6
        );
        c.drawPoly(
          [
            [168, 244],
            [344, 244],
            [316, 366],
            [256, 392],
            [196, 366],
          ],
          hexToRgb('#161124'),
          a,
          6
        );
        c.fillCapsule(204, 304, 244, 332, 6, a);
        c.fillCapsule(308, 304, 268, 332, 6, a);
      } else if (id === 'hat_valkyrie_ponytail') {
        c.fillEllipse(230, 218, 76, 68, p, lighten(p, 0.25));
        c.drawPoly(
          [
            [274, 166],
            [394, 146],
            [408, 294],
            [348, 366],
            [316, 264],
          ],
          p,
          a,
          6
        );
        c.fillCircle(288, 186, 22, a);
      } else if (id === 'hat_incubator_crown') {
        // Golden visor + floating halo crown
        c.strokeCircle(256, 142, 78, 14, a);
        c.drawPoly(
          [
            [144, 228],
            [368, 228],
            [342, 314],
            [170, 314],
          ],
          a,
          outline,
          7,
          lighten(a, 0.5)
        );
        c.fillRoundRect(184, 250, 144, 28, 8, hexToRgb('#111827'));
      } else if (id === 'hat_sakura_oni') {
        // Crimson Oni mask with twin curved silver horns, brow ridge & fangs
        c.drawPoly(
          [
            [176, 186],
            [114, 86],
            [154, 96],
            [214, 172],
          ],
          hexToRgb('#f1f5f9'),
          outline,
          5
        );
        c.drawPoly(
          [
            [336, 186],
            [398, 86],
            [358, 96],
            [298, 172],
          ],
          hexToRgb('#f1f5f9'),
          outline,
          5
        );
        c.drawPoly(
          [
            [148, 184],
            [364, 184],
            [344, 336],
            [256, 396],
            [168, 336],
          ],
          p,
          a,
          7,
          lighten(p, 0.25)
        );
        // Cheek plates + stern brow + nose bridge
        c.fillCapsule(182, 210, 240, 232, 8, darken(p, 0.45));
        c.fillCapsule(330, 210, 272, 232, 8, darken(p, 0.45));
        c.drawPoly([[244, 240], [268, 240], [276, 286], [236, 286]], darken(p, 0.3), outline, 3);
        // Glowing eyes + grin + fangs
        c.fillEllipse(212, 242, 22, 11, hexToRgb('#fde047'));
        c.fillEllipse(300, 242, 22, 11, hexToRgb('#fde047'));
        c.fillRoundRect(194, 304, 124, 30, 10, hexToRgb('#2a0814'));
        c.drawPoly([[204, 332], [218, 294], [232, 332]], hexToRgb('#f8fafc'), outline, 3);
        c.drawPoly([[280, 332], [294, 294], [308, 332]], hexToRgb('#f8fafc'), outline, 3);
        drawSakuraPetal(c, 356, 324, 16, 0.4, a);
      }
      return c;
    }

    if (item.slot === 'hair') {
      c.drawPoly(
        [
          [148, 284],
          [156, 162],
          [224, 114],
          [304, 122],
          [364, 178],
          [356, 294],
          [314, 232],
          [206, 224],
        ],
        p,
        a,
        6,
        lighten(p, 0.3)
      );
      if (id === 'hair_nyx_bob') {
        c.fillCapsule(176, 206, 168, 336, 18, p);
        c.fillCapsule(336, 206, 344, 336, 18, p);
        c.fillCapsule(296, 152, 336, 290, 7, a);
      }
      return c;
    }

    if (item.slot === 'face') {
      c.drawPoly(
        [
          [148, 208],
          [364, 208],
          [340, 366],
          [256, 400],
          [172, 366],
        ],
        p,
        outline,
        7
      );
      c.fillRoundRect(166, 162, 180, 48, 12, a);
      c.fillCircle(256, 314, 30, darken(p, 0.2));
      c.strokeCircle(256, 314, 24, 6, a);
      return c;
    }

    if (item.slot === 'gloves') {
      c.drawPoly(
        [
          [176, 174],
          [204, 108],
          [228, 108],
          [232, 172],
          [246, 102],
          [272, 102],
          [276, 172],
          [292, 112],
          [318, 118],
          [322, 198],
          [364, 202],
          [368, 238],
          [318, 286],
          [306, 386],
          [176, 386],
        ],
        p,
        outline,
        7,
        lighten(p, 0.22)
      );
      c.fillRoundRect(182, 204, 126, 24, 6, a);
      c.fillRoundRect(182, 336, 120, 22, 6, a);
      return c;
    }

    if (item.slot === 'armor') {
      c.drawPoly(
        [
          [174, 116],
          [216, 116],
          [224, 160],
          [288, 160],
          [296, 116],
          [338, 116],
          [378, 214],
          [358, 386],
          [154, 386],
          [134, 214],
        ],
        p,
        outline,
        7,
        lighten(p, 0.22)
      );
      c.fillRoundRect(178, 196, 156, 86, 10, darken(p, 0.25));
      c.fillRoundRect(188, 210, 136, 22, 5, a);
      c.fillRoundRect(172, 304, 50, 56, 6, a);
      c.fillRoundRect(232, 304, 50, 56, 6, a);
      c.fillRoundRect(292, 304, 50, 56, 6, a);
      return c;
    }

    if (item.slot === 'accessory') {
      c.fillRoundRect(116, 198, 280, 108, 28, p, lighten(p, 0.25));
      c.fillCircle(196, 252, 46, hexToRgb('#09131f'));
      c.fillCircle(316, 252, 46, hexToRgb('#09131f'));
      c.fillCircle(196, 252, 34, a);
      c.fillCircle(316, 252, 34, a);
      c.fillCircle(186, 240, 11, lighten(a, 0.75));
      c.fillCircle(306, 240, 11, lighten(a, 0.75));
      return c;
    }

    if (item.slot === 'backpack') {
      if (id === 'pack_shadow_aura') {
        // Dragon wings + core
        c.drawPoly(
          [
            [236, 236],
            [116, 128],
            [86, 224],
            [140, 294],
            [220, 296],
          ],
          p,
          a,
          6
        );
        c.drawPoly(
          [
            [276, 236],
            [396, 128],
            [426, 224],
            [372, 294],
            [292, 296],
          ],
          p,
          a,
          6
        );
        c.fillRoundRect(202, 166, 108, 178, 24, darken(p, 0.2));
        c.fillCircle(256, 254, 34, a);
        c.fillCircle(256, 254, 16, lighten(a, 0.6));
      } else if (id === 'pack_token_cube') {
        // Isometric tech hyper-cube
        c.drawPoly([[256, 120], [372, 186], [256, 252], [140, 186]], lighten(p, 0.3), a, 6);
        c.drawPoly([[140, 186], [256, 252], [256, 386], [140, 320]], p, a, 6);
        c.drawPoly([[372, 186], [372, 320], [256, 386], [256, 252]], darken(p, 0.25), a, 6);
        c.fillCircle(256, 252, 28, a);
      } else {
        c.fillRoundRect(154, 146, 204, 244, 36, p, lighten(p, 0.24));
        c.strokeCircle(256, 138, 42, 14, darken(p, 0.3));
        c.fillRoundRect(172, 248, 168, 114, 18, darken(p, 0.2));
        c.fillRoundRect(172, 208, 168, 24, 6, a);
        if (id === 'pack_valkyrie') {
          c.drawPoly([[154, 198], [94, 142], [122, 272], [154, 272]], a, outline, 4);
          c.drawPoly([[358, 198], [418, 142], [390, 272], [358, 272]], a, outline, 4);
        }
      }
      return c;
    }

    if (item.slot === 'parachute') {
      // Canopy dome + suspension lines + pack
      c.drawPoly(
        [
          [92, 232],
          [140, 136],
          [256, 108],
          [372, 136],
          [420, 232],
          [348, 214],
          [256, 224],
          [164, 214],
        ],
        p,
        outline,
        7,
        lighten(p, 0.25)
      );
      c.drawPoly([[208, 120], [256, 108], [304, 120], [286, 222], [226, 222]], a, outline, 4);
      for (const lx of [108, 176, 256, 336, 404]) {
        c.fillCapsule(lx, 222, 256, 366, 2.5, hexToRgb('#cbd5e1'));
      }
      c.fillRoundRect(232, 354, 48, 46, 10, a);
      return c;
    }

    if (item.slot === 'vehicle') {
      // Buggy side profile
      c.fillCapsule(146, 252, 214, 168, 10, a);
      c.fillCapsule(214, 168, 326, 176, 10, a);
      c.fillCapsule(326, 176, 376, 248, 10, a);
      c.drawPoly(
        [
          [94, 260],
          [166, 236],
          [340, 236],
          [418, 266],
          [414, 314],
          [94, 314],
        ],
        p,
        outline,
        7,
        lighten(p, 0.24)
      );
      c.fillRoundRect(160, 258, 194, 16, 5, a);
      // Wheels
      c.fillCircle(148, 322, 54, hexToRgb('#0f172a'));
      c.strokeCircle(148, 322, 50, 8, outline);
      c.fillCircle(148, 322, 26, a);
      c.fillCircle(364, 322, 54, hexToRgb('#0f172a'));
      c.strokeCircle(364, 322, 50, 8, outline);
      c.fillCircle(364, 322, 26, a);
      return c;
    }

    if (item.slot === 'pet') {
      if (id === 'pet_kitsune_drone') {
        // Ears
        c.drawPoly([[166, 206], [134, 100], [220, 166]], p, a, 6);
        c.drawPoly([[346, 206], [378, 100], [292, 166]], p, a, 6);
        // Cyber Fox Head
        c.fillEllipse(256, 254, 104, 86, p, lighten(p, 0.25));
        c.fillRoundRect(184, 230, 144, 48, 18, hexToRgb('#110a1f'));
        c.fillEllipse(218, 254, 18, 11, a);
        c.fillEllipse(294, 254, 18, 11, a);
        c.fillEllipse(256, 368, 66, 16, withAlpha(a, 180));
      } else if (id === 'pet_sakura_shiba') {
        c.drawPoly([[164, 202], [148, 112], [218, 162]], p, outline, 5);
        c.drawPoly([[348, 202], [364, 112], [294, 162]], p, outline, 5);
        c.fillEllipse(256, 246, 98, 86, p, lighten(p, 0.25));
        c.fillEllipse(256, 274, 72, 48, hexToRgb('#fef3c7'));
        c.fillCircle(220, 232, 11, hexToRgb('#0f172a'));
        c.fillCircle(292, 232, 11, hexToRgb('#0f172a'));
        c.fillCircle(256, 258, 12, hexToRgb('#0f172a'));
        // Sakura scarf + golden bell
        c.fillRoundRect(172, 314, 168, 36, 16, a);
        c.fillCircle(256, 356, 22, hexToRgb('#fbbf24'));
        drawSakuraPetal(c, 326, 332, 16, 0.3, lighten(a, 0.4));
      } else {
        // Mecha Night Owl
        c.drawPoly([[156, 176], [130, 106], [216, 152]], p, a, 5);
        c.drawPoly([[356, 176], [382, 106], [296, 152]], p, a, 5);
        c.fillEllipse(256, 260, 104, 114, p, lighten(p, 0.25));
        c.strokeCircle(216, 224, 34, 8, a);
        c.strokeCircle(296, 224, 34, 8, a);
        c.fillCircle(216, 224, 16, lighten(a, 0.5));
        c.fillCircle(296, 224, 16, lighten(a, 0.5));
        c.drawPoly([[240, 248], [272, 248], [256, 286]], hexToRgb('#fbbf24'), outline, 4);
      }
      return c;
    }

    if (item.slot === 'emote') {
      // Dynamic stylized silhouette performing emote + energy sparks
      c.fillCircle(256, 154, 38, lighten(p, 0.3));
      c.drawPoly([[200, 212], [312, 212], [294, 340], [218, 340]], p, a, 6);
      if (id === 'emote_salute') {
        c.fillCapsule(306, 224, 356, 186, 16, lighten(p, 0.2));
        c.fillCapsule(356, 186, 294, 148, 14, a);
        c.fillCapsule(204, 224, 166, 320, 15, p);
      } else if (id === 'emote_victory_flex') {
        c.fillCapsule(204, 220, 128, 134, 16, a);
        c.fillCapsule(308, 220, 384, 134, 16, a);
      } else {
        // Lightning surge
        c.fillCapsule(204, 220, 134, 154, 16, p);
        c.fillCapsule(308, 220, 378, 154, 16, p);
        c.fillCapsule(112, 114, 160, 232, 5, a);
        c.fillCapsule(400, 114, 352, 232, 5, a);
      }
      c.fillCircle(138, 132, 14, a);
      c.fillCircle(374, 132, 14, a);
      return c;
    }
  }

  // Extra Currencies, Tickets & In-Game Loot PNGs
  if (id === 'currency_coins') {
    const gold = hexToRgb('#f59e0b');
    drawCardBacking(c, gold, hexToRgb('#78350f'));
    c.fillCircle(256, 256, 126, gold, hexToRgb('#fde047'));
    c.strokeCircle(256, 256, 126, 8, hexToRgb('#92400e'));
    c.strokeCircle(256, 256, 98, 6, hexToRgb('#fef08a'));
    c.fillRoundRect(240, 186, 32, 140, 8, hexToRgb('#fef08a'));
    c.fillRoundRect(198, 240, 116, 32, 8, hexToRgb('#fef08a'));
    return c;
  }

  if (id === 'currency_diamonds') {
    const cyan = hexToRgb('#38bdf8');
    drawCardBacking(c, cyan, hexToRgb('#0c4a6e'));
    c.drawPoly([[166, 160], [346, 160], [408, 234], [256, 392], [104, 234]], cyan, hexToRgb('#e0f2fe'), 6, hexToRgb('#bae6fd'));
    c.drawPoly([[192, 160], [320, 160], [312, 234], [256, 392], [200, 234]], hexToRgb('#0284c7'), hexToRgb('#bae6fd'), 4, hexToRgb('#7dd3fc'));
    return c;
  }

  if (id === 'ticket_gold' || id === 'ticket_diamond' || id === 'ticket_event') {
    const col =
      id === 'ticket_gold'
        ? hexToRgb('#f59e0b')
        : id === 'ticket_diamond'
        ? hexToRgb('#38bdf8')
        : hexToRgb('#a855f7');
    drawCardBacking(c, col, darken(col, 0.65));
    c.fillRoundRect(92, 164, 328, 184, 20, col, lighten(col, 0.35));
    c.fillRoundRect(114, 184, 284, 144, 14, darken(col, 0.55));
    c.fillCircle(256, 256, 44, col);
    c.fillCircle(256, 256, 22, lighten(col, 0.6));
    return c;
  }

  if (id === 'loot_medkit') {
    const red = hexToRgb('#ef4444');
    drawCardBacking(c, hexToRgb('#10b981'), hexToRgb('#1e293b'));
    c.fillRoundRect(204, 134, 104, 42, 12, hexToRgb('#cbd5e1'));
    c.fillRoundRect(116, 168, 280, 208, 26, hexToRgb('#f8fafc'), hexToRgb('#ffffff'));
    c.fillRoundRect(234, 212, 44, 120, 8, red);
    c.fillRoundRect(196, 250, 120, 44, 8, red);
    return c;
  }

  if (id === 'loot_bandage') {
    const sky = hexToRgb('#38bdf8');
    drawCardBacking(c, sky, hexToRgb('#0f172a'));
    c.fillEllipse(256, 256, 120, 84, hexToRgb('#f1f5f9'), hexToRgb('#ffffff'));
    c.fillEllipse(290, 232, 54, 36, hexToRgb('#cbd5e1'));
    c.fillRoundRect(160, 240, 110, 34, 8, hexToRgb('#10b981'));
    return c;
  }

  if (id === 'loot_ammo') {
    const amber = hexToRgb('#f59e0b');
    drawCardBacking(c, amber, hexToRgb('#1e293b'));
    c.fillRoundRect(126, 164, 260, 206, 18, hexToRgb('#365314'), hexToRgb('#4d7c0f'));
    for (let i = 0; i < 4; i++) {
      c.fillRoundRect(168 + i * 48, 204, 24, 124, 8, amber, hexToRgb('#fde047'));
    }
    return c;
  }

  if (id === 'loot_armor') {
    return drawCustomItem('armor_vanguard_vest');
  }
  if (id === 'loot_helmet') {
    const slate = hexToRgb('#334155');
    const cyan = hexToRgb('#38bdf8');
    drawCardBacking(c, cyan, slate);
    c.fillEllipse(256, 256, 132, 120, slate, lighten(slate, 0.28));
    c.fillRoundRect(156, 246, 200, 46, 12, cyan);
    return c;
  }
  if (id === 'loot_backpack') {
    return drawCustomItem('pack_standard');
  }
  if (id === 'loot_crate') {
    const red = hexToRgb('#dc2626');
    const gold = hexToRgb('#fbbf24');
    drawCardBacking(c, gold, red);
    c.fillRoundRect(126, 152, 260, 224, 18, red, lighten(red, 0.25));
    c.fillRoundRect(126, 246, 260, 36, 4, gold);
    c.fillRoundRect(238, 152, 36, 224, 4, gold);
    return c;
  }

  throw new Error(`No renderer defined for item: ${id}`);
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const allIds = new Set<string>([
    ...CATALOG_ITEMS.map((i) => i.id),
    ...CHARACTERS.map((c) => c.id),
    ...Object.keys(WEAPONS),
    ...Object.keys(SCOPES),
    'currency_coins',
    'currency_diamonds',
    'ticket_gold',
    'ticket_diamond',
    'ticket_event',
    'loot_medkit',
    'loot_bandage',
    'loot_ammo',
    'loot_armor',
    'loot_helmet',
    'loot_backpack',
    'loot_crate',
  ]);

  let count = 0;
  for (const id of allIds) {
    const canvas = drawCustomItem(id);
    const buf = canvas.toDownsampledPngBuffer();
    const outPath = path.join(OUT_DIR, `${id}.png`);
    fs.writeFileSync(outPath, buf);
    count++;
  }

  console.log(`Generated ${count} item PNG files in ${OUT_DIR}`);
}

main();
