import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import example from "../../contract/contextpatrol/example.json" with { type: "json" };
import {
  renderDocumentation,
  repositoryDocumentationRequest,
  repositoryDocumentationResponse,
} from "../../contract/contextpatrol/protocol.ts";
import { openDocumentation } from "./documentation.ts";
import { contextHttp } from "./http.ts";
import { openRepositoryMarkdown, packRepositoryMarkdown } from "./repomix-markdown.ts";

const request = repositoryDocumentationRequest.parse(example.repositoryDocumentationRequest);

test("get_documentation packs an allowlisted commit and trims the byte budget", async () => {
  const seen: string[] = [];
  const get = openDocumentation(
    null,
    openRepositoryMarkdown(
      "/mirrors",
      new Set(["example/project"]),
      async (mirror, sha, use) => {
        seen.push(`${mirror} ${sha}`);
        return use("/snapshot", false);
      },
      async (root) => {
        expect(root).toBe("/snapshot");
        return { markdown: `hello\n${"word ".repeat(2000)}`, truncated: false };
      },
    ),
  );
  const limited = await get({ ...request, maxBytes: 1024 });
  if (!("markdown" in limited)) throw new Error("repository documentation");
  expect(repositoryDocumentationResponse.parse(limited).truncated).toBe(true);
  expect(Buffer.byteLength(renderDocumentation(limited))).toBeLessThanOrEqual(1024);
  expect(seen).toEqual([`/mirrors/example__project.git ${request.commitSha}`]);
  await expect(get({ ...request, repository: "other/project" })).rejects.toThrow("Repository unavailable");
  await expect(get(example.documentationRequest)).rejects.toThrow("Documentation is not configured");
});

test("Repomix packs a git tree into markdown", async () => {
  const directory = mkdtempSync(join(tmpdir(), "context-repomix-"));
  try {
    writeFileSync(join(directory, "hello.ts"), "export const greeting = 'hello';\n");
    const packed = await packRepositoryMarkdown(directory);
    expect(packed.markdown).toContain("hello.ts");
    expect(packed.markdown).toContain("greeting");
    expect(packed.truncated).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 30_000);

test("the markdown tool returns the packed document and hides pack failures", async () => {
  const token = crypto.randomUUID();
  const handler = contextHttp(token, {
    codebase: async () => {
      throw new Error("unused");
    },
    documentation: async () => repositoryDocumentationResponse.parse(example.repositoryDocumentationResponse),
    read: { handle: async () => new Response(null, { status: 404 }) },
  });
  const origin = "http://localhost";
  const post = (name: string, arguments_: object) =>
    handler(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: arguments_ },
        }),
      }),
    );
  const ok = await (await post("get_documentation", request)).json();
  expect(ok.result.structuredContent).toEqual(example.repositoryDocumentationResponse);
  const failed = contextHttp(token, {
    codebase: async () => {
      throw new Error("unused");
    },
    documentation: async () => {
      throw new Error("secret /mirrors/example__project.git");
    },
    read: { handle: async () => new Response(null, { status: 404 }) },
  });
  const hidden = await (
    await failed(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_documentation", arguments: request },
        }),
      }),
    )
  ).json();
  expect(hidden.result.isError).toBe(true);
  expect(hidden.result.content).toEqual([{ type: "text", text: "Documentation is unavailable" }]);
});
