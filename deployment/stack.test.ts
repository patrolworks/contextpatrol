/** The stack over a fake runtime: one description of the container, the port's argv for each engine, no real CLI. */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_FILE, SECRETS_FILE } from "@contextpatrol/config";
import type { ContainerInfo, ContainerRuntime, RunSpec, RuntimeKind } from "../contract/runtime/index.ts";
import { stackCommands, verifyBudget } from "./stack.ts";

const box = mkdtempSync(join(tmpdir(), "contextpatrol-stack-"));
afterEach(() => rmSync(box, { recursive: true, force: true }));

type Resource = { labels: Record<string, string>; state: string; address?: string };

/** A fake engine: what exists, every spec it was handed, and the argv shape the adapters would build. */
const APPLE: RuntimeKind = "apple";
const DOCKER: RuntimeKind = "docker";

function fakeRuntime(kind: RuntimeKind, existing: Record<string, Resource> = {}) {
  const present = new Map<string, Resource>(Object.entries(existing));
  const specs: RunSpec[] = [];
  const lines: string[] = [];
  const removed: string[] = [];
  const images: string[][] = [];
  const runtime: ContainerRuntime = {
    kind,
    cli: kind === APPLE ? "con" + "tainer" : "do" + "cker",
    async image() {},
    async network(name, options) {
      lines.push(
        `${runtime.cli} network create ${Object.keys(options?.labels ?? {}).length > 0 ? "marked " : ""}${name}`,
      );
      present.set(name, { labels: options?.labels ?? {}, state: "ready" });
    },
    async volume() {},
    async inspectVolume() {
      return null;
    },
    async inspectNetwork(name) {
      const found = present.get(name);
      return found ? { name, labels: found.labels } : null;
    },
    async run(spec) {
      specs.push(spec);
      present.set(spec.name, { labels: spec.labels ?? {}, state: "running" });
    },
    async exec() {
      return { code: 0, out: "", err: "" };
    },
    async imageRemove(references) {
      images.push([...references]);
    },
    async volumeRemove() {},
    async build(tag) {
      lines.push(`${runtime.cli} build ${tag}`);
    },
    async logs() {
      return { code: 0, out: "", err: "" };
    },
    async start(name) {
      const found = present.get(name);
      if (found) found.state = "running";
    },
    async stop(name) {
      const found = present.get(name);
      if (found) found.state = "stopped";
    },
    async inspect(name): Promise<ContainerInfo | null> {
      const found = present.get(name);
      if (!found) return null;
      return { name, running: found.state === "running", labels: found.labels, address: found.address ?? null };
    },
    async remove(name) {
      removed.push(name);
      present.delete(name);
    },
  };
  return { images, lines, present, removed, runtime, specs };
}

/**
 * One installation laid out in a throwaway home: settings, secrets, mirrors. `null` leaves the mirrors folder absent,
 * where the deploy would create it (`<state_dir>/mirrors`), because an install must not need it yet.
 */
function installation(mirrors: string | null = join(box, "mirrors")): string {
  const home = join(box, `h${Math.random().toString(16).slice(2)}`);
  const folder = mirrors ?? join(home, ".patrol", "mirrors");
  mkdirSync(join(home, ".config", "patrol"), { recursive: true });
  if (mirrors !== null) mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(home, ".config", "patrol", CONFIG_FILE),
    `contextpatrol:\n  mirrors: ${folder}\n  repositories: [acme/app]\n`,
  );
  writeFileSync(
    join(home, ".config", "patrol", SECRETS_FILE),
    "PATROL_CONTEXTPATROL_TOKEN=<token>\nPATROL_CONTEXTPATROL_DATABASE_URL=postgres://ctx:secret@127.0.0.1:5432/contextpatrol\n",
    { mode: 0o600 },
  );
  return home;
}
const env = { PATROL_CONTEXTPATROL_HOST: "127.0.0.1", PATROL_CONTEXTPATROL_PORT: "3111" };

