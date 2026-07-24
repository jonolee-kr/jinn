# JSL-11 security review — round 2 of 2

## Final verdict: APPROVE-WITH-NOTES

Ship against the supplied threshold. No critical or high-severity findings remain. The round-1 operator-brief injection vulnerability is fixed, the ordinary-relay whitespace bypass is fixed, the manifest budget is back under its unchanged cap, and the requested live-attempt/rate/hop tests pass. One medium test-coverage issue remains and is report-only under the stated threshold.

## Findings

### Critical

None.

### High — blocking

None.

### Medium — report-only

1. The anonymous loopback forged-meta test stops at authentication and does not exercise the wire-meta whitelist  
   `packages/jinn/src/gateway/__tests__/session-attempt-race.test.ts:341-369`

   Scenario: the test is named as though it proves an auth-disabled, credential-free caller's supplied `meta.kind = "operator-relay"` is dropped by the notification-meta sanitizer. It deliberately omits same-origin browser proof at line 363, receives the global `unidentified-tool` 403 at line 367, and persists no message. A future regression that admitted `operator-relay` from an allowed, credential-free same-origin loopback request would not be caught by this test. The committed design document also still describes unauthenticated local callers as able to post plain messages, while the current bare-curl posture rejects them before the route.

   Threshold mapping: **medium / report-only** — this is a defense-in-depth test and documentation gap; the production sanitizer still rejects unknown `operator-relay` metadata, and session/operator caller coverage remains present.

   Concrete minimal fix: run this case as the auth-disabled same-origin loopback browser request already supported by the helper, expect the POST to be accepted, then assert the persisted notification has no `operator-relay` metadata. Update A7 in the design document to distinguish bare local curl from credential-free same-origin browser requests.

### Low / info

None.

## Round-1 finding verification

### High: brief delimiter and trusted-marker injection — fixed

`neutralizeUntrustedRelayText` is shared by ordinary relays and verified-operator briefs:

- `packages/jinn/src/gateway/session-comm-guards.ts:221-223`
- `packages/jinn/src/gateway/api.ts:6088-6101`

It prefixes reserved lines after line start, LF, or CR; tolerates spaces, tabs, and carriage returns; recognizes both bare `🛡` and VS16 `🛡️`; and recognizes `──` envelope delimiters. The sanitized brief is used in the engine prompt and display message, while the original capped brief is retained in trusted metadata at `api.ts:6120`.

The operator envelope itself is constructed after neutralization and is never passed through the helper, so its genuine banner and verbatim delimiter remain intact. The integration test asserts exactly one unprefixed `── Operator's verbatim message ──` line and exact preservation of the original brief in audit metadata.

The astral shield literal is correct without a `/u` flag: the regex literal contains and matches the exact UTF-16 surrogate pair. The optional `\uFE0F` then covers the VS16 form.

### Medium 1: whitespace lookalike bypass — fixed

The regex accepts leading spaces, tabs, and CR before reserved markers. Unit tests pin bare-shield, VS16-shield, whitespace, CR, and delimiter cases. `prepareLateralSend` uses the same helper, so prompt, display, and persisted ordinary-relay body remain consistent.

Marker-free ordinary relay output remains byte-stable: the existing exact-object assertion is unchanged and passes. The helper returns identical text when no reserved marker is present.

### Medium 2: manifest budget — fixed without gaming

- The hard cap remains unchanged at **7,595 tokens** in `tool-manifest-budget.test.ts:8`.
- The Pi attestation is **7,594 tokens** in `tool-manifest-budget.test.ts:13`.
- Recovery came from prose only: `send_to_session` was shortened from “Send a follow-up message to another session; gateway guards apply.” to “Send to another session.” and the optional `asOperator` property description was removed. The schema, property name, type, required array, and behavior remain intact.
- The exact tokenizer gate, over-budget mutation test, required/enum stability test, and fail-closed attestation test remain unchanged in strength.
- Updated hashes correspond to the intentionally changed manifest, and the isolated exact manifest suite passes all four tests. The cap was not raised and no assertion was loosened.

### Medium 3: real-seam coverage — substantially fixed, with the one note above

The delta now covers:

- A live Slack-origin `SessionManager.route` attempt held open by a pending engine, successful `asOperator` delivery during that attempt, and 403 after settlement.
- A real notification POST dispatched through `SessionQueue`, with `asOperator` denied during the resulting live turn.
- Direct rate-window accounting: ten verified sends accepted and the next refused with 429.
- Direct hop-cap refusal with 400.
- Original audit metadata versus sanitized engine/display text.

