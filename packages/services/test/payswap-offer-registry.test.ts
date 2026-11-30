/**
 * PaySwap P5 wave D2 —— participant offer 注册表法则证明（shared CONTRACT
 * 「P5 wave D2」）。RED → GREEN 对：注册表不存在时全 fail。
 */
import { describe, expect, it } from "vitest";
import type { PayswapRouteParticipantOffer } from "@zcode/shared/payswap";
import { createPayswapOfferRegistry, PayswapOfferLifecycleError } from "@zcode/services/node";

const participantId = "part-1";
const routeId = "route-1";
const NOW = "2026-11-30T18:00:00.000Z";

function proposedOffer(): PayswapRouteParticipantOffer {
  return {
    participant: {
      kind: "participant-capability",
      participantId,
      financialRole: "rail_bridge",
      verifiedCapability: { evidenceRef: "ev-1", source: "participant-account-evidence", verifiedAt: NOW },
      authority: { scope: "route-legs" },
      availability: { status: "available", evidenceRef: "ev-2", observedAt: NOW },
      freshnessBoundMs: 3_600_000,
    },
    legIds: ["leg-1"],
    compensation: { value: "2.50", currency: "USD" },
    evidenceRefs: ["ev-1"],
    status: "proposed",
  };
}

describe("payswap offer registry (P5 wave D2) — the lifecycle law", () => {
  it("declare stores a proposed offer; accept transitions to accepted; the registry retains history", () => {
    const registry = createPayswapOfferRegistry();
    registry.declare(proposedOffer(), routeId);
    const accepted = registry.accept(participantId, routeId, NOW);
    expect(accepted.status).toBe("accepted");
    expect(accepted.decidedAt).toBe(NOW);
    expect(registry.latest(participantId, routeId)?.status).toBe("accepted");
    expect(registry.history(participantId, routeId).map((o) => o.status)).toEqual(["proposed", "accepted"]);
  });

  it("decline transitions to declined", () => {
    const registry = createPayswapOfferRegistry();
    registry.declare(proposedOffer(), routeId);
    const declined = registry.decline(participantId, routeId, NOW);
    expect(declined.status).toBe("declined");
  });

  it("terminal-state re-transition refuses typed (PayswapOfferLifecycleError)", () => {
    const registry = createPayswapOfferRegistry();
    registry.declare(proposedOffer(), routeId);
    registry.accept(participantId, routeId, NOW);
    expect(() => registry.decline(participantId, routeId, NOW)).toThrow(PayswapOfferLifecycleError);
    expect(() => registry.accept(participantId, routeId, NOW)).toThrow(PayswapOfferLifecycleError);
  });

  it("accept/decline without a declared offer refuses typed", () => {
    const registry = createPayswapOfferRegistry();
    expect(() => registry.accept(participantId, routeId, NOW)).toThrow(PayswapOfferLifecycleError);
  });

  it("declare with a non-proposed status refuses (accept/decline are transition faces)", () => {
    const registry = createPayswapOfferRegistry();
    const offer = proposedOffer();
    expect(() =>
      registry.declare({ ...offer, status: "accepted" }, routeId),
    ).toThrow(PayswapOfferLifecycleError);
  });

  it("latest on an unknown (participantId, routeId) pair returns null (absence is not disclosure)", () => {
    const registry = createPayswapOfferRegistry();
    expect(registry.latest("unknown", "unknown-route")).toBeNull();
  });
});
