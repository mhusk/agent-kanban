# Gemini custom MCP connector

- **Date:** 2026-12-16
- **Status:** Superseded by [`workos-mcp-oauth.md`](workos-mcp-oauth.md). The in-app `/oauth/*` broker, `MCP_OAUTH_*` environment variables, and `mcpOauth*` Firestore collections have been removed in favor of WorkOS AuthKit / Connect OAuth 2.1 (CIMD + DCR).
- **Scope:** A confidential OAuth client the API itself issues, so Gemini can connect to `https://<FIREBASE_PROJECT_ID>.web.app/mcp` with a client id and client secret. The web app WorkOS client stays PKCE-only. Settings → Agent Connections API keys stay `Authorization: Bearer <API_KEY>`.

## Goal

Gemini’s “Connect to an MCP server” dialog asks for an OAuth client id and client secret when the server has no dynamic client registration. The existing agent-kanban AuthKit application is a public PKCE client and has no client secret. A WorkOS API key is not that secret. This client fills that gap without registering clients at runtime.

## Locked design

1. **The confidential client lives on this API.** `MCP_OAUTH_CLIENT_ID` and `MCP_OAUTH_CLIENT_SECRET` are the credentials Gemini stores. The API compares them when Gemini calls `/oauth/token` and `/oauth/revoke`. The id is an identifier Gemini sends in the browser. The secret is a password. Neither value is hardcoded.
2. **All three settings are required together, and only in WorkOS auth mode.** `MCP_OAUTH_CLIENT_ID`, `MCP_OAUTH_CLIENT_SECRET`, and `MCP_OAUTH_REDIRECT_URIS`. If all three are unset, the client is off and protected-resource metadata still points at `WORKOS_ISSUER`. If only some are set, the API refuses to boot. `AUTH_MODE=emulator` keeps the dev user switcher and leaves this broker off even when the three values are present.
3. **Runtime source is environment variables.** Production deploy copies GitHub Actions secrets of the same names into the Cloud Functions environment, the same channel as `WORKOS_CLIENT_ID`. The API does not read Secret Manager for these three values. Secret Manager is a reasonable place to hold the generated secret before copying it into the GitHub Actions secret.
4. **Login still goes through the existing AuthKit application.** `/oauth/authorize` checks the Gemini client id and an allowlisted redirect, then sends the browser to WorkOS with the web app’s `WORKOS_CLIENT_ID`, PKCE, and `redirect_uri` `https://<FIREBASE_PROJECT_ID>.web.app/oauth/callback`. WorkOS never sees the Gemini client secret. The website sign-in screen keeps using that same `WORKOS_CLIENT_ID` and `/callback`. It must not use `MCP_OAUTH_CLIENT_ID`. Gemini’s `state` is an opaque value around 2,400 characters. The API stores up to 4,096 characters and returns that exact value on the code redirect and on an `invalid_request` redirect. A longer value is still rejected, and the error redirect includes it instead of omitting `state`.
5. **The WorkOS access token is checked with the existing rule, then discarded.** The callback exchanges the WorkOS code with PKCE (no client secret) and runs `verifyJwt`. That check still requires `iss` to match `WORKOS_ISSUER` and `client_id` to match `WORKOS_CLIENT_ID` exactly. A token for any other WorkOS client is rejected and Gemini receives `access_denied`. The WorkOS access token is not returned to Gemini.
6. **Gemini’s access tokens are separate bearers.** After the WorkOS check and the household allowlist check succeed, the API issues an opaque access token (`mcoat_…`, 1 hour) and refresh token (`mcort_…`, 90 days). `/mcp` and the rest of the API accept that access token in addition to a web-app WorkOS JWT and an `ak_` API key. The WorkOS `client_id` comparison is not widened.
7. **The token is the household user.** The same allowlist used for the web app runs on every request. Card and note visibility is unchanged, including `404` for ids the user cannot see. On `/mcp`, request logs record `actorType: "human"`, matching a web JWT. Tool handlers still stamp agent activity the way they already do for JWT callers. API keys remain `actorType: "agent"`.
8. **PKCE and the client secret are both required.** Gemini must send `S256` PKCE. The token endpoint accepts `client_secret_basic` and `client_secret_post`. A wrong secret is `401 invalid_client` and does not burn the authorization code. A wrong PKCE verifier, redirect, or replayed code is `400 invalid_grant`.
9. **Refresh tokens are not rotated.** A refresh returns a new access token and the same refresh token, so Gemini can keep the link. Refresh does not call WorkOS again. Removing the user from the household allowlist blocks API use on the next request. Revoking the AuthKit session in WorkOS does not, by itself, revoke this refresh token. `POST /oauth/revoke` with the client secret revokes the grant when Gemini disconnects.
10. **There is no registration endpoint.** Discovery does not advertise `registration_endpoint`. Gemini must use the manual client id and secret fields. Dynamic client registration stays unavailable.
11. **Redirects are an exact allowlist.** `MCP_OAUTH_REDIRECT_URIS` is a comma-separated list of absolute URIs with no query, fragment, or embedded credentials. Production entries are `https`. A redirect that is not on the list gets `400` and is not forwarded. The list is deployment configuration, not a value checked into the repo.
12. **Firestore holds only hashes of codes and tokens.** Collections: `mcpOauthTransactions`, `mcpOauthCodes`, `mcpOauthGrants`, `mcpOauthAccessTokens`, `mcpOauthRefreshTokens`. Rules stay deny-all. Abandoned authorize attempts can leave a transaction document; nothing sweeps them. The PKCE verifier in that document is useless once the WorkOS attempt expires.

