// Minimal i18n, no dependency: the English text is the key, other languages map it.
//   t('Delete {name}?', { name })  ->  "Supprimer foo ?" in French, "Delete foo?" in English.
// The language lives in a module variable so plain functions (action labels, age()…) can use it too;
// App subscribes with useLang(), so switching re-renders the whole tree.
// Kubernetes values (statuses, condition types, run strategies…) are API identifiers: never translated.
import { useSyncExternalStore } from 'react';
import { fr } from './i18n.fr';

export type Lang = 'en' | 'fr';
export const LANGS: Lang[] = ['en', 'fr'];

const KEY = 'korepilot.lang';
const DICTS: Record<Lang, Record<string, string>> = { en: {}, fr };

function initial(): Lang {
  const saved = localStorage.getItem(KEY);
  if (saved === 'en' || saved === 'fr') return saved;
  return navigator.language?.toLowerCase().startsWith('fr') ? 'fr' : 'en';
}

let lang = initial();
document.documentElement.lang = lang;
const subs = new Set<() => void>();

export const getLang = () => lang;

export function setLang(l: Lang) {
  lang = l;
  localStorage.setItem(KEY, l);
  document.documentElement.lang = l;
  subs.forEach((f) => f());
}

export function useLang() {
  return useSyncExternalStore((cb) => {
    subs.add(cb);
    return () => {
      subs.delete(cb);
    };
  }, getLang);
}

const missing = new Set<string>();

export function t(s: string, vars?: Record<string, string | number | undefined>) {
  const dict = DICTS[lang];
  if (import.meta.env.DEV && lang !== 'en' && !(s in dict) && !missing.has(s)) {
    missing.add(s);
    console.warn(`[i18n] missing ${lang} translation:`, s);
  }
  const out = dict[s] ?? s;
  return vars ? out.replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined ? m : String(vars[k]))) : out;
}

/** t() for optional text: undefined stays undefined. */
export const tOpt = (s?: string) => (s ? t(s) : undefined);
