import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { digest } from "@contextpatrol/core";
import { runCli } from "@contextpatrol/mcp/cli";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop();
});
const cleanup = (stop: () => Promise<void> | void) => {
  cleanups.push(stop);
};

const bin = fileURLToPath(new URL("../../../apps/mcp/bin.ts", import.meta.url));
test("CLI stdin and input-file transport, info/help/version", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "contextpatrol-cli-"));
  cleanup(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "a.ts"), "export const validation = true;");
  const input = JSON.stringify({
    protocolVersion: "1.0",
    root,
    task: "validation",
    budget: { maxBytes: 1024 },
  });
  const stdin = spawnSync(process.execPath, [bin, "query"], {
    input,
    encoding: "utf8",
  });
  expect(stdin.status, stdin.stderr).toBe(0);
  expect(stdin.stderr).toBe("");
  expect(Buffer.byteLength(stdin.stdout) <= 1024).toBeTruthy();
  expect(stdin.stdout.split("\n").length).toBe(2);
  const { digest: hash, ...payload } = JSON.parse(stdin.stdout);
  expect(hash).toBe(digest(payload));
  const file = path.join(root, "query.input");
  await writeFile(file, input);
  const fromFile = spawnSync(process.execPath, [bin, "query", "--input", file], {
    encoding: "utf8",
  });
  expect(fromFile.status, fromFile.stderr).toBe(0);
  const explicit = spawnSync(process.execPath, [bin, "query", "--input", "-"], {
    input,
    encoding: "utf8",
  });
  expect(explicit.status, explicit.stderr).toBe(0);
  expect(fromFile.stdout).toBe(explicit.stdout);
  for (const arg of ["info", "--help", "help", "--version", "version"]) {
    const result = spawnSync(process.execPath, [bin, arg], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.includes("1.0")).toBeTruthy();
  }
});

test("malformed, unsupported-version, oversized, invalid UTF-8 and invalid argv fail without stdout", async () => {
  for (const input of [
    "",
    "{",
    "{}{}",
    "null",
    "[]",
    '{"schemaVersion":1}',
    '{"protocolVersion":"1.1"}',
    " ".repeat(65537),
    Buffer.from([0xff]),
  ]) {
    const result = spawnSync(process.execPath, [bin, "query"], {
      input,
      encoding: "utf8",
      timeout: 10000,
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/^contextpatrol:/);
  }
  for (const args of [
    [],
    ["analyze"],
    ["query", "--json"],
    ["query", "--input"],
    ["query", "--input", "-", "extra"],
    ["info", "extra"],
    ["query", "--input", "/missing/request.json"],
  ]) {
    const result = await runCli(args, Readable.from([]));
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
  }
  let reads = 0;
  async function* oversized() {
    reads++;
    yield " ".repeat(65537);
    reads++;
    yield "ignored";
  }
  expect((await runCli(["query"], oversized())).exitCode).toBe(1);
  expect(reads).toBe(1);
});

test("CLI input-file limits reject symlinks, directories, oversized files and FIFOs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "contextpatrol-input-"));
  cleanup(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, "input.json");
  await writeFile(file, " ".repeat(65537));
  const link = path.join(root, "link.json");
  await symlink(file, link);
  const fifo = path.join(root, "fifo.json");
  expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
  for (const input of [root, file, link, fifo]) {
    const result = spawnSync(process.execPath, [bin, "query", "--input", input], {
      encoding: "utf8",
      timeout: 5000,
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stdout).toBe("");
  }
});

test("cli finds tree-sitter wasm when run from another directory", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "contextpatrol-wasm-"));
  cleanup(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "main.py"), "from lib import helper\n\nhelper()\n");
  await writeFile(path.join(root, "lib.py"), "def helper():\n    return 1\n");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "contextpatrol-cwd-"));
  cleanup(() => rm(cwd, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [bin, "query"], {
    cwd,
    input: JSON.stringify({
      protocolVersion: "1.0",
      root,
      task: "helper",
      profile: "implementation",
    }),
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.files.some((file: { path: string }) => file.path === "lib.py")).toBeTruthy();
  expect(report.graph.edges).toContainEqual({
    from: "main.py",
    to: "lib.py",
    kind: "imports",
  });
});
