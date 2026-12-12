#!/usr/bin/env bun
/**
 * The container installation of ContextPatrol: `bun run stack <install|upgrade|rollback|run|verify|stop|status|purge>`.
 * The engine is the shared runtime port (`--runtime auto|apple|docker`): this file never names a container CLI.
 */
import { chmodSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  address,
  CONFIG_FILE,
  configDir,
  containerDatabaseUrl,
  DEFAULT_PORT,
  hostPort,
  installation,
  loadSecrets,
  loadSettings,
  SECRETS_FILE,
} from "@contextpatrol/config";
import { stringify } from "yaml";
import {
  type ContainerInfo,
  type ContainerRuntime,
  isRuntimeKind,
  mine,
  PREFIX_LABEL,
  type Result,
  type RuntimeChoice,
  type RuntimeKind,
  runtimeOf,
} from "../contract/runtime/index.ts";

const IMAGE_LABEL = "org.patrolworks.contextpatrol.image";
const ROOT = resolve(import.meta.dir, "..");
const BUILD_TIMEOUT_MS = 30 * 60 * 1000;
/** `verify` waits for a container that is still starting: three minutes, unless the environment narrows it. */
const VERIFY_ATTEMPTS = 90;
const VERIFY_PAUSE_MS = 2000;

const USAGE = `usage: bun run stack [--runtime auto|apple|docker] <command>
  install                  prepare this commit: the image and the container's settings
  run                      the service unit's supervisor: bring the container up, stay with it, stop it on a signal
  upgrade                  build this commit; the unit comes up on it
  rollback                 build the release the link points at again
  stop | status | verify
  purge                    remove the container, the images and this module's directory; the mirrors stay the operator's`;

const VERBS = ["install", "upgrade", "rollback", "run", "stop", "status", "verify", "purge"];

/** One engine command, with nothing of this process's environment beyond the path and the home. */
async function execute(argv: readonly string[], options: { timeoutMs?: number } = {}): Promise<Result> {
  const child = Bun.spawn([...argv], {
    cwd: ROOT,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      ...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }),
      ...(process.env.DOCKER_HOST === undefined ? {} : { DOCKER_HOST: process.env.DOCKER_HOST }),
    },
  });
  const timer = setTimeout(() => child.kill(), options.timeoutMs ?? 5 * 60 * 1000);
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const code = await child.exited;
  clearTimeout(timer);
  return { code, out, err };
}

