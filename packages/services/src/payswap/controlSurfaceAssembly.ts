/**
 * PaySwap P8 wave I-b —— 统一资金移动控制面的生产组装半（controlSurfaceAssembly.ts；
 * shared CONTRACT「P8 wave I-b」组装面归属立法 —— 与 durableStateControlSurface.ts
 * 同构的服务半：输入 = host 权威读取半 + host 上下文，产出 wave I-a 的
 * `store.assembleControlSurface` 输入并消费其结果）。
 *
 * 法则（normative）：
 * - **不是第二引擎**：只分类与投影既有权威的输出 —— 意图候选恒自 durable 投影
 *   （`listIntentProjections`，波 F 单一持久权威）、recipient 验证恒由
 *   `store.assembleControlSurface` 当席经 `resolveRecipientRecord` 解析、grant 有效性
 *   恒由 host 从 **P7 grant ledger 绑定**推导（`derivePayswapControlSurfaceGrantSnapshot`
 *   —— P7-B/C 共享匹配实现 `findGreenPayswapExecutionGrant` 的原样复用，永不漂移；
 *   caller 供的布尔**结构性不可表达** —— 注入面不接受任何外部布尔）、consent/offer/
 *   execution 快照经注入读取面供给（缺席 = 诚实空 basis，永不伪造 authorized）。
 *   本面不重算 eligibility、不重排名、不聚合金额数学、不新建任何权威。
 * - **routePresent 恒 false**：route 供给 = 后续切片（诚实缺席；route 是 basis 上下文
 *   而非授权要件）。
 * - **先序与十一态/九域词汇全部住 `store.assembleControlSurface`**（wave I-a 投影面
 *   原样消费，零重整形、零第二投影）。
 * - **typed 拒绝分立**：受保护读门拒绝（三门原词透传）与聚合溢出
 *   （`control_surface_scope_overflow`，指示显式 `intentIds` 收窄 —— 永不静默截断）
 *   是 typed 值；`control_surface_input_invalid` 是 host 装配缺陷的 typed 内部信号
 *   （永不上 broker wire —— 对外 = internal_error）；权威投影读取被拒（
 *   `projection_unreadable` 全读拒绝等）= 本面抛 typed 装配错误（诚实失败，非诚实
 *   空集 —— 部分有效数据永不外泄）。
 * - **纯读面**：零写入、零 provider 触达、零凭据触达、零授权副作用；`execution_not_
 *   provisioned` 仍是执行面的诚实回答。`now` 注入（face 时钟 = 运行时时钟）。
 */

import {
  PAYSWAP_CONTROL_SURFACE_MAX_INTENTS,
  PAYSWAP_CONTROL_SURFACE_SCHEMA_VERSION,
  payswapControlSurfaceViewSchema,
  type PayswapControlSurfaceBrokerRefusalCode,
  type PayswapControlSurfaceWireView,
} from "@zcode/shared/payswap";
import type { PayswapGrantRecord } from "@zcode/shared/payswap";
import { findGreenPayswapExecutionGrant } from "./authorization/executionAuthority.js";
import type {
  PayswapControlSurfaceCandidateInput,
  PayswapControlSurfaceConsentSnapshot,
  PayswapControlSurfaceExecutionSnapshot,
  PayswapControlSurfaceGrantSnapshot,
  PayswapControlSurfaceItem,
  PayswapControlSurfaceOfferSnapshot,
} from "./durableStateControlSurface.js";
import type { PayswapDurableStateStore } from "./durableState.js";

/** 组装权威读取被拒（全读拒绝/投影畸形）的 typed 装配错误（诚实失败，非诚实空集）。 */
export class PayswapControlSurfaceAssemblyError extends Error {
  constructor(
    readonly code:
      | "payswap_control_surface_projection_refused"
      | "payswap_control_surface_projection_malformed",
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = "PayswapControlSurfaceAssemblyError";
  }
}

