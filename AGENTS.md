# Agent Operating Guide (`agent-kanban`)

This repository is built step-by-step by coding agents following [`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md) and [`docs/PRD.md`](docs/PRD.md).

## 1. Mandatory Execution Loop

For every coding session:

1. **Read `docs/IMPLEMENTATION_PLAN.md`** and locate the **first unchecked step** (`- [ ]`).
2. **Check for `[HUMAN]` gate:**
   - If the next unchecked step is tagged `[HUMAN]`, **STOP IMMEDIATELY**.
   - Do not skip past it and do not fabricate cloud credentials or external accounts.
   - Present the exact checklist from that `[HUMAN]` step to the user and wait until the user confirms it is complete (and checks it off or asks you to verify and check it off).
3. **Work on exactly one step at a time.** Do not batch multiple steps into a single commit or jump ahead to future milestones.
4. **Build & write tests for the step** following the step's Deliverables and Acceptance Criteria.
5. **Run the Validation Gate:**
   - Execute **every** command listed in the step's **Validation Gate**, plus the baseline checks (`pnpm lint`, `pnpm -r typecheck`, `pnpm hygiene:check`, and existing regression tests).
   - **NEVER** mark a step `- [x]` unless every validation command passes with exit code `0`.
   - **NEVER** weaken, skip, or delete an existing test to make a step pass. If a prior test breaks, fix the regression before proceeding.
6. **Check off & commit directly to `main`:**
   - Change `- [ ]` to `- [x]` in **both** the Milestone Summary table and the step heading in `docs/IMPLEMENTATION_PLAN.md`.
   - Run `git diff --staged` sanity check for accidental secrets or personal details before committing.
   - Running `pnpm install` automatically configures the Husky `.husky/pre-commit` Git hook (via the `prepare` script). On every commit, the hook runs `pnpm hygiene:check` and `pnpm exec lint-staged` (`eslint` on staged JavaScript/TypeScript files and `prettier --check` on staged Prettier-supported files). **NEVER** bypass pre-commit hooks with `git commit --no-verify` (or `-n`) or disable them with `HUSKY=0`.
   - Commit all changes (including `docs/IMPLEMENTATION_PLAN.md`) directly to `main` with commit message format:
     ```text
     step(M<milestone>.<step>): <concise imperative summary>
     ```
     Example: `step(M1.2): implement core card CRUD and visibility enforcement`
   - Ensure `git status` is clean before moving to the next step.

## 2. Hard Architectural, Privacy & Security Invariants

Never violate these rules while implementing any step:

- **Public Repo Privacy & Secret Hygiene (ZERO TOLERANCE):**
  - This is a **public open-source repository** (`mhusk/agent-kanban`) built in public.
  - **NEVER** commit `.env` files, `.firebaserc` containing real production project IDs, API keys, service account JSON, WorkOS client/API secrets, webhook secrets, private keys, personal or family member names, real email addresses, home city/location, hardcoded personal timezones, personal calendar/renewal dates, or real household tasks/notes.
  - All deployment-specific values (Firebase project ID, WorkOS issuer/JWKS/client ID, `HOUSEHOLD_TIMEZONE`, backup bucket, `WEBHOOK_ENCRYPTION_KEY`) MUST come from environment variables or Google Secret Manager—never hardcoded in source, config, or docs.
  - Use strictly fictional fixture data in tests, docs, and seed scripts (e.g., `Alex Rivera`, `Sam Rivera`, `alex@example.test`, `sam@example.test`, `example.test` domains, generic `America/New_York` or `UTC` for DST unit tests).
  - Run `pnpm hygiene:check` before every commit (enforced automatically by `.husky/pre-commit` after `pnpm install`; never bypass with `--no-verify` or weaken it).
- **API-Only Data Access:**
  - `firebase/firestore.rules` MUST remain `allow read, write: if false;` for all client SDK paths.
  - `firebase/storage.rules` MUST remain `allow read, write: if false;` for direct client SDK paths (uploads/downloads happen strictly via API-minted short-lived signed URLs).
  - All human UI and agent reads/writes MUST go through the Cloud Functions API (`apps/api`).
- **Strict Emulator Auth Guard:**
  - `AUTH_MODE=emulator` (local RSA test keypair + Dev User Switcher) is permitted **ONLY** when `FUNCTIONS_EMULATOR === 'true'` or `NODE_ENV === 'test'`.
  - The API MUST throw and refuse to boot if `AUTH_MODE=emulator` is set outside emulator/test mode.
- **Visibility Isolation:**
  - Every card query, single-card read/write, search, comment, attachment, activity query, snapshot, and event poll MUST filter by `visibleToUserIds` containing the caller's `userId` (or `ownerUserId` for agents).
  - Unauthorized card IDs MUST return `404 Not Found` (never leak card existence via `403` on card ID lookups).
- **Agent Loop Suppression:**
  - Writes with `actorType === 'agent'` MUST **NEVER** emit events to `events/{eventId}` or trigger webhooks.
  - Only `actorType === 'human'` writes and scheduled time checks (`card.due_soon`, `card.overdue`) emit events.
- **Shared Handlers for REST & MCP:**
  - MCP tools in `/mcp` MUST call the exact same typed handler/service functions as the Express REST routes—never duplicate business logic, validation, or visibility checks.
- Any MCP tool or schema change must bump `SHARED_VERSION` and update the tools fixture (`pnpm mcp:tools-fixture`).
- **No Plaintext Webhook Secrets:**
  - Subscription secrets MUST be envelope-encrypted (AES-256-GCM) with `WEBHOOK_ENCRYPTION_KEY` before writing to Firestore, and API keys MUST be stored only as SHA-256 hashes.
- **CI/CD Supply-Chain & Version Pinning:**
  - Every third-party GitHub Action `uses:` reference in `.github/workflows/` MUST be pinned to a full 40-character commit SHA with an inline version comment (e.g., `# v4.4.0`). Do not use mutable major tags like `@v4` or `@v2`. Action SHA updates are automated weekly via `.github/dependabot.yml`.
  - Global CLI installs MUST pin exact versions across CI and local agent provisioning: `firebase-tools@15.40.0` (in `.github/workflows/verify-reusable.yml`, `.github/workflows/deploy.yml`, and `.agents/environment.json`) and `@google/stitch@0.14.2` (in `.github/workflows/stitch-context-sync.yml`).

## 3. When You Get Stuck

If a validation command fails and you cannot resolve it cleanly after investigating:
- Do **not** check off the step.
- Do **not** leave broken code committed to `main`.
- Summarize the exact failing command, error output, root cause hypothesis, and options, and stop to ask the user.

## 4. Feature plans

New feature implementation plans go in `docs/features/`, one file per feature, named after the feature (kebab-case). `docs/IMPLEMENTATION_PLAN.md` links to those files by path and does not duplicate them. If a feature idea is not defined yet, both the feature file and the link in `docs/IMPLEMENTATION_PLAN.md` must say so and must not invent the design.

## 5. Codebase Map & Verification Guide

### Directory map

- `packages/shared/src/` — Zod schemas, shared domain helpers (priority escalation, recurrence, search tokenization, tag normalization), and `SHARED_VERSION`.
- `apps/api/src/routes/` — Thin Express routers using `asyncRoute`, `requireReqAuth`, and `sendIdempotent` from `routes/routeUtils.ts`; delegate all logic to handlers.
- `apps/api/src/handlers/` — Business logic shared by REST and MCP:
  - `cards/` (re-exported via `cards.ts`): helpers (`deps.ts`, `sorting.ts`, `presenters.ts`, `pagination.ts`) and operations (`create.ts`, `list.ts`, `search.ts`, `read.ts`, `update.ts`, `status.ts`, `complete.ts`, `activity.ts`, `recurring.ts`).
  - `priorities/` (re-exported via `priorities.ts`): `shared.ts`, `bulk.ts`, `bulkComplete.ts`, `smartQuery.ts`, `snapshot.ts`.
  - Single-file domain handlers: `notes.ts`, `checklists.ts`, `comments.ts`, `attachments.ts`, `tags.ts`, `events.ts`, `analytics.ts`, `subscriptions.ts`, `agentConnections.ts`, `shipments.ts`, `ship24Webhook.ts`, `users.ts`.
- `apps/api/src/mcp/` — Streamable HTTP MCP server (`server.ts`), domain tool registrars (`tools/*.ts`, registration order pinned by `apps/api/fixtures/mcp-tools-version.json`), and version-pin helper (`mcpToolsFixture.ts`).
- `apps/api/src/services/` — Cross-cutting side effects (`activity.ts`, `events.ts`, `idempotency.ts`, `webhookDispatcher.ts`, `webPush.ts`, `noteLinks.ts`, `ship24Client.ts`, `ship24Sync.ts`, `mcpOauth*.ts`).
- `apps/api/src/lib/` — Low-level helpers (`visibility.ts`, `boundedScan.ts`, `errors.ts`, `crypto.ts`, `apiKeys.ts`, `responseBudget.ts`, `firebase.ts`, `origin.ts`, `requestLog.ts`, `errorLog.ts`, `webhookDestination.ts`, `emulatorAuth.ts`, `mcpOauth.ts`, `ship24Secrets.ts`).
- `apps/api/src/jobs/` — Scheduled jobs (`dueScanner.ts`, `dailyMaintenance.ts`).
- `apps/web/src/` — React + Vite PWA: `lib/api/` resource clients (re-exported via `lib/api.ts`), `pages/` (thin page shells), `components/` (including `settings/` and `cardDetail/`), and `hooks/`.

### Adding an endpoint + MCP tool

1. Add or update Zod schemas and types in `packages/shared/src/schemas/` and export from `packages/shared/src/index.ts`.
2. Implement the typed handler in `apps/api/src/handlers/`:
   - Use `apps/api/src/lib/visibility.ts` (`visibleCardsQuery`, `visibleNotesQuery`, `visibleCollectionQuery`, `loadVisibleCard`, `loadVisibleCardInTransaction`, `assertCardVisible`, `assertNoteVisible`) for all card/note queries and lookups. `apps/api/src/__tests__/visibility.unit.test.ts` fails if raw `where('visibleToUserIds', 'array-contains', ...)` appears outside `lib/visibility.ts`.
   - Emit events only via `apps/api/src/services/events.ts` so agent-loop suppression stays enforced.
3. Wire the Express route in `apps/api/src/routes/` with `asyncRoute` + `requireReqAuth` (and `sendIdempotent` for idempotent writes).
4. Register the MCP tool in the matching `apps/api/src/mcp/tools/*.ts` calling the exact same handler; bump `SHARED_VERSION` in `packages/shared/src/index.ts` and run `pnpm mcp:tools-fixture` (note: tool array order and descriptions affect the fixture hash).
5. Add the web API client helper in `apps/web/src/lib/api/<resource>.ts` (re-exported from `apps/web/src/lib/api.ts`).
6. Add unit tests (`src/__tests__/`) and, when Firestore/Storage/routing/UI behavior changes, integration tests (`apps/api/tests/`) or E2E tests (`e2e/`).

### API test tiers & verification matrix

- **Shared CI / Deploy verification workflow (`.github/workflows/verify-reusable.yml`):** Both `.github/workflows/ci.yml` (`pull_request`) and `.github/workflows/deploy.yml` (`main` pushes and `workflow_dispatch`) call `.github/workflows/verify-reusable.yml`, which runs two parallel jobs behind a `verify` status gate:
  - `static` (no Java or Playwright): `pnpm hygiene:check`, `pnpm lint`, `pnpm format:check`, `pnpm typecheck`, `pnpm test`, and `pnpm build`.
  - `emulator` (Java 21 + cached Playwright Chromium, `firebase-tools@15.40.0`, and Firebase emulators): `pnpm build` followed by `firebase emulators:exec --project demo-agent-kanban --only firestore,storage,functions,hosting "pnpm run test:emulator-all"` (uploading `playwright-test-results` on failure).
  - `verify`: lightweight status gate (`needs: [static, emulator]`) requiring both parallel jobs to succeed.
  - Local full verification remains `pnpm ci:verify`, which runs both tiers sequentially. Direct Markdown-only pushes to `main` skip both workflows because `deploy.yml` ignores `**.md` and `ci.yml` runs on `pull_request` only, while documentation pull requests still run `ci.yml`.
- **Tier 1 (fast, no emulator):** `pnpm test` runs root Vitest, `packages/shared` tests, `apps/api/src/__tests__/` unit tests, and `apps/web/src/__tests__/` unit tests.
- **Tier 2 (Firebase emulators required):** `apps/api/tests/rules.test.ts` (`test:rules`), `apps/api/tests/*.test.ts` (`test:integration` or single-domain scripts such as `test:cards`, `test:mcp`, `test:notes`, `test:webhooks`, `test:auth`, `test:bulk`, `test:tags`, `test:events`, `test:push`, `test:jobs`, `test:schedule`, `test:attachments`, `test:analytics`), and `e2e/*.spec.ts` (`pnpm test:e2e`).
- **Java 21 note:** CI, Deploy, and `.agents/environment.json` all pin `firebase-tools@15.40.0` (v16 requires Java 25). If your global `firebase` CLI is v16+ on Java 21, run emulator commands via `npx --yes firebase-tools@15.40.0 emulators:exec ...`.

| Changed area                                            | Fast check                                                                  | Full emulator check                                                                                                                              |
| ------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `packages/shared/`                                      | `pnpm typecheck && pnpm test`                                               | `pnpm ci:verify`                                                                                                                                 |
| `apps/api/src/{lib,handlers,services,routes,mcp}/`      | `pnpm --filter @agent-kanban/api typecheck && pnpm --filter @agent-kanban/api test && pnpm --filter @agent-kanban/api build` | `firebase emulators:exec --project demo-agent-kanban --only firestore,storage,functions "pnpm --filter @agent-kanban/api test:integration"` (or matching `test:<domain>`) |
| `apps/api/src/mcp/`                                     | Same as above + `pnpm mcp:tools-fixture`                                    | `... "pnpm --filter @agent-kanban/api test:mcp"`                                                                                                 |
| `firebase/*.rules`                                      | `pnpm hygiene:check`                                                        | `firebase emulators:exec --project demo-agent-kanban --only firestore,storage "pnpm --filter @agent-kanban/api test:rules"`                      |
| `apps/web/src/`                                         | `pnpm --filter @agent-kanban/web typecheck && pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web build` | `firebase emulators:exec --project demo-agent-kanban --only firestore,storage,functions,hosting "pnpm exec tsx scripts/seed-emulator.ts --reset && pnpm test:e2e"` |
| Full PR / release check                                 | `pnpm hygiene:check && pnpm lint && pnpm format:check && pnpm typecheck && pnpm test && pnpm build` | `pnpm ci:verify`                                                                                                                                 |

