# PaySwap P8 Smart-Contract Adapter Foundation (Offline)

Branch: `feat/p8-contract-adapter` (stacked on `origin/feat/p8-chain-rail-mvp` commit `cd61a969`; not merged until M2–M5 are green).

## Design Summary

Smart-contract adapters reuse the same PaySwap signed adapter envelope (definition v1, binding v2 with an optional reviewed `contract` profile block, release policy, independent publisher & release Ed25519 signatures, trust anchors, and host-derived approval cards) under opt-in **Catalogue v3** — no second signing, registry, or approval engine is created (Architecture Addendum §13).

All smart-contract adapter paths are gated behind explicit opt-in (`allowContractAdapter: true` / `includeContractAdapter: true`) and a dedicated host catalogue (`PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_BINDINGS`), leaving existing Stripe/Paystack/PayPal (Catalogue v1) and chain-rail (Catalogue v2) behavior completely unchanged.

### Core Safety Invariants
- **Paste-an-address authoring**: `createContractAdapterDraftFromAddress` resolves proxies (EIP-1967 implementation, EIP-1967 beacon, EIP-1822 UUPS, ZeppelinOS, EIP-897 DelegateProxy), fetches verified ABIs from Sourcify v2 with block-explorer API fallback, and classifies functions.
- **Reads on, writes OFF by default**: `view`/`pure` functions and `event` items are enabled immediately; `nonpayable`/`payable` functions are OFF by default until the user explicitly ticks them on with per-call/daily limits, token allowlist, slippage cap, and optional argument constraints (e.g. `recipient === ownAddress`).
- **Typed intents only**: The model proposes only structured `{ contractAddress, functionName, args, valueBaseUnits? }`. Raw calldata from the model is unconditionally refused (`raw_calldata_forbidden`). The host validates and encodes calldata via `viem`.
- **Unlimited approvals refused**: ERC-20 `approve`/`increaseAllowance` >= `2^255` (including `MAX_UINT256`) and NFT `setApprovalForAll(..., true)` are unconditionally refused.
- **Unverified contracts**: Default policy refuses writes unconditionally (and refuses reads under `require-verified`; optional `allow-unverified-read-only` keeps them strictly read-only).
- **Mandatory simulation before approval card**: Every write requires a successful simulation (`eth_simulateV1` or stub simulator) before `buildContractCallApprovalCard` will construct a card showing decoded fields (with optional ERC-7730 clear-signing labels), balance changes, value, gas/fee ceiling, and host calldata digest.

### Verified Base Sepolia Example Packages
- **Circle USDC (Base Sepolia)**: `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (source: `https://developers.circle.com/stablecoins/usdc-contract-addresses`) — ERC-20 read ops + explicitly allowlisted `transfer(address,uint256)` (`0xa9059cbb`); `approve` kept OFF.
- **Uniswap V3 QuoterV2 (Base Sepolia)**: `0xC5290058841028F1614F3A6F0F5816cAd0df5E27` (source: `https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments`) — read-only quote adapter with zero write selectors.

## Built vs. Pending Status Matrix

