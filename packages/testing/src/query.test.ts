import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { canonicalJson, digest, PROFILES, parseQuery, type QueryResponse, query } from "@contextpatrol/core";
import { LIMITS } from "@contextpatrol/core/contracts";
import { finalize } from "@contextpatrol/core/selection";
import { Diagnostics, loadSource, redact } from "@contextpatrol/core/source";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop();
});
const cleanup = (stop: () => Promise<void> | void) => {
  cleanups.push(stop);
};

async function fixture(files: Record<string, string | Buffer>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "contextpatrol-test-"));
  cleanup(() => rm(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), text);
  }
  return root;
}
const request = (root: string) => ({
  protocolVersion: "1.0" as const,
  root,
  task: "repair validation",
  budget: { maxFiles: 100, maxBytes: 64000, maxDepth: 10 },
});
function assertResponse(report: QueryResponse, maxBytes = 64000): void {
  expect(Object.keys(report).sort()).toEqual(
    ["protocolVersion", "profile", "snapshot", "signals", "files", "graph", "diagnostics", "stats", "digest"].sort(),
  );
  expect(report.protocolVersion).toBe("1.0");
  expect(report.snapshot).toMatch(/^[a-f0-9]{64}$/);
  expect(report.digest).toMatch(/^[a-f0-9]{64}$/);
  const { digest: actual, ...payload } = report;
  expect(actual).toBe(createHash("sha256").update(canonicalJson(payload)).digest("hex"));
  expect(Buffer.byteLength(canonicalJson(report)) + 1 <= maxBytes).toBeTruthy();
  expect(report.stats.selectedFiles).toBe(report.files.length);
  expect(report.graph.nodes).toEqual(report.files.map((file) => file.path).sort());
  for (const edge of report.graph.edges) {
    expect(Object.keys(edge).sort()).toEqual(["from", "kind", "to"]);
    expect(edge.kind).toBe("imports");
    expect(report.graph.nodes.includes(edge.from) && report.graph.nodes.includes(edge.to)).toBeTruthy();
  }
  for (const cycle of report.graph.cycles) {
    expect(cycle[0]).toBe(cycle.at(-1));
    for (let i = 1; i < cycle.length; i++)
      expect(report.graph.edges.some((edge) => edge.from === cycle[i - 1] && edge.to === cycle[i])).toBeTruthy();
  }
  for (const file of report.graph.impacted) expect(report.graph.nodes.includes(file)).toBeTruthy();
}

test("closed 1.0 request, defaults, exact limits, and path attacks", () => {
  const good = { protocolVersion: "1.0", root: process.cwd(), task: "test" };
  expect(parseQuery(good).budget).toEqual({
    maxFiles: 30,
    maxBytes: 24000,
    maxDepth: 2,
  });
  expect(parseQuery(good).profile).toBe("overview");
  for (const input of [
    null,
    [],
    {},
    { ...good, protocolVersion: "1.1" },
    { ...good, protocolVersion: 2 },
    { ...good, schemaVersion: 1 },
    { ...good, root: "." },
    { ...good, task: " " },
    { ...good, task: "x".repeat(8193) },
    { ...good, profile: null },
    { ...good, paths: null },
    { ...good, profile: "build-work" },
    { ...good, budget: { maxOutputBytes: 2048 } },
  ])
    expect(() => parseQuery(input)).toThrow();
  for (const bad of [
    "../a.ts",
    "a/../b.ts",
    "/tmp/a.ts",
    "C:/a.ts",
    "C:foo",
    "\\\\server\\a",
    "a\\b.ts",
    "a//b.ts",
    "./a.ts",
    "a/",
    "a\0.ts",
    "*.ts",
    "src/[a].ts",
  ])
    expect(() => parseQuery({ ...good, paths: [bad] })).toThrow();
  for (const [key, values] of Object.entries({
    maxFiles: [0, -1, 501, 1.5, "2"],
    maxBytes: [0, 1023, 1048577, NaN],
    maxDepth: [-1, 21, 0.5, null],
  }))
    for (const value of values) expect(() => parseQuery({ ...good, budget: { [key]: value } })).toThrow();
  expect(
    parseQuery({
      ...good,
      paths: ["b.ts", "a.ts", "b.ts"],
      budget: { maxBytes: 1024, maxDepth: 0, maxFiles: 1 },
    }).paths,
  ).toEqual(["a.ts", "b.ts"]);
});

