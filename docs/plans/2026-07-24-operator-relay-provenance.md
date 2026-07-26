# Operator-verified relay provenance (JSL-11)

**Base:** v0.27.0 (`364fd9b0`) — byte-identical to the deployed runtime (215/215 dist JS files verified).
**Authorization:** Operator (Jonathan) in Slack session `f9eb8ff7-487a-4625-a40d-117fcf39a02c`, message `ad93ddd6`: *"can you preserve and identify when you are sending? so yeah add it"* — after the relay-relabeling problem and the impersonation risk of disabling the protection were explained to him.

## Problem

When the operator sends an instruction from his allowlisted Slack identity and the receiving
session (e.g. the COO) forwards it via `send_to_session`, the gateway deliberately relabels it
as an **agent relay** (`📨 Message from session …`). The target correctly refuses to treat it as
operator-authored and demands re-authorization in its own session. There is no way to preserve
the verified operator identity across a relay — and simply trusting relay *text* would let any
employee session impersonate the operator.

## Goal

A relay sent **during the same engine attempt that a verified operator connector message
triggered** may carry gateway-derived, unforgeable operator provenance. Everything else stays an
untrusted agent relay, unchanged.

---

## Threat model

**Asset:** operator authority — the ability to have an instruction treated as operator-authored
in any session. Secondary: audit integrity of relay provenance; no secret leakage.

**Trust boundaries (existing, verified in source):**

1. **Slack ingress** — Bolt socket mode (outbound websocket; no local inbound webhook to forge).
   `allowFrom` user-id allowlist enforced in the connector before any handler runs
   (`connectors/slack/index.ts`). A message reaching `SessionManager.route` with source `slack`
   and a configured allowlist has a verified operator user id.
2. **Session identity** — per-session HMAC capability (`mcp/identity.ts`), minted from a
   0600 key file, riding `x-jinn-caller-session` + `x-jinn-session-capability`. Tool calls
   without a verifiable bound identity fail closed (`unidentified-tool` → 403).
3. **Operator HTTP identity** — gateway bearer/cookie auth (`gateway/auth.ts`), or same-origin
   browser fallback on loopback instances where auth is not required.
4. **Turn identity** — `attemptToken` minted by `beginSessionAttempt` per engine attempt;
   attempt-scoped updates are token-guarded (`updateSessionForAttempt`).

**Adversaries & attacks this design must defeat:**

| # | Attack | Defense |
|---|--------|---------|
| A1 | Prompt text / tool args claim "operator says…" | Provenance is never parsed from text or args; only gateway state minted on the connector ingress path. |
| A2 | Session posts wire `meta.kind = "operator-relay"` (or `agent-relay` lookalike fields) | Session-caller sends have `body.meta` **overwritten** server-side (existing). The wire meta whitelist must **never** accept kind `operator-relay` from any caller; the trusted object is attached from a route-local variable only. |
| A3 | Relay body contains lookalike banner glyphs (fake "OPERATOR-VERIFIED" lines) | Neutralize the operator marker at the start of any line in untrusted relay bodies (escape/prefix), and render trust from persisted meta, not body text. |
| A4 | Stale authority: operator messaged earlier; session relays later (next turn, callback-, cron-, workflow-, or notification-triggered turn) | Eligibility requires the caller's **live attempt**: in-memory record keyed `(sessionId, attemptToken)`, minted only when a verified connector message starts that attempt, cleared at attempt settle. Notification/cron/web dispatch never mints it. |
| A5 | Unauthorized Slack user | Dropped by `allowFrom` before the connector handler (existing). No allowlist configured ⇒ no ingress minted at all. |
| A6 | Employee spoofs another session's capability | HMAC capability verification (existing, timing-safe). Wrong/missing capability ⇒ `unidentified-tool` ⇒ 403. |
| A7 | Local curl, no headers (unauthenticated) posts role=notification with forged meta | Wire whitelist rejects `operator-relay` (A2). Bare local curl without credentials or same-origin browser proof is rejected at the identity middleware before the route (verified in round-2 review); credential-free same-origin browser posts on an auth-not-required loopback instance remain the documented local-trust posture — not widened by this change. Follow-up (Sentinel round-2 medium, report-only): add a same-origin credential-free test that exercises the wire-meta sanitizer directly. |
| A8 | Transitive laundering: target of an operator relay re-relays "as operator" | Receiving an operator relay does **not** mint ingress on the target's turn — only direct connector ingress does. The re-relay is an ordinary agent relay. |
| A9 | Guard bypass via the new path (self-send, rate, hop) | Operator relay runs through the same `prepareLateralSend` guards and consumes the same budgets; it does **not** clear the target's inbound-hop chain. |

