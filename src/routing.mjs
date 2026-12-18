import { createHash } from 'node:crypto';

export const hash = (text) => createHash('sha256').update(text).digest('hex');

export function sessionKey(headers, body) {
  const id =
    headers.session_id ||
    headers['session-id'] ||
    headers['x-session-id'] ||
    headers['x-codex-thread-id'] ||
    headers.conversation_id ||
    body.prompt_cache_key;
  return id ? hash(String(id)) : 'default';
}

export function windowInfo(raw) {
  const windows = [raw?.primary_window, raw?.secondary_window];
  if (
    windows.some(
      (w) =>
        !Number.isFinite(w?.used_percent) ||
        w.used_percent < 0 ||
        (w.used_percent >= 100 && !Number.isFinite(w.reset_at)),
    )
  )
    return null;
  const [primary] = windows;
  return {
    unopened:
      primary.used_percent === 0 &&
      primary.limit_window_seconds === 18000 &&
      primary.reset_after_seconds === 18000,
    remaining: windows.map((w) => Math.max(0, 100 - w.used_percent)),
    resets: windows.map((w) => (w.reset_at > 0 ? w.reset_at * 1000 : null)),
    allowed: raw.allowed !== false && !raw.limit_reached,
  };
}

// A numeric 429 may mean requests per minute or backend capacity.
export function quotaError(payload) {
  const e = payload?.response?.error ?? payload?.error ?? payload;
  if (
    ['usage_limit_reached', 'usage_limit_exceeded'].includes(e?.code) ||
    ['usage_limit_reached', 'usage_limit_exceeded'].includes(e?.type)
  )
    return e;
  return null;
}

const PIN_IDLE_MS = 30 * 60_000;

export class Wheel {
  constructor(data = {}) {
    this.data = { pins: {}, round: [], blocked: {}, starting: {}, ...data };
  }
  block(account, error, now = Date.now()) {
    const until = Number(error.resets_at) * 1000 || now + Number(error.resets_in_seconds) * 1000;
    this.data.blocked[account.id] = until > now ? until : now + 60_000;
    for (const [k, pin] of Object.entries(this.data.pins))
      if (pin.id === account.id) delete this.data.pins[k];
  }
  choose(accounts, key, model, tried = new Set(), now = Date.now()) {
    const { pins, blocked, starting } = this.data;
    const live = new Set(accounts.map((a) => a.id));
    for (const id of Object.keys(starting))
      if (!live.has(id)) delete starting[id];
    for (const a of accounts) {
      // A later quota sample supersedes the local reservation. Allow for reporting lag.
      if (
        starting[a.id] != null &&
        (a.unopened === false || a.observedAt >= starting[a.id] + 15_000)
      )
        delete starting[a.id];
    }
    for (const [id, until] of Object.entries(blocked))
      if (until <= now || !live.has(id)) delete blocked[id];
    for (const [k, pin] of Object.entries(pins))
      if (!live.has(pin.id) || now - pin.at >= PIN_IDLE_MS) delete pins[k];
    this.data.round = this.data.round.filter((id) => live.has(id));
    // A broken quota probe is not evidence that a healthy pinned session is exhausted.
    const pinned = accounts.find((a) => a.id === pins[key]?.id);
    if (
      pinned?.unknown &&
      pinned.models.includes(model) &&
      !blocked[pinned.id] &&
      !tried.has(pinned.id)
    ) {
      pins[key].at = now;
      return pinned;
    }
    const valid = accounts.filter(
      (a) =>
        !tried.has(a.id) &&
        !blocked[a.id] &&
        a.models.includes(model) &&
        a.allowed &&
        a.remaining.every((n) => n > 0),
    );
    if (!valid.length) return null;
    let pick = valid.find((a) => a.id === pins[key]?.id);
    if (!pick) {
      const idle = valid.filter((a) => a.unopened && starting[a.id] == null);
      const candidates = idle.length ? idle : valid;
      let pool = candidates.filter((a) => !this.data.round.includes(a.id));
      if (!pool.length) {
        if (!idle.length) this.data.round = [];
        pool = candidates;
      }
      // Prefer the next reset of either window; an unopened window has no deadline.
      const deadline = (a) => Math.min(...a.resets.map((t) => (t > now ? t : Infinity)));
      pick = pool.sort(
        (a, b) =>
          deadline(a) - deadline(b) ||
          b.remaining[1] - a.remaining[1] ||
          a.prefix.localeCompare(b.prefix),
      )[0];
      if (!this.data.round.includes(pick.id)) this.data.round.push(pick.id);
    }
    // Reserve synchronously before forwarding, including a resumed chat after reset.
    if (pick.unopened) starting[pick.id] ??= now;
    pins[key] = { id: pick.id, at: now };
    return pick;
  }
}
