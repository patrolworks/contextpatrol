/** The read API the Patrol shell consumes: repositories, snapshots and one document, all read-only. */

import { safePath, VERSION } from "@contextpatrol/core/contracts";
import { excluded, redact, supportedFile } from "@contextpatrol/core/source";
import { DocumentTooLarge, mirrorDocument } from "@contextpatrol/mirror-git/blob";
import { mirrorCommit, mirrorCommits, mirrorHistory } from "@contextpatrol/mirror-git/history";
import type { Snapshot, Store } from "@contextpatrol/store";
import { mirrorPath } from "../../contract/contextpatrol/protocol.ts";

export const DEFAULT_PAGE = 20;
export const MAX_PAGE = 100;
export const MAX_DOCUMENT_BYTES = 262_144;
/** Counters per commit are tiny and a commit never changes, so a page is analyzed once, not on every read. */

const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const SHA = /^[0-9a-f]{40}$/;

export type AnalysisSource = (repository: string, sha: string) => Promise<Snapshot>;

export type RepositoriesResponse = {
  repositories: {
    repo: string;
    snapshots: number;
    latest: { sha: string; at: string } | null;
  }[];
};

export type SnapshotsResponse = {
  snapshots: {
    sha: string;
    at: string;
    files: number;
    imports: number;
    cycles: number;
  }[];
  next: string | null;
};

export type SnapshotResponse = {
  sha: string;
  at: string;
  summary: {
    files: number;
    imports: number;
    cycles: number;
    signals: string[];
  };
  documents: { path: string; kind: string; bytes: number }[];
};

const MESSAGES: Record<string, string> = {
  not_found: "No such route",
  method_not_allowed: "Only a read is allowed here",
  invalid_request: "The request is invalid",
  repository_not_found: "Repository unavailable",
  snapshot_not_found: "Snapshot unavailable",
  document_not_found: "Document unavailable",
  document_too_large: "Document exceeds the byte limit",
  service_busy: "The analysis service is busy",
  analysis_failed: "The analysis failed",
};

function error(status: number, code: keyof typeof MESSAGES, headers: Record<string, string> = {}): Response {
  return Response.json({ error: { code, message: MESSAGES[code] ?? code } }, { status, headers });
}

/** Base64url of the last commit of a page: opaque to the client and validated on the way back. */
function encodeCursor(sha: string): string {
  return Buffer.from(sha, "hex").toString("base64url");
}

function decodeCursor(value: string): string | null {
  const bytes = Buffer.from(value, "base64url");
  if (bytes.byteLength !== 20 || bytes.toString("base64url") !== value) return null;
  return bytes.toString("hex");
}

function pageLimit(value: string | null): number | Response {
  if (value === null) return DEFAULT_PAGE;
  if (!/^\d{1,3}$/.test(value)) return error(400, "invalid_request");
  const limit = Number(value);
  return limit >= 1 && limit <= MAX_PAGE ? limit : error(400, "invalid_request");
}

function pageCursor(value: string | null): string | null | Response {
  if (value === null || value === "") return null;
  return decodeCursor(value) ?? error(400, "invalid_request");
}

function repositoryOf(owner: string, name: string): string | Response {
  let decoded: string[];
  try {
    decoded = [owner, name].map((segment) => decodeURIComponent(segment));
  } catch {
    return error(400, "invalid_request");
  }
  const repository = decoded.join("/");
  return REPOSITORY.test(repository) ? repository : error(400, "invalid_request");
}

const busy = (exc: unknown) => exc instanceof Error && /busy/i.test(exc.message);

