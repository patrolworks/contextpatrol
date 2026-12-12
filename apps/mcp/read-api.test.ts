import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSnapshot } from "@contextpatrol/mirror-git/snapshot";
import { openStore } from "@contextpatrol/store";
import readApiExample from "../../contract/contextpatrol/read-api.example.json" with { type: "json" };
import { testDatabase } from "../../contract/database/testing.ts";
import { openAnalysis } from "./context.ts";
import { openDocumentation } from "./documentation.ts";
import { contextHttp } from "./http.ts";
import { openReadApi } from "./read-api.ts";

const MAIN = "export const x=1";
const EXTRA = 'import { x } from "./main";\n';

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      ...env,
    },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function commit(cwd: string, message: string, at: string): string {
  git(cwd, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", message], {
    GIT_AUTHOR_DATE: at,
    GIT_COMMITTER_DATE: at,
  });
  return git(cwd, ["rev-parse", "HEAD"]);
}

const root = mkdtempSync(join(tmpdir(), "context-read-"));
const work = join(root, "work");
mkdirSync(join(work, "src"), { recursive: true });
git(work, ["init", "-q"]);
writeFileSync(join(work, "src/main.ts"), MAIN);
git(work, ["add", "."]);
const parent = commit(work, "first", "2026-01-01T00:00:00Z");
writeFileSync(join(work, "src/extra.ts"), EXTRA);
git(work, ["add", "."]);
const head = commit(work, "second", "2026-01-02T00:00:00Z");
git(work, ["clone", "-q", "--bare", ".", join(root, "example__project.git")]);

const big = join(root, "big");
mkdirSync(big);
git(big, ["init", "-q"]);
writeFileSync(join(big, "big.txt"), "y".repeat(300_000));
git(big, ["add", "."]);
const bigHead = commit(big, "big", "2026-01-03T00:00:00Z");
git(big, ["clone", "-q", "--bare", ".", join(root, "example__big.git")]);

const database = await testDatabase();
const store = await openStore(database.url);
const token = crypto.randomUUID();
const allowed = new Set(["example/project"]);
const handler = contextHttp(token, {
  codebase: async () => {
    throw new Error("unused");
  },
  documentation: openDocumentation(null),
  read: openReadApi(root, allowed, openAnalysis(root, allowed, store), store),
});
const other = contextHttp(token, {
  codebase: async () => {
    throw new Error("unused");
  },
  documentation: openDocumentation(null),
  read: openReadApi(root, new Set(["example/big"]), openAnalysis(root, new Set(["example/big"]), store), store),
});

const get = (path: string, authorization: string | null = `Bearer ${token}`) =>
  handler(
    new Request(`http://context.local${path}`, {
      headers: authorization === null ? {} : { authorization },
    }),
  );
const getOther = (path: string) =>
  other(
    new Request(`http://context.local${path}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );

test("the read API keeps one Bearer, the health check and the MCP route", async () => {
  expect((await handler(new Request("http://context.local/health"))).status).toBe(200);
  const unauthorized = await get("/v1/repositories", null);
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get("www-authenticate")).toBe("Bearer");
  expect((await get("/v1/repositories", "Bearer wrong")).status).toBe(401);
  expect((await handler(new Request("http://context.local/nothing"))).status).toBe(404);
  const posted = await handler(
    new Request(`http://context.local/v1/repositories/example/project/snapshots/${head}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  expect(posted.status).toBe(405);
  expect(posted.headers.get("allow")).toBe("GET");
});

test("repositories list only the allowlist with their snapshot counts", async () => {
  const response = await get("/v1/repositories");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    repositories: [
      {
        repo: "example/project",
        snapshots: 2,
        latest: { sha: head, at: "2026-01-02T00:00:00Z" },
      },
    ],
  });
  for (const path of [
    "/v1/repositories/example/other/snapshots",
    `/v1/repositories/example/other/snapshots/${head}`,
    `/v1/repositories/example/other/snapshots/${head}/documents?path=src/main.ts`,
  ]) {
    const denied = await get(path);
    expect([path, denied.status]).toEqual([path, 404]);
    expect(await denied.json()).toMatchObject({
      error: { code: "repository_not_found" },
    });
  }
  // An encoded slash never collapses the owner and the name into the allowed repository.
  expect((await get("/v1/repositories/example%2Fproject/snapshots")).status).toBe(404);
  expect((await get(`/v1/repositories/example%2Fproject/snapshots/${head}`)).status).toBe(404);
});

test("snapshots page through an opaque cursor with the analyzer counts", async () => {
  const first = await (await get("/v1/repositories/example/project/snapshots?limit=1")).json();
  expect(first).toEqual({
    snapshots: [{ sha: head, at: "2026-01-02T00:00:00Z", files: 2, imports: 1, cycles: 0 }],
    next: expect.any(String),
  });
  const older = await (await get(`/v1/repositories/example/project/snapshots?limit=1&cursor=${first.next}`)).json();
  expect(older).toEqual({
    snapshots: [{ sha: parent, at: "2026-01-01T00:00:00Z", files: 1, imports: 0, cycles: 0 }],
    next: null,
  });
  for (const limit of ["0", "101", "seven"]) {
    expect((await get(`/v1/repositories/example/project/snapshots?limit=${limit}`)).status).toBe(400);
  }
  expect((await get("/v1/repositories/example/project/snapshots?cursor=not-a-cursor")).status).toBe(400);
});

