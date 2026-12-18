import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { loadConfig, parseCliproxyYaml } from '../src/config.mjs';
import { Wheel, sessionKey, windowInfo } from '../src/routing.mjs';
import { create } from '../src/server.mjs';

const model = 'gpt-5.3-codex';
const pool = () =>
  ['00', '01', '02', '03'].map((id, i) => ({
    id,
    prefix: id,
    allowed: true,
    remaining: [50, 100],
    resets: [Date.now() + (i + 1) * 3600000, null],
    models: [model],
  }));

test('parseCliproxyYaml extracts api-key and management secret-key', () => {
  const sample = `
config-version: 8
access:
  api-keys:
    - 'sk-local-123'
management:
  allow-remote: false
  secret-key: "mgmt-456"
`;
  assert.deepEqual(parseCliproxyYaml(sample), {
    apiKey: 'sk-local-123',
    managementKey: 'mgmt-456',
  });
});

test('loadConfig reads keys from config.yaml in isolated home', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-revolver-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgDir = path.join(tmp, '.config', 'cli-proxy');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfgDir, 'config.yaml'),
    "access:\n  api-keys:\n    - 'sk-test'\nmanagement:\n  secret-key: 'mgmt-test'\n",
  );
  const cfg = loadConfig({}, tmp);
  assert.equal(cfg.apiKey, 'sk-test');
  assert.equal(cfg.managementKey, 'mgmt-test');
  assert.equal(cfg.cliproxyUrl, 'http://127.0.0.1:8317');
  assert.equal(cfg.port, 18317);
});

test('nearest reset, sticky across restart, no early return to 00', () => {
  const a = pool();
  let w = new Wheel();
  const pick = () => w.choose(a, 'chat', model)?.prefix;
  assert.equal(pick(), '00');
  a[1].resets[0] = Date.now() + 10000;
  w = new Wheel(JSON.parse(JSON.stringify(w.data)));
  assert.equal(pick(), '00');
  a[0].remaining[0] = 0;
  assert.equal(pick(), '01');
  a[0].remaining[0] = 100;
  a[1].remaining[1] = 0;
  assert.equal(pick(), '02');
  a[2].remaining[0] = 0;
  assert.equal(pick(), '03');
  a[3].remaining[0] = 0;
  assert.equal(pick(), '00');
  a[0].remaining[0] = 0;
  assert.equal(pick(), undefined);
});

test('membership, model and quota validation', () => {
  const w = new Wheel(),
    a = pool();
  a[0].models = [];
  a[1].allowed = false;
  a[2].remaining[1] = 0;
  assert.equal(w.choose(a, 'x', model).id, '03');
  assert.equal(w.choose(a.slice(0, 3), 'x', model), null);
  assert.equal(windowInfo({ primary_window: { used_percent: 10 } }), null);
  assert.equal(
    sessionKey({ session_id: 'a' }, {}),
    sessionKey({ session_id: 'a' }, { prompt_cache_key: 'b' }),
  );
});

test('explicit cooldown expires, new account with same prefix is independent', () => {
  const w = new Wheel(),
    a = pool().slice(0, 1);
  w.block(a[0], { resets_at: 1000 }, 500);
  assert.equal(w.choose(a, 'x', model, new Set(), 999999), null);
  assert.ok(w.choose(a, 'x', model, new Set(), 1000001));
  w.block(a[0], {});
  assert.ok(w.choose([{ ...a[0], id: 'fresh' }], 'x', model));
});

async function setup(t, handler) {
  const seen = [],
    a = pool(),
    wheel = new Wheel();
  const fake = http.createServer(async (req, res) => {
    let s = '';
    for await (const b of req) s += b;
    const body = JSON.parse(s);
    seen.push(body.model);
    handler(res, seen.length, body);
  });
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    return 'http://127.0.0.1:' + server.address().port;
  }
  const base = await listen(fake);
  const hub = { accounts: async () => a, quotas: new Map() };
  const url = await listen(create({ base, hub, key: 'test', wheel, save: () => {} }));
  const run = (key = 'test', session = 's') =>
    fetch(url + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, session_id: session },
      body: JSON.stringify({ model, input: 'ok' }),
    });
  return { run, seen, a };
}

