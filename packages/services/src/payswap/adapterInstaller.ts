import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  PAYSWAP_RELEASE_BUNDLE_LIMITS,
  checkPayswapDefinitionProfiles,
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

  function projection(release: PayswapResolvedRelease): PayswapAdapterReview | null {
    const { policy, definition, bindingDigest, policyDigest } = release;
    const matches = catalogue.filter(
      (entry) => entry.providerId === policy.providerId && entry.bindingDigest === bindingDigest,
    );
    const entry = matches[0];
    if (
      matches.length !== 1 ||
      !entry ||
      !entry.service ||
      !entry.destinations.length ||
      (!entry.simulated && !entry.domains.length)
    )
      return null;
    const result = checkPayswapDefinitionProfiles(definition);
    if (result.kind !== "compatible") return null;
    const operations = result.requests
      .filter((req) =>
        policy.operations.some(
          (op) => op.operation === req.operation && op.profile === req.profile.id,
        ),
      )
      .map((req) => ({
        operation: req.operation,
        profile: req.profile.id,
        inputs: req.inputFields,
        outputs: req.outputFields,
      }));
    if (operations.length !== policy.operations.length) return null;
    return {
      providerId: policy.providerId,
      service: entry.service,
      domains: entry.domains,
      destinations: entry.destinations,
      simulated: entry.simulated,
      bindingDigest,
      policyDigest,
      publisher: policy.publisher,
      version: policy.version,
      revision: policy.revision,
      definitionDigest: policy.definitionDigest,
      expiresAt: policy.expiresAt,
      scopes: policy.scopes,
      regions: policy.regions,
      maxAmountMinor: policy.limits?.maxAmountMinor ?? null,
      operations,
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
      });
    }
    return { kind: "list", entries };
  }

  function review(owner: number, input: Uint8Array): PayswapAdapterResponse {
    discard(owner);
    const bytes = new Uint8Array(input);
    const checked = releases.inspect(bytes);
    if (checked.kind === "refused") return refuse(checked.issues[0]?.code);
    if (checked.kind !== "resolved") return refuse("release_revoked");
    const current = projection(checked.release);
    if (!current) return refuse("unknown_destination");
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
    return { kind: "review", reviewId, current, previous, replacing };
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
          return review(owner, request.bytes);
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
