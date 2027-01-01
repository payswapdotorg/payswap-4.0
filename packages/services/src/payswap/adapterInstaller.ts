import { randomUUID } from "node:crypto";
import { parseCustomPspReviewExport } from "@zcode/shared/payswap-provider-draft";
import { z } from "zod";
import {
  CUSTOM_PSP_LIMIT,
  parseCustomPsp,
  payswapFromMinorUnits,
  PAYSWAP_RELEASE_BUNDLE_LIMITS,
  compilePayswapInstalledRelease,
  customPspSetup,
  type PayswapAdapterDestination,
  type PayswapAdapterResponse,
  type PayswapAdapterReview,
  type PayswapInstalledAdapterRow,
  type PayswapResolvedRelease,
} from "@zcode/shared/payswap";
import type { PayswapDurableStateProduction } from "./durableStateProduction.js";

const command = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list") }).strict(),
  z
    .object({
      op: z.literal("review"),
      expectedDraft: z.string().max(CUSTOM_PSP_LIMIT).optional(),
      bytes: z
        .instanceof(Uint8Array)
        .refine(
          (bytes) =>
            bytes.byteLength > 0 &&
            bytes.byteLength <= PAYSWAP_RELEASE_BUNDLE_LIMITS.maxBundleBytes &&
            bytes.buffer instanceof ArrayBuffer,
        ),
    })
    .strict(),
  z.object({ op: z.literal("cancel"), reviewId: z.string().uuid() }).strict(),
  z.object({ op: z.literal("install"), reviewId: z.string().uuid() }).strict(),
  z
    .object({
      op: z.literal("manage"),
      providerId: z.string().min(1).max(127),
      sequence: z.number().int().positive(),
      action: z.enum(["pause", "resume", "revoke", "remove"]),
    })
    .strict(),
]);
const refuse = (code = "unavailable") => ({ kind: "refused", code }) as const;
const stale = refuse("review_stale");

interface Pending {
  reviewId: string;
  bytes: Uint8Array;
  providerId: string;
  sequence: number;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
}

type Options = Pick<PayswapDurableStateProduction, "store" | "installedReleases"> & {
  /** Supplied by desktop assembly only. Binding content is never interpreted as an endpoint. */
  bindings: readonly PayswapAdapterDestination[];
  now?: () => number;
};

