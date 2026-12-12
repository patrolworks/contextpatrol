/**
 * The unit's supervisor: `bun deployment/stack.ts run` with a fake engine binary on the PATH and the
 * address in the environment. It publishes from the env, adopts or recreates the container, and on a signal
 * stops it and leaves 0.
 */
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const NAME = "patrol-contextpatrol";
const LABEL = "org.patrolworks.contextpatrol";

test("run publishes the unit's address and stops the container on a signal", async () => {
  const box = mkdtempSync(join(tmpdir(), "contextpatrol-run-"));
  const bin = join(box, "bin");
  const home = join(box, "home");
  const log = join(box, "container.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(home, ".config", "patrol"), { recursive: true });
  const mirrors = join(box, "mirrors");
  mkdirSync(mirrors, { recursive: true });
  const sha = execFileSync("git", ["-C", ROOT, "rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "container"),
    [
      "#!/bin/sh",
      `echo "$*" >> "${log}"`,
      'if [ "$1" = "inspect" ] || [ "$2" = "inspect" ]; then',
      `  printf '[{"configuration":{"labels":{"patrol.prefix":"contextpatrol","${LABEL}.image":"patrol-contextpatrol:stale000000"}},"status":{"state":"running","networks":[{"ipv4Address":"10.0.0.9/24"}]}}]'`,
      "fi",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "container"), 0o755);
  writeFileSync(
    join(home, ".config", "patrol", "contextpatrol.yaml"),
    `contextpatrol:\n  mirrors: ${mirrors}\n  repositories: [acme/app]\n`,
  );
  writeFileSync(
    join(home, ".config", "patrol", "contextpatrol-secrets.env"),
    "PATROL_CONTEXTPATROL_TOKEN=<token>\nPATROL_CONTEXTPATROL_DATABASE_URL=postgres://x@127.0.0.1/y\n",
    { mode: 0o600 },
  );
  const child = Bun.spawn([process.execPath, join(ROOT, "deployment/stack.ts"), "--runtime", "apple", "run"], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: home,
      // The runner may set its own: the configuration this test writes lives under the throwaway home.
      XDG_CONFIG_HOME: join(home, ".config"),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      PATROL_CONTEXTPATROL_HOST: "127.0.0.1",
      PATROL_CONTEXTPATROL_PORT: "3111",
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  try {
    const asked = async (text: string): Promise<boolean> => {
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const file = Bun.file(log);
        if ((await file.exists()) && (await file.text()).includes(text)) return true;
        await Bun.sleep(100);
      }
      return false;
    };
    // The stale image is replaced: stopped, removed, and run again on the unit's address.
    const published = await asked(`--publish 127.0.0.1:3111:3212`);
    // When the supervisor never gets there, what it said is the whole diagnosis.
    if (!published) child.kill("SIGKILL");
    expect([published, published ? "" : await new Response(child.stderr).text()]).toEqual([true, ""]);
    expect(await asked(`patrol-contextpatrol:${sha}`)).toBe(true);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    const lines = await Bun.file(log).text();
    expect(lines.includes(`stop ${NAME}`)).toBe(true);
    expect(lines.includes(`delete --force ${NAME}`)).toBe(true);
  } finally {
    child.kill("SIGKILL");
    rmSync(box, { recursive: true, force: true });
  }
}, 30_000);