test("a snapshot states its summary and its eligible documents", async () => {
  const response = await get(`/v1/repositories/example/project/snapshots/${head}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    sha: head,
    at: "2026-01-02T00:00:00Z",
    summary: { files: 2, imports: 1, cycles: 0, signals: ["typescript"] },
    documents: [
      { path: "src/extra.ts", kind: "typescript", bytes: Buffer.byteLength(EXTRA) },
      { path: "src/main.ts", kind: "typescript", bytes: Buffer.byteLength(MAIN) },
    ],
  });
  expect((await get(`/v1/repositories/example/project/snapshots/${"0".repeat(40)}`)).status).toBe(404);
  expect((await get("/v1/repositories/example/project/snapshots/abc")).status).toBe(404);
});

test("a document is plain text and never escapes the snapshot", async () => {
  const path = `/v1/repositories/example/project/snapshots/${head}/documents`;
  const response = await get(`${path}?path=src/main.ts`);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await response.text()).toBe(MAIN);
  for (const unsafe of ["..%2Fsecret", "src%2F..%2F..%2Fetc%2Fpasswd", "%2Fetc%2Fpasswd", "src%5Cmain.ts"]) {
    expect([unsafe, (await get(`${path}?path=${unsafe}`)).status]).toEqual([unsafe, 400]);
  }
  expect((await get(path)).status).toBe(400);
  expect((await get(`${path}?path=missing.ts`)).status).toBe(404);
  expect((await get(`${path}?path=.env`)).status).toBe(404);
  expect((await get(`/v1/repositories/example/project/snapshots/abc/documents?path=${MAIN}`)).status).toBe(404);
});

test("a document above the byte limit is refused without loading it", async () => {
  const response = await getOther(`/v1/repositories/example/big/snapshots/${bigHead}/documents?path=big.txt`);
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({
    error: { code: "document_too_large" },
  });
});

test("errors carry no credential and no local path", async () => {
  const response = await get(`/v1/repositories/example/project/snapshots/${"0".repeat(40)}`);
  const text = await response.text();
  expect(text).not.toContain(token);
  expect(text).not.toContain(root);
});

afterAll(async () => {
  rmSync(root, { recursive: true, force: true });
  await store.close();
  await database.drop();
});

test("the responses match the read API contract fixture", async () => {
  const contractRoot = mkdtempSync(join(tmpdir(), "context-read-fixture-"));
  try {
    const checked = join(contractRoot, "work");
    mkdirSync(join(checked, "src"), { recursive: true });
    git(checked, ["init", "-q"]);
    writeFileSync(join(checked, "src/main.ts"), MAIN);
    git(checked, ["add", "."]);
    const sha = commit(checked, "fixture", "2026-01-01T00:00:00Z");
    git(checked, ["clone", "-q", "--bare", ".", join(contractRoot, "example__project.git")]);
    const repositories = new Set(["example/project"]);
    const contractToken = crypto.randomUUID();
    const fixture = contextHttp(contractToken, {
      codebase: async () => {
        throw new Error("unused");
      },
      documentation: openDocumentation(null),
      read: openReadApi(contractRoot, repositories, openAnalysis(contractRoot, repositories, store), store),
    });
    const call = async (path: string) =>
      fixture(
        new Request(`http://context.local${path}`, {
          headers: { authorization: `Bearer ${contractToken}` },
        }),
      );
    const expected = (value: unknown) =>
      JSON.parse(JSON.stringify(value).replaceAll("0123456789012345678901234567890123456789", sha));
    const base = "/v1/repositories/example/project/snapshots";
    expect(await (await call("/v1/repositories")).json()).toEqual(expected(readApiExample.repositories));
    expect(await (await call(base)).json()).toEqual(expected(readApiExample.snapshots));
    expect(await (await call(`${base}/${sha}`)).json()).toEqual(expected(readApiExample.snapshot));
    const document = await call(`${base}/${sha}/documents?path=src/main.ts`);
    expect(document.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const listed = readApiExample.snapshot.documents[0];
    if (listed === undefined) throw new Error("the fixture lists one document");
    expect(Buffer.byteLength(await document.text())).toBe(listed.bytes);
  } finally {
    rmSync(contractRoot, { recursive: true, force: true });
  }
});

test("database survives a new reader and denied repositories never access it", async () => {
  const database = await testDatabase();
  const store = await openStore(database.url);
  let analyses = 0;
  const snapshot: typeof withSnapshot = (mirror, sha, use) => {
    analyses++;
    return withSnapshot(mirror, sha, use);
  };
  const make = () => openReadApi(root, allowed, openAnalysis(root, allowed, store, snapshot), store);
  const read = (api: ReturnType<typeof make>, repo = "project") =>
    api.handle(new Request(`http://context.local/v1/repositories/example/${repo}/snapshots`));
  try {
    expect((await read(make())).status).toBe(200);
    const first = analyses;
    expect(first).toBe(2);
    expect((await read(make())).status).toBe(200);
    expect(analyses).toBe(first);
    await store.close();
    expect((await read(make(), "denied")).status).toBe(404);
  } finally {
    await store.close();
    await database.drop();
  }
});

test("liveness is independent of database readiness and errors hide the database URL", async () => {
  const handler = contextHttp(token, {
    codebase: async () => {
      throw new Error("unused");
    },
    documentation: openDocumentation(null),
    read: { handle: async () => new Response() },
    ready: async () => {
      throw new Error("secret-database-url");
    },
  });
  expect((await handler(new Request("http://context.local/health/live"))).status).toBe(200);
  const response = await handler(new Request("http://context.local/health"));
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain("secret-database-url");
});