| Area | Status | Notes |
| --- | --- | --- |
| Phase 2 on-chain alerts (`alertEventTopics` in signed binding, egress-hardened `eth_getLogs` poller, durable cursor/reorg/dedupe/rate-limit, plain-language decoder & Settings Alerts UI) | Green (offline + live Base Sepolia USDC Transfer log read) | `packages/shared/src/payswap/contract-adapter-alerts.ts`, `packages/services/src/payswap/contractAdapter/alertPoller.ts`, `alertStore.ts`, `rpcEgressGuard.ts`, `packages/ui/src/payswap/PayswapContractAlertsSection.tsx` |
| Binding v2 `contract` profile block, canonical digest & secret-field refusal | Green (offline) | `packages/shared/src/payswap/contract-adapter-binding.ts`, `chain-rail-binding.ts` |
| Catalogue v3 profiles (`contract-call-read-v1`, `contract-call-write-v1`) & opt-in gate | Green (offline) | `packages/shared/src/payswap/contract-adapter-profiles.ts`, `release-policy.ts`, `adapter-compile.ts`, `provider-draft.ts` |
| ABI classifier, typed-intent validator, host calldata encoder (`viem`) & read decoder | Green (offline) | `packages/shared/src/payswap/contract-adapter-abi.ts` |
| Write allowlist, per-call/daily limits, token/slippage/arg constraints & unlimited-approval refusal | Green (offline) | `packages/shared/src/payswap/contract-adapter-policy.ts` |
| Mandatory simulation gate & host approval card (ERC-7730 support) | Green (offline) | `packages/shared/src/payswap/contract-adapter-approval.ts`, `packages/services/src/payswap/contractAdapter/simulator.ts` |
| Proxy resolver (EIP-1967, beacon, EIP-1822, ZeppelinOS, EIP-897) & Sourcify v2 / explorer ABI fetcher | Green (offline) | `packages/services/src/payswap/contractAdapter/abiFetcher.ts` |
| `createContractAdapterDraftFromAddress` draft generator & read executor (`eth_call`) | Green (offline) | `packages/services/src/payswap/contractAdapter/createFromAddress.ts`, `readExecutor.ts` |
| Signed sandbox packages (Base Sepolia USDC + Uniswap QuoterV2) | Green (offline) | `packages/services/src/payswap/contractAdapter/contractCatalogue.ts`, `scripts/payswap/sandbox-package.mjs` |
| Settings UI "Create from contract address" form | Green (offline, opt-in gated) | Hidden unless `PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI=1`; `PayswapContractAdapterCreator` uses `payswap:contract-adapter-draft` IPC and exports unsigned review drafts only. Covered by IPC tests, UI unit tests and `scripts/payswap/check-contract-adapter-settings.mjs` |
| Live Base Sepolia testnet reads, Sourcify/RPC calls & `eth_simulateV1` execution | Green (read-only opt-in live test) | Verified at block 79149842 with `PAYSWAP_LIVE_CHAIN_READS=1`; Circle USDC resolved through its ZeppelinOS slot to `0xd74cc5d436923b8ba2c179b4bCA2841D8A52C5B5`; Uniswap quote and unsigned `eth_simulateV1` succeeded |
| Signed writePolicy in binding v2, runtime enforcement & durable daily spend cap | Green (offline) | `binding.contract.writePolicy` covered by `bindingDigest` + `release.sig`; enforced before simulation/card via `prepareContractWriteFromSignedBinding` + `createPayswapContractDailySpendLedger` |
| Reviewed `staticCallReadSelectors` (QuoterV2 quotes as reads) | Green (offline + live) | Explicitly listed in `binding.contract.contracts[].staticCallReadSelectors` (never inferred by name; `payable` never allowed); executed strictly via `eth_call` |
| Custodial provider wiring and signed or broadcast contract transactions | Yellow (pending) | Needs a custody provider after M2–M5 |
| Installed-app New Task model journeys (prompt -> read/quote/simulated write -> approval card) | Yellow (pending) | Blocked on model subscription reset (3 Jan) & M2–M5 completion |
| On-chain alerts & cloud relay | Out of scope | Planned for a later phase |

## Enabling the Opt-In Settings UI

Settings → Payment connections → **Create from contract address** is hidden by default. To enable it, start the desktop application with:

```powershell
$env:PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI = "1"
```

The desktop main process enforces the same flag on every request. The user selects Base Sepolia (`eip155:84532`) and pastes a contract address. Mixed-case addresses must have a valid EIP-55 checksum; all-lowercase and all-uppercase addresses are normalized to EIP-55. The main process fetches the verified ABI and resolves proxies. The form shows the implementation, verification source, enabled read functions and events. Write functions are off until the user ticks them and sets limits.

**Export unsigned draft for review** downloads `<provider-id>.contract-draft.review.json`. Nothing is signed or installed automatically. A reviewer passes this file directly to the existing packaging tool:

```powershell
node scripts/payswap/sandbox-package.mjs prepare $settingsExport $termsFile $newReviewDirectory
```

The tool writes `definition.json`, `binding.json` and `policy.json` for the usual independent publisher and release signatures, plus `host-catalogue.json` for review. Per-function write limits (per-call and daily caps, token allowlist, max slippage, argument constraints) and reviewed `staticCallReadSelectors` live inside `binding.json` (`binding.contract.writePolicy` and `binding.contract.contracts[].staticCallReadSelectors`), covered by `bindingDigest` and the reviewer's Ed25519 `release.sig`. At runtime, `prepareContractWriteFromSignedBinding` loads the signed policy and runs `evaluateContractWritePolicy` against a durable daily spend ledger (`createPayswapContractDailySpendLedger`) BEFORE simulation and BEFORE constructing an approval card. Installing a custom adapter also requires the host operator to add its reviewed entry to the opt-in contract adapter catalogue.

Offline browser checks (stubbed network): `node scripts/payswap/check-contract-adapter-settings.mjs`.

## Opt-In Live Read-Only Verification

```powershell
$env:PAYSWAP_LIVE_CHAIN_READS = "1"
pnpm exec vitest run packages/services/test/payswap-p8-contract-adapter-live.test.ts
Remove-Item Env:PAYSWAP_LIVE_CHAIN_READS
```

The test is skipped by default. It uses the public Base Sepolia RPC (`https://sepolia.base.org`) and Sourcify v2, and only permits read and simulation RPC methods. It uses no keys and signs or broadcasts nothing.

## Desktop Chain Wiring, EVM Network Registry & Multi-Contract Protocol Adapters

All wiring below is opt-in and **off by default** behind existing flags:

