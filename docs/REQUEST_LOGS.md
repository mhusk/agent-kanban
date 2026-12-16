# Request logs

Each HTTP request handled by the API writes **one** structured Cloud Logging line. There are no new Firestore collections, indexes, or writes. The line is emitted with `firebase-functions/logger` `write()` after the response finishes, so it does not add a database round trip.

Cloud Functions still emits its own platform request log. Filter on `jsonPayload.message="request"` to use this line.

## Fields

| Field | Meaning |
| :--- | :--- |
| `message` | Always `request`. |
| `severity` | `INFO`, or `ERROR` when `status >= 500`. Tool failures that return HTTP 200 stay `INFO`; use `mcpOutcome`. |
| `requestId` | The `X-Request-Id` already returned to the caller. |
| `method` | HTTP method. |
| `route` | Express route template when one matched (`/api/cards/:id`), otherwise the path. Query strings are never logged. Paths that are not a safe route token become `unknown`. |
| `status` | HTTP status code. |
| `latencyMs` | Time from when the request entered the log middleware until the response finished. |
| `surface` | `web_ui`, `mobile_ui`, `mcp`, `api`, or `system`. |
| `actorType` | `human`, `agent`, `system`, or `anonymous`. |
| `actorId` | Present when the id is a safe token. Human: Firestore user id. Agent: agent connection id (`conn-…`), not the owning user id. |
| `mcpMethod` | MCP JSON-RPC method when the path is `/mcp` and the method is a short token (`tools/call`, `tools/list`, `initialize`). A multi-message batch is `batch`. |
| `mcpTool` | Tool name for `tools/call` (`create_card`, `get_workspace_snapshot`, …). |
| `mcpOutcome` | `ok`, or a stable error code, for `tools/call` only. |
| `mcpDurationMs` | Time from the authenticated `tools/call` handler start until the response finished. Omitted when auth fails before the handler. |

Not logged: emails, display names, handles, WorkOS ids, API keys, bearer tokens, `X-Agent-Name`, tool arguments, search text, or response bodies.

## Surface

1. `/mcp` is `mcp`.
2. `/api/health`, `/.well-known/…`, `/oauth/…`, `/api/emulator/…`, and `/api/dev/…` are `system` (probes, OAuth metadata, the Gemini OAuth client, emulator storage, and the emulator dev-token route).
3. Otherwise a **human** JWT caller who sent `X-Client-Surface: web_ui` or `mobile_ui` is that UI surface.
4. Everything else is `api` (API keys, scripts, JWT calls without the header, and unauthenticated calls).

The header is ignored for agents and for anonymous callers, so an API key cannot classify itself as UI traffic. The header is also ignored on `system` paths.

The web client sets the header inside `apiRequest` from the same rule as the shell:

- Viewport width comes from `matchMedia('(min-width: 1024px)')`, the breakpoint that chooses the phone layout.
- At or above that width, the Board / Mobile preference in `localStorage` (`agent-kanban:desktop-view`) selects `web_ui` (board) or `mobile_ui` (the Mobile layout).
- Below that width the shell forces the list layout, so the header is `mobile_ui`.

User-Agent is not parsed. iPads, installed home-screen PWAs, and a desktop “request mobile site” do not match the layout this app actually renders. Each request re-reads the viewport, so a resize is reflected on the next call. Signed upload URLs go to Cloud Storage and are not API requests, so they are not labeled.

## Actor

`actorType` is the credential on `req.auth`, not the actor stamped later for activity rows:

- `Authorization: Bearer ak_…` resolves an agent connection. `actorType` is `agent`. `actorId` is `connectionId`.
- A WorkOS (or emulator) JWT resolves an allowlisted user. `actorType` is `human`. `actorId` is that user’s Firestore id.
- No successful auth: `anonymous`.

`/mcp` tool handlers still copy the auth context and set `actorType: 'agent'` for activity and loop suppression, including when the credential is a human JWT. That copy is not written back onto the request, so a JWT MCP session stays `actorType: "human"` here and an API-key MCP session stays `agent`. Agent success rate for every MCP tool call should filter `mcpMethod="tools/call"`. Add `actorType="agent"` only when the question is API-key agents, not OAuth MCP clients.

