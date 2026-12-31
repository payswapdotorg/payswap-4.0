/**
 * PaySwap P8 — optional operator-provisioned Ed25519 release trust anchors.
 *
 * Law: packages/desktop/src/main/payswap/CONTRACT.md ("Default to no trusted releases.
 * Test signers and transport never ship."). This loader reads an optional JSON file
 * (`payswap-release-trust-anchors.json`) from the host app config directory. Any missing,
 * unreadable, or malformed file fails closed to `[]` (no trusted releases).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PayswapReleaseTrustAnchor } from "@zcode/shared/payswap";

export const PAYSWAP_RELEASE_TRUST_ANCHORS_FILE_NAME = "payswap-release-trust-anchors.json";

/**
 * Shipped Ed25519 release public verification keys pinned in host assembly.
 *
 * Product decision (31 Dec 2026): the official release public verification key ships
 * here with the reviewed application, while the private signing key stays outside the
 * repository and application. Keep empty until the official public key is issued;
 * never pin test or local development signer keys here.
 */
export const PAYSWAP_SHIPPED_RELEASE_TRUST_ANCHORS: readonly PayswapReleaseTrustAnchor[] =
  Object.freeze([]);

export function loadPayswapReleaseTrustAnchors(
  configDir: string,
): readonly PayswapReleaseTrustAnchor[] {
  try {
    const raw = readFileSync(join(configDir, PAYSWAP_RELEASE_TRUST_ANCHORS_FILE_NAME), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const anchors: PayswapReleaseTrustAnchor[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") return [];
      const rec = entry as Record<string, unknown>;
      if (
        typeof rec.keyId !== "string" ||
        rec.keyId.trim().length === 0 ||
        typeof rec.publicKeyBase64 !== "string" ||
        rec.publicKeyBase64.trim().length === 0
      ) {
        return [];
      }
      anchors.push(
        Object.freeze({
          keyId: rec.keyId.trim(),
          publicKeyBase64: rec.publicKeyBase64.trim(),
        }),
      );
    }
    return Object.freeze(anchors);
  } catch {
    return [];
  }
}

/**
 * Resolves the effective release trust anchors for desktop host assembly:
 * shipped pinned public verification keys first, plus any valid operator-provisioned
 * anchors from the config directory file (deduplicated by keyId, shipped keys win).
 * Fails closed to `[]` when no shipped key is pinned and no valid file is present.
 */
export function resolvePayswapReleaseTrustAnchors(
  configDir: string,
  shippedAnchors: readonly PayswapReleaseTrustAnchor[] = PAYSWAP_SHIPPED_RELEASE_TRUST_ANCHORS,
): readonly PayswapReleaseTrustAnchor[] {
  const merged: PayswapReleaseTrustAnchor[] = [];
  const seen = new Set<string>();
  for (const anchor of [...shippedAnchors, ...loadPayswapReleaseTrustAnchors(configDir)]) {
    if (!anchor.keyId || !anchor.publicKeyBase64 || seen.has(anchor.keyId)) continue;
    seen.add(anchor.keyId);
    merged.push(Object.freeze({ keyId: anchor.keyId, publicKeyBase64: anchor.publicKeyBase64 }));
  }
  return Object.freeze(merged);
}
