/**
 * PaySwap P5 wave D1 —— route discovery composer（shared CONTRACT「P5 route
 * discovery composer」+ handoff §3/§6 的实现）。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **纯确定性枚举**：无 IO、无凭据、无 provider 触达、无时钟（now 由输入注入
 *    并进 evidenceSnapshot 语义外的 routeId 前缀 derivation —— 不引入时间裁决）。
 * 2. **direct baseline 先行**：sender 记录中 intent.operation 状态
 *    enabled/available 且接收方 acceptances 覆盖 intent rail class → 恰一腿零
 *    依赖 direct 候选；amount/purpose 不可变原点；legId = `<routeId>:leg-1`。
 * 3. **composed 枚举**：rail-bridge 参与方 availability available 时，按
 *    (senderRail, recipientRail) 配对 mint 两腿候选；leg 2 dependsOn leg 1；
 *    腿金额 = intent.amount（不可变原点）；routeId 携 participantId 前缀。
 * 4. **typed 拒绝**：sender 记录缺席 → route_sender_evidence_unavailable；
 *    接收方缺席/acceptances 空 → route_recipient_unverified。候选数为零不是
 *    拒绝 —— 是诚实空。
 * 5. **无 offer**：compensation 尚无证据，offer mint 随 D2 提案面。
 * 6. **无权威外溢**：不评估、不授权、不提交、不写账。
 */

import { createHash } from "node:crypto";
import type {
  PayswapRouteCandidate,
  PayswapRouteParticipantOffer,
  PayswapVerifiedRecipientEvidence,
  PayswapParticipantCapabilityEvidence,
} from "@zcode/shared/payswap";
import type { PayswapCapabilityRecord } from "../capability/capabilityRegistry.js";
import type { PayswapFinancialIntent } from "../intent/intentCompiler.js";

/**
 * 确定性抗碰撞路由标识（无时钟、无随机、无 8 字符截断）：对完整规范 JSON
 * 元组做 SHA-256，确保不同意图、同前缀参与方与多接收轨永不碰撞。
 */
function derivePayswapRouteId(
  kind: "direct" | "composed",
  identityTuple: readonly string[],
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([kind, ...identityTuple]))
    .digest("hex");
  return `${kind}:${digest}`;
}

export interface PayswapRouteDiscoveryInput {
  readonly intent: PayswapFinancialIntent;
  /** wave 1 注册表的最新能力记录（唯一 sender 证据来源；null = 无证据）。 */
  readonly senderRecord: PayswapCapabilityRecord | null;
  readonly recipientEvidence: PayswapVerifiedRecipientEvidence | null;
  readonly participants: readonly PayswapParticipantCapabilityEvidence[];
  readonly now: string;
}

export type PayswapRouteDiscoveryOutcome =
  | {
      readonly kind: "candidates";
      readonly candidates: readonly PayswapRouteCandidate[];
      readonly offers: readonly PayswapRouteParticipantOffer[];
    }
  | {
      readonly kind: "refused";
      readonly refused: {
        readonly code: "route_sender_evidence_unavailable" | "route_recipient_unverified";
        readonly message: string;
      };
    };

/** 接收方 acceptances 是否覆盖一个 rail class（class 相等即覆盖；currency/bounds
 *  是 evaluator/eligibility 的约束维度 —— composer 只做类覆盖枚举）。 */
function recipientCoversClass(
  evidence: PayswapVerifiedRecipientEvidence,
  railClass: string,
): boolean {
  return evidence.acceptances.some((a) => a.rail.class === railClass);
}

/** sender 记录中某操作的状态是否可用（enabled/available；pending/unavailable 否）。 */
function senderOperationAvailable(record: PayswapCapabilityRecord, operation: string): boolean {
  const op = record.operations.find((o: { operation: string }) => o.operation === operation);
  return op !== undefined && (op.status === "enabled" || op.status === "available");
}

