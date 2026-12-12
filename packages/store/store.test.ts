import { expect, test } from "bun:test";
import { checkConvention } from "../../contract/database/convention.ts";
import { testDatabase } from "../../contract/database/testing.ts";
import { migration, openStore } from "./store.ts";

test("stores only metadata, deduplicates races, and isolates analyzer versions", async () => {
  expect(checkConvention(migration)).toEqual([]);
  const db = await testDatabase();
  const store = await openStore(db.url);
  const item = {
    repository: "owner/repo",
    sha: "a".repeat(40),
    committedAt: "2026-01-01T00:00:00Z",
    analyzerVersion: "1",
    files: 1,
    imports: 2,
    cycles: 0,
    signals: ["signal"],
    documents: [
      {
        path: "src/a.ts",
        kind: "custom",
        bytes: 123,
        content: "document-content-marker",
      },
    ],
  };
  try {
    await Promise.all([store.saveSnapshot(item), store.saveSnapshot(item)]);
    expect(await store.findSnapshot(item.repository, item.sha, "2")).toBeNull();
    expect((await store.findSnapshot(item.repository, item.sha, "1"))?.documents).toEqual([
      { path: "src/a.ts", kind: "custom", bytes: 123 },
    ]);
    expect((await store.listCounts(item.repository, [item.sha], "1")).get(item.sha)).toEqual({
      files: 1,
      imports: 2,
      cycles: 0,
    });
    expect(await db.sql`select count(*)::int as count from snapshots`).toEqual([{ count: 1 }]);
    expect(await db.sql`select count(*)::int as count from documents`).toEqual([{ count: 1 }]);
    const columns =
      await db.sql`select column_name from information_schema.columns where table_name in ('snapshots', 'documents')`;
    const saved =
      await db.sql`select row_to_json(snapshots)::text as value from snapshots union all select row_to_json(documents)::text as value from documents`;
    expect(JSON.stringify(saved)).not.toContain("document-content-marker");
    expect(columns.some((row: { column_name: string }) => /content|secret/i.test(row.column_name))).toBe(false);
  } finally {
    await store.close();
    await db.drop();
  }
});
