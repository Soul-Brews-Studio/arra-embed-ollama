# arra-embed-ollama: dev recipes. Bun only.
port := env("PORT", "47901")

default:
    @just --list

# the server file builds (syntax and imports)
check:
    bun build serve.ts --target bun > /dev/null

# bun test, against a fake Ollama: no network, no model
test:
    bun test

# run the contract server on 127.0.0.1:$PORT (needs Ollama for /embed and /info)
serve:
    PORT={{port}} bun serve.ts

# bump the CalVer version (yy.m.d-alpha.HMM) in plugin.json and package.json; `just calver --check` only prints
calver *ARGS:
    bun scripts/calver.ts {{ARGS}}
