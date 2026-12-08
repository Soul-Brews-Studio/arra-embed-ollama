# arra-embed-ollama

An embedding service for [arra-oracle](https://github.com/Soul-Brews-Studio/arra-oracle-v3): it serves the embedder contract (`POST /embed`, `GET /health`, `GET /info`) in front of a local [Ollama](https://ollama.com). Once installed, arra registers it as the embedding service `embed:arra-embed-ollama`, and any collection can choose it.

## Install

```
maw plugin install Soul-Brews-Studio/arra-embed-ollama
arra plugin install Soul-Brews-Studio/arra-embed-ollama
```

Update: `maw plugin update arra-embed-ollama`

## Quick start

Pull the model once, then check the plugin is registered and answers:

```
ollama pull bge-m3
curl http://127.0.0.1:47778/api/vector/embedders
curl -X POST http://127.0.0.1:47778/api/vector/embedders/embed:arra-embed-ollama/test
```

Make a collection use it (Studio: Vector, Embedders; or the API):

```
curl -X PUT http://127.0.0.1:47778/api/vector/config/bge-m3 \
  -H 'content-type: application/json' -d '{"embedderService":"embed:arra-embed-ollama"}'
```

| Route | What it does |
|---|---|
| `POST /embed` | `{ "texts": [...], "type": "query" \| "passage", "model": "<optional>" }` gives `{ "embeddings": [[...]], "model", "dimensions" }`, one vector per text, same order |
| `GET /health` | `{ "status": "ok" }` while the server is up. It does not ask Ollama: arra waits for it to autostart the plugin |
| `GET /info` | `{ "contract": 1, "models": [{ "name", "dimensions", "maxBatch" }] }` for the configured model; the dimension is read from Ollama once, or taken from `config.dimensions` |

Behind arra the routes are at `/api/plugins/arra-embed-ollama/server/...`.

## Configuration

Settings are the `config` block of `plugin.json` (checked by its `configSchema`). There is no key and no environment variable: Ollama needs none.

| Key | Default | Meaning |
|---|---|---|
| `ollamaUrl` | `http://127.0.0.1:11434` | where Ollama listens (http or https) |
| `model` | `bge-m3` | the model used when a request names none |
| `dimensions` | read from Ollama | set it to skip the first probe of `/info` |
| `queryPrefix` | empty | text put before every `type: "query"` text (a model's task prefix) |
| `passagePrefix` | empty | the same for `type: "passage"` |

Change the file, then reload plugins (arra reloads when `plugin.json` changes).

## Notes

- A collection keeps one model and one dimension. Pointing it at a service that reports another dimension is refused before anything is written; reindex into a new collection instead.
- Errors are non-2xx with `{ "error": "..." }`. `429` and `503` (Ollama busy or not running) are retryable; a missing model is `502` and is not.
- Requests are sent to Ollama in batches of 64 texts.
- If the plugin is uninstalled, a collection that chose it turns `degraded` and search answers from full text until another service is chosen.

## Development

```
git clone https://github.com/Soul-Brews-Studio/arra-embed-ollama
cd arra-embed-ollama
just test      # bun test, against a fake Ollama: no network, no model
just check     # the server file builds
just serve     # PORT=47901 bun serve.ts
```

Versioning: CalVer `yy.m.d-alpha.HMM`, `just calver` to bump.
