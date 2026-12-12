/** Read-only client for a Grounded Docs MCP endpoint (`search_docs`). */
import { z } from "zod";

const SEARCH_TIMEOUT_MS = 15_000;
const SEARCH_BYTES = 1_048_576;
const RESULT = /^-{20,}\nResult \d+: (\S+)\n\n/gm;

export interface DocsQuery {
  library: string;
  query: string;
  version?: string;
  limit: number;
}

export type DocsSearch = (query: DocsQuery) => Promise<string>;

const toolResult = z.object({
  isError: z.boolean().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
});
const envelope = z.object({
  result: toolResult.optional(),
  error: z.unknown().optional(),
});

/** Accepts only an absolute http(s) URL with no userinfo. */
export function docsEndpoint(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("docsUrl must be an http(s) URL without credentials");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
    throw new Error("docsUrl must be an http(s) URL without credentials");
  }
  return url.toString();
}

/**
 * Grounded Docs returns search hits as text, one block per hit:
 * a dashed line, `Result N: <url>`, a blank line, then the excerpt.
 * An empty index answers with a sentence that starts `No results found for`.
 */
export function parseSearchDocs(text: string): { url: string; content: string }[] {
  const body = text.trim();
  if (body.startsWith("No results found for ")) return [];
  const marks = [...body.matchAll(RESULT)];
  if (marks.length === 0) throw new Error("unparsed");
  return marks.map((mark, index) => {
    const start = (mark.index ?? 0) + mark[0].length;
    const end = marks[index + 1]?.index ?? body.length;
    const content = body.slice(start, end).trim();
    const url = mark[1];
    if (!url || !content) throw new Error("unparsed");
    return { url, content };
  });
}

export function pageTitle(url: string): string {
  try {
    const parsed = new URL(url);
    const segment = parsed.pathname.split("/").filter(Boolean).at(-1);
    const title = segment ? decodeURIComponent(segment) : parsed.host;
    return title || url;
  } catch {
    return url;
  }
}

function rpcMessage(contentType: string | null, text: string): unknown {
  if (!contentType?.includes("text/event-stream")) return JSON.parse(text);
  const events = text
    .split(/\n\n/)
    .map((block) =>
      block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n"),
    )
    .filter((data) => data && data !== "[DONE]");
  const raw = events.at(-1);
  if (!raw) throw new Error("empty event");
  return JSON.parse(raw);
}

async function readCapped(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("empty");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new Error("too large");
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

type DocsFetch = (input: string, init: RequestInit) => Promise<Response>;

export function groundedDocsSearch(endpoint: string, fetchImpl: DocsFetch = fetch): DocsSearch {
  const url = docsEndpoint(endpoint);
  return async ({ library, query, version, limit }) => {
    const response = await fetchImpl(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "search_docs",
          arguments: { library, query, limit, ...(version ? { version } : {}) },
        },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("Documentation search failed");
    }
    const message = envelope.parse(
      rpcMessage(response.headers.get("content-type"), await readCapped(response, SEARCH_BYTES)),
    );
    if (message.error !== undefined || message.result?.isError) {
      throw new Error("Documentation search failed");
    }
    const text = (message.result?.content ?? [])
      .filter((part) => part.type === "text" && part.text)
      .map((part) => part.text)
      .join("\n");
    if (!text) throw new Error("Documentation search failed");
    return text;
  };
}
