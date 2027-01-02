/**
 * PaySwap P8 — OS-secure-store-backed HMAC key for evm-networks.json approval digests.
 *
 * Mirrors pspCredentialKeyStore.ts: wraps a random 32-byte key with Electron safeStorage
 * (Windows DPAPI, macOS Keychain, Linux libsecret/kwallet) and writes ONLY ciphertext to
 * disk (mode 0600). Never writes plaintext HMAC key bytes next to evm-networks.json.
 * Fails closed (returns null) if safeStorage is unavailable or on an unapproved Linux backend.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PayswapPspSafeStoragePort } from "./pspCredentialKeyStore.js";
import { isSecurePayswapPspStorageBackendSelection } from "./pspSafeStorageBackendPolicy.js";

export const PAYSWAP_NETWORK_REGISTRY_KEY_FILE_NAME = "evm-networks-hmac.safe-storage-key";

export interface PayswapNetworkRegistryKeyStoreDependencies {
  readonly safeStorage: PayswapPspSafeStoragePort;
  readonly platform: string;
  readonly resolveKeyStorePath: () => string;
}

export function createPayswapNetworkRegistryKeyProvider(
  deps: PayswapNetworkRegistryKeyStoreDependencies,
): () => Buffer | null {
  let memoized: Buffer | null = null;

  return function getOrCreateHmacKey(): Buffer | null {
    if (memoized) return memoized;
    if (!deps.safeStorage.isEncryptionAvailable()) {
      return null;
    }
    if (
      !isSecurePayswapPspStorageBackendSelection(
        deps.platform,
        deps.platform === "linux" ? deps.safeStorage.getSelectedStorageBackend() : undefined,
      )
    ) {
      return null;
    }

    const keyPath = deps.resolveKeyStorePath();
    if (existsSync(keyPath)) {
      try {
        const wrapped = readFileSync(keyPath);
        const unwrappedHex = deps.safeStorage.decryptString(wrapped).trim();
        if (!/^[0-9a-f]{64}$/i.test(unwrappedHex)) return null;
        memoized = Buffer.from(unwrappedHex, "hex");
        return memoized;
      } catch {
        return null;
      }
    }

    try {
      const key = randomBytes(32);
      const hex = key.toString("hex");
      const wrapped = deps.safeStorage.encryptString(hex);
      const roundTrip = deps.safeStorage.decryptString(wrapped).trim();
      if (roundTrip !== hex) return null;
      mkdirSync(dirname(keyPath), { recursive: true });
      writeFileSync(keyPath, wrapped, { mode: 0o600 });
      memoized = key;
      return memoized;
    } catch {
      return null;
    }
  };
}