for (const code of [401, 403, 429, 500, 502, 503])
  test('no rotation on HTTP ' + code, async (t) => {
    const { run, seen } = await setup(t, (res) => {
      res.writeHead(code);
      res.end('{}');
    });
    assert.equal((await run()).status, code);
    await run();
    assert.deepEqual(seen, ['00/' + model, '00/' + model]);
  });

test('authorization required', async (t) => {
  const { run, seen } = await setup(t, () => {});
  assert.equal((await run('wrong')).status, 401);
  assert.equal(seen.length, 0);
});

test('quota exhaustion retries same model once and sticks', async (t) => {
  const { run, seen } = await setup(t, (res, n) => {
    if (n === 1) {
      res.writeHead(429);
      res.end('{"error":{"type":"usage_limit_reached"}}');
    } else res.end('OK');
  });
  assert.equal(await (await run()).text(), 'OK');
  await run();
  assert.deepEqual(seen, ['00/' + model, '01/' + model, '01/' + model]);
});

test('exhausted pool stops', async (t) => {
  const { run, seen } = await setup(t, (res) => {
    res.writeHead(429);
    res.end('{"error":{"code":"usage_limit_reached"}}');
  });
  assert.equal((await run()).status, 503);
  assert.equal(seen.length, 4);
});

const failed =
  'data: {"type":"response.failed","response":{"error":{"code":"usage_limit_reached"}}}\n\n';

test('quota in first SSE frame', async (t) => {
  const { run, seen } = await setup(t, (res, n) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(n === 1 ? failed : 'data: [DONE]\n\n');
  });
  assert.equal(await (await run()).text(), 'data: [DONE]\n\n');
  assert.equal(seen.length, 2);
});

test('no replay after output; next request switches', async (t) => {
  const { run, seen } = await setup(t, (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta"}\n\n');
    res.end(failed);
  });
  assert.ok((await (await run()).text()).includes(failed));
  assert.equal(seen.length, 1);
  await run();
  assert.equal(seen[1], '01/' + model);
});

test('a quota probe timeout does not evict the pinned subscription', () => {
  const w = new Wheel(),
    a = pool();
  assert.equal(w.choose(a, 'x', model).id, '00');
  a[0].unknown = true;
  a[0].allowed = false;
  assert.equal(w.choose(a, 'x', model).id, '00');
  assert.equal(w.choose(a, 'y', model).id, '01');
});

test('SSE prelude and split frames can be discarded on an early limit', async (t) => {
  const { run, seen } = await setup(t, (res, n) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (n === 1) {
      res.write('data: {"type":"response.created"}\r\n\r\n' + failed.slice(0, 22));
      res.end(failed.slice(22));
    } else res.end('data: [DONE]\n\n');
  });
  assert.equal(await (await run()).text(), 'data: [DONE]\n\n');
  assert.equal(seen.length, 2);
});

test('connection loss does not rotate', async (t) => {
  const { run, seen } = await setup(t, (res) => res.destroy());
  assert.equal((await run()).status, 502);
  await run();
  assert.deepEqual(seen, ['00/' + model, '00/' + model]);
});

test('ambiguous 429 needs quota confirmation', async (t) => {
  const { run, seen, a } = await setup(t, (res, n) => {
    if (n === 1) {
      a[0].remaining[1] = 0;
      res.writeHead(429);
      res.end('{}');
    } else res.end('OK');
  });
  assert.equal(await (await run()).text(), 'OK');
  assert.deepEqual(seen, ['00/' + model, '01/' + model]);
});

test('server failures do not mark a subscription exhausted', async (t) => {
  const { run, seen } = await setup(t, (res) => {
    res.writeHead(503);
    res.end('{"error":{"code":"usage_limit_reached"}}');
  });
  assert.equal((await run()).status, 503);
  assert.equal(seen.length, 1);
});