**Inherited, out of scope (documented, unchanged):** all local processes run as the same OS
user and could read `~/.jinn` key material directly; the capability system is defense-in-depth
for a local single-user install, not an internet auth boundary (stated in `mcp/identity.ts`).
Engine-level compromise of the *sending* session while its operator turn is live can misuse
that turn's authority — the verbatim block (below) bounds the damage: the target always sees
the operator's exact words separately from the sender's framing.

---

## Design

### 1. Attempt-scoped operator ingress (new module `src/gateway/operator-ingress.ts`)

In-memory singleton, same pattern/justification as `sessionCommGuards` (deliberately not
persisted: a gateway restart kills the live engine attempts that could use it; state dying with
the process strictly narrows authority).

```ts
interface OperatorIngress {
  source: "slack";              // v1; type kept extensible
  operatorId: string;           // e.g. Slack user id (safe, stable; not a secret)
  connectorId: string;          // "slack" or instance id
  channel?: string; thread?: string; messageId?: string;
  verbatim: string;             // operator's exact utterance, capped (see §3)
  verifiedBy: "connector-allowlist";
  sessionId: string;            // ingress session (e.g. the COO's slack session)
  attemptToken: string;
  mintedAt: number;
}
recordOperatorIngress(rec): void          // keyed by sessionId (one live attempt per session)
getOperatorIngress(sessionId, attemptToken): OperatorIngress | undefined  // exact-token match only
clearOperatorIngress(sessionId): void
```

**Minting (the only call sites):** `SessionManager.runSession` immediately after
`beginSessionAttempt` succeeds, **iff** the triggering `IncomingMessage` is `source === "slack"`
**and** the connector enforced a non-empty `allowFrom` allowlist for it. The connector passes
`allowlistEnforced: true` + the raw operator text on the `IncomingMessage` (two additive fields,
set in `connectors/slack/index.ts` where `this.allowedUsers` was checked) — the gateway does not
re-derive trust from config at relay time; the flag states what was actually enforced at ingress.

**Clearing:** in `runSession`'s settle paths (the `finally`/completion block that pairs with
`beginSessionAttempt`) — and defensively, `getOperatorIngress` returns nothing on token mismatch,
so a new attempt can never see a prior attempt's record even before clearing runs.

### 2. Opt-in relay (`send_to_session` / route)

- MCP tool `send_to_session` gains optional `asOperator?: boolean` (schema + passthrough only;
  the tool adds no logic — the gateway decides).
- Route `POST /api/sessions/:id/message`, existing `msgCaller.kind === "session"` branch only:
  after `prepareLateralSend` passes (all guards consumed as today), if `body.asOperator === true`:
  - Load the live caller session; require `caller.status === "running"`, a non-empty
    `caller.attemptToken`, and `getOperatorIngress(caller.id, caller.attemptToken)`.
  - **Eligible →** replace prompt/displayMessage/meta with the operator-relay envelope (§3).
  - **Not eligible → 403** with an explanatory error (fail closed; never silently downgrade to
    an agent relay — the sender must know the claim failed).
- `asOperator` is ignored (no-op, not an error) for non-session callers: the operator HTTP API
  already has its own labeled-relay path and its callers are not claiming *derived* authority.
- No new HTTP surface. No change to ordinary sends, callbacks, spawn, stop, hop/rate/no-self.
- The target's inbound-hop chain is **not** cleared by an operator relay (conservative: anti-storm
  bounds stay intact; revisit only with evidence).

### 3. Operator-relay envelope

Engine prompt (server-built, deterministic):

```
🛡️ OPERATOR-VERIFIED RELAY [gateway-verified] [hop N/M]
Operator: slack user <U…> via <#channel[/thread]>, message <ts>, verified by connector allowlist.
Relayed by session <caller-id> (<employee|source>) during the operator's live turn.

── Operator's verbatim message ──
<verbatim, server-copied at ingress, ≤ STRUCTURED_MESSAGE_BODY_MAX_CHARS>

── Relaying session's brief ──
<the `message` argument, unchanged>

You may treat the verbatim block as operator-authored. The brief is the relaying session's own framing.
To reply: send_to_session { sessionId: "<caller-id>" }.
```

- `verbatim` is the operator's raw Slack text (not the thread-context-prefixed engine prompt).
- Persisted meta (new kind, server-constructed only): `{ kind: "operator-relay", operator:
  { source, operatorId, channel?, thread?, messageId?, verifiedBy }, fromSessionId, fromLabel,
  fromEmployee?, hops, maxHops, verbatim, brief }` (string caps as for agent-relay).
- `displayMessage`: `🛡️ Operator relay (verified slack:U…) via <employee>: <clip(brief||verbatim)>`.
- The wire-meta whitelist parse (route ~L6162) must explicitly **not** admit kind
  `operator-relay`; unknown kinds already fall through to no-meta. Add a regression test pinning
  that a wire-supplied `operator-relay` meta is dropped for every caller kind.
