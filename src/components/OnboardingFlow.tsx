import React, { useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  Compass,
  Crosshair,
  Globe,
  Shield,
  Sparkles,
  Swords,
  Target,
  UserRound,
} from 'lucide-react';
import { getBotDifficultyForExperience, INDONESIA_SERVER_LABEL, INDONESIA_SERVER_NODE } from '../game/rules';
import { BotDifficulty, ExperienceLevel } from '../game/types';

interface OnboardingFlowProps {
  initialNickname: string;
  initialExperience?: ExperienceLevel;
  reconfigureMode?: boolean;
  onComplete: (payload: {
    nickname: string;
    experienceLevel: ExperienceLevel;
    botDifficulty: BotDifficulty;
  }) => void;
  onCancelReconfigure?: () => void;
}

interface ExperienceCardDef {
  id: ExperienceLevel;
  title: string;
  subtitle: string;
  botBadge: string;
  botDifficulty: BotDifficulty;
  image: string;
  accentBorder: string;
  accentText: string;
  badgeBg: string;
  bullets: string[];
}

const EXPERIENCE_CARDS: ExperienceCardDef[] = [
  {
    id: 'beginner',
    title: 'BEGINNER',
    subtitle: 'Pemain Pemula',
    botBadge: 'Easy AI Bot',
    botDifficulty: 'Easy',
    image: '/src/assets/images/onboarding_beginner_1796217653847.jpg',
    accentBorder: 'border-emerald-400',
    accentText: 'text-emerald-300',
    badgeBg: 'bg-emerald-500/20 border-emerald-400/60 text-emerald-200',
    bullets: [
      'Bot memiliki tingkat kesulitan mudah.',
      'Tutorial dasar kontrol, looting & safe zone tersedia.',
      'Matchmaking lebih ramah untuk belajar bertahap.',
    ],
  },
  {
    id: 'intermediate',
    title: 'INTERMEDIATE',
    subtitle: 'Pemain Menengah',
    botBadge: 'Normal AI Bot',
    botDifficulty: 'Normal',
    image: '/src/assets/images/onboarding_intermediate_1796217653412.jpg',
    accentBorder: 'border-amber-400',
    accentText: 'text-amber-300',
    badgeBg: 'bg-amber-500/20 border-amber-400/60 text-amber-200',
    bullets: [
      'Bot memiliki kemampuan menengah & cover aktif.',
      'Musuh lebih responsif saat pertempuran jarak menengah.',
      'Panduan taktis lanjutan tersedia sebelum ke lobby.',
    ],
  },
  {
    id: 'advanced',
    title: 'ADVANCED',
    subtitle: 'Pemain Berpengalaman',
    botBadge: 'Hard AI Bot',
    botDifficulty: 'Hard',
    image: '/src/assets/images/onboarding_advanced_1796217654069.jpg',
    accentBorder: 'border-rose-400',
    accentText: 'text-rose-300',
    badgeBg: 'bg-rose-500/20 border-rose-400/60 text-rose-200',
    bullets: [
      'Bot memiliki kemampuan tinggi, akurat & strategis.',
      'Pertandingan lebih kompetitif tanpa bantuan tutorial dasar.',
      'Siap langsung terjun melawan skuad Indonesia.',
    ],
  },
];

interface TutorialSlide {
  title: string;
  detail: string;
  icon: React.ReactNode;
}

const TUTORIAL_SLIDES_BY_LEVEL: Record<ExperienceLevel, TutorialSlide[]> = {
  beginner: [
    {
      title: '1. Kontrol Dasar & Tembak',
      detail: 'Gunakan Joystick kiri untuk bergerak, geser layar kanan untuk membidik, lalu tekan tombol Fire atau Aim (Scope).',
      icon: <Crosshair className="w-5 h-5 text-emerald-300" />,
    },
    {
      title: '2. Cari Perlengkapan & Armor',
      detail: 'Masuki bangunan di Pulau Bermuda untuk mengambil senjata, Vest Armor, Helmet, Backpack, dan Medkit.',
      icon: <Shield className="w-5 h-5 text-sky-300" />,
    },
    {
      title: '3. Safe Zone & AI Bot Ramah Pemula',
      detail: 'Tetap berada di dalam lingkaran aman pada minimap. AI Bot Easy akan berpatroli dan membantumu berlatih.',
      icon: <Compass className="w-5 h-5 text-amber-300" />,
    },
  ],
  intermediate: [
    {
      title: '1. Rotasi Zona & Cover Bermuda',
      detail: 'Manfaatkan dataran tinggi Peak dan bangunan Clock Tower sebagai perlindungan saat rotasi menuju Safe Zone.',
      icon: <Compass className="w-5 h-5 text-amber-300" />,
    },
    {
      title: '2. Pertempuran Melawan Normal AI Bot & Pemain',
      detail: 'Normal AI Bot akan berlindung dan melakukan strafe saat ditembak. Gunakan granat atau flanking untuk menang.',
      icon: <Swords className="w-5 h-5 text-pink-300" />,
    },
  ],
  advanced: [
    {
      title: 'Briefing Kompetitif Indonesia',
      detail: 'Mode Advanced mengaktifkan Hard AI Bot (akurasi & reaksi tinggi) serta langsung membuka Main Lobby tanpa panduan dasar.',
      icon: <Target className="w-5 h-5 text-rose-300" />,
    },
  ],
};

