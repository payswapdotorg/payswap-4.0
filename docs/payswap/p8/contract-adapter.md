# PaySwap P8 Smart-Contract Adapter Foundation (Offline)

Branch: `feat/p8-contract-adapter` (stacked on `origin/feat/p8-chain-rail-mvp` commit `cd61a969`; not merged until M2–M5 are green).

## Design Summary

Smart-contract adapters reuse the same PaySwap signed adapter envelope (definition v1, binding v2 with an optional reviewed `contract` profile block, release policy, independent publisher & release Ed25519 signatures, trust anchors, and host-derived approval cards) under opt-in **Catalogue v3** — no second signing, registry, or approval engine is created (Architecture Addendum §13).

All smart-contract adapter paths are gated behind explicit opt-in (`allowContractAdapter: true` / `includeContractAdapter: true`) and a dedicated host catalogue (`PAYSWAP_CONTRACT_ADAPTER_CATALOGUE_BINDINGS`), leaving existing Stripe/Paystack/PayPal (Catalogue v1) and chain-rail (Catalogue v2) behavior completely unchanged.

### Core Safety Invariants
- **Paste-an-address authoring**: `createContractAdapterDraftFromAddress` resolves proxies (EIP-1967 implementation, EIP-1967 beacon, EIP-1822 UUPS, EIP-897 DelegateProxy), fetches verified ABIs from Sourcify v2 with block-explorer API fallback, and classifies functions.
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
| Binding v2 `contract` profile block, canonical digest & secret-field refusal | Green (offline) | `packages/shared/src/payswap/contract-adapter-binding.ts`, `chain-rail-binding.ts` |
| Catalogue v3 profiles (`contract-call-read-v1`, `contract-call-write-v1`) & opt-in gate | Green (offline) | `packages/shared/src/payswap/contract-adapter-profiles.ts`, `release-policy.ts`, `adapter-compile.ts`, `provider-draft.ts` |
| ABI classifier, typed-intent validator, host calldata encoder (`viem`) & read decoder | Green (offline) | `packages/shared/src/payswap/contract-adapter-abi.ts` |
| Write allowlist, per-call/daily limits, token/slippage/arg constraints & unlimited-approval refusal | Green (offline) | `packages/shared/src/payswap/contract-adapter-policy.ts` |
| Mandatory simulation gate & host approval card (ERC-7730 support) | Green (offline) | `packages/shared/src/payswap/contract-adapter-approval.ts`, `packages/services/src/payswap/contractAdapter/simulator.ts` |
| Proxy resolver (EIP-1967, beacon, EIP-1822, EIP-897) & Sourcify v2 / explorer ABI fetcher | Green (offline) | `packages/services/src/payswap/contractAdapter/abiFetcher.ts` |
| `createContractAdapterDraftFromAddress` draft generator & read executor (`eth_call`) | Green (offline) | `packages/services/src/payswap/contractAdapter/createFromAddress.ts`, `readExecutor.ts` |
| Signed sandbox packages (Base Sepolia USDC + Uniswap QuoterV2) | Green (offline) | `packages/services/src/payswap/contractAdapter/contractCatalogue.ts`, `scripts/payswap/sandbox-package.mjs` |
| Settings UI "Create from contract address" form | Pending | Deferred to keep this branch focused on offline core & keep renderer untouched until M2–M5 are green |
| Live Base Sepolia testnet reads, Sourcify/RPC calls & `eth_simulateV1` execution | Yellow (pending) | Needs live RPC/custody provider wiring after M2–M5 |
| Installed-app New Task model journeys (prompt -> read/quote/simulated write -> approval card) | Yellow (pending) | Blocked on model subscription reset (3 Jan) & M2–M5 completion |
| On-chain alerts & cloud relay | Out of scope | Planned for a later phase |
