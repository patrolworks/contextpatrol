# Security

## Trust boundaries

- The service is read-only. It never executes repository code, never installs dependencies, never runs Git fetch,
  and never indexes the web. A checkout from a mirror happens in a temporary directory that is removed afterwards.
- Input is bounded: requests are capped at 65,536 bytes, the closed schema rejects unknown fields, and paths cannot
  escape the repository root (symlinks included).
- The mirror directory is mounted read-only into the container; the allowlist in `contextpatrol.yaml` is the
  repository boundary, and both the MCP tools and the read API enforce the same one.

## Secrets

- Credentials live only in `~/.config/patrol/contextpatrol-secrets.env`: `PATROL_CONTEXTPATROL_TOKEN` (the bearer
  token) and `PATROL_CONTEXTPATROL_DATABASE_URL`. The file is owned by the user, mode 0600, checked at load.
  Neither is hand-written under the Patrol deploy: the `install` of the module generates the token (random, once,
  kept on reinstall) and pairs the same value into `shell-secrets.env` as `PATROL_SHELL_CONTEXTPATROL_TOKEN`;
  `deploy.sh rotate contextpatrol` renews both. This module only reads them.
- Secrets never appear in arguments, logs, unit files, test fixtures or the repository. The analyzer redacts private
  keys, tokens and password-shaped strings from any excerpt it returns.
- The token is required for `/mcp` and every `/v1` route. `GET /health` and `GET /health/live` answer without a
  credential and expose only up/down state.

## Network

- The listener binds to loopback by default; the container maps the same port on loopback.
- The only outbound call is the optional Grounded Docs `search_docs` request to `docsUrl` when a request names a
  library. The URL must be plain http(s) without credentials; without it the tool fails closed.

Report vulnerabilities through the Patrol security contact instead of a public issue.
