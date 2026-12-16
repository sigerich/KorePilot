// Light / dark theme: "auto" follows the OS (prefers-color-scheme), "light" / "dark" force it.
// The resolved theme goes on <html data-theme="light|dark">, which style.css keys its dark palette on.
// index.html sets the same attribute with an inline script before first paint (no flash); this module
// keeps it up to date (switch clicks, OS changes while on auto) and lets components subscribe.
import { useSyncExternalStore } from 'react';

export type ThemePref = 'auto' | 'light' | 'dark';
export const THEMES: ThemePref[] = ['auto', 'light', 'dark'];

const KEY = 'korepilot.theme'; // also read by the inline script in index.html
const media = matchMedia('(prefers-color-scheme: dark)');

function initial(): ThemePref {
  const saved = localStorage.getItem(KEY);
  return saved === 'light' || saved === 'dark' ? saved : 'auto';
}

let pref = initial();
const subs = new Set<() => void>();

function apply() {
  document.documentElement.dataset.theme = pref === 'auto' ? (media.matches ? 'dark' : 'light') : pref;
}
apply();
media.addEventListener('change', () => pref === 'auto' && apply());

export const getTheme = () => pref;

export function setTheme(p: ThemePref) {
  pref = p;
  if (p === 'auto') localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, p);
  apply();
  subs.forEach((f) => f());
}

export function useTheme() {
  return useSyncExternalStore((cb) => {
    subs.add(cb);
    return () => {
      subs.delete(cb);
    };
  }, getTheme);
}
