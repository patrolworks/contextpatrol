import { createHash, timingSafeEqual } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CODEBASE_TOOL,
  type ContextRequest,
  type ContextResponse,
  contextRequest,
  contextResponse,
  DOCUMENTATION_TOOL,
  type DocumentationRequest,
  type DocumentationResponse,
  documentationRequest,
  documentationResponse,
} from "../../contract/contextpatrol/protocol.ts";
import { DocumentationError } from "./documentation.ts";
import type { ReadApi } from "./read-api.ts";

const hash = (value: string) => createHash("sha256").update(value).digest();

export interface ContextTools {
  codebase(request: ContextRequest): Promise<ContextResponse>;
  documentation(request: DocumentationRequest): Promise<DocumentationResponse>;
  read: ReadApi;
  ready?(): Promise<void>;
}

function unavailable(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true as const,
  };
}

export function contextHttp(token: string, tools: ContextTools) {
  const expected = hash(`Bearer ${token}`);
  return async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/health/live") return Response.json({ status: "ok" });
    if (request.method === "GET" && path === "/health") {
      try {
        await tools.ready?.();
        return Response.json({ status: "ok" });
      } catch {
        return Response.json({ status: "unavailable" }, { status: 503 });
      }
    }
    const read = path.startsWith("/v1/");
    if (path !== "/mcp" && !read) return new Response(null, { status: 404 });
    if (!timingSafeEqual(expected, hash(request.headers.get("authorization") ?? ""))) {
      return new Response(null, {
        status: 401,
        headers: { "WWW-Authenticate": "Bearer" },
      });
    }
    if (read) return tools.read.handle(request);
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const server = new McpServer({ name: "contextpatrol", version: "1.0.0" });
    server.registerTool(
      CODEBASE_TOOL,
      {
        description:
          "Read files and imports from a registered repository at one commit, for the requested profile, with the coverage of the analyzed languages",
        inputSchema: contextRequest,
        outputSchema: contextResponse,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async (input) => {
        try {
          return { content: [], structuredContent: await tools.codebase(input) };
        } catch {
          return unavailable("Repository analysis unavailable");
        }
      },
    );
    server.registerTool(
      DOCUMENTATION_TOOL,
      {
        description: "Read indexed library documentation or the Markdown of one registered commit",
        inputSchema: documentationRequest,
        outputSchema: documentationResponse,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (input) => {
        try {
          return { content: [], structuredContent: await tools.documentation(input) };
        } catch (error) {
          return unavailable(error instanceof DocumentationError ? error.message : "Documentation is unavailable");
        }
      },
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  };
}
