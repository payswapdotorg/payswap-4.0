/**
 * PaySwap P8 wave J GAP-1 —— New Task 写管线的**生产 resolver 工厂**台架
 * （payswap-p8-write-capability-wiring.test.ts 与 …-live.test.ts 共用）。
 *
 * 与 §6 电池（payswap-p8-newtask-write-pipe.test.ts）的差别只有一处、也是本波的
 * 全部要点：**能力记录不再由测试注入** —— `intentResolvers` 就是生产工厂
 * `createPayswapProductionIntentResolvers` 的产物（原样，零测试供图），sender 记录
 * 经真实账户服务的读回 + 运行时的写能力证据读取半派生；`resolveConnectionFacts`
 * 与 main/index.ts 同形（同一推导，单一路径）。
 *
 * 仍然由测试供给的只有**宿主注入面**（没有一项是能力证据）：
 * - transport —— 单元臂注入镜像真实载荷形状的替身；live 臂缺省 = 真实 transport；
 * - `resolveCounterpartyIntents` —— wave V7 跨主体聚合读取半（desktop 生产是单主体
 *   边界，该面尚未接线；发现引擎要求 ≥2 条相向 send 意图才产 route_legs 候选 ——
 *   §6 电池同一注入）；
 * - 写 adapter —— 记录型替身 / 永不派发的哨兵：本台架证明的是到受信授权阶段为止
 *   的全链，live 臂永不向 provider 发写请求；
 * - `resolveBeneficiary` —— 仅走到规划门之后的臂使用（GAP-3 的生产接线不在本波：
 *   生产今日恒 null → 受益人必需的操作在规划门答 beneficiary_missing）；
 * - 批准流账本 / proposal records（discovery 之后由测试填充）。
 *
 * 凭据拓扑：本台架不设 `credentialCustody` → 运行时缺省 `legacy`（= 非 Windows
 * 生产组合）。Windows 生产组合是 `custodian-required`：main 进程读不到真键、只见
 * 路由占位串 —— 键类别在那一拓扑下不可读（见 …-live.test.ts 头注的诚实边界）。
 */

import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiClient } from "@zcode/shared";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  PAYSWAP_PARTY_EVIDENCE_SOURCES,
  createPayswapProviderAdapterRegistry,
  createPayswapReaderBridgeClient,
  type PayswapFinancialIntent,
  type PayswapGrantLedger,
  type PayswapProposalRecord,
  type PayswapProviderAdapter,
} from "@zcode/shared/payswap";
import { setDataBaseDir } from "@zcode/services/node";
import {
  createPayswapDesktopAccountRuntime,
  type PayswapDesktopAccountRuntime,
  type PayswapDesktopIntentResolvers,
} from "../../src/main/payswap/accountRuntimeWiring.js";
import { createPayswapProductionIntentResolvers } from "../../src/main/payswap/intentEvidenceResolvers.js";
import { createPayswapRecipientEvidenceRegistry } from "../../src/main/payswap/recipientEvidenceRegistry.js";
import type { PayswapDesktopWriteExecutionDependencies } from "../../src/main/payswap/writeExecutionFace.js";

export const PIPE_NOW = "2026-12-12T12:00:00.000Z";
export const PIPE_NOW_MS = Date.parse(PIPE_NOW);
export const PIPE_SCOPE = {
  principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  workspaceKey: "ws-write-capability",
};
export const PIPE_SESSION = "sess-write-capability";
export const PIPE_PURPOSE = "business_payment";
/** 本地主体的已验证接收方（接收方证据注册表里声明的一方 —— 不是连接）。 */
export const PIPE_RECIPIENT = "party-w2";
/**
 * 对手方主体 = 本地 send 意图的收款方（**同一**对方主体，相向流）：双边净额要求
 * 恰好两个主体（A→B + B→A）—— §6 电池同一形状；第三个主体构不成对也构不成
 * 三方环，发现恒零候选。
 */
export const PIPE_COUNTERPARTY = PIPE_RECIPIENT;

