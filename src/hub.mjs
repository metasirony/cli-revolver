import { hash, windowInfo } from './routing.mjs';

export const origin = 'http://127.0.0.1:8317';

export class Hub {
  constructor(managementKey, baseUrl = origin) {
    this.key = managementKey;
    this.base = baseUrl.replace(/\/+$/, '');
    this.quotas = new Map();
  }
  async call(path, data) {
    const r = await fetch(this.base + '/v0/management/' + path, {
      headers: { authorization: 'Bearer ' + this.key, 'content-type': 'application/json' },
      method: data ? 'POST' : 'GET',
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(12000),
      redirect: 'error',
    });
    if (!r.ok) throw Error('hub status ' + r.status);
    return r.json();
  }
  async quota(file, id, force) {
    const now = Date.now();
    const old = this.quotas.get(id);
    if (!force && old?.expires > now) return old.value;
    const workspace = file.id_token?.chatgpt_account_id;
    const result = await this.call('api-call', {
      auth_index: file.auth_index,
      method: 'GET',
      url: 'https://chatgpt.com/backend-api/wham/usage',
      header: {
        Authorization: 'Bearer $TOKEN$',
        'Content-Type': 'application/json',
        'OpenAI-Beta': 'codex-1',
        Originator: 'Codex Desktop',
        ...(workspace ? { 'Chatgpt-Account-Id': workspace } : {}),
      },
    });
    if (result.status_code === 401) return { rejected: true };
    if (result.status_code !== 200) throw Error('quota service unavailable');
    const usage = JSON.parse(result.body);
    const value = windowInfo(usage.rate_limit);
    if (!['business', 'team', 'plus', 'pro', 'prolite'].includes(usage.plan_type))
      return { rejected: true };
    if (!value) throw Error('incomplete quota data');
    value.observedAt = now;
    const expires = Math.min(now + 240_000, ...value.resets.filter((t) => t > now));
    this.quotas.set(id, { value, expires });
    return value;
  }
  async read(force = false) {
    const { files } = await this.call('auth-files');
    const results = await Promise.all(
      files
        .filter((f) => f.provider === 'codex' && !f.disabled)
        .map(async (file) => {
          const { models } = await this.call(
            'auth-files/models?name=' + encodeURIComponent(file.name),
          );
          const ids = models.map((m) => m.id).filter((m) => /^(?:c|\d{2,})\/gpt-/.test(m));
          if (!ids.length) return null;
          const prefix = ids[0].split('/')[0];
          if (!ids.every((m) => m.startsWith(prefix + '/'))) throw Error('ambiguous models');
          const id = hash([file.auth_index, file.id_token?.chatgpt_account_id, prefix].join(':'));
          const q = await this.quota(file, id, force).catch(() => ({ unknown: true }));
          return { id, prefix, models: ids.map((m) => m.split('/')[1]), allowed: false, ...q };
        }),
    );
    const active = results.filter(Boolean);
    if (new Set(active.map((a) => a.prefix)).size !== active.length)
      throw Error('duplicate prefix');
    return active;
  }
  async accounts(force = false) {
    if (this.pending) return this.pending;
    this.pending = this.read(force).finally(() => {
      this.pending = null;
    });
    return this.pending;
  }
}