test("real JS/TS imports, reexports, dynamic literals, impact and cycles", async () => {
  const root = await fixture({
    "src/a.ts": 'import { b } from "./b.js"; export const validation = b;\n',
    "src/b.ts": 'export { validation as b } from "./a";\n',
    "src/c.js": 'const a = require("./a"); import("./nested");\n',
    "src/d.mts": 'import c = require("./c.js"); export * from "./a.js";\n',
    "src/nested/index.ts": "export const nested = 1;\n",
    "src/noise.ts": '// import "./a"\nconst text = `require("./a")`; import(missing);\n',
    "unrelated.ts": "export const other = 1;\n",
  });
  const report = await query({ ...request(root), paths: ["src/a.ts"] });
  assertResponse(report);
  expect(report.graph.edges).toEqual([
    { from: "src/a.ts", to: "src/b.ts", kind: "imports" },
    { from: "src/b.ts", to: "src/a.ts", kind: "imports" },
    { from: "src/c.js", to: "src/a.ts", kind: "imports" },
    { from: "src/c.js", to: "src/nested/index.ts", kind: "imports" },
    { from: "src/d.mts", to: "src/a.ts", kind: "imports" },
    { from: "src/d.mts", to: "src/c.js", kind: "imports" },
  ]);
  expect(report.graph.impacted).toEqual(["src/b.ts", "src/c.js", "src/d.mts"]);
  expect(report.graph.cycles).toEqual([["src/a.ts", "src/b.ts", "src/a.ts"]]);
  expect(
    report.files.some((file) => file.path === "unrelated.ts"),
    "seed paths are not filters",
  ).toBeTruthy();
  expect(report.files[0]?.reasons.includes("explicit seed")).toBeTruthy();
  expect(report.diagnostics.some((text) => text.includes("Nonliteral"))).toBeTruthy();
  expect(
    report.files
      .find((file) => file.path === "src/c.js")
      ?.reasons.some((text) => text.includes("literal import at line")),
  ).toBeTruthy();
});

test("Python aliases, multiline from imports, packages, src layout, relative imports and cycles", async () => {
  const root = await fixture({
    "pkg/__init__.py": "from . import a\n",
    "pkg/a.py": "from .b import (\n validation as validate,\n)\n",
    "pkg/b.py": "from . import a\nvalidation = 1\n",
    "main.py": "import pkg.a as module, pkg.b\nfrom pkg import a as aliased\nfrom service import execute\n",
    "src/service.py": "from pkg.a import validate\n",
    "noise.py": '# import pkg.a\ntext = "from pkg.b import validation"\n',
    "pkg/sub/consumer.py": "from ..a import validation\nfrom ....escape import bad\n",
  });
  const report = await query({ ...request(root), paths: ["pkg/b.py"] });
  assertResponse(report);
  expect(report.graph.edges.some((edge) => edge.from === "pkg/a.py" && edge.to === "pkg/b.py")).toBeTruthy();
  expect(report.graph.edges.some((edge) => edge.from === "pkg/b.py" && edge.to === "pkg/a.py")).toBeTruthy();
  expect(report.graph.edges.some((edge) => edge.from === "main.py" && edge.to === "src/service.py")).toBeTruthy();
  expect(report.graph.edges.some((edge) => edge.from === "main.py" && edge.to === "pkg/__init__.py")).toBeTruthy();
  expect(report.graph.edges.some((edge) => edge.from === "pkg/sub/consumer.py" && edge.to === "pkg/a.py")).toBeTruthy();
  expect(!report.graph.edges.some((edge) => edge.from === "noise.py")).toBeTruthy();
  expect(report.graph.impacted.includes("src/service.py")).toBeTruthy();
  expect(report.graph.impacted.includes("pkg/sub/consumer.py")).toBeTruthy();
  expect(report.graph.cycles.length > 0).toBeTruthy();
  expect(report.diagnostics.some((text) => text.includes("escape"))).toBeTruthy();
});