export interface WriteCapabilityPipeOptions {
  /** intent 运行时 / 写面 / 能力推导的统一时钟。 */
  readonly now: () => string;
  /** intentId 铸造器（确定性 —— 旅程需要可预期的 id 形状）。 */
  readonly idMinter: () => string;
  /** 缺省 = 真实 transport（live 臂）。单元臂注入镜像真实载荷形状的替身。 */
  readonly apiClient?: ApiClient;
  /** 连接 ID 铸造器。 */
  readonly mintConnectionId: () => string;
  /** 生产工厂是否拿到写能力证据读取半（false = 对照臂：写半必须仍为 unknown）。 */
  readonly withWriteCapabilityEvidence: boolean;
  /**
   * 写 adapter。缺省 = 录制型替身（命令落 `fixture.submitted` —— 单元臂据此断言
   * 「恰一次派发」与「零派发」）；live DoD 臂显式传永不派发的哨兵。
   */
  readonly adapter?: PayswapProviderAdapter;
  /** 仅在走到规划门之后的臂使用（outbound 收款方解析）。 */
  readonly resolveBeneficiary?: PayswapDesktopWriteExecutionDependencies["resolveBeneficiary"];
  /**
   * P8 M3 旅程臂：受信卡目标（发卡面 J-FIX-20 的宿主半）。缺席 = 不接线。
   */
  readonly resolveCardTarget?: () => number | null;
}

export interface WriteCapabilityPipeFixture {
  readonly dir: string;
  readonly runtime: PayswapDesktopAccountRuntime;
  readonly client: ReturnType<typeof createPayswapReaderBridgeClient>;
  /** 生产 resolver 工厂（P5 wave F —— 本波的被测对象）。 */
  readonly productionResolvers: PayswapDesktopIntentResolvers;
  readonly recipientRegistry: ReturnType<typeof createPayswapRecipientEvidenceRegistry>;
  /** 写 adapter 收到的提交命令（记录型替身）。 */
  readonly submitted: Array<Record<string, unknown>>;
  /** 写宿主链的批准流账本 / proposal records（discovery 之后由测试填充）。 */
  readonly approval: {
    ledger: PayswapGrantLedger | null;
    proposals: readonly PayswapProposalRecord[];
    /**
     * P8 M3 旅程臂：真实批准流的发卡半（测试在 compile 之后指到 flow.issueProposal）。
     * 发卡面经运行时的 requestAuthorization 闭包在**调用时**读它。
     */
    issueProposal?: (input: Parameters<
      import("@zcode/shared/payswap").PayswapDesktopApprovalHost["issueProposal"]
    >[0]) => ReturnType<PayswapDesktopApprovalHost["issueProposal"]>;
  };
  /** 真实账户服务 connect（零网络；mode 由键前缀推导）。 */
  connectAccount(secret: string): Promise<string>;
  /** 真实注册表声明一条已验证接收方证据（证据三元组在場才成记录）。 */
  declareRecipient(recipientId: string, rails?: readonly ("psp_internal" | "card")[]): void;
  /** 跨主体聚合读取半的注入面（对手方在其自身 scope 已声明的 send intent）。 */
  setCounterpartyIntent(intent: PayswapFinancialIntent): void;
  reopen(): WriteCapabilityPipeFixture;
  dispose(): Promise<void>;
}

function pairedPorts() {
  const listeners: [Set<(m: unknown) => void>, Set<(m: unknown) => void>] = [new Set(), new Set()];
  function makeSide(self: 0 | 1) {
    return {
      post(message: unknown) {
        const payload = structuredClone(message);
        queueMicrotask(() => {
          for (const listener of listeners[self === 0 ? 1 : 0]) listener(payload);
        });
      },
      subscribe(listener: (m: unknown) => void) {
        listeners[self].add(listener);
        return () => listeners[self].delete(listener);
      },
    };
  }
  return [makeSide(0), makeSide(1)] as const;
}

export function assembleWriteCapabilityPipe(options: WriteCapabilityPipeOptions): WriteCapabilityPipeFixture {
  return openPipe(options, mkdtempSync(join(tmpdir(), "payswap-p8-write-capability-")));
}

