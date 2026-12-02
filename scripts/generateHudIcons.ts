import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SS = 1024; // 4x supersampling buffer
const OUT = 256; // 256x256 final transparent PNG
const OUT_DIR = path.resolve(process.cwd(), 'public/assets/hud');

type Pt = [number, number];

// Monochrome light grey-white matching the reference tactical shooter icons
const ICON_R = 208;
const ICON_G = 213;
const ICON_B = 219;

class MaskBuffer {
  alpha: Float32Array;
  w = SS;
  h = SS;

  constructor() {
    this.alpha = new Float32Array(SS * SS);
  }

  private setVal(x: number, y: number, cov: number, subtract = false) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const c = cov < 0 ? 0 : cov > 1 ? 1 : cov;
    if (c <= 0.001) return;
    const idx = y * this.w + x;
    if (subtract) {
      this.alpha[idx] = Math.max(0, this.alpha[idx] * (1 - c));
    } else {
      this.alpha[idx] = Math.max(this.alpha[idx], c);
    }
  }

  fillCircle(cx: number, cy: number, r: number, subtract = false) {
    const x0 = Math.max(0, Math.floor(cx - r - 2));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + r + 2));
    const y0 = Math.max(0, Math.floor(cy - r - 2));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + r + 2));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        const cov = Math.min(1, Math.max(0, r + 0.6 - d));
        if (cov > 0) this.setVal(x, y, cov, subtract);
      }
    }
  }

  fillEllipse(cx: number, cy: number, rx: number, ry: number, angleRad = 0, subtract = false) {
    const maxR = Math.max(rx, ry) + 4;
    const x0 = Math.max(0, Math.floor(cx - maxR));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + maxR));
    const y0 = Math.max(0, Math.floor(cy - maxR));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + maxR));
    const cos = Math.cos(-angleRad);
    const sin = Math.sin(-angleRad);
    const minR = Math.min(rx, ry);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dy = y - cy;
        const lx = dx * cos - dy * sin;
        const ly = dx * sin + dy * cos;
        const d = Math.hypot(lx / rx, ly / ry);
        const cov = Math.min(1, Math.max(0, (1 - d) * minR + 0.6));
        if (cov > 0) this.setVal(x, y, cov, subtract);
      }
    }
  }

  fillRoundRect(
    cx: number,
    cy: number,
    w: number,
    h: number,
    r: number,
    angleRad = 0,
    subtract = false
  ) {
    const hw = w * 0.5;
    const hh = h * 0.5;
    const rr = Math.min(r, hw, hh);
    const bound = Math.hypot(hw, hh) + 4;
    const x0 = Math.max(0, Math.floor(cx - bound));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + bound));
    const y0 = Math.max(0, Math.floor(cy - bound));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + bound));
    const cos = Math.cos(-angleRad);
    const sin = Math.sin(-angleRad);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = x - cx;
        const dy = y - cy;
        const lx = Math.abs(dx * cos - dy * sin) - (hw - rr);
        const ly = Math.abs(dx * sin + dy * cos) - (hh - rr);
        const outside = Math.hypot(Math.max(lx, 0), Math.max(ly, 0));
        const inside = Math.min(Math.max(lx, ly), 0);
        const sdf = outside + inside - rr;
        const cov = Math.min(1, Math.max(0, 0.6 - sdf));
        if (cov > 0) this.setVal(x, y, cov, subtract);
      }
    }
  }

  fillCapsule(x1: number, y1: number, x2: number, y2: number, thickness: number, subtract = false) {
    const r = thickness * 0.5;
    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - r - 2));
    const maxX = Math.min(this.w - 1, Math.ceil(Math.max(x1, x2) + r + 2));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - r - 2));
    const maxY = Math.min(this.h - 1, Math.ceil(Math.max(y1, y2) + r + 2));
    const vx = x2 - x1;
    const vy = y2 - y1;
    const lenSq = vx * vx + vy * vy || 1;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const t = Math.max(0, Math.min(1, ((x - x1) * vx + (y - y1) * vy) / lenSq));
        const px = x1 + vx * t;
        const py = y1 + vy * t;
        const d = Math.hypot(x - px, y - py);
        const cov = Math.min(1, Math.max(0, r + 0.6 - d));
        if (cov > 0) this.setVal(x, y, cov, subtract);
      }
    }
  }

  fillLineFlat(x1: number, y1: number, x2: number, y2: number, thickness: number, subtract = false) {
    const len = Math.hypot(x2 - x1, y2 - y1) || 1;
    const ux = (x2 - x1) / len;
    const uy = (y2 - y1) / len;
    const nx = -uy;
    const ny = ux;
    const hr = thickness * 0.5;
    this.fillPoly(
      [
        [x1 + nx * hr, y1 + ny * hr],
        [x2 + nx * hr, y2 + ny * hr],
        [x2 - nx * hr, y2 - ny * hr],
        [x1 - nx * hr, y1 - ny * hr],
      ],
      subtract
    );
  }

  strokeCircle(cx: number, cy: number, r: number, thickness: number, subtract = false) {
    const half = thickness * 0.5;
    const x0 = Math.max(0, Math.floor(cx - r - half - 2));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + r + half + 2));
    const y0 = Math.max(0, Math.floor(cy - r - half - 2));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + r + half + 2));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.abs(Math.hypot(x - cx, y - cy) - r);
        const cov = Math.min(1, Math.max(0, half + 0.6 - d));
        if (cov > 0) this.setVal(x, y, cov, subtract);
      }
    }
  }

  strokeArc(
    cx: number,
    cy: number,
    r: number,
    thickness: number,
    startRad: number,
    endRad: number,
    subtract = false
  ) {
    const half = thickness * 0.5;
    const x0 = Math.max(0, Math.floor(cx - r - half - 2));
    const x1 = Math.min(this.w - 1, Math.ceil(cx + r + half + 2));
    const y0 = Math.max(0, Math.floor(cy - r - half - 2));
    const y1 = Math.min(this.h - 1, Math.ceil(cy + r + half + 2));
    const norm = (a: number) => {
      let v = a % (Math.PI * 2);
      if (v < 0) v += Math.PI * 2;
      return v;
    };
    const s = norm(startRad);
    const span = norm(endRad - startRad);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.abs(Math.hypot(x - cx, y - cy) - r);
        if (d > half + 1.2) continue;
        const ang = norm(Math.atan2(y - cy, x - cx));
        const rel = norm(ang - s);
        if (rel > span + 0.015) continue;
        const edgeAng = Math.min(rel, span - rel) * r;
        const angCov = Math.min(1, Math.max(0, edgeAng + 0.6));
        const radCov = Math.min(1, Math.max(0, half + 0.6 - d));
        const cov = radCov * angCov;
        if (cov > 0) this.setVal(x, y, cov, subtract);
      }
    }
  }

  fillPoly(pts: Pt[], subtract = false) {
    if (pts.length < 3) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
    const x0 = Math.max(0, Math.floor(minX - 2));
    const x1 = Math.min(this.w - 1, Math.ceil(maxX + 2));
    const y0 = Math.max(0, Math.floor(minY - 2));
    const y1 = Math.min(this.h - 1, Math.ceil(maxY + 2));
    const n = pts.length;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        let inside = false;
        let minEdgeDist = Infinity;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const [xi, yi] = pts[i];
          const [xj, yj] = pts[j];
          if ((yi > y) !== (yj > y)) {
            const xInt = ((xj - xi) * (y - yi)) / (yj - yi) + xi;
            if (x < xInt) inside = !inside;
          }
          const vx = xj - xi;
          const vy = yj - yi;
          const lenSq = vx * vx + vy * vy || 1;
          const t = Math.max(0, Math.min(1, ((x - xi) * vx + (y - yi) * vy) / lenSq));
          const d = Math.hypot(x - (xi + vx * t), y - (yi + vy * t));
          if (d < minEdgeDist) minEdgeDist = d;
        }
        const sdf = inside ? -minEdgeDist : minEdgeDist;
        const cov = Math.min(1, Math.max(0, 0.55 - sdf));
        if (cov > 0) this.setVal(x, y, cov, subtract);
      }
    }
  }
}

