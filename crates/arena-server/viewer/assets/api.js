// Fetch views: every one renders loading (skeleton), error with retry, empty and data states.

import { h, replace } from './dom.js';
import { formatTime, t } from './i18n.js';

export class HttpError extends Error {
  constructor(status, code) {
    super(`HTTP ${status}`);
    this.status = status;
    this.code = code;
  }
}

/** GET a `/pub/v1` JSON document; non-2xx throws `HttpError` with the body's `code`, if any. */
export async function getJson(url, signal) {
  const res = await fetch(url, { headers: { accept: 'application/json' }, signal });
  if (!res.ok) {
    let code = null;
    try {
      code = (await res.json()).code ?? null;
    } catch {
      code = null;
    }
    throw new HttpError(res.status, code);
  }
  return res.json();
}

export function skeleton(rows = 5) {
  const lines = [];
  for (let i = 0; i < rows; i++) lines.push(h('div', { class: 'skeleton-line' }));
  return h(
    'div',
    { class: 'skeleton', 'aria-busy': 'true', role: 'status' },
    h('span', { class: 'visually-hidden', text: t('state.loading') }),
    lines,
  );
}

function errorText(err) {
  if (err instanceof HttpError) {
    if (err.status === 404) return t('state.notFound');
    if (err.code === 'warming') return t('season.warming');
    if (err.status === 429 || err.status === 503) return t('state.busy');
  }
  return t('state.error');
}

export function errorBox(err, retry) {
  return h(
    'div',
    { class: 'notice error', role: 'alert' },
    h('p', { text: errorText(err) }),
    h('button', { type: 'button', class: 'btn', onclick: retry, text: t('state.retry') }),
  );
}

export function emptyBox(text) {
  return h('p', { class: 'notice empty', text });
}

/**
 * Loads `url` into `container`. `render(data)` returns the data view; `isEmpty(data)` selects the
 * empty state (`emptyText`). With `refreshMs` the view reloads on that period, keeping the last
 * data on a failed refresh. Returns `stop()`.
 */
export function loadInto(container, { url, render, isEmpty = () => false, emptyText, refreshMs }) {
  let stopped = false;
  let timer = null;
  let hasData = false;
  let ctrl = null;

  async function run(first) {
    if (first) replace(container, skeleton());
    ctrl = new AbortController();
    try {
      const data = await getJson(url, ctrl.signal);
      if (stopped) return;
      hasData = true;
      replace(container, isEmpty(data) ? emptyBox(emptyText) : render(data));
      if (refreshMs) container.append(h('p', { class: 'meta', text: t('state.updated', { time: formatTime(Date.now()) }) }));
    } catch (err) {
      if (stopped || err.name === 'AbortError') return;
      if (hasData) {
        container.querySelector('.meta')?.remove();
        container.append(h('p', { class: 'meta warn', role: 'status', text: t('state.refreshFailed') }));
      } else {
        replace(container, errorBox(err, () => run(true)));
        return;
      }
    }
    if (refreshMs && !stopped) timer = setTimeout(() => run(false), refreshMs);
  }

  run(true);
  return () => {
    stopped = true;
    clearTimeout(timer);
    ctrl?.abort();
  };
}
