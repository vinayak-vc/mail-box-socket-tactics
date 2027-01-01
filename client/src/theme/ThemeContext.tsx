/**
 * theme/ThemeContext.tsx
 * The look of the dashboard: "default" (the current look, every word unchanged) or "hogwarts" (house colours and
 * Hogwarts wording). Reads the profile from the snapshot; the houses, casts and crest flags come from GET /api/profile.
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { client } from '../api';
import { CastMember, House, HouseId, Profile, ProfileResponse, ThemeLook } from '../types';
import { FALLBACK_HOUSES, HOGWARTS_WORDS, fill, houseCssVars } from './houses';

export interface ThemeValue {
  look: ThemeLook;
  /** This computer's house (set in both looks once chosen) */
  house: House | null;
  character: string | null;
  /** The profile from the snapshot: undefined = not known yet, null = not chosen yet */
  profile: Profile | null | undefined;
  /** GET /api/profile answer (null while loading, or when this browser is not the owner) */
  profileInfo: ProfileResponse | null;
  houses: House[];
  cast: Partial<Record<HouseId, CastMember[]>>;
  crests: Partial<Record<HouseId, boolean>>;
  /** Hogwarts wording for key in the Hogwarts look; defaultText (exactly as today) in the Default look */
  t: (key: string, defaultText: string, vars?: Record<string, string | number>) => string;
  reloadProfileInfo: () => Promise<ProfileResponse | null>;
}

const ThemeContext = createContext<ThemeValue>({
  look: 'default',
  house: null,
  character: null,
  profile: undefined,
  profileInfo: null,
  houses: FALLBACK_HOUSES,
  cast: {},
  crests: {},
  t: (_key, defaultText, vars) => fill(defaultText, vars),
  reloadProfileInfo: async () => null,
});

export const useTheme = (): ThemeValue => useContext(ThemeContext);

const CSS_VAR_NAMES = Object.keys(houseCssVars(FALLBACK_HOUSES[0]));

export const ThemeProvider: React.FC<{ profile: Profile | null | undefined; children: React.ReactNode }> = ({ profile: incoming, children }) => {
  // Keep the last known profile while the snapshot is briefly missing (project switch), so the look does not flicker
  const [profile, setProfile] = useState<Profile | null | undefined>(incoming);
  useEffect(() => { if (incoming !== undefined) setProfile(incoming); }, [incoming]);

  const [profileInfo, setProfileInfo] = useState<ProfileResponse | null>(null);
  const seq = useRef(0);
  const reloadProfileInfo = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const info = await client.getProfile();
      if (mine === seq.current) setProfileInfo(info);
      return info;
    } catch {
      // 403 for anyone but the owner, 404 on an older broker: the Default look and the built-in house list are used
      return null;
    }
  }, []);

  // Load on start and whenever the profile changes (e.g. PROFILE_CHANGED from another tab)
  const profileKey = profile === undefined ? 'unknown' : JSON.stringify(profile);
  useEffect(() => { reloadProfileInfo(); }, [profileKey, reloadProfileInfo]);

  const houses = profileInfo && profileInfo.houses.length ? profileInfo.houses : FALLBACK_HOUSES;
  const house = profile ? houses.find(h => h.id === profile.house) || null : null;
  const look: ThemeLook = profile && profile.theme === 'hogwarts' && house ? 'hogwarts' : 'default';

  // House colours as CSS variables on <html> in the Hogwarts look; removed again in the Default look
  useEffect(() => {
    const root = document.documentElement;
    if (look === 'hogwarts' && house) {
      const vars = houseCssVars(house);
      Object.entries(vars).forEach(([k, v]) => root.style.setProperty(k, v));
      root.classList.add('theme-hogwarts');
      root.dataset.house = house.id;
    } else {
      CSS_VAR_NAMES.forEach(k => root.style.removeProperty(k));
      root.classList.remove('theme-hogwarts');
      delete root.dataset.house;
    }
  }, [look, house]);

  const t = useCallback((key: string, defaultText: string, vars?: Record<string, string | number>) => {
    const text = look === 'hogwarts' && HOGWARTS_WORDS[key] !== undefined ? HOGWARTS_WORDS[key] : defaultText;
    return fill(text, vars);
  }, [look]);

  const value = useMemo<ThemeValue>(() => ({
    look,
    house,
    character: profile?.character || null,
    profile,
    profileInfo,
    houses,
    cast: profileInfo?.cast || {},
    crests: profileInfo?.crests || {},
    t,
    reloadProfileInfo,
  }), [look, house, profile, profileInfo, houses, t, reloadProfileInfo]);

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};
