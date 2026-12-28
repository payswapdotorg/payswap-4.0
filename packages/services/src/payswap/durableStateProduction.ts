/**
 * PaySwap P8 wave D3 —— durable 生产装配（shared CONTRACT「P8 wave D3」；2026-12-06
 * 立法；RED 电池先行后的 GREEN 实现）。
 *
 * 法则（normative）：
 * - **单一生产装配**：本工厂打开恰一 durable state store（固定路径
 *   `<dataRoot>/payswap/payswap-state.sqlite`）并绑定 durable 执行证据账本适配器；
 *   返回面暴露 store / evidence / readEvidence、生产 saga 与对账构造半、close。
 * - **saga 唯一构造路径**：`createExecutionSaga` 只收 authority/ledger/port ——
 *   evidence 恒为本装配持有的 durable 适配器；生产调用方没有提供替代账本的参数面
 *   （内存账本只留给法则电池）。
 * - **对账同一账本**：`reconcileExecution` 消费同一 durable 证据面，不另开读路径。
 * - **边界不变**：不发明 provider 写端口；execution_not_provisioned 仍是 live gate
 *   前的诚实放行信号；非托管、非第二账本。
 */

import type {
  PayswapGrantLedger,
  PayswapOperationReservationPort,
  PayswapReleaseTrustAnchor,
} from "@zcode/shared/payswap";
import type { PayswapExecutionAuthority } from "./authorization/executionAuthority.js";
import { createPayswapInstalledReleaseStore, type PayswapInstalledReleaseStore } from "./installedReleaseStore.js";
import { createPayswapAdapterConsentStore, type PayswapAdapterConsentStore } from "./adapterConsentStore.js";
import {
  createPayswapDurableExecutionEvidenceLedger,
  type PayswapDurableExecutionEvidenceLedger,
} from "./durableStateEvidenceLedger.js";
import {
  createPayswapDurablePlannedOperationStoreAdapter,
} from "./durableStatePlannedOperations.js";
import type { PayswapDurableCustomerActionFaces } from "./durableStateCustomerActions.js";
import type { PayswapPlannedOperationStore } from "./execution/p8ProviderLegPort.js";
import {
  createPayswapDurableStateStore,
  payswapDurableStateDatabasePath,
  type PayswapDurableEvidenceRecordsResult,
  type PayswapDurableStateStore,
} from "./durableState.js";
import type { PayswapExecutionLegPort } from "./execution/executionPort.js";
import {
  createPayswapExecutionSaga,
  type PayswapExecutionSaga,
} from "./execution/executionSaga.js";
import {
  reconcilePayswapExecution,
  type PayswapExecutionReadBackPort,
  type PayswapReconciliationOutcome,
} from "./execution/readBack.js";

export interface PayswapProductionExecutionSagaDependencies {
  readonly authority: PayswapExecutionAuthority;
  readonly ledger: PayswapGrantLedger;
  readonly port: PayswapExecutionLegPort;
}