test("bounded transitive reverse impact and traversal diagnostics", async () => {
  const root = await fixture({
    "a.js": "export const a = 1",
    "b.js": 'import "./a"',
    "c.js": 'import "./b"',
    "d.js": 'import "./c"',
  });
  for (const depth of [0, 1, 2, 3]) {
    const report = await query({
      ...request(root),
      paths: ["a.js"],
      budget: { maxDepth: depth },
    });
    expect(report.graph.impacted).toEqual(["b.js", "c.js", "d.js"].slice(0, depth));
    if (depth < 3) expect(report.diagnostics.some((text) => text.includes("Reverse impact truncated"))).toBeTruthy();
  }
});

test("stack signals from dependencies, paths and Python content", async () => {
  const root = await fixture({
    "package.json": JSON.stringify({
      dependencies: { react: "*", next: "*", "@modelcontextprotocol/sdk": "*" },
      devDependencies: { typescript: "*" },
    }),
    "app/form.tsx": "export const Form = () => <form />",
    "pyproject.toml": '[project]\ndependencies = ["fastapi>=0.1", "mcp"]\n',
    "server.py": "from mcp.server.fastmcp import FastMCP\n",
    "next.config.js": "export default {}",
  });
  const report = await query(request(root));
  expect(report.signals).toEqual(["fastapi", "javascript", "mcp", "nextjs", "python", "react", "tsx", "typescript"]);
  expect(report.diagnostics.some((text) => text.includes("possible external import"))).toBeTruthy();
});

test("profiles vary priority and excerpt detail, lexical rank and deterministic ties", async () => {
  const root = await fixture({
    "README.md": "Project notes",
    "package.json": "{}",
    "src/index.ts": 'import "./central";',
    "src/central.ts": "export const validation = 1;\n".repeat(200),
    "test/validation.test.ts": 'import "../src/central";',
    "a.txt": "equal",
    "b.txt": "equal",
  });
  const reports = await Promise.all(PROFILES.map((profile) => query({ ...request(root), profile })));
  expect(reports[0]?.files[0]?.path).toBe("README.md");
  expect(reports[1]?.files[0]?.path).toBe("src/index.ts");
  expect(reports[2]?.files[0]?.path).toBe("src/central.ts");
  expect(reports[3]?.files[0]?.path).toBe("test/validation.test.ts");
  expect(reports[0]?.files.every((file) => file.excerpt === undefined)).toBeTruthy();
  expect(
    (reports[2]?.files.find((file) => file.path === "src/central.ts")?.excerpt?.length ?? 0) >
      (reports[1]?.files.find((file) => file.path === "src/central.ts")?.excerpt?.length ?? 0),
  ).toBeTruthy();
  for (const report of reports) {
    assertResponse(report);
    expect(
      report.files.findIndex((file) => file.path === "a.txt") < report.files.findIndex((file) => file.path === "b.txt"),
    ).toBeTruthy();
  }
});

