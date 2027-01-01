/**
 * theme/houses.ts
 * The four houses (a copy of the server's list, used until GET /api/profile answers), the Hogwarts wording and
 * colour helpers. The Default look never uses any of this wording.
 */
import { House, HouseId } from '../types';

export const HOUSE_IDS: HouseId[] = ['gryffindor', 'slytherin', 'ravenclaw', 'hufflepuff'];

export const FALLBACK_HOUSES: House[] = [
  { id: 'gryffindor', name: 'Gryffindor', animal: 'Lion', colors: { primary: '#7f0909', accent: '#d3a625' }, founder: 'Godric Gryffindor', traits: 'Bravery, daring, nerve' },
  { id: 'slytherin', name: 'Slytherin', animal: 'Serpent', colors: { primary: '#1a472a', accent: '#aaaaaa' }, founder: 'Salazar Slytherin', traits: 'Ambition, cunning, resourcefulness' },
  { id: 'ravenclaw', name: 'Ravenclaw', animal: 'Eagle', colors: { primary: '#0e1a40', accent: '#946b2d' }, founder: 'Rowena Ravenclaw', traits: 'Wit, learning, wisdom' },
  { id: 'hufflepuff', name: 'Hufflepuff', animal: 'Badger', colors: { primary: '#ecb939', accent: '#372e29' }, founder: 'Helga Hufflepuff', traits: 'Loyalty, patience, hard work' },
];

export function isHouseId(v: unknown): v is HouseId {
  return typeof v === 'string' && (HOUSE_IDS as string[]).includes(v);
}

/**
 * Hogwarts wording. Keys are passed to t(key, currentText); a key missing here keeps the current text.
 * {name} / {count} / {host} are filled in by t().
 */
export const HOGWARTS_WORDS: Record<string, string> = {
  'app.title': 'Hogwarts Control Tower',
  'nav.progress': 'House Points',
  'nav.needs-you': 'Urgent Owls',
  'nav.board': 'Notice Board',
  'nav.mailbox': 'Owl Post',
  'nav.agents': 'Wizards',
  'nav.apps': 'Enchanted Objects',
  'nav.timeline': "Marauder's Map",
  'nav.settings': 'Room of Requirement',
  'nav.chat': 'Common Room',
  // Page headings
  'page.progress': 'House Points',
  'page.needs-you': 'Urgent Owls ({count})',
  'page.board': 'Notice Board',
  'page.mailbox': 'Owl Post',
  'page.agents': 'Wizards',
  'page.apps': 'Enchanted Objects',
  'page.timeline': "Marauder's Map",
  'page.settings': 'Room of Requirement',
  'page.chat': 'Common Room chat',
  // Team / Room words
  'team.title': 'Common Room',
  'team.join': 'Join a Common Room',
  'team.leave': 'Leave the Common Room',
  'team.partOf': "Part of {host}'s Common Room ({names}).",
  'team.settingsPath': 'Room of Requirement > Common Room',
  'team.word': 'Common Room',
  'chat.room': 'Common Room',
  'chat.roomTitle': 'Common Room chat',
  'chat.dmTitle': 'Owl to {name}',
  'chat.empty': 'Nobody else is in the Common Room yet. Computers that join this Common Room show up here.',
};

/** Fills {name}-style placeholders */
export function fill(text: string, vars?: Record<string, string | number>): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

// ─── Colour helpers (keep the house colours readable on the dark theme) ───

type Rgb = [number, number, number];

function parseHex(hex: string): Rgb | null {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex([r, g, b]: Rgb): string {
  return '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
}

function luminance([r, g, b]: Rgb): number {
  const ch = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a), lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Mixes a colour towards white (amount 0..1) */
function lighten(c: Rgb, amount: number): Rgb {
  return [c[0] + (255 - c[0]) * amount, c[1] + (255 - c[1]) * amount, c[2] + (255 - c[2]) * amount];
}

function rgba(c: Rgb, alpha: number): string {
  return `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${alpha})`;
}

const APP_BG: Rgb = [9, 13, 22]; // --bg-app
const FALLBACK: Rgb = [56, 189, 248];

/**
 * CSS variables for a house: the darker house colour tints the sidebar and the active item (white text on it),
 * the lighter one is the highlight (buttons, links), lightened until it reads well on the dark background and
 * under the dark button text.
 */
export function houseCssVars(house: House): Record<string, string> {
  const a = parseHex(house.colors.primary) || FALLBACK;
  const b = parseHex(house.colors.accent) || FALLBACK;
  const [tint, light] = luminance(a) <= luminance(b) ? [a, b] : [b, a];
  let highlight = light;
  for (let i = 0; i < 20 && contrast(highlight, APP_BG) < 7; i++) highlight = lighten(highlight, 0.08);
  // A very light tint (never with the current houses) would make white text unreadable: darken it by mixing with the background
  let tintSafe = tint;
  for (let i = 0; i < 20 && contrast(tintSafe, [255, 255, 255]) < 4.5; i++) {
    tintSafe = [tintSafe[0] * 0.85, tintSafe[1] * 0.85, tintSafe[2] * 0.85];
  }
  return {
    '--house-primary': house.colors.primary,
    '--house-accent': house.colors.accent,
    '--house-tint': toHex(tintSafe),
    '--house-tint-strong': rgba(tintSafe, 0.85),
    '--house-tint-soft': rgba(tintSafe, 0.35),
    '--house-highlight': toHex(highlight),
    '--house-highlight-hover': toHex(lighten(highlight, 0.25)),
    '--accent-primary': toHex(highlight),
    '--accent-primary-hover': toHex(tintSafe),
    '--accent-glow': rgba(highlight, 0.15),
  };
}
