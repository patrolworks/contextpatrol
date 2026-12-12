import { readFileSync } from "node:fs";
import { SQL } from "bun";
import { migrate } from "../../contract/database/migrate.ts";

const migration = readFileSync(new URL("./0001_init.sql", import.meta.url), "utf8");

export { migration };

export type Counts = { files: number; imports: number; cycles: number };
export type Snapshot = Counts & {
  repository: string;
  sha: string;
  committedAt: string;
  analyzerVersion: string;
  signals: string[];
  documents: { path: string; kind: string; bytes: number }[];
};

export async function openStore(url: string) {
  let sql: SQL;
  try {
    sql = new SQL(url);
  } catch {
    throw new Error("Database initialization failed");
  }
  try {
    await migrate(sql, [{ version: 1, sql: migration }]);
  } catch {
    await sql.end();
    throw new Error("Database initialization failed");
  }
  return {
    async close() {
      await sql.end();
    },
    async ping() {
      await sql`select 1`;
    },
    async saveSnapshot(item: Snapshot) {
      await sql.begin(async (tx) => {
        const rows =
          await tx`insert into snapshots (repository, sha, committed_at, analyzer_version, files, imports, cycles, signals)
          values (${item.repository}, ${item.sha}, ${item.committedAt}, ${item.analyzerVersion}, ${item.files}, ${item.imports}, ${item.cycles}, ${item.signals}::jsonb)
          on conflict (repository, sha, analyzer_version) do nothing returning id`;
        if (rows[0])
          for (const doc of item.documents) {
            await tx`insert into documents (snapshot_id, path, kind, bytes) values (${rows[0].id}, ${doc.path}, ${doc.kind}, ${doc.bytes}) on conflict (snapshot_id, path) do nothing`;
          }
      });
    },
    async findSnapshot(repository: string, sha: string, version: string): Promise<Snapshot | null> {
      const rows =
        await sql`select * from snapshots where repository = ${repository} and sha = ${sha} and analyzer_version = ${version}`;
      const row = rows[0];
      if (!row) return null;
      const documents = await sql`select path, kind, bytes from documents where snapshot_id = ${row.id} order by path`;
      return {
        repository,
        sha,
        analyzerVersion: version,
        committedAt: new Date(row.committed_at).toISOString(),
        files: row.files,
        imports: row.imports,
        cycles: row.cycles,
        signals: row.signals,
        documents: documents.map((d: { path: string; kind: string; bytes: number }) => ({
          path: d.path,
          kind: d.kind,
          bytes: d.bytes,
        })),
      };
    },
    async listCounts(repository: string, shas: string[], version: string): Promise<Map<string, Counts>> {
      if (!shas.length) return new Map();
      const rows =
        await sql`select sha, files, imports, cycles from snapshots where repository = ${repository} and analyzer_version = ${version} and sha in ${sql(shas)}`;
      return new Map(
        rows.map((row: { sha: string; files: number; imports: number; cycles: number }) => [
          row.sha,
          { files: row.files, imports: row.imports, cycles: row.cycles },
        ]),
      );
    },
  };
}
export type Store = Awaited<ReturnType<typeof openStore>>;
