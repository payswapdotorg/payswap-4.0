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
 * 5. **IO 全注入**：连接 store / 凭据端口 / provider 端口表全部注入；时钟仅随
 *    权威面注入（法则 6 的未来时间戳拒绝基准）。
 * 6. **J-FIX-1 托管权威（TL handoff 2026-12-13 §4）**：权威读取半在位时，读取半
 *    对托管元数据做**槽回显 / 环境 / 时间戳 / 类别**复核后产出权威裁决随端口输入
 *    下行 —— 唯「托管记录的全权限键且复核全过」允许 unrestricted；其余一切结局
 *    （受限键 / unknown 类别 / 槽不匹配 / 环境矛盾 / 时间戳不可信 / 缺席 / 不可用）
 *    一律 restricted + 诚实理由 note。合成占位符永不建立权威（无权威面 = 既有
 *    保守分类逐字不变；note 绝不带凭据材料 —— 槽名非秘密）。
 * 7. **J-FIX-8 活体保管证明（TL handoff 2026-12-14）**：describe 的 found:true =
 *    托管**此刻**持有该槽且分类现行（push 时重分类、rotation 递增 revision）——
 *    recordedAt 是入库 provenance，不是过期时间；合法连接在任意时龄后照常可用
 *    （不得以每日重连为难用户）。替代的防伪机制：未来时间戳（> 5 分钟时钟偏移
 *    容差）与不可解析时间戳一律拒绝；撤销/轮换经 describe 反射（absent/reclass），
 *    绝不裸删时间校验。
 */

import { payswapPspSecretCredentialKey } from "@zcode/shared/payswap";
import type { PayswapConnectionRecordStore } from "./connectionRecordStore.js";
import type { PayswapAccountCredentialPort, PayswapCustodianAuthorityOutcome } from "./accountService.js";
import type { PayswapWriteCapabilityEvidence } from "../capability/writeCapabilityEvidence.js";
import type {
  PayswapCredentialAuthorityVerdict,
  PayswapWriteCapabilityEvidencePort,
} from "../providers/writeCapabilityEvidencePort.js";

export interface PayswapWriteCapabilityEvidenceReaderDependencies {
  readonly connectionStore: Pick<PayswapConnectionRecordStore, "find">;
  readonly credentialPort: Pick<PayswapAccountCredentialPort, "load">;
  /** per-provider 写能力证据端口（键 = providerId）。未注册的 provider = 写半无证据。 */
  readonly byProvider: Readonly<Record<string, PayswapWriteCapabilityEvidencePort>>;
  /**
   * J-FIX-1 —— 托管自有凭据权威读取半（真实装配 = `PayswapCustodianBridge.describe`
   * 的运行时接线）。在位 → 凭据权威由托管元数据建立（法则 6）；缺席 → 既有保守
   * 自分类（legacy 拓扑逐字不变）。
   */
  readonly credentialAuthority?: (storageKey: string) => Promise<PayswapCustodianAuthorityOutcome>;
  /** 时钟（未来时间戳拒绝的现在基准；缺省 = 真实时钟）。 */
  readonly now?: () => string;
}

/**
 * 创建写能力证据读取半：按连接现取 typed 证据或 null（法则 2）。权威面在位时
 * （法则 6）先复核托管元数据并把裁决随端口输入下行。
 */
