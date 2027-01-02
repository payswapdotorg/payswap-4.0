# PaySwap P8 — Privy Account Model Research & Architecture Recommendation

*Research date: 1 Jan 2027 · Scope: Base Sepolia testnet (`eip155:84532`) smart-contract adapter & conversational New Task wallet*

## Executive Summary & Recommendation

**Recommendation: Option C — Support both account models, with a PaySwap-run Privy app (Option A) as the default and Bring-Your-Own Privy app (Option B) as an advanced option.**

- **Default path (PaySwap-run Privy app)**: The merchant signs in with an **email one-time passcode (OTP)** directly on their own screen (never through the AI model or transcript). Privy creates or reconnects a **non-custodial, user-owned embedded EVM wallet** where the merchant holds ownership. The desktop app ships **zero secrets** — only an operator-supplied public `appId` (and optional `clientId`), empty by default until configured.
- **Advanced path (Bring-Your-Own Privy app)**: Power users or enterprises with their own Privy Dashboard app enter their App ID, App Secret, and P-256 authorization private key into Settings or an in-chat secure card. Secrets flow directly into `PayswapCustodianSvc` (Windows SYSTEM DPAPI) via the authenticated named pipe; the service signs and executes allowlisted Privy requests itself so keys never leave the service and survive restarts without re-entry.
- **Critical security rule**: **Never ship a Privy App Secret or PaySwap operator key in the desktop installer or repository.** For the PaySwap-run default path, client-side email OTP login + wallet creation uses ONLY the public App ID/Client ID; any server-side Privy REST calls (such as creating app-level policies or executing server-side delegated transactions via a PaySwap signer) must go through a **minimal PaySwap backend service** (implemented here via a typed client seam + mocks).

---

## 1. User-Owned Embedded Wallets & Electron Desktop Caveats

### SDK Choice: `@privy-io/react-auth` vs `@privy-io/js-sdk-core`

| Criterion | `@privy-io/react-auth` | `@privy-io/js-sdk-core` |
|---|---|---|
| Target runtime | React web apps & Electron renderer (Chromium) | Vanilla JS / custom non-React environments |
| Privy guidance | Recommended default for React UIs [1] | Explicitly documented as low-level; Privy asks teams to contact them before adopting [2] |
| Email OTP + embedded wallet | Built-in `useLoginWithEmail`, `usePrivy`, `useSigners` hooks | Low-level `privy.auth.email.sendCode` / `loginWithCode` + custom `Storage` adapter [2] |
| Electron fit | Works in Electron renderer **if** served from an allowed `https://` or `http://localhost` origin (or configured App Client) | Supports custom `Storage` adapter (helpful if `LocalStorage` or cookies are restricted) [2] |

