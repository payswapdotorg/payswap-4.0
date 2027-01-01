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
}

export interface PrivyCredentialStoreOptions {
  readonly configPath: string;
  readonly getCustodianBridge: () => PayswapCustodianBridge | null;
  readonly createPrivyClient?: (options: PrivyRestClientOptions) => Pick<PrivyRestClient, "checkConnection">;
  readonly isLiveWritesEnabled?: () => boolean;
  readonly nowIso?: () => string;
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

    return Object.freeze({
      configured: Boolean(meta.appId && appSecretStored && authKeyStored),
      ...(meta.appId ? { appId: meta.appId } : {}),
      appSecretStored,
      authKeyStored,
      ...(meta.walletId ? { walletId: meta.walletId } : {}),
      ...(meta.walletAddress ? { walletAddress: meta.walletAddress } : {}),
      ...(meta.policyId ? { policyId: meta.policyId } : {}),
      chainId: PAYSWAP_PRIVY_CHAIN_ID,
      liveWritesEnabled: isLiveWritesEnabled(),
      custodianAvailable,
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
  };
}