export function createPayswapWriteCapabilityEvidenceReader(
  dependencies: PayswapWriteCapabilityEvidenceReaderDependencies,
): (connectionId: string) => Promise<PayswapWriteCapabilityEvidence | null> {
  const { connectionStore, credentialPort, byProvider, credentialAuthority } = dependencies;
  const now = dependencies.now ?? (() => new Date().toISOString());
  return async (connectionId) => {
    const record = await connectionStore.find(connectionId);
    if (record === null || record.status === "revoked") return null;
    const port = byProvider[record.providerId];
    if (port === undefined) return null;
    const secretKind = record.secretKinds[0];
    if (secretKind === undefined) return null;
    const storageKey = payswapPspSecretCredentialKey(record.providerId, record.connectionId, secretKind);
    const secret = await credentialPort.load(storageKey);
    if (secret === null) return null;
    // 法则 6：托管权威复核（槽回显逐字比对 → 环境 → 时间戳可信度 → 类别）。任何
    // 不过 = restricted + 诚实理由（法则 7：时龄不复核 —— describe 即活体证明）。
    let credentialAuthorityVerdict: PayswapCredentialAuthorityVerdict | undefined;
    if (credentialAuthority !== undefined) {
      const authority = await credentialAuthority(storageKey);
      if (authority.kind === "unavailable") {
        credentialAuthorityVerdict = {
          kind: "restricted",
          reason: `custodian credential authority unavailable (${authority.detail}); the write permission of the real key is unevidenced`,
        };
      } else if (authority.kind === "absent") {
        credentialAuthorityVerdict = {
          kind: "restricted",
          reason:
            "the custodian holds no describable credential authority for this slot (never recorded or revoked); write permission unevidenced",
        };
      } else {
        const metadata = authority.metadata;
        if (metadata.slot !== storageKey) {
          credentialAuthorityVerdict = {
            kind: "restricted",
            reason:
              "custodian metadata slot mismatch — the authority reply does not bind the requested storage key (forged or misrouted authority refused)",
          };
        } else if (metadata.mode !== null && metadata.mode !== record.mode) {
          credentialAuthorityVerdict = {
            kind: "restricted",
            reason: `custodian-recorded environment '${metadata.mode}' does not match the connection mode '${record.mode}'`,
          };
        } else if (!Number.isFinite(Date.parse(metadata.recordedAt))) {
          credentialAuthorityVerdict = {
            kind: "restricted",
            reason: `custodian authority metadata carries an invalid timestamp ('${metadata.recordedAt}'); the classification cannot be trusted`,
          };
        } else if (Date.parse(metadata.recordedAt) > Date.parse(now()) + 5 * 60 * 1000) {
          // J-FIX-8：未来时间戳（容差 5 分钟时钟偏移）= 伪造/漂移时钟的元数据 → 拒绝。
          credentialAuthorityVerdict = {
            kind: "restricted",
            reason: `custodian authority metadata is future-dated (recordedAt ${metadata.recordedAt}); forged or clock-drifted metadata is refused`,
          };
        } else if (metadata.credentialClass === "secret") {
          // J-FIX-8（P0）：**describe 的 found:true = 活体保管证明** —— 托管此刻
          // 持有该槽且分类现行（push 时重分类、rotation 递增 revision）。recordedAt
          // 是入库 provenance，不是过期时间：合法连接在 24 小时/7 天后照常可用
          // （handoff：不得以每日重连为难用户；也绝不裸删新鲜度检查 —— 活体证明
          // + 未来时间戳拒绝 + 撤销/轮换经 describe 反射是替代的完整机制）。
          credentialAuthorityVerdict = { kind: "custodian-unrestricted" };
        } else if (metadata.credentialClass === "restricted") {
          credentialAuthorityVerdict = {
            kind: "restricted",
            reason:
              "custodian-recorded restricted key (rk_): Stripe exposes no read face for a key's own permission set, so its write permission is unevidenced",
          };
        } else {
          credentialAuthorityVerdict = {
            kind: "restricted",
            reason: "the custodian recorded no documented key class for this credential shape; write permission unevidenced",
          };
        }
      }
    }
    const outcome = await port({
      providerId: record.providerId,
      mode: record.mode,
      secretKind,
      secret,
      ...(credentialAuthorityVerdict !== undefined ? { credentialAuthorityVerdict } : {}),
    });
    return outcome.kind === "evidenced" ? outcome.evidence : null;
  };
}