function rotatePts(pts: Pt[], cx: number, cy: number, rad: number): Pt[] {
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return pts.map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos];
  });
}

function encodePngRgba(width: number, height: number, rgba: Uint8Array): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const makeChunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter None
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * stride + 1);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function writeDownsampledPng(mask: MaskBuffer, filename: string) {
  const out = new Uint8Array(OUT * OUT * 4);
  const scale = SS / OUT; // 4
  const samples = scale * scale; // 16
  for (let oy = 0; oy < OUT; oy++) {
    for (let ox = 0; ox < OUT; ox++) {
      let sumA = 0;
      for (let sy = 0; sy < scale; sy++) {
        const y = oy * scale + sy;
        const row = y * SS;
        for (let sx = 0; sx < scale; sx++) {
          sumA += mask.alpha[row + ox * scale + sx];
        }
      }
      const avgA = sumA / samples;
      const a255 = Math.max(0, Math.min(255, Math.round(avgA * 255)));
      const idx = (oy * OUT + ox) * 4;
      if (a255 > 0) {
        out[idx] = ICON_R;
        out[idx + 1] = ICON_G;
        out[idx + 2] = ICON_B;
        out[idx + 3] = a255;
      }
    }
  }
  const png = encodePngRgba(OUT, OUT, out);
  const target = path.join(OUT_DIR, filename);
  fs.writeFileSync(target, png);
  console.log(`Generated ${filename} (${png.length} bytes, ${OUT}x${OUT})`);
}

