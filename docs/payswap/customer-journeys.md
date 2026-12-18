# Customer journeys for New Task

Use these examples as inputs to design, tests and demonstrations. The [canonical roadmap](p0/10-roadmap.md) controls scope and sequencing. Nothing in this catalogue enables an operation. Examples use fictional amounts and people.

## How to use a case

Pick the stable ID in the relevant spec and PR. Record the persona and permissions, prerequisites, exact prompt, chosen account, expected result and a refusal case. Exercise the same registered tool and visible UI as the customer. If access is missing, verify the reason and recovery instruction. Count that as refusal coverage only. Never convert a request to pay into an actual write on the strength of this table.

- **Start** identifies a candidate for the initial provider journey or its failure cases. Use [the Windows procedure](p8/windows-payment-journeys.md) for exact amounts, authority and proof.
- **Next** covers extensions to existing accounts, operations and combined views. Verify the provider product and extend the closed contract before offering a new action. Read-only reports still require scopes, correct time zones, pagination, currency separation and redaction.
- **Partner** requires additional product entitlements, infrastructure, counterparty or corridor evidence. Follow [provider admission](p9/provider-admission.md) and [route verification](p9/payment-routes.md). Give a specific unavailability reason until evidence exists.

The stages are design priorities, independent of delivery state. Payer-facing questions require a scoped receipt or authenticated customer session. A guest never gains account-wide access. For schools, bookings, procurement and payroll, PaySwap consumes authorised payment references only. It does not manage the underlying business.

## Stripe

