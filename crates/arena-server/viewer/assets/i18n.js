// Strings from /i18n/<lang>.json. Vietnamese is the default audience.

export const LANGS = ['vi', 'en'];
let lang = 'vi';
let strings = {};

/** `?lang=` first, then the browser's languages, then Vietnamese. */
export function pickLang() {
  const asked = new URLSearchParams(location.search).get('lang');
  if (LANGS.includes(asked)) return asked;
  for (const tag of navigator.languages ?? [navigator.language]) {
    const primary = String(tag).toLowerCase().split('-')[0];
    if (LANGS.includes(primary)) return primary;
  }
  return 'vi';
}

export async function loadLang(next) {
  const res = await fetch(`/i18n/${next}.json`);
  if (!res.ok) throw new Error(`i18n ${res.status}`);
  strings = await res.json();
  lang = next;
  document.documentElement.lang = next;
}

export function currentLang() {
  return lang;
}

/** The string for `key` with `{name}` placeholders filled from `params`. */
export function t(key, params = {}) {
  const template = strings[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (all, name) =>
    Object.hasOwn(params, name) ? String(params[name]) : all,
  );
}

const numberFormats = new Map();

export function formatNumber(n) {
  if (!numberFormats.has(lang)) numberFormats.set(lang, new Intl.NumberFormat(lang));
  return numberFormats.get(lang).format(n);
}

/** A UTC ms instant in the reader's time zone. */
export function formatDate(ms, withTime = false) {
  const opts = withTime
    ? { dateStyle: 'medium', timeStyle: 'short' }
    : { dateStyle: 'medium' };
  return new Intl.DateTimeFormat(lang, opts).format(new Date(ms));
}

export function formatTime(ms) {
  return new Intl.DateTimeFormat(lang, { timeStyle: 'medium' }).format(new Date(ms));
}