test("whole-output budget includes digest and newline, stable ordering and content snapshot", async () => {
  const entries = Object.fromEntries(
    Array.from({ length: 40 }, (_, i) => [
      `file-${String(i).padStart(2, "0")}.ts`,
      `import "./file-${String((i + 1) % 40).padStart(2, "0")}";\n// ${"\u00e9\u4e2d".repeat(1000)}`,
    ]),
  );
  const root = await fixture(entries);
  const reordered = await fixture(Object.fromEntries(Object.entries(entries).reverse()));
  for (const maxBytes of [1024, 1025, 1500, 2048, 8192, 24000]) {
    const input = {
      ...request(root),
      profile: "implementation",
      paths: ["file-00.ts"],
      budget: { maxFiles: 12, maxBytes, maxDepth: 2 },
    };
    const report = await query(input);
    assertResponse(report, maxBytes);
    expect(report.files.length <= 12).toBeTruthy();
    expect(report.stats.truncated).toBe(true);
    expect(await query(input)).toEqual(report);
    expect(await query({ ...input, root: reordered })).toEqual(report);
  }
  const before = await query(request(root));
  await writeFile(path.join(root, "file-39.ts"), "export const changed = true;");
  const after = await query(request(root));
  expect(before.snapshot).not.toBe(after.snapshot);
  expect(before.digest).not.toBe(after.digest);
  expect(canonicalJson({ z: [{ b: 2, a: 1 }], "2": 2, "10": 10 })).toBe('{"10":10,"2":2,"z":[{"a":1,"b":2}]}');
  expect(digest({ b: 2, a: { d: 4, c: 3 } })).toBe(digest({ a: { c: 3, d: 4 }, b: 2 }));
});

test("secret files, external and internal symlinks, binary, oversized and nonregular input", async () => {
  const outside = await fixture({ "outside.ts": "EXTERNAL_SECRET" });
  const root = await fixture({
    ".env": "ENV_SECRET",
    ".env.local": "ENV_SECRET",
    "credentials.json": '"CREDENTIAL_SECRET"',
    "keys/key.ts": "KEY_SECRET",
    ".aws/config.json": "AWS_SECRET",
    id_ed25519: "SSH_SECRET",
    "private.pem": "PEM_SECRET",
    ".npmrc": "NPM_SECRET",
    "node_modules/dependency/index.js": "DEPENDENCY_SECRET",
    ".git/config": "GIT_SECRET",
    "binary.ts": Buffer.from([0, 1, 2]),
    "invalid.ts": Buffer.from([0xff, 0xfe]),
    "huge.ts": "x".repeat(LIMITS.maxFileBytes + 1),
    "normal.ts": 'const password = "DO_NOT_LEAK"; const token = "abc"; export const safe = true;',
    "safe.ts": 'import "./outside"; import "./linked/outside"; import "../escape"; export const safe = 1;',
  });
  await symlink(path.join(outside, "outside.ts"), path.join(root, "outside.ts"));
  await symlink(outside, path.join(root, "linked"));
  await symlink(path.join(root, "safe.ts"), path.join(root, "internal.ts"));
  const report = await query({
    ...request(root),
    profile: "implementation",
    paths: ["outside.ts", "linked/outside.ts", ".env", "missing.ts"],
  });
  assertResponse(report);
  expect(report.graph.nodes).toEqual(["normal.ts", "safe.ts"]);
  const serialized = canonicalJson(report);
  for (const secret of [
    "EXTERNAL_SECRET",
    "ENV_SECRET",
    "CREDENTIAL_SECRET",
    "KEY_SECRET",
    "AWS_SECRET",
    "DO_NOT_LEAK",
    "DEPENDENCY_SECRET",
  ])
    expect(!serialized.includes(secret), secret).toBeTruthy();
  expect(serialized.includes("[redacted]")).toBeTruthy();
  expect(report.diagnostics.some((text) => text.includes("Symlink"))).toBeTruthy();
  expect(report.diagnostics.some((text) => text.includes("Binary"))).toBeTruthy();
  expect(report.diagnostics.some((text) => text.includes("Oversized"))).toBeTruthy();
  expect(report.graph.edges.length).toBe(0);
  await expect(query(request(path.join(root, "safe.ts")))).rejects.toThrow();
});

