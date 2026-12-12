# ContextPatrol

Deterministic, bounded, read-only repository context for software agents. ContextPatrol
reads the current filesystem, extracts local imports, ranks task-relevant files,
and returns one budgeted Patrol Protocol **1.0** response. It runs on Bun 1.4.0 and
does not run agents, execute repository code, install dependencies, invoke Git, or
access the network.

## CLI

From a checkout, install with `bun install` and run `bun apps/mcp/bin.ts`, or
`bun link` once inside `apps/mcp` to expose `contextpatrol` on the PATH.

```bash
printf '%s\n' '{"protocolVersion":"1.0","root":"/absolute/repo","task":"Repair React form validation","profile":"implementation","paths":["src/form.tsx"],"budget":{"maxFiles":30,"maxBytes":24000,"maxDepth":2}}' | contextpatrol query
contextpatrol query --input request.json
contextpatrol query --input -
contextpatrol info
contextpatrol --help
contextpatrol --version
```

`query` reads one UTF-8 JSON object from stdin by default. Input is limited to
65,536 bytes. Successful stdout is exactly one compact recursively key-sorted JSON
object plus a newline. Errors go to stderr with exit code 1 and empty stdout.
`info` returns `name`, `version`, `protocolVersion`, and `profiles` as JSON.
`help`/`-h` and `version` are aliases for `--help` and `--version`.

## Library

```ts
import { query, canonicalJson, digest, type QueryRequest } from "@contextpatrol/core";

const request: QueryRequest = {
  protocolVersion: "1.0",
  root: "/absolute/repo",
  task: "Repair React form validation",
  profile: "implementation",
  paths: ["src/form.tsx"],
  budget: { maxFiles: 30, maxBytes: 24000, maxDepth: 2 },
};
const response = await query(request);
const { digest: expected, ...payload } = response;
if (digest(payload) !== expected) throw new Error("Digest mismatch");
process.stdout.write(canonicalJson(response) + "\n");
```

`query(input: unknown): Promise<QueryResponse>` validates untrusted input and
rejects invalid requests or inaccessible roots. `parseQuery(input: unknown)`
returns an `EffectiveQuery` with normalized paths and defaults, without reading
the repository. `canonicalJson(value: unknown): string` accepts JSON values;
`digest(value: unknown): string` hashes their canonical JSON as lowercase SHA-256.
Exported constants: `VERSION`, `PROTOCOL_VERSION`, `PROFILES`, `DEFAULT_BUDGET`.
Exported types: `QueryRequest`, `EffectiveQuery`, `QueryResponse`, `Budget`,
`Profile`, `Graph`, `SelectedFile`. The package is ESM, and Bun runs the TypeScript
sources directly.

## Query Contract

Required fields are exactly `protocolVersion: "1.0"`, absolute `root`, and nonempty
`task`. Optional fields are `profile`, `paths`, and `budget`. Unknown fields and
all other protocol versions are rejected. Paths are relative **seed files, not filters or globs**;
missing/excluded seeds produce diagnostics. Symlinks cannot grant access outside
the root. Ordinary directories and Git working trees are both supported.

| Budget     | Default | Accepted Range |
| ---------- | ------- | -------------- |
| `maxFiles` | 30      | 1-500          |
| `maxBytes` | 24000   | 1024-1048576   |
| `maxDepth` | 2       | 0-20           |

The byte budget covers the **entire canonical response, including digest and
trailing newline**. Other serializers or pretty printing can exceed it. Under a
small budget the result may contain no selected files. `maxDepth` bounds reverse
impact hops and cycle traversal, not filesystem depth or seed permissions.

The response always includes `protocolVersion`, `profile`, `snapshot`, `signals`,
`files`, `graph`, `diagnostics`, `stats`, and `digest`. Files have `path`, `language`,
`score`, `reasons`, and optionally `excerpt`. Graph nodes are path strings, edges
are `{from,to,kind:"imports"}`, cycles are closed path arrays, and `impacted` lists
reverse-transitive importers excluding seeds. The output graph is restricted to
selected files. `stats` contains `scannedFiles`, `selectedFiles`, and `truncated`.

| Profile              | Selection and Detail                                                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `overview` (default) | Metadata and documentation; no excerpts                                                                                                        |
| `architecture`       | Entry-point paths and import centrality; up to 320 excerpt characters                                                                          |
| `implementation`     | Source files, task matches and dependencies; up to 2400 characters                                                                             |
| `review`             | Reverse impact and test-path hints; up to 1200 characters, never invented coverage. Reverse impact needs seed `paths`, so it is empty over MCP |

All profiles use lexical task ranking, graph evidence, strong seed preference, and
deterministic path tie-breaking. Signals such as `typescript`, `tsx`, `react`,
`python`, `nextjs`, `mcp`, and `fastapi` are stack hints, not verified runtime facts.

See [Context Query protocol](docs/contract.md), [analysis details](docs/analysis.md),
[request schema](schemas/query-request.schema.json),
[response schema](schemas/query-response.schema.json), and [security](SECURITY.md).

## Read API

The MCP service answers four read routes for the Patrol shell, with the same Bearer
credential and repository allowlist as `/mcp`:

| Route                                                                 | Answer                                                                                                            |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `GET /v1/repositories`                                                | Every allowed repository, its commit count and its latest commit                                                  |
| `GET /v1/repositories/{owner}/{name}/snapshots?limit=&cursor=`        | One page of snapshots with `files`, `imports` and `cycles`; `limit` is at most 100 and `next` is an opaque cursor |
| `GET /v1/repositories/{owner}/{name}/snapshots/{sha}`                 | The snapshot summary (counts and signals) and its eligible documents                                              |
| `GET /v1/repositories/{owner}/{name}/snapshots/{sha}/documents?path=` | One document as `text/plain; charset=utf-8`, at most 262144 bytes                                                 |

Counts and summaries come from the same bounded analyzer; the CLI walks the filesystem, while the MCP and read API
work from a bare mirror snapshot. Errors are `{ "error": { "code", "message" } }`. See the shared contract,
[read-api.md](contract/contextpatrol/read-api.md).

## Ports and limits

The MCP and read API listen on `127.0.0.1:3212` by default (`PATROL_CONTEXTPATROL_HOST/PORT`). The CLI input is capped
at 65 KiB, a CLI response at 1 MiB by default; the analyzer accepts 2,000 files of 256 KiB up to 16 MiB; over MCP the
selection is capped at 12 files and 4 analyses run concurrently; a read-API document is at most 256 KiB.

## Local Verification

```bash
bun install --frozen-lockfile
bun run check
```

`check` type-checks strict TypeScript, lints, runs `bun test` over the library, the
CLI, the MCP service, the family fitness and the shared contract, builds the bundles,
and runs the secret scan; `bun run smoke` runs the library smoke on its own. The
database tests need `PATROL_TEST_POSTGRES_URL` pointing at a disposable PostgreSQL 17
server (no silent skip). It does not publish, pack, or contact GitHub.

## MCP service

The service selects code context from registered read-only Git mirrors for the requested commit.
See [operations](docs/operations.md) and the [shared MCP contract](contract/contextpatrol/README.md).

## License

MIT. See [LICENSE](LICENSE) and [SECURITY.md](SECURITY.md).