/* ==================== 1. FIRE (Diagonal Rifle Bullet + Dynamic Muzzle Shards) ==================== */
function buildFireIcon(): MaskBuffer {
  const m = new MaskBuffer();
  const cx = 512;
  const cy = 512;
  const rot = Math.PI * 0.25; // pointing top-left

  // Slender tactical rifle cartridge centered around (512, 512)
  const bulletLocal: Pt[] = [
    [220, 512], // sharp tip
    [282, 484],
    [348, 478],
    [398, 488],
    [442, 476],
    [702, 476],
    [716, 484],
    [716, 540],
    [702, 548],
    [442, 548],
    [398, 536],
    [348, 546],
    [282, 540],
  ];
  m.fillPoly(rotatePts(bulletLocal, cx, cy, rot));

  // Rear casing rim
  const rimLocal: Pt[] = [
    [732, 478],
    [764, 478],
    [764, 546],
    [732, 546],
  ];
  m.fillPoly(rotatePts(rimLocal, cx, cy, rot));

  // Sharp spiky muzzle/impact burst wings matching reference Row 1 Col 1
  const topWing1: Pt[] = [
    [470, 444],
    [605, 250],
    [592, 365],
    [685, 295],
    [625, 428],
    [522, 452],
  ];
  const topWing2: Pt[] = [
    [615, 450],
    [775, 365],
    [695, 448],
  ];

  const botWing1: Pt[] = [
    [470, 580],
    [605, 774],
    [592, 659],
    [685, 729],
    [625, 596],
    [522, 572],
  ];
  const botWing2: Pt[] = [
    [615, 574],
    [775, 659],
    [695, 576],
  ];

  const tailSpark1: Pt[] = [
    [770, 464],
    [842, 412],
    [794, 488],
  ];
  const tailSpark2: Pt[] = [
    [770, 560],
    [842, 612],
    [794, 536],
  ];

  for (const poly of [topWing1, topWing2, botWing1, botWing2, tailSpark1, tailSpark2]) {
    m.fillPoly(rotatePts(poly, cx, cy, rot));
  }
  return m;
}

/* ==================== 2. AIM (Precision Crosshair) ==================== */
function buildAimIcon(): MaskBuffer {
  const m = new MaskBuffer();
  const cx = 512;
  const cy = 512;
  m.strokeCircle(cx, cy, 224, 34);
  // Four cardinal ticks crossing the ring without touching center dot
  m.fillLineFlat(cx, 182, cx, 412, 34);
  m.fillLineFlat(cx, 612, cx, 842, 34);
  m.fillLineFlat(182, cy, 412, cy, 34);
  m.fillLineFlat(612, cy, 842, cy, 34);
  // Center precision dot
  m.fillCircle(cx, cy, 34);
  return m;
}

