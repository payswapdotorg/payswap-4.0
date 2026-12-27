/**
 * PaySwap P8.3 — provider 身份法则：内置三家封闭不变 + 命名空间扩展身份不可信直至解析。
 *
 * 规范全文 = docs/payswap/p9/provider-admission.md「Frozen identity law」；
 * 立法 = 本模块 CONTRACT.md「P8.3 —— provider 身份法则」。违反下列法则即实现缺陷。
 *
 * 1. **内置封闭不变**：`PAYSWAP_PSP_PROVIDERS`（stripe / paypal / paystack）恒为三项；
 *    历史读者与既有 ledger 字节不变。
 * 2. **命名空间 id**：`<publisher>.<name>` —— provider definition 的 `providerId` 文法
 *    （`isPayswapDefinitionProviderId`，无第二份文法），且发布者在保留族外。除此之外没有
 *    别的 provider id。
 * 3. **不可信直至解析**：本模块只判形状。命名空间 id 在 wire / 提案 / 规划 / 连接记录里只是
 *    「待解析的请求」；可用性只来自当前已签名 release policy 把它解析到唯一已批准 release
 *    （`PayswapExtensionReleaseRef` 是那条绑定的形状，其裁决在 release policy 面）。永不按
 *    前缀 / 名字 / 子串猜 PSP。
 * 4. **纯函数**：不读存储、不触网络、不依赖时钟；对任何输入不抛。
 */

import { PAYSWAP_PSP_PROVIDERS, type PayswapPspProvider } from "./operation-ids.js";
import {
  isPayswapDefinitionProviderId,
  isPayswapDefinitionVersion,
  isPayswapReservedPublisher,
} from "./provider-definition.js";

export const PAYSWAP_PROVIDER_IDENTITY_KINDS = ["core", "extension"] as const;
export type PayswapProviderIdentityKind = (typeof PAYSWAP_PROVIDER_IDENTITY_KINDS)[number];

/** 命名空间 provider id：含点的字符串。模板字面量类型让它与无点的内置 id 在类型层可区分。 */
export type PayswapExtensionProviderId = `${string}.${string}`;
export type PayswapProviderId = PayswapPspProvider | PayswapExtensionProviderId;

export type PayswapProviderIdentity =
  | { readonly kind: "core"; readonly providerId: PayswapPspProvider }
  | {
      readonly kind: "extension";
      readonly providerId: PayswapExtensionProviderId;
      readonly publisher: string;
      readonly name: string;
    };

/** 唯一的 provider id 判定点：内置三家，或命名空间 id；其余一律 null。 */
export function parsePayswapProviderId(value: unknown): PayswapProviderIdentity | null {
  if (typeof value !== "string") return null;
  if ((PAYSWAP_PSP_PROVIDERS as readonly string[]).includes(value)) {
    return Object.freeze({ kind: "core", providerId: value as PayswapPspProvider });
  }
  if (!isPayswapDefinitionProviderId(value)) return null;
  const dot = value.indexOf(".");
  const publisher = value.slice(0, dot);
  if (isPayswapReservedPublisher(publisher)) return null;
  return Object.freeze({
    kind: "extension",
    providerId: value as PayswapExtensionProviderId,
    publisher,
    name: value.slice(dot + 1),
  });
}

export function isPayswapProviderId(value: unknown): value is PayswapProviderId {
  return parsePayswapProviderId(value) !== null;
}

export function isPayswapExtensionProviderId(value: unknown): value is PayswapExtensionProviderId {
  return parsePayswapProviderId(value)?.kind === "extension";
}

/**
 * 已批准 release 的绑定 —— 命名空间 adapter 必须携带，且与之同 id。这里只判形状；
 * 「它是否真是当前已批准的 release」由 release policy 面裁决。
 */
export interface PayswapExtensionReleaseRef {
  readonly providerId: PayswapExtensionProviderId;
  /** definition 的 `version`。 */
  readonly version: string;
  /** 已解析 definition 字节的 SHA-256（64 位小写十六进制）。 */
  readonly definitionDigest: string;
  /** 解析它的 release policy 的修订号（正整数）。 */
  readonly policyRevision: number;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function parsePayswapExtensionReleaseRef(value: unknown): PayswapExtensionReleaseRef | null {
  if (typeof value !== "object" || value === null) return null;
  const { providerId, version, definitionDigest, policyRevision } = value as Record<string, unknown>;
  if (
    !isPayswapExtensionProviderId(providerId) ||
    typeof version !== "string" ||
    !isPayswapDefinitionVersion(version) ||
    typeof definitionDigest !== "string" ||
    !SHA256_HEX.test(definitionDigest) ||
    typeof policyRevision !== "number" ||
    !Number.isSafeInteger(policyRevision) ||
    policyRevision < 1
  ) {
    return null;
  }
  return Object.freeze({ providerId, version, definitionDigest, policyRevision });
}