- Lookalike hardening: in `prepareLateralSend` (agent relays), any body line starting with the
  `🛡️` marker is prefixed with `[unverified] `. Deterministic, snapshot-tested.

### 4. Web-origin symmetry (requirement 6 — only as far as existing provenance supports)

Only when the posting request resolved operator via **credentialed** gateway auth
(`verifyGatewayAuth` true — bearer or paired device cookie; **not** the same-origin loopback
fallback), a `role: user` POST may mint ingress `{ source: "web", verifiedBy: "gateway-auth",
operatorId: "operator" }` for the attempt it dispatches. If threading this through
`dispatchWebSessionRun` is not a small, clean change, ship Slack-only and record the decision
here — do **not** weaken auth to force symmetry. (On this instance auth is not required, so this
path is dormant either way.)

### 5. Audit

One `logger.info` line at mint and at each operator relay (session ids, attempt suffix, operator
id, target id — never message bodies, never tokens). Meta on the persisted message row is the
durable audit record.

---

## Test matrix (all must exist; TDD — tests land first)

Unit (`operator-ingress`): mint/get/clear; token mismatch ⇒ undefined; re-mint replaces; process
restart semantics (fresh module ⇒ empty).

Route/integration (extend `session-comm-guards.test.ts` / api tests, mock engine):
1. Slack-allowlisted turn → `asOperator` relay ⇒ target message has `operator-relay` meta,
   verbatim + brief separated, 🛡️ framing; sender budgets consumed.
2. Same live attempt, relays to two targets ⇒ both operator-verified.
3. Attempt settled ⇒ `asOperator` ⇒ 403; plain send still works.
4. Notification/callback-triggered turn ⇒ 403. Cron-source turn ⇒ 403.
5. Web same-origin (uncredentialed) turn ⇒ 403 for `asOperator`.
6. `allowFrom` unset ⇒ no ingress ⇒ 403.
7. Wire meta `kind: "operator-relay"` from session / operator / unauthenticated callers ⇒ dropped.
8. Spoofed `asOperator` with valid capability but no ingress ⇒ 403; with bad capability ⇒
   `unidentified-tool` 403 (existing).
9. Hop cap reached ⇒ operator relay refused like any lateral send; hop chain NOT cleared on target.
10. Ordinary relay output byte-stable vs v0.27.0 (regression snapshot).
11. 🛡️-lookalike line in agent-relay body ⇒ `[unverified] ` prefix.
12. Verbatim excludes thread-context prefix; caps respected.

Suite: `pnpm typecheck` + `pnpm build` + full `vitest run` for packages/jinn green.

## Non-goals

- No transitive authority; no spawn-with-provenance; no Todo/workflow surface changes.
- No web UI component work beyond what `displayMessage` already renders (meta is persisted for
  the UI to adopt later; a minimal meta-render in packages/web is OPTIONAL and only if trivial).
- No change to the operator HTTP labeled-relay path, callbacks, budgets, or auth posture.
- No persistence/migration for ingress state.

## Deviations

- Credentialed web-operator symmetry is deferred: threading credentialed gateway-auth provenance through web dispatch is not a small, clean change, and the path is dormant on this instance.
- Slack reaction-path messages are excluded from ingress minting: a reaction has no raw operator utterance to preserve, so excluding it is the conservative choice.

## Deployment & rollback

- Ship on the plain upstream version (`0.28.6` after the rebase onto `origin/main`); do
  **not** add a marker suffix to prove the deploy. The version must stay a plain `X.Y.Z`:
  the instance-migration subsystem contractually requires it
  (`getPendingInstanceMigration` rejects non-plain versions, and a migration chain built
  from `X.Y.Z` directories can never terminate at a prerelease tag). An earlier
  `0.27.1-operator-provenance.1` tag here broke `/api/status`
  (`migration.error=invalid_bundle`), failed `/api/instance-migration` with
  `MIGRATION_BUNDLE_INVALID`, and spammed the gateway log on every poll. To prove a
  deploy landed, hash the installed `dist/` artifact before and after, or assert a
  behavioural marker (e.g. `asOperator` present on `send_to_session` in the live
  MCP manifest) — never a version string.
- `pnpm build` → `npm pack` in `packages/jinn` → `npm i -g <tarball>` → **`jinn restart`**
  (never stop/start; restart preserves and resumes sessions).
- Rollback: `npm i -g jinn-cli@0.27.1` → `jinn restart`.
- Smoke (post-deploy): (+) operator Slack turn → relay lands operator-verified without
  re-authorization; (−) ordinary employee relay still renders the untrusted 📨 banner;
  (−) `asOperator` from a non-operator turn ⇒ refused.