/** The three documents `prepare` writes, in the order it writes them. */
function documents(home: string): string[] {
  const patrol = join(home, ".patrol", "contextpatrol");
  return [
    readFileSync(join(patrol, "patrol", CONFIG_FILE), "utf8"),
    readFileSync(join(patrol, "patrol", SECRETS_FILE), "utf8"),
    readFileSync(join(patrol, "container.env"), "utf8"),
  ];
}

test("install builds the marked image and writes the container's documents", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER);
  const c = stackCommands(m.runtime, home, env);
  await c.prepare(true);
  expect(m.lines.some((line) => line.includes("build patrol-contextpatrol:"))).toBe(true);
  const config = readFileSync(join(home, ".patrol", "contextpatrol", "patrol", CONFIG_FILE), "utf8");
  expect(config).toContain("mirrors: /mirrors");
  expect(config).not.toContain("host:");
  expect(config).not.toContain("port:");
  // The loopback URL becomes the container's view of the base network.
  const secrets = readFileSync(join(home, ".patrol", "contextpatrol", "patrol", SECRETS_FILE), "utf8");
  expect(secrets).toContain(
    "PATROL_CONTEXTPATROL_DATABASE_URL=postgres://ctx:secret@patrol-postgres:5432/contextpatrol",
  );
  // Inside the container the service binds everywhere; the environment file says so.
  const container = readFileSync(join(home, ".patrol", "contextpatrol", "container.env"), "utf8");
  expect(container).toContain("PATROL_CONTEXTPATROL_HOST=0.0.0.0");
  expect(container).toContain("XDG_CONFIG_HOME=/etc");
});

test("install prepares the release with the mirrors folder still absent", async () => {
  const home = installation(null);
  const m = fakeRuntime(DOCKER);
  const c = stackCommands(m.runtime, home, env);
  // The deploy creates `<state_dir>/mirrors`; this module reads it and must not refuse the install without it.
  await c.prepare(true);
  expect(readFileSync(join(home, ".patrol", "contextpatrol", "patrol", CONFIG_FILE), "utf8")).toContain(
    "mirrors: /mirrors",
  );
  expect(existsSync(join(home, ".patrol", "mirrors"))).toBe(false);
  expect(m.specs).toEqual([]);
  // Bringing the container up mounts the folder, so that is what needs it.
  await expect(c.ensure()).rejects.toThrow("mirror directory missing");
});

test("a second install writes the same bytes and runs the same container", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER);
  const c = stackCommands(m.runtime, home, env);
  await c.prepare(true);
  const first = documents(home);
  await c.prepare(true);
  expect(documents(home)).toEqual(first);
  await c.ensure();
  expect(m.specs.length).toBe(1);
  // The whole install again: nothing about the running container changes.
  await c.prepare(true);
  expect(documents(home)).toEqual(first);
  await c.ensure();
  expect(m.specs.length).toBe(1);
});

test("verify waits three minutes for the container to come up", () => {
  const budget = verifyBudget({});
  expect(budget.attempts * budget.pauseMs).toBe(180_000);
  expect(
    verifyBudget({ PATROL_CONTEXTPATROL_VERIFY_ATTEMPTS: "3", PATROL_CONTEXTPATROL_VERIFY_PAUSE_MS: "5" }),
  ).toEqual({ attempts: 3, pauseMs: 5 });
});

test("ensure runs the base network, loopback publish and limits; again it changes nothing", async () => {
  const home = installation();
  const m = fakeRuntime(APPLE, { "patrol-postgres": { labels: {}, state: "running", address: "10.0.0.22" } });
  const c = stackCommands(m.runtime, home, env);
  await c.ensure();
  const [spec] = m.specs;
  expect(spec?.network).toBe("patrol");
  expect(spec?.publish).toEqual(["127.0.0.1:3111:3212"]);
  expect(spec?.cpus).toBe(1);
  expect(spec?.memoryMb).toBe(512);
  expect(spec?.labels?.["patrol.prefix"]).toBe("contextpatrol");
  expect(spec?.envFile?.endsWith("container.env")).toBe(true);
  expect(spec?.mounts?.[0]).toEqual({ source: join(box, "mirrors"), target: "/mirrors", readOnly: true });
  const appleUrl = readFileSync(join(home, ".patrol", "contextpatrol", "patrol", SECRETS_FILE), "utf8");
  expect(appleUrl).toContain("@10.0.0.22:5432/contextpatrol");
  m.specs.length = 0;
  await c.ensure();
  expect(m.specs).toEqual([]);
});