export function openReadApi(
  mirrors: string,
  repositories: ReadonlySet<string>,
  analysis: AnalysisSource,
  store: Store,
) {
  const mirror = (repository: string) => mirrorPath(mirrors, repository);
  async function listRepositories(): Promise<RepositoriesResponse> {
    const repositoriesList: RepositoriesResponse["repositories"] = [];
    for (const repo of [...repositories].sort()) {
      const history = await mirrorHistory(mirror(repo));
      repositoriesList.push({
        repo,
        snapshots: history?.snapshots ?? 0,
        latest: history?.latest ?? null,
      });
    }
    return { repositories: repositoriesList };
  }

  async function page(repository: string, limit: number, cursor: string | null) {
    const result = await mirrorCommits(mirror(repository), {
      limit,
      cursor: cursor ?? undefined,
    }).catch(() => null);
    if (result === null) return error(404, "repository_not_found");
    const known = await store.listCounts(
      repository,
      result.commits.map((commit) => commit.sha),
      VERSION,
    );
    const snapshots: SnapshotsResponse["snapshots"] = [];
    for (const commit of result.commits) {
      const counts = known.get(commit.sha) ?? (await analysis(repository, commit.sha));
      snapshots.push({
        sha: commit.sha,
        at: commit.at,
        files: counts.files,
        imports: counts.imports,
        cycles: counts.cycles,
      });
    }
    return {
      snapshots,
      next: result.next === null ? null : encodeCursor(result.next),
    } satisfies SnapshotsResponse;
  }

  async function snapshot(repository: string, sha: string): Promise<Response> {
    if (!SHA.test(sha)) return error(404, "snapshot_not_found");
    const commit = await mirrorCommit(mirror(repository), sha);
    if (commit === null) return error(404, "snapshot_not_found");
    const source = await analysis(repository, sha);
    return Response.json({
      sha: commit.sha,
      at: commit.at,
      summary: {
        files: source.files,
        imports: source.imports,
        cycles: source.cycles,
        signals: source.signals,
      },
      documents: source.documents,
    } satisfies SnapshotResponse);
  }

  async function document(repository: string, sha: string, path: string | null): Promise<Response> {
    if (!SHA.test(sha)) return error(404, "snapshot_not_found");
    if (path === null || path === "" || !safePath(path)) {
      return error(400, "invalid_request");
    }
    if (excluded(path) || !supportedFile(path)) {
      return error(404, "document_not_found");
    }
    const commit = await mirrorCommit(mirror(repository), sha);
    if (commit === null) return error(404, "snapshot_not_found");
    try {
      const bytes = await mirrorDocument(mirror(repository), sha, path, MAX_DOCUMENT_BYTES);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      // biome-ignore lint/suspicious/noControlCharactersInRegex: binary content is refused, as in the analyzer.
      if (/[\x00-\x08\x0e-\x1f]/.test(text)) return error(404, "document_not_found");
      return new Response(redact(text), {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    } catch (exc) {
      return exc instanceof DocumentTooLarge ? error(413, "document_too_large") : error(404, "document_not_found");
    }
  }

  async function route(url: URL, method: string): Promise<Response> {
    const parts = url.pathname.split("/").filter((part) => part !== "");
    if (parts[0] !== "v1" || parts[1] !== "repositories") {
      return error(404, "not_found");
    }
    if (method !== "GET") {
      return error(405, "method_not_allowed", { allow: "GET" });
    }
    const rest = parts.slice(2);
    if (rest.length === 0) return Response.json(await listRepositories());
    if (rest.length < 3 || rest[2] !== "snapshots") return error(404, "not_found");
    const repository = repositoryOf(rest[0] ?? "", rest[1] ?? "");
    if (repository instanceof Response) return repository;
    if (!repositories.has(repository)) return error(404, "repository_not_found");
    if (rest.length === 3) {
      const limit = pageLimit(url.searchParams.get("limit"));
      if (limit instanceof Response) return limit;
      const cursor = pageCursor(url.searchParams.get("cursor"));
      if (cursor instanceof Response) return cursor;
      const result = await page(repository, limit, cursor);
      return result instanceof Response ? result : Response.json(result);
    }
    if (rest.length === 4) return snapshot(repository, rest[3] ?? "");
    if (rest.length === 5 && rest[4] === "documents") {
      return document(repository, rest[3] ?? "", url.searchParams.get("path"));
    }
    return error(404, "not_found");
  }

  return {
    async handle(request: Request): Promise<Response> {
      try {
        return await route(new URL(request.url), request.method);
      } catch (exc) {
        return busy(exc) ? error(503, "service_busy") : error(500, "analysis_failed");
      }
    },
  };
}

export type ReadApi = ReturnType<typeof openReadApi>;
