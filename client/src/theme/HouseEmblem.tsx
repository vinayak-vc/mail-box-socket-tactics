import React, { useState } from 'react';
import { HouseId } from '../types';
import { crestUrl } from '../api';
import { FALLBACK_HOUSES } from './houses';
import { useTheme } from './ThemeContext';

interface HouseEmblemProps {
  house: HouseId;
  size?: number;
  /** Accessible name; defaults to "<House> emblem". Pass '' when a visible house name sits right next to it. */
  label?: string;
}

/**
 * A house emblem: the owner's own crest image when GET /api/profile says this computer has one,
 * otherwise a simple original shield in the house colours with the house initial.
 */
export const HouseEmblem: React.FC<HouseEmblemProps> = ({ house, size = 28, label }) => {
  const { houses, crests } = useTheme();
  const [imgFailed, setImgFailed] = useState(false);
  const info = houses.find(h => h.id === house) || FALLBACK_HOUSES.find(h => h.id === house);
  if (!info) return null;
  const name = label === undefined ? `${info.name} emblem` : label;
  const a11y = name ? { role: 'img' as const, 'aria-label': name } : { 'aria-hidden': true as const };

  if (crests[house] && !imgFailed) {
    return (
      <img src={crestUrl(house)} width={size} height={size} alt={name} onError={() => setImgFailed(true)}
        style={{ objectFit: 'contain', flexShrink: 0 }} />
    );
  }

  const { primary, accent } = info.colors;
  return (
    <svg width={size} height={size} viewBox="0 0 32 36" style={{ flexShrink: 0 }} {...a11y}>
      {name ? <title>{name}</title> : null}
      {/* Shield: house colour with a border in the other house colour */}
      <path d="M16 1.5 L29.5 5.5 V17 C29.5 25.5 23.5 31.5 16 34.5 C8.5 31.5 2.5 25.5 2.5 17 V5.5 Z"
        fill={primary} stroke={accent} strokeWidth="2.2" strokeLinejoin="round" />
      {/* A band across the top in the second colour */}
      <path d="M4.2 9.5 H27.8" stroke={accent} strokeWidth="1.4" opacity="0.7" />
      <text x="16" y="25" textAnchor="middle" fontFamily="Georgia, 'Times New Roman', serif" fontWeight="700" fontSize="15" fill={accent}>
        {info.name.charAt(0)}
      </text>
    </svg>
  );
};
