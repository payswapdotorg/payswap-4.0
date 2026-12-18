# Provider expansion, recipient choice and external wallets

Use the [canonical P9 decision](../p0/10-roadmap.md#p9--wider-payment-network-corridor-coverage-and-launch-readiness) for order and acceptance. This is a design and test reference for the [customer catalogue](../customer-journeys.md), the [existing payment architecture](../p0/12-agent-payment-harness-architecture.md) and [provider review](provider-admission.md). Examples use synthetic terms. A documented product is a lead for verification, never evidence of account access.

## How to add a customer capability

Start from a failed or unavailable payment task. Capture the anonymised reason, country, currency, payment method and intended recipient outcome. Reproduce the gap. Choose an existing operation where its meaning matches exactly. For new semantics, specify the typed request, authority, capability evidence, read-back, failure handling and backward compatibility before coding. Extend the existing provider facts and operation matrix with dated primary sources, tested product and API version, prerequisites and typed refusal. Reuse the same host grant and recovery system.

| Customer cases | Product work | Tests to add |
|---|---|---|
| ST09–15, PP11–15, PS10–13 | Separate single requests, reusable pages, invoices, deposits, authorisations, partial capture and unpaid balances. | Expired authorisation, duplicate invoice, paid replacement, stale partial balance, two payers, wrongly matched order. |
| ST16–21, PP16–19, PS14–15 | Model plan, invoice, agreement, amount, period, renewal, proration, payment consent, cancellation and revocation. Use hosted flows when required. | Reprice before consent, expired agreement, failed renewal and no new collection after cancellation. A reminder carries no debit authority. |
| ST22–26, PP20–25, PS23–28, MX05–08 | Dispute deadlines, scoped documents, fee and reversal breakdown, payout reconciliation, export and missing matches. | Pagination, report lag, timezone, mixed currencies, duplicate payouts, dispute/refund conflict, untrusted evidence and access revoked during export. |
| ST27–30, PP26–30, PS16–22, PS29–30, MX09–10 | Approved marketplace splits, verified suppliers, batch payments, dual approval and item-level reconciliation. | Changed beneficiary, single item failure, insufficient funds, unpaid item, reversal, approval invalidation and no whole-batch retry. |
| MX01–04, MX11–15 | Buyer choice, duplicate detection, cross-border delivery, merchant acceptance, wallet conversion and competing offers. | Follow the examples below, including typed infeasibility when a necessary product, party or licence is missing. |

Use the [Windows procedure](../p8/windows-payment-journeys.md) for the initial ST01–08, PP01–10 and PS01–09 cases. Keep each new case ID in its tests and redacted proof. Do not conflate account permissions, product eligibility, payer agreement, operator approval or execution finality.

## Selecting partners

The working hypothesis is a Ghanaian merchant serving local and international customers. Stripe supports the international merchant workflow, PayPal adds buyer preference, and Paystack anchors Ghanaian collection and disbursement. Check each business's legal entity, enabled countries, currencies, receipts, settlements and withdrawal products. Stripe's extended network listing is insufficient evidence for a direct merchant account.

| Candidate | Job worth testing | Evidence before enabling |
|---|---|---|
| Hubtel | Scheduled mobile money invoices on MTN Ghana and Telecel Ghana. Paystack Ghana's mobile money authorisations are not reusable. | Confirm a test path in writing. The reviewed reference describes live endpoints, restricted public IPs and OTP at setup. Use approved fixed egress or a separately reviewed service only. Prove activation, subsequent debit consent terms, cancellation, failures and recovery. Never test by billing a customer. |
| Thunes | Reach a wallet, bank, card or cash pickup recipient through a qualified payout network. | One contracted corridor, source of funds, real test quote, receiver checks, tracking and reversal. Treat cash as separately gated. |
| CinetPay | Local XOF collection in Togo via TMoney or Moov Money. | Verify merchant onboarding, local settlement, fees, refund support and test access. A local checkout supplies no Ghana funding or FX leg. |
| Wise Platform | Compare foreign supplier bank invoices. | Verify source account, funding currency, bank coverage, quote expiry, exchange rate, delivered net and expected arrival. |
| Participating PAPSS bank | African local-currency bank payment. | Prove participation of both banks, actual integration rights, direction, limits and recourse. |
| MTN MoMo directly | Improve Ghana collection cost or success rate. | Compare matched orders. Shared upstream dependence can defeat an intended fallback. |
| Flutterwave or M-PESA Daraja | Address a specific unserved country or Kenya payment method. | Show incremental eligible demand and prove the exact regional product and funding path. |

## One request and several routes

Model a payment request with owner, invoice reference, payer permissions, recipient, required net and currency, accepted methods, payer maximum, fee payer, expiry, timing target and revision. Bind the selected route to a specific attempt and quote. Keep a durable one-active-attempt rule at the request owner. A guest sees only that request. Do not expose merchant balances.

1. Intersect verified sender and recipient capabilities. Filter by actual account, mode, country, direction, limits, funding, agreed fees, provider health, product access, legal perimeter, freshness and consent. Reject a route with a missing leg. Show the customer which condition failed.
2. Compare like-for-like delivered net. Use exact minor units per currency, versioned FX quote and rounding, all fees, arrival range, quote expiry, uncertainty and recourse. Do not add unlike currencies. Reject unknown costs where a required bound cannot be proven. Rank eligible routes using the existing deterministic evaluator and the customer's explicit preference. Record inputs, exclusions and tie-break. Keep paid placement out of ranking.
3. Create the payable provider object only after selection and required approval. Before switching, expire or cancel the prior action and verify it cannot still complete. Where no such evidence exists, lock the request and investigate. Record both real payments if two arrive, then propose a separate reviewed refund.
4. For a multi-leg route, pin each participant, source, destination, obligation, quote, capacity and expiry. Obtain independent commitments and transaction-specific approval from everyone required. No silent substitutions. Recheck the next leg before execution. If one leg fails, freeze dependent legs, retain earlier evidence, disclose outstanding exposure and require properly authorised recourse. Never assume a reversal is possible.

### Deterministic comparison fixture

A guesthouse requires GHS 500 net. Assume payer-funded fees are allowed and agreed for this example. All numbers below are invented test data.

| Route | Payer cost | Deductions | Recipient net | Expected decision |
|---|---:|---:|---:|---|
| Wallet A | 505 | 5 | 500 | Cheapest eligible option when the payer has this wallet. |
| Card B | 510 | 10 | 500 | Alternative when A is unavailable and the card is eligible. |
| Offer C | 500 | 6 | 494 | Reject as GHS 6 short. |

Test a GHS 507 ceiling with A unavailable. The correct result is no eligible offer. Expire A after approval and confirm no automatic fallback to B. Change fee incidence and rerun the comparison from a new revision.

### Difficult routes and participant opportunities

- **Ghana MoMo to Togo XOF.** Establish permitted wallet funding, FX, licensed intermediaries, verified recipient, delivery method and reversal terms. Reject if only local Togolese collection is proven.
- **MoMo to a card-only merchant.** Pushing funds to a card does not purchase an item. Require a permitted source of funds, issuer or authorised purchase partner, accepted instrument, merchant eligibility, FX, dispute and refund path. Without the complete route return unavailable. PaySwap issues no card or stored value by default.
- **Competing offers.** Compare against the direct baseline. Publish only explicitly consented minimal terms, such as currencies, amount, broad area and deadline. Verify partner identity, compensation, capacity and recourse. Preserve independent original intents and each party's economics. Test stale quotes, competing reservations, withdrawal, replay and partial failure. No informal cross-tenant netting, pooled float or lending. AP2, x402 and MPP messages cannot confer financial authority.
- **Cash.** Require an independently reviewed cash-handling contract, licensed participants where applicable, proof of handover, identity checks, limits, timeout, dispute and reconciliation. A pickup notification alone cannot close settlement.

## External-wallet experiments

Apply [addendum §§10–13](../p0/11-architecture-addendum.md). Keep wallet ownership, signing, submission, infrastructure and fiat payout distinct even if one vendor offers several services.

| Contract | Integration to evaluate | Proof |
|---|---|---|
| WalletConnector | MetaMask for EVM, Phantom for Solana | Verify fresh single-use domain, audience, address, network, nonce and expiry challenge. Ask the existing external wallet to sign the exact approved transaction. Never request or store private keys or seed phrases. |
| BlockchainRailAdapter | First test native USDC on a designated Base test network. Separately evaluate a Solana test cluster. | Pin network and issuer asset identifier, decimals, recipient, token account and owner where applicable, amount, memo, fee payer and ceiling. Simulate before consent, then compare signed payload and actual transfer. Testnet assets are distinct from production assets. |
| ChainInfrastructureProvider | Quicknode plus an independently operated source | Compare chain identity, block or slot, transaction, logs or balance deltas, success and finality. Independently test outage, stale nodes, disagreement, failed execution and reorg recovery. A submitted hash does not prove payment. |
| PSP or conversion partner | Circle Payments Network, qualified ramps or a vetted Stellar anchor | Bind conversion quote, fee, payout identity, compliance and receiver method. Verify the fiat delivery separately. Never close fiat obligations on token confirmation alone. |

Assign exactly one broadcaster. If the wallet broadcasts, the host observes. On lost replies look up the known transaction and network state before any retry. Do not blindly re-sign expired transactions. Test wrong chain, wrong token with the right symbol, altered calldata, broad approval, changed destination, insufficient gas, unsupported network and cancelled signature. Keep bridges and unlimited token approvals out of the first pilot. Treat Stellar, TRON/USDT and Bitcoin Lightning as separate demand-led decisions with their own redemption, resource or invoice semantics.

An external signer still needs independent review. Record contract deployment, supply-chain and audit evidence, upgrade keys, emergency controls, chain-specific confirmation policy and Ghana/corridor regulatory review before enabling a route. Verify partner permissions separately. Do not infer legal eligibility from a non-custodial design.

## Measurement and rollout

Count each logical request once, even across methods. Divide correctly paid and reconciled unique requests by eligible unique requests in a fixed cohort. Report excluded demand, pending age, false positives, overpayments, duplicates, fee and FX variance, observed time to proof and missing payouts separately. Compare matched markets, amounts and channels before and after introduction. Keep sample sizes visible. Never experiment with unauthorised money movement.

Wallet providers gain merchant demand, PSPs and ramps gain qualified quotes, networks can measure completed invoice volume and infrastructure providers can compete on reliable verification. Track repeat payers, quote-to-delivery conversion and provider disagreement without disclosing unrelated account data. Pause the affected scope on double debit, false finality or evidence integrity failure. Exercise restoration from trusted state and reconcile pending work before resuming.

## Primary research links

Reviewed 18 December 2026. Confirm current access, jurisdiction and product terms before implementation.

[Hubtel recurring](https://developers.hubtel.com/docs/api-documentation/payment-apis/recurring-invoice) · [MoMo limits](https://paystack.com/docs/v2/gh/payments/recurring) · [Thunes](https://docs.thunes.com/money-transfer/v2/) · [CinetPay Togo](https://cinetpay.com/index.php/pricing) · [Wise quotes](https://docs.wise.com/guides/product/send-money/quotes) · [PAPSS banks](https://papss.com/send-receive-money/) · [MTN Ghana](https://momodeveloper.mtn.com/Ghana_Collection_productDetails) · [Flutterwave](https://developer.flutterwave.com/docs/collections-inflow/mobile-money) · [Daraja](https://developer.safaricom.co.ke/) · [Stripe countries](https://stripe.com/global) · [PayPal markets](https://www.paypal.com/us/webapps/mpp/country-worldwide) · [Approved PSPs](https://www.bog.gov.gh/supervision-regulation/registered-institutions/list-of-licensed-psps/) · [Visa Direct](https://developer.visa.com/docs/visa_direct) · [Card issuing](https://docs.stripe.com/issuing) · [Ghana licensing](https://www.bog.gov.gh/fintech-innovation/licence-categories/) · [Ghana remittances](https://www.bog.gov.gh/wp-content/uploads/2026/12/GUIDELINES-FOR-INWARD-REMITTANCE-DISBURSEMENT-AGENTS.pdf#page=2)

[USDC addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses) · [MetaMask](https://docs.metamask.io/metamask-connect/evm/reference/json-rpc-api/eth_chainId/) · [Phantom](https://docs.phantom.com/solana/integrating-phantom) · [Quicknode](https://www.quicknode.com/docs/base/api-overview) · [Solana verification](https://solana.com/developers/docs/payments/checkout/backend) · [Circle payments](https://developers.circle.com/cpn) · [Stellar anchors](https://developers.stellar.org/docs/build/apps/example-application-tutorial/anchor-integration/sep6) · [Tether networks](https://tether.to/en/supported-protocols/) · [Lightning](https://docs.lightning.engineering/the-lightning-network/multihop-payments/the-payment-cycle) · [EIP-712](https://eips.ethereum.org/EIPS/eip-712) · [BoG virtual assets](https://www.bog.gov.gh/virtual-assets/)
