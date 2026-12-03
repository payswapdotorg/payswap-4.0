/**
 * P6 wave V2 —— MPP EVM Payment Channel v1 session voucher EIP-712 验签器
 *（采纳的审计依赖 `@noble/curves/secp256k1` + `@noble/hashes/sha3`）。
 *
 * 法则（normative）：
 * 1. **权威机制**：按已钉住的 MPP EVM session 规范：
 *    EIP-712 域 `EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)`
 *    （name = `"EVM Payment Channel"`, version = `"1"`, chainId / escrowContract 来自
 *    已签发 challenge 的规范 JCS request）+ 结构
 *    `Voucher(bytes32 channelId,uint128 cumulativeAmount)` → secp256k1 ecrecover +
 *    低 s 检查（防 ECDSA 延展）→ 恢复地址必须与宿主信任上下文中登记的
 *    `authorizedSigner` 一致（大小写无关）。
 * 2. **未登记通道 fail-closed**：宿主未登记该 `(chainId, escrowContract, channelId)`
 *    → `unable-to-verify / rail_verifier_not_provisioned`（不燃烧 challenge）。
 * 3. **签名无效不燃烧 challenge**：错签名者 / 改金额 / 高 s / 畸形签名 →
 *    `invalid / signature_invalid`。
 */

import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import type { PayswapMppEvmChannelTrustAnchor } from "@zcode/shared/payswap";

/** secp256k1 曲线阶的一半（EIP-2 低 s 上界 —— 拒绝高 s 延展签名）。 */
const SECP256K1_HALF_N =
  0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

export type PayswapMppEvmVoucherVerificationOutcome =
  | {
      readonly kind: "verified";
      readonly signerAddress: string;
      readonly channelId: string;
      /** 签名 voucher 携带的累计金额（wave V3 —— 认证材料快照给证据记录）。 */
      readonly cumulativeAmount: string;
    }
  | {
      readonly kind: "invalid";
      readonly reasonCode: "signature_invalid" | "payload_malformed";
      readonly detail: string;
    }
  | {
      readonly kind: "unable-to-verify";
      readonly reasonCode: "rail_verifier_not_provisioned";
      readonly detail: string;
    };

