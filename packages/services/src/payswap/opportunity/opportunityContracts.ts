/**
 * PaySwap P6 wave O/O2 —— 机会引擎共享输入契约（叶子模块：只依赖 shared 与
 * services 邻接模块类型，无兄弟 opportunity 模块导入 —— 防依赖环）。
 */

import type { PayswapOpportunityCandidate } from "@zcode/shared/payswap";
import type { PayswapRouteLeg } from "@zcode/shared/payswap";
import type { PayswapRouteParticipantOffer } from "@zcode/shared/payswap";
import type { PayswapParticipantCapabilityEvidence } from "@zcode/shared/payswap";
import type { PayswapVerifiedRecipientEvidence } from "@zcode/shared/payswap";
import type { PayswapRouteFxConversionEvidence } from "../route/routeEvaluation.js";
import type { PayswapFinancialIntent } from "../intent/intentCompiler.js";
import type { PayswapCapabilityRecord } from "../capability/capabilityRegistry.js";
import type { PayswapEligibilityAnswer } from "../eligibility/eligibilityEngine.js";

export interface PayswapObligationInput {
  readonly intent: PayswapFinancialIntent;
  readonly senderRecord: PayswapCapabilityRecord | null;
  readonly recipientEvidence: PayswapVerifiedRecipientEvidence | null;
  readonly baseline: {
    readonly routeId: string | null;
    readonly totalIncrementalCost: string | null;
  };
  /** 可选证据支撑的费用上限（WP-C；缺席不编造）。 */
  readonly feeCeiling?: { readonly value: string; readonly currency: string };
  readonly estimatedCompletionMs?: number;
  readonly reliabilityBps?: number;
}

export interface PayswapOpportunityDiscoveryInput {
  readonly obligations: readonly PayswapObligationInput[];
  readonly offers: readonly PayswapRouteParticipantOffer[];
  readonly participants?: readonly PayswapParticipantCapabilityEvidence[];
  readonly fxConversions?: readonly PayswapRouteFxConversionEvidence[];
  readonly resolveSettlementEligibility: (
    query: PayswapRouteLeg["eligibilityQuery"],
  ) => PayswapEligibilityAnswer;
  readonly now: string;
}

export type PayswapOpportunityEngineOutcome =
  | {
      readonly kind: "discovered";
      readonly consideredIntentIds: readonly string[];
      readonly opportunities: readonly PayswapOpportunityCandidate[];
    }
  | {
      readonly kind: "refused";
      readonly refused: {
        readonly code: "opportunity_insufficient_intents" | "opportunity_kind_unsupported";
        readonly message: string;
      };
    };
