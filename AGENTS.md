# contextpatrol

ContextPatrol gives software agents deterministic, bounded, read-only repository context. It is an optional module
of the Patrol family: the shell owns the user interface, the deploy owns the shared PostgreSQL 17 instance.

## Commands

- `bun run check` runs typecheck, lint, tests, build and the secret scan; the PostgreSQL tests need
  `PATROL_TEST_POSTGRES_URL` pointing at a disposable PostgreSQL 17 server (no silent skip).
- `bun run smoke` analyzes a temporary repository through the library.
- `bun run serve` starts the MCP service from `~/.config/patrol/contextpatrol.yaml` and its secrets file.

## Where each change goes

- The analyzer (graph, query, snapshot): `packages/core`.
- Mirror access: `packages/mirror-git`. Database summaries: `packages/store`.
- The service and the CLI: `apps/mcp`.
- Installation documents (`contextpatrol.yaml`, `contextpatrol-secrets.env`): `packages/config`.
- The container installation (`bun run stack …`), the configuration step the deploy calls and the unit supervisor:
  `deployment`.
- Cross-package tests and the family fitness: `packages/testing`.
- Contracts and the family tooling (`contract/`, `biome.json`, `tsconfig.base.json`, `ci.yml`): change the source in
  the Patrol repository and run `bun scripts/sync-module.ts contextpatrol <checkout>`; never edit the copies here.
- The module manifest: `patrol.module.json`.

Read `docs/architecture.md` for the boundaries, `docs/contract.md` for protocol changes, `docs/security.md` for
what is trusted and where the secrets live, and `docs/operations.md` to run the service.

## Rules

Code, comments and published documents are in English. Secrets never go into arguments, logs, the repository or
test fixtures; a test that needs one generates it at run time. Analysis stays read-only, deterministic and bounded.
Run installation, container and service commands only for an explicit operational request.
