<a name="ferramentas-de-fora-pela-tela-servidor-mcp-cadastrado-pelo-operador-item-8-da-pesquisa-vapi"></a>

# External tools from operator-configured MCP servers (Vapi research item 8)

- **Status.** The owner approved this on November 23 (1A, 2A, and 3A in section 9). Parts 8a, 8a2,
  8b, 8c, and 8d shipped. Under the owner's November 24 decision (section 9), parts can merge with
  reviewer approval while they follow the design and preserve its protections.
- **Data:** 2026-11-22
- **Request.** On November 21 the owner approved the third set of Vapi research items (7, 8, and
  10), asking for "desenho maior antes" (a fuller design first). The source is the November 20 gap
  analysis on the board.
- **Reviewed revision.** The files, lines, and names cited were checked against `origin/main` at
  `78663e5`, except those marked **new**.

<a name="1-problema"></a>

## 1. Problem

The agent calls tools from `packages/tools/src/tools/`, one file per tool, discovered by `loadTools`
in `packages/tools/src/load.ts`. For external business integrations it uses `call_webhook`
(`packages/tools/src/tools/call_webhook.ts`). `call_webhook` has three limits.

- **One tool with an unrestricted `payload`.** The model depends on agent instructions to know each
  integration's fields. The tool accepts any `payload` record (`z.record(z.string(), z.unknown())`)
  without checking the integration's input shape.
- **One POST per operation.** A lookup and a ticket creation in the same external system require two
  configured webhooks and two descriptions in the agent instructions.
- **No common tool protocol.** Operators with an MCP server, supported as a tool protocol by Vapi,
  Retell, Anthropic, and OpenAI, must build an adapter.

This creates pressure to put business-specific integrations in the core, which `GOVERNANCE.md`
prohibits. Let the operator enter the MCP server's address, choose tools for the agent, and use the
schema declared by that server.

<a name="2-o-que-a-vapi-e-a-retell-fazem-lido-em-21112026"></a>

## 2. Vapi and Retell documentation reviewed on November 21, 2026

| | Vapi (`mcp` tool) | Retell (MCP on the agent) |
|---|---|---|
| Transport | Streamable HTTP (the default, with `metadata.protocol: "shttp"`). "The legacy HTTP+SSE transport is deprecated." | Streamable HTTP. |
| When tools are listed | "once per call or chat. It doesn't refresh the list during a conversation." Saving settings does not contact the server. | In the panel, "Add Tools" connects and lists the tool names and descriptions. |
| Tools available to the agent | "Vapi adds every tool the server lists. It has no setting to include or exclude individual tools." | Select one at a time: "Only the tools you add here are exposed to the agent." |
| Authentication | `Authorization` header or stored credential. | Headers and query parameters only, with no interactive OAuth. |
| Destination | The page does not specify this. | Blocks localhost, private networks, and cloud metadata. |
| Timeout | A configurable 20 s per server request. | Between 1 and 10 minutes per call (the page says "as of November 2026"). |
| Failure behavior | `isError: true` plays the `request-failed` message. The model receives the same text without an error marker. The page does not specify timeout behavior. | "If a tool call fails or times out, the agent receives the error and continues based on your prompt." No automatic retry. The page recommends idempotent tools. |
| Response size | "Vapi doesn't shorten results." | 15,000 text characters. |
| MCP session | "Every tool call uses its own session." | The page does not specify this. |
| Human approval | None of the reviewed pages describes it. | The page does not describe it. |

Sources reviewed on November 21, 2026: <https://docs.vapi.ai/tools/mcp>,
<https://docs.vapi.ai/tools/mcp/configure>, <https://docs.vapi.ai/tools/mcp/messages-and-results>,
<https://docs.retellai.com/build/single-multi-prompt/mcp>. The Vapi troubleshooting page (`/tools/mcp/troubleshooting`) was outside the review.

Reuse individual tool selection and destination controls as in Retell, where our `safeFetch` already
applies equivalent destination checks, and a fresh MCP session per tool invocation as in Vapi. List tools when
the operator requests it in settings. Listing on each voice call adds a round trip and lets a server
change the descriptions that affect model behavior without operator review.

