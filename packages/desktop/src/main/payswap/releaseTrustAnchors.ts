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
