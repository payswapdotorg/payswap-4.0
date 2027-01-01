/**
 * PaySwap P8 — Custodian-backed Privy credential store (desktop main process).
 *
 * Security invariants:
 * - App Secret and P-256 authorization private key go ONLY into the Windows
 *   PayswapCustodianSvc via `PayswapCustodianBridge.push(secret, slot)` over stdin/pipe.
 * - Fail-closed when the custodian bridge is unavailable: refuses to save and NEVER
 *   writes secrets to disk, config files, logs, or renderer state.
 * - The metadata JSON file (`privy-wallet-config.json`) stores ONLY public/non-secret
 *   fields: `appId`, `walletId`, `walletAddress`, `policyId`, `lastCheckedAt`.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  PAYSWAP_PRIVY_APP_SECRET_SLOT,
  PAYSWAP_PRIVY_AUTH_KEY_SLOT,
  PAYSWAP_PRIVY_CHAIN_ID,
  PAYSWAP_PRIVY_LIVE_WRITES_ENV,
  PAYSWAP_PRIVY_PUBLIC_APP_ID_ENV,
  redactPrivySecrets,
  validatePrivyCredentialsInput,
  type PayswapPrivyConfigStatus,
  type PayswapPrivyErrorCode,
} from "@zcode/shared/payswap";
import {
  createPrivyRestClient,
  type PayswapCustodianBridge,
  type PrivyRestClient,
  type PrivyRestClientOptions,
} from "@zcode/services/node";

interface PrivyWalletMetadataFile {
  readonly schemaVersion: 1;
  readonly appId?: string;
  readonly walletId?: string;
  readonly walletAddress?: string;
  readonly policyId?: string;
  readonly lastCheckedAt?: string;
  readonly accountModel?: "payswap_managed" | "bring_your_own";
  readonly managedEmail?: string;
}

export type PrivySaveAndCheckResult =
  | {
      readonly ok: true;
      readonly walletCount: number;
      readonly message: string;
      readonly status: PayswapPrivyConfigStatus;
    }
  | {
      readonly ok: false;
      readonly code: PayswapPrivyErrorCode;
      readonly message: string;
      readonly status: PayswapPrivyConfigStatus;
    };

export interface PrivyCredentialStore {
  getStatus(): Promise<PayswapPrivyConfigStatus>;
  saveAndCheck(input: {
    readonly appId: string;
    readonly appSecret: string;
    readonly authPrivateKey: string;
  }): Promise<PrivySaveAndCheckResult>;
  clearCredentials(): Promise<PayswapPrivyConfigStatus>;
  createCustodianPrivyClient(): PrivyRestClient | null;
  sendManagedEmailOtp(email: string): Promise<
    | { readonly ok: true; readonly challengeId: string; readonly message: string }
    | { readonly ok: false; readonly code: PayswapPrivyErrorCode; readonly message: string }
  >;
  verifyManagedEmailOtp(input: {
    readonly challengeId: string;
    readonly email: string;
    readonly code: string;
  }): Promise<
    | { readonly ok: true; readonly status: PayswapPrivyConfigStatus; readonly message: string }
    | { readonly ok: false; readonly code: PayswapPrivyErrorCode; readonly message: string; readonly status: PayswapPrivyConfigStatus }
  >;
}

export interface PrivyCredentialStoreOptions {
  readonly configPath: string;
  readonly getCustodianBridge: () => PayswapCustodianBridge | null;
  readonly createPrivyClient?: (options: PrivyRestClientOptions) => Pick<PrivyRestClient, "checkConnection">;
  readonly isLiveWritesEnabled?: () => boolean;
  readonly nowIso?: () => string;
  readonly getManagedPublicAppId?: () => string;
  readonly managedOnboardingClient?: {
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
  };
}

function readMetadata(configPath: string): PrivyWalletMetadataFile {
  if (!existsSync(configPath)) return { schemaVersion: 1 };
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8")) as Partial<PrivyWalletMetadataFile>;
    if (raw.schemaVersion !== 1) return { schemaVersion: 1 };
    return {
      schemaVersion: 1,
      ...(typeof raw.appId === "string" && raw.appId.length > 0 ? { appId: raw.appId } : {}),
      ...(typeof raw.walletId === "string" && raw.walletId.length > 0 ? { walletId: raw.walletId } : {}),
      ...(typeof raw.walletAddress === "string" && raw.walletAddress.length > 0
        ? { walletAddress: raw.walletAddress }
        : {}),
      ...(typeof raw.policyId === "string" && raw.policyId.length > 0 ? { policyId: raw.policyId } : {}),
      ...(typeof raw.lastCheckedAt === "string" && raw.lastCheckedAt.length > 0
        ? { lastCheckedAt: raw.lastCheckedAt }
        : {}),
      ...(raw.accountModel === "payswap_managed" || raw.accountModel === "bring_your_own"
        ? { accountModel: raw.accountModel }
        : {}),
      ...(typeof raw.managedEmail === "string" && raw.managedEmail.length > 0
        ? { managedEmail: raw.managedEmail }
        : {}),
    };
  } catch {
    return { schemaVersion: 1 };
  }
}

function writeMetadata(configPath: string, meta: PrivyWalletMetadataFile): void {
  mkdirSync(dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
  renameSync(tmpPath, configPath);
}

export function createPrivyCredentialStore(
  options: PrivyCredentialStoreOptions,
): PrivyCredentialStore {
  const createClient =
    options.createPrivyClient ?? ((opts) => createPrivyRestClient(opts));
  const isLiveWritesEnabled =
    options.isLiveWritesEnabled ??
    (() => process.env[PAYSWAP_PRIVY_LIVE_WRITES_ENV] === "1");
  const nowIso = options.nowIso ?? (() => new Date().toISOString());
  const getManagedPublicAppId =
    options.getManagedPublicAppId ?? (() => (process.env[PAYSWAP_PRIVY_PUBLIC_APP_ID_ENV] ?? "").trim());

  async function buildStatus(): Promise<PayswapPrivyConfigStatus> {
    const meta = readMetadata(options.configPath);
    const bridge = options.getCustodianBridge();
    let appSecretStored = false;
    let authKeyStored = false;
    const custodianAvailable = bridge !== null;

    if (bridge) {
      const [secDesc, authDesc] = await Promise.all([
        bridge.describe(PAYSWAP_PRIVY_APP_SECRET_SLOT).catch(() => ({ kind: "unavailable" as const, detail: "" })),
        bridge.describe(PAYSWAP_PRIVY_AUTH_KEY_SLOT).catch(() => ({ kind: "unavailable" as const, detail: "" })),
      ]);
      appSecretStored = secDesc.kind === "described";
      authKeyStored = authDesc.kind === "described";
    }

    const managedAppConfigured = getManagedPublicAppId().length > 0;
    const isManagedConnected = meta.accountModel === "payswap_managed" && Boolean(meta.walletAddress);
    const isByoConnected = Boolean(meta.appId && appSecretStored && authKeyStored);
    return Object.freeze({
      configured: isManagedConnected || isByoConnected,
      ...(meta.appId ? { appId: meta.appId } : {}),
      appSecretStored,
      authKeyStored,
      ...(meta.walletId ? { walletId: meta.walletId } : {}),
      ...(meta.walletAddress ? { walletAddress: meta.walletAddress } : {}),
      ...(meta.policyId ? { policyId: meta.policyId } : {}),
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      liveWritesEnabled: isLiveWritesEnabled(),
      custodianAvailable,
      managedAppConfigured,
      ...(meta.accountModel ? { accountModel: meta.accountModel } : isByoConnected ? { accountModel: "bring_your_own" as const } : {}),
      ...(meta.managedEmail ? { managedEmail: meta.managedEmail } : {}),
      ...(meta.lastCheckedAt ? { lastCheckedAt: meta.lastCheckedAt } : {}),
    });
  }

  return {
    getStatus: buildStatus,

    async saveAndCheck(input): Promise<PrivySaveAndCheckResult> {
      const validation = validatePrivyCredentialsInput(input);
      if (!validation.ok) {
        return {
          ok: false,
          code: validation.code ?? "invalid_input",
          message: validation.message ?? "Invalid Privy credentials.",
          status: await buildStatus(),
        };
      }

      const bridge = options.getCustodianBridge();
      if (!bridge) {
        return {
          ok: false,
          code: "custodian_unavailable",
          message:
            "PaySwap's secure key service is not running, so your Privy secrets were not saved. Start the custodian service and try again.",
          status: await buildStatus(),
        };
      }

      const appId = validation.normalizedAppId!;
      const appSecret = input.appSecret.trim();
      const authPrivateKey = input.authPrivateKey.trim();

      // Verify credentials with a read-only Privy API call + local P-256 check BEFORE storing.
      const client = createClient({ appId, appSecret, authPrivateKey });
      const check = await client.checkConnection();
      if (!check.ok) {
        return {
          ok: false,
          code: check.code,
          message: redactPrivySecrets(check.message, [appSecret, authPrivateKey]),
          status: await buildStatus(),
        };
      }

      // Push secrets ONLY to the custodian named pipe (never disk/logs/config).
      try {
        await bridge.push(appSecret, PAYSWAP_PRIVY_APP_SECRET_SLOT);
        try {
          await bridge.push(authPrivateKey, PAYSWAP_PRIVY_AUTH_KEY_SLOT);
        } catch (err) {
          // Roll back first secret if second fails so slots stay consistent.
          await bridge.drop(PAYSWAP_PRIVY_APP_SECRET_SLOT).catch(() => {});
          throw err;
        }
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          code: "custodian_unavailable",
          message: redactPrivySecrets(
            `Could not save secrets to PaySwap's secure key store: ${rawMsg}`,
            [appSecret, authPrivateKey],
          ),
          status: await buildStatus(),
        };
      }

      const existing = readMetadata(options.configPath);
      writeMetadata(options.configPath, {
        schemaVersion: 1,
        accountModel: "bring_your_own",
        appId,
        ...(existing.walletId ? { walletId: existing.walletId } : {}),
        ...(existing.walletAddress ? { walletAddress: existing.walletAddress } : {}),
        ...(existing.policyId ? { policyId: existing.policyId } : {}),
        lastCheckedAt: nowIso(),
      });

      return {
        ok: true,
        walletCount: check.walletCount,
        message: check.message,
        status: await buildStatus(),
      };
    },

    async clearCredentials(): Promise<PayswapPrivyConfigStatus> {
      const bridge = options.getCustodianBridge();
      if (bridge) {
        await bridge.drop(PAYSWAP_PRIVY_APP_SECRET_SLOT).catch(() => {});
        await bridge.drop(PAYSWAP_PRIVY_AUTH_KEY_SLOT).catch(() => {});
      }
      if (existsSync(options.configPath)) {
        rmSync(options.configPath, { force: true });
      }
      return buildStatus();
    },

    createCustodianPrivyClient(): PrivyRestClient | null {
      const meta = readMetadata(options.configPath);
      const bridge = options.getCustodianBridge();
      if (!meta.appId || !bridge || typeof bridge.privyRequest !== "function") {
        return null;
      }
      return createPrivyRestClient({
        appId: meta.appId,
        custodianTransport: {
          privyRequest: (req) => bridge.privyRequest!(req),
          secretSlot: PAYSWAP_PRIVY_APP_SECRET_SLOT,
          authKeySlot: PAYSWAP_PRIVY_AUTH_KEY_SLOT,
        },
      });
    },

    async sendManagedEmailOtp(rawEmail: string) {
      const publicAppId = getManagedPublicAppId();
      if (!publicAppId) {
        return {
          ok: false,
          code: "invalid_input" as const,
          message:
            "PaySwap-run Privy App ID is not configured yet. Ask your operator to set PAYSWAP_PRIVY_PUBLIC_APP_ID, or switch to Link my own Privy app.",
        };
      }
      const email = rawEmail.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return {
          ok: false,
          code: "invalid_input" as const,
          message: "Enter a valid email address to receive your one-time sign-in code.",
        };
      }
      if (!options.managedOnboardingClient) {
        return {
          ok: false,
          code: "network_error" as const,
          message: "Privy email OTP sign-in client is not wired in this build.",
        };
      }
      const res = await options.managedOnboardingClient.sendEmailOtp({ appId: publicAppId, email });
      if (!res.ok) {
        return { ok: false, code: "network_error" as const, message: res.message };
      }
      return {
        ok: true,
        challengeId: res.challengeId,
        message: "We sent a 6-digit code to " + email + ". Enter it below to create or open your wallet.",
      };
    },

    async verifyManagedEmailOtp(input) {
      const publicAppId = getManagedPublicAppId();
      if (!publicAppId) {
        return {
          ok: false,
          code: "invalid_input" as const,
          message: "PaySwap-run Privy App ID is not configured yet.",
          status: await buildStatus(),
        };
      }
      const code = input.code.trim();
      if (!/^[0-9]{6}$/.test(code)) {
        return {
          ok: false,
          code: "invalid_input" as const,
          message: "Enter the 6-digit code from your email.",
          status: await buildStatus(),
        };
      }
      if (!options.managedOnboardingClient) {
        return {
          ok: false,
          code: "network_error" as const,
          message: "Privy email OTP sign-in client is not wired in this build.",
          status: await buildStatus(),
        };
      }
      const res = await options.managedOnboardingClient.verifyEmailOtp({
        appId: publicAppId,
        challengeId: input.challengeId.trim(),
        email: input.email.trim(),
        code,
      });
      if (!res.ok) {
        return {
          ok: false,
          code: "invalid_credentials" as const,
          message: res.message,
          status: await buildStatus(),
        };
      }
      writeMetadata(options.configPath, {
        schemaVersion: 1,
        accountModel: "payswap_managed",
        appId: publicAppId,
        managedEmail: input.email.trim(),
        walletAddress: res.walletAddress,
        ...(res.walletId ? { walletId: res.walletId } : {}),
        lastCheckedAt: nowIso(),
      });
      return {
        ok: true,
        status: await buildStatus(),
        message: "Wallet connected on Base Sepolia (" + res.walletAddress + ").",
      };
    },
  };
}
