/**
 * P6 wave V1 —— x402 exact/EVM eip3009 付款授权的密码学验证（facilitator
 * /verify 逻辑的宿主半：pinned 分册「Verify the signature is valid and
 * recovers to the authorization.from address」）。
 *
 * 法则（normative）：
 * 1. **权威机制**：EIP-712 (`EIP712Domain(string name,string version,uint256
 *    chainId,address verifyingContract)`) 域分隔符 + EIP-3009
 *    `TransferWithAuthorization(address from,address to,uint256 value,uint256
 *    validAfter,uint256 validBefore,bytes32 nonce)` 结构哈希 → secp256k1
 *    ecrecover → 恢复地址必须与 `authorization.from` 一致（大小写无关）。
 *    使用已采纳的审计依赖 `@noble/curves`（secp256k1）与 `@noble/hashes`
 *    （keccak_256）—— 不发明替代验证算法。
 * 2. **窗口先于签名**：validAfter ≤ now < validBefore（宿主时钟秒）；窗口外
 *    的授权答 stale / expired —— 不烧重放 nonce，也不做签名恢复。
 * 3. **签名形态**：65-byte（0x + 130 hex）= r‖s‖v；v ∈ {0,1} ∪ {27,28}；
 *    形态外的输入 = invalid（payload 形态已由适配器 schema 挡过 —— 本层防御
 *    的是直接构造的调用）。
 * 4. **无权威外溢**：纯验证函数 —— 不消费、不签发、不触 provider。
 */

import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import type {
  PayswapX402ExactEvmAuthorization,
  PayswapX402SupportedRequirements,
} from "@zcode/shared/payswap";

export type PayswapX402Eip3009VerificationOutcome =
  | { readonly kind: "verified"; readonly payerAddress: string }
  | {
      readonly kind: "expired";
      readonly reasonCode: "authorization_window_expired";
      readonly detail: string;
    }
  | {
      readonly kind: "stale";
      readonly reasonCode: "authorization_window_not_started";
      readonly detail: string;
    }
  | {
      readonly kind: "invalid";
      readonly reasonCode: "signature_invalid";
      readonly detail: string;
    };

