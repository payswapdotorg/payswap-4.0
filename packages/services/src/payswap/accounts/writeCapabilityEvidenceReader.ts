/**
 * PaySwap P8 wave J GAP-1 —— 写能力证据读取半（账户运行时的只读编排面：连接记录
 * + 凭据端口 → provider 写能力证据端口；shared CONTRACT「P8 wave J —— 写能力证据」
 * 的装配半）。写半必须走本面而不是在 host 另起 fetch：托管路径（Windows
 * custodian-required）下秘密永不物化进宿主进程 —— 只有运行时持有凭据端口与
 * 标记路由 transport。
 *
 * 法则（normative；违反即实现缺陷）：
 * 1. **只读**：本模块不写连接状态（单一写者 = accountService）。端口答 auth-failed
 *    时只表现为「无证据」—— 状态机归读回面（下一次 getOverviewData 翻 expired）。
 * 2. **证据缺席不是证据**：revoked（终态 —— 零端口触达、不读秘密）/ 未知连接 /
 *    秘密缺失 / provider 无证据模块 / 非 evidenced 结局 → null（写半保持 unknown，
 *    记录无写条目 —— 绝不编造）。
 * 3. **秘密只过一手**：经凭据端口 `load` 取出后直接传给 provider 端口（端口只把它
 *    放进 Authorization 头）；本模块不缓存、不日志、不投影秘密，返回值（证据）
 *    永不携带凭据材料。
 * 4. **装配错误响亮**：provider 端口的装配防线抛出（providerId/secretKind 错配）
 *    原样上抛 —— 由调用方（resolver）降级并可见上报，不静默吞成「无写能力」。
 * 5. **IO 全注入**：连接 store / 凭据端口 / provider 端口表全部注入；无时钟。
 */

import { payswapPspSecretCredentialKey } from "@zcode/shared/payswap";
import type { PayswapConnectionRecordStore } from "./connectionRecordStore.js";
import type { PayswapAccountCredentialPort } from "./accountService.js";
import type { PayswapWriteCapabilityEvidence } from "../capability/writeCapabilityEvidence.js";
import type { PayswapWriteCapabilityEvidencePort } from "../providers/writeCapabilityEvidencePort.js";

export interface PayswapWriteCapabilityEvidenceReaderDependencies {
  readonly connectionStore: Pick<PayswapConnectionRecordStore, "find">;
  readonly credentialPort: Pick<PayswapAccountCredentialPort, "load">;
  /** per-provider 写能力证据端口（键 = providerId）。未注册的 provider = 写半无证据。 */
  readonly byProvider: Readonly<Record<string, PayswapWriteCapabilityEvidencePort>>;
}

/**
 * 创建写能力证据读取半：按连接现取 typed 证据或 null（法则 2）。
 */
export function createPayswapWriteCapabilityEvidenceReader(
  dependencies: PayswapWriteCapabilityEvidenceReaderDependencies,
): (connectionId: string) => Promise<PayswapWriteCapabilityEvidence | null> {
  const { connectionStore, credentialPort, byProvider } = dependencies;
  return async (connectionId) => {
    const record = await connectionStore.find(connectionId);
    if (record === null || record.status === "revoked") return null;
    const port = byProvider[record.providerId];
    if (port === undefined) return null;
    const secretKind = record.secretKinds[0];
    if (secretKind === undefined) return null;
    const secret = await credentialPort.load(
      payswapPspSecretCredentialKey(record.providerId, record.connectionId, secretKind),
    );
    if (secret === null) return null;
    const outcome = await port({ providerId: record.providerId, mode: record.mode, secretKind, secret });
    return outcome.kind === "evidenced" ? outcome.evidence : null;
  };
}