| ID | Provider | Priority | Job | Customer | New Task request | Observable outcome and safeguard |
|---|---|---|---|---|---|---|
| ST01 | Stripe | Start | Connect | Merchant owner | Which Stripe store is connected, and am I in test mode? | Display verified account, mode, scope and missing permissions before any write. |
| ST02 | Stripe | Start | Inspect | Treasurer | What can I pay out today in each currency? | Split available, pending and reserved amounts where supplied. Show the time checked. |
| ST03 | Stripe | Start | Inspect | Support agent | Find the $25 booking for reference GH-219. | Match account, amount and date. Ask for a second identifier on collisions. |
| ST04 | Stripe | Start | Collect | Guesthouse | Collect a $25 booking deposit with one checkout link. | Create one hosted session after approval. Give the guest a safe URL and expiry. |
| ST05 | Stripe | Start | Track | Remote guest | I paid on my phone. Is my reservation deposit confirmed? | Reopen the request after restart. Verify the exact paid session before issuing proof. |
| ST06 | Stripe | Start | Recover | Cashier | The customer closed the browser. Should I make another link? | Inspect the original first. Reuse an open link or expire it safely before replacement. |
| ST07 | Stripe | Start | Refund | Front desk | Return $5 of that $25 deposit to the same payment. | Approve separately. Resolve the verified charge, track refund and recalculate the remainder. |
| ST08 | Stripe | Start | Recover | Bookkeeper | I clicked refund twice. Did the second one go through? | Find both attempts by intent and provider IDs. Resolve uncertainty before any new submission. |
| ST09 | Stripe | Next | Collect | Consultant | Invoice the client for design work due in 14 days. | Preview line items, terms and currency. Track draft, issue, payment and outstanding amount. |
| ST10 | Stripe | Next | Collect | Course organiser | Give me a reusable checkout for the next workshop. | Use a price-bound link. Reconcile each buyer separately and deactivate when full. |
| ST11 | Stripe | Next | Collect | Nonprofit | Let each donor choose a contribution to the appeal. | Offer permitted amounts and a campaign tag. Keep payment proof separate from tax receipts. |
| ST12 | Stripe | Next | Collect | Wholesaler | Authorise the order now and charge only what ships. | Use eligible manual capture, show expiry and release any balance under provider rules. |
| ST13 | Stripe | Next | Collect | Events manager | Collect the remaining balance for booking GH-219. | Deduct verified deposits. Create a distinct balance request with the same booking reference. |
| ST14 | Stripe | Next | Track | Shop owner | Which checkouts expired without a payment this week? | List only unresolved sales. Exclude replacements already paid by a different method. |
| ST15 | Stripe | Next | Recover | Buyer support | Why was this cardholder asked to authenticate again? | Show safe provider status and a hosted next step. Keep authentication codes out of chat. |
| ST16 | Stripe | Next | Billing | Software founder | Start a monthly plan after a 14-day trial. | Show renewal date, amount and cancellation terms. Confirm agreement in hosted checkout. |
| ST17 | Stripe | Next | Billing | Team administrator | Change 8 seats to 12. What will we owe today? | Preview proration, taxes and next invoice. Obtain approval for the exact change. |
| ST18 | Stripe | Next | Billing | API business | Which usage charges produced this invoice? | Reconcile metered events to prices by billing period. Flag missing or duplicate records. |
| ST19 | Stripe | Next | Billing | Retention team | Which renewals failed and need a new payment method? | Group by recovery path. Offer the hosted update flow under the existing retry policy. |
| ST20 | Stripe | Next | Billing | Subscriber | Stop my plan at the next renewal and show the final date. | Authenticate the customer via the portal. Distinguish cancellation from refund. |
| ST21 | Stripe | Next | Billing | Service desk | Credit the unused part of this invoice. | Check invoicing rules, preview credit note versus cash refund and link the adjustment. |
| ST22 | Stripe | Start | Dispute | Risk analyst | Which disputes have a response due this week? | Show amount, reason, status and real deadline. Link the payment history. |
| ST23 | Stripe | Next | Dispute | Merchant | Prepare proof that the guest used the booking. | Assemble authorised evidence for review. Obtain separate approval before submission. |
| ST24 | Stripe | Next | Reconcile | Finance team | Why was the bank deposit smaller than gross sales? | Break down gross, fees, refunds, disputes and timing by payout. Flag unmatched cash. |
| ST25 | Stripe | Next | Reconcile | Accountant | Export last month’s receipts by project and currency. | Include adjustments and provider IDs. Restrict sensitive fields and avoid mixing currencies. |
| ST26 | Stripe | Next | Payout | Owner | Why did yesterday’s bank payout fail? | Show verified destination suffix, reason and current state before suggesting a retry. |
| ST27 | Stripe | Partner | Platform | Marketplace | Which vendors are still unable to receive transfers? | Read connected-account requirements. Route each vendor to hosted onboarding. |
| ST28 | Stripe | Partner | Platform | Booking platform | Pay the host their share and keep the agreed fee. | Verify the Connect charge model, fee liability and destination. Track transfer separately. |
| ST29 | Stripe | Partner | Refund | Marketplace | Reverse the host’s share when I refund a guest. | Determine which transfer and fee adjustments are permitted. Reconcile each leg separately. |
| ST30 | Stripe | Partner | Payout | Treasurer | Move available proceeds to our registered bank now. | Check eligible payout speeds, fees and bank ownership. A payout carries its own status. |

Research references reviewed 18 December 2026

