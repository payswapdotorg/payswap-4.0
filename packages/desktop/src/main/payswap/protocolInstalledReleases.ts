/**
 * PaySwap P8 — Resolve protocol manifests from the durable installed-release store.
 * Historical bindings are read only to identify which protocol an inactive release blocks.
 */
import { createHash } from "node:crypto";
import {
  parsePayswapAdapterBinding,
  readBindingAsProtocolManifest,
  readPayswapReleaseBundle,
  type PayswapProtocolManifestV1,
} from "@zcode/shared/payswap";
import type { PayswapDurableStateProduction } from "@zcode/services/node";

export interface PayswapProtocolReleaseEntry {
  readonly providerId: string;
  readonly protocolId: string;
  readonly state: "active" | "revoked" | "inactive";
  readonly manifest?: PayswapProtocolManifestV1;
  readonly chainId?: string;
  /** Identity of the signed installed binding, used to invalidate plans after a release changes. */
  readonly bindingDigest: string;
}

export type PayswapProtocolReleaseSnapshot =
  | { readonly ok: true; readonly entries: readonly PayswapProtocolReleaseEntry[] }
  | { readonly ok: false; readonly message: string };

export function readPayswapProtocolReleases(
  durable: Pick<PayswapDurableStateProduction, "installedReleases" | "store">,
): PayswapProtocolReleaseSnapshot {
  try {
    const entries: PayswapProtocolReleaseEntry[] = [];
    const history = durable.store.listReleaseProviders();
    if (history.status !== "ok") return { ok: false, message: "Installed release store is unavailable." };
    for (const providerId of history.providerIds) {
      const current = durable.installedReleases.resolve(providerId);
      let bindings: Uint8Array[] = [];
      if (current.kind === "active") {
        bindings = [current.release.binding];
      } else {
        const events = durable.store.listReleaseEvents(providerId);
        if (events.status !== "ok") return { ok: false, message: "Installed release history is unavailable." };
        const latest = [...events.events].reverse().find((e) => e.bundle !== null)?.bundle;
        if (latest) {
          const read = readPayswapReleaseBundle(latest);
          if (read.kind !== "bundle") return { ok: false, message: "An installed release bundle could not be read." };
          bindings = [read.bundle.binding];
        }
      }
      for (const bytes of bindings) {
        const parsed = parsePayswapAdapterBinding(bytes);
        if (parsed.kind !== "valid") {
          // Preserve a blocking association for an inactive release even if its binding is no longer valid.
          if (current.kind !== "active") {
            let protocolId = providerId;
            try {
              const raw = JSON.parse(new TextDecoder().decode(bytes)) as {
                contract?: { protocolManifest?: { protocolId?: unknown } };
              };
              const id = raw?.contract?.protocolManifest?.protocolId;
              if (typeof id === "string" && id) protocolId = id;
            } catch {
              // Fall back to the provider id.
            }
            entries.push({
              providerId,
              protocolId,
              state: current.state.kind === "revoked" ? "revoked" : "inactive",
              bindingDigest: createHash("sha256").update(bytes).digest("hex"),
            });
          }
          continue;
        }
        const binding = parsed.binding;
        if (binding.schemaVersion !== 2 || !binding.contract) continue;
        const manifest = readBindingAsProtocolManifest(binding);
        if (!manifest) continue;
        const revoked =
          current.kind === "inactive" &&
          (current.state.kind === "revoked" || current.issues.some((i) => i.code === "release_revoked"));
        const mismatch = binding.providerId !== providerId;
        entries.push({
          providerId,
          protocolId: manifest.protocolId,
          state: current.kind === "active" && !mismatch ? "active" : revoked ? "revoked" : "inactive",
          ...(current.kind === "active" && !mismatch ? { manifest } : {}),
          chainId: binding.rail.chainId,
          bindingDigest: createHash("sha256").update(bytes).digest("hex"),
        });
      }
    }
    return { ok: true, entries };
  } catch {
    return { ok: false, message: "Installed release store could not be read." };
  }
}
