create table snapshots (
  id bigint generated always as identity primary key,
  repository text not null,
  sha text not null check (sha ~ '^[0-9a-f]{40}$'),
  committed_at timestamptz not null,
  analyzer_version text not null,
  files integer not null,
  imports integer not null,
  cycles integer not null,
  signals jsonb not null,
  analyzed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  constraint snapshots_repository_sha_analyzer_version_key unique (repository, sha, analyzer_version)
);
create table documents (
  id bigint generated always as identity primary key,
  snapshot_id bigint not null references snapshots(id),
  path text not null,
  kind text not null,
  bytes integer not null,
  created_at timestamptz not null default now(),
  constraint documents_snapshot_id_path_key unique (snapshot_id, path)
);