**Recommendation for PaySwap Desktop**: Use `@privy-io/react-auth` in the Electron renderer (or a thin renderer bridge behind PaySwap's IPC contract) paired with a dedicated **Privy App Client** configured for the desktop app [3].

### Electron-Specific Caveats
1. **Allowed origins & App Clients**: Privy rejects requests from unrecognized origins. In Privy Dashboard → *Configuration → App settings → Clients*, create a dedicated App Client for PaySwap Desktop and configure its **Allowed origins** [3]. Electron apps loaded via `file://` fail origin checks and HttpOnly cookie rules; either serve the renderer from a registered custom scheme/origin supported by the App Client or run the email OTP auth step inside a dedicated hosted auth origin / loopback callback.
2. **Cookies vs custom storage**: HttpOnly cookies require a matching app domain in Allowed origins [3]. In Electron, disabling HttpOnly cookies on the desktop App Client (or using a custom `Storage` adapter with `@privy-io/js-sdk-core` backed by Electron `safeStorage`) avoids cross-origin cookie failures [2][3].
3. **OAuth redirects**: Email OTP avoids external OAuth browser redirects completely, making it far cleaner and more reliable inside Electron than social OAuth login.

---

## 2. Public App ID vs Server-Side Secrets

- **Client-side email OTP + user-owned embedded wallet creation**: Requires **ONLY the public `appId`** (and optional `clientId` for a non-web App Client) [2][3]. No App Secret is needed on the merchant's machine to authenticate the merchant, create their embedded wallet, or sign transactions when the merchant is interactively approving in the renderer.
- **When a server-side App Secret IS required**:
  - Calling Privy's REST API (`https://api.privy.io/v1/*`) requires `Authorization: Basic base64(appId:appSecret)` + `privy-app-id` on every request [4].
  - That includes creating/attaching policies (`POST /v1/policies`, `POST /v1/aggregations`), pregenerating wallets (`POST /v1/users`), and server-side delegated signing (`POST /v1/wallets/{id}/rpc`) [4][5].
- **Minimal PaySwap Backend Piece (for Option A server-side features)**:
  - Because the PaySwap-run Privy App Secret must NEVER be embedded in the desktop installer, any PaySwap-run server action (policy creation, signer delegation, or pregeneration) routes through a tiny authenticated PaySwap backend endpoint (e.g. `POST /v1/privy/attach-policy`, `POST /v1/privy/execute-delegated-tx`) that verifies the merchant's Privy JWT, enforces PaySwap's signed `writePolicy`, and signs Privy API calls with the backend's App Secret + P-256 signer key.
  - In this branch, only the **client-side seam and mocks** are implemented; the public App ID comes from a non-secret operator config (`PAYSWAP_PRIVY_PUBLIC_APP_ID`), empty by default so the UI honestly reports "not configured" until set.

---

## 3. Session Signers, Key Quorums & Policy Attachment

- **Ownership separation**: In Privy's self-custodial user wallet model, the **merchant's Privy user account owns the wallet** [6]. PaySwap adds a **delegated signer** via `useSigners().addSigners({ address, signers: [{ signerId, policyIds }] })` [7][8].
- **Policy scoping**: Each signer can be bound to an override policy (`policyIds`) enforcing default-deny, chain `84532` only, allowlisted contracts/functions/recipients, per-tx caps, and 24h cumulative caps [8][9]. Note Privy's current documented constraint: **each signer can have at most one override policy** [8], and **each Privy app can have at most 10 stateful aggregations** [10].
- **Where the signer's P-256 key lives**:
  - **Option A (PaySwap-run app)**: The PaySwap signer key quorum's P-256 private key lives in **PaySwap's backend HSM/KMS** (never on the merchant's PC, never in the installer). For interactive in-app transfers where the merchant is present, the merchant's own Privy user session can sign directly after approving the PaySwap approval card — requiring zero backend signer key at all!
  - **Option B (Bring-your-own app)**: Both the merchant's App Secret and P-256 authorization private key live exclusively inside **`PayswapCustodianSvc`** (Windows SYSTEM DPAPI) on the merchant's PC. The custodian service reads both slots, canonicalizes (RFC 8785) + signs (ECDSA P-256), and sends ONLY allowlisted requests to `https://api.privy.io` (Base Sepolia `eip155:84532` enforced inside the service). Keys never leave the service and survive restarts with zero key re-entry.

---

## 4. Pregenerated Wallets & Linking Existing Users

- **Pregenerated wallets**: Privy supports pregenerating an Ethereum wallet for an email address before the merchant logs in (`POST /v1/users` with linked email + `create_ethereum_wallet: true`) [11]. When the merchant later completes email OTP login with that email, Privy automatically attaches the pregenerated wallet to their session [11]. This requires the App Secret (so it belongs on the minimal PaySwap backend in Option A).
- **Linking an existing Privy user**: If a merchant already has a Privy user account under our app, email OTP logs them straight into their existing wallet. If they bring their own separate Privy app (Option B), they use the **Link my own Privy app** option (Settings form or in-chat secure card), which stores their credentials in `PayswapCustodianSvc`.

---

## 5. Rate Limits, Aggregation Caps & Pricing

- **Free testnet allowance**: Privy's free tier includes **50,000 signatures/month** [12] — ample for Base Sepolia development and pilot merchants.
- **App-wide aggregation cap**: Privy currently caps stateful aggregations at **10 aggregations per Privy app** [10].
  - *Implication for Option A (shared PaySwap-run app)*: You cannot create 2 dedicated Privy aggregations per merchant if you have >5 merchants on one app. Instead, use **group-by wallet** shared aggregations on Privy AND rely on **PaySwap's own per-wallet durable daily spend ledger + per-wallet serialization lock** as the primary strict daily cap!
- **Rate limits**: App-wide API rate limits are shared across all merchants under a single Option A Privy app. Read-heavy paths (token balances, transfer history, alert polling) should use PaySwap's egress-hardened Base Sepolia RPC client rather than consuming Privy API quota.

---

## 6. Mapping Wallet Features to Privy & RPC APIs

| Feature | Recommended Data Path | Why |
|---|---|---|
| **Wallet status / connect** | Local non-secret metadata + custodian `describe` (Option B) or Privy user session (Option A) | Zero secrets in model context or transcript |
| **Multi-token balances** | Read-only Base Sepolia RPC (`eth_getBalance` + ERC-20 `balanceOf` via `rpcEgressGuard`), with optional Privy `GET /v1/wallets/{id}/balance` [13] | Avoids Privy app-wide rate limits; works identically for Option A & B; covers native ETH + reviewed token catalogue (USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`) |
| **Transfers (ETH / ERC-20)** | Host-encoded calldata → signed `writePolicy` check → durable daily cap → explicit merchant approval card → serialized `privyWriteCoordinator` → `POST /v1/wallets/{id}/rpc` (`eth_sendTransaction`, `eip155:84532`) | Model can only propose; merchant must approve on card; live sending gated behind `PAYSWAP_ENABLE_PRIVY_LIVE_WRITES=1` |
| **Payment requests** | Host generates **EIP-681 URI** (`ethereum:...`) + QR-ready payload + plain-language text, and registers an expected-payment watch on `alertPoller` / `alertStore` | Standards-based, works with any wallet app, and lets New Task report automatically when paid on-chain |
| **Recent activity** | Local `alertStore` notifications + decoded Transfer events with BaseScan Sepolia links (`https://sepolia.basescan.org/tx/...`) | Plain-language summaries with verifiable explorer links |

---

## 7. Security & Regulatory Comparison: Option A vs Option B

| Dimension | Option A: PaySwap-run Privy App (Default) | Option B: Bring-Your-Own Privy App (Advanced) |
|---|---|---|
| **Merchant UX** | Zero setup friction: enter email → 6-digit OTP → wallet ready. Nothing to copy or remember. | Merchant creates Privy account, copies App ID, App Secret, and P-256 key into Settings. |
| **Key custody** | **Non-custodial (user-owned)**: merchant's Privy login owns the wallet; keys reconstructed only in Privy's AWS Nitro TEEs [6]. PaySwap only holds a policy-limited signer (or none for interactive approvals). | **Merchant-controlled**: merchant owns the Privy app and can revoke/rotate App Secret & auth keys anytime; local secrets stay inside `PayswapCustodianSvc`. |
| **Regulatory posture** | Lower custodial exposure than holding merchant private keys directly because the merchant owns the wallet and approves every transaction. Still requires clear ToS/disclosures that PaySwap operates the Privy app tenancy and (if delegated signers are enabled) acts strictly within merchant-approved policy limits. Legal review recommended before mainnet. | Minimal PaySwap custodial/tenancy exposure — PaySwap is purely local software talking to the merchant's own Privy account. |
| **Secret management** | Desktop installer ships **only public `appId`**. Any server-side Privy REST calls require a small PaySwap backend. | Desktop uses `PayswapCustodianSvc` SYSTEM DPAPI slots + service-side signing; zero PaySwap backend required. |
| **Blast radius** | Shared app rate limits & 10-aggregation cap; mitigated by per-wallet isolation and PaySwap's local daily cap & RPC reads. | Isolated per merchant. |

---

## References (checked 1 Jan 2027)

1. Privy Embedded Wallets Overview — https://docs.privy.io/wallets/overview/embedded
2. Privy Vanilla JavaScript SDK (`@privy-io/js-sdk-core`) — https://docs.privy.io/recipes/core-js
3. Privy App Clients & Allowed Origins — https://docs.privy.io/basics/get-started/dashboard/app-clients
4. Privy REST API Introduction & Authentication — https://docs.privy.io/api-reference/introduction
5. Privy Authorization Signatures (Direct Implementation) — https://docs.privy.io/controls/authorization-keys/using-owners/sign/direct-implementation
6. Privy Self-Custodial User Wallets — https://docs.privy.io/controls/authorization-keys/owners/configuration/user
7. Privy Wallet Signers Overview — https://docs.privy.io/wallets/using-wallets/session-signers/overview
8. Privy Add Signers (`useSigners`) — https://docs.privy.io/wallets/using-wallets/signers/add-signers
9. Privy Policies Overview — https://docs.privy.io/controls/policies/overview
10. Privy Stateful Policies & Aggregations (10/app limit) — https://docs.privy.io/controls/policies/stateful-policies
11. Privy Pregenerating Wallets — https://docs.privy.io/recipes/pregenerate-wallets
12. Privy Pricing — https://privy.io/pricing
13. Privy Get Wallet Balance API — https://docs.privy.io/api-reference/wallets/get-balance

## PaySwap-Run Email-OTP Client Seam

- `packages/services/src/payswap/contractAdapter/managedPrivyClient.ts` defines the `PayswapManagedPrivyClient` interface and an offline dev/mock implementation (`createMockManagedPrivyClient`) gated behind `PAYSWAP_PRIVY_MANAGED_MOCK=1` (off by default).
- Privy's JS core SDK (`@privy-io/js-sdk-core`) is intentionally **not** imported yet because Privy requires contacting them first.
- `desktopPayswapBootstrap.ts` wires `resolveManagedPrivyOnboardingClient()` into `privyCredentialStore`; when flags are off it fails closed with zero secrets persisted.
