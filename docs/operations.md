# ContextPatrol MCP operations

The MCP service uses Bun and Git. It reads only the repositories listed in its configuration. The bridge
refreshes its existing Git mirrors with the configured GitHub, Forgejo or local integration. A mirror is
named `owner__repo.git` under the bridge state's `mirrors/` directory. The service verifies the full commit,
checks it out in a temporary directory and removes the directory after analysis. Before checkout, the service selects eligible source files within the analyzer’s file and byte limits. Omitted files set the truncation indicator. Trees exceeding 20,000 entries or 4 MiB of tree metadata are rejected. The read API stores analysis metadata in PostgreSQL by repository, commit and analyzer version. Concurrent requests for the same commit share work. Document contents stay in Git mirrors.

## Mirror

The mirror layout is the `context/1` contract: `<mirrors>/<owner>__<repo>.git`, one bare Git repository per
repository. The bridge writes it and the service only reads it. The service verifies the requested commit,
checks it out in a temporary directory and removes the directory after analysis.

Without the OmniPatrol, point `mirrors` in `contextpatrol.yaml` at a folder with bare clones in the same layout:

```sh
mkdir -p /srv/contextpatrol/mirrors
git clone --mirror https://github.com/acme/app.git /srv/contextpatrol/mirrors/acme__app.git
```

The operator updates those clones (`git --git-dir <path> fetch --prune`); the service never fetches.

## Local test service

The service reads `~/.config/patrol/contextpatrol.yaml` (or `$XDG_CONFIG_HOME/patrol/`) and its credentials from
`~/.config/patrol/contextpatrol-secrets.env`. Start the process with `bun run serve`.

```yaml
contextpatrol:
  mirrors: /srv/contextpatrol/mirrors # the bridge's mirrors/ directory
  repositories: [acme/app] # allowlist
  docsUrl: https://docs.example.test # optional Grounded Docs endpoint, without credentials
```

The schema is closed: an unknown or malformed key is an error — the API address is not a setting. `serve` binds
`127.0.0.1:3212` by default; under the platform it answers on `PATROL_CONTEXTPATROL_HOST` and
`PATROL_CONTEXTPATROL_PORT` from the unit's environment.
The secrets file has mode 0600 and carries `PATROL_CONTEXTPATROL_TOKEN` (the bearer token) and
`PATROL_CONTEXTPATROL_DATABASE_URL` (PostgreSQL 17+ connection URL); nothing is printed or passed as an argument.

`GET /health/live` checks the process; `GET /health` checks PostgreSQL readiness. The service migrates its own database on startup.
The same listener and the same token serve the
read routes the Patrol shell consumes: `GET /v1/repositories`,
`/v1/repositories/{owner}/{name}/snapshots`, its `{sha}` detail and its
`documents?path=` route. They read the same allowlist and the same mirrors, run no
Git fetch and are documented in
[read-api.md](../contract/contextpatrol/read-api.md). The module doctor calls the authenticated `GET /v1/repositories`;
the bridge's own `patrol doctor` checks the `get_codebase` and `get_documentation` tools. Keep the listener private. A token grants access to all repositories on
this listener's allowlist.

`get_documentation` calls `search_docs` on the configured `docsUrl` when the request names a library.
Without a `docsUrl` the tool stays listed and fails closed for library lookups. Run Grounded
Docs (`arabold/docs-mcp-server`) in read-only mode. This process does not scrape or index documentation.
The URL must be reachable from this process. The same tool packs a registered commit with Repomix when
the request names a repository and a commit. That pack uses the same bounded snapshot. It does not clone
from the network and it does not load a Repomix config file from the repository.

## Optional Patrol deployment

Choose a free host port and record it in the deployment configuration before activation. Write
`~/.config/patrol/contextpatrol.yaml` with the absolute `mirrors` path and a `repositories` array, and an
optional `docsUrl`; create the mirror directory with private permissions. The rest of
`contextpatrol-secrets.env` is the deploy's work: `install` provisions the database URL and generates
`PATROL_CONTEXTPATROL_TOKEN`, writing the same value to `shell-secrets.env` as `PATROL_SHELL_CONTEXTPATROL_TOKEN`
— nobody copies tokens by hand, and `deploy.sh rotate contextpatrol` renews both sides together. The API address
is never in these files either: the deploy records it and passes `PATROL_CONTEXTPATROL_HOST` and
`PATROL_CONTEXTPATROL_PORT` to the module. The stack commands
(`bun run stack install|upgrade|rollback|run|verify|stop|status|purge`, all reading the same two documents)
prepare the image and settings, and the service unit of the Patrol deploy runs `run`: it (re)creates the container
publishing the unit's address on loopback, stays in foreground watching it, and stops it on a signal. Changes to the
allowlist or mirror path take effect when the unit restarts after `upgrade`.

The container speaks to an engine only through the shared runtime port (`contract/runtime/`):
`--runtime auto|apple|docker` (`auto`: the Apple `container` CLI on macOS, `docker` — or `podman` via
`PATROL_DOCKER_CLI` — on Linux). It joins the base network `patrol`, where the deploy's PostgreSQL runs, and the
loopback database URL the deploy provisions is rewritten for the container (docker by container name, the Apple
engine by the address it reports): the stack never starts a database, and nothing inside a container tries to
reach the host at its own `127.0.0.1`. Inside, the service binds `0.0.0.0`; only the publish stays loopback.

`deploy.sh remove contextpatrol --purge --confirm` runs the declared `lifecycle.purge` (`bun run stack purge`):
it removes the container, the images carrying this stack's mark and the module's directory under
`~/.patrol/contextpatrol` — and nothing else. The repository mirrors are the operator's own: purge never
touches them, and a container made by somebody else under the stack's name is refused, not removed.

The database URL comes from `PATROL_CONTEXTPATROL_DATABASE_URL` in the secrets file. Verify `/health`, then enable the integration for
the intended repositories in the bridge config and run `patrol doctor`. Subsequent changes go through the
Patrol deploy flow. See the [Patrol deploy guide](https://github.com/patrolworks/patrol/blob/main/docs/deploy.md).
