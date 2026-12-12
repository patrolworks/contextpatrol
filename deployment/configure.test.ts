/**
 * `lifecycle.configure` as the deploy runs it: a `ConfigureInput` on stdin, this module's document on stdout, the same
 * bytes every time. The vector is `contract/config/fixtures/contextpatrol.input.json` and the document it must print.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseSettings } from "@contextpatrol/config";
import { configureDocument } from "./configure.ts";

const ROOT = resolve(import.meta.dir, "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const VECTOR = "contract/config/fixtures/contextpatrol.input.json";

const input = (): Record<string, unknown> => JSON.parse(read(VECTOR)) as Record<string, unknown>;
const expected = read("deployment/fixtures/contextpatrol.expected.yaml");

/** The declared command line, with the document on stdin and nothing but the document on stdout. */
function run(stdin: unknown): { code: number; out: string; err: string } {
  const result = Bun.spawnSync(["bun", "deployment/configure.ts"], {
    cwd: ROOT,
    stdin: Buffer.from(typeof stdin === "string" ? stdin : JSON.stringify(stdin)),
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

const policy = (operators: string[]) => ({ operators, required_checks: ["test"] });

test("the vector input prints the vector document, byte for byte and every time", () => {
  expect(configureDocument(input())).toBe(expected);
  const first = run(input());
  expect([first.code, first.err]).toEqual([0, ""]);
  expect(first.out).toBe(expected);
  expect(run(input()).out).toBe(first.out);
});

test("what it prints is the document the service itself loads", () => {
  expect(parseSettings(expected)).toEqual({
    mirrors: "/home/example/.patrol/mirrors",
    repositories: ["acme/api", "acme/web"],
  });
});

test("every repository of the installation is configured, in one order", () => {
  const reversed = {
    ...input(),
    repositories: { "acme/web": policy(["alice"]), "acme/api": policy(["alice", "bob"]) },
  };
  expect(configureDocument(reversed)).toBe(expected);
});

test("settings accept docs_url and turn it into the document's docsUrl", () => {
  const printed = run({ ...input(), settings: { docs_url: "https://docs.example.test/library" } });
  expect(printed.code).toBe(0);
  expect(parseSettings(printed.out).docsUrl).toBe("https://docs.example.test/library");
});

test("a setting that is not docs_url is refused by name", () => {
  const unknown = run({ ...input(), settings: { colour: "red" } });
  expect([unknown.code, unknown.out]).toEqual([1, ""]);
  expect(unknown.err.trim()).toBe("modules.contextpatrol.colour: unknown key");
  const bad = run({ ...input(), settings: { docs_url: "ftp://docs.example.test" } });
  expect([bad.code, bad.out]).toEqual([1, ""]);
  expect(bad.err.trim()).toBe("modules.contextpatrol.docs_url: must be an http(s) URL without credentials");
  const credentialed = run({ ...input(), settings: { docs_url: "https://user:pass@127.0.0.1:8080" } });
  expect(credentialed.err.trim()).toBe("modules.contextpatrol.docs_url: must be an http(s) URL without credentials");
});

test("an input that is not this module's ConfigureInput is refused by its path", () => {
  const refused: [unknown, string][] = [
    ["not one JSON document", "stdin: must be one JSON document"],
    // A neutral id: no running part of this module names another module of the family.
    [{ ...input(), module: "another-module" }, "module: must be contextpatrol"],
    [{ ...input(), mirrors: "mirrors" }, "mirrors: must be an absolute path"],
    [{ ...input(), repositories: {} }, "repositories: must name at least one repository"],
    [
      { ...input(), repositories: { "not a repository": policy(["alice"]) } },
      "repositories.not a repository: must be owner/name",
    ],
    [{ ...input(), version: 2 }, "version: must be 1"],
  ];
  for (const [stdin, message] of refused) {
    const result = run(stdin);
    expect([message, result.code, result.out]).toEqual([message, 1, ""]);
    expect([message, result.err.trim()]).toEqual([message, message]);
  }
});
