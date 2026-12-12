/** The module declares itself with the synchronized manifest parser, and its listen port is the code default. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PORT } from "@contextpatrol/config";
import { parseManifest } from "../../../contract/module/manifest.ts";

const ROOT = join(import.meta.dir, "../../..");

/** This module's manifest, as the synchronized contract of the family reads it. */
const manifest = () => parseManifest(JSON.parse(readFileSync(join(ROOT, "patrol.module.json"), "utf8")));

test("patrol.module.json parses with the synchronized contract", () => {
  const declared = manifest();
  expect(declared.id).toBe("contextpatrol");
  expect(declared.database).toBe("postgres");
  expect(declared.config).toBe("contextpatrol.yaml");
  expect(declared.listen.port).toBe(DEFAULT_PORT);
  const lines: Record<string, string> = {
    install: declared.lifecycle.install,
    upgrade: declared.lifecycle.upgrade,
    rollback: declared.lifecycle.rollback,
    verify: declared.lifecycle.verify,
    purge: declared.lifecycle.purge ?? "",
  };
  expect(Object.keys(lines).sort()).toEqual(["install", "purge", "rollback", "upgrade", "verify"]);
  for (const line of Object.values(lines)) {
    expect(line.includes("\n")).toBe(false);
    expect(line).toMatch(/^bun run stack (install|upgrade|rollback|verify|purge)$/);
  }
  // The shell presents exactly one credential to this module: the deploy generates it, the module reads it.
  expect(declared.credentials).toEqual([{ secret: "TOKEN", role: "read" }]);
  // A secret is declared by its name; the file stores it as PATROL_<ID>_<NAME>, so the prefix is never repeated here.
  expect(declared.secrets).toEqual(["DATABASE_URL", "TOKEN"]);
  expect(declared.services[0]?.command).toBe("bun deployment/stack.ts run");
  // Two lifecycle commands are not stack verbs: each names a script of this repository.
  const scripts: Record<string, string | undefined> = {
    configure: declared.lifecycle.configure,
    doctor: declared.lifecycle.doctor,
  };
  expect(scripts).toEqual({
    configure: "bun deployment/configure.ts",
    doctor: "bun apps/mcp/doctor.ts",
  });
  for (const line of Object.values(scripts)) {
    const [runner, script] = line?.split(" ") ?? [];
    expect([line, runner]).toEqual([line, "bun"]);
    expect([line, existsSync(join(ROOT, script ?? ""))]).toEqual([line, true]);
  }
  const script = readFileSync(join(ROOT, "deployment/stack.ts"), "utf8");
  for (const verb of ["install", "upgrade", "rollback", "run", "stop", "status", "verify", "purge"])
    expect(script.includes(`"${verb}"`)).toBe(true);
});

test("the module offers its context to the family, and asks the family for nothing", () => {
  const declared = manifest();
  // A static offer: a consumer receives the value of the TOKEN the deploy already generates for this module,
  // at the MCP route of `listen.port`.
  expect(declared.offers).toEqual([
    { name: "context", grant: "static", credential: "TOKEN", urls: { mcp: { path: "/mcp" } } },
  ]);
  expect(declared.uses).toBeUndefined();
  expect(declared.external).toBeUndefined();
});
