import React from 'react';
import { getItemImagePath } from '../game/catalog';
import { Rarity } from '../game/types';

const RARITY_FRAME: Record<Rarity, string> = {
  Common: 'border-slate-600/80 bg-slate-950/80',
  Rare: 'border-sky-400/75 bg-sky-950/35',
  Epic: 'border-purple-400/80 bg-purple-950/40',
  Legendary: 'border-amber-400/90 bg-amber-950/35',
};

interface ItemThumbnailProps {
  src?: string;
  itemId?: string;
  alt: string;
  rarity?: Rarity;
  sizeClass?: string;
  className?: string;
  framed?: boolean;
}

export const ItemThumbnail: React.FC<ItemThumbnailProps> = ({
  src,
  itemId,
  alt,
  rarity,
  sizeClass = 'w-12 h-12',
  className = '',
  framed = true,
}) => {
  const resolvedSrc = src || (itemId ? getItemImagePath(itemId) : getItemImagePath('loot_crate'));
  const frameCls = framed
    ? `border ${rarity ? RARITY_FRAME[rarity] : 'border-slate-700/80 bg-slate-950/75'} p-0.5`
    : '';

  return (
    <div
      className={`${sizeClass} ${frameCls} flex items-center justify-center shrink-0 overflow-hidden ${className}`}
    >
      <img
        src={resolvedSrc}
        alt={alt}
        referrerPolicy="no-referrer"
        loading="lazy"
        className="w-full h-full object-contain drop-shadow"
      />
    </div>
  );
};
