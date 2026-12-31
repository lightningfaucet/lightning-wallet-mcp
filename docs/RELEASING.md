# Release checklist

1. Bump the version in `package.json`, `package-lock.json` and `server.json`, and add a README changelog entry.
2. Run the tests, then publish to npm and the official MCP registry.
3. In `pfergi42/lightningfaucet.com`, run `node scripts/gen-mcp-json.mjs` and commit both `.well-known/mcp.json` and `.well-known/mcp/server-card.json` so the site advertises the released version. `node scripts/gen-mcp-json.mjs --check` fails while they are stale.
