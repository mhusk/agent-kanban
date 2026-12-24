# WorkOS Connect OAuth 2.1 for Multi-Harness MCP

- **Date:** 2026-12-23
- **Status:** Implemented (requires WorkOS Connect dashboard setup + `WORKOS_AUTHKIT_DOMAIN` secret + deploy to activate in production).
- **Supersedes:** [`gemini-mcp-connector.md`](gemini-mcp-connector.md)
- **Scope:** Use WorkOS AuthKit / Connect (`WORKOS_AUTHKIT_DOMAIN`) as the OAuth 2.1 authorization server for `/mcp` so interactive harnesses (Antigravity, Meta Muse, Grok/GrokBot, OpenAI ChatGPT/Codex, Claude, Gemini) connect via standard OAuth (CIMD, DCR, or pre-registered Connect OAuth apps) without API keys. Static `ak_` API keys remain as an optional fallback for headless scripts, cron jobs, and webhook-woken bots.

## Goal

Replace the single-client, in-app Gemini OAuth broker (`/oauth/*`, `MCP_OAUTH_*`, and `mcpOauth*` Firestore collections) with standard WorkOS Connect OAuth 2.1 so any compliant MCP harness can connect, auto-register a personal connection row in Settings → Agent Connections, attribute comments/activity with its harness name instead of generic `MCP Client`, and be disconnected (with optional upstream WorkOS revocation) from inside Agent Kanban.

## Locked design

1. **Authorization Server — WorkOS AuthKit / Connect.**
   - Configured via `WORKOS_AUTHKIT_DOMAIN` (HTTPS origin, e.g., `https://<subdomain>.authkit.app` or a verified custom AuthKit domain; trailing slash stripped).
   - Enable **Client ID Metadata Document (CIMD)** and **Dynamic Client Registration (DCR)** under **Connect → Configuration** in the WorkOS Dashboard.
   - Register `https://<FIREBASE_PROJECT_ID>.web.app/mcp` (or `PUBLIC_APP_ORIGIN + '/mcp'`) as a **Resource Indicator** and mark it as the default so clients that omit `resource` still receive tokens with the matching `aud` claim.
2. **Discovery endpoints.**
   - `GET /.well-known/oauth-protected-resource` (and `.../mcp`) returns:
     - `resource`: `resolveMcpResourceUri(origin, config.publicAppOrigin)` (`<origin>/mcp`)
     - `authorization_servers`: `[config.workosAuthkitDomain]` when in `workos` mode with `WORKOS_AUTHKIT_DOMAIN` set (otherwise falls back to `WORKOS_ISSUER` or the emulator issuer)
     - `bearer_methods_supported`: `['header']`
     - `scopes_supported`: `['openid', 'profile', 'email', 'offline_access']` (`offline_access` ensures WorkOS AuthKit returns a refresh token when clients request `openid` from Protected Resource Metadata)
   - `GET /.well-known/oauth-authorization-server` proxies `${WORKOS_AUTHKIT_DOMAIN}/.well-known/oauth-authorization-server` (60s in-memory cache, `Cache-Control: no-store`, 5s upstream timeout) for older MCP clients that look up authorization server metadata on the MCP server origin.
3. **Retire the bespoke in-app Gemini broker.**
   - Remove `apps/api/src/lib/mcpOauth.ts`, `apps/api/src/routes/mcpOauth.ts`, `apps/api/src/services/mcpOauthAccess.ts`, `apps/api/src/services/mcpOauthFlow.ts`, `apps/api/src/services/mcpOauthStore.ts`, and `apps/api/src/__tests__/mcpOauth.test.ts`.
   - Remove `MCP_OAUTH_CLIENT_ID`, `MCP_OAUTH_CLIENT_SECRET`, and `MCP_OAUTH_REDIRECT_URIS` from config and `.github/workflows/deploy.yml`.
   - Remove the `/oauth/**` Hosting rewrite in `firebase.json`, the `/oauth/` service-worker denylist entry in `apps/web/src/lib/spaNavigation.ts`, and the `/oauth/` surface rule in `apps/api/src/lib/requestLog.ts`.
4. **Strict token boundary & immediate agent stamping.**
   - Web REST (`/api/*`) stays unchanged: accepts only web-app WorkOS JWTs (`iss === WORKOS_ISSUER`, `client_id === WORKOS_CLIENT_ID`) as `actorType: 'human'` and `ak_` API keys as `actorType: 'agent'`. WorkOS Connect MCP tokens are rejected with `401`.
   - MCP (`/mcp`) uses `createMcpAuthMiddleware`:
     - Accepts `ak_` API keys (`actorType: 'agent'`).
     - Verifies WorkOS Connect JWTs (`iss === WORKOS_AUTHKIT_DOMAIN`) against `${WORKOS_AUTHKIT_DOMAIN}/oauth2/jwks` requiring `aud === resolveMcpResourceUri(...)`, rejecting `sub_profile === 'ai_agent'`, and requiring non-empty `sub` and `client_id`. Resolves the household allowlist user and stamps `actorType: 'agent'` immediately so agent-loop suppression is always enforced.
     - Falls back to web-app/emulator JWT verification (`verifyJwt`) for backward-compatible callers and tests.
