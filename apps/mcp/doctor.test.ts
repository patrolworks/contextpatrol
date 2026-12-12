/**
 * `lifecycle.doctor`: every repository the installation configures, proved through the service's own read API against
 * real mirrors. The store and the analyzer are stubs: listing repositories reads Git and nothing else.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_FILE, SECRETS_FILE } from "@contextpatrol/config";
import type { Counts, Snapshot, Store } from "@contextpatrol/store";
import { checkRepositories, doctorLines } from "./doctor.ts";
import { openDocumentation } from "./documentation.ts";
import { contextHttp } from "./http.ts";
import { openReadApi } from "./read-api.ts";

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

const ROOT = join(import.meta.dir, "../..");
const root = mkdtempSync(join(tmpdir(), "context-doctor-"));
const mirrors = join(root, "mirrors");
mkdirSync(mirrors, { recursive: true });

/** One working repository of `commits` commits on `main`. */
function working(name: string, commits: number): { dir: string; head: string } {
  const dir = join(root, `work-${name}`);
  mkdirSync(join(dir, "src"), { recursive: true });
  git(dir, ["init", "-q", "-b", "main"]);
  let head = "";
  for (let commit = 1; commit <= commits; commit++) {
    writeFileSync(join(dir, "src/main.ts"), `export const x=${commit}`);
    git(dir, ["add", "."]);
    git(dir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", `commit ${commit}`]);
    head = git(dir, ["rev-parse", "HEAD"]);
  }
  return { dir, head };
}

/** A mirror with its `HEAD` on the branch it mirrors, as a publisher that finished leaves it. */
function clonedMirror(name: string, dir: string): void {
  git(dir, ["clone", "-q", "--bare", ".", join(mirrors, `acme__${name}.git`)]);
}

/**
 * A mirror created with `init --bare` and fetched into, as a publisher that has not resolved `HEAD` yet leaves it:
 * the commits are there and `HEAD` answers nothing. The `symbolic-ref` pins that on a branch of its own, so the empty
 * `HEAD` never depends on the default branch name of the git running this.
 */
function bareMirror(name: string, dir: string): string {
  const mirror = join(mirrors, `acme__${name}.git`);
  git(dir, ["init", "-q", "--bare", mirror]);
  git(mirror, ["fetch", "-q", dir, "main:refs/heads/main"]);
  git(mirror, ["symbolic-ref", "HEAD", "refs/heads/unborn"]);
  return mirror;
}

const web = working("web", 2);
clonedMirror("web", web.dir);
const api = working("api", 1);
const apiMirror = bareMirror("api", api.dir);

/** The listing route answers for the mirrors without touching the database or the analyzer. */
const store: Store = {
  async close() {},
  async ping() {},
  async saveSnapshot(_item: Snapshot) {},
  async findSnapshot() {
    return null;
  },
  async listCounts() {
    return new Map<string, Counts>();
  },
};
const never = async (): Promise<never> => {
  throw new Error("the repositories listing reads Git alone");
};

const token = crypto.randomUUID();
const CONFIGURED = ["acme/api", "acme/web"];

/** The service of this module on a loopback port of its own, serving `allowed` over the mirrors above. */
function serve(allowed: readonly string[]): { url: string; stop(): void } {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: contextHttp(token, {
      codebase: never,
      documentation: openDocumentation(null),
      read: openReadApi(mirrors, new Set(allowed), never, store),
    }),
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

afterAll(() => rmSync(root, { recursive: true, force: true }));

test("the doctor refuses a mirror whose HEAD resolves to no commit, and accepts it once it does", async () => {
  const service = serve(CONFIGURED);
  try {
    const broken = await checkRepositories({ url: service.url, token, repositories: CONFIGURED });
    expect(broken).toEqual([
      { repository: "acme/api", snapshots: 0, latest: null, problem: "the mirror resolves no HEAD commit" },
      { repository: "acme/web", snapshots: 2, latest: web.head, problem: null },
    ]);
    expect(doctorLines(broken)).toEqual([
      "FAIL acme/api: the mirror resolves no HEAD commit",
      `ok acme/web: 2 commits, HEAD ${web.head.slice(0, 12)}`,
    ]);
    // The publisher points HEAD at the branch it mirrors: the same read now passes, with every commit it holds.
    git(apiMirror, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    const healed = await checkRepositories({ url: service.url, token, repositories: CONFIGURED });
    expect(doctorLines(healed)).toEqual([
      `ok acme/api: 1 commit, HEAD ${api.head.slice(0, 12)}`,
      `ok acme/web: 2 commits, HEAD ${web.head.slice(0, 12)}`,
    ]);
  } finally {
    service.stop();
  }
});

test("the doctor names a repository the service does not serve", async () => {
  const service = serve(["acme/web"]);
  try {
    const checks = await checkRepositories({ url: service.url, token, repositories: CONFIGURED });
    expect(checks).toEqual([
      { repository: "acme/api", snapshots: 0, latest: null, problem: "the service does not serve it" },
      { repository: "acme/web", snapshots: 2, latest: web.head, problem: null },
    ]);
  } finally {
    service.stop();
  }
});

test("the doctor reports a refusal and an absence of the whole service", async () => {
  const refused = serve(CONFIGURED);
  try {
    // A wrong token is the service refusing, not a fault of one repository.
    expect(await checkRepositories({ url: refused.url, token: "wrong", repositories: CONFIGURED })).toEqual([
      { repository: "acme/api", snapshots: 0, latest: null, problem: "the service answered 401" },
      { repository: "acme/web", snapshots: 0, latest: null, problem: "the service answered 401" },
    ]);
  } finally {
    refused.stop();
  }
  const down = serve(CONFIGURED);
  const url = down.url;
  down.stop();
  expect(doctorLines(await checkRepositories({ url, token, repositories: CONFIGURED }))).toEqual([
    "FAIL acme/api: the service does not answer",
    "FAIL acme/web: the service does not answer",
  ]);
});

test("the command reads the installation and exits with what it found", async () => {
  git(apiMirror, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  const service = serve(CONFIGURED);
  const home = join(root, "home");
  mkdirSync(join(home, ".config", "patrol"), { recursive: true });
  writeFileSync(
    join(home, ".config", "patrol", CONFIG_FILE),
    `contextpatrol:\n  mirrors: ${mirrors}\n  repositories:\n    - acme/api\n    - acme/web\n`,
  );
  writeFileSync(join(home, ".config", "patrol", SECRETS_FILE), `PATROL_CONTEXTPATROL_TOKEN=${token}\n`, {
    mode: 0o600,
  });
  // Only what the command needs: neither the installation in use nor this test's own environment reaches it.
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    PATROL_CONTEXTPATROL_HOST: "127.0.0.1",
    PATROL_CONTEXTPATROL_PORT: String(new URL(service.url).port),
  };
  // Async, so that this process keeps answering the service the command reads while it runs.
  const doctor = async () => {
    const child = Bun.spawn(["bun", "apps/mcp/doctor.ts"], { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code: await child.exited, out, err };
  };
  try {
    const passed = await doctor();
    expect(passed.code).toBe(0);
    expect(passed.out).toBe(
      `ok acme/api: 1 commit, HEAD ${api.head.slice(0, 12)}\n` +
        `ok acme/web: 2 commits, HEAD ${web.head.slice(0, 12)}\n`,
    );
    expect(passed.err).toBe("");
    // Neither the credential nor the machine's paths leave the command.
    expect(passed.out).not.toContain(token);
    expect(passed.out).not.toContain(root);
    // One mirror without a HEAD again, and the command fails naming it.
    git(apiMirror, ["symbolic-ref", "HEAD", "refs/heads/unborn"]);
    const failed = await doctor();
    expect(failed.code).toBe(1);
    expect(failed.out.split("\n")[0]).toBe("FAIL acme/api: the mirror resolves no HEAD commit");
    expect(failed.err).toBe("");
  } finally {
    service.stop();
  }
});
