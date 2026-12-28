/**
 * PaySwap P2.2 —— operator-supplied-secret 连接流（Stripe / Paystack）的独立模块
 * （2026-12-28 从 accountService 抽出 —— 架构 max-file-lines 上限内保持单一职责，
 * 与 P3 的 clientCredentialsConnect.ts 同款抽出；逻辑逐字不变，账户服务电池钉住行为）。
 *
 * 法则（与 accountService 文件头的连接流纪律逐字同源）：
 * - 恰一种秘密；模式 = key 前缀推导（operator-declared 模式并存时必须一致 —— 不猜、
 *   不静默）；
 * - 拒绝先于记录：凭据 store 的 fail-closed typed 错误映射为 typed 拒绝（code 逐字复用
 *   Gate E2 常量），未触任何 store；
 * - 补偿：记录写失败 → 尽力删除已存秘密（不留无记录的孤儿 PSP 密文），原错误上抛。
 */

import {
  derivePayswapSecretKeyMode,
  isPayswapCustodianUnavailableError,
  isPayswapPspSecureStorageUnavailableError,
  payswapConnectionRecordSchema,
  payswapPspSecretCredentialKey,
  PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE,
  PAYSWAP_ACCOUNT_SECURE_STORAGE_REFUSAL_CODE,
  projectPayswapConnectionStatus,
  type PayswapAccountRefusal,
  type PayswapConnectResult,
  type PayswapConnectionRecord,
  type PayswapOperatorSecretAuthSpec,
} from "@zcode/shared/payswap";
import type { PayswapConnectionRecordStore } from "./connectionRecordStore.js";

/**
 * 结构化端口面（与 accountService 的 PayswapAccountCredentialPort 结构兼容 —— 刻意
 * 本模块内最小声明，避免模块环：accountService → 本模块 → accountService）。
 */
interface OperatorSecretCredentialPort {
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface PayswapOperatorSecretConnectDependencies {
  readonly credentialPort: OperatorSecretCredentialPort;
  readonly connectionStore: PayswapConnectionRecordStore;
  readonly now: () => string;
  readonly mintConnectionId: () => string;
}

export interface PayswapOperatorSecretConnectInput {
  readonly operatorSecret: string;
  readonly mode?: "test" | "live";
  readonly displayName?: string;
}

export type PayswapOperatorSecretConnect = (
  spec: PayswapOperatorSecretAuthSpec,
  input: PayswapOperatorSecretConnectInput,
) => Promise<PayswapConnectResult>;

function refused(code: PayswapAccountRefusal["code"], message: string): {
  kind: "refused";
  refusal: PayswapAccountRefusal;
} {
  return { kind: "refused", refusal: { code, message } };
}

function defaultDisplayName(providerId: string, mode: "test" | "live"): string {
  return `${providerId} (${mode})`;
}

export function createPayswapOperatorSecretConnect(
  dependencies: PayswapOperatorSecretConnectDependencies,
): PayswapOperatorSecretConnect {
  const { credentialPort, connectionStore, now, mintConnectionId } = dependencies;
  return async (spec, input) => {
    const secret = input.operatorSecret.trim();
    if (!secret || !spec.acquisition.formatCheck.test(secret)) {
      return refused(
        "validation_failed",
        `The supplied secret does not match the expected ${spec.providerId} key format.`,
      );
    }
    const mode = derivePayswapSecretKeyMode(secret, spec);
    if (mode === null) {
      // 皮带扣：formatCheck 通过但无模式前缀（规格自相矛盾时 fail-closed，不猜）。
      return refused(
        "validation_failed",
        `The supplied ${spec.providerId} key does not carry a recognizable test/live prefix.`,
      );
    }
    // P3：operator-declared 模式与 key-prefix 推导并存时必须一致（不猜、不静默）。
    if (input.mode !== undefined && input.mode !== mode) {
      return refused(
        "validation_failed",
        `The declared '${input.mode}' mode does not match the ${spec.providerId} key's prefix-derived mode ('${mode}'); connect without the declared mode or use the matching environment's key.`,
      );
    }
    const connectionId = mintConnectionId();
    // P2 的 operator-supplied-secret 流恰好一种秘密。规格未声明任何
    // 秘密种类 = 注册表配置缺陷 → fail-closed 拒绝（不猜）。
    const secretKind = spec.secretKinds[0];
    if (secretKind === undefined) {
      return refused(
        "unsupported_provider",
        `The ${spec.providerId} contract declares no secret kinds; refusing to connect.`,
      );
    }
    const storageKey = payswapPspSecretCredentialKey(spec.providerId, connectionId, secretKind);
    let record: PayswapConnectionRecord;
    try {
      record = payswapConnectionRecordSchema.parse({
        connectionId,
        providerId: spec.providerId,
        mode,
        displayName: input.displayName?.trim() || defaultDisplayName(spec.providerId, mode),
        status: "connected",
        secretKinds: [secretKind],
        createdAt: now(),
        updatedAt: now(),
      });
    } catch (error) {
      // 记录构造失败 = 显示名越界等调用方输入问题 → typed 拒绝（未触任何 store）。
      return refused(
        "validation_failed",
        `The connection metadata is invalid: ${(error as Error).message}`,
      );
    }
    // 拒绝先于记录：凭据 store 的 fail-closed typed 错误映射为账户服务 refusal
    // （code 逐字复用 Gate E2 常量 —— 连接 UI 按 code 分流，永不匹配 message）。
    try {
      await credentialPort.save(storageKey, secret);
    } catch (error) {
      if (isPayswapPspSecureStorageUnavailableError(error)) {
        return refused(PAYSWAP_ACCOUNT_SECURE_STORAGE_REFUSAL_CODE, error.message);
      }
      // ADR-P2-3 fail-closed：custodian-required 的托管缺席/拒绝 = typed 拒绝
      //（绝不静默回退 legacy 存储 —— 拒绝先于记录，未触任何 store）。
      if (isPayswapCustodianUnavailableError(error)) {
        return refused(PAYSWAP_ACCOUNT_CUSTODIAN_UNAVAILABLE_CODE, error.message);
      }
      throw error;
    }
    // 补偿：记录写失败 → 尽力删除已存秘密（不留无记录的孤儿 PSP 密文），原错误上抛。
    try {
      await connectionStore.upsert(record);
    } catch (error) {
      await credentialPort.delete(storageKey).catch(() => undefined);
      throw error;
    }
    return { kind: "connected", connection: projectPayswapConnectionStatus(record) };
  };
}
