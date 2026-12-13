/**
 * PaySwap P8 wave J GAP-1 —— 写能力证据端口的 provider 中性类型面（与读回端口
 * `PayswapAccountReadBackPort` 同一输入面：秘密只经参数入）。
 *
 * 每个 provider 的证据模块（如 `providers/stripe/writeCapabilityEvidence.ts`）实现
 * 本端口；账户运行时的读取半（`accounts/writeCapabilityEvidenceReader.ts`）按
 * provider 分发。结局三值：
 * - `evidenced` —— provider 认证了凭据并产出了 typed 写能力证据（含「凭据权限被
 *   拒」这一 typed 结论）；
 * - `auth-failed` —— provider 拒绝了凭据（唯一的 expiry 证据归读回面的状态机 ——
 *   本端口只如实上报，不写连接状态）；
 * - `unavailable` —— 网络/未知结局（unknown ≠ failed；证据缺席不是证据）。
 */

import type { PayswapAccountReadBackInput } from "@zcode/shared/payswap";
import type { PayswapWriteCapabilityEvidence } from "../capability/writeCapabilityEvidence.js";

export type PayswapWriteCapabilityEvidenceOutcome =
  | { readonly kind: "evidenced"; readonly evidence: PayswapWriteCapabilityEvidence }
  | { readonly kind: "auth-failed"; readonly detail: string }
  | { readonly kind: "unavailable"; readonly detail: string };

export type PayswapWriteCapabilityEvidencePort = (
  input: PayswapAccountReadBackInput,
) => Promise<PayswapWriteCapabilityEvidenceOutcome>;