test("Git working tree includes current untracked content without executing hooks or filters", async () => {
  const root = await fixture({
    "a.ts": "export const a = 1;",
    ".gitignore": "ignored.ts\n",
    "ignored.ts": "export const current = true;",
  });
  const init = spawnSync("git", ["init", "-q", root], { encoding: "utf8" });
  expect(init.status, init.stderr).toBe(0);
  await writeFile(
    path.join(root, ".git", "config"),
    '[core]\n repositoryformatversion = 0\n bare = false\n[core]\n fsmonitor = "touch SHOULD_NOT_EXIST"\n',
  );
  const before = await readdir(root);
  const contents = await readFile(path.join(root, "a.ts"));
  const report = await query(request(root));
  expect(await readdir(root)).toEqual(before);
  expect(await readFile(path.join(root, "a.ts"))).toEqual(contents);
  expect(report.files.some((file) => file.path === "ignored.ts")).toBeTruthy();
  expect(report.stats.scannedFiles).toBe(2);
});

test("analysis limits and diagnostic suppression remain bounded", async () => {
  const root = await fixture({
    "imports.ts": Array.from({ length: 400 }, (_, i) => `import "./missing-${i}";`).join("\n"),
    [`${"deep/".repeat(34)}file.ts`]: "export const unreachable = 1;",
  });
  const report = await query({ ...request(root), budget: { maxBytes: 1024 } });
  assertResponse(report, 1024);
  expect(report.stats.truncated).toBeTruthy();
  expect(report.diagnostics.some((text) => /truncat|limit/i.test(text))).toBeTruthy();
});

test("hard file and total-source-byte limits bound actual reads", async () => {
  const root = await fixture(
    Object.fromEntries(
      Array.from({ length: LIMITS.maxFiles + 1 }, (_, i) => [`file-${String(i).padStart(4, "0")}.txt`, "bounded"]),
    ),
  );
  const diagnostics = new Diagnostics();
  const source = loadSource(root, diagnostics);
  expect(source.files.length).toBe(LIMITS.maxFiles);
  expect(source.files.at(-1)?.path).toBe("file-1999.txt");
  expect(diagnostics.truncated).toBeTruthy();
  const large = await fixture(
    Object.fromEntries(
      Array.from({ length: 65 }, (_, i) => [`file-${String(i).padStart(2, "0")}.txt`, "x".repeat(LIMITS.maxFileBytes)]),
    ),
  );
  const bounded = loadSource(large, new Diagnostics());
  expect(bounded.files.length).toBe(64);
  expect(bounded.files.reduce((sum, file) => sum + Buffer.byteLength(file.content), 0)).toBe(LIMITS.maxSourceBytes);
});

test("dense graph output is bounded without per-edge whole-response serialization", {
  timeout: 10000,
}, () => {
  const nodes = Array.from({ length: 200 }, (_, i) => `file-${i}.ts`).sort();
  const edges: QueryResponse["graph"]["edges"] = nodes.flatMap((from) =>
    nodes.slice(0, 100).map((to) => ({ from, to, kind: "imports" as const })),
  );
  const report = finalize(
    {
      protocolVersion: "1.0",
      profile: "architecture",
      snapshot: "a".repeat(64),
      signals: ["typescript"],
      files: nodes.map((file) => ({
        path: file,
        language: "typescript",
        score: 1,
        reasons: ["test evidence"],
      })),
      graph: { nodes, edges, cycles: [], impacted: [] },
      diagnostics: [],
      stats: { scannedFiles: 200, selectedFiles: 200, truncated: false },
      digest: "",
    },
    1024,
  );
  assertResponse(report, 1024);
  expect(report.stats.truncated).toBeTruthy();
});

