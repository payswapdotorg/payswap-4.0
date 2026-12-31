import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  atomicWritePrivateTextFile,
  backupCorruptFile,
  isPreviewLoginCredentialKey,
  withFileLock,
} from "@zcode/shared/node";
import {
  credentialKeySchema,
  credentialRecordSchema,
  credentialValueSchema,
  formatZodError,
  isCredentialDecryptError,
} from "@zcode/shared";
import {
  createPayswapPspSecureStorageUnavailableError,
  isPayswapPspCredentialKey,
  PAYSWAP_PSP_CREDENTIAL_SECRET_ENV_KEY,
  resolvePayswapPspCredentialStoragePolicy,
} from "@zcode/shared/payswap";
import type { ICredentialService } from "./credential.js";
import {
  createCredentialCipherProvider,
  createCredentialCipherProviderForSecret,
  type CredentialCipherProvider,
} from "./providers/credentialCipherProvider.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { getAppConfigDir } from "../paths.js";

/**
 * 凭据存储路径
 *
 * 当前持久化格式仍是 JSON，但 value 会在写入前加密，读取时自动解密。
 * 后续可切换到 Electron safeStorage（钥匙串）托管密钥，
 * 届时 host process 需要向 main 进程请求 encrypt/decrypt。
 */
const logger = createServiceLogger("credentialService");

export const ZCODE_CREDENTIAL_STORE_VARIANT_ENV = "ZCODE_CREDENTIAL_STORE_VARIANT" as const;
export const DEFAULT_CREDENTIAL_FILE_NAME = "credentials.json" as const;
export const PREVIEW_CREDENTIAL_FILE_NAME = "credentials-preview.json" as const;

export function resolveCredentialFileName(
  env: NodeJS.ProcessEnv = process.env,
): typeof DEFAULT_CREDENTIAL_FILE_NAME | typeof PREVIEW_CREDENTIAL_FILE_NAME {
  const variant = env[ZCODE_CREDENTIAL_STORE_VARIANT_ENV]?.trim().toLowerCase();
  return variant === "preview" ? PREVIEW_CREDENTIAL_FILE_NAME : DEFAULT_CREDENTIAL_FILE_NAME;
}

function getCredentialsDir() {
  return getAppConfigDir();
}

function getCredentialsFile(env: NodeJS.ProcessEnv = process.env) {
  return join(getCredentialsDir(), resolveCredentialFileName(env));
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

async function readAll(credentialsFile = getCredentialsFile()): Promise<Record<string, string>> {
  let raw: string;
  try {
    raw = await readFile(credentialsFile, "utf-8");
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return {};
    }
    throw new Error(`Unable to read ZCode credentials: ${credentialsFile}`, { cause: error });
  }

  try {
    const rawValue = JSON.parse(raw);
    const result = credentialRecordSchema.safeParse(rawValue);
    if (!result.success) {
      throw new Error(formatZodError(result.error));
    }
    return result.data;
  } catch (error) {
    // 把损坏 JSON/schema 当成空 store 后继续 save 会清空其他 OAuth 与登录凭据。
    // 保留损坏文件证据并向上传递错误，禁止自动覆盖。
    const backupPath = await backupCorruptFile(credentialsFile).catch(() => undefined);
    // 服务层日志必须统一经过分级 logger，确保生产环境的损坏凭据告警
    // 进入相同的落盘/采集策略，同时不记录凭据内容。
    logger.warn(undefined, "read failed; refusing to overwrite corrupt credential store", {
      backupPath,
      credentialsFile,
    });
    throw new Error(`ZCode credentials are corrupt: ${credentialsFile}`, { cause: error });
  }
}

async function writeAll(credentialsFile: string, data: Record<string, string>): Promise<void> {
  // 凭据路径之前在模块加载时就绑定到 homedir()，
  // Windows 测试里即使切换 HOME 也会继续写真实用户目录，导致隔离失效。
  await atomicWritePrivateTextFile(credentialsFile, `${JSON.stringify(data, null, 2)}\n`);
}

interface CredentialServiceDependencies {
  cipherProvider?: CredentialCipherProvider;
  /**
   * Gate E2（addendum §5.2）：PSP（`payswap:psp:*`）键的专用加密通道。解析顺序：
   * 1. 显式注入（本字段）—— 最高优先级（测试/装配通道）；
   * 2. env `ZCODE_PAYSWAP_PSP_KEY`（desktop 行 —— main 的 safeStorage 键仓解包后
   *    经 hostProcessLocalEnv 交付的随机键）；
   * 3. env `ZCODE_CREDENTIAL_SECRET` 在位 → 默认通道（server 行 —— secret 派生）；
   * 4. 否则 fail-closed typed 拒绝（确定性 fallback 派生键对 PSP 键永不可用）。
   * 非 PSP 键恒不受本字段影响（preservation：上游行为零变更）。
   */
  pspCipherProvider?: CredentialCipherProvider;
  /** 环境注入点（测试确定性；缺省 process.env —— 与 cipher provider 的既有语义同源）。 */
  env?: NodeJS.ProcessEnv;
  /** Host 私有的持久化成功通知；不进入 Renderer/RPC 凭据接口。 */
  onDidMutate?: (event: { operation: "save" | "delete"; key: string }) => void;
}

/** Host 私有缓存恢复能力，不进入 Renderer 的 ICredentialService 契约。 */
export interface LocalCredentialService extends ICredentialService {
  recoverUnreadable(key: string, assertCurrent: () => void): Promise<string | null>;
  save(key: string, value: string, assertCurrent?: () => void): Promise<void>;
  delete(key: string, assertCurrent?: () => void): Promise<void>;
}