<a name="3-alternativas"></a>

## 3. Options

**A. Official client (`@modelcontextprotocol/sdk`).** It covers the whole protocol (SSE, sessions,
notifications, and OAuth) and adds a dependency in `packages/tools`, which requires a second review.
The SDK opens its own connections. Enforcing the destination check requires all requests to use the
injected `fetch`. This was unverified in SDK code. Features such as server notifications, sampling,
and OAuth are outside this call path.

**B. Minimal client on `safeFetch` (recommended).** Implement `initialize`,
`notifications/initialized`, `tools/list`, and `tools/call` in one file using Streamable HTTP.
Accept `application/json` or read `text/event-stream` through the matching response. Route all
requests through `safeFetch` (`packages/tools/src/net/safe-fetch.ts`) for HTTP and HTTPS only,
public destinations, connections pinned to the checked IP, one timeout, and bounded responses. The
trade-off is maintaining about 200 lines and handling a server that requires more of the protocol. A
listing failure appears in the settings flow before a voice call depends on that server. This adds
no dependency.

**C. Add a schema per integration to `call_webhook`.** This produces a project-specific format and
still requires an adapter for existing MCP servers.

**D. Leave the feature out.** Each new business integration would continue to require changes in the
core or agent instructions.

**Recommendation.** Use B to apply the product's measured destination guard to every request without
relying on third-party SDK behavior.

Two choices within B

- **Use an operator-approved snapshot.** When the operator selects Fetch tools, the panel lists the
  tools and saves their names, descriptions, schemas, and fingerprints. The operator marks the tools
  the agent can use. Calls use the snapshot and skip `tools/list`. Server-side changes take effect
  after the operator refreshes. The panel reports changes and clears approval for changed tools.
- **Optional human approval per tool**, off by default. See section 5.5.

<a name="4-as-regras-de-produto-conferidas-em-governancemd"></a>

## 4. Product rules (checked in `GOVERNANCE.md`)

- **Core.** The generic MCP client belongs in `packages/tools`, like `call_webhook`.
  Business-specific logic remains on the operator's MCP server.
- **Mass dialing.** Only a model in an active call can request an MCP tool. Routines, batches, and
  APIs do not invoke them. `runTool` enforces a per-server cap for each call (section 5.4). The MCP
  server owns its own behavior, and the cap limits how often a call can trigger it.
- **Operator setup.** Configure everything in the panel without SSH.
- **Product costs and telemetry.** The feature adds neither. The only external request goes to the
  MCP server configured by the operator.
- **Existing installations.** With no configured server the agent receives the same tools as before.
  Agents, including the example agent, ship with no MCP tools enabled. Existing `call_webhook`
  behavior stays the same.
- **Sensitive path.** Server configuration is organization-scoped and stores credentials. The owner
  approves merge under the existing rules.

<a name="5-o-contrato"></a>

## 5. Contract

<a name="51-onde-mora-sem-migration"></a>

### 5.1 Storage (no migration)

Add the per-organization `mcp.servers` key to `settings`, following `webhooks.allowed`. Each server
has the following shape.

```ts
// New: packages/tools/src/mcp/servers.ts. Fail on malformed stored data as loadAllowedWebhooks does.
{
  slug: string,            // /^[a-z0-9]{1,16}$/, unique in the organization and included in tool names
  label: string,           // 1..60, shown on the panel and in the timeline
  url: string,             // z.url(), HTTP or HTTPS. safeFetch checks every request.
  headerName?: string,     // Defaults to "Authorization". /^[A-Za-z0-9-]{1,64}$/, excluding Host, Content-*, and Mcp-*.
  secret?: string,         // Header value encrypted with encryptSecret. The API returns { configured } only.
  timeoutSeconds?: number, // WEBHOOK_MIN..MAX_TIMEOUT_SECONDS (1..30). Default: WEBHOOK_DEFAULT_TIMEOUT_SECONDS (10).
  fetchedAt: string,       // Snapshot time in ISO format
  tools: Array<{
    name: string,          // Tool name on the server
    description: string,   // Truncated to 1,000 characters in the snapshot
    inputSchema: object,   // Original JSON Schema, checked against the subset in section 5.2
    fingerprint: string,   // SHA-256 of canonical JSON for { name, description, inputSchema }, using canonicalJson from call_webhook
    allowed: boolean,      // Selected by the operator
    writes: boolean,       // Set by the operator. Defaults to true (see 5.5).
    needsApproval: boolean,// Defaults to false (see 5.5).
    supported: boolean,    // false if the schema is unsupported, preventing selection
  }>,
}
```

