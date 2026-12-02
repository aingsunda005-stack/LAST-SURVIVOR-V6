import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { isLowQualityPreset, normalizeGraphicsPreset } from '../game/performance';
import { PlayerSettings } from '../game/types';

export function detectSoftwareWebGL(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

export function getEffectiveTextureSize(settings: PlayerSettings, isSoftwareGl = false): 128 | 256 {
  if (isSoftwareGl || isLowQualityPreset(settings) || settings.textureQuality === 'Low') {
    return 128;
  }
  return 256;
}

export function applyRuntimeRendererSettings(
  renderer: THREE.WebGLRenderer,
  settings: PlayerSettings,
  resolutionScaleOverride?: number,
  isSoftwareGl = false,
  forceDisableShadows = false
): void {
  const lowQ = isLowQualityPreset(settings);
  const dprCap = lowQ ? 1.25 : 2;
  const effScale = Math.max(
    0.55,
    Math.min(1.0, resolutionScaleOverride ?? settings.resolutionScale ?? 0.85)
  );
  const targetRatio = isSoftwareGl
    ? 1
    : Math.max(0.55, Math.min(window.devicePixelRatio || 1, dprCap) * effScale);
  if (Math.abs(renderer.getPixelRatio() - targetRatio) > 0.02) {
    renderer.setPixelRatio(targetRatio);
  }
  const enableShadows =
    !isSoftwareGl && !forceDisableShadows && !lowQ && settings.shadowQuality !== 'Off';
  renderer.shadowMap.enabled = enableShadows;
  renderer.shadowMap.type =
    settings.shadowQuality === 'Low' ? THREE.BasicShadowMap : THREE.PCFSoftShadowMap;
}

export function createConfiguredRenderer(
  container: HTMLElement,
  settings: PlayerSettings,
  isSoftwareGl: boolean
): THREE.WebGLRenderer {
  const lowQ = isLowQualityPreset(settings);
  const canonical = normalizeGraphicsPreset(settings.graphicsPreset);
  const antialias =
    !isSoftwareGl && !lowQ && canonical !== 'Medium' && settings.antiAliasing;
  const renderer = new THREE.WebGLRenderer({
    antialias,
    powerPreference: lowQ ? 'low-power' : 'high-performance',
    preserveDrawingBuffer: isSoftwareGl,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.1;

  applyRuntimeRendererSettings(renderer, settings, settings.resolutionScale, isSoftwareGl);
  renderer.setSize(
    container.clientWidth || window.innerWidth,
    container.clientHeight || window.innerHeight
  );

  container.innerHTML = '';
  container.appendChild(renderer.domElement);
  return renderer;
}

export function applyEnvironmentMap(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  lowEnd = false
): THREE.Texture {
  if (lowEnd) {
    // Low-end / software WebGL skips heavy PMREM RoomEnvironment generation to prevent RAM spikes & startup lag
    return new THREE.Texture();
  }
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;
  pmrem.dispose();
  return envTex;
}

export function afterDraw(
  renderer: THREE.WebGLRenderer,
  cb: () => void,
  registerHandle: (id: number) => void
) {
  const gl = renderer.getContext() as WebGL2RenderingContext;
  if (!gl || typeof gl.fenceSync !== 'function') {
    registerHandle(window.setTimeout(cb, 80));
    return;
  }
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  const poll = () => {
    const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
    if (state === gl.UNSIGNALED) {
      registerHandle(window.setTimeout(poll, 5));
    } else {
      if (sync) gl.deleteSync(sync);
      registerHandle(window.setTimeout(cb, 80));
    }
  };
  registerHandle(window.setTimeout(poll, 5));
}

export function createManagedFrameLoop(params: {
  renderer: THREE.WebGLRenderer;
  isSoftwareGl: boolean;
  getTargetFps: () => number;
  isPaused?: () => boolean;
  onFrame: (dtSec: number, elapsedSec: number, nowMs: number) => void;
}): () => void {
  const { renderer, isSoftwareGl, getTargetFps, isPaused, onFrame } = params;
  let disposed = false;
  let rafId = 0;
  let timerId = 0;
  const startMs = performance.now();
  let lastAcceptedMs = startMs;
  let pausedAccumMs = 0;
  let hiddenSinceMs: number | null = typeof document !== 'undefined' && document.hidden ? startMs : null;

  const schedule = () => {
    if (disposed) return;
    if (isSoftwareGl) {
      afterDraw(renderer, step, (id) => {
        timerId = id;
      });
    } else {
      rafId = window.requestAnimationFrame(step);
    }
  };

  const step = () => {
    if (disposed) return;
    const nowMs = performance.now();

    if (typeof document !== 'undefined' && document.hidden) {
      if (hiddenSinceMs === null) hiddenSinceMs = nowMs;
      timerId = window.setTimeout(step, 250);
      return;
    }
    if (hiddenSinceMs !== null) {
      pausedAccumMs += nowMs - hiddenSinceMs;
      hiddenSinceMs = null;
      lastAcceptedMs = nowMs;
    }

    const targetFps = Math.max(15, Math.min(120, getTargetFps() || 60));
    const minIntervalMs = 1000 / targetFps;
    const elapsedSinceLast = nowMs - lastAcceptedMs;
    if (!isSoftwareGl && targetFps !== 60 && elapsedSinceLast + 1.5 < minIntervalMs) {
      rafId = window.requestAnimationFrame(step);
      return;
    }

    const dtSec = Math.min(Math.max((nowMs - lastAcceptedMs) / 1000, 0.001), 0.05);
    lastAcceptedMs = nowMs;
    const elapsedSec = Math.max(0, (nowMs - startMs - pausedAccumMs) / 1000);

    if (!isPaused?.()) {
      onFrame(dtSec, elapsedSec, nowMs);
    }
    schedule();
  };

  const onVisibility = () => {
    if (disposed) return;
    if (document.hidden) {
      hiddenSinceMs = performance.now();
    } else {
      if (hiddenSinceMs !== null) {
        pausedAccumMs += performance.now() - hiddenSinceMs;
        hiddenSinceMs = null;
      }
      lastAcceptedMs = performance.now();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  if (isSoftwareGl) {
    onFrame(0.016, 0, startMs);
    afterDraw(renderer, step, (id) => {
      timerId = id;
    });
  } else {
    rafId = window.requestAnimationFrame(step);
  }

  return () => {
    disposed = true;
    window.cancelAnimationFrame(rafId);
    window.clearTimeout(timerId);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
  };
}

function createScaledCanvas256(size = 256): {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
} {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  if (size !== 256) {
    ctx.scale(size / 256, size / 256);
  }
  return { canvas, ctx };
}

export function makeContactShadowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(64, 64, 6, 64, 64, 60);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.72)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.32)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function makeRoadAsphaltTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#272c35';
  ctx.fillRect(0, 0, 256, 256);
  for (let i = 0; i < (size <= 128 ? 600 : 1600); i++) {
    const v = 32 + Math.floor(Math.random() * 24);
    ctx.fillStyle = `rgb(${v},${v + 2},${v + 6})`;
    ctx.fillRect(Math.random() * 256, Math.random() * 256, 2, 2);
  }
  // Dashed center line
  ctx.fillStyle = '#e5a93c';
  ctx.fillRect(124, 16, 8, 92);
  ctx.fillRect(124, 144, 8, 92);
  // Edge shoulder lines
  ctx.fillStyle = '#94a3b8';
  ctx.fillRect(10, 0, 5, 256);
  ctx.fillRect(241, 0, 5, 256);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeWoodPlankTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#7c5534';
  ctx.fillRect(0, 0, 256, 256);
  for (let y = 0; y < 256; y += 32) {
    ctx.fillStyle = y % 64 === 0 ? '#6e492c' : '#855c39';
    ctx.fillRect(0, y, 256, 30);
    ctx.fillStyle = '#4a301b';
    ctx.fillRect(0, y + 30, 256, 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeCorrugatedMetalTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  for (let x = 0; x < 256; x += 16) {
    const grad = ctx.createLinearGradient(x, 0, x + 16, 0);
    grad.addColorStop(0, '#334155');
    grad.addColorStop(0.5, '#64748b');
    grad.addColorStop(1, '#1e293b');
    ctx.fillStyle = grad;
    ctx.fillRect(x, 0, 16, 256);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeSurfaceBumpTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(128, 128);
  for (let i = 0; i < img.data.length; i += 4) {
    const val = 100 + Math.floor(Math.random() * 56);
    img.data[i] = val;
    img.data[i + 1] = val;
    img.data[i + 2] = val;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeBoneTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  // Warm aged ivory calcium gradient
  const baseGrad = ctx.createLinearGradient(0, 0, 256, 256);
  baseGrad.addColorStop(0, '#ebe3cf');
  baseGrad.addColorStop(0.5, '#dfd4ba');
  baseGrad.addColorStop(1, '#cfc0a0');
  ctx.fillStyle = baseGrad;
  ctx.fillRect(0, 0, 256, 256);

  // Subtle osteon & mineral mottling
  let seed = 48271;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  for (let i = 0; i < 420; i++) {
    const x = rand() * 256;
    const y = rand() * 256;
    const r = 3 + rand() * 14;
    ctx.fillStyle = rand() > 0.5 ? 'rgba(138, 118, 86, 0.08)' : 'rgba(255, 250, 240, 0.12)';
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Longitudinal periosteum striations
  ctx.lineWidth = 1;
  for (let i = 0; i < 180; i++) {
    const x = rand() * 256;
    const y = rand() * 256;
    const len = 12 + rand() * 34;
    ctx.strokeStyle = rand() > 0.35 ? 'rgba(116, 98, 70, 0.14)' : 'rgba(255, 253, 245, 0.18)';
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + (rand() - 0.5) * 3, y + len);
    ctx.stroke();
  }

  // Hairline bone fissures & cranial sutures
  ctx.strokeStyle = 'rgba(72, 58, 42, 0.28)';
  ctx.lineWidth = 1.1;
  for (let c = 0; c < 14; c++) {
    let cx = rand() * 256;
    let cy = rand() * 256;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    for (let s = 0; s < 5; s++) {
      cx += (rand() - 0.5) * 22;
      cy += (rand() - 0.5) * 22;
      ctx.lineTo(cx, cy);
    }
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeBoneBumpTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(128, 128);
  let seed = 19283;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let y = 0; y < 128; y++) {
    for (let x = 0; x < 128; x++) {
      const idx = (y * 128 + x) * 4;
      const fiber = Math.sin(x * 0.45) * 14 + Math.cos(y * 0.18) * 10;
      const pore = rand() > 0.94 ? -36 : (rand() - 0.5) * 28;
      const v = Math.max(40, Math.min(240, Math.round(145 + fiber + pore)));
      img.data[idx] = v;
      img.data[idx + 1] = v;
      img.data[idx + 2] = v;
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makePlasterWallTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#e7e2d8';
  ctx.fillRect(0, 0, 256, 256);

  let seed = 73129;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let i = 0; i < (size <= 128 ? 260 : 650); i++) {
    const shade = 206 + Math.floor(rand() * 34);
    ctx.fillStyle = `rgba(${shade},${shade - 4},${shade - 10},0.28)`;
    ctx.fillRect(rand() * 256, rand() * 256, 4 + rand() * 14, 3 + rand() * 10);
  }
  ctx.fillStyle = 'rgba(100,90,78,0.16)';
  ctx.fillRect(0, 0, 256, 10);
  ctx.fillRect(0, 240, 256, 16);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeBrickWallTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#8b8378';
  ctx.fillRect(0, 0, 256, 256);

  let seed = 91823;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  const rows = 8;
  const cols = 4;
  const rh = 256 / rows;
  const cw = 256 / cols;
  for (let r = 0; r < rows; r++) {
    const offset = (r % 2) * (cw * 0.5);
    for (let c = -1; c <= cols; c++) {
      const rCol = 132 + Math.floor(rand() * 36);
      const gCol = 66 + Math.floor(rand() * 24);
      const bCol = 48 + Math.floor(rand() * 18);
      ctx.fillStyle = `rgb(${rCol},${gCol},${bCol})`;
      ctx.fillRect(c * cw + offset + 2, r * rh + 2, cw - 4, rh - 4);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeCobbleRoadTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#475569';
  ctx.fillRect(0, 0, 256, 256);

  let seed = 42197;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const step = 32;
  for (let y = 0; y < 256; y += step) {
    const rowOff = ((y / step) % 2) * 16;
    for (let x = -step; x < 256 + step; x += step) {
      const v = 92 + Math.floor(rand() * 44);
      ctx.fillStyle = `rgb(${v + 4},${v},${v - 6})`;
      ctx.fillRect(x + rowOff + 2, y + 2, step - 4, step - 4);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeRunwayTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#1f2937';
  ctx.fillRect(0, 0, 256, 256);

  for (let i = 0; i < (size <= 128 ? 350 : 900); i++) {
    const v = 28 + (i % 18);
    ctx.fillStyle = `rgb(${v},${v + 4},${v + 8})`;
    ctx.fillRect((i * 37) % 256, (i * 53) % 256, 2, 2);
  }
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(10, 0, 6, 256);
  ctx.fillRect(240, 0, 6, 256);
  ctx.fillRect(123, 20, 10, 88);
  ctx.fillRect(123, 148, 10, 88);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeMetalPanelTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#cbd5e1';
  ctx.fillRect(0, 0, 256, 256);

  ctx.strokeStyle = '#64748b';
  ctx.lineWidth = 3;
  for (let p = 0; p < 256; p += 64) {
    ctx.strokeRect(p + 1, 1, 62, 126);
    ctx.strokeRect(p + 1, 129, 62, 126);
  }
  ctx.fillStyle = '#94a3b8';
  for (let y = 16; y < 256; y += 128) {
    for (let x = 16; x < 256; x += 64) {
      ctx.fillRect(x, y, 4, 4);
      ctx.fillRect(x + 32, y, 4, 4);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeSandTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#dec998';
  ctx.fillRect(0, 0, 256, 256);

  let seed = 31415;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let i = 0; i < (size <= 128 ? 800 : 2400); i++) {
    const v = 195 + Math.floor(rand() * 45);
    ctx.fillStyle = `rgba(${v},${v - 18},${v - 54},0.45)`;
    ctx.fillRect(rand() * 256, rand() * 256, 2 + rand() * 3, 1 + rand() * 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeRockTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#64707d';
  ctx.fillRect(0, 0, 256, 256);

  let seed = 88231;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  for (let i = 0; i < (size <= 128 ? 160 : 380); i++) {
    const shade = 72 + Math.floor(rand() * 68);
    ctx.fillStyle = `rgba(${shade},${shade + 4},${shade + 9},0.42)`;
    ctx.fillRect(rand() * 256, rand() * 256, 6 + rand() * 24, 3 + rand() * 12);
  }
  ctx.strokeStyle = 'rgba(30, 38, 48, 0.35)';
  ctx.lineWidth = 1.5;
  for (let y = 16; y < 256; y += 34) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(256, y + (rand() - 0.5) * 14);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeRoofTileTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#9a3412';
  ctx.fillRect(0, 0, 256, 256);
  for (let y = 0; y < 256; y += 24) {
    ctx.fillStyle = (y / 24) % 2 === 0 ? '#7c2d12' : '#b45309';
    ctx.fillRect(0, y, 256, 20);
    ctx.fillStyle = '#451a03';
    ctx.fillRect(0, y + 20, 256, 4);
  }
  for (let x = 0; x < 256; x += 32) {
    ctx.fillStyle = 'rgba(0,0,0,0.14)';
    ctx.fillRect(x, 0, 2, 256);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export function makeOceanSurfaceTexture(size = 256): THREE.CanvasTexture {
  const { canvas, ctx } = createScaledCanvas256(size);
  ctx.fillStyle = '#808080';
  ctx.fillRect(0, 0, 256, 256);

  // Seamless periodic ocean wave swells & capillary ripples (tileable across 256x256)
  const img = ctx.getImageData(0, 0, size, size);
  const twoPi = Math.PI * 2;
  for (let y = 0; y < size; y++) {
    const v = (y / size) * twoPi;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * twoPi;
      const w1 =
        Math.sin(u * 2 + Math.cos(v * 2) * 0.8) * 0.35 +
        Math.cos(v * 3 - Math.sin(u * 2) * 0.7) * 0.3 +
        Math.sin((u + v) * 4) * 0.2 +
        Math.cos((u - v * 2) * 5) * 0.15;
      const w2 =
        Math.cos(u * 5 + v * 3) * 0.4 +
        Math.sin(u * 3 - v * 6) * 0.35 +
        Math.cos((u + v) * 8) * 0.25;
      const r = Math.max(0, Math.min(255, Math.round(128 + w1 * 92)));
      const g = Math.max(0, Math.min(255, Math.round(128 + w2 * 92)));
      const idx = (y * size + x) * 4;
      img.data[idx] = r;
      img.data[idx + 1] = g;
      img.data[idx + 2] = Math.round((r + g) * 0.5);
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export interface OceanWaterUniforms {
  uTime: { value: number };
  uSeaHorizonColor: { value: THREE.Color };
  uHorizonColor: { value: THREE.Color };
  uWaveTex: { value: THREE.Texture };
}

export function createOceanWaterMaterial(waveTex?: THREE.Texture): {
  material: THREE.MeshStandardMaterial;
  uniforms: OceanWaterUniforms;
} {
  const resolvedTex = waveTex ?? makeOceanSurfaceTexture(256);
  const uniforms: OceanWaterUniforms = {
    uTime: { value: 0 },
    uSeaHorizonColor: { value: new THREE.Color(0x3b637f) },
    uHorizonColor: { value: new THREE.Color(0xd8d6c7) },
    uWaveTex: { value: resolvedTex },
  };
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    bumpMap: resolvedTex,
    bumpScale: 0.06,
    roughness: 0.16,
    metalness: 0.48,
    transparent: true,
    opacity: 0.94,
  });

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uSeaHorizonColor = uniforms.uSeaHorizonColor;
    shader.uniforms.uHorizonColor = uniforms.uHorizonColor;
    shader.uniforms.uWaveTex = uniforms.uWaveTex;
    shader.vertexShader =
      `
      attribute float aDepth;
      varying float vDepth;
      varying vec3 vWaterWorld;
      uniform float uTime;
      ` +
      shader.vertexShader
        .replace(
          '#include <begin_vertex>',
          `
          #include <begin_vertex>
          vDepth = aDepth;
          float radialDist = length(position.xz);
          float shoreDamp = clamp(aDepth / 1.4, 0.12, 1.0);
          float farWaveDamp = 1.0 - smoothstep(260.0, 950.0, radialDist);
          float wave = (
            sin(position.x * 0.16 + uTime * 1.45) * 0.08 +
            cos(position.z * 0.19 - uTime * 1.15) * 0.07 +
            sin((position.x - position.z) * 0.09 + uTime * 0.95) * 0.05
          ) * shoreDamp * farWaveDamp;
          transformed.y += wave;
          vWaterWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;
          `
        );

    shader.fragmentShader =
      `
      varying float vDepth;
      varying vec3 vWaterWorld;
      uniform float uTime;
      uniform vec3 uSeaHorizonColor;
      uniform vec3 uHorizonColor;
      uniform sampler2D uWaveTex;
      ` +
      shader.fragmentShader
        .replace(
          '#include <color_fragment>',
          `
          #include <color_fragment>
          float radialDist = length(vWaterWorld.xz);
          float shallow = 1.0 - smoothstep(0.0, 2.5, max(0.0, vDepth));
          vec3 deepSea = vec3(0.04, 0.25, 0.40);
          vec3 turquoise = vec3(0.095, 0.56, 0.66);
          vec3 surfColor = mix(deepSea, turquoise, shallow);

          vec2 uvA = vWaterWorld.xz * 0.038 + vec2(uTime * 0.022, uTime * 0.015);
          vec2 uvB = vWaterWorld.xz * 0.085 - vec2(uTime * 0.028, -uTime * 0.021);
          float texWaveA = texture2D(uWaveTex, uvA).r;
          float texWaveB = texture2D(uWaveTex, uvB).g;
          float waveTexMix = (texWaveA * 0.58 + texWaveB * 0.42) - 0.5;

          float waveVis = 1.0 - smoothstep(320.0, 1300.0, radialDist);
          float ripple = sin(vWaterWorld.x * 0.42 + uTime * 1.75) * cos(vWaterWorld.z * 0.42 - uTime * 1.35);
          surfColor += vec3(0.045, 0.075, 0.095) * ripple * waveVis;
          surfColor += vec3(0.06, 0.10, 0.12) * waveTexMix * (0.35 + 0.65 * waveVis);

          // Animated shoreline breaking surf foam where water depth is thin
          float foamWave = sin(vDepth * 14.0 - uTime * 2.6 + vWaterWorld.x * 0.25 + vWaterWorld.z * 0.25 + waveTexMix * 2.2);
          float shoreLine = (1.0 - smoothstep(0.0, 0.44, max(0.0, vDepth))) * step(-0.08, vDepth);
          float crestFoam = smoothstep(0.32, 0.85, foamWave) * (1.0 - smoothstep(0.15, 0.95, max(0.0, vDepth))) * 0.55;
          float foam = clamp(shoreLine * 0.88 + crestFoam, 0.0, 1.0) * (1.0 - smoothstep(205.0, 245.0, radialDist));
          surfColor = mix(surfColor, vec3(0.88, 0.96, 0.99), foam);

          // Seamless transition into open-ocean horizon color (no square or ring seams)
          float outerBlend = smoothstep(195.0, 1100.0, radialDist);
          surfColor = mix(surfColor, uSeaHorizonColor, outerBlend * 0.82);

          diffuseColor.rgb *= surfColor;
          float shoreAlpha = mix(0.68, 0.94, 1.0 - shallow * 0.65);
          float offshoreAlpha = smoothstep(190.0, 250.0, radialDist);
          diffuseColor.a = mix(shoreAlpha, 1.0, offshoreAlpha);
          `
        )
        .replace(
          '#include <dithering_fragment>',
          `
          #include <dithering_fragment>
          float horizonMelt = smoothstep(1350.0, 2400.0, length(vWaterWorld.xz));
          gl_FragColor.rgb = mix(gl_FragColor.rgb, uHorizonColor, horizonMelt);
          `
        );
  };

  return { material, uniforms };
}

export function createRiverWaterMaterial(): {
  material: THREE.MeshStandardMaterial;
  uniforms: { uTime: { value: number } };
} {
  const uniforms = { uTime: { value: 0 } };
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.12,
    metalness: 0.54,
    transparent: true,
    opacity: 0.88,
  });

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.vertexShader =
      `
      attribute float aBankEdge;
      attribute float aWorldZ;
      varying float vBankEdge;
      varying float vWorldZ;
      varying vec2 vRiverUv;
      uniform float uTime;
      ` +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
        #include <begin_vertex>
        vBankEdge = aBankEdge;
        vWorldZ = aWorldZ;
        vRiverUv = uv;
        transformed.y += sin(uv.y * 28.0 - uTime * 2.8 + uv.x * 6.0) * 0.03 * (1.0 - aBankEdge * 0.8);
        `
      );

    shader.fragmentShader =
      `
      varying float vBankEdge;
      varying float vWorldZ;
      varying vec2 vRiverUv;
      uniform float uTime;
      ` +
      shader.fragmentShader.replace(
        '#include <color_fragment>',
        `
        #include <color_fragment>
        float flow1 = sin(vRiverUv.y * 44.0 - uTime * 3.1 + sin(vRiverUv.x * 12.0) * 1.4);
        float flow2 = cos(vRiverUv.y * 26.0 - uTime * 2.1 - vRiverUv.x * 9.0);
        float streak = smoothstep(0.45, 0.95, flow1 * 0.6 + flow2 * 0.4);
        vec3 riverMid = vec3(0.055, 0.34, 0.50);
        vec3 riverShallow = vec3(0.095, 0.54, 0.64);
        vec3 col = mix(riverMid, riverShallow, vBankEdge * 0.72);
        col += vec3(0.14, 0.22, 0.25) * streak * 0.52;
        float bankFoam = smoothstep(0.65, 0.88, vBankEdge + flow1 * 0.12) * (1.0 - smoothstep(0.88, 1.0, vBankEdge));
        col = mix(col, vec3(0.84, 0.95, 0.98), bankFoam * 0.65);

        float edgeFade = 1.0 - smoothstep(0.76, 1.0, vBankEdge);
        float mouthFade = 1.0 - smoothstep(96.0, 113.5, vWorldZ);
        float headFade = smoothstep(-154.0, -146.0, vWorldZ);
        diffuseColor.rgb *= col;
        diffuseColor.a = 0.88 * edgeFade * mouthFade * headFade;
        `
      );
  };

  return { material, uniforms };
}

export function createBermudaTerrainMaterial(
  grassTex: THREE.Texture,
  sandTex: THREE.Texture,
  rockTex: THREE.Texture,
  bumpTex: THREE.Texture
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    map: grassTex,
    bumpMap: bumpTex,
    bumpScale: 0.28,
    vertexColors: true,
    roughness: 0.9,
    metalness: 0.04,
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSandMap = { value: sandTex };
    shader.uniforms.uRockMap = { value: rockTex };

    shader.vertexShader =
      `
      varying vec3 vTerrainWorldPos;
      varying float vTerrainSlope;
      ` +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        `
        #include <begin_vertex>
        vTerrainWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vTerrainSlope = 1.0 - clamp(abs(normal.y), 0.0, 1.0);
        `
      );

    shader.fragmentShader =
      `
      uniform sampler2D uSandMap;
      uniform sampler2D uRockMap;
      varying vec3 vTerrainWorldPos;
      varying float vTerrainSlope;
      ` +
      shader.fragmentShader.replace(
        '#include <map_fragment>',
        `
        #include <map_fragment>
        vec2 worldUv = vTerrainWorldPos.xz * 0.085;
        vec3 sandSample = texture2D(uSandMap, worldUv * 1.4).rgb;
        vec3 rockSample = texture2D(uRockMap, vec2(vTerrainWorldPos.x + vTerrainWorldPos.z, vTerrainWorldPos.y * 1.8) * 0.09).rgb;
        vec3 soilSample = vec3(0.42, 0.34, 0.24);

        // Steep slopes -> rock cliff + soil transition
        float rockMask = smoothstep(0.14, 0.36, vTerrainSlope) + smoothstep(10.5, 16.5, vTerrainWorldPos.y) * 0.55;
        rockMask = clamp(rockMask, 0.0, 1.0);
        float soilMask = smoothstep(0.08, 0.22, vTerrainSlope) * (1.0 - rockMask * 0.7);
        // Low elevation coastal/river edge -> sandy shore
        float sandMask = 1.0 - smoothstep(0.05, 1.15, vTerrainWorldPos.y);

        diffuseColor.rgb = mix(diffuseColor.rgb, soilSample, soilMask * 0.55);
        diffuseColor.rgb = mix(diffuseColor.rgb, rockSample, rockMask * 0.85);
        diffuseColor.rgb = mix(diffuseColor.rgb, sandSample, sandMask * 0.92);
        `
      );
  };

  return mat;
}

export function makeSakuraBannerTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  const grad = ctx.createLinearGradient(0, 0, 0, 512);
  grad.addColorStop(0, '#9d174d');
  grad.addColorStop(0.55, '#db2777');
  grad.addColorStop(1, '#831843');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 512);

  // Ornamental inner border
  ctx.strokeStyle = '#fbcfe8';
  ctx.lineWidth = 6;
  ctx.strokeRect(14, 14, 228, 484);
  ctx.strokeStyle = 'rgba(253, 224, 71, 0.65)';
  ctx.lineWidth = 2;
  ctx.strokeRect(24, 24, 208, 464);

  // Stylized 5-petal sakura blossom in center
  ctx.save();
  ctx.translate(128, 245);
  for (let i = 0; i < 5; i++) {
    ctx.save();
    ctx.rotate((i * Math.PI * 2) / 5);
    const petalGrad = ctx.createRadialGradient(0, -48, 8, 0, -48, 56);
    petalGrad.addColorStop(0, '#fdf2f8');
    petalGrad.addColorStop(1, '#f472b6');
    ctx.fillStyle = petalGrad;
    ctx.beginPath();
    ctx.moveTo(0, -10);
    ctx.quadraticCurveTo(34, -46, 16, -86);
    ctx.lineTo(0, -72);
    ctx.lineTo(-16, -86);
    ctx.quadraticCurveTo(-34, -46, 0, -10);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  ctx.fillStyle = '#fde047';
  ctx.beginPath();
  ctx.arc(0, 0, 12, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Scattered small petals
  ctx.fillStyle = 'rgba(253, 242, 248, 0.5)';
  [
    [54, 76, 9, 0.4],
    [198, 108, 7, -0.5],
    [62, 405, 8, 0.9],
    [190, 428, 10, -0.3],
  ].forEach(([px, py, r, rot]) => {
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(rot);
    ctx.beginPath();
    ctx.ellipse(0, 0, r, r * 0.55, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  });

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function makeSakuraCourtyardTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#6f5c52';
  ctx.fillRect(0, 0, 256, 256);

  let seed = 55129;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  // Subtle raked zen sand grooves
  for (let y = 0; y < 256; y += 8) {
    ctx.fillStyle = y % 16 === 0 ? 'rgba(255, 232, 214, 0.08)' : 'rgba(28, 22, 28, 0.1)';
    ctx.fillRect(0, y, 256, 3);
  }

  for (let i = 0; i < 1600; i++) {
    const shade = 84 + Math.floor(rand() * 48);
    ctx.fillStyle = `rgba(${shade + 18},${shade + 4},${shade},0.34)`;
    ctx.fillRect(rand() * 256, rand() * 256, 2 + rand() * 3, 1 + rand() * 2);
  }

  // Scattered fallen sakura petal speckles baked softly into sand
  for (let i = 0; i < 65; i++) {
    ctx.fillStyle = rand() > 0.4 ? 'rgba(244, 114, 182, 0.35)' : 'rgba(251, 207, 232, 0.32)';
    ctx.beginPath();
    ctx.ellipse(rand() * 256, rand() * 256, 2.5 + rand() * 2.5, 1.4, rand() * Math.PI, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

export interface OutfitMaterialTexturePair {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
}

export interface OutfitTextureSet {
  tacticalFabric: OutfitMaterialTexturePair;
  kevlar: OutfitMaterialTexturePair;
  matteMetal: OutfitMaterialTexturePair;
  syntheticLeather: OutfitMaterialTexturePair;
  rubber: OutfitMaterialTexturePair;
}

let cachedOutfitTextureSet: OutfitTextureSet | null = null;

function buildCanvasPair(
  size: number,
  drawColor: (ctx: CanvasRenderingContext2D, size: number) => void,
  drawBump: (ctx: CanvasRenderingContext2D, size: number) => void,
  repeatX = 3,
  repeatY = 3
): OutfitMaterialTexturePair {
  const cColor = document.createElement('canvas');
  cColor.width = size;
  cColor.height = size;
  drawColor(cColor.getContext('2d')!, size);
  const map = new THREE.CanvasTexture(cColor);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(repeatX, repeatY);

  const cBump = document.createElement('canvas');
  cBump.width = size;
  cBump.height = size;
  drawBump(cBump.getContext('2d')!, size);
  const bumpMap = new THREE.CanvasTexture(cBump);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(repeatX, repeatY);

  return { map, bumpMap };
}

export function getOutfitTextureSet(): OutfitTextureSet | null {
  if (typeof document === 'undefined') return null;
  if (cachedOutfitTextureSet) return cachedOutfitTextureSet;

  // 1. Tactical Ripstop Fabric (crisp micro-grid weave + diagonal twill + double-stitched seam bands)
  const tacticalFabric = buildCanvasPair(
    256,
    (ctx, s) => {
      ctx.fillStyle = '#e6e8ec';
      ctx.fillRect(0, 0, s, s);
      // Twill diagonal micro-stripes
      ctx.strokeStyle = 'rgba(185, 194, 206, 0.35)';
      ctx.lineWidth = 1;
      for (let i = -s; i < s * 2; i += 6) {
        ctx.beginPath();
        ctx.moveTo(i, 0);
        ctx.lineTo(i + s, s);
        ctx.stroke();
      }
      // Ripstop reinforcement grid
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.42)';
      ctx.lineWidth = 1.1;
      for (let p = 0; p < s; p += 16) {
        ctx.beginPath();
        ctx.moveTo(p, 0);
        ctx.lineTo(p, s);
        ctx.moveTo(0, p);
        ctx.lineTo(s, p);
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(110, 120, 136, 0.25)';
      for (let p = 1; p < s; p += 16) {
        ctx.beginPath();
        ctx.moveTo(p, 0);
        ctx.lineTo(p, s);
        ctx.moveTo(0, p);
        ctx.lineTo(s, p);
        ctx.stroke();
      }
      // Tailored double-stitch seam lines
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = 'rgba(90, 98, 112, 0.36)';
      ctx.lineWidth = 1.2;
      ctx.strokeRect(4, 4, s - 8, s - 8);
      ctx.setLineDash([]);
    },
    (ctx, s) => {
      const img = ctx.createImageData(s, s);
      for (let y = 0; y < s; y++) {
        for (let x = 0; x < s; x++) {
          const idx = (y * s + x) * 4;
          const twill = Math.sin((x + y) * 0.85) * 16;
          const rip = x % 16 === 0 || y % 16 === 0 ? 34 : 0;
          const weave = ((x >> 1) + (y >> 1)) % 2 === 0 ? 8 : -8;
          const v = Math.max(30, Math.min(245, Math.round(132 + twill + rip + weave)));
          img.data[idx] = v;
          img.data[idx + 1] = v;
          img.data[idx + 2] = v;
          img.data[idx + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    },
    4,
    4
  );

  // 2. Kevlar Ballistic Weave (tight interlocking diamond/basketweave pattern)
  const kevlar = buildCanvasPair(
    256,
    (ctx, s) => {
      ctx.fillStyle = '#c4c8d0';
      ctx.fillRect(0, 0, s, s);
      const cell = 16;
      for (let y = 0; y < s; y += cell) {
        for (let x = 0; x < s; x += cell) {
          const odd = ((x / cell) + (y / cell)) % 2 === 0;
          ctx.fillStyle = odd ? '#e4e7ec' : '#969da8';
          ctx.fillRect(x + 1, y + 1, cell - 2, cell * 0.45);
          ctx.fillStyle = odd ? '#969da8' : '#d5d9e0';
          ctx.fillRect(x + 1, y + cell * 0.5, cell - 2, cell * 0.45);
        }
      }
      ctx.strokeStyle = 'rgba(40, 46, 58, 0.28)';
      ctx.lineWidth = 1;
      for (let i = -s; i < s * 2; i += 16) {
        ctx.beginPath();
        ctx.moveTo(i, 0);
        ctx.lineTo(i + s, s);
        ctx.moveTo(i + s, 0);
        ctx.lineTo(i, s);
        ctx.stroke();
      }
    },
    (ctx, s) => {
      const img = ctx.createImageData(s, s);
      for (let y = 0; y < s; y++) {
        for (let x = 0; x < s; x++) {
          const idx = (y * s + x) * 4;
          const gx = Math.sin((x / 16) * Math.PI * 2);
          const gy = Math.sin((y / 16) * Math.PI * 2);
          const checker = (((x >> 3) + (y >> 3)) & 1) === 0 ? 1 : -1;
          const v = Math.max(25, Math.min(245, Math.round(135 + checker * (gx * 32 - gy * 24))));
          img.data[idx] = v;
          img.data[idx + 1] = v;
          img.data[idx + 2] = v;
          img.data[idx + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    },
    5,
    5
  );

  // 3. Matte Brushed / Parkerized Armor Metal
  const matteMetal = buildCanvasPair(
    256,
    (ctx, s) => {
      ctx.fillStyle = '#dde2e8';
      ctx.fillRect(0, 0, s, s);
      let seed = 41923;
      const rand = () => {
        seed = (seed * 16807) % 2147483647;
        return (seed - 1) / 2147483646;
      };
      for (let y = 0; y < s; y += 2) {
        const shade = 205 + Math.floor(rand() * 34);
        ctx.fillStyle = `rgba(${shade},${shade + 2},${shade + 5},0.34)`;
        ctx.fillRect(0, y, s, 1);
      }
      for (let i = 0; i < 450; i++) {
        const v = 175 + Math.floor(rand() * 55);
        ctx.fillStyle = `rgba(${v},${v + 2},${v + 4},0.22)`;
        ctx.fillRect(rand() * s, rand() * s, 8 + rand() * 28, 1);
      }
    },
    (ctx, s) => {
      const img = ctx.createImageData(s, s);
      let seed = 77119;
      const rand = () => {
        seed = (seed * 16807) % 2147483647;
        return (seed - 1) / 2147483646;
      };
      for (let y = 0; y < s; y++) {
        const streak = (rand() - 0.5) * 18;
        for (let x = 0; x < s; x++) {
          const idx = (y * s + x) * 4;
          const micro = (rand() - 0.5) * 12;
          const v = Math.max(60, Math.min(220, Math.round(132 + streak + micro)));
          img.data[idx] = v;
          img.data[idx + 1] = v;
          img.data[idx + 2] = v;
          img.data[idx + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    },
    2,
    2
  );

  // 4. Synthetic Leather (pebbled grain + stitched edge border)
  const syntheticLeather = buildCanvasPair(
    256,
    (ctx, s) => {
      ctx.fillStyle = '#cfcac2';
      ctx.fillRect(0, 0, s, s);
      let seed = 55391;
      const rand = () => {
        seed = (seed * 16807) % 2147483647;
        return (seed - 1) / 2147483646;
      };
      for (let i = 0; i < 950; i++) {
        const x = rand() * s;
        const y = rand() * s;
        const r = 1.5 + rand() * 3.5;
        const lum = 165 + Math.floor(rand() * 68);
        ctx.fillStyle = `rgba(${lum},${lum - 4},${lum - 8},0.42)`;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.strokeStyle = 'rgba(72, 62, 54, 0.32)';
      ctx.lineWidth = 1;
      for (let i = 0; i < 40; i++) {
        ctx.beginPath();
        ctx.moveTo(rand() * s, rand() * s);
        ctx.lineTo(rand() * s, rand() * s);
        ctx.stroke();
      }
    },
    (ctx, s) => {
      const img = ctx.createImageData(s, s);
      for (let y = 0; y < s; y++) {
        for (let x = 0; x < s; x++) {
          const idx = (y * s + x) * 4;
          const p1 = Math.sin(x * 0.72 + Math.cos(y * 0.65) * 1.4);
          const p2 = Math.cos(y * 0.78 - Math.sin(x * 0.58) * 1.4);
          const v = Math.max(40, Math.min(240, Math.round(135 + (p1 + p2) * 26)));
          img.data[idx] = v;
          img.data[idx + 1] = v;
          img.data[idx + 2] = v;
          img.data[idx + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    },
    3,
    3
  );

  // 5. Tactical Molded Rubber (chevron & ribbed grip tread)
  const rubber = buildCanvasPair(
    256,
    (ctx, s) => {
      ctx.fillStyle = '#c8cdd4';
      ctx.fillRect(0, 0, s, s);
      ctx.fillStyle = '#aeb5bf';
      for (let y = 0; y < s; y += 16) {
        ctx.fillRect(0, y, s, 7);
      }
      ctx.strokeStyle = 'rgba(72, 78, 88, 0.32)';
      ctx.lineWidth = 2;
      for (let x = 0; x < s; x += 32) {
        for (let y = 0; y < s; y += 32) {
          ctx.beginPath();
          ctx.moveTo(x, y + 16);
          ctx.lineTo(x + 16, y);
          ctx.lineTo(x + 32, y + 16);
          ctx.stroke();
        }
      }
    },
    (ctx, s) => {
      const img = ctx.createImageData(s, s);
      for (let y = 0; y < s; y++) {
        for (let x = 0; x < s; x++) {
          const idx = (y * s + x) * 4;
          const rib = Math.sin((y / 16) * Math.PI * 2) * 32;
          const chev = Math.sin(((Math.abs((x % 32) - 16) + (y % 32)) / 32) * Math.PI * 4) * 18;
          const v = Math.max(30, Math.min(245, Math.round(132 + rib + chev)));
          img.data[idx] = v;
          img.data[idx + 1] = v;
          img.data[idx + 2] = v;
          img.data[idx + 3] = 255;
        }
      }
      ctx.putImageData(img, 0, 0);
    },
    3,
    3
  );

  cachedOutfitTextureSet = {
    tacticalFabric,
    kevlar,
    matteMetal,
    syntheticLeather,
    rubber,
  };
  return cachedOutfitTextureSet;
}




