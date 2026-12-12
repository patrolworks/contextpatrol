/**
 * The installation's two private sources: `contextpatrol.yaml` (what it decides, closed schema) and
 * `contextpatrol-secrets.env` (credentials, `PATROL_CONTEXTPATROL_<NOME>`). Nothing here goes into an argument or a log.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { repositoryName } from "../../../contract/contextpatrol/protocol.ts";
import { installationNames, type RuntimeKind } from "../../../contract/runtime/index.ts";

export const CONFIG_FILE = "contextpatrol.yaml";
export const SECRETS_FILE = "contextpatrol-secrets.env";

/** What `docsUrl` names: an http(s) documentation endpoint, with no credential inside it. */
export function isDocsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

const schema = z.strictObject({
  mirrors: z.string().refine(isAbsolute, "mirrors must be an absolute path"),
  repositories: z.array(repositoryName).min(1),
  docsUrl: z.string().refine(isDocsUrl, "docsUrl must be an http(s) URL without credentials").optional(),
});
const document = z.strictObject({ contextpatrol: schema });

export type ContextSettings = z.infer<typeof schema>;

/** The loopback answer of a plain run; the unit's environment replaces it with the address the deploy chose. */
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 3212;

/** The API address comes from the installation: only PATROL_CONTEXTPATROL_HOST and PATROL_CONTEXTPATROL_PORT name it. */
export function address(env: Record<string, string | undefined> = process.env): { host: string; port: number } {
  const host = (env.PATROL_CONTEXTPATROL_HOST ?? "").trim();
  if (host !== "" && !/^[A-Za-z0-9.:-]+$/.test(host)) throw new Error("PATROL_CONTEXTPATROL_HOST is not an address");
  const raw = (env.PATROL_CONTEXTPATROL_PORT ?? "").trim();
  if (raw !== "" && (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535))
    throw new Error("PATROL_CONTEXTPATROL_PORT is not a port");
  return { host: host === "" ? DEFAULT_HOST : host, port: raw === "" ? DEFAULT_PORT : Number(raw) };
}

const names = ["PATROL_CONTEXTPATROL_DATABASE_URL", "PATROL_CONTEXTPATROL_TOKEN"] as const;
export type ContextSecrets = Partial<Record<(typeof names)[number], string>>;

/** Where the family keeps the module documents: `XDG_CONFIG_HOME` or `~/.config`, in the `patrol` folder. */
export function configDir(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  return join(env.XDG_CONFIG_HOME ?? join(home, ".config"), "patrol");
}

export function parseSettings(text: string): ContextSettings {
  try {
    return document.parse(parse(text)).contextpatrol;
  } catch (error) {
    const reason =
      error instanceof z.ZodError ? error.issues.map((issue) => issue.message).join("; ") : "not a document";
    throw new Error(`${CONFIG_FILE}: ${reason}`);
  }
}

export function loadSettings(dir: string = configDir()): ContextSettings {
  const path = join(dir, CONFIG_FILE);
  if (!existsSync(path)) throw new Error(`write ${path} first`);
  return parseSettings(readFileSync(path, "utf8"));
}

export function parseSecrets(text: string): ContextSecrets {
  const known: readonly string[] = names;
  const found: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Z0-9_]+)=(\S+)$/.exec(line);
    const key = match?.[1];
    const value = match?.[2];
    if (!key || !value || !known.includes(key) || Object.hasOwn(found, key))
      throw new Error(`${SECRETS_FILE}: only PATROL_CONTEXTPATROL_<NAME> secrets, none repeated or empty`);
    found[key] = value;
  }
  const secrets: ContextSecrets = {};
  for (const name of names) {
    const value = found[name];
    if (value !== undefined) secrets[name] = value;
  }
  return secrets;
}

export function loadSecrets(dir: string = configDir()): ContextSecrets {
  const path = join(dir, SECRETS_FILE);
  const secret = statSync(path);
  if (!secret.isFile() || (secret.mode & 0o777) !== 0o600 || (process.getuid?.() ?? secret.uid) !== secret.uid)
    throw new Error(`${SECRETS_FILE}: must be a private file of the current user, mode 0600`);
  return parseSecrets(readFileSync(path, "utf8"));
}

/** The port PostgreSQL answers on inside its container; the URL's own port is the host publish. */
export const POSTGRES_PORT = 5432;

/**
 * The names of this installation: `PATROL_NAMESPACE` (empty or absent is the single, unnamespaced installation) picks the
 * base network, the PostgreSQL container and the module's own container. `installationNames` is the one place they are made.
 */
export function installation(env: Record<string, string | undefined> = process.env) {
  const names = installationNames((env.PATROL_NAMESPACE ?? "").trim() || undefined);
  const namespaced = names.servicePrefix !== "";
  return {
    ...names,
    namespaced,
    /** The value of the ownership label on what this module creates. */
    mark: namespaced ? `${names.prefix}-contextpatrol` : "contextpatrol",
    /** The module's directory under `~/.patrol`: the established one without a namespace. */
    folder: namespaced ? `${names.prefix}-contextpatrol` : "contextpatrol",
  };
}

/** The host port the deploy publishes the API on: `PATROL_LISTEN_PORT` when present, otherwise the address of the unit. */
export function hostPort(env: Record<string, string | undefined> = process.env): number {
  const raw = (env.PATROL_LISTEN_PORT ?? "").trim();
  if (raw === "") return address(env).port;
  if (!/^[0-9]+$/.test(raw) || Number(raw) < 1 || Number(raw) > 65535)
    throw new Error("PATROL_LISTEN_PORT is not a port");
  return Number(raw);
}

/**
 * The URL the deploy provisions names the host's loopback — inside a container that is the container itself.
 * On the shared network docker answers for the container by name; the Apple engine only by the address it reports.
 * A URL that already names something else (a development override) passes through untouched.
 */
export function containerDatabaseUrl(
  url: string,
  kind: RuntimeKind,
  address: string | null,
  postgres: string = installationNames().postgres,
): string {
  const parsed = new URL(url);
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return url;
  const host = kind === "docker" ? postgres : address;
  if (host === null) throw new Error(`${postgres} answers on no address: start the base before this module`);
  parsed.hostname = host;
  // Inside the network the engine's published port means nothing: PostgreSQL listens on its own.
  parsed.port = String(POSTGRES_PORT);
  return parsed.toString().replace(/\/$/, "");
}
