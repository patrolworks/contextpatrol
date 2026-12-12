import { address, loadSecrets, loadSettings } from "@contextpatrol/config";
import { openStore } from "@contextpatrol/store";
import { openAnalysis, openContext } from "./context.ts";
import { openDocumentation } from "./documentation.ts";
import { docsEndpoint, groundedDocsSearch } from "./grounded.ts";
import { contextHttp } from "./http.ts";
import { openReadApi } from "./read-api.ts";
import { openRepositoryMarkdown } from "./repomix-markdown.ts";

const settings = loadSettings();
const secrets = loadSecrets();
const listener = address();
const token = secrets.PATROL_CONTEXTPATROL_TOKEN;
if (!token) throw new Error("ContextPatrol token is missing");
const databaseUrl = secrets.PATROL_CONTEXTPATROL_DATABASE_URL;
if (!databaseUrl) throw new Error("Configure the ContextPatrol database URL");
const allowed = new Set(settings.repositories);
const store = await openStore(databaseUrl);
Bun.serve({
  hostname: listener.host,
  port: listener.port,
  maxRequestBodySize: 65_536,
  fetch: contextHttp(token, {
    ready: () => store.ping(),
    codebase: openContext(settings.mirrors, allowed),
    documentation: openDocumentation(
      settings.docsUrl ? groundedDocsSearch(docsEndpoint(settings.docsUrl)) : null,
      openRepositoryMarkdown(settings.mirrors, allowed),
    ),
    read: openReadApi(settings.mirrors, allowed, openAnalysis(settings.mirrors, allowed, store), store),
  }),
});
