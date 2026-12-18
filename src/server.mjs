import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.mjs';
import { Hub, origin } from './hub.mjs';
import { Wheel, sessionKey, quotaError } from './routing.mjs';

const send = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};
const fail = (res, status, message) =>
  send(res, status, { error: { message, type: 'revolver_error' } });

const safeHeaders = [
  'session_id',
  'session-id',
  'conversation_id',
  'x-session-id',
  'x-codex-thread-id',
  'originator',
  'user-agent',
  'openai-beta',
  'x-codex-turn-metadata',
  'x-codex-turn-state',
  'x-client-request-id',
  'x-codex-beta-features',
  'accept',
];

function begin(res, up) {
  const h = {};
  for (const name of [
    'content-type',
    'cache-control',
    'x-request-id',
    'x-codex-turn-state',
    'retry-after',
    'x-models-etag',
  ])
    if (up.headers.has(name)) h[name] = up.headers.get(name);
  res.writeHead(up.status, h);
}

// Hold only the SSE prelude. Once any useful output is sent, never replay this turn.
async function stream(res, up, onLimit, signal) {
  const decoder = new TextDecoder();
  let pending = '',
    prelude = '';
  for await (const chunk of up.body) {
    pending += decoder.decode(chunk, { stream: true });
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(pending))) {
      const end = boundary.index + boundary[0].length;
      const frame = pending.slice(0, end);
      pending = pending.slice(end);
      const data = frame
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5))
        .join('\n')
        .trim();
      let event;
      if (data && data !== '[DONE]') {
        try {
          event = JSON.parse(data);
        } catch {
          /* pass unknown frames unchanged */
        }
      }
      const error = quotaError(event);
      if (error) {
        onLimit(error);
        if (!res.headersSent) return true;
      }
      if (
        !res.headersSent &&
        (!data || ['response.created', 'response.in_progress'].includes(event?.type)) &&
        prelude.length + frame.length < 128 * 1024
      ) {
        prelude += frame;
        continue;
      }
      if (!res.headersSent) begin(res, up);
      const output = prelude + frame;
      prelude = '';
      if (!res.write(output)) await once(res, 'drain', { signal });
    }
    if (pending.length > 32 * 1024 * 1024) throw Error('frame too large');
  }
  if (!res.headersSent) begin(res, up);
  res.end(prelude + pending + decoder.decode());
  return false;
}

export function create({ hub, key, wheel, save, base = origin }) {
  return http.createServer(async (req, res) => {
    const controller = new AbortController();
    const { signal } = controller;
    res.on('close', () => controller.abort());
    try {
      if (req.headers.authorization !== 'Bearer ' + key) return fail(res, 401, 'Unauthorized');
      const reqPath = req.url.split('?')[0];
      if (reqPath === '/health' && req.method === 'GET') {
        const a = await hub.accounts();
        return send(
          res,
          200,
          a.map((x) => ({
            prefix: x.prefix,
            available:
              x.allowed &&
              x.remaining.every((n) => n > 0) &&
              !(wheel.data.blocked[x.id] > Date.now()),
            models: x.models.length,
          })),
        );
      }
      if (req.method !== 'POST' || !['/v1/responses', '/v1/responses/compact'].includes(reqPath))
        return fail(res, 404, 'Unsupported endpoint');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) return fail(res, 413, 'Request too large');
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks));
      } catch {
        return fail(res, 400, 'Invalid JSON');
      }
      if (typeof body?.model !== 'string' || !/^gpt-[\w.-]+$/.test(body.model))
        return fail(res, 400, 'Invalid model');
      const session = sessionKey(req.headers, body);
      const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
      for (const name of safeHeaders) if (req.headers[name]) headers[name] = req.headers[name];
      const tried = new Set();
      let accounts = await hub.accounts();
      while (!signal.aborted) {
        const previous = wheel.data.pins[session]?.id;
        const a = wheel.choose(accounts, session, body.model, tried);
        if (!a) return fail(res, 503, 'No eligible subscription for this model.');
        if (previous !== a.id) console.log('Selected', a.prefix, body.model);
        save();
        tried.add(a.id);
        const limited = (error) => {
          wheel.block(a, error);
          hub.quotas.delete(a.id);
          save();
          console.log('Quota reached', a.prefix);
        };
        const up = await fetch(base + reqPath, {
          method: 'POST',
          headers,
          body: JSON.stringify({ ...body, model: a.prefix + '/' + body.model }),
          redirect: 'error',
          signal,
        });
        if (up.ok && up.headers.get('content-type')?.includes('text/event-stream')) {
          if (await stream(res, up, limited, signal)) continue;
          return;
        }
        const data = Buffer.from(await up.arrayBuffer());
        let payload;
        try {
          payload = JSON.parse(data);
        } catch {
          /* opaque upstream response */
        }
        const error = up.status < 500 && quotaError(payload);
        if (error) {
          limited(error);
          continue;
        }
        if ([401, 403, 429].includes(up.status)) {
          const fresh = await hub.accounts(true).catch(() => null);
          const current = fresh?.find((x) => x.id === a.id);
          if (
            current?.remaining?.includes(0) ||
            (current && current.rejected && up.status !== 429)
          ) {
            accounts = fresh;
            limited({});
            continue;
          }
        }
        begin(res, up);
        return res.end(data);
      }
    } catch {
      if (signal.aborted) return;
      if (res.headersSent) res.destroy();
      else fail(res, 502, 'Revolver could not reach the local hub or read state');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.platform !== 'win32') process.umask(0o077);
  const cfg = loadConfig();
  fs.mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
  const state = path.join(cfg.stateDir, 'state.json');
  const wheel = new Wheel(
    fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : undefined,
  );
  const hub = new Hub(cfg.managementKey, cfg.cliproxyUrl);
  function save() {
    fs.writeFileSync(state + '.tmp', JSON.stringify(wheel.data));
    fs.renameSync(state + '.tmp', state);
  }
  const server = create({ hub, key: cfg.apiKey, wheel, save, base: cfg.cliproxyUrl });
  server.listen(cfg.port, cfg.host, () => {
    console.log(`Revolver listening on http://${cfg.host}:${cfg.port} -> ${cfg.cliproxyUrl}`);
  });
}