function openPipe(options: WriteCapabilityPipeOptions, dir: string): WriteCapabilityPipeFixture {
  setDataBaseDir(dir);
  const submitted: Array<Record<string, unknown>> = [];
  const approval: WriteCapabilityPipeFixture["approval"] = { ledger: null, proposals: [] };
  let counterpartyIntent: PayswapFinancialIntent | null = null;
  const recipientRegistry = createPayswapRecipientEvidenceRegistry();
  const adapter = options.adapter ?? recordingWriteAdapter(submitted, options.now());

  // 生产工厂（与 main/index.ts 同形）：getAccountService 延迟解引用；写能力证据
  // 读取半在 withWriteCapabilityEvidence 时经运行时的只读面供给。
  const productionResolvers = createPayswapProductionIntentResolvers({
    getAccountService: async () => (await runtime.getRuntime()).accountService,
    ...(options.withWriteCapabilityEvidence
      ? {
          readWriteCapabilityEvidence: async (connectionId: string) =>
            (await runtime.getRuntime()).writeCapabilityEvidence(connectionId),
        }
      : {}),
    now: options.now,
    recipientRegistry,
  });
  const writeExecution: PayswapDesktopWriteExecutionDependencies = {
    now: options.now,
    grantLedger: () => {
      if (approval.ledger === null) throw new Error("test assembly: ledger not ready");
      return approval.ledger;
    },
    approvalProposals: () => approval.proposals,
    resolveAdapterRegistry: () => {
      const registry = createPayswapProviderAdapterRegistry();
      registry.register(adapter);
      return registry;
    },
    // 与 main/index.ts 的 resolveConnectionFacts 同形：连接权威事实 + 生产 resolver
    // 的同一推导（单一推导路径，永不两份）。
    resolveConnectionFacts: async (connectionId) => {
      const service = (await runtime.getRuntime()).accountService;
      const projections = await service.listConnections();
      const projection = projections.find((row) => row.connectionId === connectionId);
      if (projection === undefined || projection.status !== "connected") return null;
      return {
        mode: projection.mode,
        providerId: projection.providerId,
        status: projection.status,
        capability: await productionResolvers.resolveSenderCapability(connectionId),
      };
    },
    // J-FIX-2：交易绑定证据读取半 = 运行时的只读面（与 main/index.ts 同形 ——
    // 凭据端口 + 托管路由 transport 同一层）。
    resolveTransaction: async (input) => (await runtime.getRuntime()).transactionEvidence(input),
    ...(options.resolveBeneficiary === undefined ? {} : { resolveBeneficiary: options.resolveBeneficiary }),
  };
  const runtime = createPayswapDesktopAccountRuntime({
    keyStore: { ensureUnwrappedKey: async () => "k" },
    runtimeDependencies: {
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      ...(options.apiClient === undefined ? {} : { apiClient: options.apiClient }),
      mintConnectionId: options.mintConnectionId,
    },
    intentRuntimeOptions: { now: options.now, idMinter: options.idMinter },
    // P8 M3 旅程臂：发卡面接线（生产同形 —— main/index.ts 的 requestAuthorizationIssuer
    // + financialWorkspaceActive + resolveCardTarget）。issueProposal 在调用时委托
    // approval.issueProposal（测试在 compile 之后指到真实批准流）。缺 resolveCardTarget
    // 的既有电池不发卡（面缺席，行为不变）。
    financialWorkspaceActive: () => true,
    requestAuthorizationIssuer: {
      issueProposal: (input) =>
        approval.issueProposal?.(input) ?? ({ status: "issue_refused", reason: "financial_mode_inactive" } as const),
    },
    ...(options.resolveCardTarget === undefined ? {} : { resolveCardTarget: options.resolveCardTarget }),
    // 生产同形（main/index.ts：intentResolvers: payswapIntentResolvers）+ 唯一例外 =
    // wave V7 跨主体聚合读取半的注入面（生产是单主体边界，该面尚未接线 —— P6 记录
    // 边界；§6 电池同一注入）。除此之外零测试供图。
    intentResolvers: {
      ...productionResolvers,
      resolveCounterpartyIntents: () =>
        counterpartyIntent === null
          ? []
          : [
              {
                intent: counterpartyIntent,
                scope: { principalId: counterpartyIntent.principalId, workspaceKey: PIPE_SCOPE.workspaceKey },
              },
            ],
    },
    writeExecution,
  });
  const [serverPort, clientPort] = pairedPorts();
  const server = runtime.serve(serverPort);
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 30_000 });

  return {
    dir,
    runtime,
    client,
    productionResolvers,
    recipientRegistry,
    submitted,
    approval,
    async connectAccount(secret) {
      const connected = await (await runtime.getRuntime()).accountService.connect({
        providerId: "stripe",
        operatorSecret: secret,
      });
      if (connected.kind !== "connected") {
        throw new Error(`test assembly: connect refused (${JSON.stringify(connected)})`);
      }
      return connected.connection.connectionId;
    },
    declareRecipient(recipientId, rails = ["psp_internal"]) {
      const declared = recipientRegistry.declare({
        kind: "verified-recipient",
        recipientId,
        identity: {
          evidenceRef: `ev-${recipientId}`,
          source: PAYSWAP_PARTY_EVIDENCE_SOURCES[0]!,
          verifiedAt: options.now(),
        },
        acceptances: rails.map((railClass) => ({ rail: { class: railClass } })),
        freshnessBoundMs: 3_600_000,
      });
      if (declared.kind !== "declared") throw new Error(`test assembly: recipient declaration refused: ${declared.message}`);
    },
    setCounterpartyIntent(intent) {
      counterpartyIntent = intent;
    },
    reopen() {
      client.dispose();
      server.stop();
      runtime.dispose();
      return openPipe(options, dir);
    },
    async dispose() {
      client.dispose();
      server.stop();
      runtime.dispose();
      setDataBaseDir(null);
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/**
 * 确定性 intentId 铸造器（RFC 9562 UUIDv7 形状 —— 编译器的 UUIDV7_REGEX 法则）。
 */
export function sequentialIntentIdMinter(prefix = "77777770"): () => string {
  let n = 0;
  return () => `${prefix}-7777-7e70-9abc-${String(++n).padStart(12, "0")}`;
}

/**
 * 连接 ID 铸造器（递增 —— 多次连接各得不同 id）。
 */
export function sequentialConnectionIdMinter(): () => string {
  let n = 0;
  return () => `77777777-7777-4777-8777-${String(++n).padStart(12, "0")}`;
}

/**
 * 录制型写 adapter 替身：记下规划派生的提交命令；读回按**已提交金额**答 settled
 * （对账面比的是提交金额 —— 不由测试硬编码）。永不触达任何 provider。
 */
export function recordingWriteAdapter(submitted: Array<Record<string, unknown>>, now: string): PayswapProviderAdapter {
  let lastSubmitted: { amount?: { value: string; currency: string } } | undefined;
  return {
    provider: "stripe",
    supportedOperations: ["transfers.create"],
    async submit(command) {
      const record = command as unknown as { amount?: { value: string; currency: string } };
      lastSubmitted = record;
      submitted.push(record as Record<string, unknown>);
      return {
        kind: "submitted",
        providerRef: { canonicalKind: "transfer", providerObjectId: "tr_write_capability" },
        providerStatus: "pending",
        acknowledgedAt: now,
      };
    },
    async readBack() {
      const amount = lastSubmitted?.amount;
      if (amount === undefined) throw new Error("fake adapter: read-back before any submission");
      return {
        kind: "settled",
        providerRef: { canonicalKind: "transfer", providerObjectId: "tr_write_capability" },
        providerStatus: "paid",
        settledAt: now,
        settledAmount: { value: amount.value, currency: amount.currency },
      };
    },
  };
}

/**
 * 永不派发的哨兵 adapter（live DoD 臂）：到达受信授权阶段即止 —— 任何提交或读回
 * 都是测试缺陷（真实账户上绝不允许出现写请求）。调用计数器供电池断言「零触达」。
 */
export function neverDispatchAdapter(): { readonly adapter: PayswapProviderAdapter; readonly touches: () => number } {
  let touches = 0;
  return {
    touches: () => touches,
    adapter: {
      provider: "stripe",
      supportedOperations: ["transfers.create"],
      async submit() {
        touches += 1;
        throw new Error("SENTINEL: the live DoD arm must never dispatch a provider write");
      },
      async readBack() {
        touches += 1;
        throw new Error("SENTINEL: the live DoD arm must never read back a provider write");
      },
    },
  };
}
