import React, { useState } from 'react';

export interface TacticalHudButtonProps {
  iconSrc: string;
  label: string;
  diameterPx: number;
  hitDiameterPx?: number;
  opacity?: number;
  leftPx?: number;
  topPx?: number;
  leftPct?: number;
  topPct?: number;
  isActive?: boolean;
  disabled?: boolean;
  badgeCount?: number;
  testId?: string;
  className?: string;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onPointerDown?: (e: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerMove?: (e: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerUp?: (e: React.PointerEvent<HTMLButtonElement>) => void;
  onPointerCancel?: (e: React.PointerEvent<HTMLButtonElement>) => void;
}

/**
 * Monochrome 3-layer Tactical Military Shooter HUD Button:
 * - Outer Circle: semi-transparent grey ring with crisp outline
 * - Middle Ring: dark circular separator line
 * - Inner Circle: semi-transparent grey fill with subtle rim
 * - Icon: centered 256x256 transparent PNG silhouette
 * - Oversized hit area wrapper for reliable Android touch response
 */
export const TacticalHudButton: React.FC<TacticalHudButtonProps> = ({
  iconSrc,
  label,
  diameterPx,
  hitDiameterPx,
  opacity = 0.92,
  leftPx,
  topPx,
  leftPct,
  topPct,
  isActive = false,
  disabled = false,
  badgeCount,
  testId,
  className = '',
  onClick,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
}) => {
  const [isPressed, setIsPressed] = useState(false);
  const hitSize = Math.max(diameterPx, hitDiameterPx ?? diameterPx + 12);

  const posStyle: React.CSSProperties =
    leftPx !== undefined && topPx !== undefined
      ? { left: `${leftPx}px`, top: `${topPx}px` }
      : leftPct !== undefined && topPct !== undefined
      ? { left: `${leftPct}%`, top: `${topPct}%` }
      : {};

  const effectiveOpacity = disabled ? Math.min(opacity, 0.45) : opacity;

  return (
    <button
      type="button"
      tabIndex={-1}
      data-testid={testId}
      aria-label={label}
      aria-pressed={isActive}
      disabled={disabled}
      onClick={(e) => {
        e.currentTarget.blur();
        onClick?.(e);
      }}
      onPointerDown={(e) => {
        if (!disabled) setIsPressed(true);
        onPointerDown?.(e);
      }}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => {
        setIsPressed(false);
        onPointerUp?.(e);
      }}
      onPointerCancel={(e) => {
        setIsPressed(false);
        onPointerCancel?.(e);
      }}
      onPointerLeave={() => {
        if (isPressed) setIsPressed(false);
      }}
      style={{
        ...posStyle,
        width: `${hitSize}px`,
        height: `${hitSize}px`,
        transform: 'translate(-50%, -50%)',
        opacity: effectiveOpacity,
      }}
      className={`group fixed flex items-center justify-center rounded-full bg-transparent pointer-events-auto touch-none select-none focus:outline-none ${
        disabled ? 'cursor-not-allowed' : 'cursor-pointer'
      } ${className}`}
    >
      {/* 3-Layer Concentric Monochrome Circle */}
      <span
        style={{
          width: `${diameterPx}px`,
          height: `${diameterPx}px`,
          transform: isPressed ? 'scale(0.90)' : 'scale(1)',
        }}
        className={`relative flex items-center justify-center rounded-full transition-all duration-150 ease-out group-hover:scale-[1.05] ${
          isActive
            ? 'bg-neutral-300/55 ring-2 ring-white/85 shadow-[0_0_16px_rgba(255,255,255,0.28)]'
            : isPressed
            ? 'bg-neutral-300/50 ring-2 ring-neutral-200/80 shadow-[0_0_10px_rgba(255,255,255,0.22)]'
            : 'bg-neutral-400/38 ring-1 ring-neutral-200/45 shadow-[0_4px_12px_rgba(0,0,0,0.45)] group-hover:bg-neutral-300/46 group-hover:ring-neutral-100/65'
        }`}
      >
        {/* Middle Dark Circular Separator Ring */}
        <span
          className={`absolute inset-[9%] rounded-full border-[3px] transition-colors duration-150 ${
            isActive
              ? 'border-neutral-900/95 bg-neutral-400/55'
              : 'border-neutral-950/90 bg-neutral-500/40 group-hover:bg-neutral-400/48'
          }`}
        >
          {/* Inner Circle Rim */}
          <span
            className={`absolute inset-[2px] rounded-full border transition-colors duration-150 ${
              isActive
                ? 'border-white/75 bg-neutral-200/20'
                : 'border-neutral-200/35 bg-transparent group-hover:border-neutral-100/50'
            }`}
          />
        </span>

        {/* Centered 256x256 Transparent PNG Icon */}
        <img
          src={iconSrc}
          alt={label}
          draggable={false}
          className={`relative z-10 w-[56%] h-[56%] object-contain pointer-events-none select-none transition-transform duration-150 ${
            isActive ? 'brightness-125 drop-shadow-[0_0_6px_rgba(255,255,255,0.45)]' : 'brightness-105'
          }`}
        />

        {/* Subtle Monochrome Numeric Stock Pip (only when count is supplied, e.g. Grenade / Medkit) */}
        {typeof badgeCount === 'number' && (
          <span
            className={`absolute -bottom-0.5 -right-0.5 z-20 min-w-[18px] h-[18px] px-1 rounded-full border text-[10px] font-mono-tabular font-bold leading-none flex items-center justify-center ${
              badgeCount > 0
                ? 'bg-neutral-900/95 border-neutral-300/80 text-neutral-100'
                : 'bg-neutral-950/90 border-neutral-600/70 text-neutral-500'
            }`}
          >
            {badgeCount}
          </span>
        )}
      </span>
    </button>
  );
};