test("the container is the user that installs it, so the private files it mounts stay readable", async () => {
  const home = installation();
  const docker = fakeRuntime(DOCKER);
  await stackCommands(docker.runtime, home, env).ensure();
  // A bind mount keeps the host's owner, and the settings this module reads refuse a file of another user.
  expect(docker.specs[0]?.user).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
  // The Apple runtime maps the host's users into the container by itself: there is nothing to ask for.
  const apple = fakeRuntime(APPLE, { "patrol-postgres": { labels: {}, state: "running", address: "10.0.0.22" } });
  await stackCommands(apple.runtime, home, env).ensure();
  expect(apple.specs[0]?.user).toBeUndefined();
});

test("a container of another release is taken down and made again", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER, {
    "patrol-contextpatrol": {
      labels: {
        "patrol.prefix": "contextpatrol",
        "org.patrolworks.contextpatrol.image": "patrol-contextpatrol:old000000",
      },
      state: "running",
    },
  });
  const c = stackCommands(m.runtime, home, env);
  await c.ensure();
  expect(m.specs.length).toBe(1);
  expect(m.specs[0]?.name).toBe("patrol-contextpatrol");
});

test("somebody else's container of the same name is refused untouched", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER, { "patrol-contextpatrol": { labels: {}, state: "running" } });
  const c = stackCommands(m.runtime, home, env);
  await expect(c.ensure()).rejects.toThrow("Container name already in use");
  expect(m.specs).toEqual([]);
});

test("stop and status tell what the engine sees", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER);
  const c = stackCommands(m.runtime, home, env);
  expect(await c.status()).toEqual(["patrol-contextpatrol absent"]);
  await c.ensure();
  expect((await c.status())[0]?.startsWith("patrol-contextpatrol running patrol-contextpatrol:")).toBe(true);
  await c.stop();
  expect(await c.status()).toEqual(["patrol-contextpatrol absent"]);
});

test("verify asks the health route of the environment address", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER);
  const c = stackCommands(m.runtime, home, env);
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => (new URL(request.url).pathname === "/health" ? new Response("ok") : new Response("no")),
  });
  const live = stackCommands(m.runtime, home, {
    PATROL_CONTEXTPATROL_HOST: "127.0.0.1",
    PATROL_CONTEXTPATROL_PORT: String(server.port),
  });
  try {
    await live.verify();
  } finally {
    server.stop(true);
  }
});

test("verify keeps trying while the container is still starting", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER);
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => (++calls <= 20 ? new Response("starting", { status: 503 }) : new Response("ok")),
  });
  const base = { PATROL_CONTEXTPATROL_HOST: "127.0.0.1", PATROL_CONTEXTPATROL_PORT: String(server.port) };
  try {
    await stackCommands(m.runtime, home, {
      ...base,
      PATROL_CONTEXTPATROL_VERIFY_ATTEMPTS: "40",
      PATROL_CONTEXTPATROL_VERIFY_PAUSE_MS: "5",
    }).verify();
    expect(calls).toBe(21);
    calls = -1000;
    await expect(
      stackCommands(m.runtime, home, {
        ...base,
        PATROL_CONTEXTPATROL_VERIFY_ATTEMPTS: "3",
        PATROL_CONTEXTPATROL_VERIFY_PAUSE_MS: "5",
      }).verify(),
    ).rejects.toThrow("health check failed");
  } finally {
    server.stop(true);
  }
});

