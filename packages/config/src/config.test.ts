import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  address,
  configDir,
  containerDatabaseUrl,
  DEFAULT_HOST,
  DEFAULT_PORT,
  hostPort,
  installation,
  isDocsUrl,
  loadSecrets,
  loadSettings,
  parseSecrets,
  parseSettings,
} from "./index.ts";

const home = mkdtempSync(join(tmpdir(), "contextpatrol-config-"));
afterEach(() => rmSync(home, { recursive: true, force: true }));

const document = (extra = "") =>
  `contextpatrol:\n  mirrors: /srv/contextpatrol/mirrors\n  repositories: [acme/app]\n${extra}`;

test("the settings document keeps its defaults and refuses unknown keys", () => {
  expect(parseSettings(document()).mirrors).toBe("/srv/contextpatrol/mirrors");
  expect(parseSettings(document("  docsUrl: https://docs.example.test\n")).docsUrl).toBe("https://docs.example.test");
  expect(() => parseSettings(document("  mirror: /typo\n"))).toThrow("contextpatrol.yaml");
  expect(() => parseSettings(document("  port: 3212\n"))).toThrow("contextpatrol.yaml");
  expect(() => parseSettings(document("  host: 127.0.0.1\n"))).toThrow("contextpatrol.yaml");
});

test("the settings document needs absolute mirrors and a non-empty allowlist", () => {
  expect(() => parseSettings("contextpatrol:\n  mirrors: relative\n  repositories: [acme/app]\n")).toThrow(
    "contextpatrol.yaml",
  );
  expect(() => parseSettings("contextpatrol:\n  mirrors: /srv/m\n  repositories: []\n")).toThrow("contextpatrol.yaml");
});

test("docsUrl names an http(s) documentation endpoint with no credential in it", () => {
  expect(isDocsUrl("https://docs.example.test/library")).toBe(true);
  expect(isDocsUrl("http://docs.example.test")).toBe(true);
  for (const bad of ["ftp://docs.example.test", "https://user:pass@127.0.0.1:8080", "docs.example.test", ""])
    expect([bad, isDocsUrl(bad)]).toEqual([bad, false]);
});

test("the API address comes from the unit's environment alone", () => {
  expect(address({})).toEqual({ host: DEFAULT_HOST, port: DEFAULT_PORT });
  expect(address({ PATROL_CONTEXTPATROL_HOST: "127.0.0.1", PATROL_CONTEXTPATROL_PORT: "3111" })).toEqual({
    host: "127.0.0.1",
    port: 3111,
  });
  expect(() => address({ PATROL_CONTEXTPATROL_PORT: "311; rm" })).toThrow("PATROL_CONTEXTPATROL_PORT");
  expect(() => address({ PATROL_CONTEXTPATROL_HOST: "bad host" })).toThrow("PATROL_CONTEXTPATROL_HOST");
});

test("the loopback database URL becomes the container's view of the base network", () => {
  const url = "postgres://ctx:secret@127.0.0.1:5432/contextpatrol";
  // docker answers for the container by name on the shared network.
  expect(containerDatabaseUrl(url, "docker", null)).toBe("postgres://ctx:secret@patrol-postgres:5432/contextpatrol");
  // apple only routes by the address the engine reports.
  expect(containerDatabaseUrl(url, "apple", "10.0.0.22")).toBe("postgres://ctx:secret@10.0.0.22:5432/contextpatrol");
  // no address to lean on: the base is simply not there.
  expect(() => containerDatabaseUrl(url, "apple", null)).toThrow("start the base");
  // the published host port is not the port inside the container: it always becomes 5432.
  expect(containerDatabaseUrl("postgres://ctx:secret@127.0.0.1:5433/contextpatrol", "docker", null)).toBe(
    "postgres://ctx:secret@patrol-postgres:5432/contextpatrol",
  );
  expect(containerDatabaseUrl("postgres://ctx:secret@localhost:5433/contextpatrol", "apple", "10.0.0.22")).toBe(
    "postgres://ctx:secret@10.0.0.22:5432/contextpatrol",
  );
  // a development URL that already names a host passes through untouched, port included.
  expect(containerDatabaseUrl("postgres://u:p@example.com:5433/x", "apple", null)).toBe(
    "postgres://u:p@example.com:5433/x",
  );
});

test("the secrets file takes PATROL_CONTEXTPATROL_<NAME> values and nothing else", () => {
  const secrets = parseSecrets(
    "# one line each\nPATROL_CONTEXTPATROL_TOKEN=<token>\nPATROL_CONTEXTPATROL_DATABASE_URL=postgres://x\n",
  );
  expect(secrets.PATROL_CONTEXTPATROL_TOKEN).toBe("<token>");
  expect(Object.keys(secrets).sort()).toEqual(["PATROL_CONTEXTPATROL_DATABASE_URL", "PATROL_CONTEXTPATROL_TOKEN"]);
  expect(() => parseSecrets("CONTEXTPATROL_PORT=3212\n")).toThrow("contextpatrol-secrets.env");
  expect(() => parseSecrets("PATROL_CONTEXTPATROL_TOKEN=one\nPATROL_CONTEXTPATROL_TOKEN=two\n")).toThrow(
    "contextpatrol-secrets.env",
  );
});

test("the secrets file must stay private", () => {
  mkdirSync(join(home, "patrol"), { recursive: true });
  const path = join(home, "patrol", "contextpatrol-secrets.env");
  writeFileSync(path, "PATROL_CONTEXTPATROL_TOKEN=<token>\n", { mode: 0o600 });
  expect(loadSecrets(join(home, "patrol")).PATROL_CONTEXTPATROL_TOKEN).toBe("<token>");
  chmodSync(path, 0o644);
  expect(() => loadSecrets(join(home, "patrol"))).toThrow("0600");
});

test("the settings file is found in the patrol configuration directory", () => {
  expect(configDir({}, home)).toBe(join(home, ".config", "patrol"));
  expect(configDir({ XDG_CONFIG_HOME: join(home, "xdg") }, home)).toBe(join(home, "xdg", "patrol"));
  expect(() => loadSettings(join(home, "nowhere"))).toThrow("contextpatrol.yaml");
});

test("the installation's names follow PATROL_NAMESPACE, and the host port PATROL_LISTEN_PORT", () => {
  expect(installation({}).context).toBe("patrol-contextpatrol");
  expect(installation({ PATROL_NAMESPACE: "" })).toMatchObject({
    network: "patrol",
    postgres: "patrol-postgres",
    folder: "contextpatrol",
  });
  expect(installation({ PATROL_NAMESPACE: "ci-4821" })).toMatchObject({
    network: "ci-4821",
    postgres: "ci-4821-postgres",
    context: "ci-4821-contextpatrol",
    folder: "ci-4821-contextpatrol",
  });
  expect(() => installation({ PATROL_NAMESPACE: "Bad Name" })).toThrow();
  expect(hostPort({})).toBe(DEFAULT_PORT);
  expect(hostPort({ PATROL_CONTEXTPATROL_PORT: "3111" })).toBe(3111);
  expect(hostPort({ PATROL_CONTEXTPATROL_PORT: "3111", PATROL_LISTEN_PORT: "4000" })).toBe(4000);
  expect(() => hostPort({ PATROL_LISTEN_PORT: "99999" })).toThrow("PATROL_LISTEN_PORT");
  expect(containerDatabaseUrl("postgres://u:p@127.0.0.1:5433/x", "docker", null, "ci-4821-postgres")).toBe(
    "postgres://u:p@ci-4821-postgres:5432/x",
  );
});
