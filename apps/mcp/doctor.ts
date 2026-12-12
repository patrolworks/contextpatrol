#!/usr/bin/env bun
/**
 * `lifecycle.doctor`: the proof that this module serves what the installation configures. Every configured repository
 * has a mirror whose `HEAD` the service resolves, with at least one commit, read back from `/v1/repositories`.
 * One line per repository, `ok` or `FAIL` with the reason, and exit 1 when one failed. Neither the credential nor a
 * path of this machine reaches the output.
 */
import { address, configDir, loadSecrets, loadSettings, SECRETS_FILE } from "@contextpatrol/config";
import { z } from "zod";

/** One configured repository as this doctor sees it: `problem` is null once the service proves it. */
export type RepositoryCheck = {
  repository: string;
  snapshots: number;
  latest: string | null;
  problem: string | null;
};

const TIMEOUT_MS = 10_000;
const SHORT_SHA = 12;

/** The listing route of the read API, as `contract/contextpatrol/read-api.md` states it. */
const listing = z.object({
  repositories: z.array(
    z.object({
      repo: z.string(),
      snapshots: z.number(),
      latest: z.object({ sha: z.string(), at: z.string() }).nullable(),
    }),
  ),
});

const found = (
  repository: string,
  snapshots: number,
  latest: string | null,
  problem: string | null,
): RepositoryCheck => ({ repository, snapshots, latest, problem });

/** Nothing is proved, so every configured repository carries the same fault of the service. */
const unproven = (repositories: readonly string[], problem: string): RepositoryCheck[] =>
  repositories.map((repository) => found(repository, 0, null, problem));

/**
 * One read of `/v1/repositories`: what the running service proves about each of `repositories`, in the order given.
 * A service that refuses or does not answer proves nothing, so the fault is the same for all of them.
 */
export async function checkRepositories(options: {
  url: string;
  token: string;
  repositories: readonly string[];
  request?: typeof fetch;
}): Promise<RepositoryCheck[]> {
  const send = options.request ?? fetch;
  let response: Response;
  try {
    response = await send(
      new Request(`${options.url}/v1/repositories`, {
        headers: { authorization: `Bearer ${options.token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }),
    );
  } catch {
    return unproven(options.repositories, "the service does not answer");
  }
  if (!response.ok) return unproven(options.repositories, `the service answered ${response.status}`);
  const answered = listing.safeParse(await response.json().catch(() => null));
  if (!answered.success) return unproven(options.repositories, "the service answered no repository listing");

  const served = new Map(answered.data.repositories.map((entry) => [entry.repo, entry]));
  return options.repositories.map((repository) => {
    const entry = served.get(repository);
    if (entry === undefined) return found(repository, 0, null, "the service does not serve it");
    // A mirror the service lists but reads no commit of: absent, empty, or with its HEAD on an unborn branch.
    if (entry.latest === null) return found(repository, entry.snapshots, null, "the mirror resolves no HEAD commit");
    if (entry.snapshots < 1) return found(repository, entry.snapshots, entry.latest.sha, "the mirror holds no commit");
    return found(repository, entry.snapshots, entry.latest.sha, null);
  });
}

/** One line per repository, in the shape the family's doctor prints: `ok`, or `FAIL` with the reason. */
export function doctorLines(checks: readonly RepositoryCheck[]): string[] {
  return checks.map((check) =>
    check.problem !== null
      ? `FAIL ${check.repository}: ${check.problem}`
      : `ok ${check.repository}: ${check.snapshots} ${check.snapshots === 1 ? "commit" : "commits"}, ` +
        `HEAD ${check.latest?.slice(0, SHORT_SHA)}`,
  );
}

async function main(): Promise<number> {
  const dir = configDir();
  const settings = loadSettings(dir);
  const token = loadSecrets(dir).PATROL_CONTEXTPATROL_TOKEN;
  if (token === undefined) throw new Error(`${SECRETS_FILE}: a ContextPatrol installation needs a token`);
  const listening = address();
  const checks = await checkRepositories({
    url: `http://${listening.host}:${listening.port}`,
    token,
    repositories: settings.repositories,
  });
  for (const line of doctorLines(checks)) console.log(line);
  return checks.some((check) => check.problem !== null) ? 1 : 0;
}

if (import.meta.main)
  process.exit(
    await main().catch((error: Error) => {
      console.error(error.message);
      return 1;
    }),
  );