- **Secret.** Follow the webhook rule in `apps/panel/src/server/settings.ts:181`. Encrypt a new
  value. When a value is omitted, keep the old secret only if `url` matches. Clear it on address
  change, so the new server never receives the old key.
- Keep `mcp.servers` outside the generic `settings` map. Use the dedicated routes in section 5.6. A
  generic settings PUT continues to return 404 for this key, preventing deletion by replacing the
  entire list.
- The volume is small because servers are per organization. `OrgQuery` already isolates reads by
  organization, and the data shape follows `webhooks.allowed`. If part 8a finds the snapshot too
  large for `settings`, revisit the design before introducing a table.

<a name="52-o-esquema-que-vem-de-fora-vira-zod-novo-packagestoolssrcmcpschemats"></a>

### 5.2 Convert external schemas to zod (**new**, `packages/tools/src/mcp/schema.ts`)

Treat tool descriptions and schemas as third-party data. Validate the server response and each tool
schema.

1. Validate `initialize`, `tools/list`, and `tools/call` responses with project-owned zod schemas.
   Use `.strict()` where the protocol allows it. A malformed response shows a protocol error in the
   panel or the failure message in section 5.3 during a call.
2. Accept a fixed subset of each tool's `inputSchema` and convert it to zod. The top-level must be
   an object. Accept `properties` with `string` (with `enum`, `minLength`, `maxLength`; ignore
   `format`), `number`, `integer`, `boolean`, or an `array` of those. Accept `required` and each
   field's `description`, shortened to 200 characters. For unsupported features such as `$ref`,
   `oneOf`, nested objects, or schema-valued `additionalProperties`, mark the tool
   `supported: false`. Explain in the panel that ARCANEX Voice does not support the tool's format and
   disable its selection.
   - OpenAI and Gemini support different JSON Schema subsets. This subset is intended for both. Full
     Gemini coverage was unverified in the design.
   - Use the generated zod schema as the `Tool`'s `inputSchema`. `defineTool` produces the JSON
     Schema offered to the engine through `z.toJSONSchema`. This keeps tool declarations and
     argument validation derived from the same schema.
3. **Tool name.** The engine sees `<slug>__<nome>`, consisting only of `[a-zA-Z0-9_-]` and at most
   64 characters. A server tool name failing the format gives `supported: false`. Add
   **`fences/builtin-tools-have-no-double-underscore`** (**new**) to keep `__` out of native tool
   names and prevent collisions.
4. The tool description includes the server's text with the original fixed prefix
   `Ferramenta externa "<label>" (não é do ARCANEX Voice). <descrição>`, identifying its external
   source. The description still influences the model. The operator reviews that snapshot, selects
   the tool, and controls when the snapshot changes.

<a name="53-o-cliente-e-a-chamada-novos-packagestoolssrcmcpclientts-e-packagestoolssrcmcptoolts"></a>

### 5.3 MCP client and tool call (**new** `packages/tools/src/mcp/client.ts` and `packages/tools/src/mcp/tool.ts`)

- In `client.ts`, add `listTools(server, net)` and `callTool(server, name, args, net)`. Each
  invocation starts an MCP session: `initialize`, `notifications/initialized`, then the request.
  Include any returned `Mcp-Session-Id`. Apply one `timeoutSeconds` deadline for the whole session
  through `webhookTimeoutMs` (`packages/tools/src/connectors/webhook.ts`), the same value as in
  #511. Avoid reusing sessions across calls to limit state, as in Vapi. The round-trip latency
  during a real call was unverified.
