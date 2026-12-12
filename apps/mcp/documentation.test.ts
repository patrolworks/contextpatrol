import { expect, test } from "bun:test";
import example from "../../contract/contextpatrol/example.json" with { type: "json" };
import {
  documentationRequest,
  documentationResponse,
  renderDocumentation,
} from "../../contract/contextpatrol/protocol.ts";
import { openDocumentation } from "./documentation.ts";
import { docsEndpoint, groundedDocsSearch, parseSearchDocs } from "./grounded.ts";

const sample = `
------------------------------------------------------------
Result 1: https://react.dev/reference/react/useEffect

The cleanup function runs before the effect runs again.

------------------------------------------------------------
Result 2: https://react.dev/reference/react/useState

Returns a stateful value.
`;

test("parses Grounded Docs search text and the empty answer", () => {
  expect(parseSearchDocs(sample)).toEqual([
    {
      url: "https://react.dev/reference/react/useEffect",
      content: "The cleanup function runs before the effect runs again.",
    },
    {
      url: "https://react.dev/reference/react/useState",
      content: "Returns a stateful value.",
    },
  ]);
  expect(parseSearchDocs("No results found for 'hooks' in react.")).toEqual([]);
  expect(() => parseSearchDocs("not a search result")).toThrow();
});

test("rejects a docs URL with credentials or a non-http scheme", () => {
  expect(docsEndpoint("http://127.0.0.1:6280/mcp")).toBe("http://127.0.0.1:6280/mcp");
  expect(() => docsEndpoint("http://user:secret@127.0.0.1/mcp")).toThrow("without credentials");
  expect(() => docsEndpoint("file:///tmp/docs")).toThrow("without credentials");
});

test("documentation trims to the byte budget and fails closed", async () => {
  expect(documentationRequest.parse(example.documentationRequest)).toEqual(example.documentationRequest);
  const found = await openDocumentation(async () => sample)(example.documentationRequest);
  const parsed = documentationResponse.parse(found);
  if (!parsed.pages) throw new Error("library documentation");
  expect(parsed.pages.map((page) => page.title)).toEqual(["useEffect", "useState"]);
  expect(parsed.version).toBe("18.x");
  const bulky = `
------------------------------------------------------------
Result 1: https://react.dev/reference/react/useEffect

${"word ".repeat(500)}
`;
  const limited = await openDocumentation(async () => bulky)({
    ...example.documentationRequest,
    maxBytes: 1024,
  });
  expect(Buffer.byteLength(renderDocumentation(limited))).toBeLessThanOrEqual(1024);
  expect(limited.truncated).toBe(true);
  const unspecified = await openDocumentation(async (query) => {
    expect(query.version).toBeUndefined();
    return "No results found for 'hooks' in react.";
  })({ library: "react", query: "hooks", maxBytes: 12000 });
  expect(unspecified).toEqual({
    library: "react",
    version: null,
    pages: [],
    truncated: false,
  });
  await expect(openDocumentation(null)(example.documentationRequest)).rejects.toThrow(
    "Documentation is not configured",
  );
  await expect(
    openDocumentation(async () => {
      throw new Error("token sk-secret");
    })(example.documentationRequest),
  ).rejects.toThrow("Documentation is unavailable");
});

test("reads search_docs text from JSON and from an event stream", async () => {
  const json = groundedDocsSearch("http://127.0.0.1:6280/mcp", async () =>
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: sample }] },
    }),
  );
  expect(await json({ library: "react", query: "cleanup", version: "18.x", limit: 5 })).toBe(sample);
  const streamed = groundedDocsSearch("http://docs.internal/mcp", async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    expect(body.params).toEqual({
      name: "search_docs",
      arguments: { library: "react", query: "x", version: "18.x", limit: 5 },
    });
    const payload = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: "No results found for 'x' in react." }],
      },
    };
    return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  expect(await streamed({ library: "react", query: "x", version: "18.x", limit: 5 })).toContain("No results found");
  const failed = groundedDocsSearch("http://127.0.0.1:6280/mcp", async () =>
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: { isError: true, content: [{ type: "text", text: "secret upstream" }] },
    }),
  );
  await expect(failed({ library: "react", query: "x", limit: 5 })).rejects.toThrow("Documentation search failed");
});