/** 32 字节右对齐 ABI word（静态类型编码 —— EIP-712 全静态字段）。 */
function abiWord(value: Uint8Array | bigint): Uint8Array {
  const word = new Uint8Array(32);
  const bytes =
    value instanceof Uint8Array
      ? value
      : ((): Uint8Array => {
          let v = value as bigint;
          const out: number[] = [];
          while (v > 0n) {
            out.unshift(Number(v % 256n));
            v /= 256n;
          }
          return new Uint8Array(out.length > 0 ? out : [0]);
        })();
  word.set(bytes, 32 - bytes.length);
  return word;
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function keccakUtf8(text: string): Uint8Array {
  return keccak_256(new TextEncoder().encode(text));
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** EIP-712 域分隔符（name/version 来自 accepted.extra —— 宿主广告过的 requirements）。 */
export function x402Eip712DomainSeparator(accepted: PayswapX402SupportedRequirements): Uint8Array {
  const domainTypeHash = keccakUtf8(
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
  );
  const chainId = BigInt(accepted.network.slice("eip155:".length));
  return keccak_256(
    concat(
      domainTypeHash,
      keccakUtf8(accepted.extra.name),
      keccakUtf8(accepted.extra.version),
      abiWord(chainId),
      abiWord(hexToBytes(accepted.asset)),
    ),
  );
}

/** EIP-3009 TransferWithAuthorization 结构哈希。 */
export function x402Eip3009StructHash(
  authorization: PayswapX402ExactEvmAuthorization,
): Uint8Array {
  const typeHash = keccakUtf8(
    "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)",
  );
  return keccak_256(
    concat(
      typeHash,
      abiWord(hexToBytes(authorization.from)),
      abiWord(hexToBytes(authorization.to)),
      abiWord(BigInt(authorization.value)),
      abiWord(BigInt(authorization.validAfter)),
      abiWord(BigInt(authorization.validBefore)),
      hexToBytes(authorization.nonce),
    ),
  );
}

/** EIP-191 0x19 0x01 前缀的最终签名摘要。 */
export function x402Eip712Digest(
  accepted: PayswapX402SupportedRequirements,
  authorization: PayswapX402ExactEvmAuthorization,
): Uint8Array {
  return keccak_256(
    concat(
      new Uint8Array([0x19, 0x01]),
      x402Eip712DomainSeparator(accepted),
      x402Eip3009StructHash(authorization),
    ),
  );
}

/** 恢复地址（EIP-55 大小写无关比较由调用方完成 —— 这里返回小写 hex）。 */
function recoverAddress(digest: Uint8Array, signatureHex: string): string | null {
  const body = signatureHex.slice(2);
  const rHex = body.slice(0, 64);
  const sHex = body.slice(64, 128);
  let vRaw = Number.parseInt(body.slice(128, 130), 16);
  if (!Number.isFinite(vRaw)) return null;
  if (vRaw > 26) vRaw -= 27;
  if (vRaw !== 0 && vRaw !== 1) return null;
  try {
    const signature = secp256k1.Signature.fromHex(rHex + sHex);
    const recovered = signature.addRecoveryBit(vRaw).recoverPublicKey(digest);
    if (recovered === undefined) return null;
    const uncompressed = recovered.toRawBytes(false);
    // address = keccak256(pubkey[1:])[12:] —— 与 wire 同形（0x 前缀小写 hex）。
    return "0x" + Buffer.from(keccak_256(uncompressed.slice(1))).toString("hex").slice(24);
  } catch {
    return null;
  }
}

/**
 * 完整验证：窗口（宿主时钟秒）→ EIP-712 ecrecover → from 地址比对。
 * 窗口外的授权在签名恢复之前作答 —— 不泄露、不消耗任何状态。
 */
export function verifyPayswapX402Eip3009Authorization(input: {
  readonly accepted: PayswapX402SupportedRequirements;
  readonly authorization: PayswapX402ExactEvmAuthorization;
  /** 65-byte 签名（0x + 130 hex）。 */
  readonly signatureHex: string;
  readonly now: Date;
}): PayswapX402Eip3009VerificationOutcome {
  const { accepted, authorization, signatureHex, now } = input;
  const nowSeconds = BigInt(Math.floor(now.getTime() / 1000));
  const validAfter = BigInt(authorization.validAfter);
  const validBefore = BigInt(authorization.validBefore);
  if (nowSeconds >= validBefore) {
    return {
      kind: "expired",
      reasonCode: "authorization_window_expired",
      detail: `authorization window closed at ${authorization.validBefore} (host clock ${nowSeconds})`,
    };
  }
  if (nowSeconds < validAfter) {
    return {
      kind: "stale",
      reasonCode: "authorization_window_not_started",
      detail: `authorization window starts at ${authorization.validAfter} (host clock ${nowSeconds})`,
    };
  }
  if (!/^0x[0-9a-fA-F]{130}$/.test(signatureHex)) {
    return {
      kind: "invalid",
      reasonCode: "signature_invalid",
      detail: "signature is not a 65-byte (0x + 130 hex) secp256k1 signature",
    };
  }
  const digest = x402Eip712Digest(accepted, authorization);
  const recovered = recoverAddress(digest, signatureHex);
  if (recovered === null || recovered !== authorization.from.toLowerCase()) {
    return {
      kind: "invalid",
      reasonCode: "signature_invalid",
      detail:
        recovered === null
          ? "signature recovery failed (malformed r/s/v or point not on curve)"
          : `recovered signer ${recovered} does not match authorization.from ${authorization.from.toLowerCase()}`,
    };
  }
  return { kind: "verified", payerAddress: authorization.from.toLowerCase() };
}
