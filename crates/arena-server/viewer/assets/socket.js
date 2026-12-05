// The guest watch socket (`/watch`): hello, sub, heartbeat, reconnect with backoff and jitter.

import { syncServer } from './time.js';

const BACKOFF_FIRST_MS = 1000;
const BACKOFF_CAP_MS = 30_000;
const RESUB_MIN_MS = 5000;

function watchUrl() {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/watch`;
}

/** `retry-after=<seconds>` from a 4503 close reason, in ms. */
function retryAfterMs(reason) {
  const match = /retry-after=(\d+)/.exec(reason ?? '');
  return match ? Number(match[1]) * 1000 : null;
}

export class WatchSocket {
  /**
   * `handlers.frame(type, d)` for game frames, `handlers.error(code, d)` for `err`,
   * `handlers.connecting()` and `handlers.waiting(ms)` for the connection status.
   */
  constructor(gameId, handlers) {
    this.gameId = gameId;
    this.handlers = handlers;
    this.ws = null;
    this.stopped = false;
    this.attempt = 0;
    this.heartbeat = null;
    this.retry = null;
    this.resub = null;
    this.planned = null;
  }

  start() {
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    clearTimeout(this.retry);
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close(1000);
    this.ws = null;
  }

  send(type, d) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(d === undefined ? { t: type } : { t: type, d }));
    }
  }

  /** Subscribes again after a randomised delay (`err capacity` / `err busy`). */
  resubscribeLater() {
    clearTimeout(this.resub);
    this.resub = setTimeout(() => this.subscribe(), RESUB_MIN_MS + Math.random() * RESUB_MIN_MS);
  }

  subscribe() {
    this.send('sub', { k: 'game', id: this.gameId });
  }

  clearTimers() {
    clearInterval(this.heartbeat);
    clearTimeout(this.resub);
    this.heartbeat = null;
    this.resub = null;
  }

  connect() {
    if (this.stopped) return;
    this.handlers.connecting();
    this.planned = null;
    const ws = new WebSocket(watchUrl());
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      if (this.ws === ws) this.onMessage(event.data);
    });
    ws.addEventListener('close', (event) => {
      if (this.ws === ws) this.onClose(event);
    });
  }

  onMessage(text) {
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    const d = frame?.d ?? {};
    switch (frame?.t) {
      case 'hello':
        syncServer(d.ts);
        clearInterval(this.heartbeat);
        if (Number.isFinite(d.hb) && d.hb > 0) {
          this.heartbeat = setInterval(() => this.send('p'), d.hb);
        }
        this.subscribe();
        break;
      case 'n':
        syncServer(d.ts);
        break;
      case 'reconnect':
        if (this.planned === null) {
          this.planned = Math.max(0, Number(d.after_ms) || 0);
          this.ws.close(1000);
        }
        break;
      case 'err':
        this.handlers.error(d.c, d);
        break;
      case 'full':
        this.attempt = 0;
        this.handlers.frame(frame.t, d);
        break;
      default:
        this.handlers.frame(frame.t, d);
    }
  }

  onClose(event) {
    this.clearTimers();
    this.ws = null;
    if (this.stopped || event.code === 4403) return;
    let delay;
    if (this.planned !== null) {
      delay = this.planned;
    } else {
      const after = event.code === 4503 ? retryAfterMs(event.reason) : null;
      const backoff = Math.min(BACKOFF_CAP_MS, BACKOFF_FIRST_MS * 2 ** this.attempt);
      delay = after !== null ? after + Math.random() * BACKOFF_FIRST_MS : Math.random() * backoff;
      this.attempt += 1;
    }
    this.handlers.waiting(delay);
    this.retry = setTimeout(() => this.connect(), delay);
  }
}
