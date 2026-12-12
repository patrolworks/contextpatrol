import {
  type DocumentationRequest,
  type DocumentationResponse,
  documentationRequest,
  type LibraryDocumentationResponse,
  libraryDocumentationRequest,
  type RepoDocsRequest,
  type RepoDocsResponse,
  renderDocumentation,
  repositoryDocumentationRequest,
} from "../../contract/contextpatrol/protocol.ts";
import { type DocsSearch, pageTitle, parseSearchDocs } from "./grounded.ts";

const PAGE_LIMIT = 5;

export class DocumentationError extends Error {
  constructor(readonly reason: "unconfigured" | "unavailable") {
    super(reason === "unconfigured" ? "Documentation is not configured" : "Documentation is unavailable");
    this.name = "DocumentationError";
  }
}

export function openDocumentation(
  search: DocsSearch | null,
  repositoryMarkdown?: (input: RepoDocsRequest) => Promise<RepoDocsResponse>,
) {
  return async (input: DocumentationRequest): Promise<DocumentationResponse> => {
    const request = documentationRequest.parse(input);
    const repository = repositoryDocumentationRequest.safeParse(request);
    if (repository.success) {
      if (!repositoryMarkdown) throw new DocumentationError("unavailable");
      return repositoryMarkdown(repository.data);
    }
    const library = libraryDocumentationRequest.parse(request);
    if (!search) throw new DocumentationError("unconfigured");
    let text: string;
    try {
      text = await search({
        library: library.library,
        query: library.query,
        limit: PAGE_LIMIT,
        ...(library.version ? { version: library.version } : {}),
      });
    } catch {
      throw new DocumentationError("unavailable");
    }
    let found: { url: string; content: string }[];
    try {
      found = parseSearchDocs(text);
    } catch {
      throw new DocumentationError("unavailable");
    }
    const response: LibraryDocumentationResponse = {
      library: library.library,
      version: library.version ?? null,
      pages: [],
      truncated: false,
    };
    for (const hit of found) {
      if (hit.url.length > 2048) {
        response.truncated = true;
        continue;
      }
      response.pages.push({
        title: pageTitle(hit.url),
        url: hit.url,
        excerpt: hit.content.length > 8_000 ? hit.content.slice(0, 8_000) : hit.content,
      });
      if (hit.content.length > 8_000) response.truncated = true;
    }
    let guard = 0;
    while (Buffer.byteLength(renderDocumentation(response)) > library.maxBytes) {
      if (++guard > 40) throw new DocumentationError("unavailable");
      response.truncated = true;
      const last = response.pages.at(-1);
      if (!last) throw new DocumentationError("unavailable");
      if (last.excerpt.length > 160) {
        last.excerpt = last.excerpt.slice(0, Math.floor(last.excerpt.length / 2)).trimEnd();
        if (!last.excerpt) response.pages.pop();
      } else {
        response.pages.pop();
      }
    }
    return response;
  };
}
