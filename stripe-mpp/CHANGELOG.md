# Changelog

## 2026.12.28.1

### Changed

- Dependency bump: `mppx` `0.23.5` -> `0.24.2` (clears release-watch drift
  #325). No schema change. Upstream 0.24.0 removes the `mppx/mcp-sdk/*`
  subpaths, the `session` exports and pre-deprecated server options (Tempo,
  session and MCP only; not used here); 0.24.1 compares hex currency/recipient
  case-insensitively when binding a Credential to its route. The server `stripe`
  namespace no longer exposes `charge()`; the same SPT charge method is now
  `stripe.spt()` (the method's wire name/intent stay `stripe`/`charge`), so the
  model and contract tests call `stripeServer.spt(...)`.

## 2026.12.21.1

### Changed

- Dependency bump: `mppx` `0.22.14` -> `0.23.5`, `stripe` `23.3.0-beta.1` ->
  `23.5.0-beta.2` (clears release-watch drift #319). No schema change. Upstream
  notes: 0.23.2 makes `Credential.deserialize`/`Receipt.deserialize` strict
  (unpadded base64url, lowercase method, space after `Payment`); 0.23.5 tightens
  `Challenge` whitespace parsing and returns a 500 with `Retry-After` for Stripe
  charges with an unknown outcome. The stripe beta range lists no
  SharedPayment/IssuedToken changes. `PREVIEW_API_VERSION` is unchanged.

## 2026.12.15.1

### Changed

- Dependency bump: `mppx` `0.22.7` -> `0.22.14` (patch releases, none labelled
  breaking). No schema change. 0.22.14 is the newest release that satisfies the
  24h minimum-dependency-age policy; 0.22.15-0.22.20 are too new and will be
  taken in a later bump. Relevant upstream changes on the Stripe charge path:
  0.22.8 adds `methodDetails.livemode` to Stripe charge challenges; 0.22.9
  returns `CredentialReplayedError` for replayed PaymentIntents. The rest is
  Tempo, Zone, session, proxy, CLI or x402 work the model does not call.

## 2026.12.07.1

### Changed

- Dependency bumps: `mppx` `0.22.3` -> `0.22.7`, `linkCliVersion` default
  `1.7.0` -> `1.7.1`. No schema change.
- Hosts running the `link-cli` binary must upgrade to 1.7.1: the version check
  is fatal. The 1.7.1 release is patch-only; the MCP surface the model uses is
  unchanged, so the fake server only differs in the version string.

## 2026.12.01.1

### Changed

- Dependency bumps: `mppx` `0.17.0` -> `0.22.3`, `stripe` `23.2.0-beta.1` ->
  `23.3.0-beta.1`, `linkCliVersion` default `1.1.0` -> `1.7.0`. No schema
  change. `deno.lock` regenerated from scratch.
- Hosts running the `link-cli` binary must upgrade to 1.7.0: the version check
  is fatal. The 1.7.0 MCP surface the model uses is unchanged (same inner tools,
  streaming set and no read-only annotations), so the fake server and routing
  table are unchanged apart from the version.

## 2026.11.03.1

### Changed

- Dependency bumps: `mppx` `0.13.5` -> `0.17.0`, `stripe` `23.1.0-beta.1` ->
  `23.2.0-beta.1`, `linkCliVersion` default `0.28.0` -> `1.1.0`. No schema
  change.
- Hosts running the `link-cli` binary must upgrade to 1.1.0: the version check
  is fatal.

## 2026.10.25.10

- Repo-wide republish; no functional change.

## 2026.10.25.2

### Fixed

- **Consumer-buyer methods were broken against link-cli 0.19.1+ (including the
  pinned 0.28.0).** link-cli's stdio MCP server (built on `incur`) uses
  progressive tool discovery: `tools/list` returns only `search_tools`,
  `get_tool_details`, `call_read_tool` and `call_write_tool`, and a direct
  `tools/call` of `spend-request_create` (or any other inner tool) fails with
  JSON-RPC -32602 "Tool … not found". `lib/link_cli.ts` now reaches every inner
  tool as `call_write_tool { name, arguments }`. The reads go through
  `call_write_tool` too: link-cli 0.28.0 annotates no tool `readOnlyHint`, and
  `call_read_tool` refuses such tools ("Tool is not read-only"). The routing is
  a pinned per-tool table; the strict `linkCliVersion` check still guards it.
- **Streamed results are unwrapped.** `spend-request_create`,
  `spend-request_retrieve` and `mpp_pay` are generator commands, so their result
  is a JSON array of chunks; the model now uses the last chunk. An empty array
  is a failure: incur drops a generator's `c.error` (for example NOT_FOUND,
  POLLING_TIMEOUT or a duplicate spend request) and returns `[]`.
- Error results are unwrapped to their message (the wrapper's `{"error": …}`, an
  inner validation error's `code: message`, or plain text), and the
  call-to-action text incur appends after a success result is stripped before
  parsing.
- `paySpendRequest` records `pay-failed` when `mpp_pay` returns the paid
  request's HTTP response with a status of 400 or above (link-cli reports that
  as a successful tool result), and sends `domain`, which link-cli's `report`
  schema requires.

Method names, arguments and resource schemas are unchanged.

## 2026.10.25.1

Dependency bump for the upstream release drift tracked in #231:
`mppx@0.9.3 → 0.13.5`, `stripe@22.7.0-beta.1 → 23.1.0-beta.1`, and the
`linkCliVersion` drift-detection default `0.19.1 → 0.28.0`. No source change was
needed. Contract (`stripe_mpp_test.ts`) and adversarial/tamper
(`stripe_mpp_adversarial_test.ts`) suites pass **unmodified** apart from the pin
strings.

- **mppx** (0.10.0 … 0.13.5, read release notes for every version):
  - The Stripe SPT rail is byte-identical. `dist/Challenge.js`,
    `dist/Credential.js`, `dist/PaymentRequest.js`, `dist/Expires.js` and
    `dist/stripe/server/Charge.js` match 0.9.3 exactly, so the HMAC challenge-id
    binding, the codec and the per-currency `canOffer` minimums are unchanged.
    The crypto primitives in the regenerated lock are unchanged too:
    `@noble/hashes@1.8.0`, `@noble/curves@1.9.1`, `@scure/base@1.2.6`,
    `@scure/bip32@1.7.0` and `@scure/bip39@1.6.0`.
  - `Receipt` gains an optional `fundingCurrency` field. The change is additive.
  - Since 0.13.4, server-issued challenges carry an HMAC-bound random issuance
    nonce in `opaque` (`_mppx_nonce`). Route scope still lives in
    `request.methodDetails.metadata.scope`, so `expectedScope` checks are
    unaffected. A swamp-runtime smoke test (`createChallenge`, then
    `verifyCredential`) confirmed that an in-scope credential is accepted and a
    cross-scope one is rejected.
  - Breaking changes in the range only affect surfaces this model does not use:
    Tempo, EVM, x402, sessions, `stripe.create()`'s new shared-store
    requirement, and the CLI.
  - Peer `viem` floor is now 2.57.1 (locked at 2.57.10). The direct `zod` floor
    is now ^4.6.5, but zod stays externalized and shared with swamp. mppx uses
    only basic `zod/mini` APIs.
- **stripe** (`public-preview` channel): the model pins its own API version
  (`2026-04-22.preview`), so the SDK's new pinned API version does not change
  the wire format. No changes in the range touch the endpoints this model uses:
  SharedPayment issued/granted tokens, PaymentIntents, Refunds and `rawRequest`.
  From the 23.0.0 GA notes: incomplete response bodies now throw
  `StripeConnectionError` instead of `StripeAPIError`. Only the message is
  surfaced, and it is redacted.
- **link-cli**: the inputs of the six MCP tools this model calls
  (`spend-request_create`/`_retrieve`/`_cancel`, `payment-methods_list`,
  `mpp_pay`, `report`) were compared between 0.19.1 and 0.28.0 via
  `get_tool_details`. Changes are additive only (`useApprovalPolicy`,
  `approvedChallenge`, recurring fields), `currency` became optional (this model
  always sends it), and the removed `executionMethod` field was never sent.
  Hosts must upgrade the `link-cli` binary to 0.28.0, because the version check
  is fatal.
- README: setup now stores secrets with a prompting
  `swamp vault put <vault>
  <key>` instead of passing the value on the command
  line.

## 2026.10.15.9

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.8

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.7

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.6

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.5

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.4

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.3

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.2

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.1

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.14.2

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

### Security

- Bump the bundle-resolution pin `@modelcontextprotocol/sdk` 1.30.0 → 1.32.1 to
  clear GHSA-6qxp-vccf-f47h (HIGH), which blocked the dependency-trust gate.

## 2026.09.19.2

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.
- `idemKey`'s NUL-byte domain separator is now written as the literal `\x00`
  escape instead of a raw embedded NUL byte in the source. Source-representation
  change only: the hashed string, SHA-256 digests and idempotency keys are
  byte-identical before and after (verified against fixed inputs).
  `stripe_mpp.ts` is now ordinary UTF-8 text — see docs/MAINTAINING.md.

## 2026.09.19.1

Dependency bump: `mppx@0.8.14 → 0.9.3` (minor, preview channel, bundled runtime
dep) + `stripe@22.4.0-beta.1 → 22.7.0-beta.1` (`public-preview` dist-tag
moved) + `linkCliVersion` drift-detection default `0.10.1 → 0.19.1`. Required a
real source change, not just version strings — see below.

- **mppx**: NO-OP on the fiat/SPT wire contract, confirmed on durable evidence.
  The crypto primitives are byte-identical in the regenerated lock
  (`@noble/hashes@1.8.0` backs the HMAC-SHA256 id-binding,
  `@noble/curves@1.9.1`, `@scure/base@1.2.6`, `@scure/bip32@1.7.0`,
  `@scure/bip39@1.6.0` all unmoved), and the upstream release notes for every
  intervening version (0.8.15, 0.8.17..0.8.19, 0.9.0..0.9.3) show no change to
  the HMAC challenge-id binding, key derivation, domain separators, or the
  Challenge/Credential/Receipt codec. `stripe_mpp_test.ts`'s golden vectors and
  `stripe_mpp_adversarial_test.ts` both pass **UNMODIFIED**. 0.9.0's breaking
  removal of the machineUSD charge/session flows does not apply — this model
  only imports the Stripe rail (`stripeServer.charge()`); no `machineUSD`,
  Tempo, x402, or EVM usage anywhere in the extension.
  - **Behavioural change (not wire format) required a source fix**: 0.8.17 added
    a `canOffer` gate in mppx's Stripe rail (`dist/stripe/server/Charge.js`,
    `minimumChargeAmountByCurrency`) that refuses to offer a charge below
    Stripe's per-currency minimum, surfacing as a bare
    `"No payment offers are available for this request"` from inside the
    library. Extended the model's own `MIN_CHARGE` table (`usd` only until now)
    to mirror all 32 currencies mppx enforces, and added a pre-flight check in
    `createChallenge` (immediately after the existing `isCanonicalMinorUnits`
    guard) so a sub-minimum request fails closed with a clear, model-level error
    naming the amount, currency, and floor — before a consumer is ever prompted
    — instead of the opaque library error. Raised the amount floor in
    `stripe_mpp_flow_property_test.ts`'s and
    `stripe_mpp_invariant_property_test.ts`'s amount arbitraries (1n → 50n) to
    stop generating amounts Stripe itself would never have accepted; this is
    correcting the property domain, not weakening it.
  - **New drift guard**: mppx's `minimumChargeAmountByCurrency` is module-local
    and not exported, so `MIN_CHARGE` is a hand-maintained copy that can
    silently diverge from upstream. Added 5 contract tests
    (`stripe_mpp_test.ts`) that probe mppx's REAL `canOffer` behaviour at the
    boundary — refuses at `floor - 1`, offers at `floor` — for a representative
    currency spread (`usd`, `gbp`, `huf`, `czk`, `jpy`: the two Link-relevant
    currencies, the two highest floors in the table, and a zero-decimal
    currency) rather than comparing the constant to itself, so a future upstream
    table change reddens this suite instead of the two copies quietly drifting
    apart.
- **stripe**: `public-preview` dist-tag genuinely moved
  (`npm view stripe
  dist-tags`). No SDK-surface changes this model depends on.
- **link-cli**: `@stripe/link-cli` drift-detection default re-pinned
  `0.10.1 → 0.19.1` on maintainer instruction (nine minors, release-notes
  evidence only — Link is still US-only, not live-verified). **Runtime
  consequence**: `lib/link_cli.ts`'s version check is FATAL, not advisory — it
  throws and aborts the call if the real binary's reported version differs from
  `linkCliVersion`. Any host still running a `link-cli` older than 0.19.1 will
  now hard-fail every consumer-grant call until the binary is upgraded. Updated
  the three fixture literals (`stripe_mpp_methods_test.ts`,
  `stripe_mpp_live_test.ts`, `lib/link_cli.test.ts`) alongside the default.
- Transitive drift from the lockfile regeneration: `viem 2.55.10 → 2.56.8`, `ox`
  gains a `0.14.45` peer variant, `@stripe/stripe-js 9.9.0 → 9.13.0`, peer
  `zod 4.4.3 → 4.5.4` (this package's own `zod` import already floats on
  `npm:zod@4`). `stripe`'s and `mppx`'s deps all keep sha512 integrity hashes;
  no stale `mppx@0.8.14` specifier remains.
- Re-bundle republishes with `0.9.3`/`22.7.0-beta.1` inlined. Full offline
  suite: 126 passed, 0 failed, 1 ignored (`stripe_mpp_live_test.ts`, requires
  real Link test-mode secrets, not run). 10000-run property soak: 28 passed, 0
  failed. Contract (`stripe_mpp_test.ts`) and adversarial/tamper
  (`stripe_mpp_adversarial_test.ts`) suites pass UNMODIFIED aside from the pin
  string and, in the contract suite, the new drift-guard tests appended at the
  end (no existing test body touched).

## 2026.09.17.1

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.09.01.1

Re-release of 2026.08.19.1 (beta), whose publish never reached the registry —
the repo-wide 2026.08.19.1 bump's `extension-publish` job did not complete for
this package, and that job only fires on a version bump. Content is unchanged
from 2026.08.19.1; its notes are carried forward below.

- Version bump and smoke test

## 2026.08.19.1

- Version bump and smoke test

## 2026.08.01.1

Dependency bump: `mppx@0.8.12 → 0.8.14` (patch, preview channel, bundled runtime
dep) + `linkCliVersion` drift-detection default `0.9.0 → 0.10.1`
(fixture/default only, no bundle impact).

- **mppx**: NO-OP on the fiat/SPT wire contract, confirmed on durable evidence.
  `deno task check` stayed clean (no method signature the model calls moved) and
  the full offline suite (121 tests) + the 10000-run property soak pass
  **UNMODIFIED**, including the byte-exact `stripe_mpp_test.ts` golden-vector
  test — the Challenge / Credential / Receipt codec, HMAC challenge-id binding,
  key derivation, and domain separators are unchanged. The 0.8.13/0.8.14 deltas
  are Tempo/SQLite/stablecoin patch changes plus additive APIs this fiat/SPT
  model does not import.
  - **Watch item**: 0.8.14 marks the legacy combined payment-verification hooks
    DEPRECATED (not removed, not yet used by this model) — a future mppx major
    that removes them will need re-verification, not just a version bump.
- **link-cli**: `@stripe/link-cli` re-pinned `0.9.0 → 0.10.1` on **release-notes
  evidence only** (additive/security changes, no documented stdio-MCP contract
  change) — **not live-verified**, Link is still US-only and the maintainer's
  account is EU (`stripe_mpp_live_test.ts` stays `ignore`d). The bump is
  required regardless: the drift-detection preflight (`lib/link_cli.ts`) rejects
  a real 0.10.1 binary unless `linkCliVersion` is bumped to match. Updated the
  three fixture literals (`lib/link_cli.test.ts`, `stripe_mpp_methods_test.ts`,
  `stripe_mpp_live_test.ts`) alongside the default; the `mpp_pay` /
  `paySpendRequest` spend-by-reference path stays on the same watch list as the
  rest of the consumer-buyer surface for the next real observation.
- Transitive drift from the lockfile regeneration: `viem 2.55.4 → 2.55.10`, `ox`
  gains a `0.14.33` peer variant alongside the existing `0.14.30` (mppx/viem
  resolve different ox ranges), `mppx` picks up the matching `viem@2.55.10` peer
  combination. `stripe` stays `22.4.0-beta.1` and `@stripe/stripe-js` stays
  `9.9.0` (both unchanged); the crypto primitives are byte-identical in the
  regenerated lock (`@noble/hashes@1.8.0`, `@noble/curves@1.9.1`,
  `@scure/base@1.2.6`, `@scure/bip32@1.7.0`, `@scure/bip39@1.6.0`) and every dep
  keeps its sha512 integrity hash.
- Re-bundle republishes with `0.8.14` inlined (extension deps are bundled at
  build time). All fixtures stay synthetic (RFC 2606 hosts, `_test_fixture_`
  ids) — no vectors were re-derived, since the golden test passed unmodified.

## 2026.07.21.2

Dependency bump: `mppx@0.8.6 → 0.8.12` (patch, preview channel). No breaking
changes to the Challenge / Credential / Receipt codecs or the Mppx / Stripe
server APIs.

- Wire format unchanged, on durable evidence: the crypto primitives are
  byte-identical in the regenerated lock (`@noble/hashes@1.8.0` backs the
  HMAC-SHA256 id-binding, `@noble/curves@1.9.1`, `@scure/*` all unmoved), and
  the upstream review of the `0.8.6..0.8.12` releases (0.8.7, 0.8.8, 0.8.9,
  0.8.11, 0.8.12 — 0.8.10 was never published) found **no** change to the HMAC
  challenge-id binding, key derivation, domain separators, or the
  challenge/credential/receipt serialization. The 0.8.7..0.8.12 deltas are
  Celo/Tempo/session-voucher and `mppx validate`-command code this fiat/SPT
  model does not import.
- Transitive drift from the lockfile regeneration: `viem 2.54.2 → 2.55.4`,
  `ox 0.14.29 → 0.14.30`, `@stripe/stripe-js 9.8.0 → 9.9.0`, and a prerelease
  inversion `@modelcontextprotocol/server 2.0.0-beta.2 → 2.0.0-alpha.4` (pulled
  via `incur`, off the crypto/wire path), plus test-only dedupes. `stripe` stays
  `22.4.0-beta.1` (unchanged — still the current public-preview dist-tag); every
  dep keeps its sha512 integrity hash.
- Re-bundle republishes with `0.8.12` inlined (extension deps are bundled at
  build time). Regression coverage: the full suite (120 offline tests) + the
  10000-run property soak re-run green against `0.8.12`, and the spec-fixture
  contract (`stripe_mpp_test.ts`) and adversarial/tamper
  (`stripe_mpp_adversarial_test.ts`) suites pass UNMODIFIED.

## 2026.07.21.1

Consumer buyer (Link grant): a human WITHOUT a Stripe account can now fund agent
payments from their **Link wallet**. Five methods behind a new `lib/link_cli.ts`
anti-corruption layer that drives Stripe's `link-cli` as an MCP server over
**stdio** (`link-cli --mcp`) — deliberately NOT its HTTP `serve` mode, which
binds all interfaces with `Access-Control-Allow-Origin: *` and no auth (see
`SPIKE-link-cli.md`).

- `listConsumerPaymentMethods`, `createSpendRequest`, `getSpendRequest`,
  `cancelSpendRequest`, `paySpendRequest`.
- The grant is spent BY REFERENCE (`mpp_pay --spendRequestId`); the model never
  holds a raw `spt_` (persists `lsrq_` only, strictObject resources). No Link
  token custody — link-cli owns its device-flow session on disk; the subprocess
  is spawned `clearEnv`.
- `createSpendRequest` is the PRIMARY binding guard (anchored payee, amount cap
  `≤500000` + `$0.50` USD floor, `context≥100`, response-echo) before the
  consumer is prompted; `paySpendRequest`'s pre-flight is advisory only.
- New non-secret globals: `linkCliPath` (absolute, fail-closed),
  `linkCliVersion` (drift-detection preflight), `allowLiveGrants` (default false
  → test mode).
- Extracted `pay`'s spend-guard into the shared `challengeGuardViolation()`
  helper (behaviour-preserving).
- **US-only** (Stripe Link) and inert without an authenticated co-located
  link-cli session; the four consumer methods fail closed, the existing 14 are
  unaffected. **Not live-verified** (Link is US-only; the maintainer is EU) —
  built on the observed v0.9.0 tool contract, pinned by fixtures.

## 2026.07.16.2

Housekeeping: aligned the model `version` field with the manifest version so the
published model type version and the package version do not drift (the CI
model-version check enforces this).

## 2026.07.13.1

Dependency bump: `mppx@0.8.5 → 0.8.6` (patch). No breaking changes to the
Challenge / Credential / Receipt codecs or the Mppx / Stripe server APIs.

- Upstream 0.8.6 relevant to this model: _preserved method-specific extension
  fields on receipts_ per the Payment-Receipt spec. The remaining 0.8.6 fixes
  are Tempo/crypto-path only (not exercised — this model is fiat/SPT).
- Re-bundle republishes with 0.8.6 inlined (extension deps are bundled at build
  time). Spec-fixture contract tests (`stripe_mpp_test.ts`) re-run green against
  0.8.6; full 97-test suite + property soak unchanged.

## 2026.07.03.1

Initial beta release of `@magistr/stripe-mpp` — buyer and full seller sides of
Stripe's Machine Payments Protocol (HTTP-402 "Payment" auth,
draft-ryan-httpauth-payment-01), fiat via Shared Payment Tokens.

- 14 methods: probe, mintToken, pay, getIssuedToken, revokeToken,
  createChallenge, verifyCredential, chargeToken, issueReceipt, getCharge,
  listCharges, refundCharge, getGrantedToken, createTestGrantedToken.
- Built on mppx@0.8.5 (MPP protocol) + stripe@22.4.0-beta.1 preview SDK (SPT
  lifecycle). Swamp-native layer: audit trail, amount+currency+payee+realm+
  scope spend guard, SHA-256 idempotency keys, SSRF-hardened resource fetches
  (IPv4/IPv6 literals + DNS resolution), error redaction, test-mode gates.
- 97 offline tests + env-overridable property soak (FC_NUM_RUNS) validated at
  10000 cases; seller settle path live-verified in Stripe test mode.

**Beta:** rides Stripe preview API channels (exact-pinned deps); interfaces may
shift with the drafts. US-only (Stripe SPT). Fiat only; Tempo deferred.
