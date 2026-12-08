/**
 * arra-embed-ollama: the embedder contract (arra-oracle docs/design/embedder-contract.md, version 1) over a local Ollama.
 *
 *   POST /embed   { texts, type?, model? } -> { embeddings, model, dimensions }
 *   GET  /health  -> { status: "ok" }       the server is up (it does not ask Ollama: arra waits for this to autostart it)
 *   GET  /info    -> { contract: 1, models: [{ name, dimensions, maxBatch }] }
 *
 * Settings come from the `config` block of plugin.json: no key, no environment variable. Ollama needs none.
 * Errors are non-2xx with { error }. 429 and 503 are retryable (Ollama busy or not reachable); anything else is not.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Settings { ollamaUrl: string; model: string; dimensions?: number; queryPrefix: string; passagePrefix: string }

const MAX_BATCH = 64;
const TIMEOUT_MS = 30_000;
const DEFAULTS: Settings = { ollamaUrl: 'http://127.0.0.1:11434', model: 'bge-m3', queryPrefix: '', passagePrefix: '' };

/** Read and check the `config` block of a plugin.json. Throws with the field that is wrong. */
export function loadSettings(path = join(import.meta.dir, 'plugin.json')): Settings {
  const config = (JSON.parse(readFileSync(path, 'utf8')).config ?? {}) as Partial<Settings>;
  const settings = { ...DEFAULTS, ...config };
  let url: URL;
  try { url = new URL(settings.ollamaUrl); } catch { throw new Error(`config.ollamaUrl must be an http(s) URL, got: ${settings.ollamaUrl}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`config.ollamaUrl must be an http(s) URL, got: ${settings.ollamaUrl}`);
  if (typeof settings.model !== 'string' || !settings.model.trim()) throw new Error('config.model must be a non-empty string');
  if (settings.dimensions !== undefined && !(Number.isInteger(settings.dimensions) && settings.dimensions > 0)) throw new Error('config.dimensions must be a positive integer');
  return { ...settings, ollamaUrl: settings.ollamaUrl.replace(/\/+$/, '') };
}

class Upstream extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

/** One call to Ollama's /api/embed. Retryable failures (busy, unreachable) are 503 or 429; the rest are 502. */
async function ollamaEmbed(settings: Settings, model: string, input: string[]): Promise<number[][]> {
  let res: Response;
  try {
    res = await fetch(`${settings.ollamaUrl}/api/embed`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, input }), signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new Upstream(503, `Ollama is not reachable at ${settings.ollamaUrl}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!res.ok) {
    const detail = (await res.json().catch(() => ({})) as { error?: string }).error ?? `HTTP ${res.status}`;
    throw new Upstream(res.status === 429 || res.status === 503 ? res.status : 502, `Ollama answered ${res.status}: ${detail}`);
  }
  const body = await res.json().catch(() => ({})) as { embeddings?: unknown };
  const vectors = body.embeddings;
  const valid = Array.isArray(vectors) && vectors.length === input.length
    && vectors.every((v) => Array.isArray(v) && v.length > 0 && v.every((n) => Number.isFinite(n)));
  if (!valid) throw new Upstream(502, `Ollama returned an unusable embeddings array for ${input.length} text(s)`);
  return vectors as number[][];
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

export function createService(settings: Settings) {
  const dimensions = new Map<string, number>(settings.dimensions ? [[settings.model, settings.dimensions]] : []);

  async function dimensionOf(model: string): Promise<number> {
    const known = dimensions.get(model);
    if (known) return known;
    const [vector] = await ollamaEmbed(settings, model, ['dimension probe']);
    dimensions.set(model, vector.length);
    return vector.length;
  }

  async function embed(req: Request): Promise<Response> {
    const body = await req.json().catch(() => undefined) as { texts?: unknown; input?: unknown; type?: unknown; model?: unknown } | undefined;
    const texts = body?.texts ?? body?.input;
    if (!Array.isArray(texts) || texts.some((t) => typeof t !== 'string')) return json({ error: 'texts must be an array of strings' }, 400);
    if (body?.model !== undefined && (typeof body.model !== 'string' || !body.model.trim())) return json({ error: 'model must be a non-empty string' }, 400);
    const model = (body?.model as string | undefined)?.trim() || settings.model;
    const prefix = body?.type === 'query' ? settings.queryPrefix : body?.type === 'passage' ? settings.passagePrefix : '';
    const embeddings: number[][] = [];
    for (let i = 0; i < texts.length; i += MAX_BATCH) {
      embeddings.push(...await ollamaEmbed(settings, model, (texts as string[]).slice(i, i + MAX_BATCH).map((t) => prefix + t)));
    }
    if (embeddings[0]) dimensions.set(model, embeddings[0].length);
    return json({ embeddings, model, dimensions: embeddings[0]?.length ?? dimensions.get(model) ?? 0 });
  }

  async function handle(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    try {
      if (req.method === 'GET' && pathname === '/health') return json({ status: 'ok' });
      if (req.method === 'GET' && pathname === '/info') {
        return json({ contract: 1, models: [{ name: settings.model, dimensions: await dimensionOf(settings.model), maxBatch: MAX_BATCH }] });
      }
      if (req.method === 'POST' && pathname === '/embed') return await embed(req);
      return json({ error: 'not found' }, 404);
    } catch (error) {
      if (error instanceof Upstream) return json({ error: error.message }, error.status);
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }
  return { handle };
}

/** Start on `port` (the plugin host passes PORT / ARRA_PLUGIN_PORT). Port 0 picks a free one. */
export function serve(settings: Settings, port: number) {
  return Bun.serve({ hostname: '127.0.0.1', port, fetch: createService(settings).handle });
}

if (import.meta.main) {
  const server = serve(loadSettings(), Number(process.env.ARRA_PLUGIN_PORT ?? process.env.PORT ?? 0));
  console.log(`arra-embed-ollama listening on 127.0.0.1:${server.port}`);
}
