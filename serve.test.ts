import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService, loadSettings, type Settings } from './serve.ts';

type Seen = { path: string; headers: Headers; body: any };
const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

/** A fake Ollama: /api/embed answers `answer(body)`; records what it was sent. */
function fakeOllama(answer: (body: any) => Response | Promise<Response> = (body) => Response.json({ embeddings: body.input.map(() => [0.1, 0.2, 0.3, 0.4]) })) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = req.method === 'POST' ? await req.json() : undefined;
      seen.push({ path, headers: req.headers, body });
      return path === '/api/embed' ? answer(body) : new Response('not found', { status: 404 });
    },
  });
  stops.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, seen };
}

const settingsFor = (ollamaUrl: string, extra: Partial<Settings> = {}): Settings => ({ ollamaUrl, model: 'bge-m3', queryPrefix: '', passagePrefix: '', ...extra });
const call = (service: ReturnType<typeof createService>, path: string, body?: unknown) =>
  service.handle(new Request(`http://plugin${path}`, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));

describe('the contract', () => {
  test('GET /health answers ok without asking Ollama', async () => {
    const ollama = fakeOllama();
    const res = await call(createService(settingsFor(ollama.url)), '/health');
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(ollama.seen).toHaveLength(0);
  });

  test('POST /embed sends the texts and the configured model to /api/embed and returns one vector per text', async () => {
    const ollama = fakeOllama();
    const res = await call(createService(settingsFor(ollama.url)), '/embed', { texts: ['a', 'b'], type: 'passage' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ embeddings: [[0.1, 0.2, 0.3, 0.4], [0.1, 0.2, 0.3, 0.4]], model: 'bge-m3', dimensions: 4 });
    expect(ollama.seen).toHaveLength(1);
    expect(ollama.seen[0].path).toBe('/api/embed');
    expect(ollama.seen[0].body).toEqual({ model: 'bge-m3', input: ['a', 'b'] });
  });

  test('a requested model wins over the configured one, and `input` is read when `texts` is absent', async () => {
    const ollama = fakeOllama();
    const body = await (await call(createService(settingsFor(ollama.url)), '/embed', { input: ['x'], model: 'nomic-embed-text' })).json();
    expect(body.model).toBe('nomic-embed-text');
    expect(ollama.seen[0].body).toEqual({ model: 'nomic-embed-text', input: ['x'] });
  });

  test('the service applies task prefixes by type; a missing type applies none', async () => {
    const ollama = fakeOllama();
    const service = createService(settingsFor(ollama.url, { queryPrefix: 'query: ', passagePrefix: 'passage: ' }));
    await call(service, '/embed', { texts: ['q'], type: 'query' });
    await call(service, '/embed', { texts: ['p'], type: 'passage' });
    await call(service, '/embed', { texts: ['n'] });
    expect(ollama.seen.map((s) => s.body.input[0])).toEqual(['query: q', 'passage: p', 'n']);
  });

  test('a large request is split into batches and the order is kept', async () => {
    const ollama = fakeOllama((body) => Response.json({ embeddings: body.input.map((t: string) => [Number(t)]) }));
    const texts = Array.from({ length: 150 }, (_, i) => String(i));
    const body = await (await call(createService(settingsFor(ollama.url)), '/embed', { texts })).json();
    expect(ollama.seen.map((s) => s.body.input.length)).toEqual([64, 64, 22]);
    expect(body.embeddings.map((v: number[]) => v[0])).toEqual(texts.map(Number));
  });

  test('GET /info probes the dimension once and lists the configured model', async () => {
    const ollama = fakeOllama();
    const service = createService(settingsFor(ollama.url));
    expect(await (await call(service, '/info')).json()).toEqual({ contract: 1, models: [{ name: 'bge-m3', dimensions: 4, maxBatch: 64 }] });
    await call(service, '/info');
    expect(ollama.seen).toHaveLength(1);
  });

  test('GET /info trusts a configured dimension and asks nobody', async () => {
    const ollama = fakeOllama();
    const body = await (await call(createService(settingsFor(ollama.url, { dimensions: 1024 })), '/info')).json();
    expect(body.models).toEqual([{ name: 'bge-m3', dimensions: 1024, maxBatch: 64 }]);
    expect(ollama.seen).toHaveLength(0);
  });

  test('no key is sent to Ollama', async () => {
    const ollama = fakeOllama();
    await call(createService(settingsFor(ollama.url)), '/embed', { texts: ['a'] });
    expect(ollama.seen[0].headers.get('authorization')).toBeNull();
  });
});

