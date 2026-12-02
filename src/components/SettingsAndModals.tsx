import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Bot, Check, Cpu, Globe, RefreshCw, RotateCcw, Save, ShieldAlert, ShieldCheck, SlidersHorizontal, Smartphone, Sparkles, Users, Wifi, WifiOff, Zap } from 'lucide-react';
import { DEFAULT_HUD_LAYOUT, HUD_ICON_PATHS, HUD_PRESETS } from '../game/catalog';
import { resolveResponsiveHudLayout } from '../game/hudResponsive';
import {
  applyLowEndModeSettings,
  applyPresetToSettings,
  CanonicalGraphicsPreset,
  computeAutoOptimizedSettings,
  detectDeviceCapabilities,
  normalizeGraphicsPreset,
} from '../game/performance';
import { INDONESIA_SERVER_LABEL, INDONESIA_SERVER_NODE, mergeHudLayout } from '../game/rules';
import {
  BotDifficulty,
  ConnectionStatus,
  EffectsQuality,
  FpsLimitOption,
  GraphicsPreset,
  HudButtonLayout,
  HudLayoutConfig,
  HudPresetId,
  MatchmakingStatusPayload,
  PlayerProfile,
  PlayerSettings,
  PreMatchLobbyState,
  ServerRegion,
  SkyWeatherPreset,
  TextureQuality,
} from '../game/types';

type SettingsTab = 'Graphics' | 'Audio' | 'Controls' | 'HUD Layout' | 'Account';
type HudEditableKey =
  | 'joystick'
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
  | 'melee'
  | 'interact'
  | 'sprint';

const HUD_BUTTON_META: {
  key: Exclude<HudEditableKey, 'joystick'>;
  label: string;
  iconSrc?: string;
}[] = [
  { key: 'fireRight', label: 'Fire', iconSrc: HUD_ICON_PATHS.fire },
  { key: 'aim', label: 'Aim', iconSrc: HUD_ICON_PATHS.aim },
  { key: 'reload', label: 'Reload', iconSrc: HUD_ICON_PATHS.reload },
  { key: 'grenade', label: 'Grenade', iconSrc: HUD_ICON_PATHS.grenade },
  { key: 'medkit', label: 'Medkit', iconSrc: HUD_ICON_PATHS.medkit },
  { key: 'inventory', label: 'Inventory', iconSrc: HUD_ICON_PATHS.inventory },
  { key: 'jump', label: 'Jump', iconSrc: HUD_ICON_PATHS.jump },
  { key: 'crouch', label: 'Crouch', iconSrc: HUD_ICON_PATHS.crouch },
  { key: 'prone', label: 'Prone', iconSrc: HUD_ICON_PATHS.prone },
  { key: 'fireLeft', label: 'Fire (L)', iconSrc: HUD_ICON_PATHS.fire },
  { key: 'sprint', label: 'Sprint' },
  { key: 'melee', label: 'Melee' },
  { key: 'interact', label: 'Interact' },
];

type PreviewAspect = '16:9' | '20:9' | 'portrait';