export function createCredentialService(
  dependencies: CredentialServiceDependencies = {},
): LocalCredentialService {
  const env = dependencies.env ?? process.env;
  const resolveCredentialsFile = (key: string) =>
    isPreviewLoginCredentialKey(key)
      ? getCredentialsFile(dependencies.env)
      : join(getCredentialsDir(), DEFAULT_CREDENTIAL_FILE_NAME);
  const cipherProvider = dependencies.cipherProvider ?? createCredentialCipherProvider({ env });
  const pspKeyMaterial = env[PAYSWAP_PSP_CREDENTIAL_SECRET_ENV_KEY]?.trim();
  const pspCipherProvider =
    dependencies.pspCipherProvider ??
    (pspKeyMaterial ? createCredentialCipherProviderForSecret(pspKeyMaterial) : undefined);
  const credentialSecretConfigured = Boolean(env.ZCODE_CREDENTIAL_SECRET?.trim());

  /**
   * 键级 cipher 解析（Gate E2 §5.2 决策表的 services 侧投影）：
   * - 非 PSP 键 → 默认通道（上游行为零变更）。
   * - PSP 键 → safeStorage 键通道（显式注入或 env 交付）优先；否则仅在
   *   `ZCODE_CREDENTIAL_SECRET` 在位且默认通道未被调用方替换时走默认通道
   *   （server 行 —— 被注入的任意 cipherProvider 无法证明是 secret 派生，
   *   fail-closed 拒绝）；否则 typed 拒绝 —— 确定性 fallback 派生键对
   *   `payswap:psp:*` 键永不可用。
   * 拒绝在触盘之前抛出（save 不产生任何记录；load/recover 不读密文）。
   */
  function resolveCipherFor(validatedKey: string): CredentialCipherProvider {
    if (!isPayswapPspCredentialKey(validatedKey)) {
      return cipherProvider;
    }
    if (pspCipherProvider) {
      return pspCipherProvider;
    }
    if (
      resolvePayswapPspCredentialStoragePolicy({
        safeStorageKeyConfigured: false,
        credentialSecretConfigured,
      }) === "secret" &&
      !dependencies.cipherProvider
    ) {
      return cipherProvider;
    }
    throw createPayswapPspSecureStorageUnavailableError();
  }

  return {
    async recoverUnreadable(key, assertCurrent) {
      const validatedKey = credentialKeySchema.parse(key);
      const pspCipher = resolveCipherFor(validatedKey);
      const credentialsFile = resolveCredentialsFile(validatedKey);
      let deleted = false;
      const value = await withFileLock(credentialsFile, async () => {
        assertCurrent();
        const creds = await readAll(credentialsFile);
        assertCurrent();
        const rawValue = creds[validatedKey];
        if (rawValue === undefined) return null;
        try {
          return pspCipher.decrypt(rawValue);
        } catch (error) {
          if (!isCredentialDecryptError(error)) throw error;
        }
        // 缓存复核与删除必须共用跨进程锁；分别 load/delete 会误删另一窗口已修复的记录。
        // 此处仅处理调用方明确标记的派生缓存，不能因缓存损坏清理有效 OAuth 登录。
        assertCurrent();
        delete creds[validatedKey];
        await writeAll(credentialsFile, creds);
        deleted = true;
        return null;
      });
      if (deleted) dependencies.onDidMutate?.({ operation: "delete", key: validatedKey });
      return value;
    },

    async load(key: string): Promise<string | null> {
      const validatedKey = credentialKeySchema.parse(key);
      const cipher = resolveCipherFor(validatedKey);
      const creds = await readAll(resolveCredentialsFile(validatedKey));
      const rawValue = creds[validatedKey];
      if (rawValue === undefined) {
        return null;
      }

      return cipher.decrypt(rawValue);
    },

    async save(key: string, value: string, assertCurrent?: () => void): Promise<void> {
      const validatedKey = credentialKeySchema.parse(key);
      const validatedValue = credentialValueSchema.parse(value);
      const cipher = resolveCipherFor(validatedKey);
      const encryptedValue = cipher.encrypt(validatedValue);
      const credentialsFile = resolveCredentialsFile(validatedKey);
      // desktop host 与 CLI adapter 是独立进程，进程内排队不能阻止 whole-file
      // read-modify-write 丢更新；共享目录锁必须覆盖读取、变更和原子替换全过程。
      await withFileLock(credentialsFile, async () => {
        const creds = await readAll(credentialsFile);
        // 请求可能在等待文件锁时失效，不能只依赖调用方进入 IO 前的代次检查。
        assertCurrent?.();
        creds[validatedKey] = encryptedValue;
        await writeAll(credentialsFile, creds);
      });
      dependencies.onDidMutate?.({ operation: "save", key: validatedKey });
    },

    async delete(key: string, assertCurrent?: () => void): Promise<void> {
      const validatedKey = credentialKeySchema.parse(key);
      const credentialsFile = resolveCredentialsFile(validatedKey);
      await withFileLock(credentialsFile, async () => {
        const creds = await readAll(credentialsFile);
        assertCurrent?.();
        delete creds[validatedKey];
        await writeAll(credentialsFile, creds);
      });
      dependencies.onDidMutate?.({ operation: "delete", key: validatedKey });
    },
  };
}
