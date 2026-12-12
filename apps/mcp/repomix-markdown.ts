import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { withSnapshot } from "@contextpatrol/mirror-git/snapshot";
import { mergeConfigs, pack, setLogLevel } from "repomix";
import {
  MAX_CONTEXT_BYTES,
  type RepoDocsRequest,
  type RepoDocsResponse,
  renderDocumentation,
  repositoryDocumentationRequest,
} from "../../contract/contextpatrol/protocol.ts";
import { DocumentationError } from "./documentation.ts";

setLogLevel(-1);

const OUTPUT_NAME = ".contextpatrol-repomix.md";
const PACK_LIMIT = 2;

export interface PackedMarkdown {
  markdown: string;
  truncated: boolean;
}

export async function packRepositoryMarkdown(root: string): Promise<PackedMarkdown> {
  const output = join(root, OUTPUT_NAME);
  const previous = process.env.REPOMIX_TOKEN_CACHE;
  process.env.REPOMIX_TOKEN_CACHE = "0";
  try {
    const config = mergeConfigs(
      root,
      {},
      {
        output: {
          filePath: output,
          style: "markdown",
          parsableStyle: true,
          compress: false,
          copyToClipboard: false,
          git: {
            sortByChanges: false,
            includeDiffs: false,
            includeLogs: false,
          },
        },
        ignore: { customPatterns: [OUTPUT_NAME] },
      },
    );
    const result = await pack([root], config, () => {}, {}, undefined, {
      confineToBaseDir: true,
    });
    const size = (await stat(output)).size;
    const bytes = Math.min(size, MAX_CONTEXT_BYTES);
    const buffer = Buffer.alloc(bytes);
    const file = await open(output, "r");
    try {
      if (bytes > 0) await file.read(buffer, 0, bytes, 0);
    } finally {
      await file.close();
    }
    let markdown = buffer.toString("utf8");
    const cut = size > MAX_CONTEXT_BYTES;
    if (cut) markdown = markdown.replace(/\uFFFD$/, "").trimEnd();
    return {
      markdown,
      truncated: cut || result.suspiciousFilesResults.length > 0 || result.skippedFiles.length > 0,
    };
  } catch {
    throw new Error("Repository markdown unavailable");
  } finally {
    if (previous === undefined) delete process.env.REPOMIX_TOKEN_CACHE;
    else process.env.REPOMIX_TOKEN_CACHE = previous;
  }
}

export function openRepositoryMarkdown(
  mirrors: string,
  repositories: ReadonlySet<string>,
  snapshot: (
    mirror: string,
    sha: string,
    use: (root: string, truncated: boolean) => Promise<PackedMarkdown>,
  ) => Promise<PackedMarkdown> = withSnapshot,
  packMarkdown: (root: string) => Promise<PackedMarkdown> = packRepositoryMarkdown,
) {
  let active = 0;
  return async (input: RepoDocsRequest): Promise<RepoDocsResponse> => {
    const request = repositoryDocumentationRequest.parse(input);
    if (!repositories.has(request.repository)) throw new Error("Repository unavailable");
    if (active >= PACK_LIMIT) throw new Error("ContextPatrol busy");
    active += 1;
    try {
      const mirror = join(mirrors, `${request.repository.replace("/", "__")}.git`);
      const packed = await snapshot(mirror, request.commitSha, async (root, truncated) => {
        const result = await packMarkdown(root);
        return { ...result, truncated: result.truncated || truncated };
      });
      const response: RepoDocsResponse = {
        repository: request.repository,
        commitSha: request.commitSha,
        markdown: packed.markdown,
        truncated: packed.truncated,
      };
      let guard = 0;
      while (Buffer.byteLength(renderDocumentation(response)) > request.maxBytes) {
        if (++guard > 40) throw new DocumentationError("unavailable");
        response.truncated = true;
        if (response.markdown.length <= 160) {
          response.markdown = "";
          break;
        }
        response.markdown = response.markdown.slice(0, Math.floor(response.markdown.length / 2)).trimEnd();
      }
      return response;
    } finally {
      active -= 1;
    }
  };
}
