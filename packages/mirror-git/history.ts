import { gitText } from "./git.ts";

export type MirrorCommit = { sha: string; at: string };

const LINE = /^([0-9a-f]{40})\t(\d+)$/;

/** A commit timestamp as UTC ISO 8601, without a fractional part, as the read API contract states. */
export function commitTime(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function parse(output: string): MirrorCommit[] {
  if (output === "") return [];
  return output.split("\n").map((line) => {
    const match = LINE.exec(line);
    if (!match?.[1] || !match[2]) throw new Error("Mirror history unavailable");
    return { sha: match[1], at: commitTime(Number(match[2])) };
  });
}

/** One page of commits, newest first; `next` continues from the last commit of this page. */
export async function mirrorCommits(
  mirror: string,
  options: { limit: number; cursor?: string | undefined },
): Promise<{ commits: MirrorCommit[]; next: string | null }> {
  const skip = options.cursor === undefined ? 1 : 2;
  const output = await gitText(mirror, [
    "log",
    `--max-count=${options.limit + skip}`,
    "--format=%H%x09%ct",
    options.cursor ?? "HEAD",
    "--",
  ]);
  const rows = parse(output);
  if (options.cursor !== undefined) {
    if (rows[0]?.sha !== options.cursor) throw new Error("Mirror history unavailable");
    rows.shift();
  }
  const commits = rows.slice(0, options.limit);
  return {
    commits,
    next: rows.length > commits.length ? (commits.at(-1)?.sha ?? null) : null,
  };
}

export async function mirrorCommit(mirror: string, revision: string): Promise<MirrorCommit | null> {
  try {
    const [first] = parse(await gitText(mirror, ["log", "--max-count=1", "--format=%H%x09%ct", revision, "--"]));
    return first ?? null;
  } catch {
    return null;
  }
}

/** The newest commit and the number of snapshots, or nulls when the mirror is missing or empty. */
export async function mirrorHistory(mirror: string): Promise<{ latest: MirrorCommit; snapshots: number } | null> {
  try {
    const latest = await mirrorCommit(mirror, "HEAD");
    if (latest === null) return null;
    const count = Number(await gitText(mirror, ["rev-list", "--count", "HEAD"]));
    if (!Number.isSafeInteger(count) || count < 1) return null;
    return { latest, snapshots: count };
  } catch {
    return null;
  }
}