/** journey 派生快照的注入读取半（全部 host 持有 —— 缺席 = 诚实空 basis）。 */
export interface PayswapControlSurfaceAuthorityReaders {
  /**
   * grant 快照读取半（host 从 P7 grant ledger 绑定推导 —— 见
   * `derivePayswapControlSurfaceGrantSnapshot`；生产装配用它绑定本实例 ledger）。
   * 缺席 = 诚实空（永不伪造 authorized）。
   */
  readonly grantSnapshots?: (intent: {
    readonly intentId: string;
    readonly intentRevision: number;
    readonly factsDigest: string;
  }) => PayswapControlSurfaceGrantSnapshot | undefined;
  /** consent 权威快照读取半（consent 权威 = host 所有；缺席 = 诚实空，≠ granted）。 */
  readonly consentSnapshots?: (
    intentId: string,
  ) => PayswapControlSurfaceConsentSnapshot | undefined;
  /** 参与方 offer 注册表快照读取半（缺席 = 诚实空）。 */
  readonly offerSnapshots?: (intentId: string) => PayswapControlSurfaceOfferSnapshot | undefined;
  /** host 执行权威的逐意图阶段快照读取半（缺席 = 诚实 none）。 */
  readonly executionSnapshots?: (
    intentId: string,
  ) => PayswapControlSurfaceExecutionSnapshot | undefined;
}

export interface PayswapControlSurfaceAssemblyDependencies {
  /** durable 权威读取半（结构子集 —— 投影清单 + wave I-a 投影面）。 */
  readonly store: Pick<
    PayswapDurableStateStore,
    "assembleControlSurface" | "listIntentProjections"
  >;
  /** face 时钟（运行时时钟注入 —— generatedAt = now 逐字）。 */
  readonly now: () => string;
  /** journey/host 派生快照的注入读取半（缺席 = 诚实空 basis）。 */
  readonly readers?: PayswapControlSurfaceAuthorityReaders;
}

export interface PayswapControlSurfaceAssembleParams {
  readonly workspaceId: string;
  readonly principalId: string;
  /** 显式收窄（缺席 = 聚合模式 —— 本作用域全部 durable intent 的投影）。 */
  readonly intentIds?: readonly string[];
}

/** 组装结果：typed 拒绝（门三门 + 溢出 + 装配输入无效）或 ok（surface + wire view）。 */
export type PayswapControlSurfaceAssemblyResult =
  | {
      readonly status: "ok";
      readonly wire: PayswapControlSurfaceWireView;
      /** wave I-a 投影面原样结果（含 principalId —— 桌面内部属主面的诚实投影）。 */
      readonly surface: {
        readonly workspaceId: string;
        readonly principalId: string;
        readonly generatedAt: string;
        readonly items: readonly PayswapControlSurfaceItem[];
      };
    }
  | {
      readonly status: "refused";
      readonly code: PayswapControlSurfaceBrokerRefusalCode | "control_surface_input_invalid";
    };

/**
 * grant 快照推导（P8 wave I-b host 供图义务 2 —— **grant.valid 恒由 host 从 P7
 * grant ledger 绑定推导**）：P7-B/C 共享匹配实现 `findGreenPayswapExecutionGrant`
 * 的原样复用（gate 与 saga 与控制面投影永不漂移）。green → `{grantId, valid:true}`；
 * 在册但已消费/已过期/绑定偏差 → 该记录的 `{grantId, valid:false}`（S8 语义：无效
 * grant 跌回 candidate-route）；无匹配记录 → undefined（诚实缺席 —— grantPresent 假）。
 */