export const HudLayoutEditor: React.FC<{
  initialLayout: HudLayoutConfig;
  onSave: (next: HudLayoutConfig) => void;
  onClose?: () => void;
}> = ({ initialLayout, onSave, onClose }) => {
  const [draftHud, setDraftHud] = useState<HudLayoutConfig>(() =>
    mergeHudLayout(initialLayout, DEFAULT_HUD_LAYOUT)
  );
  const [selectedKey, setSelectedKey] = useState<HudEditableKey>('fireRight');
  const [activePreset, setActivePreset] = useState<HudPresetId | null>(null);
  const [previewAspect, setPreviewAspect] = useState<PreviewAspect>('20:9');
  const [savedNotice, setSavedNotice] = useState('');
  const dragStateRef = useRef<{
    key: HudEditableKey;
    startX: number;
    startY: number;
    origXPct: number;
    origYPct: number;
  } | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);

  const selectedSize =
    selectedKey === 'joystick'
      ? draftHud.joystickSize
      : (draftHud[selectedKey] as HudButtonLayout).size;
  const selectedOpacity =
    selectedKey === 'joystick'
      ? draftHud.joystickOpacity
      : (draftHud[selectedKey] as HudButtonLayout).opacity;
  const selectedEnabled =
    selectedKey === 'joystick'
      ? true
      : (draftHud[selectedKey] as HudButtonLayout).enabled !== false;

  const previewViewport = useMemo(() => {
    if (previewAspect === 'portrait') return { width: 390, height: 844 };
    if (previewAspect === '20:9') return { width: 840, height: 378 };
    return { width: 720, height: 405 };
  }, [previewAspect]);

  const resolvedPreview = useMemo(
    () =>
      resolveResponsiveHudLayout({
        hudLayout: draftHud,
        viewportWidth: previewViewport.width,
        viewportHeight: previewViewport.height,
      }),
    [draftHud, previewViewport.width, previewViewport.height]
  );

  const updateSelected = (patch: Partial<HudButtonLayout>) => {
    if (selectedKey === 'joystick') {
      setDraftHud((prev) => ({
        ...prev,
        joystickPos: {
          xPct: patch.xPct ?? prev.joystickPos.xPct,
          yPct: patch.yPct ?? prev.joystickPos.yPct,
        },
        joystickSize: patch.size ?? prev.joystickSize,
        joystickOpacity: patch.opacity ?? prev.joystickOpacity,
      }));
      return;
    }
    setDraftHud((prev) => ({
      ...prev,
      [selectedKey]: { ...(prev[selectedKey] as HudButtonLayout), ...patch },
    }));
  };

  const applyDragAt = (clientX: number, clientY: number) => {
    const drag = dragStateRef.current;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!drag || !rect || rect.width <= 0 || rect.height <= 0) return;
    const dxPct = ((clientX - drag.startX) / rect.width) * 100;
    const dyPct = ((clientY - drag.startY) / rect.height) * 100;
    const xPct = Math.round(Math.max(5, Math.min(95, drag.origXPct + dxPct)));
    const yPct = Math.round(Math.max(10, Math.min(92, drag.origYPct + dyPct)));
    setDraftHud((prev) => {
      if (drag.key === 'joystick') {
        return { ...prev, joystickPos: { xPct, yPct } };
      }
      return {
        ...prev,
        [drag.key]: { ...(prev[drag.key] as HudButtonLayout), xPct, yPct },
      };
    });
  };

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {(['default', 'two_finger', 'three_finger', 'four_finger'] as HudPresetId[]).map((pid) => {
            const preset = HUD_PRESETS[pid];
            return (
              <button
                key={pid}
                type="button"
                data-testid={`hud-preset-${pid}`}
                onClick={() => {
                  const next = mergeHudLayout(preset.layout, DEFAULT_HUD_LAYOUT);
                  setDraftHud(next);
                  setActivePreset(pid);
                  setSavedNotice(`Preset ${preset.label} dimuat.`);
                }}
                className={`px-2.5 py-1.5 border font-semibold transition-colors ${
                  activePreset === pid
                    ? 'bg-amber-500 border-amber-300 text-slate-950'
                    : 'bg-slate-950 border-slate-700 text-slate-200 hover:border-amber-400'
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>

        {/* Aspect / Orientation Preview Switcher */}
        <div className="flex items-center gap-1 bg-slate-950 border border-slate-700 p-0.5">
          {(
            [
              { id: '16:9', label: '16:9' },
              { id: '20:9', label: '20:9' },
              { id: 'portrait', label: 'Portrait' },
            ] as { id: PreviewAspect; label: string }[]
          ).map((mode) => (
            <button
              key={mode.id}
              type="button"
              data-testid={`hud-aspect-${mode.id.replace(':', '-')}`}
              onClick={() => setPreviewAspect(mode.id)}
              className={`px-2 py-1 text-[10px] font-semibold transition-colors ${
                previewAspect === mode.id
                  ? 'bg-sky-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              {mode.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {savedNotice && <span className="text-emerald-400 font-semibold">{savedNotice}</span>}
          <button
            type="button"
            data-testid="hud-editor-reset"
            onClick={() => {
              const resetLayout = mergeHudLayout(DEFAULT_HUD_LAYOUT, DEFAULT_HUD_LAYOUT);
              setDraftHud(resetLayout);
              setActivePreset('default');
              onSave(resetLayout);
              setSavedNotice('Layout direset ke default.');
            }}
            className="px-3 py-1.5 bg-slate-800 border border-slate-600 text-slate-200 flex items-center gap-1 hover:border-slate-400"
          >
            <RotateCcw className="w-3.5 h-3.5" /> Reset
          </button>
          <button
            type="button"
            data-testid="hud-editor-save"
            onClick={() => {
              onSave(draftHud);
              setSavedNotice('HUD layout disimpan.');
            }}
            className="px-4 py-1.5 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold flex items-center gap-1"
          >
            <Save className="w-3.5 h-3.5" /> Save Layout
          </button>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 bg-slate-800 border border-slate-600 text-white font-semibold"
            >
              Selesai
            </button>
          )}
        </div>
      </div>

      {/* Interactive Landscape / Portrait Drag Preview */}
      <div className="flex justify-center bg-[#04070d] border border-slate-700 p-2">
        <div
          ref={canvasRef}
          data-testid="hud-editor-canvas"
          onPointerMove={(e) => {
            if (dragStateRef.current) applyDragAt(e.clientX, e.clientY);
          }}
          onPointerUp={() => {
            dragStateRef.current = null;
          }}
          onPointerCancel={() => {
            dragStateRef.current = null;
          }}
          className={`relative bg-[#141820] border border-slate-600 overflow-hidden touch-none select-none ${
            previewAspect === 'portrait'
              ? 'w-[210px] aspect-[9/19.5]'
              : previewAspect === '20:9'
              ? 'w-full max-w-[660px] aspect-[20/9]'
              : 'w-full max-w-[560px] aspect-video'
          }`}
        >
          {/* Reference HUD guides (non-interactive) */}
          <div className="absolute top-2 left-2 w-10 h-10 rounded-full border border-slate-700/70 bg-slate-900/50 flex items-center justify-center text-[7px] text-slate-500 pointer-events-none">
            MAP
          </div>
          <div className="absolute top-2 left-1/2 -translate-x-1/2 px-2 py-0.5 border border-slate-700/70 text-[7px] text-slate-500 pointer-events-none whitespace-nowrap">
            ALIVE | KILL
          </div>
          <div className="absolute top-2 right-2 px-2 py-1 border border-slate-700/70 text-[7px] text-slate-500 pointer-events-none">
            WEAPONS
          </div>
          <div className="absolute bottom-1.5 left-1/2 -translate-x-1/2 px-3 py-0.5 border border-slate-700/70 text-[7px] text-slate-500 pointer-events-none whitespace-nowrap">
            EP / HP
          </div>

          {/* Draggable Analog Joystick */}
          <button
            type="button"
            data-testid="hud-drag-joystick"
            onPointerDown={(e) => {
              e.stopPropagation();
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
              dragStateRef.current = {
                key: 'joystick',
                startX: e.clientX,
                startY: e.clientY,
                origXPct: draftHud.joystickPos.xPct,
                origYPct: draftHud.joystickPos.yPct,
              };
              setSelectedKey('joystick');
            }}
            onPointerMove={(e) => {
              if (dragStateRef.current?.key === 'joystick') applyDragAt(e.clientX, e.clientY);
            }}
            onPointerUp={() => {
              dragStateRef.current = null;
            }}
            style={{
              left: `${previewAspect === 'portrait' ? resolvedPreview.joystickCenter.xPct : draftHud.joystickPos.xPct}%`,
              top: `${previewAspect === 'portrait' ? resolvedPreview.joystickCenter.yPct : draftHud.joystickPos.yPct}%`,
              transform: `translate(-50%, -50%) scale(${draftHud.joystickSize})`,
              opacity: draftHud.joystickOpacity,
            }}
            className={`absolute w-14 h-14 rounded-full border-2 flex items-center justify-center text-[8px] font-bold cursor-move touch-none ${
              selectedKey === 'joystick'
                ? 'border-amber-400 bg-neutral-400/35 text-white'
                : 'border-neutral-300/60 bg-neutral-700/40 text-neutral-200'
            }`}
          >
            ANALOG
          </button>

          {/* Draggable Tactical Action Buttons */}
          {HUD_BUTTON_META.map(({ key, label, iconSrc }) => {
            const cfg = draftHud[key] as HudButtonLayout;
            const active = selectedKey === key;
            const enabled = cfg.enabled !== false;
            const posX = previewAspect === 'portrait' ? resolvedPreview.buttons[key].xPct : cfg.xPct;
            const posY = previewAspect === 'portrait' ? resolvedPreview.buttons[key].yPct : cfg.yPct;
            const previewDiameter = previewAspect === 'portrait' ? 28 : 34;

            return (
              <button
                key={key}
                type="button"
                data-testid={`hud-drag-${key}`}
                title={`${label}${enabled ? '' : ' (Nonaktif)'}`}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                  dragStateRef.current = {
                    key,
                    startX: e.clientX,
                    startY: e.clientY,
                    origXPct: cfg.xPct,
                    origYPct: cfg.yPct,
                  };
                  setSelectedKey(key);
                }}
                onPointerMove={(e) => {
                  if (dragStateRef.current?.key === key) applyDragAt(e.clientX, e.clientY);
                }}
                onPointerUp={() => {
                  dragStateRef.current = null;
                }}
                style={{
                  left: `${posX}%`,
                  top: `${posY}%`,
                  width: `${previewDiameter}px`,
                  height: `${previewDiameter}px`,
                  transform: `translate(-50%, -50%) scale(${cfg.size})`,
                  opacity: enabled ? cfg.opacity : 0.25,
                }}
                className={`absolute rounded-full flex items-center justify-center cursor-move touch-none transition-shadow ${
                  active
                    ? 'bg-neutral-300/50 ring-2 ring-amber-400 shadow-[0_0_10px_rgba(251,191,36,0.5)]'
                    : 'bg-neutral-400/38 ring-1 ring-neutral-200/45'
                } ${!enabled ? 'border border-dashed border-red-400/80' : ''}`}
              >
                {iconSrc ? (
                  <span className="relative w-full h-full rounded-full flex items-center justify-center">
                    <span className="absolute inset-[9%] rounded-full border-2 border-neutral-950/90 bg-neutral-500/40" />
                    <img
                      src={iconSrc}
                      alt={label}
                      draggable={false}
                      className="relative z-10 w-[56%] h-[56%] object-contain pointer-events-none"
                    />
                  </span>
                ) : (
                  <span className="text-[7px] font-bold text-neutral-100 leading-none">{label.slice(0, 4).toUpperCase()}</span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Quick Control Selector & Enable/Disable Chips */}
      <div className="flex flex-wrap gap-1">
        {HUD_BUTTON_META.map(({ key, label }) => {
          const cfg = draftHud[key] as HudButtonLayout;
          const isSelected = selectedKey === key;
          const isEnabled = cfg.enabled !== false;
          return (
            <button
              key={key}
              type="button"
              onClick={() => setSelectedKey(key)}
              className={`px-2 py-1 text-[10px] font-semibold border transition-colors ${
                isSelected
                  ? 'bg-amber-500 border-amber-300 text-slate-950'
                  : isEnabled
                  ? 'bg-slate-950 border-slate-700 text-slate-200 hover:border-slate-500'
                  : 'bg-slate-950/50 border-red-900/60 text-slate-500 line-through'
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>

      {/* Selected Control Size, Opacity & Enable Toggle */}
      <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 bg-slate-950/70 border border-slate-800 p-3">
        <div>
          <span className="text-slate-400 block mb-1">Kontrol Terpilih</span>
          <span className="font-bold text-amber-300 text-sm uppercase">
            {selectedKey === 'joystick'
              ? 'Analog Joystick'
              : HUD_BUTTON_META.find((b) => b.key === selectedKey)?.label || selectedKey}
          </span>
          <span className="block text-[10px] text-slate-400 mt-0.5">
            Posisi:{' '}
            {selectedKey === 'joystick'
              ? `${draftHud.joystickPos.xPct}%, ${draftHud.joystickPos.yPct}%`
              : `${(draftHud[selectedKey] as HudButtonLayout).xPct}%, ${(draftHud[selectedKey] as HudButtonLayout).yPct}%`}
          </span>
        </div>
        <label className="block">
          <span className="text-slate-300 block mb-1">Size ({selectedSize.toFixed(2)}x)</span>
          <input
            type="range"
            min={0.7}
            max={1.5}
            step={0.05}
            value={selectedSize}
            onChange={(e) => updateSelected({ size: Number(e.target.value) })}
            className="w-full accent-amber-500"
          />
        </label>
        <label className="block">
          <span className="text-slate-300 block mb-1">Opacity ({Math.round(selectedOpacity * 100)}%)</span>
          <input
            type="range"
            min={0.3}
            max={1.0}
            step={0.05}
            value={selectedOpacity}
            onChange={(e) => updateSelected({ opacity: Number(e.target.value) })}
            className="w-full accent-amber-500"
          />
        </label>
        <div className="flex flex-col justify-center">
          <span className="text-slate-400 block mb-1">Status Tombol</span>
          {selectedKey === 'joystick' ? (
            <span className="text-[11px] font-semibold text-emerald-400">Selalu Aktif</span>
          ) : (
            <label className="flex items-center gap-2 cursor-pointer bg-slate-900 border border-slate-700 px-2.5 py-1.5">
              <input
                type="checkbox"
                data-testid="hud-toggle-enabled"
                checked={selectedEnabled}
                onChange={(e) => updateSelected({ enabled: e.target.checked })}
                className="accent-amber-500"
              />
              <span className={`font-semibold ${selectedEnabled ? 'text-emerald-300' : 'text-red-300'}`}>
                {selectedEnabled ? 'Aktif di HUD' : 'Nonaktif (Disembunyikan)'}
              </span>
            </label>
          )}
        </div>
      </div>
    </div>
  );
};

export const SettingsPanel: React.FC<{
  profile: PlayerProfile;
  onUpdateSettings: (next: PlayerSettings) => void;
  onUpdateHudLayout: (next: HudLayoutConfig) => void;
  onOpenOnboarding?: () => void;
  onLinkGoogle: () => void;
  onLinkFacebook: () => void;
  onLogout: () => void;
  onClose: () => void;
}> = ({
  profile,
  onUpdateSettings,
  onUpdateHudLayout,
  onOpenOnboarding,
  onLinkGoogle,
  onLinkFacebook,
  onLogout,
  onClose,
}) => {
  const [tab, setTab] = useState<SettingsTab>('Graphics');
  const [draftSettings, setDraftSettings] = useState<PlayerSettings>(profile.settings);
  const [savedNotice, setSavedNotice] = useState('');
  const deviceCaps = useMemo(() => detectDeviceCapabilities(), []);

  useEffect(() => {
    setDraftSettings(profile.settings);
  }, [profile.settings]);

  const commitSettings = (next: PlayerSettings, notice = '') => {
    setDraftSettings(next);
    if (notice) setSavedNotice(notice);
    onUpdateSettings(next);
  };

  const applyPreset = (preset: GraphicsPreset) => {
    const next = applyPresetToSettings(draftSettings, preset, deviceCaps);
    commitSettings(
      next,
      `Preset ${next.graphicsPreset} diterapkan (${next.fpsLimit} FPS · Render ${next.renderDistance}m)`
    );
  };

  const handleAutoOptimize = () => {
    const next = computeAutoOptimizedSettings(draftSettings, deviceCaps);
    commitSettings(
      next,
      `Auto Optimization selesai: ${next.graphicsPreset} · ${next.fpsLimit} FPS${
        next.autoLowEndMode ? ' (Low-End Mode Aktif)' : ''
      }`
    );
  };

  const handleToggleLowEndMode = (enabled: boolean) => {
    const next = enabled
      ? applyLowEndModeSettings(draftSettings, deviceCaps)
      : { ...draftSettings, autoLowEndMode: false };
    commitSettings(
      next,
      enabled
        ? `Auto Low-End Mode AKTIF (${next.fpsLimit} FPS · Shadow OFF · Hemat RAM)`
        : 'Auto Low-End Mode dinonaktifkan.'
    );
  };

  const updateSetting = <K extends keyof PlayerSettings>(key: K, val: PlayerSettings[K]) => {
    const next = { ...draftSettings, [key]: val };
    commitSettings(next);
  };

  return (
    <div className="fixed inset-0 z-30 bg-[#090e17]/95 flex flex-col p-3 sm:p-5 md:p-7 ls-safe-area">
      <div className="flex items-center justify-between mb-2.5 sm:mb-4 gap-2">
        <div className="flex items-center gap-3 sm:gap-4 min-w-0">
          <button type="button" onClick={onClose} className="flex items-center gap-1.5 text-xs text-slate-200 border border-slate-700 px-3 py-1.5 hover:border-amber-400 shrink-0">
            <ArrowLeft className="w-4 h-4" /> Lobby
          </button>
          <h2 className="font-display text-lg sm:text-2xl font-bold text-white truncate">Settings & Calibration</h2>
        </div>
        {savedNotice && <span className="text-[11px] sm:text-xs text-emerald-400 font-semibold truncate">{savedNotice}</span>}
      </div>

      <div className="flex gap-1.5 overflow-x-auto pb-1.5 mb-2.5 sm:mb-4 shrink-0">
        {(['Graphics', 'Audio', 'Controls', 'HUD Layout', 'Account'] as SettingsTab[]).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`px-4 py-2 text-xs font-semibold whitespace-nowrap ${
              tab === t ? 'bg-amber-500 text-slate-950' : 'bg-slate-900 border border-slate-700 text-slate-300'
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto ls-scroll bg-slate-900/80 border border-slate-700 p-5">
        {tab === 'Graphics' && (
          <div className="space-y-5 max-w-3xl text-xs">
            {/* Auto Device Detection & One-Tap Optimization */}
            <div className="bg-slate-950/90 border border-slate-700 p-4 space-y-3" data-testid="device-capabilities-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Smartphone className="w-4 h-4 text-amber-400" />
                  <span className="font-bold text-white uppercase tracking-wider">
                    Auto Device Detection & Android 10+ Optimizer
                  </span>
                </div>
                <span className="px-2 py-0.5 bg-amber-500/15 border border-amber-400/50 text-amber-300 font-semibold uppercase text-[10px]">
                  Tier: {deviceCaps.recommendedTier}
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                <div className="bg-slate-900/90 border border-slate-800 p-2">
                  <span className="text-slate-400 block">Platform / OS</span>
                  <span className="font-semibold text-white">
                    {deviceCaps.platform === 'android'
                      ? `Android ${deviceCaps.androidVersion ?? 10} (API ${deviceCaps.androidApiLevel ?? 29})`
                      : deviceCaps.platform === 'ios'
                      ? 'iOS'
                      : 'Desktop / WebGL'}
                  </span>
                </div>
                <div className="bg-slate-900/90 border border-slate-800 p-2">
                  <span className="text-slate-400 block">RAM & CPU</span>
                  <span className="font-semibold text-white font-mono-tabular">
                    {deviceCaps.ramTier} ({deviceCaps.ramGb} GB) · {deviceCaps.cpuCores} Cores
                  </span>
                </div>
                <div className="bg-slate-900/90 border border-slate-800 p-2">
                  <span className="text-slate-400 block">Screen & Ratio</span>
                  <span className="font-semibold text-white font-mono-tabular">
                    {deviceCaps.screenWidth}x{deviceCaps.screenHeight} · {deviceCaps.aspectRatioLabel}
                  </span>
                </div>
                <div className="bg-slate-900/90 border border-slate-800 p-2">
                  <span className="text-slate-400 block">GPU / API</span>
                  <span className="font-semibold text-sky-300 truncate block" title={deviceCaps.gpuRenderer}>
                    {deviceCaps.graphicsApi}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <button
                  type="button"
                  data-testid="btn-auto-optimization"
                  onClick={handleAutoOptimize}
                  className="px-4 py-2 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold flex items-center gap-1.5 transition-colors"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  AUTO OPTIMIZATION
                </button>

                <label className="flex items-center gap-2.5 cursor-pointer bg-slate-900 border border-slate-700 px-3 py-1.5">
                  <input
                    type="checkbox"
                    data-testid="toggle-auto-low-end-mode"
                    checked={Boolean(draftSettings.autoLowEndMode)}
                    onChange={(e) => handleToggleLowEndMode(e.target.checked)}
                    className="accent-emerald-400"
                  />
                  <span className="font-semibold text-slate-100 flex items-center gap-1">
                    <Cpu className="w-3.5 h-3.5 text-emerald-400" />
                    AUTO LOW-END MODE (RAM 2GB / Anti-Lag)
                  </span>
                </label>
              </div>
            </div>

            {/* Graphics Presets */}
            <div>
              <p className="font-semibold text-white mb-1">Graphics Quality Preset</p>
              <p className="text-[11px] text-slate-400 mb-2">
                Low (Shadow OFF, AA OFF, Texture 128px, 30 FPS) · Medium (40 FPS) · High (60 FPS) · Ultra (90 FPS jika didukung)
              </p>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {(['Low', 'Medium', 'High', 'Ultra'] as CanonicalGraphicsPreset[]).map((p) => {
                  const active = normalizeGraphicsPreset(draftSettings.graphicsPreset) === p;
                  return (
                    <button
                      key={p}
                      type="button"
                      data-testid={`preset-${p.toLowerCase()}`}
                      onClick={() => applyPreset(p)}
                      className={`px-4 py-2 font-semibold border transition-colors ${
                        active
                          ? 'bg-amber-500 border-amber-300 text-slate-950'
                          : 'bg-slate-950 border-slate-700 text-slate-200 hover:border-amber-400'
                      }`}
                    >
                      {p}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* FPS & Rendering Options */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <label className="block">
                <span className="text-slate-300 block mb-1 flex items-center gap-1">
                  <Zap className="w-3 h-3 text-amber-400" /> FPS Limit & Frame Pacing
                </span>
                <select
                  data-testid="select-fps-limit"
                  value={draftSettings.fpsLimit}
                  onChange={(e) => updateSetting('fpsLimit', Number(e.target.value) as FpsLimitOption)}
                  className="w-full bg-slate-950 border border-slate-700 px-3 py-2 text-white"
                >
                  <option value={20}>20 FPS (Ultra Low · Hemat Baterai Maksimal)</option>
                  <option value={30}>30 FPS (Low · Default Perangkat Low-End)</option>
                  <option value={40}>40 FPS (Medium · Balanced)</option>
                  <option value={60}>60 FPS (High · Smooth)</option>
                  <option value={90}>
                    90 FPS (Ultra{deviceCaps.supportsHighRefresh ? ' · Supported' : ' · Auto-cap jika tidak didukung'})
                  </option>
                </select>
              </label>

              <label className="block">
                <span className="text-slate-300 block mb-1">Shadow Quality</span>
                <select
                  data-testid="select-shadow-quality"
                  value={draftSettings.shadowQuality}
                  onChange={(e) => updateSetting('shadowQuality', e.target.value as PlayerSettings['shadowQuality'])}
                  className="w-full bg-slate-950 border border-slate-700 px-3 py-2 text-white"
                >
                  <option value="Off">Off (Best FPS & Low RAM)</option>
                  <option value="Low">Low (512px Soft Shadow)</option>
                  <option value="Medium">Medium (1024px)</option>
                  <option value="High">High (2048px)</option>
                </select>
              </label>

              <label className="block">
                <span className="text-slate-300 block mb-1">Texture Quality</span>
                <select
                  data-testid="select-texture-quality"
                  value={draftSettings.textureQuality}
                  onChange={(e) => updateSetting('textureQuality', e.target.value as TextureQuality)}
                  className="w-full bg-slate-950 border border-slate-700 px-3 py-2 text-white"
                >
                  <option value="Low">Low (128px · Minimal VRAM)</option>
                  <option value="Medium">Medium (256px · Balanced)</option>
                  <option value="High">High (512px · Full Detail)</option>
                </select>
              </label>

              <label className="block">
                <span className="text-slate-300 block mb-1">Effects & Lighting Quality</span>
                <select
                  data-testid="select-effects-quality"
                  value={draftSettings.effectsQuality || 'Medium'}
                  onChange={(e) => updateSetting('effectsQuality', e.target.value as EffectsQuality)}
                  className="w-full bg-slate-950 border border-slate-700 px-3 py-2 text-white"
                >
                  <option value="Low">Low (Minimal Particles, Static Light)</option>
                  <option value="Medium">Medium (Standard Effects)</option>
                  <option value="High">High (Rich Sparks & Tracer)</option>
                  <option value="Ultra">Ultra (Dynamic Lighting & Full FX)</option>
                </select>
              </label>

              <label className="block">
                <span className="text-slate-300 block mb-1">Render Distance ({draftSettings.renderDistance}m)</span>
                <input
                  type="range"
                  min={120}
                  max={360}
                  step={20}
                  value={draftSettings.renderDistance}
                  onChange={(e) => updateSetting('renderDistance', Number(e.target.value))}
                  className="w-full accent-amber-500"
                />
              </label>

              <label className="block">
                <span className="text-slate-300 block mb-1">Resolution Scale ({Math.round(draftSettings.resolutionScale * 100)}%)</span>
                <input
                  type="range"
                  min={0.55}
                  max={1.0}
                  step={0.05}
                  value={draftSettings.resolutionScale}
                  onChange={(e) => updateSetting('resolutionScale', Number(e.target.value))}
                  className="w-full accent-amber-500"
                />
              </label>

              <label className="block">
                <span className="text-slate-300 block mb-1">
                  Particle Density ({Math.round((draftSettings.particleDensity ?? 0.75) * 100)}%)
                </span>
                <input
                  type="range"
                  min={0.25}
                  max={1.25}
                  step={0.05}
                  value={draftSettings.particleDensity ?? 0.75}
                  onChange={(e) => updateSetting('particleDensity', Number(e.target.value))}
                  className="w-full accent-amber-500"
                />
              </label>
            </div>

            {/* Anti-Lag Toggles */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 bg-slate-950/60 border border-slate-800 p-3">
              <label className="flex items-center gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draftSettings.antiAliasing}
                  onChange={(e) => updateSetting('antiAliasing', e.target.checked)}
                  className="accent-amber-500"
                />
                <span className="text-slate-200">
                  Anti-Aliasing (MSAA){!deviceCaps.supportsMsaa ? ' (Tidak disarankan di GPU ini)' : ''}
                </span>
              </label>

              <label className="flex items-center gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draftSettings.adaptiveFps ?? true}
                  onChange={(e) => updateSetting('adaptiveFps', e.target.checked)}
                  className="accent-amber-500"
                />
                <span className="text-slate-200">Adaptive Graphics (Kurangi efek otomatis saat FPS turun)</span>
              </label>

              <label className="flex items-center gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draftSettings.dynamicResolution ?? true}
                  onChange={(e) => updateSetting('dynamicResolution', e.target.checked)}
                  className="accent-amber-500"
                />
                <span className="text-slate-200">Dynamic Resolution Scaling</span>
              </label>

              <label className="flex items-center gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draftSettings.vsyncEnabled ?? true}
                  onChange={(e) => updateSetting('vsyncEnabled', e.target.checked)}
                  className="accent-amber-500"
                />
                <span className="text-slate-200">V-Sync Frame Pacing</span>
              </label>
            </div>

            <div className="border-t border-slate-800 pt-4">
              <p className="font-semibold text-white mb-1">Skybox 360° Weather Preset (Bermuda)</p>
              <p className="text-[11px] text-slate-400 mb-2">
                Pilih suasana langit awal dan awan cumulonimbus 360° tanpa garis sambungan.
              </p>
              <div className="flex flex-wrap gap-2 mb-3">
                {(['Clear Sky', 'Cloudy Sky', 'Overcast Sky', 'Sunset', 'Night Sky'] as SkyWeatherPreset[]).map((sky) => (
                  <button
                    key={sky}
                    type="button"
                    onClick={() => updateSetting('skyPreset', sky)}
                    className={`px-3 py-1.5 font-semibold ${
                      (draftSettings.skyPreset || 'Cloudy Sky') === sky
                        ? 'bg-sky-400 text-slate-950'
                        : 'bg-slate-950 border border-slate-700 text-slate-200'
                    }`}
                  >
                    {sky}
                  </button>
                ))}
              </div>
              <label className="flex items-center gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={draftSettings.dynamicSkyCycle ?? true}
                  onChange={(e) => updateSetting('dynamicSkyCycle', e.target.checked)}
                  className="accent-sky-400"
                />
                <span className="text-slate-200">Dynamic Sky Time Cycle (Siang → Senja → Malam otomatis)</span>
              </label>
            </div>
          </div>
        )}

        {tab === 'Audio' && (
          <div className="space-y-4 max-w-lg text-xs">
            {(
              [
                ['masterVolume', 'Master Volume'],
                ['musicVolume', 'Lobby & Match Music'],
                ['sfxVolume', 'Weapons & Footsteps SFX'],
                ['uiVolume', 'UI Sound Effects'],
                ['voiceVolume', 'Squad Voice Chat'],
              ] as const
            ).map(([k, label]) => (
              <label key={k} className="block">
                <div className="flex justify-between mb-1">
                  <span className="text-slate-200">{label}</span>
                  <span className="font-mono-tabular text-amber-400">{Math.round(draftSettings[k] * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={draftSettings[k]}
                  onChange={(e) => updateSetting(k, Number(e.target.value))}
                  className="w-full accent-amber-500"
                />
              </label>
            ))}
          </div>
        )}

        {tab === 'Controls' && (
          <div className="space-y-4 max-w-lg text-xs">
            <label className="block">
              <div className="flex justify-between mb-1">
                <span className="text-slate-200">Camera Sensitivity</span>
                <span className="font-mono-tabular text-amber-400">{draftSettings.cameraSensitivity.toFixed(2)}x</span>
              </div>
              <input
                type="range"
                min={0.4}
                max={2.2}
                step={0.05}
                value={draftSettings.cameraSensitivity}
                onChange={(e) => updateSetting('cameraSensitivity', Number(e.target.value))}
                className="w-full accent-amber-500"
              />
            </label>

            <label className="block">
              <div className="flex justify-between mb-1">
                <span className="text-slate-200">ADS / Scope Aim Sensitivity</span>
                <span className="font-mono-tabular text-amber-400">{draftSettings.aimSensitivity.toFixed(2)}x</span>
              </div>
              <input
                type="range"
                min={0.3}
                max={1.8}
                step={0.05}
                value={draftSettings.aimSensitivity}
                onChange={(e) => updateSetting('aimSensitivity', Number(e.target.value))}
                className="w-full accent-amber-500"
              />
            </label>

            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={draftSettings.gyroEnabled}
                onChange={(e) => updateSetting('gyroEnabled', e.target.checked)}
                className="accent-amber-500"
              />
              <span className="text-slate-200">Gyroscope Aiming (Android Sensor)</span>
            </label>

            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={draftSettings.showLeftFireButton}
                onChange={(e) => updateSetting('showLeftFireButton', e.target.checked)}
                className="accent-amber-500"
              />
              <span className="text-slate-200">Show Left Fire Button</span>
            </label>

            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={draftSettings.autoSprint}
                onChange={(e) => updateSetting('autoSprint', e.target.checked)}
                className="accent-amber-500"
              />
              <span className="text-slate-200">Auto-Sprint on Full Joystick Push</span>
            </label>

            <div className="pt-3 border-t border-slate-800 space-y-3">
              <div
                data-testid="settings-indonesia-server"
                className="bg-slate-950 border border-emerald-500/45 p-3 space-y-1"
              >
                <p className="font-semibold text-emerald-300 flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-emerald-400" /> {INDONESIA_SERVER_LABEL} ({INDONESIA_SERVER_NODE})
                </p>
                <p className="text-[11px] text-slate-300">
                  Seluruh pemain diarahkan otomatis ke infrastruktur khusus wilayah Indonesia untuk ping terendah dan matchmaking sesama pemain Indonesia.
                </p>
              </div>

              <div>
                <p className="font-semibold text-white mb-2 flex items-center gap-1.5">
                  <Bot className="w-3.5 h-3.5 text-amber-400" /> Tingkat Kemampuan AI Bot
                </p>
                <div className="grid grid-cols-3 gap-2">
                  {(['Easy', 'Normal', 'Hard'] as BotDifficulty[]).map((diff) => {
                    const active = (draftSettings.botDifficulty || 'Easy') === diff;
                    return (
                      <button
                        key={diff}
                        type="button"
                        data-testid={`settings-bot-${diff.toLowerCase()}`}
                        onClick={() => updateSetting('botDifficulty', diff)}
                        className={`px-3 py-2 text-left border transition-colors ${
                          active
                            ? 'bg-amber-400 border-amber-200 text-slate-950'
                            : 'bg-slate-950 border-slate-700 text-slate-200 hover:border-slate-500'
                        }`}
                      >
                        <span className="block font-bold">{diff} Bot</span>
                        <span className={`block text-[10px] ${active ? 'text-slate-900' : 'text-slate-400'}`}>
                          {diff === 'Easy' ? 'Pemula' : diff === 'Normal' ? 'Menengah' : 'Kompetitif'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {onOpenOnboarding && (
                <div className="pt-1">
                  <button
                    type="button"
                    data-testid="settings-open-onboarding"
                    onClick={onOpenOnboarding}
                    className="w-full py-2.5 px-3 bg-slate-950 hover:bg-slate-800 border border-pink-500/50 text-pink-200 font-semibold flex items-center justify-between"
                  >
                    <span>
                      Ubah Pengalaman & Tutorial ({(profile.experienceLevel || 'beginner').toUpperCase()})
                    </span>
                    <Sparkles className="w-4 h-4 text-pink-400" />
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {tab === 'HUD Layout' && (
          <HudLayoutEditor
            initialLayout={profile.hudLayout}
            onSave={onUpdateHudLayout}
          />
        )}

        {tab === 'Account' && (
          <div className="space-y-4 max-w-md text-xs">
            <div className="bg-slate-950 border border-slate-800 p-4 space-y-1">
              <p className="text-slate-400">Account Provider</p>
              <p className="text-white font-semibold">
                {profile.isGuest
                  ? 'Guest Profile (Upgradeable to Google / Facebook)'
                  : `${
                      profile.authProvider === 'facebook'
                        ? 'Firebase Facebook'
                        : profile.authProvider === 'vk'
                        ? 'VK OAuth 2.0'
                        : profile.authProvider === 'x'
                        ? 'X (Twitter) OAuth 2.0'
                        : 'Firebase Google'
                    } (${profile.email || profile.nickname})`}
              </p>
              <p className="text-slate-400 font-mono-tabular">UID: {profile.uid}</p>
            </div>

            <label className="block">
              <span className="text-slate-300 block mb-1">Language / Bahasa</span>
              <select
                value={draftSettings.language}
                onChange={(e) => updateSetting('language', e.target.value as 'id' | 'en')}
                className="w-full bg-slate-950 border border-slate-700 px-3 py-2 text-white"
              >
                <option value="id">Bahasa Indonesia</option>
                <option value="en">English</option>
              </select>
            </label>

            <label className="flex items-center gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={draftSettings.privacyHideMatchHistory}
                onChange={(e) => updateSetting('privacyHideMatchHistory', e.target.checked)}
                className="accent-amber-500"
              />
              <span className="text-slate-200">Hide Match History from Public Profile</span>
            </label>

            <div className="flex flex-wrap gap-2.5 pt-2">
              {profile.isGuest && (
                <>
                  <button
                    type="button"
                    onClick={onLinkGoogle}
                    className="px-4 py-2 bg-sky-600 hover:bg-sky-500 text-white font-bold"
                  >
                    Upgrade / Link Google
                  </button>
                  <button
                    type="button"
                    onClick={onLinkFacebook}
                    className="px-4 py-2 bg-[#1877F2] hover:bg-[#166fe5] text-white font-bold"
                  >
                    Upgrade / Link Facebook
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={onLogout}
                className="px-4 py-2 bg-red-600 hover:bg-red-500 text-white font-bold"
              >
                Logout Account
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

/* ---------------- MATCHMAKING, PRE-MATCH LOBBY, PAUSE & GAMEOVER MODALS ---------------- */
const MATCHMAKING_PHASE_STEPS = [
  { key: 'SEARCHING_FOR_PLAYERS', label: 'Searching Player' },
  { key: 'FINDING_MATCH', label: 'Finding Match' },
  { key: 'CONNECTING', label: 'Connecting' },
  { key: 'MATCH_FOUND', label: 'Match Found' },
] as const;

export const MatchmakingModal: React.FC<{
  mode: string;
  teamSize?: string;
  pingMs?: number;
  elapsedSec: number;
  statusPayload: MatchmakingStatusPayload | null;
  connectionStatus: ConnectionStatus;
  onRetry?: () => void;
  onLaunchTraining?: () => void;
  onCancel: () => void;
}> = ({
  mode,
  teamSize = 'Squad',
  pingMs = 24,
  elapsedSec,
  statusPayload,
  connectionStatus,
  onRetry,
  onLaunchTraining,
  onCancel,
}) => {
  const isTimeout = statusPayload?.status === 'TIMEOUT';
  const isOffline =
    connectionStatus === 'CONNECTION_LOST' ||
    connectionStatus === 'SERVER_UNAVAILABLE' ||
    statusPayload?.status === 'SERVER_UNAVAILABLE';
  const currentPhaseKey =
    statusPayload?.status === 'WAITING_FOR_PLAYERS'
      ? 'FINDING_MATCH'
      : statusPayload?.status || 'SEARCHING_FOR_PLAYERS';
  const activeStepIdx = MATCHMAKING_PHASE_STEPS.findIndex((s) => s.key === currentPhaseKey);
  const resolvedStepIdx = activeStepIdx === -1 ? 0 : activeStepIdx;
  const humanCount = statusPayload?.humanCount ?? statusPayload?.queuedPlayers ?? 1;
  const botCount = statusPayload?.botCount ?? 0;
  const targetPlayers = statusPayload?.targetPlayers ?? statusPayload?.maxPlayers ?? 50;

  return (
    <div data-testid="matchmaking-modal" className="fixed inset-0 z-40 bg-black/80 flex items-center justify-center p-4">
      <div className="bg-[#0e1522] border border-amber-400 p-5 sm:p-6 max-w-md w-full text-center space-y-4">
        <div className="flex items-center justify-between text-[11px] font-semibold tracking-wider text-amber-400">
          <span>
            {mode.toUpperCase()} {mode !== 'Training Ground' ? `· ${teamSize.toUpperCase()}` : ''} · BERMUDA
          </span>
          <span className="text-emerald-300 font-mono-tabular">
            {INDONESIA_SERVER_LABEL} {isOffline ? '' : `· ${pingMs}ms`}
          </span>
        </div>

        <div className="inline-flex items-center gap-2 px-3 py-1 bg-slate-900 border border-slate-700 text-xs font-bold">
          {isOffline ? (
            <WifiOff className="w-3.5 h-3.5 text-red-400" />
          ) : (
            <Wifi className="w-3.5 h-3.5 text-emerald-400" />
          )}
          <span className={isOffline || isTimeout ? 'text-red-300' : 'text-emerald-300'}>
            {isOffline
              ? 'SERVER INDONESIA TIDAK TERSEDIA'
              : statusPayload?.phaseLabel || currentPhaseKey.replace(/_/g, ' ')}
          </span>
        </div>

        <h3 className="font-display text-2xl font-bold text-white">
          {isOffline
            ? 'KONEKSI TERPUTUS'
            : isTimeout
            ? 'MATCHMAKING TIMEOUT'
            : 'MATCHMAKING INDONESIA'}
        </h3>

        {!isOffline && !isTimeout && (
          <div className="grid grid-cols-4 gap-1 text-[10px]">
            {MATCHMAKING_PHASE_STEPS.map((st, idx) => {
              const reached = idx <= resolvedStepIdx;
              const current = idx === resolvedStepIdx;
              return (
                <div
                  key={st.key}
                  className={`px-1.5 py-1.5 border font-semibold transition-colors ${
                    current
                      ? 'bg-amber-500/20 border-amber-400 text-amber-300'
                      : reached
                      ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-300'
                      : 'bg-slate-950 border-slate-800 text-slate-500'
                  }`}
                >
                  {st.label}
                </div>
              );
            })}
          </div>
        )}

        {isOffline ? (
          <p data-testid="matchmaking-offline-msg" className="text-xs text-red-300 leading-relaxed">
            Server Indonesia sedang tidak tersedia atau koneksi internet terputus. Silakan periksa jaringan Anda lalu tekan Coba Lagi.
          </p>
        ) : isTimeout ? (
          <p className="text-xs text-amber-200">
            {statusPayload?.reason ||
              'Waktu tunggu habis di server Indonesia. Silakan coba cari pertandingan lagi.'}
          </p>
        ) : (
          <p className="text-xs text-slate-300">
            {statusPayload?.phaseLabel
              ? `${statusPayload.phaseLabel} di ${INDONESIA_SERVER_NODE} (mengisi otomatis AI Bot jika slot belum penuh)...`
              : `Mencari pemain Indonesia aktif di ${INDONESIA_SERVER_NODE}...`}
          </p>
        )}

        <div className="grid grid-cols-3 gap-2 text-xs bg-slate-900/90 border border-slate-800 p-3">
          <div>
            <span className="text-slate-400 block text-[10px]">Pemain ID</span>
            <span
              data-testid="matchmaking-human-count"
              className="font-mono-tabular text-base font-bold text-emerald-400"
            >
              {humanCount}/{targetPlayers}
            </span>
          </div>
          <div>
            <span className="text-slate-400 block text-[10px] flex items-center justify-center gap-1">
              <Bot className="w-3 h-3 text-amber-400" /> AI Bot
            </span>
            <span
              data-testid="matchmaking-bot-count"
              className="font-mono-tabular text-base font-bold text-amber-300"
            >
              {botCount}
            </span>
          </div>
          <div>
            <span className="text-slate-400 block text-[10px]">Waktu</span>
            <span className="font-mono-tabular text-base font-bold text-sky-400">
              {statusPayload?.elapsedSec ?? elapsedSec}s
            </span>
          </div>
        </div>

        {mode === 'Ranked' && !isOffline && (
          <div
            data-testid="matchmaking-ranked-notice"
            className="bg-amber-950/45 border border-amber-500/50 px-3 py-2 text-left text-[11px] text-amber-200 flex items-start gap-2"
          >
            <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <span>
              {statusPayload?.rankedRuleNotice ||
                'Mode Ranked menggunakan antrean kompetitif Indonesia terpisah; jika pemain manusia belum mencapai 50 peserta, slot kosong diisi AI Bot secara transparan.'}
            </span>
          </div>
        )}

        <div className="flex flex-col gap-2 pt-1">
          {(isTimeout || isOffline) && onRetry && (
            <button
              type="button"
              data-testid="matchmaking-retry-btn"
              onClick={onRetry}
              className="w-full py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold flex items-center justify-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Coba Lagi
            </button>
          )}
          {onLaunchTraining && (isTimeout || isOffline) && (
            <button
              type="button"
              onClick={onLaunchTraining}
              className="w-full py-2 bg-slate-800 hover:bg-slate-700 border border-sky-500/60 text-sky-300 text-xs font-semibold"
            >
              Masuk Training Ground [BOT Practice]
            </button>
          )}
          <button
            type="button"
            onClick={onCancel}
            className="w-full py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold"
          >
            Kembali ke Lobby
          </button>
        </div>
      </div>
    </div>
  );
};

export const PreMatchLobbyModal: React.FC<{
  room: PreMatchLobbyState;
  localUid: string;
  onToggleReady: (ready: boolean) => void;
  onLeave: () => void;
}> = ({ room, localUid, onToggleReady, onLeave }) => {
  const localPlayer = room.players.find((p) => p.uid === localUid);
  const readyCount = room.players.filter((p) => p.ready).length;
  const humanCount = room.humanCount ?? room.players.filter((p) => !p.isBot).length;
  const botCount = room.botCount ?? room.players.filter((p) => p.isBot).length;

  return (
    <div
      data-testid="prematch-lobby-overlay"
      className="fixed inset-0 z-30 pointer-events-none flex flex-col justify-between p-4 sm:p-6"
    >
      {/* Top Banner */}
      <div className="mx-auto w-full max-w-2xl bg-[#0e1522]/92 border border-amber-400 px-4 py-3 pointer-events-auto shadow-2xl space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-[10px] font-bold tracking-widest text-amber-400 uppercase">
              PRE-MATCH LOBBY · {room.mode} ({room.teamSize}) · {INDONESIA_SERVER_LABEL}
            </p>
            <h3 className="font-display text-lg sm:text-xl font-bold text-white flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5">
                <Users className="w-4 h-4 text-emerald-400" />
                Pemain: {humanCount}
              </span>
              <span
                data-testid="prematch-bot-summary"
                className="inline-flex items-center gap-1 text-amber-300 text-sm"
              >
                <Bot className="w-4 h-4" />
                AI Bot: {botCount}
              </span>
              <span className="text-xs text-slate-300 font-mono-tabular">
                ({room.players.length}/{room.maxPlayers} · Siap {readyCount}/{room.players.length})
              </span>
            </h3>
          </div>
          <div className="text-right">
            <span className="text-[10px] text-slate-400 block">STARTING IN</span>
            <span
              data-testid="prematch-countdown"
              className="font-mono-tabular text-2xl font-extrabold text-amber-400"
            >
              {room.countdownSec}s
            </span>
          </div>
        </div>

        {room.mode === 'Ranked' && room.rankedRuleNotice && (
          <div
            data-testid="prematch-ranked-notice"
            className="bg-amber-950/50 border border-amber-500/50 px-3 py-1.5 text-[11px] text-amber-200 flex items-center gap-2"
          >
            <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span>{room.rankedRuleNotice}</span>
          </div>
        )}
      </div>

      {/* Bottom Roster & Ready Controls */}
      <div className="mx-auto w-full max-w-3xl bg-[#0e1522]/94 border border-slate-700 p-4 pointer-events-auto space-y-3 shadow-2xl">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-44 overflow-y-auto ls-scroll">
          {room.players.map((p) => (
            <div
              key={p.uid}
              className={`flex items-center justify-between px-3 py-2 border text-xs ${
                p.uid === localUid
                  ? 'bg-slate-900 border-amber-400/70'
                  : 'bg-slate-950 border-slate-800'
              }`}
            >
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="font-bold text-white truncate">{p.nickname}</span>
                  {p.isBot && (
                    <span
                      data-testid="prematch-bot-badge"
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 bg-amber-500/20 border border-amber-400/60 text-amber-300 text-[9px] font-bold shrink-0"
                    >
                      <Bot className="w-2.5 h-2.5" /> AI BOT · {p.botDifficulty || 'Easy'}
                    </span>
                  )}
                  <span className="text-[10px] text-amber-300 font-mono-tabular">Lv.{p.level}</span>
                  <span className="text-[10px] text-sky-300">{p.rankTier}</span>
                </div>
                <span className="text-[10px] text-slate-400 font-mono-tabular">
                  {p.playerCode} · {p.isBot ? 'AI Unit' : `${p.pingMs}ms`}
                </span>
              </div>
              <span
                className={`px-2 py-0.5 text-[10px] font-bold flex items-center gap-1 shrink-0 ${
                  p.ready
                    ? 'bg-emerald-500/20 border border-emerald-400 text-emerald-300'
                    : 'bg-slate-800 border border-slate-600 text-slate-300'
                }`}
              >
                {p.ready && <Check className="w-3 h-3" />}
                {p.ready ? 'READY' : 'WAIT'}
              </span>
            </div>
          ))}
        </div>

        <div className="flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={onLeave}
            className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold"
          >
            Keluar Lobby
          </button>
          <button
            type="button"
            data-testid="prematch-ready-btn"
            onClick={() => onToggleReady(!localPlayer?.ready)}
            className={`flex-1 py-2.5 font-display font-bold text-sm tracking-wide ${
              localPlayer?.ready
                ? 'bg-slate-700 text-slate-200 hover:bg-slate-600'
                : 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
            }`}
          >
            {localPlayer?.ready ? 'BATAL SIAP (TUNGGU COUNTDOWN)' : 'SIAP PERTANDINGAN'}
          </button>
        </div>
      </div>
    </div>
  );
};

export const PauseModal: React.FC<{
  settings?: PlayerSettings;
  onUpdateSettings?: (next: PlayerSettings) => void;
  onResume: () => void;
  onCustomizeHud: () => void;
  onLeave: () => void;
}> = ({ settings, onUpdateSettings, onResume, onCustomizeHud, onLeave }) => (
  <div data-testid="pause-modal" className="fixed inset-0 z-40 bg-black/75 flex items-center justify-center p-2 sm:p-4 ls-safe-area">
    <div className="bg-[#0e1522] border border-slate-600 p-3.5 sm:p-5 max-w-sm w-full max-h-[94dvh] overflow-y-auto ls-scroll space-y-2 sm:space-y-3 text-center">
      <h3 className="font-display text-xl sm:text-2xl font-bold text-white">MATCH PAUSED</h3>
      <p className="text-[11px] sm:text-xs text-slate-400">Battleground simulation paused.</p>
      {settings && onUpdateSettings && (
        <div className="border border-slate-700/80 bg-slate-900/70 p-2.5 text-left space-y-2">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-slate-300 font-semibold">Sky Preset</span>
            <label className="flex items-center gap-1.5 text-slate-400 cursor-pointer">
              <input
                type="checkbox"
                checked={settings.dynamicSkyCycle ?? true}
                onChange={(e) => onUpdateSettings({ ...settings, dynamicSkyCycle: e.target.checked })}
                className="accent-sky-400"
              />
              Auto Cycle
            </label>
          </div>
          <div className="flex flex-wrap gap-1">
            {(['Clear Sky', 'Cloudy Sky', 'Overcast Sky', 'Sunset', 'Night Sky'] as SkyWeatherPreset[]).map((sky) => (
              <button
                key={sky}
                type="button"
                onClick={() => onUpdateSettings({ ...settings, skyPreset: sky })}
                className={`px-2 py-1 text-[10px] font-semibold ${
                  (settings.skyPreset || 'Cloudy Sky') === sky
                    ? 'bg-sky-400 text-slate-950'
                    : 'bg-slate-950 border border-slate-700 text-slate-300'
                }`}
              >
                {sky}
              </button>
            ))}
          </div>
          <div className="flex items-center justify-between pt-1">
            <span className="text-[11px] text-slate-300 font-semibold">Quality</span>
            <div className="flex gap-1">
              {(['Low', 'Medium', 'High', 'Ultra'] as CanonicalGraphicsPreset[]).map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => onUpdateSettings(applyPresetToSettings(settings, q))}
                  className={`px-2 py-0.5 text-[10px] font-semibold ${
                    normalizeGraphicsPreset(settings.graphicsPreset) === q
                      ? 'bg-amber-400 text-slate-950'
                      : 'bg-slate-950 border border-slate-700 text-slate-300'
                  }`}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      <div className="pt-1 space-y-2">
        <button type="button" onClick={onResume} className="w-full py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-xs">
          Resume Match
        </button>
        <button
          type="button"
          onClick={onCustomizeHud}
          className="w-full py-2.5 bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-100 font-semibold text-xs flex items-center justify-center gap-1.5"
        >
          <SlidersHorizontal className="w-3.5 h-3.5 text-amber-400" /> Customize HUD Layout
        </button>
        <button type="button" onClick={onLeave} className="w-full py-2.5 bg-red-950/90 border border-red-600 text-red-200 font-semibold text-xs">
          Return to Lobby
        </button>
      </div>
    </div>
  </div>
);

export const HudEditorModal: React.FC<{
  initialLayout: HudLayoutConfig;
  onSave: (next: HudLayoutConfig) => void;
  onClose: () => void;
}> = ({ initialLayout, onSave, onClose }) => (
  <div data-testid="hud-editor-modal" className="fixed inset-0 z-50 bg-[#070b12]/95 flex flex-col p-4 sm:p-6 overflow-y-auto ls-scroll">
    <div className="max-w-5xl w-full mx-auto space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="font-display text-xl font-bold text-white flex items-center gap-2">
          <SlidersHorizontal className="w-5 h-5 text-amber-400" /> Custom HUD Editor
        </h3>
        <span className="text-xs text-slate-400">Drag tombol atau pilih preset jari</span>
      </div>
      <div className="bg-slate-900/90 border border-slate-700 p-4">
        <HudLayoutEditor initialLayout={initialLayout} onSave={onSave} onClose={onClose} />
      </div>
    </div>
  </div>
);

export const MatchResultModal: React.FC<{
  result: {
    won: boolean;
    placement: number;
    totalPlayers: number;
    eliminations: number;
    damageDealt: number;
    survivalSeconds: number;
    xpEarned: number;
    coinsEarned: number;
    rankDelta: number;
    validated?: boolean;
    mode?: string;
    region?: ServerRegion;
    scoreboard?: {
      uid: string;
      playerCode: string;
      nickname: string;
      placement: number;
      eliminations: number;
      damageDealt: number;
      alive: boolean;
    }[];
  };
  onReturnLobby: () => void;
  onPlayAgain: () => void;
}> = ({ result, onReturnLobby, onPlayAgain }) => (
  <div data-testid="gameover-modal" className="fixed inset-0 z-40 bg-black/85 flex items-center justify-center p-4">
    <div className="bg-[#0e1522] border border-amber-400 p-6 max-w-md w-full space-y-4 max-h-[92dvh] overflow-y-auto ls-scroll">
      <div className="text-center">
        <div className="flex items-center justify-center gap-2 mb-1">
          <p className="text-xs font-semibold tracking-widest text-amber-400">
            {result.won ? 'LAST SURVIVOR VICTORY' : 'ELIMINATED IN ACTION'}
          </p>
          {result.mode === 'Training Ground' ? (
            <span className="px-1.5 py-0.5 text-[9px] font-bold bg-sky-900/70 border border-sky-500 text-sky-200">
              TRAINING [BOT]
            </span>
          ) : (
            <span className="px-1.5 py-0.5 text-[9px] font-bold bg-emerald-900/70 border border-emerald-400 text-emerald-200 inline-flex items-center gap-1">
              <ShieldCheck className="w-3 h-3" /> {result.validated ? 'SERVER VALIDATED' : 'ONLINE PvP'}
            </span>
          )}
        </div>
        <h3 className="font-display text-3xl font-bold text-white mt-1">
          RANK #{result.placement} / {result.totalPlayers}
        </h3>
      </div>

      <div className="grid grid-cols-3 gap-2.5 text-center text-xs">
        <div className="bg-slate-900 border border-slate-700 p-3">
          <span className="text-slate-400 block">Eliminations</span>
          <span className="font-mono-tabular text-lg font-bold text-amber-400">{result.eliminations}</span>
        </div>
        <div className="bg-slate-900 border border-slate-700 p-3">
          <span className="text-slate-400 block">Damage</span>
          <span className="font-mono-tabular text-lg font-bold text-white">{result.damageDealt}</span>
        </div>
        <div className="bg-slate-900 border border-slate-700 p-3">
          <span className="text-slate-400 block">Survived</span>
          <span className="font-mono-tabular text-lg font-bold text-sky-400">{result.survivalSeconds}s</span>
        </div>
      </div>

      <div className="bg-slate-900/80 border border-slate-700 px-4 py-2.5 flex justify-between text-xs font-mono-tabular">
        <span className="text-emerald-400">+{result.xpEarned} XP</span>
        <span className="text-amber-400">+{result.coinsEarned} Coins</span>
        <span className={result.rankDelta >= 0 ? 'text-sky-400' : 'text-red-400'}>
          {result.rankDelta >= 0 ? `+${result.rankDelta}` : result.rankDelta} RP
        </span>
      </div>

      {result.scoreboard && result.scoreboard.length > 0 && (
        <div className="bg-slate-950 border border-slate-800 p-3 space-y-1.5 text-xs">
          <p className="text-[10px] font-bold tracking-wider text-slate-400 uppercase">
            Server Match Scoreboard ({INDONESIA_SERVER_LABEL})
          </p>
          {result.scoreboard.slice(0, 6).map((row) => (
            <div key={row.uid} className="flex items-center justify-between text-[11px] border-b border-slate-900 pb-1 last:border-0 last:pb-0">
              <span className={row.placement === 1 ? 'text-amber-300 font-bold' : 'text-slate-200'}>
                #{row.placement} {row.nickname}
              </span>
              <span className="font-mono-tabular text-slate-400">
                {row.eliminations} Kills · {row.damageDealt} DMG
              </span>
            </div>
          ))}
        </div>
      )}

      <div className="flex gap-3">
        <button type="button" onClick={onReturnLobby} className="flex-1 py-2.5 bg-slate-800 hover:bg-slate-700 text-white text-xs font-semibold">
          Back to Lobby
        </button>
        <button type="button" data-start="true" onClick={onPlayAgain} className="flex-1 py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 text-xs font-bold">
          Play Again
        </button>
      </div>
    </div>
  </div>
);
