# Implementation Plan: Comment at an agent

- **Date:** 2026-11-28
- **Status:** Complete
- **Scope:** Agent-connection handles, card comments, `card.commented` payload, webhook subscription filters, Settings, and the card comment composer. No new event type, Firestore index, secret, or scheduled job. M6.3 stays unchecked.

## Goal

A person types `@handle` in a card comment and addresses one of their own agent connections. Other members' agents do not resolve. The comment stores `mentionedAgentConnectionIds`. A human `card.commented` webhook includes those ids, and a subscription can filter so it fires only when that agent is mentioned.

That mention wakes the one GrokBot tied to that connection. One handle is one bot. The wake does not pick a routine and does not send `X-Agent-Name` as a router. The woken bot reads the card and that comment, then takes action based on the comment.

## Wake transport

Confirmed 2026-11-29: deliver the wake on the webhook subscription the agent connection already owns. Use the existing `card.commented` delivery. Do not add an event type, a callback URL, a routine, or an `X-Agent-Name` header.

That delivery already carries the card and the comment. The body has `cardId` plus the card fields on every event (`title`, `status`, `tags`, assignees, due, `timezone`) and the comment fields `commentId` and `text`. Add `mentionedAgentConnectionIds` next to `mentions`. No new payload shape is required.

Matching honors ownership: each active subscription whose `connectionId` is in `mentionedAgentConnectionIds` receives this `card.commented` body, even when its event-type or tag filters would not. A subscription owned by a different connection is not woken by that mention. A connection with no active subscription stores the mention and sends no wake. Do not create a subscription to fill that gap.

An earlier reading of this draft said a mention does not call Grok. That reading is superseded. The `mentionedConnectionIds` filter still narrows ordinary matching. It is not a substitute for the ownership wake.

## Assumptions & Open Decisions

- Confirmed (2026-11-29): a resolved mention wakes the one GrokBot tied to that connection (one handle, one bot) by delivering the existing `card.commented` webhook to the active subscriptions that connection owns. See Wake transport. It does not pick a routine and does not send `X-Agent-Name` as a router. The woken bot reads the card and that comment, then takes action based on the comment.
- Confirmed: keep the existing `card.commented` event. Add the mentioned connection ids to the comment and to that event's payload. Add an optional subscription filter. Do not add `card.agent_mentioned`.
- Confirmed: each connection gets its own handle, using the same `HandleSchema` as household users (`a-z`, `0-9`, `_`, `-`, max 32, stored lowercase).
- Confirmed: a comment resolves agent handles only against connections owned by the comment's `ownerUserId`. Another household member's agents are not suggested and do not resolve.
- Confirmed: first version includes the Settings handle field, the comment picker, and the webhook filter control. MCP uses the same handlers, so it picks up resolution and the filter without a new tool.
- A handle is optional. Existing connections stay valid with `handle: null` and cannot be `@mentioned` until one is set.
- `@` tokens that match a household user stay person mentions (`mentions[]`). An agent handle that matches any user handle is rejected. A new user handle that matches any agent-connection handle is rejected. One `@` namespace.
- Among one owner's non-revoked connections, handles are unique. A revoked connection is not suggested, does not resolve, and does not block reuse of its handle.
- Clearing the handle uses the same empty-string-to-null behavior as `defaultAgentName`.
- Agent-authored comments still store resolved ids when the text names the owner's agents. They still emit no `events/{eventId}` document and no webhook.
- Subscriptions that omit `mentionedConnectionIds` keep today's matching behavior. When the filter is set, it ANDs with the other filters: the event payload's `mentionedAgentConnectionIds` must intersect it. Pairing that filter with an event type other than `card.commented` suppresses those other events, because only `card.commented` carries the field. The Settings help text says so.
- Filter ids must be the caller's own non-revoked connections. Any other id is rejected with the same not-found response used for a missing connection. No new Firestore index: resolution and uniqueness read the owner's existing `agentConnections` query and match handles in memory.
- Highlight in the thread uses household user handles plus the signed-in user's own agent handles. Another member still sees the `@handle` text; it is not styled as a known mention on their screen.

## Phases & Validation Gates

### Phase 1: Shared schemas

**Changes:**

- [x] Add optional `handle` (`HandleSchema.nullable().default(null)`) on `AgentConnectionSchema`. Accept it on `CreateAgentConnectionSchema` and `UpdateAgentConnectionSchema`, mapping `""` to `null`.
- [x] Add `mentionedAgentConnectionIds` (`z.array(EntityIdSchema).default([])`) on `CommentSchema`.
- [x] Add optional `mentionedConnectionIds` on `SubscriptionFiltersSchema`.
- [x] Lock the new fields in `packages/shared/src/__tests__/schemas.test.ts`, including an old comment object that omits `mentionedAgentConnectionIds` and an old connection that omits `handle`.

**Validation Gate 1:**

- Command / check: `pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/shared typecheck`
- Expected result: exit code 0.
- If it fails: the new field default is missing, so a fixture that predates the field fails `safeParse`.

### Phase 2: Resolve handles, record them, and filter webhooks

