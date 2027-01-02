# Preparing Windows sandbox adapter packages

This tool is for the two reviewed Settings samples in [P8.4](../../docs/payswap/p0/10-roadmap.md#completing-the-cohort-after-the-first-release). It uses the ordinary installer, compiler and approved destinations. It has no network operations or private key input. It cannot grant a machine trust in a release.

## Choosing a review path

A single export selects one review path. Keep the provider catalogue, HTTPS PSP mapping and unsigned contract draft separate. A document tagged as both a custom PSP and a contract draft must be refused before writing review files. During assembly, re-derive the exact expected binding and policy for the reviewed path. A PSP mapping cannot enable chain or contract profiles. Each contract draft requires its own verified binding and matching host catalogue.

## Before release review

1. Build shared and services from this checkout with `pnpm exec tsc -b packages/shared packages/services`. Run `node --test scripts/payswap/sandbox-package.test.mjs`.
2. In Payment connections, open the adapter builder. Select PayPal Sandbox 1.0.0 or Paystack Test 1.0.1. Inspect the fields, test offline and export. Paystack sends the payment-specific payer email as part of the checkout. The email must be included in the reviewed input fields.
3. Use a new working directory for each review. Keep all private material in the existing signing environment. This tool accepts the **exact** Settings exports. An edited export needs its own review before it can be added to this tool.

## Prepare a candidate

The reviewer provides a public terms JSON object with exactly five properties.

| Property | Meaning |
|---|---|
| `publisherKey` | Base64 of the publisher's raw 32-byte Ed25519 public key |
| `revision` | Positive integer newer than the last reviewed policy for that provider |
| `issuedAt` and `expiresAt` | Explicit UTC timestamps in ISO 8601 with milliseconds, valid at install and use |
| `maxAmountMinor` | Positive decimal string capped for this exercise at `"4000"` for PayPal and `"50000"` for Paystack |

A custom HTTPS JSON export may also contain `requestedLimits: { "maxAmountMinor": "10000", "currency": "GHS" }`. This is an unsigned request from the merchant. `prepare` prints it and saves it as `requested-limits.json` in the review directory. Omit `maxAmountMinor` from the terms, or set it to `null`, to prefill the proposed policy limit from the request. To lower or change the limit, set `maxAmountMinor` in the terms and prepare again in a new directory. `prepare` warns if the proposed limit is higher than the requested one. Older custom exports without `requestedLimits` still require `maxAmountMinor` in the terms.

The requested limit is removed before preparing the files for signing, so `definition.json` and `binding.json` are identical to those for the same mapping without a request. It is not included in the signed package. Only the signed `policy.json` limit is enforced at runtime.

The caps cover the USD 40 and GHS 500 journeys. These are preparation limits for this utility. The reviewed product policies and provider limits still apply. The regions used here are the US PayPal and Ghana Paystack test scenarios. A policy region supplies no evidence about a merchant.

Use paths on the operator's machine for these PowerShell variables. Run from the repository root.

```powershell
node scripts/payswap/sandbox-package.mjs prepare $settingsExport $termsFile $newReviewDirectory
if ($LASTEXITCODE) { throw 'Preparation failed' }
```

Check the output digests independently. The publisher signs the unchanged bytes of `definition.json` and provides the raw 64-byte detached signature as `publisher.sig`. The independent release reviewer inspects the exact definition, binding, publisher key, operations, scopes, limits, revision and expiry. Only after approving those terms does the reviewer sign the unchanged bytes of `policy.json` and return the raw signature as `release.sig`. Place both signatures beside the corresponding files. Preserve whitespace and line endings. Never send a private key to the desktop.

## Contract drafts exported from Settings

The optional **Create from contract address** form (`PAYSWAP_ENABLE_CONTRACT_ADAPTER_UI=1`) exports an unsigned bundle containing a definition, a Base Sepolia binding and write limits. The same `prepare` command accepts this bundle. Per-function write limits and argument constraints are embedded directly inside `binding.json` (`contract.writePolicy`) and covered by `policy.json.bindingDigest` and `release.sig`. Any tampering with limits after signing fails both `assemble` and `verifyPayswapReleaseBundle`. The package does not add the custom adapter to the desktop host catalogue; the host operator must separately approve that catalogue entry.

## Assemble and install

Supply the reviewer's public anchor from an independently trusted source. The anchor file for this tool contains **one** JSON object with `keyId` and `publicKeyBase64`. Obtain the approved key ID and public key through the release process. A public key packaged by a sender cannot establish its own trust.

```powershell
node scripts/payswap/sandbox-package.mjs assemble $newReviewDirectory $trustedAnchorFile $newPackageFile
if ($LASTEXITCODE) { throw 'Package verification failed' }
```

The tool checks both signatures, policy, exact definition, binding, time, Windows platform, compilation and write support before writing a new package. Record its digest. A package still needs an approved public anchor on the desktop. The host's optional operator file uses an array of trusted anchor objects. Never copy a test anchor into a distributable or change a merchant's trust settings during a smoke test.

Review the signed package in Settings. Check the fields and limits, install, choose the connected test account, and grant only the desired operations. If a previous sandbox connection lacks a verified source identity, reconnect it and explicitly authorize access. The PayPal seller needs sandbox balance reporting. The Paystack test business needs an existing balance ledger entry. An empty or inconsistent ledger cannot establish business identity.

Installation does not authorize a payment. A successful offline rehearsal cannot prove the PSP accepted or settled a real sandbox request.
