# Contributing

ContextPatrol is strict TypeScript for Bun 1.4.0. Install with `bun install`.

```bash
bun run check
```

`check` runs type checking, Biome, `bun test` over the library, the CLI, the MCP
service and the shared contract, and the local library smoke. It exercises the
bundled TypeScript and WASM parsers. No gate publishes, pushes, contacts GitHub,
or runs another Patrol module, and configuration alone never invokes another program.

Changes must preserve read-only, deterministic, bounded analysis with no
network access. Do not add lifecycle terms, caller IDs, orchestrator state,
agent identities, or deployment authority to the public protocol. Do not add a
package dependency on another Patrol module.

Only Patrol Protocol 1.0 contracts are exported. Keep schemas, protocol documentation
and tests in sync. Keep modules focused
on contracts, source safety, language extraction, graph, selection/budget, query,
and CLI. Test deterministic hashes and full serialized byte bounds (digest and
newline included), malformed requests, path/symlink/secret attacks, real imports,
reverse impact, cycles, stack hints, profile behavior and the CLI transport.
Use local temporary fixtures; never execute analyzed repository dependencies.
