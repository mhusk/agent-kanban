# Maintainability Refactor

Status: **Implemented** (all 7 phases completed on branch `refactor/maintainability`).

## Goal

Make the codebase easier for coding agents (and humans) to read, change, and verify. No behavior changes: every REST response, MCP tool definition, Firestore read/write, and UI flow stays the same.

## Non-goals

- No new features, endpoints, MCP tools, or schema fields.
- No change to the MCP tools fixture (`apps/api/fixtures/mcp-tools-version.json`). If the fixture would change, the change is out of scope for this plan.
- No change to Firestore/Storage rules, auth, or visibility semantics.

## Phases

Each phase is a separate commit and must pass the validation gate below before the next phase starts.

### Phase 1 — Route boilerplate

- Add `apps/api/src/routes/routeUtils.ts` with `asyncRoute(handler)` (forwards rejected promises to `next`) and a single `requireReqAuth(req)`.
- Replace the hand-written `void (async () => { try … catch next })()` wrappers and the eight duplicate `requireReqAuth` definitions in `apps/api/src/routes/*`.

### Phase 2 — Visibility helpers

- Add helpers in `apps/api/src/lib/visibility.ts` for the `visibleToUserIds array-contains` query filter and for loading one visible card (404 on missing or not visible).
- Use them at existing call sites where the swap is mechanical.
- Add a unit test that fails if a new raw `where('visibleToUserIds', 'array-contains', …)` appears outside the helper module and an explicit allowlist.

### Phase 3 — Split `handlers/cards.ts`

- Move the generic helpers (cursor encode/decode, byte-budget pagination, comparators, Trello helpers, presenters, date filter parsing) into focused modules.
- Split the handlers into `apps/api/src/handlers/cards/*.ts` by operation. `handlers/cards.ts` stays as a re-export barrel so existing imports keep working.

### Phase 4 — MCP server structure

- Move tool registrations out of the single `createMcpServer` function into `apps/api/src/mcp/tools/*.ts` modules grouped by domain.
- Extract repeated description fragments (for example the priority score explanation) into constants and the `cardId`/`id` alias check into one helper.
- The generated tool list must stay byte-identical (`pnpm mcp:tools-fixture` produces no diff).

### Phase 5 — Split `handlers/priorities.ts`

- Separate bulk operations, smart queries, and the workspace snapshot into their own modules behind a re-export barrel.

### Phase 6 — Web client structure

- Split `apps/web/src/lib/api.ts` by resource behind a re-export barrel.
- Split `SettingsPage.tsx` into one component per settings section.
- Split `CardDetailPage.tsx` into section components.

### Phase 7 — Agent docs and test discoverability

- Add a code map, an "add an endpoint + MCP tool" recipe, and a "changed X → run Y" test table to `AGENTS.md`.
- Document the two API test tiers (`src/__tests__` unit, `tests/` emulator integration).

## Validation gate (every phase)

- `pnpm hygiene:check`
- `pnpm lint`
- `pnpm format:check`
- `pnpm typecheck`
- `pnpm test`
- `pnpm build`
- `pnpm mcp:tools-fixture` leaves `git status` clean (Phases 3–5)
- Emulator integration suite (`firebase emulators:exec … "pnpm run test:emulator-all"`) at the end of the API phases and before merge