test('rejected authentication verified by quota service', async (t) => {
  const { run, seen, a } = await setup(t, (res, n) => {
    if (n === 1) {
      a[0].rejected = true;
      a[0].allowed = false;
      res.writeHead(401);
      res.end('{}');
    } else res.end('OK');
  });
  assert.equal(await (await run()).text(), 'OK');
  assert.equal(seen.length, 2);
});

function unopened(now = Date.now()) {
  return {
    ...windowInfo({
      primary_window: {
        used_percent: 0,
        limit_window_seconds: 18000,
        reset_after_seconds: 18000,
        reset_at: Math.floor(now / 1000) + 18000,
      },
      secondary_window: { used_percent: 0 },
    }),
    observedAt: now,
  };
}

test('only a full unused five-hour countdown signals an unopened window', () => {
  assert.equal(unopened().unopened, true);
  const primary = { used_percent: 0, limit_window_seconds: 18000, reset_after_seconds: 18000 };
  for (const change of [
    { used_percent: 1 },
    { reset_after_seconds: 17999 },
    { reset_after_seconds: undefined },
    { limit_window_seconds: 604800 },
  ]) {
    assert.equal(
      windowInfo({
        primary_window: { ...primary, ...change },
        secondary_window: { used_percent: 0 },
      }).unopened,
      false,
    );
  }
});

test('unopened windows outrank a previous round, then nearest active reset wins', () => {
  const a = pool();
  a[1].resets[0] = Date.now() + 60000;
  for (const i of [2, 3]) Object.assign(a[i], unopened());
  const w = new Wheel({ round: ['01', '02', '00'] });
  const picks = ['a', 'b', 'c', 'd', 'a'].map((k) => w.choose(a, k, model).id);
  assert.deepEqual(picks, ['03', '02', '01', '00', '03']);
});

test('sticky request after reset reserves the window until a fresh sample', () => {
  const a = pool(),
    now = Date.now();
  let w = new Wheel();
  assert.equal(w.choose(a, 'old', model).id, '00');
  Object.assign(a[0], unopened(now));
  Object.assign(a[3], unopened(now));
  assert.equal(w.choose(a, 'old', model).id, '00');
  w = new Wheel(JSON.parse(JSON.stringify(w.data)));
  assert.equal(w.choose(a, 'new', model).id, '03');
  assert.equal(w.choose(a, 'next', model).id, '01');
  Object.assign(a[0], unopened(now + 240000));
  assert.equal(w.choose(a, 'later', model, new Set(), now + 240000).id, '00');
});

test('four concurrent chats share one cached quota snapshot and get distinct accounts', async (t) => {
  const { a, run, seen } = await setup(t, (res) => res.end('OK'));
  for (const account of a) Object.assign(account, unopened());
  await Promise.all(a.map((account) => run('test', account.id)));
  assert.deepEqual(
    seen.sort(),
    a.map((account) => account.id + '/' + model),
  );
});

test('each request renews affinity, which expires at exactly 30 idle minutes across restarts', () => {
  const a = pool(),
    start = Date.now(),
    ttl = 30 * 60_000;
  let w = new Wheel();
  const pick = (ms) => w.choose(a, 'chat', model, new Set(), start + ms).id;
  assert.equal(pick(0), '00');
  assert.equal(pick(ttl - 1), '00');
  w = new Wheel(JSON.parse(JSON.stringify(w.data)));
  assert.equal(pick(2 * ttl - 2), '00');
  assert.equal(pick(3 * ttl - 2), '01');
});

test('a request during quota lookup failure also renews affinity', () => {
  const a = pool(),
    start = Date.now();
  const w = new Wheel();
  const pick = (minutes) => w.choose(a, 'chat', model, new Set(), start + minutes * 60000).id;
  assert.equal(pick(0), '00');
  a[0].unknown = true;
  assert.equal(pick(25), '00');
  a[0].unknown = false;
  assert.equal(pick(40), '00');
  assert.equal(pick(220), '03');
});