function abiWord(value: Uint8Array | bigint): Uint8Array {
  const word = new Uint8Array(32);
  const bytes =
    value instanceof Uint8Array
      ? value
      : ((): Uint8Array => {
          let v = value;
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

/** MPP EVM Payment Channel v1 EIP-712 凭证摘要。 */
export function mppEvmSessionVoucherDigest(input: {
  readonly chainId: number;
  readonly escrowContract: string;
  readonly channelId: string;
  readonly cumulativeAmount: string;
}): Uint8Array {
  const domainTypeHash = keccakUtf8(
    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)",
  );
  const domainSeparator = keccak_256(
    concat(
      domainTypeHash,
      keccakUtf8("EVM Payment Channel"),
      keccakUtf8("1"),
      abiWord(BigInt(input.chainId)),
      abiWord(hexToBytes(input.escrowContract)),
    ),
  );
  const voucherTypeHash = keccakUtf8(
    "Voucher(bytes32 channelId,uint128 cumulativeAmount)",
  );
  const structHash = keccak_256(
    concat(
      voucherTypeHash,
      hexToBytes(input.channelId),
      abiWord(BigInt(input.cumulativeAmount)),
    ),
  );
  return keccak_256(concat(new Uint8Array([0x19, 0x01]), domainSeparator, structHash));
}

export function verifyPayswapMppEvmSessionVoucher(input: {
  readonly requestB64Url: string;
  readonly credentialPayload: unknown;
  readonly evmChannels: readonly PayswapMppEvmChannelTrustAnchor[];
}): PayswapMppEvmVoucherVerificationOutcome {
  if (input.evmChannels.length === 0) {
    return {
      kind: "unable-to-verify",
      reasonCode: "rail_verifier_not_provisioned",
      detail: "No MPP EVM session channel trust anchors are provisioned in the host trust context.",
    };
  }
  let requestObj: Record<string, unknown>;
  try {
    requestObj = JSON.parse(Buffer.from(input.requestB64Url, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return {
      kind: "invalid",
      reasonCode: "payload_malformed",
      detail: "MPP EVM session challenge request could not be decoded as JSON.",
    };
  }
  const methodDetails = requestObj.methodDetails as
    | { chainId?: unknown; escrowContract?: unknown }
    | undefined;
  if (
    typeof methodDetails?.chainId !== "number" ||
    typeof methodDetails.escrowContract !== "string"
  ) {
    return {
      kind: "invalid",
      reasonCode: "payload_malformed",
      detail: "MPP EVM session request lacks numeric chainId or escrowContract.",
    };
  }
  if (typeof input.credentialPayload !== "object" || input.credentialPayload === null) {
    return {
      kind: "invalid",
      reasonCode: "payload_malformed",
      detail: "MPP EVM session credential payload must be an object.",
    };
  }
  const payload = input.credentialPayload as {
    action?: unknown;
    channelId?: unknown;
    cumulativeAmount?: unknown;
    signature?: unknown;
  };
  if (
    (payload.action !== "voucher" && payload.action !== "close") ||
    typeof payload.channelId !== "string" ||
    !/^0x[0-9a-fA-F]{64}$/.test(payload.channelId) ||
    typeof payload.cumulativeAmount !== "string" ||
    !/^\d+$/.test(payload.cumulativeAmount) ||
    typeof payload.signature !== "string"
  ) {
    return {
      kind: "unable-to-verify",
      reasonCode: "rail_verifier_not_provisioned",
      detail: `MPP EVM session action '${String(payload.action)}' or channelId shape is outside the verified voucher/close subset.`,
    };
  }
  const voucherChannelId: string = payload.channelId;
  const voucherCumulativeAmount: string = payload.cumulativeAmount;
  const voucherSignature: string = payload.signature;
  const escrowContract: string = methodDetails.escrowContract;
  const chainId: number = methodDetails.chainId;

  const anchor = input.evmChannels.find(
    (ch) =>
      ch.chainId === chainId &&
      ch.escrowContract.toLowerCase() === escrowContract.toLowerCase() &&
      ch.channelId.toLowerCase() === voucherChannelId.toLowerCase(),
  );
  if (anchor === undefined) {
    return {
      kind: "unable-to-verify",
      reasonCode: "rail_verifier_not_provisioned",
      detail: `MPP EVM session channel '${payload.channelId}' on chain ${methodDetails.chainId} is not provisioned in the host trust context.`,
    };
  }

  if (!/^0x[0-9a-fA-F]{130}$/.test(voucherSignature)) {
    return {
      kind: "invalid",
      reasonCode: "signature_invalid",
      detail: "MPP EVM voucher signature must be 65 bytes (0x + 130 hex).",
    };
  }
  const body = voucherSignature.slice(2);
  const rHex = body.slice(0, 64);
  const sHex = body.slice(64, 128);
  const sVal = BigInt("0x" + sHex);
  if (sVal === 0n || sVal > SECP256K1_HALF_N) {
    return {
      kind: "invalid",
      reasonCode: "signature_invalid",
      detail: "MPP EVM voucher signature fails low-s malleability check (EIP-2).",
    };
  }
  let vRaw = Number.parseInt(body.slice(128, 130), 16);
  if (vRaw > 26) vRaw -= 27;
  if (vRaw !== 0 && vRaw !== 1) {
    return {
      kind: "invalid",
      reasonCode: "signature_invalid",
      detail: "MPP EVM voucher signature carries invalid recovery id v.",
    };
  }

  const digest = mppEvmSessionVoucherDigest({
    chainId,
    escrowContract,
    channelId: voucherChannelId,
    cumulativeAmount: voucherCumulativeAmount,
  });
  try {
    const sig = secp256k1.Signature.fromHex(rHex + sHex);
    const recovered = sig.addRecoveryBit(vRaw).recoverPublicKey(digest);
    const uncompressed = recovered.toRawBytes(false);
    const recoveredAddress =
      "0x" + Buffer.from(keccak_256(uncompressed.slice(1))).toString("hex").slice(24);
    if (recoveredAddress !== anchor.authorizedSigner.toLowerCase()) {
      return {
        kind: "invalid",
        reasonCode: "signature_invalid",
        detail: `Recovered voucher signer ${recoveredAddress} does not match provisioned channel signer ${anchor.authorizedSigner.toLowerCase()}.`,
      };
    }
    return {
      kind: "verified",
      signerAddress: recoveredAddress,
      channelId: voucherChannelId.toLowerCase(),
      cumulativeAmount: voucherCumulativeAmount,
    };
  } catch {
    return {
      kind: "invalid",
      reasonCode: "signature_invalid",
      detail: "MPP EVM voucher secp256k1 signature recovery failed.",
    };
  }
}