/* ==================== 3. RELOAD (Bullet + Circular Arrows) ==================== */
function buildReloadIcon(): MaskBuffer {
  const m = new MaskBuffer();
  const cx = 512;
  const cy = 512;

  // Horizontal rifle cartridge in center pointing left
  const bullet: Pt[] = [
    [195, 512],
    [258, 480],
    [340, 474],
    [438, 474],
    [474, 462],
    [760, 462],
    [760, 562],
    [474, 562],
    [438, 550],
    [340, 550],
    [258, 544],
  ];
  m.fillPoly(bullet);
  // Extractor groove + base rim
  m.fillRoundRect(806, 512, 34, 104, 8);
  m.fillRoundRect(775, 512, 30, 82, 0);

  // Top curved reload arrow (clockwise from upper-left to upper-right)
  const r = 218;
  const stroke = 38;
  const topStart = -Math.PI * 0.72;
  const topEnd = -Math.PI * 0.28;
  m.strokeArc(cx, cy, r, stroke, topStart, topEnd);
  // Arrowhead at topEnd
  const tx = cx + Math.cos(topEnd) * r;
  const ty = cy + Math.sin(topEnd) * r;
  const tAng = topEnd + Math.PI * 0.5;
  m.fillPoly(
    rotatePts(
      [
        [tx + 54, ty],
        [tx - 24, ty - 48],
        [tx - 24, ty + 48],
      ],
      tx,
      ty,
      tAng
    )
  );

  // Bottom curved reload arrow (clockwise from lower-right to lower-left)
  const botStart = Math.PI * 0.28;
  const botEnd = Math.PI * 0.72;
  m.strokeArc(cx, cy, r, stroke, botStart, botEnd);
  const bx = cx + Math.cos(botEnd) * r;
  const by = cy + Math.sin(botEnd) * r;
  const bAng = botEnd + Math.PI * 0.5;
  m.fillPoly(
    rotatePts(
      [
        [bx + 54, by],
        [bx - 24, by - 48],
        [bx - 24, by + 48],
      ],
      bx,
      by,
      bAng
    )
  );

  return m;
}

/* ==================== 4. GRENADE (Tactical Frag Grenade) ==================== */
function buildGrenadeIcon(): MaskBuffer {
  const m = new MaskBuffer();
  const cx = 496;
  const cy = 544;
  const tilt = -Math.PI * 0.23; // tilted ~41 deg

  // Grenade oval body
  m.fillEllipse(cx, cy, 174, 218, tilt);

  // Diagonal clean waist groove across grenade body (matching Row 2 Col 1)
  m.fillRoundRect(cx, cy, 380, 26, 4, tilt, true);

  // Fuze collar neck at top of grenade
  const collarCenter = rotatePts([[cx, cy - 228]], cx, cy, tilt)[0];
  m.fillRoundRect(collarCenter[0], collarCenter[1], 112, 58, 14, tilt);

  // Top striker head
  const headCenter = rotatePts([[cx, cy - 266]], cx, cy, tilt)[0];
  m.fillRoundRect(headCenter[0], headCenter[1], 132, 38, 12, tilt);

  // Safety spoon / lever curving down along the right side
  const spoonPts = rotatePts(
    [
      [cx + 60, cy - 266],
      [cx + 142, cy - 256],
      [cx + 216, cy - 172],
      [cx + 236, cy - 28],
      [cx + 206, cy + 122],
      [cx + 172, cy + 112],
      [cx + 198, cy - 24],
      [cx + 180, cy - 150],
      [cx + 122, cy - 218],
      [cx + 58, cy - 230],
    ],
    cx,
    cy,
    tilt
  );
  m.fillPoly(spoonPts);

  return m;
}

/* ==================== 5. MEDKIT (Medical Bag with Cutout Plus) ==================== */
function buildMedkitIcon(): MaskBuffer {
  const m = new MaskBuffer();
  const cx = 512;
  const cy = 556;

  // Top handle with cutout
  m.fillRoundRect(cx, 304, 232, 110, 38);
  m.fillRoundRect(cx, 314, 148, 62, 18, 0, true);

  // Main medical bag body
  m.fillRoundRect(cx, cy, 564, 412, 60);

  // Bold plus (+) cutout in exact center of bag
  m.fillRoundRect(cx, cy, 210, 68, 8, 0, true);
  m.fillRoundRect(cx, cy, 68, 210, 8, 0, true);

  return m;
}

/* ==================== 6. INVENTORY (Tactical Gear Pouch) ==================== */
function buildInventoryIcon(): MaskBuffer {
  const m = new MaskBuffer();
  const cx = 512;
  const cy = 512;

  // Main rounded rectangular utility pouch
  m.fillRoundRect(cx, cy, 412, 540, 74);

  // V-shaped envelope flap seam cutout
  const seamWidth = 22;
  m.fillCapsule(300, 320, cx, 492, seamWidth, true);
  m.fillCapsule(724, 320, cx, 492, seamWidth, true);

  // Circular clasp button cutout ring + inner dot
  m.fillCircle(cx, 444, 42, true);
  m.fillCircle(cx, 444, 22, false);

  return m;
}

