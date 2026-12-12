import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withSnapshot } from "@contextpatrol/mirror-git/snapshot";
import example from "../../contract/contextpatrol/example.json" with { type: "json" };
import { contextRequest, contextResponse, renderContext } from "../../contract/contextpatrol/protocol.ts";
import { openContext } from "./context.ts";
import { openDocumentation } from "./documentation.ts";
import { contextHttp } from "./http.ts";

function git(cwd: string, ...argv: string[]) {
  const result = Bun.spawnSync(["git", ...argv], { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

test("analyzes the exact detached commit and shares concurrent tasks", async () => {
  const directory = mkdtempSync(join(tmpdir(), "context-mirror-"));
  try {
    git(directory, "init", "-q");
    writeFileSync(join(directory, ".gitattributes"), "database.ts export-ignore\n");
    writeFileSync(join(directory, "database.ts"), "export const cache = 'original';\n");
    writeFileSync(join(directory, "app.ts"), "import { cache } from './database';\nconsole.log(cache);\n");
    const commit = () =>
      git(directory, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qam", "snapshot");
    git(directory, "add", ".");
    commit();
    const commitSha = git(directory, "rev-parse", "HEAD");
    writeFileSync(join(directory, "database.ts"), "export const cache = 'latest';\n");
    commit();
    git(directory, "clone", "-q", "--bare", ".", "example__project.git");
    let snapshots = 0;
    const get = openContext(directory, new Set(["example/project"]), (mirror, sha, use) => {
      snapshots++;
      return withSnapshot(mirror, sha, use);
    });
    const request = contextRequest.parse({
      ...example.request,
      commitSha,
      task: "cache",
    });
    const [first, second] = await Promise.all([get(request), get({ ...request, task: "app" })]);
    expect(first.commitSha).toBe(commitSha);
    expect(first.files.find((file) => file.path === "database.ts")?.excerpt).toContain("original");
    expect(first.imports).toContainEqual({ from: "app.ts", to: "database.ts" });
    expect(second.files[0]?.path).toBe("app.ts");
    const limited = await get({ ...request, maxBytes: 1024 });
    expect(Buffer.byteLength(renderContext(limited))).toBeLessThanOrEqual(1024);
    expect(snapshots).toBe(2);
    await expect(get({ ...request, repository: "example/unknown" })).rejects.toThrow();
    await expect(get({ ...request, commitSha: "0".repeat(40) })).rejects.toThrow();
    expect(snapshots).toBe(3);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("authenticated stateless MCP declares and serves the shared contract", async () => {
  const token = crypto.randomUUID();
  const handler = contextHttp(token, {
    codebase: async (request) => {
      expect(request).toEqual(contextRequest.parse(example.request));
      return contextResponse.parse(example.response);
    },
    documentation: openDocumentation(null),
    read: { handle: async () => new Response(null, { status: 404 }) },
  });
  const origin = "http://localhost";
  const post = (method: string, params: object, authorization = "") =>
    handler(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
  expect((await handler(new Request(`${origin}/health`))).ok).toBe(true);
  expect((await post("tools/list", {})).status).toBe(401);
  const auth = `Bearer ${token}`;
  const listed = await (await post("tools/list", {}, auth)).json();
  expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["get_codebase", "get_documentation"]);
  const called = await (await post("tools/call", { name: "get_codebase", arguments: example.request }, auth)).json();
  expect(called.result.structuredContent).toEqual(example.response);
  const docs = await (
    await post("tools/call", { name: "get_documentation", arguments: example.documentationRequest }, auth)
  ).json();
  expect(docs.result.isError).toBe(true);
  expect(docs.result.content).toEqual([{ type: "text", text: "Documentation is not configured" }]);
});

test("analyzes source despite a large excluded binary", async () => {
  const directory = mkdtempSync(join(tmpdir(), "context-oversized-"));
  try {
    git(directory, "init", "-q");
    writeFileSync(join(directory, "large.bin"), Buffer.alloc(17 * 1024 * 1024, 1));
    writeFileSync(join(directory, "app.ts"), "export const answer = 42;\n");
    git(directory, "add", ".");
    git(directory, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "large");
    const sha = git(directory, "rev-parse", "HEAD");
    git(directory, "clone", "-q", "--bare", ".", "example__project.git");
    await withSnapshot(join(directory, "example__project.git"), sha, async (root, truncated) => {
      expect(truncated).toBe(true);
      expect(await Bun.file(join(root, "app.ts")).text()).toContain("answer");
      expect(await Bun.file(join(root, "large.bin")).exists()).toBe(false);
    });
    const get = openContext(directory, new Set(["example/project"]));
    const result = await get(contextRequest.parse({ ...example.request, commitSha: sha, task: "answer" }));
    expect(result.files.some((file) => file.path === "app.ts")).toBe(true);
    expect(result.truncated).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

const FIXTURES = join(import.meta.dir, "fixtures");

/** A bare mirror the service can open, and the commit it points at. */
function repository(files: Record<string, string>, mirror: string) {
  const source = mkdtempSync(join(tmpdir(), "context-source-"));
  const mirrors = mkdtempSync(join(tmpdir(), "context-mirrors-"));
  const cleanup = () => {
    rmSync(source, { recursive: true, force: true });
    rmSync(mirrors, { recursive: true, force: true });
  };
  try {
    git(source, "init", "-q");
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      writeFileSync(join(source, path), content);
    }
    git(source, "add", ".");
    git(
      source,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "snapshot",
    );
    const commitSha = git(source, "rev-parse", "HEAD");
    git(source, "clone", "-q", "--bare", ".", join(mirrors, `${mirror}.git`));
    return { mirrors, commitSha, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function fixture(stack: string): Promise<Record<string, string>> {
  const root = join(FIXTURES, stack);
  const files: Record<string, string> = {};
  for (const path of new Bun.Glob("**/*").scanSync(root)) files[path] = await Bun.file(join(root, path)).text();
  return files;
}

const base = (mirror: string, commitSha: string) => ({
  repository: mirror.replace("__", "/"),
  commitSha,
  task: "entry point",
  maxBytes: 12000,
});

test("get_codebase passes the requested profile to the selection", async () => {
  const repo = repository(
    {
      "app.ts": "export const value = 1;\n",
      "app.test.ts": 'import { value } from "./app";\ncheck(value);\n',
    },
    "example__profile",
  );
  try {
    const get = openContext(repo.mirrors, new Set(["example/profile"]));
    const request = base("example__profile", repo.commitSha);
    const implementation = await get({
      ...request,
      profile: "implementation",
    });
    const review = await get({ ...request, profile: "review" });
    expect(implementation.files[0]?.path).toBe("app.ts");
    expect(review.files[0]?.path).toBe("app.test.ts");
  } finally {
    repo.cleanup();
  }
});

test("both profiles analyze the same sha", async () => {
  const repo = repository({ "src/app.ts": "export const value = 1;\n" }, "example__shared");
  try {
    let snapshots = 0;
    const get = openContext(repo.mirrors, new Set(["example/shared"]), (mirror, sha, use) => {
      snapshots++;
      return withSnapshot(mirror, sha, use);
    });
    const request = base("example__shared", repo.commitSha);
    await get({ ...request, profile: "implementation" });
    await get({ ...request, profile: "review" });
    expect(snapshots).toBe(2);
  } finally {
    repo.cleanup();
  }
});

test("review profile with no seed answers an empty list with a diagnostic", async () => {
  const repo = repository({}, "example__empty");
  try {
    const get = openContext(repo.mirrors, new Set(["example/empty"]));
    const response = await get({
      ...base("example__empty", repo.commitSha),
      profile: "review",
    });
    expect(response.files).toEqual([]);
    expect(response.imports).toEqual([]);
    expect(response.coverage).toEqual({ graph: [], lexical: [] });
    // The contract response has no diagnostics field: the library's diagnostic stays internal and the answer is
    // still a valid, empty one — never a throw.
    expect(contextResponse.parse(response)).toBeTruthy();
  } finally {
    repo.cleanup();
  }
});

test("mirror of acme/app.web is acme__app.web.git", async () => {
  const repo = repository({ "index.ts": "export const value = 1;\n" }, "acme__app.web");
  try {
    const get = openContext(repo.mirrors, new Set(["acme/app.web"]));
    const response = await get({
      ...base("acme__app.web", repo.commitSha),
      profile: "implementation",
    });
    expect(response.commitSha).toBe(repo.commitSha);
    expect(response.files.length).toBeGreaterThan(0);
  } finally {
    repo.cleanup();
  }
});

test("coverage lists graph and lexical languages of the analyzed files", async () => {
  const repo = repository(
    {
      "a.py": "from b import value\n",
      "b.ts": "export const value = 1;\n",
      "C.java": "class C {}\n",
    },
    "example__coverage",
  );
  try {
    const get = openContext(repo.mirrors, new Set(["example/coverage"]));
    const response = await get({
      ...base("example__coverage", repo.commitSha),
      profile: "implementation",
    });
    expect(response.coverage).toEqual({
      graph: ["python", "typescript"],
      lexical: ["java"],
    });
  } finally {
    repo.cleanup();
  }
});

test("review profile on a java-only repository answers lexical coverage, not an invented impact", async () => {
  const repo = repository(await fixture("java"), "example__java");
  try {
    const get = openContext(repo.mirrors, new Set(["example/java"]));
    const response = await get({
      ...base("example__java", repo.commitSha),
      profile: "review",
    });
    expect(response.coverage).toEqual({ graph: [], lexical: ["java"] });
    expect(response.files.length).toBeGreaterThan(0);
    expect(response.imports).toEqual([]);
  } finally {
    repo.cleanup();
  }
});

test("python, go and rust fixtures produce import edges like typescript does", async () => {
  for (const [stack, from, to] of [
    ["python", "main.py", "lib.py"],
    ["go", "main.go", "lib/lib.go"],
    ["rust", "main.rs", "lib.rs"],
  ] as const) {
    const repo = repository(await fixture(stack), `example__${stack}`);
    try {
      const get = openContext(repo.mirrors, new Set([`example/${stack}`]));
      const response = await get({
        ...base(`example__${stack}`, repo.commitSha),
        profile: "implementation",
      });
      expect(response.imports).toContainEqual({ from, to });
      expect(response.coverage.graph).toContain(stack);
    } finally {
      repo.cleanup();
    }
  }
});

test("a request without profile is refused", () => {
  const { profile: _profile, ...without } = example.request;
  expect(() => contextRequest.parse(without)).toThrow();
});
