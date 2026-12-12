import { PROTOCOL_VERSION, parseQuery, VERSION } from "@contextpatrol/core/contracts";
import { type Analysis, analyze, selectContext } from "@contextpatrol/core/query";
import { mirrorCommit } from "@contextpatrol/mirror-git/history";
import { withSnapshot } from "@contextpatrol/mirror-git/snapshot";
import type { Snapshot, Store } from "@contextpatrol/store";
import {
  type ContextRequest,
  type ContextResponse,
  mirrorPath,
  renderContext,
} from "../../contract/contextpatrol/protocol.ts";

const MAX_ANALYSES = 4;
let activeAnalyses = 0;

/** The languages whose imports become graph edges, and those the analysis reads without a graph. */
const GRAPH_LANGUAGES = new Set(["javascript", "typescript", "python", "go", "rust"]);
const LEXICAL_LANGUAGES = new Set(["java", "sh", "vue", "svelte"]);

function coverageOf(files: readonly { language: string }[]) {
  const graph = new Set<string>();
  const lexical = new Set<string>();
  for (const { language } of files) {
    if (GRAPH_LANGUAGES.has(language)) graph.add(language);
    else if (LEXICAL_LANGUAGES.has(language)) lexical.add(language);
  }
  return { graph: [...graph].sort(), lexical: [...lexical].sort() };
}

/** One bounded analysis per repository, commit and analyzer version, shared by every reader. */
function openFullAnalysis(mirrors: string, repositories: ReadonlySet<string>, snapshot = withSnapshot) {
  const running = new Map<string, Promise<Analysis>>();

  function analysis(repository: string, sha: string): Promise<Analysis> {
    if (!repositories.has(repository)) throw new Error("Repository unavailable");
    const key = JSON.stringify([repository, sha, VERSION]);
    const existing = running.get(key);
    if (existing) return existing;
    if (activeAnalyses >= MAX_ANALYSES) throw new Error("ContextPatrol busy");
    const mirror = mirrorPath(mirrors, repository);
    activeAnalyses++;
    const pending = Promise.resolve()
      .then(() =>
        snapshot(mirror, sha, async (root, truncated) => {
          const analysis = await analyze(root);
          if (truncated) analysis.diagnostics.add("Snapshot omitted files outside analysis limits.", true);
          return analysis;
        }),
      )
      .finally(() => {
        running.delete(key);
        activeAnalyses--;
      });
    running.set(key, pending);
    return pending;
  }

  return analysis;
}

export function openAnalysis(
  mirrors: string,
  repositories: ReadonlySet<string>,
  store: Store,
  snapshot = withSnapshot,
) {
  const full = openFullAnalysis(mirrors, repositories, snapshot);
  const running = new Map<string, Promise<Snapshot>>();
  return async (repository: string, sha: string): Promise<Snapshot> => {
    if (!repositories.has(repository)) throw new Error("Repository unavailable");
    const key = JSON.stringify([repository, sha]);
    const pending = running.get(key);
    if (pending) return pending;
    const task = (async () => {
      const known = await store.findSnapshot(repository, sha, VERSION);
      if (known) return known;
      const commit = await mirrorCommit(mirrorPath(mirrors, repository), sha);
      if (!commit) throw new Error("Snapshot unavailable");
      const source = await full(repository, sha);
      const item: Snapshot = {
        repository,
        sha,
        committedAt: commit.at,
        analyzerVersion: VERSION,
        files: source.files.length,
        imports: source.graph.edges.length,
        cycles: source.graph.cycles.length,
        signals: [...source.signals].sort(),
        documents: source.files
          .map((file) => ({
            path: file.path,
            kind: file.language,
            bytes: Buffer.byteLength(file.content),
          }))
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      };
      await store.saveSnapshot(item);
      return (await store.findSnapshot(repository, sha, VERSION)) ?? item;
    })().finally(() => running.delete(key));
    running.set(key, task);
    return task;
  };
}

export function openContext(mirrors: string, repositories: ReadonlySet<string>, snapshot = withSnapshot) {
  const analysis = openFullAnalysis(mirrors, repositories, snapshot);
  return async ({ repository, commitSha, task, maxBytes, profile }: ContextRequest): Promise<ContextResponse> => {
    const source = await analysis(repository, commitSha);
    const result = selectContext(
      source,
      parseQuery({
        protocolVersion: PROTOCOL_VERSION,
        root: mirrors,
        profile,
        task,
        budget: { maxBytes, maxFiles: 12 },
      }),
    );
    const response: ContextResponse = {
      commitSha,
      files: result.files.map(({ path, language, reasons, excerpt }) => ({
        path,
        language,
        references: reasons,
        ...(excerpt === undefined ? {} : { excerpt }),
      })),
      imports: result.graph.edges.map(({ from, to }) => ({ from, to })),
      truncated: result.stats.truncated,
      coverage: coverageOf(source.files),
    };
    while (Buffer.byteLength(renderContext(response)) > maxBytes) {
      response.truncated = true;
      const last = response.files.at(-1);
      if (!last) throw new Error("Context exceeds byte limit");
      if (last.excerpt !== undefined) {
        delete last.excerpt;
      } else {
        response.files.pop();
        response.imports = response.imports.filter(({ from, to }) => from !== last.path && to !== last.path);
      }
    }
    return response;
  };
}
