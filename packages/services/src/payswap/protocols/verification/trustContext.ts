/**
 * P6 wave V1 —— 宿主信任上下文装配（handoff §4「trusted issuer or signer
 * configuration」的宿主半）。
 *
 * 法则（normative）：
 * 1. **信任材料只从宿主装配进入**：本工厂是唯一的信任上下文来源；wire 载荷、
 *    适配器与 agent 永不提供信任锚（shared verify-inbound.ts 法则 4）。
 * 2. **x402 网络 allowlist**：每项必须匹配 CAIP-2 `eip155:<chainId>`（x402
 *    面的 supported subset 是 eip155:* —— 非 EVM 网络是装配错误）；去重、
 *    字典序排序后冻结。空 allowlist = 生产缺省 —— 全部 x402 验证答
 *    unable-to-verify（fail-closed）。
 * 3. **ap2 / mpp 可验证集在类型级为空**：任何非空 provisioning 尝试在装配
 *    时刻抛错 —— 权威验证材料（AP2 SD-JWT 签发者锚、MPP 各 rail verifier）
 *    未 provision 的协议 refuse 该能力，不实现投机验证路径（handoff §4）。
 * 4. **无权威外溢**：纯同步、无 IO、无时钟、无随机。
 */

import type { PayswapProtocolTrustContext } from "@zcode/shared/payswap";

const EIP155_NETWORK_REGEX = /^eip155:\d+$/;

export interface PayswapProtocolTrustContextInput {
  readonly x402?: {
    readonly networks?: readonly string[];
  };
}

/**
 * 创建冻结的宿主信任上下文。ap2/mpp 键永远携带类型级空集（输入面根本没有
 * 这两个键 —— 试图 provision 是签名层面的不可能）。
 */
export function createPayswapProtocolTrustContext(
  input: PayswapProtocolTrustContextInput = {},
): PayswapProtocolTrustContext {
  const rawNetworks = input.x402?.networks ?? [];
  for (const network of rawNetworks) {
    if (!EIP155_NETWORK_REGEX.test(network)) {
      throw new Error(
        `Payswap trust context refused x402 network '${network}': the landed x402 supported subset is exact on eip155:* — other networks are not provisionable.`,
      );
    }
  }
  return Object.freeze({
    x402: Object.freeze({
      networks: Object.freeze([...new Set(rawNetworks)].sort()),
    }),
    ap2: Object.freeze({ trustedIssuers: Object.freeze([]) }),
    mpp: Object.freeze({ verifiableRails: Object.freeze([]) }),
  });
}
