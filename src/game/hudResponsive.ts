import type { HudButtonLayout, HudLayoutConfig } from './types.ts';

export type HudActionKey =
  | 'fireRight'
  | 'aim'
  | 'reload'
  | 'grenade'
  | 'medkit'
  | 'inventory'
  | 'jump'
  | 'crouch'
  | 'prone'
  | 'fireLeft'
  | 'sprint'
  | 'melee'
  | 'interact';

export const TACTICAL_NINE_KEYS: readonly HudActionKey[] = [
  'fireRight',
  'aim',
  'reload',
  'grenade',
  'medkit',
  'inventory',
  'jump',
  'crouch',
  'prone',
] as const;

export interface ResolvedHudButtonRect {
  key: HudActionKey;
  cx: number;
  cy: number;
  xPct: number;
  yPct: number;
  diameterPx: number;
  hitDiameterPx: number;
  opacity: number;
}

export interface ResponsiveHudResult {
  isPortrait: boolean;
  baseDiameterPx: number;
  joystickDiameterPx: number;
  joystickCenter: { x: number; y: number; xPct: number; yPct: number };
  buttons: Record<HudActionKey, ResolvedHudButtonRect>;
}

export function computeBaseHudDiameter(viewportWidth: number, viewportHeight: number): number {
  const vw = Math.max(320, viewportWidth);
  const vh = Math.max(320, viewportHeight);
  const isPortrait = vh > vw;
  if (isPortrait) {
    return Math.round(Math.max(42, Math.min(58, vw * 0.122)));
  }
  return Math.round(Math.max(40, Math.min(62, Math.min(vh * 0.125, vw * 0.072))));
}

function mapPositionForOrientation(
  xPct: number,
  yPct: number,
  isPortrait: boolean
): { xPct: number; yPct: number } {
  if (!isPortrait) {
    return { xPct, yPct };
  }
  // In portrait phones, horizontal span is narrow (~360-430px) while vertical span is tall.
  // Spread right-side 3-column tactical clusters cleanly across [54..90] horizontally and [52..88] vertically.
  let mappedX = xPct;
  let mappedY = yPct;

  if (xPct >= 60) {
    const t = Math.max(0, Math.min(1, (xPct - 60) / 35));
    mappedX = 52 + t * 38;
  } else if (xPct <= 35) {
    const t = Math.max(0, Math.min(1, (xPct - 5) / 30));
    mappedX = 10 + t * 26;
  }

  if (yPct >= 34) {
    const ty = Math.max(0, Math.min(1, (yPct - 34) / 58));
    mappedY = 50 + ty * 38;
  }

  return { xPct: mappedX, yPct: mappedY };
}