export interface PayswapDurableStateProduction {
  /** 固定路径 `<dataRoot>/payswap/payswap-state.sqlite`（打开即迁移完成）。 */
  readonly databasePath: string;
  readonly store: PayswapDurableStateStore;
  readonly evidence: PayswapDurableExecutionEvidenceLedger;
  /**
   * P8 handoff §2C —— durable 计划操作存储（`PayswapPlannedOperationStore` 的生产
   * 实现）：腿端口登记与读回定位共用此面，重启存活；put 拒绝（重放）= throw。
   */
  readonly plannedOperations: PayswapPlannedOperationStore;
  /** P8 handoff §2C —— durable 操作租约（跨进程互斥 + 陈旧回收）。 */
  readonly reservations: PayswapOperationReservationPort;
  /**
   * 生产 saga 构造：evidence 恒为本装配持有的 durable 适配器 —— 参数面没有
   * 替代账本；authority/ledger/port 仍由执行调用方按次供给。
   */
  readonly createExecutionSaga: (
    dependencies: PayswapProductionExecutionSagaDependencies,
  ) => PayswapExecutionSaga;
  /** 生产对账：消费同一 durable 证据面（篡改 → typed 拒绝、零 read-back 调用）。 */
  readonly reconcileExecution: (params: {
    readonly onlyKey?: string;
    readonly readBack: PayswapExecutionReadBackPort;
    readonly now: string;
  }) => Promise<PayswapReconciliationOutcome>;
  /** 读面验链（typed 结果；篡改不抛）。 */
  readonly readEvidence: () => PayswapDurableEvidenceRecordsResult;
  /**
   * J-FIX-19/§2 —— customer 动作的 durable 持久化半（0007 迁移）：按幂等键锚定的
   * put/list/lookup（INSERT-only；wire 只携带 host 铸造的 actionId）。
   */
  readonly customerActions: {
    readonly put: PayswapDurableCustomerActionFaces["putCustomerAction"];
    readonly list: PayswapDurableCustomerActionFaces["listCustomerActions"];
    readonly lookup: PayswapDurableCustomerActionFaces["lookupCustomerAction"];
  };
  readonly close: () => void;
  /**
   * P8.3 —— 已安装 release 的生命周期存储（0009 迁移）：install / pause / resume / revoke /
   * remove 与重启恢复集，逐一在使用时重新验证。信任锚由宿主装配显式供给；**缺省为空** ——
   * 可分发包因此不信任任何 release 授权方，用户添加的 provider 在其中没有可装的路径。
   */
  readonly installedReleases: PayswapInstalledReleaseStore;
  /**
   * P8.3 —— 账户对一个已安装 adapter 的许可（0010 迁移，INSERT-only）：一个账户许可一个
   * adapter 的哪些操作，独立于安装的决定。现行许可 = 该连接的最后一行；行被篡改 = 读拒绝。
   */
  readonly adapterConsents: PayswapAdapterConsentStore;
}

/**
 * 打开生产 durable 装配（同步工厂 —— 打开即迁移完成、表与 WAL 就位）。
 * 同一 dataRoot 重开 = 同一 DB 文件（重启存活）；调用方持有唯一实例并在退出时
 * close（桌面拓扑的单写者是 desktop main）。
 */
export function createPayswapDurableStateProduction(options: {
  readonly dataRoot: string;
  /** release 授权方的信任锚；缺省为空（fail-closed：不信任任何用户添加的 provider）。 */
  readonly releaseTrustAnchors?: readonly PayswapReleaseTrustAnchor[];
}): PayswapDurableStateProduction {
  const raw = options as unknown;
  if (typeof raw !== "object" || raw === null) {
    throw new Error("PaySwap durable state production requires a dataRoot");
  }
  const dataRoot = (raw as { readonly dataRoot?: unknown }).dataRoot;
  if (typeof dataRoot !== "string" || dataRoot.trim() === "") {
    throw new Error("PaySwap durable state production requires a non-empty dataRoot");
  }
  const databasePath = payswapDurableStateDatabasePath(dataRoot);
  const store = createPayswapDurableStateStore({ databasePath });
  const evidence = createPayswapDurableExecutionEvidenceLedger(store);
  const plannedOperations = createPayswapDurablePlannedOperationStoreAdapter({
    faces: store,
    now: () => new Date().toISOString(),
  });
  return {
    databasePath,
    store,
    evidence,
    plannedOperations,
    customerActions: {
      put: store.putCustomerAction,
      list: store.listCustomerActions,
      lookup: store.lookupCustomerAction,
    },
    reservations: {
      claim: store.claimOperationReservation,
      release: store.releaseOperationReservation,
      holdings: store.listOperationReservationHoldings,
    },
    createExecutionSaga: (dependencies) =>
      createPayswapExecutionSaga({ ...dependencies, evidence }),
    reconcileExecution: (params) =>
      reconcilePayswapExecution({
        evidence,
        readBack: params.readBack,
        ...(params.onlyKey !== undefined ? { onlyKey: params.onlyKey } : {}),
        now: params.now,
      }),
    readEvidence: () => store.recordsEvidence(),
    installedReleases: createPayswapInstalledReleaseStore({
      faces: store,
      // 缺省无锚；在场则原样交给存储的构造法则（形状不合即拒，绝不静默丢弃）。
      trustAnchors: ((raw as { readonly releaseTrustAnchors?: unknown }).releaseTrustAnchors ?? []) as readonly PayswapReleaseTrustAnchor[],
      platform: process.platform,
      now: Date.now,
    }),
    adapterConsents: createPayswapAdapterConsentStore({ faces: store }),
    close: () => store.close(),
  };
}