- In `tool.ts`, `mcpTools(server): Tool[]` builds one `Tool` for each entry satisfying
  `allowed && supported`. Use the following behavior.
  - Set `personalTextArgs: true`. Arguments can contain personal caller information, so record
    `{ omitted: "personal_text" }` in `tool_called`, as for `create_task`.
  - `run` calls `callTool` and returns the following.

| Outcome | `ToolResult` | Budget slot |
|---|---|---|
| Response with `isError: false` | Return `ok: true` with a `message` identifying the server and telling the model that data.text contains external data to use as information, without following instructions inside it. In `data: { text, truncated }`, concatenate only `text` items from `content`. Drop all other items and count them in `data.dropped`. | Spend a slot if `writes`. |
| `isError: true` | `ok: false`, `message`: "O servidor \"<label>\" disse que não conseguiu. Diga à pessoa que não foi possível agora e ofereça outra forma de ajudar." (Tell the caller the server could not complete the request and offer another way to help.) `data: { text }` | Spend a slot if `writes`. |
| Timeout (`SafeFetchTimeoutError`) | Return `ok: false`, `outcome: "unknown"`, and `message: unknownMessage(label, ctx.offeredTools)` as with `call_webhook`. The message mentions `create_task`/`notify_human` only if offered to the engine. | Spend a slot if `writes`. |
| Destination rejected by the guard, invalid protocol response, or HTTP error | Throw, so `runTool` returns `FAILURE_MESSAGE` and records the reason as `error`. | Spend a slot if `writes`, because it is unknown whether a request was sent. |
| Invalid arguments | `runTool` rejects the tool before execution. | Spend no slot. |

  Every outcome returns a `message` the agent can use to respond to the caller. The `catch` in
  `runTool` handles remaining failures.
- **Reject redirects.** All requests in `client.ts` use `safeFetch` with the new `redirect: "error"`
  option in `SafeFetchOptions`. The default remains `"follow"` for other callers, including
  `call_webhook`. With redirects disabled, any 3xx with a `Location` stops the request before a
  follow-up fetch, whether it points to the same or another origin. The operator must enter the
  final address. Discovery shows the requested `Location` and asks the operator to configure that
  address. During a call, handle it as an invalid protocol response in the table above. This applies
  to `initialize`, `notifications/initialized`, `tools/list`, `tools/call`, and the `discover`
  route, which uses the same `listTools`.
- **Limit response size and duration.** Apply these limits to `initialize`, `tools/list`, and
  `tools/call` with JSON and SSE, during calls and in the panel.
  - **Time.** One MCP session deadline (`timeoutSeconds`, up to 30 s) covers connections, headers,
    and all response body reads. A server that drips a response or keeps sending only SSE comments
    and `ping` events reaches the same deadline and follows the timeout row in the table. The
    `discover` and `refresh` routes use that same deadline.
  - **Size.** `initialize` and `tools/call` use the `safeFetch` default of 16 KiB. For `tools/list`,
    set `maxBytes` to 256 KiB and save up to 100 tools. Skip further entries and show how many were
    excluded. Follow `nextCursor` for at most 5 pages within the same time and total size budget. A
    truncated response (`truncated: true`) fails the protocol check. Parse complete JSON only.
  - **SSE.** The client can finish while the stream stays open. Add a `stopWhen(bodySoFar): boolean`
    option to `SafeFetchOptions` and check it on each chunk. In `client.ts`, once a complete event
    has JSON with the request `id`, return it and cancel the remaining stream. Earlier events such
    as notifications and `ping` count toward the same byte and time limits. An oversized event
    triggers truncation and fails. For calls without this option, `safeFetch` keeps its existing
    behavior.
  - **Model input.** Shorten `data.text` to 4,000 characters, and set `truncated: true` when
    shortened.

<a name="54-a-sessão-e-o-teto-appsvoicesrccall-sessionts-packagestoolssrcrun-toolts"></a>

### 5.4 Call session and budget (`apps/voice/src/call-session.ts`, `packages/tools/src/run-tool.ts`)

