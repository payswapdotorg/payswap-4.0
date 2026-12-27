import { z } from "zod";

/** Trusted, digest-bound terms of the one supported hosted collection path.
 * The route budget covers only the fee added by PaySwap. Stripe has not quoted a fee. */
export const payswapCheckoutTermsSchema = z.object({
  provider: z.literal("stripe"),
  environment: z.literal("sandbox"),
  usage: z.literal("single"),
  captureMethod: z.literal("automatic"),
  feeScope: z.literal("payswap"),
}).strict();