test("purge removes only what the stack made: the container, its images and the module's directory", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER, {
    "patrol-contextpatrol": {
      labels: {
        "patrol.prefix": "contextpatrol",
        "org.patrolworks.contextpatrol.image": "patrol-contextpatrol:old00000",
      },
      state: "running",
    },
    "patrol-somebody-else": { labels: { "patrol.prefix": "other" }, state: "running" },
  });
  const data = join(home, ".patrol", "contextpatrol");
  mkdirSync(data, { recursive: true });
  await stackCommands(m.runtime, home, env).purge();
  expect(m.removed).toEqual(["patrol-contextpatrol"]);
  expect(m.images.length).toBeGreaterThan(0);
  const gone = m.images.flat();
  expect(gone.includes("patrol-contextpatrol:old00000")).toBe(true);
  expect(gone.some((tag) => tag.startsWith("patrol-contextpatrol:"))).toBe(true);
  expect(m.present.has("patrol-somebody-else")).toBe(true);
  expect(existsSync(data)).toBe(false);
  expect(existsSync(join(box, "mirrors"))).toBe(true);
});

test("purge refuses a container of somebody else, touching nothing", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER, { "patrol-contextpatrol": { labels: {}, state: "running" } });
  const data = join(home, ".patrol", "contextpatrol");
  mkdirSync(data, { recursive: true });
  await expect(stackCommands(m.runtime, home, env).purge()).rejects.toThrow("Container name already in use");
  expect(m.removed).toEqual([]);
  expect(m.images).toEqual([]);
  expect(existsSync(data)).toBe(true);
});

test("without a namespace every name, port, label and path is the established one", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER);
  const c = stackCommands(m.runtime, home, env);
  await c.ensure();
  const spec = m.specs[0];
  expect(spec?.name).toBe("patrol-contextpatrol");
  expect(spec?.network).toBe("patrol");
  expect(spec?.publish).toEqual(["127.0.0.1:3111:3212"]);
  expect(spec?.labels?.["patrol.prefix"]).toBe("contextpatrol");
  expect(m.present.get("patrol")?.labels).toEqual({ "patrol.prefix": "contextpatrol" });
  expect(c.imageTag().startsWith("patrol-contextpatrol:")).toBe(true);
  expect(existsSync(join(home, ".patrol", "contextpatrol", "container.env"))).toBe(true);
  // An empty namespace is no namespace.
  const empty = fakeRuntime(DOCKER);
  await stackCommands(empty.runtime, home, { ...env, PATROL_NAMESPACE: "" }).ensure();
  expect(empty.specs[0]?.name).toBe("patrol-contextpatrol");
});

test("the host port comes from PATROL_LISTEN_PORT when present, and the inside port stays 3212", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER);
  await stackCommands(m.runtime, home, { ...env, PATROL_LISTEN_PORT: "4123" }).ensure();
  expect(m.specs[0]?.publish).toEqual(["127.0.0.1:4123:3212"]);
  expect(readFileSync(join(home, ".patrol", "contextpatrol", "container.env"), "utf8")).toContain(
    "PATROL_CONTEXTPATROL_PORT=3212",
  );
  for (const bad of ["0", "70000", "31;rm", "abc"]) {
    expect(() => stackCommands(m.runtime, home, { ...env, PATROL_LISTEN_PORT: bad }).published()).toThrow(
      "PATROL_LISTEN_PORT",
    );
  }
});

test("a namespace names the container, network, database host, image and directory", async () => {
  const home = installation();
  const m = fakeRuntime(APPLE, { "ci-4821-postgres": { labels: {}, state: "running", address: "10.0.0.7" } });
  const c = stackCommands(m.runtime, home, { ...env, PATROL_NAMESPACE: "ci-4821" });
  await c.ensure();
  const spec = m.specs[0];
  expect(spec?.name).toBe("ci-4821-contextpatrol");
  expect(spec?.network).toBe("ci-4821");
  expect(spec?.labels?.["patrol.prefix"]).toBe("ci-4821-contextpatrol");
  expect(c.imageTag().startsWith("ci-4821-contextpatrol:")).toBe(true);
  const secrets = readFileSync(join(home, ".patrol", "ci-4821-contextpatrol", "patrol", SECRETS_FILE), "utf8");
  expect(secrets).toContain("@10.0.0.7:5432/contextpatrol");
  expect(existsSync(join(home, ".patrol", "contextpatrol"))).toBe(false);
  const docker = fakeRuntime(DOCKER);
  await stackCommands(docker.runtime, home, { ...env, PATROL_NAMESPACE: "ci-4821" }).prepare(false);
  expect(readFileSync(join(home, ".patrol", "ci-4821-contextpatrol", "patrol", SECRETS_FILE), "utf8")).toContain(
    "@ci-4821-postgres:5432/contextpatrol",
  );
});