export function discoverPayswapRoutes(
  input: PayswapRouteDiscoveryInput,
): PayswapRouteDiscoveryOutcome {
  const { intent } = input;
  void input.now;

  if (input.senderRecord === null) {
    return {
      kind: "refused",
      refused: {
        code: "route_sender_evidence_unavailable",
        message: `No capability record exists for the sender connection '${intent.sender.connectionId}'; route discovery cannot proceed without sender evidence.`,
      },
    };
  }
  if (
    input.recipientEvidence === null ||
    input.recipientEvidence.acceptances.length === 0
  ) {
    // 无对手方的 collect（J-FIX-3 同源，contract 5.2.0）在此如实拒绝：多腿路由
    // 发现以对手方为前提 —— 自收款不经发现面（写管道路径不触本面）。
    const recipientLabel = intent.recipient?.recipientId ?? "<no counterparty — self-collection>";
    return {
      kind: "refused",
      refused: {
        code: "route_recipient_unverified",
        message: `Recipient '${recipientLabel}' has no verified evidence with accepted rails; route discovery cannot proceed.`,
      },
    };
  }

  const candidates: PayswapRouteCandidate[] = [];

  // 1) direct baseline：sender 操作可用 + 接收方覆盖 intent rail class。
  const senderRailClass =
    intent.rail?.class ??
    (senderOperationAvailable(input.senderRecord, intent.operation) ? "psp_internal" : undefined);
  if (
    senderOperationAvailable(input.senderRecord, intent.operation) &&
    senderRailClass !== undefined &&
    recipientCoversClass(input.recipientEvidence, senderRailClass)
  ) {
    const routeId = derivePayswapRouteId("direct", [intent.intentId, senderRailClass]);
    candidates.push({
      routeId,
      intentId: intent.intentId,
      kind: "direct",
      legs: [
        {
          legId: `${routeId}:leg-1`,
          dependsOn: [],
          payer: intent.sender,
          payee: input.recipientEvidence,
          rail: { class: senderRailClass },
          providerOperation: intent.operation,
          amount: intent.amount,
          eligibilityQuery: {
            operation: intent.operation,
            connectionId: intent.sender.connectionId,
            constraints: {
              currency: intent.amount.currency,
              purpose: intent.purpose.code,
              recipientKind: "verified-recipient",
            },
          },
        },
      ],
      routeFacts: {
        recipientRef: input.recipientEvidence,
        amount: intent.amount,
        purpose: intent.purpose,
      },
      evidenceSnapshot: {
        senderCapabilityRevision: input.senderRecord.revision,
        recipientEvidenceVerifiedAt: input.recipientEvidence.identity.verifiedAt,
        registryRevision: input.senderRecord.revision,
      },
    });
  }

  // 2) composed 枚举：rail-bridge 参与方 × (senderRail, recipientRail) 配对。
  const participantRailBridges = [...input.participants]
    .filter((p) => p.financialRole === "rail_bridge" && p.availability.status === "available")
    .sort((a, b) => (a.participantId < b.participantId ? -1 : a.participantId > b.participantId ? 1 : 0));

  for (const participant of participantRailBridges) {
    const recipientRails = [...new Set(input.recipientEvidence.acceptances.map((a) => a.rail.class))].sort();
    for (const recipientRail of recipientRails) {
      const senderRail = senderRailClass ?? "psp_internal";
      if (senderRail === recipientRail) continue; // 同轨直连 —— 不是 composed
      const routeId = derivePayswapRouteId("composed", [
        intent.intentId,
        participant.participantId,
        senderRail,
        recipientRail,
      ]);
      candidates.push({
        routeId,
        intentId: intent.intentId,
        kind: "composed",
        legs: [
          {
            legId: `${routeId}:leg-1`,
            dependsOn: [],
            payer: intent.sender,
            payee: {
              kind: "participant-capability",
              participantId: participant.participantId,
              financialRole: participant.financialRole,
              verifiedCapability: participant.verifiedCapability,
              authority: participant.authority,
              availability: participant.availability,
              freshnessBoundMs: participant.freshnessBoundMs,
            },
            rail: { class: senderRail },
            providerOperation: intent.operation,
            amount: intent.amount,
            eligibilityQuery: {
              operation: intent.operation,
              connectionId: intent.sender.connectionId,
              constraints: {
                currency: intent.amount.currency,
                purpose: intent.purpose.code,
                recipientKind: "verified-recipient",
              },
            },
          },
          {
            legId: `${routeId}:leg-2`,
            dependsOn: [`${routeId}:leg-1`],
            payer: {
              kind: "participant-capability",
              participantId: participant.participantId,
              financialRole: participant.financialRole,
              verifiedCapability: participant.verifiedCapability,
              authority: participant.authority,
              availability: participant.availability,
              freshnessBoundMs: participant.freshnessBoundMs,
            },
            payee: input.recipientEvidence,
            rail: { class: recipientRail },
            providerOperation: intent.operation,
            amount: intent.amount,
            eligibilityQuery: {
              operation: intent.operation,
              connectionId: participant.verifiedCapability.connectionId ?? participant.participantId,
              constraints: {
                currency: intent.amount.currency,
                purpose: intent.purpose.code,
                recipientKind: "verified-recipient",
              },
            },
          },
        ],
        routeFacts: {
          recipientRef: input.recipientEvidence,
          amount: intent.amount,
          purpose: intent.purpose,
        },
        evidenceSnapshot: {
          senderCapabilityRevision: input.senderRecord.revision,
          recipientEvidenceVerifiedAt: input.recipientEvidence.identity.verifiedAt,
          registryRevision: input.senderRecord.revision,
        },
      });
    }
  }

  return { kind: "candidates", candidates, offers: [] };
}