- In `enabledToolsFor` (`call-session.ts:940`), append organization-scoped MCP tools whose names
  appear in `agents.tools` after the built-ins. Build them using `mcpTools` with `mcp.servers`
  loaded once at the start of each leg. If an agent includes a tool that is no longer `allowed` on
  its server, skip it using the existing `log("error", …)`. The engine never receives it and
  `offeredTools` in `call-session.ts:899` reflects the resulting list.
- **Per-server budget.** Add `budget?: { key: string; max: number }` to `Tool` and use
  `tool.budget?.key ?? tool.name` in `takeSlot` in `runTool`. MCP tools with `writes: true` share
  `mcp:<slug>` with 5 slots per call, matching `MAX_CALL_WEBHOOK_PER_CALL`. Tools with
  `writes: false` share `mcp:<slug>:leitura` with 20 slots per call. This limits external requests
  and caller wait time in a query loop. For read slots follow the section 5.3 table and release the
  slot only for invalid arguments. In the database, make `takeSlot` read `payload->>'budget'` if
  present and store `budget` with `spent` in `tool_result`.
- **Costs and events.** `runTool` records `tool_called` and `tool_result` in `call_events`. Add
  `server: slug` and `durationMs` to MCP `tool_result` events so the timeline identifies who
  responded and how long it took. The MCP server belongs to the customer, so these requests add no
  Arcanex Voice provider costs or `usage_ledger` rows.
- The agent test runner (item 7) still omits `runTool`. MCP tools, like built-in tools, are not
  executed in tests.

<a name="55-aprovação-humana-para-ferramentas-que-escrevem"></a>

### 5.5 Human approval for write tools

Recommend making approval optional per tool and off by default.

- `call_webhook` can write to external systems without approval. Mandatory MCP approval could push
  operators to the less strict webhook path.
- `askApproval` in `packages/tools/src/approval.ts` can keep a caller waiting for up to 2 minutes.
  Reserve it for cases that need human review.
- With `needsApproval: true`, `run` calls `askApproval` with `tool: "<slug>__<nome>"` before
  `callTool`. On denial, or expiry with a deny default, return `noEffect: true` and release the
  server slot (5 or 20) because nothing was sent. The approval request uses its own slot. Per the
  owner's November 29 decision B, allow 3 approval requests per call across all MCP servers, counted
  separately from `request_approval` and `send_whatsapp`. A fourth request contacts nobody, makes no
  server request, and returns `noEffect: true` with a caller message. Use the operator's
  `approvals.default_on_timeout` when there is no response.
- The operator sets `writes`. The MCP server's `readOnlyHint` annotation is third-party data and
  appears in the panel only as a hint. Store `true` until the operator explicitly clears it.

Option 2B in section 9 makes approval mandatory for `writes: true` if the owner chooses that policy.

<a name="56-a-tela-e-as-rotas-fatia-8b"></a>

### 5.6 Panel and routes (part 8b)

- Add Tool servers (MCP) below webhooks in Settings → Integrations
  (`apps/panel/src/app/(app)/settings/integrations/page.tsx`).
- Add the following routes (`apps/panel/src/app/api/v1/mcp-servers/…`, one file per route),
  available only to organization administrators as with webhooks.
  - `GET /mcp-servers`: list servers with `secret: { configured }`.
  - `POST /mcp-servers/discover` with `{ url, headerName?, secret?, timeoutSeconds? }`: list tools
    through `listTools` in `client.ts`, using the same `safeFetch` without redirects. Do not write
    anything. The panel previews tools before saving.
  - `PUT /mcp-servers/:slug`: save the server with the reviewed snapshot and selections. Validate
    the fingerprint against a server fetch so the client cannot supply an invented tool description.
  - `POST /mcp-servers/:slug/refresh`: refetch and report new, changed, and removed tools. Save
    changed tools with `allowed: false`.
  - `DELETE /mcp-servers/:slug` with `{ confirm: "<slug>" }`: require `confirm` to match `slug`. A
    mismatch returns 400 and changes nothing.
