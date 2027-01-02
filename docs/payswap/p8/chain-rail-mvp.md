# PaySwap P8 Blockchain Rail MVP (Offline Foundation)

Branch: `feat/p8-chain-rail-mvp` (stacked on `3e6bc480`, PR #231; not merged until M2–M5 are green).

## Design Summary

Blockchain adapters reuse the existing PaySwap signed adapter envelope (definition, binding, release policy, independent publisher & release Ed25519 signatures, trust anchors, Settings install, per-account consent, and approval cards) per Architecture Addendum §13. No second signing, approval, registry, or ledger system is created.

All blockchain rail functionality is gated behind explicit opt-in (`allowChainRail: true` / `includeChainRail: true`) and a separate host catalogue (`PAYSWAP_CHAIN_RAIL_ADAPTER_CATALOGUE_BINDINGS`), leaving existing Stripe, Paystack, and PayPal v1 paths and signed packages completely unchanged.

## Status Matrix

| Area | Status | Notes |
| --- | --- | --- |
| Binding v2 schema & canonical `bindingDigest` (with v1 backward compatibility) | Green (offline) | `packages/shared/src/payswap/chain-rail-binding.ts` |
| Reviewed chain rail profiles (Catalogue v2: `chain-transfer-lookup-v1`, `chain-payment-request-v1`, `chain-return-transfer-v1`) | Green (offline) | `packages/shared/src/payswap/chain-rail-profiles.ts`, gated in `provider-profiles.ts`, `release-policy.ts`, `adapter-compile.ts` |
| Exact token decimals (USDC 6 decimals) <-> USD minor units (no floats, no rounding) | Green (offline) | `packages/shared/src/payswap/chain-rail-money.ts` |
| Deterministic finality & reorg evaluation (`minConfirmations: 12`, `revert-to-pending-and-recheck`) | Green (offline) | `packages/shared/src/payswap/chain-rail-finality.ts` |
| Address-ownership signed challenge verifier & merchant identity mismatch blocking | Green (offline) | `packages/shared/src/payswap/chain-rail-identity.ts`, `packages/services/src/payswap/chainRailIdentity.ts` |
| Approval card presentation for chain return transfers (destination, chain, asset, fee ceiling) | Green (offline) | `packages/shared/src/payswap/chain-rail-approval.ts` |
| Durable return-transfer refund ledger & restart balance reconstruction | Green (offline) | `packages/services/src/payswap/chainRailRefundLedger.ts` |
| Base Sepolia USDC host catalogue entry & stubbed custodial transport | Green (offline) | `packages/services/src/payswap/chainRailCatalogue.ts`, `packages/services/src/payswap/providers/chain/baseSepoliaUsdcTransport.ts` |
| Offline dual-signed sandbox package generation & verification | Green (offline) | `scripts/payswap/sandbox-package.mjs` + `scripts/payswap/sandbox-package.test.mjs` |
| Live Base Sepolia testnet custody & RPC integration | **Yellow (pending)** | Awaits custodial provider selection/credentials (e.g. Circle Developer-Controlled Wallets sandbox) and M2–M5 green |
| Installed-app Settings install & New Task Base Sepolia USDC journey | **Yellow (pending)** | Awaits M2–M5 completion, model availability, and desktop runtime wiring behind feature flag |
| Additional chain families (e.g. Solana Devnet USDC, external wallet signing) | **Yellow (pending)** | Deferred to Phase 4/5 after verifying CAIP-2/CAIP-19 IDs and completing Base Sepolia MVP |