test("empty roots, unavailable seeds, zero-depth self-cycles and metadata-only hints", async () => {
  const empty = await fixture({});
  const report = await query({
    ...request(empty),
    paths: ["missing.ts"],
    budget: { maxBytes: 1024 },
  });
  assertResponse(report, 1024);
  expect(report.stats.scannedFiles).toBe(0);
  expect(report.files).toEqual([]);
  expect(report.diagnostics.some((text) => text.includes("Seed unavailable"))).toBeTruthy();
  const root = await fixture({
    "pyproject.toml": '[project]\ndependencies = ["mcp>=1", "fastapi"]',
    "self.ts": 'import "./self"',
  });
  const noDepth = await query({
    ...request(root),
    paths: ["self.ts"],
    budget: { maxDepth: 0 },
  });
  expect(noDepth.graph.cycles).toEqual([]);
  expect(noDepth.graph.impacted).toEqual([]);
  expect(
    noDepth.signals.includes("python") && noDepth.signals.includes("mcp") && noDepth.signals.includes("fastapi"),
  ).toBeTruthy();
  const depth = await query({ ...request(root), budget: { maxDepth: 1 } });
  expect(depth.graph.cycles).toEqual([["self.ts", "self.ts"]]);
});

test("excluded content cannot affect snapshot; accepted redacted content changes do", async () => {
  const root = await fixture({
    ".env": "SECRET=before",
    "a.ts": 'const password = "before"; export const a = 1;',
  });
  const before = await query({ ...request(root), profile: "implementation" });
  await writeFile(path.join(root, ".env"), "SECRET=after");
  expect(await query({ ...request(root), profile: "implementation" })).toEqual(before);
  await writeFile(path.join(root, "a.ts"), 'const password = "after"; export const a = 1;');
  const after = await query({ ...request(root), profile: "implementation" });
  expect(after.snapshot).not.toBe(before.snapshot);
  expect(after.files).toEqual(before.files);
});

test("tooling state and retained worktrees are excluded at every level", async () => {
  const metadataRoots = [".patrol/v1", "nested/.patrol/v1", ".tracepatrol/v1", "nested/.tracepatrol/v1"];
  const root = await fixture({
    "src/current.ts": "export const validation = true;",
    ...Object.fromEntries(
      metadataRoots.flatMap((directory) => [
        [`${directory}/state.json`, '{"status":"pending"}'],
        [`${directory}/workspaces/id/react.tsx`, 'import React from "react"; export const Form = () => <form />;'],
      ]),
    ),
  });
  const before = await query(request(root));
  assertResponse(before);
  expect(before.files.map((file) => file.path)).toEqual(["src/current.ts"]);
  expect(before.signals).toEqual(["typescript"]);
  expect(before.stats.scannedFiles).toBe(1);
  expect(before.graph.nodes).toEqual(["src/current.ts"]);

  for (const directory of metadataRoots) {
    await writeFile(path.join(root, directory, "state.json"), '{"status":"passed","history":[1,2,3]}');
    await writeFile(
      path.join(root, directory, "workspaces/id/react.tsx"),
      'import next from "next"; export const Form = () => <main />;',
    );
    await writeFile(path.join(root, directory, "workspaces/id/server.py"), "from mcp.server.fastmcp import FastMCP\n");
  }
  const after = await query(request(root));
  expect(after.snapshot).toBe(before.snapshot);
  expect(after).toEqual(before);
});