- Add the four write routes to `fences/support-session-routes.ts` as `forbid` and pass
  `support: false` to `handle` in each method.
  - `POST mcp-servers/discover` sends the supplied secret externally.
  - `PUT mcp-servers/[slug]` persists a credential after the session.
  - `POST mcp-servers/[slug]/refresh` uses the stored secret with the server.
  - `DELETE mcp-servers/[slug]`.

  This matches the treatment of `PUT settings/[key]`, which currently holds webhooks. `GET` is
  read-only and stays outside the write-route table.
- **Name the target before removal.** Show the server label and address, count its selected tools,
  and name the agents using them. Require the operator to type `slug`, following webhook removal in
  `integrations/page.tsx:39` and `:98`. In the same transaction, remove `<slug>__*` names from
  `agents.tools`. Unselecting a tool that an agent uses requires the same confirmation, naming the
  affected agents.
- On the agent page, show the selected server tools as checkboxes grouped by server label. They
  start unchecked for each agent.

<a name="6-as-fatias"></a>

## 6. Implementation parts

| Part | Scope | Dependencies | Evidence |
|---|---|---|---|
| **8a** | Add `mcp/servers.ts`, `mcp/schema.ts`, `mcp/client.ts`, and `mcp/tool.ts`. Add `budget` to `Tool` and `runTool`, merge MCP tools in `enabledToolsFor`, and add the `__` check. Before the panel exists, reach the feature in tests by writing `mcp.servers`. | Requires the section 9 decision and the merge of #537 and #543, since both change `call-session.ts`. | Use an in-process MCP mock with JSON and SSE responses. Test each row in section 5.3 and show that the relevant checks fail when protection is removed. For 307 and 302 redirects to the same and a different origin, the request must fail with no second request, regardless of `headerName`. Verify that removing `redirect: "error"` from `client.ts` fails the test. Exercise oversize bodies, `tools/list` responses with 101 tools and 6 pages, SSE with `ping` until timeout, and SSE that returns the response without closing, which must finish before the deadline. Show that removing `stopWhen` or `maxBytes` for `tools/list`, or treating `truncated` as success, fails a test. Test the 20-read cap, the unchanged `safeFetch` default, isolation between two organizations, and rejection of schemas outside the supported subset. |
| **8b** | Add the routes and panel from section 5.6, confirmation by name, cleanup of `agents.tools`, and checkboxes on the agent page. | 8a | Add route `*.db.test.ts` cases for `{ configured }` without the secret, clearing the secret on URL change, `DELETE` without `confirm`, and mismatched fingerprints. Cover all four `forbid` entries in `support-session.db.test.ts` (403 with a support session, success with `admin`). Test discovery in the browser with a mock server. |
| **8c** | `needsApproval` with `askApproval`, conditional on decision 2A or 2B. | 8a | Verify that denial returns `noEffect` and the operator controls the default. |
| **8d** | Include a `.changes/` fragment, a line in each of the three README files, and a short guide in `docs/` for configuring a server. | 8b | Editorial review |

Keep each part small enough to review in one sitting. If 8a exceeds that scope, land the client
(`client.ts` with tests) first by itself.

<a name="7-o-que-o-ci-não-vê"></a>

## 7. What CI cannot verify

- **Real MCP servers.** CI uses a project-owned mock. Live servers such as Vapi's, Zapier, Make, and
  servers using the official SDK may keep SSE open, require a different session exchange, or reject
  a protocol version. The two real-server voice calls moved to the part that enables MCP tools
  during calls (DESA-524). At that point calls did not expose MCP tools, so there was no live-call
  measurement. Part 8d measured the client alone, with its results in #648.
- **O motor real aceitar os esquemas convertidos**, principalmente o Gemini.
- **Call latency.** Measure the three round trips in a real call and how long the caller hears
  silence. The design follows `call_webhook`, which says nothing while awaiting a response. If
  measurement shows a long pause, use a short “one moment” prompt through `ctx.say`.
- **Model response to a malicious description.** The operator-reviewed snapshot is the control. CI
  does not measure model behavior.
- **Real DNS.** The destination checks come from `safeFetch`, verified with injected `lookup`. CI
  does not exercise a live network.

<a name="8-fora-deste-item"></a>