- `PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI=1` — enables the desktop chain runtime (`chainRuntimeWiring.ts`), the on-chain alerts poller (starts only when enabled alert rules exist), the EVM network registry & Add-a-network UI, and the 8 flag-gated New Task chain MCP tools (`payswap_wallet_*`, `payswap_contract_read`, `payswap_contract_propose_write`, `payswap_network_propose_add`).
- `PAYSWAP_ENABLE_PRIVY_LIVE_WRITES=1` — required in addition for live testnet writes (off by default).
- **Add-a-network (EVM testnets only):** `evm-network-registry.ts` + `networkRegistry.ts` + `PayswapNetworkManagerSection.tsx` support curated EVM testnets and manual EIP-3085 entry, validate `eth_chainId`, `eth_blockNumber`, and HTTPS/public-DNS egress, block mainnets and scam chains, keep saved networks unapproved until explicit merchant policy approval, and reset approval on RPC edits. Until an elevated custodian helper upgrade with a PaySwap-signed `permitted-testnets.signed.json` is installed, writes on non-84532 testnets remain blocked by the installed helper while reads work once approved.
- **Multi-contract protocol adapters (Steps 1–5):** `protocol-adapter-manifest.ts` + `protocolRuntime.ts` provide a 1-contract compatibility reader for existing bindings, contract-keyed write rules with per-action and per-protocol daily limits, factory + CREATE2 + code-hash child pool verification, ordered bundle simulation with conditional EIP-5792 batching, multi-protocol single Privy policy translation (Permit2 typed-data denied by default), and a verified Uniswap v3 Base Sepolia manifest (UniversalRouter `0x492E6456D9528771018DeB9E87ef7750EF184104`).
- **Protocol adapter authoring (Step 6):** Settings creator can author a protocol bundle of 1-16 contracts behind PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI. Contracts have roles, a per-network address book, contract-keyed write rules, per-action and per-protocol daily limits, and factory/child rules. The unsigned draft embeds the manifest in binding.contract.protocolManifest, so bindingDigest and the existing reviewer release.sig cover it. Single-contract authoring is unchanged. Marketplace publishing and upgrade flows are deferred.

### Protocol tool authority and host senders

- The model cannot choose the sender. Chain and protocol tool requests do not accept `fromAddress`, sender or owner fields. The plugin and the desktop dispatcher reject such fields with `model_sender_not_allowed`. The desktop always uses the configured Privy wallet and refuses with `wallet_not_configured` if none is configured.
- Protocol tools resolve manifests from the durable installed-release store on every call. Revoked releases return `protocol_revoked`; paused, removed or expired releases return `protocol_not_enabled`; protocols that are not installed return `protocol_not_installed`. A curated built-in manifest is used only when the host explicitly lists that protocol in `builtinProtocolIds`, and production bootstrap lists none. An installed release always takes precedence and its revocation also blocks a built-in fallback.

### Required protocol bundle approval and submission path

This branch plans protocol bundles but does not yet provide a user approval UI or live submission for them. Every future approval UI, IPC handler and submission path **must** use the trusted-host methods on the desktop chain runtime:

1. `chainRuntime.approveProtocolBundle(bundleDigest)` after the user approves the bundle in the trusted desktop UI.
2. `chainRuntime.submitProtocolBundle(bundleDigest)` to submit it. Live submission should be supplied as the host-only `submitProtocolBundleToChain` callback and must not be called directly from anywhere else.

Both methods first call `assertBundleNotExpired`, then re-check expiry after the asynchronous wallet lookup. They also require the feature flag, the same configured Privy wallet, the same active installed release, and a testnet with contract writes enabled. Submission additionally requires an approved bundle and `PAYSWAP_ENABLE_PRIVY_LIVE_WRITES=1`, and claims the bundle before calling the submitter to prevent duplicate submission. Every new bundle has a host expiry: the smallest signed `maxDeadlineSeconds`, or 600 seconds if no rule sets one. Older stored bundles without an expiry are refused with `bundle_expiry_missing` and must be planned again. Each plan includes a unique random nonce in its `bundleDigest`, and `protocolActionStore.saveBundle` refuses to overwrite any existing bundle digest, so replanning an identical action never resets a pending, approved, in-flight, or submitted bundle.

recordStepTxHashes accepts only 0x followed by 64 hexadecimal characters, stores hashes in lowercase, and accepts only step IDs that belong to the bundle. A step's hash is written once; recording the same hash again is a no-op, and a different hash is refused. The bundle must be submitting or submitted. The desktop submission path marks the bundle submitted before calling the submitter and then records the returned hashes. If the submitter returned but its hashes are refused, the host returns protocol_tx_hash_recording_failed, leaves the bundle's current status unchanged, and does not send it again.

When the planner saves a new bundle, older bundles with the same protocol, action, sender and chain that are still entirely pending approval are marked superseded (status failed, error bundle_superseded). Superseded bundles cannot be approved or submitted. Matching pending or superseded bundles whose expiry has passed are removed at the same time. Approved, submitting, submitted, confirmed, and other failed bundles are retained unchanged.

These methods are not exposed to the model or to the chain-tools bridge. Do not approve or submit protocol bundles by writing to `protocol-actions.json` or by calling the status store directly. A multi-transaction submitter must re-check expiry and release state before each subsequent transaction.