test("two namespaces side by side: removing b leaves a standing and touches nothing of a", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER);
  const a = stackCommands(m.runtime, home, { ...env, PATROL_NAMESPACE: "a", PATROL_LISTEN_PORT: "4001" });
  const b = stackCommands(m.runtime, home, { ...env, PATROL_NAMESPACE: "b", PATROL_LISTEN_PORT: "4002" });
  await a.ensure();
  await b.ensure();
  expect(m.specs.map((spec) => [spec.name, spec.network, spec.publish])).toEqual([
    ["a-contextpatrol", "a", ["127.0.0.1:4001:3212"]],
    ["b-contextpatrol", "b", ["127.0.0.1:4002:3212"]],
  ]);
  await b.purge();
  expect(m.removed).toEqual(["b-contextpatrol"]);
  expect(m.images.flat().every((tag) => tag.startsWith("b-contextpatrol:"))).toBe(true);
  expect(m.present.get("a-contextpatrol")?.state).toBe("running");
  expect(m.present.has("a")).toBe(true);
  expect(existsSync(join(home, ".patrol", "a-contextpatrol"))).toBe(true);
  expect(existsSync(join(home, ".patrol", "b-contextpatrol"))).toBe(false);
});

test("a network of another namespace, or with no label, is refused untouched", async () => {
  const home = installation();
  const other = fakeRuntime(DOCKER, { a: { labels: { "patrol.prefix": "b-contextpatrol" }, state: "ready" } });
  await expect(stackCommands(other.runtime, home, { ...env, PATROL_NAMESPACE: "a" }).ensure()).rejects.toThrow(
    "Network name already in use",
  );
  expect(other.specs).toEqual([]);
  const bare = fakeRuntime(DOCKER, { a: { labels: {}, state: "ready" } });
  await expect(stackCommands(bare.runtime, home, { ...env, PATROL_NAMESPACE: "a" }).ensure()).rejects.toThrow(
    "Network name already in use",
  );
  // The installation without a namespace refuses a homonym with no label too, and reuses only the deploy's network.
  const plain = fakeRuntime(DOCKER, { patrol: { labels: {}, state: "ready" } });
  await expect(stackCommands(plain.runtime, home, env).ensure()).rejects.toThrow("does not carry patrol.prefix=patrol");
  expect(plain.specs).toEqual([]);
  const labelled = fakeRuntime(DOCKER, { patrol: { labels: { "patrol.prefix": "patrol" }, state: "ready" } });
  await stackCommands(labelled.runtime, home, env).ensure();
  expect(labelled.specs.length).toBe(1);
});

test("a container of another namespace is refused, and its image never goes in purge's list", async () => {
  const home = installation();
  const m = fakeRuntime(DOCKER, {
    "a-contextpatrol": {
      labels: { "patrol.prefix": "b-contextpatrol", "org.patrolworks.contextpatrol.image": "b-contextpatrol:abc" },
      state: "running",
    },
  });
  const c = stackCommands(m.runtime, home, { ...env, PATROL_NAMESPACE: "a" });
  await expect(c.ensure()).rejects.toThrow("Container name already in use");
  await expect(c.purge()).rejects.toThrow("Container name already in use");
  expect(m.removed).toEqual([]);
  expect(m.images).toEqual([]);
  const own = fakeRuntime(DOCKER, {
    "a-contextpatrol": {
      labels: { "patrol.prefix": "a-contextpatrol", "org.patrolworks.contextpatrol.image": "b-contextpatrol:abc" },
      state: "running",
    },
  });
  await stackCommands(own.runtime, home, { ...env, PATROL_NAMESPACE: "a" }).purge();
  expect(own.images.flat().includes("b-contextpatrol:abc")).toBe(false);
});