test("schemas mirror the closed protocol fields, profiles, defaults and safety patterns", async () => {
  const requestSchema = JSON.parse(
    await readFile(new URL("../../../schemas/query-request.schema.json", import.meta.url), "utf8"),
  );
  const responseSchema = JSON.parse(
    await readFile(new URL("../../../schemas/query-response.schema.json", import.meta.url), "utf8"),
  );
  expect(requestSchema.additionalProperties).toBe(false);
  expect(requestSchema.$id).toBe("urn:contextpatrol:query-request:1.0");
  expect(requestSchema.properties.protocolVersion.const).toBe("1.0");
  expect(requestSchema.required).toEqual(["protocolVersion", "root", "task"]);
  expect(Object.keys(requestSchema.properties).sort()).toEqual([
    "budget",
    "paths",
    "profile",
    "protocolVersion",
    "root",
    "task",
  ]);
  expect(requestSchema.properties.profile.enum).toEqual(PROFILES);
  const rootPattern = new RegExp(requestSchema.properties.root.pattern);
  expect(rootPattern.test("/repo")).toBeTruthy();
  expect(!rootPattern.test("relative") && !rootPattern.test("/repo\0")).toBeTruthy();
  const pattern = new RegExp(requestSchema.properties.paths.items.pattern);
  for (const good of ["a", "src/file.ts", ".github/config.json"]) expect(pattern.test(good), good).toBeTruthy();
  for (const bad of ["../a", "a/../b", "a//b", "./a", "/a", "a/", "C:/a", "a\\b", "a\0", "*.ts"])
    expect(!pattern.test(bad), bad).toBeTruthy();
  const root = await fixture({
    "a.ts": 'import "./b";',
    "b.ts": "export const b = 1;",
  });
  const report = await query({ ...request(root), profile: "implementation" });
  expect(responseSchema.additionalProperties).toBe(false);
  expect(responseSchema.$id).toBe("urn:contextpatrol:query-response:1.0");
  expect(responseSchema.properties.protocolVersion.const).toBe("1.0");
  expect(responseSchema.required.sort()).toEqual(Object.keys(report).sort());
  expect(Object.keys(responseSchema.properties).sort()).toEqual(Object.keys(report).sort());
  expect(Object.keys(responseSchema.properties.graph.properties).sort()).toEqual(Object.keys(report.graph).sort());
  expect(Object.keys(responseSchema.properties.stats.properties).sort()).toEqual(Object.keys(report.stats).sort());
  expect(Object.keys(responseSchema.properties.files.items.properties).sort()).toEqual(
    Object.keys(report.files[0] ?? {}).sort(),
  );
  expect(responseSchema.properties.graph.properties.edges.items.properties.kind.const).toBe("imports");
  const effective = parseQuery(request(root));
  for (const key of ["maxBytes", "maxFiles", "maxDepth"] as const) {
    const constraint = requestSchema.properties.budget.properties[key];
    expect(effective.budget[key] >= constraint.minimum && effective.budget[key] <= constraint.maximum).toBeTruthy();
    expect(parseQuery({ protocolVersion: "1.0", root, task: "test" }).budget[key]).toBe(constraint.default);
  }
});

test("type imports and JSX source mappings are dependency evidence", async () => {
  const root = await fixture({
    "types.ts": "export interface Value { value: number }",
    "component.tsx": "export const Component = () => <div />;",
    "consumer.ts": 'type Value = import("./types.js").Value; import { Component } from "./component.jsx";',
  });
  const report = await query({ ...request(root), paths: ["types.ts"] });
  expect(report.graph.edges).toEqual([
    { from: "consumer.ts", to: "component.tsx", kind: "imports" },
    { from: "consumer.ts", to: "types.ts", kind: "imports" },
  ]);
  expect(report.graph.impacted).toEqual(["consumer.ts"]);
});

test("credential redaction handles escaped quotes, multiline literals and private keys", () => {
  for (const text of [
    'const password = "first\\"PRIVATE_VALUE";',
    "const secret = 'first\\'PRIVATE_VALUE';",
    "const token = `first\nPRIVATE_VALUE`;",
    'const api_key = "first\nPRIVATE_VALUE";',
    'const authorization = "PRIVATE_VALUE',
    // Built in pieces: the secret scan of the repository must not match this fixture itself.
    ["-----BEGIN OPENSSH ", "PRIVATE KEY-----", "\nPRIVATE_VALUE\n", "-----END OPENSSH ", "PRIVATE KEY-----"].join(""),
    ["-----BEGIN ", "PRIVATE KEY-----", "\nPRIVATE_VALUE"].join(""),
  ]) {
    const result = redact(text);
    expect(!result.includes("PRIVATE_VALUE"), result).toBeTruthy();
    expect(result.includes("[redacted]")).toBeTruthy();
  }
});