export function createPayswapAdapterInstaller({
  store,
  installedReleases: releases,
  bindings,
  now = Date.now,
}: Options) {
  const pending = new Map<number, Pending>();
  const catalogue = structuredClone(bindings);

  function discard(owner: number) {
    const existing = pending.get(owner);
    if (existing) clearTimeout(existing.timer);
    pending.delete(owner);
  }

  /** The review a merchant approves is the compile: one law for what is shown and what can run. */
  function projection(release: PayswapResolvedRelease): PayswapAdapterReview | null {
    const compiled = compilePayswapInstalledRelease(release, catalogue);
    if (compiled.kind === "refused") return null;
    const { adapter } = compiled;
    const { policy } = release;
    const currency = adapter.customPsp?.currency;
    const limit = currency && adapter.maxAmountMinor
      ? payswapFromMinorUnits(adapter.maxAmountMinor, currency)
      : null;
    return {
      providerId: adapter.providerId,
      service: adapter.service,
      ...(adapter.customPsp ? {customSetup: customPspSetup(adapter.customPsp)} : {}),
      domains: adapter.domains,
      destinations: adapter.destinations,
      simulated: adapter.simulated,
      bindingDigest: adapter.bindingDigest,
      policyDigest: adapter.policyDigest,
      publisher: policy.publisher,
      version: policy.version,
      revision: policy.revision,
      definitionDigest: policy.definitionDigest,
      expiresAt: policy.expiresAt,
      scopes: adapter.scopes,
      regions: adapter.regions,
      maxAmountMinor: adapter.maxAmountMinor,
      ...(limit?.ok ? { paymentLimit: currency + " " + limit.value } : {}),
      operations: adapter.operations.map((operation) => ({
        operation: operation.operation,
        profile: operation.profile,
        inputs: operation.inputs,
        outputs: operation.outputs,
      })),
    };
  }

  function history(id: string) {
    const read = store.listReleaseEvents(id);
    if (read.status !== "ok") return null;
    const last = read.events.at(-1);
    const previous = read.events.findLast((event) => event.event === "install");
    const revocation = read.events.findLast((event) => event.event === "revoke");
    const revokedRevision = revocation
      ? read.events.findLast((event) => event.seq < revocation.seq && event.event === "install")
          ?.policyRevision
      : null;
    return { sequence: last?.seq ?? 0, previous, revokedRevision };
  }

  function list(): PayswapAdapterResponse {
    const entries: PayswapInstalledAdapterRow[] = [];
    for (const item of releases.list()) {
      if (!("state" in item)) return refuse(item.code);
      const { state, providerId } = item;
      if (state.kind === "absent" || state.kind === "removed" || !state.installed) continue;
      const info = history(providerId);
      if (!info) return refuse("release_store_tampered");
      const checked = info.previous?.bundle ? releases.inspect(info.previous.bundle) : null;
      const details = checked?.kind === "resolved" ? projection(checked.release) : null;
      entries.push({
        providerId,
        version: state.installed.ref.version,
        revision: state.installed.ref.policyRevision,
        sequence: info.sequence,
        simulated: details?.simulated ?? false,
        state: state.kind === "active" && !details ? "unavailable" : state.kind,
        // The same projection the review showed: the account permission is chosen from what can run.
        operations: details?.operations ?? [],
        ...(details?.customSetup ? {customSetup:details.customSetup} : {}),
      });
    }
    return { kind: "list", entries };
  }

  function review(owner: number, input: Uint8Array, expectedDraft?: string): PayswapAdapterResponse {
    discard(owner);
    const bytes = new Uint8Array(input);
    const checked = releases.inspect(bytes);
    if (checked.kind === "refused") return refuse(checked.issues[0]?.code);
    if (checked.kind !== "resolved") return refuse("release_revoked");
    const current = projection(checked.release);
    if (!current) return refuse("unknown_destination");
    if (expectedDraft !== undefined) {
      // Only compare against bytes from the verified package. The draft grants no authority.
      if (!current.customSetup || !checked.release.binding) return refuse("draft_mismatch");
      try {
        const signed = new TextDecoder("utf-8", { fatal: true }).decode(checked.release.binding);
        const expected = parseCustomPspReviewExport(expectedDraft);
        if (JSON.stringify(parseCustomPsp(signed)) !== JSON.stringify(expected.mapping))
          return refuse("draft_mismatch");
        if (expected.requestedLimits && (!current.maxAmountMinor ||
          BigInt(current.maxAmountMinor) > BigInt(expected.requestedLimits.maxAmountMinor)))
          return refuse("draft_mismatch");
      } catch {
        return refuse("draft_mismatch");
      }
    }
    const { providerId } = current;
    const info = history(providerId);
    const status = releases.state(providerId);
    if (!info || status.kind !== "state") return refuse("release_store_tampered");
    if (info.revokedRevision != null && current.revision <= info.revokedRevision)
      return refuse("release_revision_revoked");
    if (status.state.kind === "paused") return refuse("release_paused");
    if (status.state.kind === "active" && checked.status === "unchanged")
      return refuse("already_installed");
    const replacing = status.state.kind === "active" || status.state.kind === "revoked";
    const prior =
      replacing && info.previous?.bundle ? releases.inspect(info.previous.bundle) : null;
    const previous = prior?.kind === "resolved" ? projection(prior.release) : null;
    const reviewId = randomUUID();
    const ttl = 300_000;
    const timer = setTimeout(() => discard(owner), ttl);
    timer.unref();
    pending.set(owner, {
      reviewId,
      providerId,
      sequence: info.sequence,
      bytes,
      expires: now() + ttl,
      timer,
    });
    return {
      kind: "review", reviewId, current, previous, replacing,
      ...(expectedDraft === undefined ? {} : { matchesDraft: true as const }),
    };
  }

  function handle(owner: number, payload: unknown): PayswapAdapterResponse {
    try {
      if (!Number.isSafeInteger(owner) || owner <= 0) return refuse("unauthorized_origin");
      const parsed = command.safeParse(payload);
      if (!parsed.success) return refuse("malformed_request");
      const request = parsed.data;
      switch (request.op) {
        case "list":
          return list();
        case "review":
          return review(owner, request.bytes, request.expectedDraft);
        case "cancel":
        case "install": {
          const ticket = pending.get(owner);
          if (!ticket || ticket.reviewId !== request.reviewId) return stale;
          discard(owner);
          if (request.op === "cancel") return { kind: "cancelled" };
          if (now() >= ticket.expires || history(ticket.providerId)?.sequence !== ticket.sequence)
            return stale;
          // No renderer-supplied bytes, permissions or keys are accepted here.
          const result = releases.install(ticket.bytes);
          if (result.kind === "refused") return refuse(result.issues[0]?.code);
          return result.kind === "installed" ? { kind: "changed" } : refuse("release_revoked");
        }
        case "manage": {
          const { providerId, action, sequence } = request;
          const info = history(providerId);
          if (!info || info.sequence !== sequence) return stale;
          if (action === "resume") {
            const checked = info.previous?.bundle ? releases.inspect(info.previous.bundle) : null;
            if (checked?.kind !== "resolved" || !projection(checked.release))
              return refuse("unavailable");
          }
          const result = releases[action](providerId);
          return result.kind === "refused" ? refuse(result.issues[0]?.code) : { kind: "changed" };
        }
      }
    } catch {
      return refuse();
    }
  }

  return {
    handle,
    discard,
    dispose() {
      for (const owner of pending.keys()) discard(owner);
    },
  };
}