[Checkout](https://docs.stripe.com/api/checkout/sessions) · [Fulfilment](https://docs.stripe.com/checkout/fulfillment.md?ui=full-page) · [Stripe refunds](https://docs.stripe.com/refunds) · [Invoicing](https://docs.stripe.com/invoicing) · [Payment Links](https://docs.stripe.com/payment-links) · [Custom amount](https://docs.stripe.com/payment-links/create) · [Manual capture](https://docs.stripe.com/api/payment_intents/capture?lang=go) · [Idempotency](https://docs.stripe.com/api/idempotent_requests) · [Subscriptions](https://docs.stripe.com/billing/subscriptions/overview) · [Proration](https://docs.stripe.com/billing/subscriptions/prorations) · [Metered billing](https://docs.stripe.com/billing/subscriptions/usage-based) · [Customer portal](https://docs.stripe.com/billing/subscriptions/customer-portal) · [Credit notes](https://docs.stripe.com/invoicing/dashboard/credit-notes) · [Stripe disputes](https://docs.stripe.com/disputes) · [Payout reconciliation](https://docs.stripe.com/reports/payout-reconciliation) · [Connect](https://docs.stripe.com/connect/charges)

## PayPal

| ID | Provider | Priority | Job | Customer | New Task request | Observable outcome and safeguard |
|---|---|---|---|---|---|---|
| PP01 | PayPal | Start | Connect | International seller | Can this business receive, capture and withdraw here? | Check seller country, account, currency, product approval and mode independently. |
| PP02 | PayPal | Start | Inspect | Exporter | What is available in dollars and euros, and what is held? | Show balances only with reporting scope. Label unavailable data and freshness. |
| PP03 | PayPal | Start | Inspect | Support team | Find the order behind this PayPal payment reference. | Join order, capture and invoice identifiers. Resolve ambiguous results with the user. |
| PP04 | PayPal | Start | Collect | Online shop | My buyer prefers PayPal. Request $40 for order 317. | Create a single approved order and return the provider-hosted approval link. |
| PP05 | PayPal | Start | Track | Buyer | I approved the order. Has the seller actually collected it? | Show buyer approval, capture and any pending review as different stages. |
| PP06 | PayPal | Start | Collect | Seller | Capture the approved $40 for order 317. | Bind the exact order, amount and payee to merchant approval. Verify the capture ID. |
| PP07 | PayPal | Start | Recover | Support agent | The buyer cancelled checkout. Can we use the order again? | Inspect order state and link validity. Replace only when safe and clearly requested. |
| PP08 | PayPal | Start | Refund | Retailer | Refund the $8 shipping charge from that order. | Use the exact capture and remaining limit. Confirm status and updated refundable amount. |
| PP09 | PayPal | Start | Refund | Buyer support | Where is my refund? I cannot see it on my statement. | Separate provider completion from buyer bank posting. Give a shareable reference. |
| PP10 | PayPal | Start | Recover | Cashier | The capture timed out. Do I need to press pay again? | Read back order and captures. Keep unknown attempts locked against a second debit. |
| PP11 | PayPal | Next | Collect | Custom furniture | Reserve payment today and capture after manufacture. | Check authorised-payment support and expiry. Require a new approval if the window lapses. |
| PP12 | PayPal | Next | Collect | Warehouse | Ship two items now and the third next week. | Use multiple partial captures only if enabled. Track remaining authorisation and expiry. |
| PP13 | PayPal | Next | Collect | Consultant | Create a branded invoice for the overseas client. | Preview terms, currency, invoice number and due date. Issue only after approval. |
| PP14 | PayPal | Next | Collect | Freelancer | My client wants to pay a deposit against the invoice. | Use eligible partial payments and show the remaining amount due after verification. |
| PP15 | PayPal | Next | Track | Agency | Show overdue invoices and prepare reminders. | Exclude paid, disputed or cancelled items. Review recipients before sending. |
| PP16 | PayPal | Next | Billing | Membership club | Offer a monthly PayPal membership with a trial. | Link product and plan. Track payer consent, activation date and renewal amount. |
| PP17 | PayPal | Next | Billing | Publisher | Which subscriptions are suspended for nonpayment? | Explain outstanding balances and permitted recovery steps without duplicate charges. |
| PP18 | PayPal | Next | Billing | Customer service | The subscriber wants to stop future renewals. | Verify requester and provider subscription status. Show effective date and separate refunds. |
| PP19 | PayPal | Next | Billing | Education service | Upgrade this subscriber from basic to premium. | Use an eligible revision and any required renewed buyer consent. Recheck the new plan. |
| PP20 | PayPal | Next | Dispute | E-commerce team | Show item-not-received cases with deadlines. | Join disputes to captures and shipments. Prioritise the next required action. |
| PP21 | PayPal | Next | Dispute | Seller | Attach tracking and proof of delivery to this claim. | Preview only relevant files. Submit on approval and retain the provider acknowledgement. |
| PP22 | PayPal | Next | Dispute | Resolution lead | What would settling this dispute cost us? | Show eligible offers, prior refunds and net exposure. Block a conflicting refund. |
| PP23 | PayPal | Next | Reconcile | Bookkeeper | Why does this sale show less in my home currency? | Separate fees, conversion and holds. Distinguish actual posted rates from estimates. |
| PP24 | PayPal | Next | Reconcile | Accountant | Match transactions to our reference list for last month. | Respect reporting lag and pagination. Return missing and duplicate matches for review. |
| PP25 | PayPal | Next | Reconcile | Finance lead | Which receipts are on hold before we ship? | Use current payment and risk states. Escalate missing evidence instead of releasing orders. |
| PP26 | PayPal | Partner | Payout | Creator network | Pay 20 creators their approved earnings. | Check Payouts access, recipients, funding and country rules. Approve a fixed batch total. |
| PP27 | PayPal | Partner | Payout | Affiliate manager | Two recipients did not get paid. Which ones? | Reconcile each item, including pending and unclaimed. Never resend an entire batch. |
| PP28 | PayPal | Partner | Recover | Operations manager | Can we cancel an unclaimed payout to the wrong email? | Check item eligibility first. Confirm cancellation and any return of funds before reissue. |
| PP29 | PayPal | Partner | Platform | Marketplace | Let a new seller link their own PayPal account. | Use approved partner onboarding. Verify granted merchant permissions and ownership. |
| PP30 | PayPal | Partner | Platform | Platform owner | Collect our fee on this vendor’s sale. | Require the approved multiparty product and fee agreement. Track seller net and platform fee. |

Research references reviewed 18 December 2026

[PayPal markets](https://www.paypal.com/us/webapps/mpp/country-worldwide) · [PayPal APIs](https://developer.paypal.com/api/rest/current-resources/) · [Orders](https://developer.paypal.com/api/rest/integration/orders-api) · [Capture & refund](https://developer.paypal.com/docs/api/payments/v2/) · [Delayed capture](https://developer.paypal.com/checkout/delay-capture/) · [PayPal invoices](https://developer.paypal.com/docs/invoicing/) · [Invoice options](https://developer.paypal.com/docs/invoicing/customize/) · [Transaction search](https://developer.paypal.com/docs/api/transaction-search/v1/) · [PayPal plans](https://developer.paypal.com/docs/subscriptions/) · [Plan changes](https://developer.paypal.com/docs/subscriptions/customize/revise-subscriptions/) · [PayPal disputes](https://developer.paypal.com/docs/api/customer-disputes/v1/) · [Payouts](https://developer.paypal.com/docs/payouts/standard/) · [Payout countries](https://developer.paypal.com/payouts/supported-features/) · [Payout items](https://developer.paypal.com/docs/api/payments.payouts-batch/v1/) · [Multiparty](https://developer.paypal.com/docs/multiparty/)

## Paystack

| ID | Provider | Priority | Job | Customer | New Task request | Observable outcome and safeguard |
|---|---|---|---|---|---|---|
| PS01 | Paystack | Start | Connect | Ghana merchant | Which of my stores can take cedi mobile money today? | Check account, mode, enabled channel and currency. Explain any missing merchant approval. |
| PS02 | Paystack | Start | Inspect | Finance lead | How much can I transfer now from this business? | Read provider balance, restrictions and as-of time. Separate upcoming settlements. |
| PS03 | Paystack | Start | Collect | Guesthouse | Ask Ama for a GHS 500 deposit for booking AC-42. | Obtain a verified payer email. Initialise one approved reference and share hosted checkout. |
| PS04 | Paystack | Start | Collect | Market vendor | My customer wants to pay by phone. Which wallets work? | List actual enabled networks and amount. Let the payer authenticate on their device. |
| PS05 | Paystack | Start | Track | Payer | I received no prompt. Has the money left my wallet? | Show latest verified transaction state. Keep pending references open and provide a safe next step. |
| PS06 | Paystack | Start | Track | Cashier | They showed me a screenshot. Can I release the goods? | Verify reference, success, amount, currency, account and order. Hold mismatches for review. |
| PS07 | Paystack | Start | Recover | Operator | The app was closed during payment. What happened? | Requery the original reference on return. Apply the result once despite duplicate callbacks. |
| PS08 | Paystack | Start | Refund | Receptionist | Refund GHS 100 of this deposit. | Check payment channel, remaining value and required data. Track pending and final states. |
| PS09 | Paystack | Start | Refund | Customer support | The refund needs more information. What do I do? | Use the provider’s approved secure resolution path. Keep account details out of chat. |
| PS10 | Paystack | Next | Collect | School | Collect fees against each student’s term reference. | Issue separate requests with minimal identifiers. Restrict who can see each receipt. |
| PS11 | Paystack | Next | Collect | Trade supplier | Invoice for cement delivered to Site B, due Friday. | Tie invoice to delivery and project references. Show any outstanding balance. |
| PS12 | Paystack | Next | Collect | Social seller | Give me a payment page for orders taken by phone. | Lock product price and separate orders by reference. Share only the approved provider URL. |
| PS13 | Paystack | Next | Collect | Charity | How much did this campaign collect by mobile money? | Aggregate verified payments by campaign. Remove refunds and mask donor identities. |
| PS14 | Paystack | Next | Billing | Fitness club | Charge this card again for the agreed monthly fee. | Require reusable authorisation, customer consent and plan limits. Stop at cancellation. |
| PS15 | Paystack | Next | Billing | Landlord | Request rent monthly from a mobile money tenant. | Generate a fresh request for each period with payer approval. Never reuse a MoMo authorisation. |
| PS16 | Paystack | Start | Payout | Site supervisor | Pay the approved GHS 850 labour invoice to this wallet. | Require transfer access, operator, confirmed recipient and funds. Handle provider approval securely. |
| PS17 | Paystack | Start | Payout | Procurement | Pay GHS 4,000 to the supplier’s Ghana bank account. | Check bank and account name where supported. Bind named beneficiary and invoice to approval. |
| PS18 | Paystack | Start | Recover | Finance lead | Did the site payment go through after the connection failed? | Query the original transfer reference. Freeze duplicates until provider status is clear. |
| PS19 | Paystack | Next | Payout | Owner | A supplier sent a different bank number. Is it safe? | Flag the change. Verify through an independent channel and invalidate previous approvals. |
| PS20 | Paystack | Next | Payout | Payroll clerk | Prepare payment for 12 casual workers on two sites. | Validate each recipient, limits and total. Require appropriate approval and itemised results. |
| PS21 | Paystack | Next | Recover | Treasurer | Three workers report missing wages. Who needs follow-up? | Separate pending, failed, reversed and successful items. Check returned funds before resending. |
| PS22 | Paystack | Next | Payout | Controller | Which payments are waiting for a second approver? | Separate PaySwap roles from provider OTP or finalisation. Show expiry and accountable owner. |
| PS23 | Paystack | Next | Refund | Shop owner | Two mobile money payments appear for one sale. | Verify distinct successful references. Select only the surplus one for a reviewed refund. |
| PS24 | Paystack | Next | Reconcile | Accountant | Match Friday’s bank deposit to customer payments. | Use settlement records, fee deductions and bank evidence. Flag timing differences. |
| PS25 | Paystack | Next | Reconcile | Site accountant | Show project spending with unmatched receipts. | Join provider transfers to authorised project references. List missing invoices separately. |
| PS26 | Paystack | Next | Reconcile | Merchant | Which network has the most pending checkouts this week? | Compare like-for-like attempts, unresolved age and sample size. Avoid ranking sparse data. |
| PS27 | Paystack | Next | Dispute | Support lead | Which disputes need evidence today? | Prioritise by provider deadline and reason. Restrict sensitive attachments by role. |
| PS28 | Paystack | Next | Dispute | Owner | Prepare our delivery evidence for this card dispute. | Review order, proof and previous refunds before authorising the response. |
| PS29 | Paystack | Partner | Platform | Booking service | Split this booking between property owner and agent. | Require eligible subaccounts and agreed fee bearer. Show split and settlement for each party. |
| PS30 | Paystack | Partner | Platform | Marketplace | Which sellers’ shares have reached settlement? | Match split allocations to eligible settlement evidence. Escalate any unconfirmed portion. |

Research references reviewed 18 December 2026

[Ghana channels](https://paystack.com/docs/v2/gh/payments/channels) · [Transactions](https://paystack.com/docs/api/transaction/) · [Verification](https://paystack.com/docs/payments/verify-payments/) · [Paystack events](https://paystack.com/docs/payments/webhooks/) · [Paystack refunds](https://paystack.com/docs/payments/refunds/) · [Pages](https://paystack.com/docs/api/page/) · [Payment requests](https://paystack.com/docs/v2/api/payment-request) · [MoMo limits](https://paystack.com/docs/v2/gh/payments/recurring) · [Ghana recipients](https://paystack.com/docs/transfers/creating-transfer-recipients/) · [Account checks](https://paystack.com/docs/identity-verification/verify-account-number/) · [Transfer lifecycle](https://paystack.com/docs/transfers/how-transfers-work/) · [Transfers API](https://paystack.com/docs/api/transfer/) · [Settlements](https://paystack.com/docs/api/settlement/) · [Settlement details](https://paystack.com/docs/payments/settlement-transactions/) · [Disputes API](https://paystack.com/docs/api/dispute/) · [Split payments](https://paystack.com/docs/v2/gh/payments/split-payments)

## Cross-provider

| ID | Provider | Priority | Job | Customer | New Task request | Observable outcome and safeguard |
|---|---|---|---|---|---|---|
| MX01 | Cross-provider | Next | Compare | Shopper | I have MoMo and a card. How can I pay this seller? | Intersect seller-enabled methods with payer preferences. Show total cost and expiry per valid route. |
| MX02 | Cross-provider | Next | Compare | Guesthouse | Give every guest one payment request with their preferred method. | Choose the provider before creating a payable request. Keep one booking ID across attempts. |
| MX03 | Cross-provider | Next | Recover | Remote buyer | Can I switch from PayPal to a card on the same bill? | Verify no capture and close the old route where possible. Block switching on uncertainty. |
| MX04 | Cross-provider | Next | Recover | Support agent | I may have paid in two different apps. Check both. | Correlate only authorised records. Flag two real captures and propose one reviewed refund. |
| MX05 | Cross-provider | Next | Reconcile | Founder | What came in today across my three accounts? | Show per-currency gross, fees, refunds, disputes and available cash. Avoid counting payouts twice. |
| MX06 | Cross-provider | Next | Reconcile | Finance team | What did each provider actually cost us per paid order? | Compare matched order values, currencies and markets. Label missing FX or fee information. |
| MX07 | Cross-provider | Next | Dispute | Operations lead | What needs my attention across all providers today? | Group deadlines, unsettled refunds and ageing unknowns. Keep the source account visible. |
| MX08 | Cross-provider | Next | Reconcile | Hotel manager | Who paid a deposit but still owes a balance? | Reconcile payment records to authorised booking references. Flag uncertain matches for manual review. |
| MX09 | Cross-provider | Next | Compare | Treasurer | Which eligible route gets our supplier GHS 2,000 fastest? | Compare same recipient net, fee, FX, funding, expiry and ETA. Requote changes before approval. |
| MX10 | Cross-provider | Next | Payout | Business owner | Release supplier payments only after the director agrees. | Bind both approvals to one immutable plan. Changed amounts or accounts restart review. |
| MX11 | Cross-provider | Partner | Compare | Exporter | A client paid in USD. Can my supplier receive cedis? | Identify supported conversion and payout partners. Require available funds and separate proofs for each leg. |
| MX12 | Cross-provider | Partner | Compare | Traveller | I have Ghana MoMo. Can the shop receive XOF in Togo? | Verify both ends, currency conversion and partner rights. Local collection alone leaves this route unproven. |
| MX13 | Cross-provider | Partner | Compare | Consumer | Can I pay a card-only website from mobile money? | Require a permitted funding path and eligible issuer with refund handling. Show unavailable if either is missing. |
| MX14 | Cross-provider | Partner | Compare | Freelancer | Can my client pay in USDC while I receive local currency? | Check exact network, external signer and licensed exit quote. Trace fiat payout independently. |
| MX15 | Cross-provider | Partner | Compare | Liquidity partner | Can I quote a better route for an open payment request? | Publish only consented minimal terms. Verify eligible counterparties, bind commitments and reconcile every leg. |

Research references reviewed 18 December 2026

[Wise quotes](https://docs.wise.com/guides/product/send-money/quotes) · [Thunes](https://docs.thunes.com/money-transfer/v2/) · [CinetPay Togo](https://cinetpay.com/index.php/pricing) · [Card issuing](https://docs.stripe.com/issuing) · [Circle payments](https://developers.circle.com/cpn) · [Ghana licensing](https://www.bog.gov.gh/fintech-innovation/licence-categories/) · [BoG virtual assets](https://www.bog.gov.gh/virtual-assets/)