/* ==================== 7. JUMP (Jumping Soldier + Up Arrow) ==================== */
function buildJumpIcon(): MaskBuffer {
  const m = new MaskBuffer();

  // Soldier on left side (centered around x=410)
  // Helmeted head
  m.fillCircle(428, 302, 54);
  // Torso
  m.fillCapsule(432, 376, 405, 535, 76);
  // Front bent leg (mid-air)
  m.fillCapsule(405, 535, 360, 622, 54);
  m.fillCapsule(360, 622, 424, 712, 48);
  m.fillCapsule(424, 712, 396, 738, 36);
  // Back bent leg (tucked)
  m.fillCapsule(424, 535, 486, 616, 52);
  m.fillCapsule(486, 616, 466, 704, 46);
  m.fillCapsule(466, 704, 502, 728, 34);
  // Arms holding angled rifle
  m.fillCapsule(408, 412, 355, 480, 40);
  m.fillCapsule(355, 480, 385, 506, 36);
  // Rifle aimed forward-down-left
  m.fillLineFlat(242, 566, 472, 438, 22);
  m.fillLineFlat(222, 577, 255, 559, 12);

  // Bold Up Arrow on right side (x=665)
  m.fillLineFlat(665, 624, 665, 398, 48);
  m.fillPoly([
    [665, 290],
    [588, 404],
    [742, 404],
  ]);

  return m;
}

/* ==================== 8. CROUCH (Kneeling Soldier Aiming Rifle) ==================== */
function buildCrouchIcon(): MaskBuffer {
  const m = new MaskBuffer();

  // Helmeted head
  m.fillCircle(505, 348, 56);
  // Slightly leaning tactical torso
  m.fillCapsule(505, 424, 505, 576, 82);
  // Arms raised forward aiming left
  m.fillCapsule(485, 444, 402, 472, 42);
  m.fillCapsule(402, 472, 358, 442, 36);
  // Rifle horizontal pointing left
  m.fillLineFlat(228, 434, 468, 434, 22);
  m.fillLineFlat(206, 434, 240, 434, 12);
  // Rifle magazine
  m.fillLineFlat(338, 434, 348, 472, 16);

  // Front bent leg (foot planted forward-left)
  m.fillCapsule(488, 576, 408, 594, 56);
  m.fillCapsule(408, 594, 408, 706, 52);
  m.fillCapsule(408, 706, 368, 708, 36);

  // Back kneeling leg (knee on ground, lower leg extending right)
  m.fillCapsule(520, 576, 535, 700, 54);
  m.fillCapsule(535, 700, 650, 700, 48);
  m.fillCapsule(650, 700, 668, 668, 34);

  return m;
}

/* ==================== 9. PRONE (Soldier Lying Flat Aiming Rifle) ==================== */
function buildProneIcon(): MaskBuffer {
  const m = new MaskBuffer();

  // Raised head on left
  m.fillCircle(364, 452, 50);
  // Chest / shoulders angled down into flat body
  m.fillCapsule(388, 526, 540, 544, 72);
  // Waist & legs flat horizontally to the right
  m.fillCapsule(540, 544, 788, 554, 58);
  // Raised boot heel at far right
  m.fillCapsule(782, 554, 816, 526, 38);

  // Supporting elbow & arm aiming rifle forward
  m.fillCapsule(378, 522, 326, 558, 38);
  m.fillCapsule(326, 558, 294, 520, 34);

  // Long rifle barrel pointing left
  m.fillLineFlat(168, 514, 396, 514, 20);
  m.fillLineFlat(148, 514, 178, 514, 11);
  m.fillLineFlat(276, 514, 282, 544, 14);

  return m;
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  writeDownsampledPng(buildFireIcon(), 'icon_fire.png');
  writeDownsampledPng(buildAimIcon(), 'icon_aim.png');
  writeDownsampledPng(buildReloadIcon(), 'icon_reload.png');
  writeDownsampledPng(buildGrenadeIcon(), 'icon_grenade.png');
  writeDownsampledPng(buildMedkitIcon(), 'icon_medkit.png');
  writeDownsampledPng(buildInventoryIcon(), 'icon_inventory.png');
  writeDownsampledPng(buildJumpIcon(), 'icon_jump.png');
  writeDownsampledPng(buildCrouchIcon(), 'icon_crouch.png');
  writeDownsampledPng(buildProneIcon(), 'icon_prone.png');
}

main();
