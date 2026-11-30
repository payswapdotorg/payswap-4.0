/**
 * PaySwap P5 wave D2 —— participant offer 注册表（shared CONTRACT「P5 wave D2」；
 * 进程内不可变 —— 同 intent/capability 注册表纪律；无 IO、无时钟）。
 *
 * 法则：
 * 1. key = (participantId, routeId)；declare 按 id 追加不可变记录。
 * 2. accept/decline 是状态迁移面：proposed → accepted/declined；terminal 态
 *    再迁移 = typed 拒绝（RouteOfferLifecycleError）。
 * 3. frozen views；历史按 transition 序保留。
 */

import { z } from "zod";
import {
  payswapRouteParticipantOfferSchema,
  type PayswapRouteParticipantOffer,
} from "@zcode/shared/payswap";

export const payswapOfferLifecycleErrorCode = "route_offer_lifecycle_violation" as const;

export class PayswapOfferLifecycleError extends Error {
  readonly code: typeof payswapOfferLifecycleErrorCode;
  constructor(message: string) {
    super(message);
    this.code = payswapOfferLifecycleErrorCode;
  }
}

export const payswapOfferTransitionSchema = z
  .object({
    participantId: z.string().min(1),
    routeId: z.string().min(1),
    status: z.enum(["accepted", "declined"]),
    decidedAt: z.string().min(1),
  })
  .strict();
export type PayswapOfferTransition = z.infer<typeof payswapOfferTransitionSchema>;

export interface PayswapOfferRegistry {
  declare(offer: PayswapRouteParticipantOffer, routeId: string): Readonly<PayswapRouteParticipantOffer>;
  accept(participantId: string, routeId: string, decidedAt: string): Readonly<PayswapRouteParticipantOffer>;
  decline(participantId: string, routeId: string, decidedAt: string): Readonly<PayswapRouteParticipantOffer>;
  latest(participantId: string, routeId: string): Readonly<PayswapRouteParticipantOffer> | null;
  history(participantId: string, routeId: string): readonly Readonly<PayswapRouteParticipantOffer>[];
}

export function createPayswapOfferRegistry(): PayswapOfferRegistry {
  const byKey = new Map<string, PayswapRouteParticipantOffer[]>();
  const k = (participantId: string, routeId: string) => `${participantId}\u0000${routeId}`;

  const transition = (
    participantId: string,
    routeId: string,
    status: "accepted" | "declined",
    decidedAt: string,
  ): Readonly<PayswapRouteParticipantOffer> => {
    const history = byKey.get(k(participantId, routeId));
    const latest = history?.[history.length - 1];
    if (!latest) {
      throw new PayswapOfferLifecycleError(
        `no offer exists for participant '${participantId}' on route '${routeId}'; accept/decline requires a proposed offer`,
      );
    }
    if (latest.status !== "proposed") {
      throw new PayswapOfferLifecycleError(
        `offer for participant '${participantId}' on route '${routeId}' is already '${latest.status}'; terminal offers cannot transition`,
      );
    }
    const parsed = payswapRouteParticipantOfferSchema.parse({
      ...latest,
      status,
      decidedAt,
    }) as PayswapRouteParticipantOffer;
    const frozen = Object.freeze(parsed) as Readonly<PayswapRouteParticipantOffer>;
    history.push(frozen);
    byKey.set(k(participantId, routeId), [...history]);
    return frozen;
  };

  return {
    declare(offer, routeId) {
      if (offer.status !== "proposed") {
        throw new PayswapOfferLifecycleError(
          `offers must be declared as 'proposed' (got '${offer.status}'); accept/decline are transition faces`,
        );
      }
      const kk = k(offer.participant.participantId, routeId);
      const history = byKey.get(kk) ?? [];
      const frozen = Object.freeze({ ...offer }) as PayswapRouteParticipantOffer;
      history.push(frozen);
      byKey.set(kk, [...history]);
      return frozen;
    },
    accept: (participantId, routeId, decidedAt) => transition(participantId, routeId, "accepted", decidedAt),
    decline: (participantId, routeId, decidedAt) => transition(participantId, routeId, "declined", decidedAt),
    latest(participantId, routeId) {
      const h = byKey.get(k(participantId, routeId));
      return h && h.length > 0 ? (h[h.length - 1] as Readonly<PayswapRouteParticipantOffer>) : null;
    },
    history(participantId, routeId) {
      return byKey.get(k(participantId, routeId)) ?? [];
    },
  };
}