**Changes:**

- [x] On create and update of an agent connection, reject a handle that matches another of the owner's non-revoked connections or any `users.handle` (`409`).
- [x] On `POST /api/admin/users` and `scripts/bootstrap-user.ts`, reject a handle that matches any `agentConnections.handle` (`409` / the script's existing handle error).
- [x] In `createCardCommentHandler`, keep user resolution as it is. Resolve any remaining `@` handles against the caller's non-revoked connections that have a handle. Write `mentionedAgentConnectionIds` in mention order, deduped. Include them in the activity diff and in the `card.commented` payload next to `mentions`.
- [x] Leave `writeEventInTransaction` unchanged for `actorType === 'agent'`: the comment is stored, and no event is written.
- [x] In `normalizeFilters` and `matchesSubscription`, treat `mentionedConnectionIds` like `mentionedUserIds`, reading `event.payload.mentionedAgentConnectionIds`.
- [x] Deliver that same `card.commented` body to each active subscription whose `connectionId` is listed in `mentionedAgentConnectionIds`, including when the subscription's other filters would skip `card.commented`. Do not create a new event, subscription, callback URL, routine, or `X-Agent-Name` header. A connection with no active subscription stores the mention and sends no wake.
- [x] On subscription create and update, reject a `mentionedConnectionIds` entry the caller does not own as a non-revoked connection.
- [x] Update the MCP `add_comment` description to say `@` handles resolve to household users and to the caller's own agent connections. `manage_subscriptions` already takes `SubscriptionFiltersSchema`.
- [x] Extend `apps/api/tests/comments-recurrence.test.ts` and `apps/api/tests/events.test.ts`: `@agenthandle` owned by the commenter is stored and present on the human `card.commented` event; a household `@user` still resolves only to `mentions`; an unknown handle and another member's agent handle resolve to neither list; an agent-authored comment stores ids and writes no event.
- [x] Extend `apps/api/src/__tests__/webhooks.unit.test.ts`: a subscription with `mentionedConnectionIds` matches only an intersecting payload, and a subscription without that filter still matches.

**Validation Gate 2:**

- Command / check: `pnpm --filter @agent-kanban/api test && pnpm --filter @agent-kanban/api build && firebase emulators:exec --project demo-agent-kanban --only functions,firestore "pnpm --filter @agent-kanban/api test:comments-recurrence && pnpm --filter @agent-kanban/api test:events && pnpm --filter @agent-kanban/api test:agent-auth && pnpm --filter @agent-kanban/api test:webhooks"`
- Expected result: exit code 0.
- If it fails: unit webhook failures are in `matchesSubscription` before any emulator work. Emulator failures are in comment resolution or event payload shape. A missing-event assertion on an agent comment means loop suppression regressed.

### Phase 3: Settings handle, comment picker, and webhook control

**Changes:**

- [x] Settings create and edit for an agent connection include a handle field. The connection row shows `@handle` when one is set.
- [x] `MentionTextarea` accepts the signed-in user's non-revoked connections that have a handle, listed after people and labeled as agents. Choosing one inserts `@handle`. Matching includes handle, `defaultAgentName`, and platform.
- [x] The card comment composer passes those connections. `renderCommentText` highlights the viewer's own agent handles the same way it highlights household handles.
- [x] The webhook form offers "Only when these agents are mentioned" when `card.commented` is selected, writing `filters.mentionedConnectionIds`. The subscription row shows those connections as chips. Help text states that other selected event types will not be delivered while this filter is set.
- [x] Add a web unit test for the suggestion filter (people and agents, query match, revoked and handle-less connections omitted).

**Validation Gate 3:**

- Command / check: `pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/web typecheck`
- Expected result: exit code 0.
- Browser, while the emulator app is running: set a handle in Settings, open a card, type `@`, pick that agent, post, and see the handle highlighted. Save a webhook filtered to that connection and see the chip on the subscription row.
- If it fails: a type error on `MentionTextarea` means the composer is still passing only `User[]`. A picker that lists another member's agent means the list was not limited to the signed-in user's connections.

### Final Phase: Documentation

**Changes:**

- [x] Update `docs/PRD.md`: comments record `mentionedAgentConnectionIds`; `card.commented` includes them; subscription filters include `mentionedConnectionIds`; `agentConnections` include `handle`.
- [x] Update the webhook filter sentence in `README.md` to include `mentionedConnectionIds`.
- [x] Mark the checkboxes in this file and set **Status** to `Complete`.
- [x] Point the Feature ideas link in `docs/IMPLEMENTATION_PLAN.md` at this file as specified. Do not copy these phases into that file, and do not check off M6.3.

**Final Validation Gate:**

- Command / check: `pnpm lint && pnpm -r typecheck && pnpm hygiene:check && pnpm --filter @agent-kanban/shared test && pnpm --filter @agent-kanban/web test && pnpm --filter @agent-kanban/api test`
- Expected result: exit code 0.
- If it fails: hygiene failures are personal strings in fixtures. Use `example.test` addresses and fictional names only.
