# 0001. Snapshot summaries live in the family's shared PostgreSQL

**Status:** accepted, 2026-12-07.

**Context.** The family decided on one shared PostgreSQL 17 instance, one database per module. ContextPatrol
already kept analysis state nowhere: mirrors answer document reads, and the analyzer is deterministic. What still
needs persistence is the summary of each analyzed snapshot (files, imports, cycles, signals) so the shell can list
repositories, snapshots and commits without re-analyzing.

**Decision.** `packages/store` keeps those summaries in PostgreSQL through the shared database convention: one
numbered migration `0001_init.sql`, no ORM, the URL from `PATROL_CONTEXTPATROL_DATABASE_URL`. Document contents and
credentials are never stored; a snapshot's documents always come from the Git mirror.

**Consequences.** The service needs the shared instance up before it starts, and the read API answers from the
database while the MCP tools stay file-only. Backups belong to the base install, not to this module.