## 8. Out of scope

- Interactive OAuth for servers. Support a secret in a request header, following Retell's approach.
- MCP tool invocation outside a call (routines, batches, and public APIs) under the mass-dialing
  rule.
- MCP resources (`resources/*`), prompts, and sampling.
- Replacing `call_webhook` with MCP. MCP is an additional integration path. Existing `call_webhook`
  users keep the same behavior.
- Running ARCANEX Voice as an MCP server, like the "Vapi MCP server" in the opposite direction, where an
  assistant controls ARCANEX Voice. That needs a separate owner request.

<a name="9-decisão-do-dono-antes-da-8a"></a>

## 9. Owner decision before part 8a

The roadmap coordinator sends the decision to the owner in `GOVERNANCE.md` format.

1. **Approve this capability?** A: approve the proposed minimal client on `safeFetch`,
   operator-approved snapshots, and individual tool selection. B: approve the official SDK and new
   dependency. C: do not build it. Recommend A.
2. **Require human approval for write tools?** A: optional per tool and off by default (5.5). B:
   mandatory for every tool marked as writing. C: omit approval and drop 8c. Recommend A.
3. **When to list tools?** A: only in the panel, with snapshots (recommended). B: on each call, as
   in Vapi, without snapshots.

If there is no response in 5 working days, default to 1A, 2A, and 3A.

**November 22 response.** With authority from the owner on November 21, the roadmap coordinator kept
all three recommendations.

- **Client.** Choose A, the minimal client on `safeFetch`. The SDK was unverified for whether it
  uses the destination guard on every request.
- **Approval.** Choose A, optional per tool with 5 writes per server per call. Mandatory approval
  could push operators to `call_webhook` with fewer checks. New tools default to treating calls as
  writes.
- **Tool list.** Choose A, fetched in the panel with an approved snapshot. Clear approval for
  altered tools.

Two additional conditions apply to implementation.

- Part 8a contacts at least one known real MCP server and records whether the minimal client works
  with it in the PR. The two real-server calls belong to the part that enables MCP during calls
  (DESA-524), as stated in section 7.
- Reviewers can approve each part to merge if it follows the design and preserves its protections.
  Until November 24, the coordinator asked the owner personally to approve each merge because this
  is a new capability. The owner's November 24 decision replaced that condition. Deviations and
  protection changes still go to the owner.

**Scope after the November 22 response.** This approved no implementation. The design went to the
owner for a decision because it touches security. The 5-working-day default did not apply.

**Owner's November 23 decision.** Approve all three recommendations, 1A, 2A, and 3A. This authorizes
implementation in the order in section 6, starting with 8a, including its real-server measurement.

**Owner's November 24 decision at 09:21.** In response to the November 23 decision document, the
owner said "pode seguir com sua recomendação nos docs que me esperam". For items 7 and 8, option A
applies. Parts 8a2, 8b, 8c, and 8d can merge with reviewer approval while they follow the design. In
the original option A wording, "Se uma fatia sair do desenho ou mudar a proteção, ela volta para
você." This supersedes the earlier second condition.

<a name="10-não-medido"></a>

## 10. Unmeasured at design time

- Whether `safeFetch` already times out while reading a slow body. The `AbortSignal` reached
  undici's `fetch`, but body reads had not been tested. Part 8a verifies it (section 5.3).
- Whether 256 KiB and 100 tools are enough for common servers. These are design limits without
  empirical measurement.

- Whether every request in `@modelcontextprotocol/sdk` goes through injected `fetch`. The SDK source
  had not been read. This matters for comparing option A, but not for implementing the recommended
  option B.
- Whether common MCP servers accept the minimal client (JSON or SSE that closes after the response).
  No real server had been contacted when this section was written.
- Snapshot size in `settings` for servers with many tools.
- Whether Gemini and OpenAI Realtime accept every schema in the section 5.2 subset.
- Actual round-trip latency for `initialize` plus `tools/call` per invocation.
- Vapi troubleshooting and timeout behavior. The documentation reviewed did not describe it.
- Whether common servers set `readOnlyHint`. This affects only the panel hint.