5. **Auto-onboarding personal OAuth connections.**
   - On the first `/mcp` call for a `(ownerUserId, oauthClientId)` pair, atomically create an `authType: 'oauth'` document in `agentConnections` using deterministic ID `conn-oauth-<sha256(ownerUserId + '\0' + oauthClientId).slice(0, 32)>` (prevents duplicates under concurrency and requires no new Firestore composite index).
   - Fields added to `AgentConnectionSchema` (all defaulted for backwards compatibility): `oauthClientId`, `oauthApplicationId`, `lastUsedAt`, `revokedUpstream`. Internal Firestore-only fields stripped by `toPublicAgentConnection`: `oauthSessionId`, `revokedSids`, `platformUserEdited`, `clientInfoName`, `workosAppName`.
   - `lastUsedAt` updates are throttled to once every 5 minutes unless another field also changed.
6. **Auto-naming priority (never overwrites manual edits).**
   1. WorkOS Connect application `name` (when optional `WORKOS_API_KEY` is configured),
   2. Non-generic MCP `initialize` `params.clientInfo.name` (common slugs normalized, e.g., `antigravity` → `Antigravity`, `chatgpt` → `ChatGPT`, `codex` → `Codex`, `claude-ai` → `Claude`, `meta-muse` → `Meta Muse`, `grokbot` → `GrokBot`),
   3. Friendly CIMD HTTPS URL/hostname name (e.g., `chatgpt.com/oauth/client.json` → `ChatGPT`, `chatgpt.com/oauth/codex/client.json` → `Codex`),
   4. Shortened `client_id` fallback (`OAuth MCP (<prefix>)`).
   - Editing `platform` in Settings sets `platformUserEdited: true` so auto-naming never overwrites user edits.
7. **Per-harness comment & activity attribution.**
   - MCP auth populates `connectionId`, `platform`, and `agentName` (`X-Agent-Name` header → `connection.defaultAgentName` → `connection.platform`).
   - Comments and activity reuse existing `formatActorLabel`: `Antigravity (agent)` by default, or `Chief of Staff via Antigravity (agent)` when a default/per-call agent name differs from `platform`.
8. **Disconnect, optional `WORKOS_API_KEY` upstream revocation & reconnect.**
   - Optional `WORKOS_API_KEY` is passed via GitHub Actions secret → Cloud Functions env (same pattern as `WORKOS_CLIENT_ID`). Deploys succeed whether set or unset.
   - **Disconnect** (`DELETE /api/agent-connections/:id`): sets `revoked: true` and records the active `oauthSessionId` (`sid`) in `revokedSids` (capped to last 50) for immediate (0-second) cutoff. If `WORKOS_API_KEY` is configured, resolves `oauthApplicationId` (cached or looked up via `GET /user_management/users/:workosUserId/authorized_applications`), calls `DELETE /user_management/users/:workosUserId/authorized_applications/:applicationId`, and sets `revokedUpstream: true`.
   - **Reconnect:** disconnected rows stay visible in Settings tagged `Revoked`. A fresh WorkOS consent (`sid` not in `revokedSids` and different from the revoked `oauthSessionId`) auto-reactivates the existing row while preserving custom `platform`, `defaultAgentName`, and `@handle`.
   - **Re-enable** (`POST /api/agent-connections/:id/reenable`): restores locally disconnected (`revoked && !revokedUpstream`) OAuth connections after checking handle availability. Returns `400 REVOKED_UPSTREAM` when the authorization was revoked in WorkOS.
   - **Rotate** (`POST /api/agent-connections/:id/rotate`): rejected with `400 NOT_API_KEY_CONNECTION` on OAuth rows (and omitted in the UI).
9. **API keys stay as a fallback.**
   - Settings → Agent Connections keeps the API key creation form and `Rotate`/`Revoke` actions for headless scripts, cron jobs, and webhook-woken bots.

## Manual activation checklist (after merge & deploy)

### WorkOS Dashboard (Staging / Production)

1. Open **Connect → Configuration** and note your **AuthKit domain** (e.g., `https://<subdomain>.authkit.app` or your custom auth domain).
2. Enable **Client ID Metadata Document (CIMD)**.
3. Enable **Dynamic Client Registration (DCR)** for clients that have not yet migrated to CIMD (such as Gemini).
4. Add `https://<FIREBASE_PROJECT_ID>.web.app/mcp` (or `PUBLIC_APP_ORIGIN + '/mcp'`) as a **Resource Indicator** and click **Set as default**.
5. *(Optional)* Remove the retired `https://<FIREBASE_PROJECT_ID>.web.app/oauth/callback` redirect URI from the web AuthKit application. Keep `https://<FIREBASE_PROJECT_ID>.web.app/callback`.

### GitHub Actions secrets

1. Add `WORKOS_AUTHKIT_DOMAIN` = `https://<subdomain>.authkit.app` (or custom AuthKit domain).
2. *(Optional)* Add `WORKOS_API_KEY` to enable upstream WorkOS authorization revocation and official Connect app name lookup.
3. Delete retired secrets `MCP_OAUTH_CLIENT_ID`, `MCP_OAUTH_CLIENT_SECRET`, and `MCP_OAUTH_REDIRECT_URIS`.
4. Deploy `main` via **Actions → Deploy**.

### Connecting harnesses

Paste `https://<FIREBASE_PROJECT_ID>.web.app/mcp` into the custom MCP connector dialog for **Antigravity**, **Meta Muse**, **Grok / GrokBot**, **ChatGPT / Codex**, **Claude**, or **Gemini**, choose OAuth / automatic registration, and sign in with an allowlisted household account. The harness appears automatically in **Settings → Agent Connections** after its first MCP request.

## Validation

```bash
pnpm hygiene:check
pnpm lint
pnpm format:check
pnpm typecheck
pnpm test
pnpm build
npx --yes firebase-tools@15.40.0 emulators:exec --project demo-agent-kanban --only firestore,storage,functions,hosting "pnpm run test:emulator-all"
```