## What stays out

- No WorkOS Connect application, AuthKit custom domain, or dynamic client registration.
- No second WorkOS client id in the JWT check.
- No Settings screen for this client. Agent Connections API keys are unchanged.
- No new MCP tools and no `SHARED_VERSION` bump.
- Scopes are not a permission system. A successful login grants the same API access as that household user on the web.

## Setup

Generate the client id and secret on your own machine. Keep the secret in GitHub Actions (or Secret Manager, then copy it into the GitHub Actions secret). Do not paste the secret into chat, issues, or the repository.

```bash
python3 -c 'import secrets; print("gemini_" + secrets.token_urlsafe(18))'
openssl rand -base64 32
```

The first command prints the client id. The second prints the client secret.

### WorkOS (Staging, agent-kanban application)

1. Add this Redirect URI next to the existing web callback `https://<FIREBASE_PROJECT_ID>.web.app/callback`:
   `https://<FIREBASE_PROJECT_ID>.web.app/oauth/callback`
2. Copy the Gemini redirect URI you already added on that application into `MCP_OAUTH_REDIRECT_URIS`. This API allowlists that exact URI. The browser returns to it only after WorkOS has redirected to `/oauth/callback` and the household user has been allowlisted.
3. Leave the AuthKit application as a PKCE client. Leave API keys on that application empty. The JWT template in Gotcha 1 stays required for a first login that links `workosUserId` by verified email.

### GitHub Actions secrets

Set all three, or leave all three unset. A partial set stops the API from booting.

| Secret | Value |
| :--- | :--- |
| `MCP_OAUTH_CLIENT_ID` | The generated client id |
| `MCP_OAUTH_CLIENT_SECRET` | The generated client secret |
| `MCP_OAUTH_REDIRECT_URIS` | Exact Gemini redirect URI. Separate extra URIs with commas. |

Deploy writes them into the Functions environment. Hosting rewrites `/oauth/**` to the API function (`firebase.json`). The installed board’s service worker must let those navigations through as well. Its app-shell fallback excludes `/oauth/` (along with `/api/`, `/mcp`, and `/.well-known/`). If it answers `/oauth/authorize` or `/oauth/callback` with the board, the browser stays on the app and Gemini never receives a code. The website sign-in path `/callback` is still an app-shell navigation.

After a deploy that changes the service worker, reload the board once so the updated worker takes control, then connect Gemini. `GET /.well-known/oauth-protected-resource` lists this origin as `authorization_servers`, and `GET /.well-known/oauth-authorization-server` returns the authorize and token URLs with no `registration_endpoint`.

### Gemini

1. In the Gemini web app, open Settings → Connected apps → Add a custom app.
2. MCP server URL: `https://<FIREBASE_PROJECT_ID>.web.app/mcp`
3. Open the additional settings and enter the client id and client secret from the secret store.
4. Continue and sign in as an allowlisted household user.
5. API-key clients (Grok and others) still use Settings → Agent Connections. Their header stays `Authorization: Bearer <API_KEY>`.

## Validation

```bash
pnpm --filter @agent-kanban/web exec vitest run src/__tests__/spaNavigation.test.ts
pnpm --filter @agent-kanban/api exec vitest run src/__tests__/mcpOauth.test.ts src/__tests__/auth.workos.test.ts src/__tests__/auth.unit.test.ts
pnpm lint
pnpm -r typecheck
pnpm hygiene:check
```

The WorkOS `client_id` rejection test in `auth.workos.test.ts` still has to fail a token whose `client_id` is not `WORKOS_CLIENT_ID`.
