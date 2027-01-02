/**
 * PaySwap P8 — PaySwap-run Privy email-OTP onboarding client seam.
 *
 * Architectural boundary:
 * - Defines the formal interface for PaySwap-run email-code wallet onboarding.
 * - Does NOT import Privy's JS core SDK (@privy-io/js-sdk-core), because Privy
 *   requires contacting them before using the JS core SDK in production.
 * - Provides a deterministic offline mock/dev implementation gated behind
 *   PAYSWAP_PRIVY_MANAGED_MOCK=1 (off by default) so onboarding UI and tests can
 *   be exercised without real keys or external network calls.
 * - Zero secrets, private keys, or real Privy app credentials ever exist here.
 */

import { createHash } from "node:crypto";
import { getAddress } from "viem";

export const PAYSWAP_PRIVY_MANAGED_MOCK_ENV = "PAYSWAP_PRIVY_MANAGED_MOCK" as const;

export interface PayswapManagedPrivyClientCapabilities {
  readonly mode: "mock_dev" | "custom_backend";
  readonly usesPrivyJsCoreSdk: false;
  readonly supportsEmailOtp: boolean;
  readonly testnetOnly: true;
}

export interface PayswapManagedPrivyClient {
  readonly capabilities: PayswapManagedPrivyClientCapabilities;
  sendEmailOtp(input: { readonly appId: string; readonly email: string }): Promise<
    | { readonly ok: true; readonly challengeId: string }
    | { readonly ok: false; readonly message: string }
  >;
  verifyEmailOtp(input: {
    readonly appId: string;
    readonly challengeId: string;
    readonly email: string;
    readonly code: string;
  }): Promise<
    | { readonly ok: true; readonly walletAddress: string; readonly walletId?: string }
    | { readonly ok: false; readonly message: string }
  >;
}

interface PendingChallenge {
  readonly appId: string;
  readonly email: string;
  readonly expectedCode: string;
  readonly expiresAtMs: number;
}

function deriveDeterministicMockAddress(appId: string, email: string): string {
  const hash = createHash("sha256")
    .update(`payswap-mock-privy-wallet:${appId}:${email.trim().toLowerCase()}`)
    .digest("hex");
  return getAddress(`0x${hash.slice(0, 40)}`);
}

function deriveDeterministicMockWalletId(appId: string, email: string): string {
  const hash = createHash("sha256")
    .update(`payswap-mock-privy-wallet-id:${appId}:${email.trim().toLowerCase()}`)
    .digest("hex");
  return `mock_wal_${hash.slice(0, 16)}`;
}

/**
 * Offline dev/mock implementation of the PaySwap-run Privy email-OTP seam.
 * Accepts code "000000" (or custom fixedCode in tests) and derives a deterministic
 * checksummed Base Sepolia testnet address with zero network calls and zero real keys.
 */
export function createMockManagedPrivyClient(options?: {
  readonly fixedCode?: string;
  readonly nowMs?: () => number;
  readonly ttlMs?: number;
}): PayswapManagedPrivyClient {
  const fixedCode = options?.fixedCode ?? "000000";
  const nowMs = options?.nowMs ?? (() => Date.now());
  const ttlMs = options?.ttlMs ?? 10 * 60 * 1000;
  const challenges = new Map<string, PendingChallenge>();
  let seq = 0;

  return {
    capabilities: Object.freeze({
      mode: "mock_dev",
      usesPrivyJsCoreSdk: false,
      supportsEmailOtp: true,
      testnetOnly: true,
    }),

    async sendEmailOtp(input) {
      const email = input.email.trim().toLowerCase();
      if (!email || !email.includes("@")) {
        return { ok: false, message: "Enter a valid email address." };
      }
      seq += 1;
      const challengeId = `mock_otp_${seq}_${createHash("sha256").update(`${email}:${seq}`).digest("hex").slice(0, 12)}`;
      challenges.set(challengeId, {
        appId: input.appId,
        email,
        expectedCode: fixedCode,
        expiresAtMs: nowMs() + ttlMs,
      });
      return { ok: true, challengeId };
    },

    async verifyEmailOtp(input) {
      const entry = challenges.get(input.challengeId);
      if (!entry) {
        return { ok: false, message: "Verification code expired or unknown. Request a new code." };
      }
      if (nowMs() > entry.expiresAtMs) {
        challenges.delete(input.challengeId);
        return { ok: false, message: "Verification code expired. Request a new code." };
      }
      if (entry.appId !== input.appId || entry.email !== input.email.trim().toLowerCase()) {
        return { ok: false, message: "Email or app mismatch for this verification challenge." };
      }
      if (input.code.trim() !== entry.expectedCode) {
        return { ok: false, message: "Invalid 6-digit email verification code." };
      }
      challenges.delete(input.challengeId);
      return {
        ok: true,
        walletAddress: deriveDeterministicMockAddress(input.appId, entry.email),
        walletId: deriveDeterministicMockWalletId(input.appId, entry.email),
      };
    },
  };
}

/**
 * Resolves the PaySwap-run Privy client seam from environment or injection.
 * Returns undefined by default (fail-closed) unless a custom client is injected
 * or PAYSWAP_PRIVY_MANAGED_MOCK=1 is explicitly set for offline dev/testing.
 */
function isPackagedBuildRuntime(
  env: Record<string, string | undefined>,
  explicitIsPackaged?: boolean,
): boolean {
  if (explicitIsPackaged === true) return true;
  const proc = process as NodeJS.Process & { defaultApp?: boolean };
  if (Boolean(proc.versions?.electron) && !proc.defaultApp) return true;
  if (env.NODE_ENV === "production" && explicitIsPackaged !== false) return true;
  return false;
}

export function resolveManagedPrivyOnboardingClient(options?: {
  readonly env?: Record<string, string | undefined>;
  readonly customClient?: PayswapManagedPrivyClient;
  readonly isPackaged?: boolean;
}): PayswapManagedPrivyClient | undefined {
  if (options?.customClient) return options.customClient;
  const env = options?.env ?? process.env;
  if (isPackagedBuildRuntime(env, options?.isPackaged)) {
    return undefined;
  }
  if (env[PAYSWAP_PRIVY_MANAGED_MOCK_ENV] === "1") {
    return createMockManagedPrivyClient();
  }
  return undefined;
}