export const OnboardingFlow: React.FC<OnboardingFlowProps> = ({
  initialNickname,
  initialExperience = 'beginner',
  reconfigureMode = false,
  onComplete,
  onCancelReconfigure,
}) => {
  const [step, setStep] = useState<'nickname' | 'experience' | 'tutorial'>(
    reconfigureMode ? 'experience' : 'nickname'
  );
  const [nickname, setNickname] = useState(() => {
    const clean = (initialNickname || '').trim();
    return clean.length >= 2 ? clean : 'Survivor_ID';
  });
  const [nicknameError, setNicknameError] = useState('');
  const [selectedLevel, setSelectedLevel] = useState<ExperienceLevel>(initialExperience);
  const [animatingCard, setAnimatingCard] = useState<ExperienceLevel | null>(null);
  const [tutorialIndex, setTutorialIndex] = useState(0);

  const slides = TUTORIAL_SLIDES_BY_LEVEL[selectedLevel];
  const activeSlide = slides[Math.min(tutorialIndex, slides.length - 1)];

  const handleConfirmNickname = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = nickname.trim();
    if (cleaned.length < 2 || cleaned.length > 24) {
      setNicknameError('Nama pemain harus 2 sampai 24 karakter.');
      return;
    }
    setNicknameError('');
    setNickname(cleaned);
    setStep('experience');
  };

  const handleChooseExperience = (level: ExperienceLevel) => {
    setSelectedLevel(level);
    setAnimatingCard(level);
    setTutorialIndex(0);
    window.setTimeout(() => {
      setAnimatingCard(null);
      setStep('tutorial');
    }, 260);
  };

  const handleFinish = () => {
    const cleanName = nickname.trim().slice(0, 24) || 'Survivor_ID';
    onComplete({
      nickname: cleanName,
      experienceLevel: selectedLevel,
      botDifficulty: getBotDifficultyForExperience(selectedLevel),
    });
  };

  return (
    <div
      data-testid="onboarding-flow"
      className="fixed inset-0 z-50 bg-[#080612] text-slate-100 flex flex-col justify-between ls-safe-area overflow-y-auto ls-scroll"
    >
      {/* Background illustration & dark scrim (zero backdrop-blur) */}
      <img
        src="/src/assets/images/bg_match_map_1796138126903.jpg"
        alt="Bermuda Background"
        className="fixed inset-0 w-full h-full object-cover opacity-20 pointer-events-none"
      />
      <div className="fixed inset-0 bg-gradient-to-b from-[#0c0819]/92 via-[#090714]/88 to-[#05040a]/96 pointer-events-none" />

      {/* Top Bar */}
      <header className="relative z-10 flex items-center justify-between gap-3 px-4 py-3 sm:px-8 sm:py-4 border-b border-pink-500/25 bg-[#0c081a]/95">
        <div className="flex items-center gap-3">
          {reconfigureMode && onCancelReconfigure && (
            <button
              type="button"
              data-testid="onboarding-cancel-btn"
              onClick={onCancelReconfigure}
              className="px-2.5 py-1.5 bg-slate-900 border border-slate-700 hover:border-amber-400 text-xs text-slate-200 flex items-center gap-1"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> Kembali
            </button>
          )}
          <div>
            <p className="text-[10px] font-bold tracking-[0.22em] text-amber-400 uppercase">
              LAST SURVIVOR V4 · PLAYER SYSTEM V5
            </p>
            <h1 className="font-display text-base sm:text-xl font-extrabold text-white">
              {step === 'nickname'
                ? 'IDENTITAS SURVIVOR BARU'
                : step === 'experience'
                ? 'PILIH PENGALAMAN BERMAIN'
                : 'TUTORIAL & PERSIAPAN TERJUN'}
            </h1>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span
            data-testid="onboarding-server-badge"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#130e26] border border-emerald-400/50 text-[11px] font-bold text-emerald-300"
          >
            <Globe className="w-3.5 h-3.5 text-emerald-400" />
            {INDONESIA_SERVER_LABEL} ({INDONESIA_SERVER_NODE})
          </span>
        </div>
      </header>

      {/* Main Content */}
      <main className="relative z-10 flex-1 flex items-center justify-center px-4 py-4 sm:px-8">
        {step === 'nickname' && (
          <form
            onSubmit={handleConfirmNickname}
            data-testid="onboarding-nickname-step"
            className="w-full max-w-md bg-[#120d22]/96 border border-pink-500/50 p-6 space-y-5 shadow-2xl animate-ls-panel-in"
          >
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 bg-gradient-to-br from-amber-400 to-orange-500 text-slate-950 flex items-center justify-center shrink-0">
                <UserRound className="w-6 h-6" />
              </div>
              <div>
                <h2 className="font-display text-lg font-bold text-white">Buat Nama Pemain</h2>
                <p className="text-xs text-slate-300">
                  Nama ini tampil di Lobby Indonesia, Squad & Scoreboard.
                </p>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-pink-200 mb-1.5">
                Nickname Survivor (2–24 karakter)
              </label>
              <input
                type="text"
                data-testid="onboarding-nickname-input"
                maxLength={24}
                value={nickname}
                onChange={(e) => {
                  setNickname(e.target.value);
                  if (nicknameError) setNicknameError('');
                }}
                placeholder="Contoh: GarudaPro_ID"
                className="w-full bg-[#090612] border border-pink-500/45 focus:border-amber-400 outline-none px-3.5 py-2.5 text-sm font-semibold text-white"
              />
              {nicknameError && (
                <p className="text-[11px] text-red-400 mt-1.5">{nicknameError}</p>
              )}
            </div>

            <button
              type="submit"
              data-testid="onboarding-nickname-next"
              className="w-full py-3 bg-gradient-to-r from-amber-400 to-orange-500 hover:from-amber-300 hover:to-orange-400 text-slate-950 font-display font-extrabold text-sm tracking-wider flex items-center justify-center gap-2 transition-all active:scale-[0.99]"
            >
              LANJUT PILIH PENGALAMAN <ArrowRight className="w-4 h-4" />
            </button>
          </form>
        )}

        {step === 'experience' && (
          <div
            data-testid="onboarding-experience-step"
            className="w-full max-w-5xl space-y-4 animate-ls-panel-in"
          >
            <div className="text-center space-y-1">
              <p className="text-xs sm:text-sm text-slate-200">
                Pilih tingkat pengalaman untuk menyesuaikan kemampuan awal AI Bot & kedalaman tutorial.
              </p>
              <p className="text-[11px] text-amber-300/90">
                Semua pemain Indonesia tetap dapat bermain bersama di server yang sama.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5 sm:gap-4">
              {EXPERIENCE_CARDS.map((card) => {
                const isSelected = selectedLevel === card.id;
                const isAnimating = animatingCard === card.id;
                return (
                  <div
                    key={card.id}
                    data-testid={`onboarding-card-${card.id}`}
                    className={`bg-[#120d22]/96 border-2 flex flex-col justify-between overflow-hidden transition-all duration-200 ${
                      isAnimating
                        ? 'scale-[1.03] border-amber-300 shadow-[0_0_28px_rgba(251,191,36,0.45)]'
                        : isSelected
                        ? `${card.accentBorder} shadow-[0_0_20px_rgba(244,114,182,0.22)]`
                        : 'border-slate-700/80 hover:border-pink-400/70'
                    }`}
                  >
                    <div>
                      <div className="relative h-32 sm:h-36 bg-[#090612] overflow-hidden">
                        <img
                          src={card.image}
                          alt={card.title}
                          className="w-full h-full object-cover transition-transform duration-300 hover:scale-105"
                        />
                        <div className="absolute inset-0 bg-gradient-to-t from-[#120d22] via-transparent to-black/35" />
                        <span
                          className={`absolute top-2.5 right-2.5 inline-flex items-center gap-1 px-2 py-0.5 border text-[10px] font-bold ${card.badgeBg}`}
                        >
                          <Bot className="w-3 h-3" />
                          {card.botBadge}
                        </span>
                      </div>

                      <div className="p-4 space-y-2.5">
                        <div>
                          <p className={`text-[10px] font-bold tracking-widest uppercase ${card.accentText}`}>
                            {card.subtitle}
                          </p>
                          <h2 className="font-display text-xl font-extrabold text-white">
                            {card.title}
                          </h2>
                        </div>
                        <ul className="space-y-1.5 text-xs text-slate-300">
                          {card.bullets.map((b, i) => (
                            <li key={i} className="flex items-start gap-2">
                              <Sparkles className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${card.accentText}`} />
                              <span>{b}</span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    <div className="p-4 pt-1">
                      <button
                        type="button"
                        data-testid={`onboarding-select-${card.id}`}
                        onClick={() => handleChooseExperience(card.id)}
                        className={`w-full py-2.5 font-display font-extrabold text-sm tracking-widest transition-all active:scale-95 ${
                          isAnimating || isSelected
                            ? 'bg-gradient-to-r from-amber-400 to-orange-500 text-slate-950'
                            : 'bg-slate-800 hover:bg-amber-400 text-white hover:text-slate-950 border border-slate-600'
                        }`}
                      >
                        PILIH
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {step === 'tutorial' && (
          <div
            data-testid="onboarding-tutorial-step"
            className="w-full max-w-xl bg-[#120d22]/96 border border-amber-400/70 p-5 sm:p-6 space-y-5 shadow-2xl animate-ls-panel-in"
          >
            <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-3">
              <div>
                <p className="text-[10px] font-bold tracking-widest text-amber-400 uppercase">
                  PENGALAMAN DIPILIH: {selectedLevel.toUpperCase()} ({getBotDifficultyForExperience(selectedLevel)} BOT)
                </p>
                <h2 className="font-display text-xl font-bold text-white mt-0.5">
                  {activeSlide.title}
                </h2>
              </div>
              <div className="w-10 h-10 bg-slate-900 border border-slate-700 flex items-center justify-center shrink-0">
                {activeSlide.icon}
              </div>
            </div>

            <p className="text-xs sm:text-sm text-slate-200 leading-relaxed bg-[#090612] border border-slate-800 p-4">
              {activeSlide.detail}
            </p>

            {/* Step Dots */}
            {slides.length > 1 && (
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>
                  Panduan {tutorialIndex + 1} / {slides.length}
                </span>
                <div className="flex items-center gap-1.5">
                  {slides.map((_, idx) => (
                    <span
                      key={idx}
                      className={`h-1.5 w-6 ${
                        idx === tutorialIndex ? 'bg-amber-400' : 'bg-slate-700'
                      }`}
                    />
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setStep('experience')}
                className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-xs font-semibold text-slate-200"
              >
                Ganti Pilihan
              </button>

              {tutorialIndex < slides.length - 1 ? (
                <button
                  type="button"
                  data-testid="onboarding-tutorial-next"
                  onClick={() => setTutorialIndex((i) => i + 1)}
                  className="flex-1 py-2.5 bg-amber-500 hover:bg-amber-400 text-slate-950 font-display font-bold text-xs sm:text-sm tracking-wider flex items-center justify-center gap-1.5"
                >
                  LANJUT TUTORIAL <ArrowRight className="w-4 h-4" />
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="onboarding-finish-btn"
                  onClick={handleFinish}
                  className="flex-1 py-2.5 bg-gradient-to-r from-emerald-400 to-emerald-500 hover:brightness-110 text-slate-950 font-display font-extrabold text-xs sm:text-sm tracking-wider flex items-center justify-center gap-1.5"
                >
                  <Check className="w-4 h-4" /> MASUK MAIN LOBBY
                </button>
              )}
            </div>
          </div>
        )}
      </main>

      {/* Bottom Step Indicator */}
      <footer className="relative z-10 px-6 py-2.5 bg-[#0c081a]/95 border-t border-pink-500/20 flex items-center justify-between text-[11px] text-slate-400">
        <span>Survivor: {nickname || 'Survivor_ID'}</span>
        <span>
          Langkah {step === 'nickname' ? '1' : step === 'experience' ? '2' : '3'} / 3
        </span>
      </footer>
    </div>
  );
};