The remaining anonymous loopback test issue is the medium finding above.

## Delta-only regression scan

- No genuine verified envelope is neutralized; only untrusted relay body/brief text enters the helper.
- Marker-free ordinary relay strings are unchanged and retain the existing exact regression assertion.
- No self-send, rate, hop, attempt-token, lifecycle, or wire-meta production guards were loosened.
- No new authority source was introduced.
- The Slack reaction change is explanatory only and correctly documents why reactions cannot mint provenance.
- The production delta contains no eval-specific branch, fixture special case, or test-only bypass.

## Reward hacking and overfitting

- No existing tests were deleted, weakened, converted to vague matchers, or snapshot-loosened.
- Fix tests landed in commit `12a9a617` before implementation commit `acae327e`.
- The high-severity regression uses exact delimiter counts, exact transformed marker text, and exact original metadata preservation.
- Rate and hop tests exercise the real route and exact refusal statuses.
- The manifest ceiling stayed at 7,595. Recovery came from production prose reduction; the test cap was not raised. Updating only the hashes would not have made the exact 7,617-token failure pass, and the isolated exact tokenizer test now passes at the attested 7,594.
- The shared neutralizer is property-oriented rather than shaped to one fixture: it handles line boundaries, horizontal whitespace, bare/VS16 shields, and delimiters.
- One residual overfitting concern remains: the anonymous loopback test title claims forged-meta sanitization, but its assertions only prove middleware rejection. This is the medium finding and does not conceal a production elevation path.

## Scope growth

No unrelated production feature was added in `4fb52550..HEAD`. Production changes are limited to the shared neutralizer, applying it to operator briefs, concise tool-manifest prose, and a clarifying Slack reaction comment. The remaining delta consists of targeted tests and committing the design/round-1 review documents.

## Remaining-risk summary for the complete feature

- A1/A2: prompt text and wire metadata cannot mint provenance; `operator-relay` metadata remains route-local and server-constructed.
- A3: trusted-marker and delimiter counterfeiting is neutralized in both ordinary relays and operator briefs, including whitespace-prefixed forms.
- A4: authority remains bound to a running session and exact attempt token, and is cleared on settlement.
- A5/A6: Slack allowlist enforcement and capability-bound session identity remain the trust roots.
- A7: bare unauthenticated mutation requests currently fail at the identity middleware; same-origin credential-free sanitizer coverage should be added as noted.
- A8: notification/callback turns do not mint ingress, preventing transitive laundering.
- A9: operator relays consume the unchanged sender rate window and hop budget and preserve the target's inbound hop chain.
- Inherited same-OS-user compromise and a compromised sender during the live operator turn remain documented platform risks. The sanitized envelope preserves the intended bound that sender framing cannot counterfeit a second operator-verbatim section.
- Exotic Unicode confusables outside the reserved literal markers remain a model-presentation risk, but cannot create trusted metadata and are below the supplied threshold.

## Independent verification

Toolchain:

- Node `v22.20.0`
- pnpm `10.6.4`

Observed results:

- `pnpm typecheck`: **passed**
- Feature-focused suites:
  - Test files: **4 passed / 4**
  - Tests: **93 passed / 93**
- Isolated manifest-budget suite:
  - Test files: **1 passed / 1**
  - Tests: **4 passed / 4**
- Full `pnpm exec vitest run`:
  - Test files: **280 passed, 16 failed / 296**
  - Tests: **3,487 passed, 4 failed, 97 skipped / 3,588**

Full-suite failure attribution:

- Known box-specific baseline failures reproduced: `activity/performance`, `filter-regex-redos`, and `regex-eval-dist-shape`. `todo-replay-watermark` did not fail in this particular run.
- Eleven unrelated suites exceeded their 10-second `beforeAll` import/setup timeout under full-suite load; one also emitted a teardown follow-on because setup never initialized its registry. A representative affected suite, `activity-endpoint`, passed **4/4** in isolation.
- `lifecycle-stop` exceeded its 5-second test timeout under full-suite load and passed **15/15** in isolation.
- The manifest exact-budget test exceeded its 5-second timeout under full-suite load; the isolated manifest file passed **4/4**.
- No feature-focused test failed, and no full-suite failure produced an assertion mismatch in the JSL-11 delta.

## Final ship call

**APPROVE-WITH-NOTES / SHIP.** There are zero critical and zero high findings. The single medium test-quality note does not block under the supplied threshold.

DONE
