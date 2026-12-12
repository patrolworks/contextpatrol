/**
 * The family standard, checked from this repository: what every module shares with the others. The source of the
 * shared files is `patrol/tooling/`; the copies here come from the sync and are never edited by hand.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_PORT, parseSettings } from "@contextpatrol/config";
import { contextHttp } from "@contextpatrol/mcp/http";

const ROOT = join(import.meta.dir, "../../..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const manifest = (): Record<string, unknown> => JSON.parse(read("package.json"));
const STANDARD_SCRIPTS = ["typecheck", "lint", "format", "test", "build", "check:secrets", "check"] as const;
const DOCUMENTS = ["architecture", "operations", "security", "correlation", "contract"] as const;
const CODE = ["apps/", "packages/", "scripts/", "deployment/"];

const trackedSources = (): string[] => {
  const listed = spawnSync("git", ["ls-files"], { cwd: ROOT });
  expect(listed.status).toBe(0);
  return listed.stdout
    .toString()
    .split("\n")
    .filter((path) => /\.tsx?$/.test(path) && CODE.some((folder) => path.startsWith(folder)));
};

describe("the family standard", () => {
  test("the package is the module, versioned 1.0.0 and private", () => {
    const pkg = manifest();
    expect(pkg.name).toBe("contextpatrol");
    expect(pkg.type).toBe("module");
    expect(pkg.version).toBe("1.0.0");
    expect(pkg.private).toBe(true);
    expect(pkg.license).toBe("MIT");
    expect(pkg.packageManager).toBe("bun@1.4.0");
  });

  test("the root has the family's scripts, composed the same way", () => {
    const scripts = (manifest().scripts ?? {}) as Record<string, string>;
    for (const name of STANDARD_SCRIPTS) expect([name, typeof scripts[name]]).toEqual([name, "string"]);
    expect(scripts.test).toBe("bun test --timeout 30000");
    expect(scripts.check).toBe(
      "bun run typecheck && bun run lint && bun run test && bun run build && bun run check:secrets",
    );
  });

  test("the shared tooling is the one the sync writes", () => {
    // The source of these files is `patrol/tooling/`; `sync-module --check` proves the copy byte for byte.
    const biome = JSON.parse(read("biome.json")) as { $schema: string; formatter: { lineWidth: number } };
    expect(biome.$schema).toContain("2.6.9");
    expect(biome.formatter.lineWidth).toBe(120);
    const typescript = JSON.parse(read("tsconfig.base.json")) as { compilerOptions: Record<string, unknown> };
    for (const flag of ["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes"])
      expect([flag, typescript.compilerOptions[flag]]).toEqual([flag, true]);
    expect(read("tsconfig.json")).toContain('"extends": "./tsconfig.base.json"');
    expect(read(".gitignore")).toContain("node_modules/");
    expect(read(".gitignore")).toContain("contextpatrol.yaml");
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toContain("name: ci\non:\n  pull_request:");
    expect(ci).toContain("permissions:\n  contents: read\n");
    expect(ci).not.toContain("secrets.");
    // The jobs are the shards and the hostile host; the typecheck, the lint, the build and the secret scan are steps of
    // the second shard, so a runner that answers no port still runs them once.
    for (const job of ["test", "hostile-host"]) expect([job, ci.includes(`\n  ${job}:\n`)]).toEqual([job, true]);
    for (const script of ["typecheck", "lint", "build", "check:secrets"])
      expect([script, ci.includes(`run: bun run ${script}\n`)]).toEqual([script, true]);
    for (const action of [...ci.matchAll(/uses:\s*(\S+)/g)]) expect(action[1]).toMatch(/@[0-9a-f]{40}$/);
    // The tests need PostgreSQL on the hosted runner of this repository: a container in the
    // shared CI; the private macOS lane is not part of the published workflows.
    expect(ci).toContain("postgres:17");
    expect(ci).toContain("image: postgres:17");
    expect(ci).toContain("PATROL_TEST_POSTGRES_URL: postgres://postgres@127.0.0.1:5432/postgres");
    expect(ci).not.toContain("macos");
    expect(existsSync(join(ROOT, ".github/workflows/macos.yml"))).toBe(false);
  });

  test("no code lives at the root and every package has its own manifest", () => {
    for (const dir of ["src", "test", "bin"]) expect([dir, existsSync(join(ROOT, dir))]).toEqual([dir, false]);
    for (const workspace of (manifest().workspaces ?? []) as string[]) {
      for (const found of [...new Bun.Glob(`${workspace}/package.json`).scanSync({ cwd: ROOT })]) {
        const pkg = JSON.parse(read(found)) as { name?: string; private?: boolean; version?: string; license?: string };
        expect([found, pkg.name?.startsWith("@contextpatrol/")]).toEqual([found, true]);
        expect([found, pkg.private]).toEqual([found, true]);
        expect([found, pkg.version]).toEqual([found, "1.0.0"]);
        expect([found, pkg.license]).toEqual([found, "MIT"]);
      }
    }
  });

  test("the fixed documents are there, and so is the AGENTS.md of the family", () => {
    for (const name of DOCUMENTS) expect([name, read(`docs/${name}.md`).length > 0]).toEqual([name, true]);
    expect(existsSync(join(ROOT, "docs/adr"))).toBe(true);
    const agents = read("AGENTS.md");
    for (const section of ["## Commands", "## Where each change goes", "## Rules"]) expect(agents).toContain(section);
    expect(agents.startsWith("# contextpatrol")).toBe(true);
    expect(read("CLAUDE.md").trim()).toBe("@AGENTS.md");
  });

  test("the module declares itself with the health endpoints and the secrets it reads", () => {
    const declared = JSON.parse(read("patrol.module.json")) as {
      id: string;
      version: string;
      health: { live: string; ready: string };
      services: { name: string; command: string }[];
      secrets: string[];
      config: string;
      database: string | null;
      lifecycle: Record<string, string>;
      listen: { port: number };
    };
    expect(declared.id).toBe("contextpatrol");
    expect(declared.version).toBe("1.0.0");
    expect(declared.health).toEqual({ live: "/health/live", ready: "/health" });
    expect(declared.config).toBe("contextpatrol.yaml");
    expect(declared.database).toBe("postgres");
    expect(Object.keys(declared.lifecycle).sort()).toEqual([
      "configure",
      "doctor",
      "install",
      "purge",
      "rollback",
      "upgrade",
      "verify",
    ]);
    for (const line of Object.values(declared.lifecycle)) expect(line.includes("\n")).toBe(false);
    expect(declared.listen.port).toBe(DEFAULT_PORT);
    for (const secret of declared.secrets) expect(secret).toMatch(/^[A-Z][A-Z0-9_]*$/);
    expect(declared.secrets.some((secret) => secret.startsWith("PATROL_"))).toBe(false);
    for (const service of declared.services) {
      expect([service.name, service.command.startsWith("bun deployment/")]).toEqual([service.name, true]);
      expect([service.name, existsSync(join(ROOT, service.command.split(" ")[1] ?? ""))]).toEqual([service.name, true]);
    }
  });

  test("both health endpoints answer without a credential and everything else does not", async () => {
    const handler = contextHttp("test-token", {
      codebase: async () => {
        throw new Error("the health routes never reach the tools");
      },
      documentation: async () => {
        throw new Error("the health routes never reach the tools");
      },
      read: { handle: async () => new Response(null, { status: 501 }) },
      ready: async () => {},
    });
    expect(await (await handler(new Request("http://service/health/live"))).json()).toEqual({ status: "ok" });
    expect(await (await handler(new Request("http://service/health"))).json()).toEqual({ status: "ok" });
    expect(
      (
        await handler(
          new Request("http://service/v1/repositories", {
            headers: { "X-Patrol-Request": "1" },
          }),
        )
      ).status,
    ).toBe(401);
    const down = contextHttp("test-token", {
      codebase: async () => {
        throw new Error("unused");
      },
      documentation: async () => {
        throw new Error("unused");
      },
      read: { handle: async () => new Response(null, { status: 501 }) },
      ready: async () => {
        throw new Error("the database is down");
      },
    });
    expect((await down(new Request("http://service/health"))).status).toBe(503);
  });

  test("the configuration is the strict document the family uses, with PATROL_CONTEXTPATROL_ secrets", () => {
    expect(() =>
      parseSettings("contextpatrol:\n  port: 3212\n  mirrors: /srv/m\n  repositories: [acme/app]\n"),
    ).toThrow("contextpatrol.yaml");
    expect(parseSettings("contextpatrol:\n  mirrors: /srv/m\n  repositories: [acme/app]\n").mirrors).toBe("/srv/m");
    const source = read("packages/config/src/index.ts");
    expect(source).toContain('"contextpatrol.yaml"');
    expect(source).toContain('"contextpatrol-secrets.env"');
    expect(source).toContain("PATROL_CONTEXTPATROL_DATABASE_URL");
    expect(source).toContain("PATROL_CONTEXTPATROL_TOKEN");
  });

  test("the database is the family PostgreSQL under its one name", () => {
    expect(existsSync(join(ROOT, "packages/store/0001_init.sql"))).toBe(true);
    expect(read("packages/store/store.test.ts")).toContain("checkConvention");
    for (const path of trackedSources()) {
      for (const name of read(path).matchAll(/\b[A-Z][A-Z0-9_]*DATABASE_URL\b/g))
        expect([path, name[0]]).toEqual([path, "PATROL_CONTEXTPATROL_DATABASE_URL"]);
    }
  });

  test("no database engine from before the family PostgreSQL survives in the code", () => {
    // Built in pieces so this file does not match its own guard.
    const leftover = new RegExp(["sql", "ite|dri", "zzle"].join(""), "i");
    for (const path of trackedSources()) expect([path, leftover.test(read(path))]).toEqual([path, false]);
  });
});

test("the installation proof calls the hosted install workflow for this module", () => {
  const workflow = read(".github/workflows/install-e2e.yml");
  expect(workflow).toContain("pull_request:");
  expect(workflow).toMatch(/uses:\s*patrolworks\/patrol\/\.github\/workflows\/install-linux\.yml@[0-9a-f]{40}/);
  expect(workflow).toMatch(/^\s*cases:\s*contextpatrol\s*$/m);
  expect([...workflow.matchAll(/^\s*cases:/gm)]).toHaveLength(1);
  expect(workflow).toContain("contextpatrol: ${{ github.event.pull_request.head.sha }}");
  expect(workflow).toContain("permissions:\n  contents: read\n");
  expect(workflow).not.toContain("secrets.");
  expect(workflow).not.toMatch(/\bruns-on\s*:/);
  expect(workflow).not.toMatch(/^\s*(?:omnipatrol|tracepatrol):/m);
  expect(existsSync(join(ROOT, ".github/workflows/macos.yml"))).toBe(false);
});