export function derivePayswapControlSurfaceGrantSnapshot(params: {
  readonly records: ReadonlyArray<PayswapGrantRecord>;
  readonly principalId: string;
  readonly workspaceId: string;
  readonly intentId: string;
  readonly intentRevision: number;
  readonly factsDigest: string;
  readonly nowMs: number;
}): PayswapControlSurfaceGrantSnapshot | undefined {
  const search = findGreenPayswapExecutionGrant({
    records: params.records,
    payer: params.principalId,
    obligation: {
      intentId: params.intentId,
      intentRevision: params.intentRevision,
      factsDigest: params.factsDigest,
    },
    nowMs: params.nowMs,
    workspaceId: params.workspaceId,
  });
  if (search.kind === "green") {
    return { grantId: search.record.authorizationId, valid: true };
  }
  // 在册而失效（consumed/expired/tuple_deviation）→ 快照带**该记录**的 authorizationId
  // 且 valid:false（投影诚实暴露失效事实 —— 不是缺席）；no_grant → 诚实缺席。失效
  // 记录的 id 恢复 = 同一绑定过滤（payer + intent 绑定 + workspace）的首条 —— 与
  // findGreen 的匹配序一致（verdict 仍由单一实现裁决，此处只恢复展示 id）。
  if (search.reason === "no_grant") return undefined;
  const offending = params.records.find(
    (record) =>
      record.principal === params.principalId &&
      record.tuple.intent !== undefined &&
      record.tuple.intent.intentId === params.intentId &&
      record.tuple.intent.intentRevision === params.intentRevision &&
      record.workspaceId === params.workspaceId,
  );
  return {
    grantId: offending?.authorizationId ?? params.intentId,
    valid: false,
  };
}

/**
 * 生产组装面工厂（store handle 消费者 —— 纯读）。`assemble` 返回 typed 结果；
 * 权威投影读取被拒 / 投盛行畸形 → 抛 `PayswapControlSurfaceAssemblyError`（诚实失败）。
 */