`mcpOutcome` is `ok` when the tool result is not an error. AppError and `RESPONSE_TOO_LARGE` codes are copied from the tool’s JSON envelope (`NOT_FOUND`, `VALIDATION_ERROR`, …). A tool error without that envelope (SDK input validation) is `TOOL_ERROR`. JSON-RPC protocol errors use names such as `INVALID_PARAMS`. HTTP failures before a body is available use `UNAUTHORIZED`, `FORBIDDEN`, or `HTTP_<status>`. A 2xx body that cannot be read is `UNKNOWN`.

An unexpected tool failure (not an `AppError`) still finishes as HTTP 200 with `mcpOutcome` `INTERNAL_ERROR`. The agent-facing text does not include the raw error. A separate structured log is written with `firebase-functions/logger` `write()`. Its `message` starts with `[requestId] Unhandled MCP tool error (tool <name>)` and continues with the error name and message. Fields are `tool`, `method`, `route` (`POST /mcp`), `requestId`, `agentName` (the `X-Agent-Name` header when it is present), `errorName`, `errorMessage`, `errorCode`, and `stack`. Emails, `Authorization` headers, bearer tokens, API keys, and JWT-shaped strings are redacted. Tool arguments, request bodies, card content, and non-Error object payloads are not written.

An unexpected Express error (not an `AppError` with status under 500, a validation error, or a body-parser error) still responds with HTTP 500 `INTERNAL_ERROR` and the message `Internal server error`. The same structured logger records `Unhandled API error` with `method`, `route`, `requestId`, `agentName`, `errorName`, `errorMessage`, `errorCode`, and `stack`, redacted the same way. A known `AppError` whose status is 500 is logged at `ERROR` because it is a server failure; its `details` object is not copied into the log. Expected client failures (`VALIDATION_ERROR`, `NOT_FOUND`, `RESPONSE_TOO_LARGE`, other 4xx `AppError`s, Zod validation, and body-parser limits) are not logged at `ERROR`. A stored event document that fails schema checks is logged at `WARNING` with issue paths only.

```
severity="ERROR"
jsonPayload.message:"Unhandled MCP tool error"
jsonPayload.tool="list_cards"
```

```
jsonPayload.message:"Unhandled API error"
jsonPayload.route="/api/cards/:id"
jsonPayload.requestId="REQUEST_ID"
```

## Example queries

In Logs Explorer, set the time range to the last 7 days. These filters target the structured line. Group the results with the chart or log fields pane.

Human UI requests by surface:

```
jsonPayload.message="request"
jsonPayload.actorType="human"
jsonPayload.surface=("web_ui" OR "mobile_ui")
```

Group by `jsonPayload.surface`.

MCP tool calls, then group by `jsonPayload.mcpTool`:

```
jsonPayload.message="request"
jsonPayload.mcpMethod="tools/call"
```

Failed MCP tool calls (error rate is this count divided by the tool-call count above), grouped by `jsonPayload.mcpTool`:

```
jsonPayload.message="request"
jsonPayload.mcpMethod="tools/call"
jsonPayload.mcpOutcome!="ok"
```

The Cloud Run request log is a separate entry. These filters do not include it. If a query is empty, confirm the function's service is the `api` Cloud Run service (`resource.labels.service_name="api"`).

## Gaps

- Client disconnects before the response finishes are not logged.
- `mcpDurationMs` includes response serialization after the handler, and it excludes auth. It is not recorded for unauthenticated `/mcp` calls.
- Response capture is capped at 64KB and only installed for `tools/call`. Tool payloads are already capped near 18KB; a larger body yields `mcpOutcome: "UNKNOWN"`.
- JSON-RPC batches with more than one message are `mcpMethod: "batch"` with no tool name.
- Tasks completed per week stay on `GET /api/analytics/weekly` / `get_weekly_analytics` (activity rows). This log is request traffic, not card completions.
- REST API-key calls have `actorType`, `route`, and `status`, and no tool name.
