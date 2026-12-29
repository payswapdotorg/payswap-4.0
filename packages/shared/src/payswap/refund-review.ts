import { z } from "zod";

const dollars = z.string().regex(/^(?:0|[1-9][0-9]{0,12})\.[0-9]{2}$/);
const receipt = z.object({
  reference: z.string().regex(/^receipt_[a-f0-9]{32}$/),
  settledAt: z.string().datetime({ offset: true }),
  original: dollars,
}).strict();

// Read-only answer to a refund question. Never a proposal, intent or provider object.
export const payswapRefundReviewSchema = z.object({
  kind: z.literal("refund_review"),
  provider: z.literal("stripe"),
  environment: z.literal("sandbox"),
  currency: z.literal("USD"),
  submitted: z.literal(false),
  canSubmit: z.literal(false),
  review: z.discriminatedUnion("result", [
    z.object({
      result: z.literal("select_receipt"),
      receipts: z.array(receipt).min(2).max(10),
    }).strict(),
    z.object({
      result: z.literal("unavailable"),
      reason: z.enum([
        "receipt_unavailable", "evidence_unavailable", "refund_in_flight",
        "amount_required", "original_method_only", "unsupported_request",
        "too_many_matches", "account_unavailable",
      ]),
    }).strict(),
    z.object({
      result: z.literal("preview"),
      receipt,
      requested: dollars,
      refundable: dollars,
      remainingAfter: dollars.nullable(),
      withinLimit: z.boolean(),
      destination: z.literal("original_payment_method"),
      approvalRequired: z.literal(true),
    }).strict(),
  ]),
}).strict();

export type PayswapRefundReview = z.infer<typeof payswapRefundReviewSchema>;