describe('errors are non-2xx with { error }', () => {
  test('bad requests are 400', async () => {
    const service = createService(settingsFor(fakeOllama().url));
    expect((await call(service, '/embed', { texts: 'a' })).status).toBe(400);
    expect((await call(service, '/embed', { texts: [1] })).status).toBe(400);
    expect((await call(service, '/embed', { texts: ['a'], model: '' })).status).toBe(400);
    expect((await call(service, '/nope')).status).toBe(404);
  });

  test('Ollama busy (429, 503) passes through as retryable', async () => {
    for (const status of [429, 503]) {
      const ollama = fakeOllama(() => Response.json({ error: 'busy' }, { status }));
      const res = await call(createService(settingsFor(ollama.url)), '/embed', { texts: ['a'] });
      expect(res.status).toBe(status);
      expect((await res.json()).error).toContain('busy');
    }
  });

  test('a model Ollama does not have (404) is 502, not retryable, with Ollama\'s words', async () => {
    const ollama = fakeOllama(() => Response.json({ error: 'model "nope" not found, try pulling it first' }, { status: 404 }));
    const res = await call(createService(settingsFor(ollama.url)), '/embed', { texts: ['a'], model: 'nope' });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain('not found');
  });

  test('Ollama not running is 503 (retryable) and names the URL', async () => {
    const dead = fakeOllama();
    const url = dead.url;
    stops.pop()!();
    const res = await call(createService(settingsFor(url)), '/embed', { texts: ['a'] });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toContain(url);
  });

  test('a wrong number of vectors is 502, never a silent truncation', async () => {
    const ollama = fakeOllama(() => Response.json({ embeddings: [[1, 2]] }));
    expect((await call(createService(settingsFor(ollama.url)), '/embed', { texts: ['a', 'b'] })).status).toBe(502);
  });
});

describe('settings from plugin.json', () => {
  const write = (config: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), 'embed-ollama-'));
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: 'x', config }));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, 'plugin.json');
  };

  test('the repo\'s own plugin.json loads: local Ollama, bge-m3', () => {
    expect(loadSettings()).toMatchObject({ ollamaUrl: 'http://127.0.0.1:11434', model: 'bge-m3' });
  });

  test('a config block is read, a trailing slash is dropped, missing fields take defaults', () => {
    expect(loadSettings(write({ ollamaUrl: 'http://10.0.0.5:11434/', model: 'nomic-embed-text', dimensions: 768 }))).toMatchObject({ ollamaUrl: 'http://10.0.0.5:11434', model: 'nomic-embed-text', dimensions: 768 });
    expect(loadSettings(write({}))).toMatchObject({ ollamaUrl: 'http://127.0.0.1:11434', model: 'bge-m3' });
  });

  test('a bad URL, model or dimension names the field', () => {
    expect(() => loadSettings(write({ ollamaUrl: 'localhost' }))).toThrow(/config.ollamaUrl/);
    expect(() => loadSettings(write({ ollamaUrl: 'ftp://x' }))).toThrow(/config.ollamaUrl/);
    expect(() => loadSettings(write({ model: ' ' }))).toThrow(/config.model/);
    expect(() => loadSettings(write({ dimensions: 0 }))).toThrow(/config.dimensions/);
  });
});

describe('as the plugin host starts it', () => {
  test('`bun serve.ts` listens on the port it is given and answers /health', async () => {
    const child = Bun.spawn(['bun', 'serve.ts'], { cwd: import.meta.dir, env: { ...process.env, ARRA_PLUGIN_PORT: '0' }, stdout: 'pipe', stderr: 'ignore' });
    try {
      const line = await (async () => {
        const reader = child.stdout.getReader();
        const { value } = await reader.read();
        reader.releaseLock();
        return new TextDecoder().decode(value);
      })();
      const port = /127\.0\.0\.1:(\d+)/.exec(line)?.[1];
      expect(port).toBeDefined();
      expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toEqual({ status: 'ok' });
    } finally {
      child.kill();
    }
  });
});