/** A private file, even when it already existed with another mode. */
function writePrivate(path: string, contents: string): void {
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** How long `verify` waits for the health route: the environment of a test narrows the three minutes. */
export function verifyBudget(env: Record<string, string | undefined> = process.env): {
  attempts: number;
  pauseMs: number;
} {
  return {
    attempts: Number(env.PATROL_CONTEXTPATROL_VERIFY_ATTEMPTS) || VERIFY_ATTEMPTS,
    pauseMs: Number(env.PATROL_CONTEXTPATROL_VERIFY_PAUSE_MS) || VERIFY_PAUSE_MS,
  };
}

/**
 * The user the container's process runs as. A bind mount keeps the owner it has on the host, and both documents this
 * service reads refuse a file that is not the current user's own — so on the docker runtime the container has to be the
 * user that installs it. The Apple runtime maps the host's users into the container by itself and is left alone.
 */
export function containerUser(kind: RuntimeKind): string | undefined {
  if (kind !== "docker") return undefined;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  return uid === undefined || gid === undefined ? undefined : `${uid}:${gid}`;
}

/** Everything the container needs, described to the runtime port; the configuration lives under `home`. */
export function stackCommands(
  runtime: ContainerRuntime,
  home: string = homedir(),
  env: Record<string, string | undefined> = process.env,
) {
  const dir = configDir(env, home);
  const config = loadSettings(dir);
  const secrets = loadSecrets(dir);
  if (!secrets.PATROL_CONTEXTPATROL_TOKEN || !secrets.PATROL_CONTEXTPATROL_DATABASE_URL)
    throw new Error(`${SECRETS_FILE}: a ContextPatrol installation needs a token and a database URL`);
  // The mirrors folder is not checked here: an install prepares the release before the deploy creates it.

  // Every name comes from the installation's namespace; without one they are the established ones.
  const names = installation(env);
  const NAME = names.context;
  const moduleDir = join(home, ".patrol", names.folder);
  const configHome = join(moduleDir, "patrol");
  const containerEnv = join(moduleDir, "container.env");
  const mark = { [PREFIX_LABEL]: names.mark };

  /** The release this checkout is: the image name the installation runs. */
  function imageTag(): string {
    const git = Bun.spawnSync(["git", "-C", ROOT, "rev-parse", "--short=12", "HEAD"]);
    if (git.exitCode !== 0) throw new Error("ContextPatrol release SHA missing");
    return `${NAME}:${git.stdout.toString().trim()}`;
  }

  /** The loopback URL of the deploy, as the containers see it on the base network. */
  async function forContainers(): Promise<string> {
    const raw = secrets.PATROL_CONTEXTPATROL_DATABASE_URL ?? "";
    let address = null as string | null;
    if (runtime.kind === "apple" && /@(127\.0\.0\.1|localhost)/.test(raw))
      address = (await runtime.inspect(names.postgres))?.address ?? null;
    return containerDatabaseUrl(raw, runtime.kind, address, names.postgres);
  }

  /** Settings, secrets, image: everything running needs, without running it. */
  async function prepare(build: boolean): Promise<string> {
    let image = "";
    if (build) {
      image = imageTag();
      await runtime.build(image, ROOT, { labels: mark });
    }
    mkdirSync(configHome, { recursive: true, mode: 0o700 });
    chmodSync(configHome, 0o700);
    writePrivate(
      join(configHome, CONFIG_FILE),
      stringify({
        contextpatrol: {
          mirrors: "/mirrors",
          repositories: [...config.repositories],
          ...(config.docsUrl === undefined ? {} : { docsUrl: config.docsUrl }),
        },
      }),
    );
    writePrivate(
      join(configHome, SECRETS_FILE),
      `PATROL_CONTEXTPATROL_TOKEN=${secrets.PATROL_CONTEXTPATROL_TOKEN}\n` +
        `PATROL_CONTEXTPATROL_DATABASE_URL=${await forContainers()}\n`,
    );
    // Inside the container the service binds everywhere; the publish keeps it loopback on the host.
    writePrivate(
      containerEnv,
      "XDG_CONFIG_HOME=/etc\nPATROL_CONTEXTPATROL_HOST=0.0.0.0\nPATROL_CONTEXTPATROL_PORT=" +
        String(DEFAULT_PORT) +
        "\n",
    );
    return image === "" ? imageTag() : image;
  }

  /** The unit's environment: the address the deploy gave this module, published on loopback. */
  function published(): string {
    return `${address(env).host}:${hostPort(env)}:${DEFAULT_PORT}`;
  }

  async function present(): Promise<ContainerInfo | null> {
    const found = await runtime.inspect(NAME);
    if (found && !mine(found, names.mark)) throw new Error("Container name already in use");
    return found;
  }

  /**
   * The network is shared by the installation's modules, so its label is the installation's prefix or this module's own
   * mark. A homonym without a label, or with another installation's, is somebody else's and is refused untouched.
   */
  async function network(): Promise<void> {
    const found = await runtime.inspectNetwork(names.network);
    if (found === null) {
      await runtime.network(names.network, { labels: mark });
      return;
    }
    const owner = found.labels[PREFIX_LABEL];
    if (owner === undefined || (owner !== names.mark && owner !== names.prefix))
      throw new Error(
        `Network name already in use: ${names.network} does not carry ${PREFIX_LABEL}=${names.prefix}; ` +
          "remove it, or choose another namespace",
      );
  }

  /** Idempotent bring-up: the container of this release, running, on the address of the unit. */
  async function ensure(): Promise<void> {
    // The container mounts the mirrors folder, so this is what needs the folder the deploy creates.
    if (!existsSync(config.mirrors) || !statSync(config.mirrors).isDirectory())
      throw new Error(`ContextPatrol mirror directory missing: ${config.mirrors}`);
    const image = await prepare(false);
    await network();
    const found = await present();
    if (found?.running && found.labels[IMAGE_LABEL] === image) return;
    if (found) await runtime.remove(NAME);
    const user = containerUser(runtime.kind);
    await runtime.run({
      name: NAME,
      image,
      network: names.network,
      envFile: containerEnv,
      publish: [published()],
      mounts: [
        { source: config.mirrors, target: "/mirrors", readOnly: true },
        { source: configHome, target: "/etc/patrol", readOnly: true },
      ],
      cpus: 1,
      memoryMb: 512,
      ...(user === undefined ? {} : { user }),
      labels: { ...mark, [IMAGE_LABEL]: image },
    });
  }

  async function stop(): Promise<void> {
    if (!(await present())) return;
    await runtime.stop(NAME);
    await runtime.remove(NAME);
  }

  /** Answers with why the container went down, once it stops running. */
  async function watch(intervalMs = 3000): Promise<string> {
    for (;;) {
      const found = await present();
      if (!found?.running) return `${NAME} is ${found ? "stopped" : "gone"}`;
      await Bun.sleep(intervalMs);
    }
  }

  /** Everything the stack made and nothing else: the container, the images it ran and this module's directory. */
  async function purge(): Promise<void> {
    const found = await present();
    if (found) {
      await runtime.stop(NAME);
      await runtime.remove(NAME);
    }
    const previous = found?.labels[IMAGE_LABEL] ?? "";
    // The tag carries the container's name, so an image of another namespace is never in this list.
    const images = [...new Set([imageTag(), previous].filter((tag) => tag.startsWith(`${NAME}:`)))];
    await runtime.imageRemove(images);
    // The repository mirrors belong to the operator: purge never touches them, only this namespace's directory.
    rmSync(moduleDir, { recursive: true, force: true });
  }

  async function status(): Promise<string[]> {
    const found = await present();
    const image = found?.labels[IMAGE_LABEL] ?? "";
    return [`${NAME} ${found === null ? "absent" : found.running ? `running ${image}` : "stopped"}`];
  }

  async function verify(): Promise<void> {
    const listening = { host: address(env).host, port: hostPort(env) };
    // Right after an install the container is still starting: keep asking until the budget runs out.
    const { attempts, pauseMs } = verifyBudget(env);
    for (let attempt = 0; attempt < attempts; attempt++) {
      const healthy = await fetch(`http://${listening.host}:${listening.port}/health`, {
        signal: AbortSignal.timeout(500),
      }).then(
        (response) => response.ok,
        () => false,
      );
      if (healthy) return;
      await Bun.sleep(pauseMs);
    }
    throw new Error("ContextPatrol health check failed");
  }

  return { prepare, ensure, stop, purge, watch, status, verify, published, imageTag };
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: { runtime: { type: "string" } },
  });
  const [command = ""] = positionals;
  if (!VERBS.includes(command)) {
    console.error(USAGE);
    return 2;
  }
  const choice = values.runtime ?? "auto";
  if (choice !== "auto" && !isRuntimeKind(choice)) {
    console.error(`--runtime is auto, apple or docker, not ${choice}`);
    return 2;
  }
  const c = stackCommands(runtimeOf(choice as RuntimeChoice, execute));
  if (command === "install") await c.prepare(true);
  else if (command === "upgrade") await c.prepare(true);
  else if (command === "rollback") await c.prepare(true);
  else if (command === "stop") await c.stop();
  else if (command === "purge") await c.purge();
  else if (command === "status") console.log((await c.status()).join("\n"));
  else if (command === "verify") {
    await c.verify();
    console.log("the stack is healthy");
  } else if (command === "run") {
    // The unit's supervisor: handlers first, so a stop that arrives while coming up takes it down too.
    const halt = async () => {
      try {
        await c.stop();
      } catch (error) {
        console.error(`stop: ${(error as Error).message}`);
      }
      process.exit(0);
    };
    process.once("SIGTERM", () => void halt());
    process.once("SIGINT", () => void halt());
    await c.ensure();
    const why = await c.watch();
    console.error(`the container went down on its own: ${why}`);
    return 1;
  }
  return 0;
}

if (import.meta.main)
  process.exit(
    await main(process.argv.slice(2)).catch((error: Error) => {
      console.error(error.message);
      return 1;
    }),
  );