export function createPayswapControlSurfaceAssembly(
  dependencies: PayswapControlSurfaceAssemblyDependencies,
) {
  const { store, now, readers } = dependencies;

  function assemble(
    params: PayswapControlSurfaceAssembleParams,
  ): PayswapControlSurfaceAssemblyResult {
    // fail-closed 自身输入先于门（与 store 投影面同款 —— 空白键 = 装配缺陷信号）。
    if (
      typeof params.workspaceId !== "string" ||
      params.workspaceId.trim() === "" ||
      typeof params.principalId !== "string" ||
      params.principalId.trim() === ""
    ) {
      return { status: "refused", code: "control_surface_input_invalid" };
    }
    const nowIso = now();
    const workspaceId = params.workspaceId;
    const principalId = params.principalId;

    // 候选恒自 durable 投影（波 F 单一持久权威）。读取被拒（input_invalid /
    // unreadable）= 抛 typed 装配错误 —— 全读拒绝，部分有效数据永不外泄。
    const projections = store.listIntentProjections({ workspaceId });
    if (projections.status === "refused") {
      throw new PayswapControlSurfaceAssemblyError(
        "payswap_control_surface_projection_refused",
        `durable intent projection read refused (${projections.code})`,
      );
    }

    // 显式收窄只收窄、永不放宽 workspace/主体绑定；聚合溢出 = typed 拒绝（永不静默截断）。
    const explicit = params.intentIds;
    const rows =
      explicit === undefined
        ? projections.records
        : projections.records.filter((row) => explicit.includes(row.intentId));
    if (explicit === undefined && rows.length > PAYSWAP_CONTROL_SURFACE_MAX_INTENTS) {
      return { status: "refused", code: "control_surface_scope_overflow" };
    }

    const candidates: PayswapControlSurfaceCandidateInput[] = [];
    for (const row of rows) {
      // 行键一致法则（波 F）：intentJson 解析出的 intentId 必须等于行键 —— 否则
      // 投影畸形（装配权威数据损坏 → typed 装配错误，fail-closed）。
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.intentJson) as unknown;
      } catch {
        throw new PayswapControlSurfaceAssemblyError(
          "payswap_control_surface_projection_malformed",
          `intent projection ${row.intentId} carries unreadable intentJson`,
        );
      }
      if (typeof parsed !== "object" || parsed === null) {
        throw new PayswapControlSurfaceAssemblyError(
          "payswap_control_surface_projection_malformed",
          `intent projection ${row.intentId} carries a non-object intentJson`,
        );
      }
      const facts = parsed as { intentId?: unknown; kind?: unknown; recipientId?: unknown };
      if (facts.intentId !== row.intentId) {
        throw new PayswapControlSurfaceAssemblyError(
          "payswap_control_surface_projection_malformed",
          `intent projection ${row.intentId} carries a mismatched intentId`,
        );
      }
      if (typeof facts.kind !== "string" || facts.kind.trim() === "") {
        throw new PayswapControlSurfaceAssemblyError(
          "payswap_control_surface_projection_malformed",
          `intent projection ${row.intentId} carries no kind`,
        );
      }
      const recipientId =
        typeof facts.recipientId === "string" && facts.recipientId.trim() !== ""
          ? facts.recipientId
          : undefined;
      // journey/host 派生快照（缺席 = 诚实空 basis，永不伪造 authorized）。
      const grant = readers?.grantSnapshots?.({
        intentId: row.intentId,
        intentRevision: row.intentRevision,
        factsDigest: row.factsDigest,
      });
      const consent = readers?.consentSnapshots?.(row.intentId);
      const offer = readers?.offerSnapshots?.(row.intentId);
      const execution = readers?.executionSnapshots?.(row.intentId);
      candidates.push({
        intentId: row.intentId,
        kind: facts.kind,
        // route 供给 = 后续切片（诚实缺席 —— route 是 basis 上下文而非授权要件）。
        routePresent: false,
        ...(recipientId !== undefined ? { recipientId } : {}),
        ...(grant !== undefined ? { grant } : {}),
        ...(consent !== undefined ? { consent } : {}),
        ...(offer !== undefined ? { offer } : {}),
        ...(execution !== undefined ? { execution } : {}),
      });
    }

    // wave I-a 投影面原样消费（先序/十一态/九域/门全部住 store —— 零重整形、零第二投影）。
    const assembled = store.assembleControlSurface({
      workspaceId,
      principalId,
      now: nowIso,
      candidates,
    });
    if (assembled.status === "refused") {
      return { status: "refused", code: assembled.code };
    }
    const surface = assembled.surface;
    const wire: PayswapControlSurfaceWireView = {
      schemaVersion: PAYSWAP_CONTROL_SURFACE_SCHEMA_VERSION,
      generatedAt: surface.generatedAt,
      workspaceId: surface.workspaceId,
      items: surface.items.map((item) => ({
        intentId: item.intentId,
        kind: item.kind,
        displayState: item.displayState,
        basis: {
          routePresent: item.basis.routePresent,
          recipientVerified: item.basis.recipientVerified,
          grantPresent: item.basis.grantPresent,
          consentOutstanding: item.basis.consentOutstanding,
          consentRefused: item.basis.consentRefused,
          offerOutstanding: item.basis.offerOutstanding,
          executionStage: item.basis.executionStage,
          reconciliationVerdict: item.basis.reconciliationVerdict,
          recipientRefusalCode: item.basis.recipientRefusalCode,
        },
      })),
    };
    // wire 视图经 shared strict schema 自检（单一事实源校验 —— 畸形 = 装配缺陷抛错，
    // 永不上 wire）。
    const validated = payswapControlSurfaceViewSchema.safeParse(wire);
    if (!validated.success) {
      throw new PayswapControlSurfaceAssemblyError(
        "payswap_control_surface_projection_malformed",
        "assembled control surface failed the shared wire view schema",
      );
    }
    return {
      status: "ok",
      wire: validated.data,
      surface: {
        workspaceId: surface.workspaceId,
        principalId: surface.principalId,
        generatedAt: surface.generatedAt,
        items: surface.items,
      },
    };
  }

  return { assemble };
}