export function resolveResponsiveHudLayout(params: {
  hudLayout: HudLayoutConfig;
  viewportWidth: number;
  viewportHeight: number;
  visibleKeys?: HudActionKey[];
}): ResponsiveHudResult {
  const vw = Math.max(320, params.viewportWidth);
  const vh = Math.max(320, params.viewportHeight);
  const isPortrait = vh > vw;
  const baseDiameterPx = computeBaseHudDiameter(vw, vh);

  const activeKeys: HudActionKey[] =
    params.visibleKeys || [
      'fireRight',
      'aim',
      'reload',
      'grenade',
      'medkit',
      'inventory',
      'jump',
      'crouch',
      'prone',
      'fireLeft',
      'sprint',
      'melee',
      'interact',
    ];

  const joyScale = params.hudLayout.joystickSize ?? 1.05;
  const joyBaseSize = isPortrait ? Math.min(126, vw * 0.3) : Math.min(132, vh * 0.31);
  const joystickDiameterPx = Math.round(joyBaseSize * joyScale);
  const joyMapped = mapPositionForOrientation(
    params.hudLayout.joystickPos?.xPct ?? 16,
    params.hudLayout.joystickPos?.yPct ?? 77,
    isPortrait
  );
  const joyHalf = joystickDiameterPx * 0.5;
  const joyPad = 10;
  const joyCx = Math.max(joyHalf + joyPad, Math.min(vw - joyHalf - joyPad, (joyMapped.xPct / 100) * vw));
  const joyCy = Math.max(joyHalf + joyPad, Math.min(vh - joyHalf - joyPad, (joyMapped.yPct / 100) * vh));

  // Top-right weapon panel reserve zone so right-top buttons never collide with weapon cards
  const weaponReserveLeft = isPortrait ? vw - 176 : vw - Math.min(240, vw * 0.3);
  const weaponReserveBottom = isPortrait ? 132 : Math.min(132, vh * 0.31);

  const nodes: {
    key: HudActionKey;
    cx: number;
    cy: number;
    diameterPx: number;
    hitDiameterPx: number;
    opacity: number;
    visible: boolean;
  }[] = activeKeys.map((key) => {
    const cfg: HudButtonLayout = params.hudLayout[key] ?? {
      xPct: 80,
      yPct: 60,
      size: 1.0,
      opacity: 0.9,
      enabled: true,
    };
    const size = Math.max(0.7, Math.min(1.5, cfg.size ?? 1.0));
    const diameterPx = Math.round(baseDiameterPx * size);
    const hitDiameterPx = diameterPx + 12; // touch area strictly larger than visual circle & icon
    const mapped = mapPositionForOrientation(cfg.xPct, cfg.yPct, isPortrait);
    const radius = diameterPx * 0.5;
    const edgePad = 6;

    let cx = (mapped.xPct / 100) * vw;
    let cy = (mapped.yPct / 100) * vh;

    if (cx + radius > weaponReserveLeft && cy - radius < weaponReserveBottom) {
      cy = Math.max(cy, weaponReserveBottom + radius + 6);
    }

    cx = Math.max(radius + edgePad, Math.min(vw - radius - edgePad, cx));
    cy = Math.max(radius + edgePad, Math.min(vh - radius - edgePad, cy));

    return {
      key,
      cx,
      cy,
      diameterPx,
      hitDiameterPx,
      opacity: Math.max(0.3, Math.min(1.0, cfg.opacity ?? 0.9)),
      visible: cfg.enabled !== false,
    };
  });

  // Iterative pairwise overlap resolution for visible buttons
  const visibleNodes = nodes.filter((n) => n.visible);
  const minGap = isPortrait ? 5 : 6;
  const edgePad = 6;

  for (let iter = 0; iter < 14; iter++) {
    let moved = false;
    for (let i = 0; i < visibleNodes.length; i++) {
      const a = visibleNodes[i];
      const ra = a.diameterPx * 0.5;
      for (let j = i + 1; j < visibleNodes.length; j++) {
        const b = visibleNodes[j];
        const rb = b.diameterPx * 0.5;
        const minDist = ra + rb + minGap;
        let dx = b.cx - a.cx;
        let dy = b.cy - a.cy;
        let dist = Math.hypot(dx, dy);
        if (dist < minDist) {
          moved = true;
          if (dist < 0.01) {
            dx = 1;
            dy = 0.5;
            dist = Math.hypot(dx, dy);
          }
          const push = (minDist - dist) * 0.52;
          const nx = dx / dist;
          const ny = dy / dist;
          a.cx -= nx * push;
          a.cy -= ny * push;
          b.cx += nx * push;
          b.cy += ny * push;
        }
      }

      // Clamp back within safe viewport & below weapon panel if in top-right corner
      if (a.cx + ra > weaponReserveLeft && a.cy - ra < weaponReserveBottom) {
        a.cy = Math.max(a.cy, weaponReserveBottom + ra + 4);
      }
      a.cx = Math.max(ra + edgePad, Math.min(vw - ra - edgePad, a.cx));
      a.cy = Math.max(ra + edgePad, Math.min(vh - ra - edgePad, a.cy));
    }
    if (!moved) break;
  }

  const buttons = {} as Record<HudActionKey, ResolvedHudButtonRect>;
  for (const n of nodes) {
    buttons[n.key] = {
      key: n.key,
      cx: n.cx,
      cy: n.cy,
      xPct: (n.cx / vw) * 100,
      yPct: (n.cy / vh) * 100,
      diameterPx: n.diameterPx,
      hitDiameterPx: n.hitDiameterPx,
      opacity: n.opacity,
    };
  }

  return {
    isPortrait,
    baseDiameterPx,
    joystickDiameterPx,
    joystickCenter: {
      x: joyCx,
      y: joyCy,
      xPct: (joyCx / vw) * 100,
      yPct: (joyCy / vh) * 100,
    },
    buttons,
  };
}
