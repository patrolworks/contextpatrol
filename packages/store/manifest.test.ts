import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("the module manifest declares PostgreSQL and its database secret", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../patrol.module.json", import.meta.url), "utf8"));
  expect(manifest.database).toBe("postgres");
  expect(manifest.secrets).toContain("DATABASE_URL");
});
