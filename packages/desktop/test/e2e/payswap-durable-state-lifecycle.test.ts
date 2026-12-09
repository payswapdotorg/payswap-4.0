import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  clearAppData,
  getE2EAppDataPaths,
  waitForDefaultWorkspaceReady,
} from "./helpers/desktop-app.js";
import { restartPluginLifecycleApp } from "./helpers/plugin-management-lifecycle.js";

/**
 * P8 wave D3 —— native desktop durable-state journey（shared CONTRACT「P8 wave D3」；
 * desktop-payswap CONTRACT D3「native e2e 驱动面」）。
 *
 * 证明的路径（真实 app boot → 真实 main 入口 → 真实受监督运行时；仅 Electron 进程内
 * 挂点是测试注入面，services 装配/证据账本/对账全部真实）：
 * `installDesktopPayswapConnections` → `runtime.durableState`
 * （`createPayswapDurableStateProduction`，dataRoot = `getZCodeDataRootDir()`）→
 * 固定路径 `<E2E 数据根>/.zcode/payswap/payswap-state.sqlite`。
 *
 * 被测法则：
 * 1. **固定路径与单一装配**：native app 的 production 装配数据库落在 CLI 数据根
 *    约定路径，真实文件存在。
 * 2. **执行证据路径（无 provider 写）**：authorization-consumed + leg-submitted 经
 *    生产 durable 适配器入账；生产对账消费同一账本、经确定性 read-back 端口取回
 *    settled 并追加 read-back + reconciliation-verdict（端口恰被问一次）。
 * 3. **进程重启存活**：真实 Electron 重启后同一库、同一证据链、意图原样可读。
 * 4. **篡改 fail-closed**：裸 sqlite 改一行 payload → 读面 typed 拒绝、严格
 *    records() 抛 typed、生产对账返回同名 typed 拒绝且零 read-back 端口调用。
 *
 * 边界：确定性端口只在本 spec 的 main 进程回调里构造，绝不触达任何真实 provider；
 * 本臂不激活 live gate，也不改变生产写端口缺席（execution_not_provisioned）的事实。
 */

const NOW = "2026-12-06T12:00:00.000Z";
const OPERATION_ID = "op-p8d3-e2e";
const AUTHORIZATION_ID = "auth-p8d3-e2e";
const LEG_ID = "leg-p8d3-e2e";
const IDEMPOTENCY_KEY = "key-p8d3-e2e";
const PRINCIPAL_ID = "principal-p8d3-e2e";
const INTENT_ID = "intent-p8d3-e2e";
const FACTS_DIGEST = "facts-p8d3-e2e";

interface DurableStateSurface {
  readonly databasePath: string;
  readonly store: {
    declareIntent(input: unknown): unknown;
    listIntents(input: unknown): unknown;
  };
  readonly evidence: {
    append(input: unknown): unknown;
    records(): unknown;
  };
  reconcileExecution(params: {
    readBack: {
      readBackLeg(input: { idempotencyKey: string }): Promise<{
        kind: "settled";
        providerRef: string;
        settledAt: string;
        settledAmount: { value: string; currency: string };
      }>;
    };
    now: string;
  }): Promise<unknown>;
  readEvidence(): unknown;
}

interface DurableStateE2EBridge {
  getDurableState(): DurableStateSurface;
}

/**
 * 进程内桥调用：回调里只做 command 分派（模块作用域常量不会被序列化进 main——
 * 参数一律经 execute 的 args 传递，与 P1.8 批准桥同款）。
 */
async function durableBridge<T>(command: string, payload?: unknown): Promise<T> {
  return browser.electron.execute(
    async (
      _electron,
      cmd: string,
      arg: unknown,
    ): Promise<unknown> => {
      const bridge = (
        globalThis as { __zcodePayswapDesktopDurableStateE2E?: DurableStateE2EBridge }
      ).__zcodePayswapDesktopDurableStateE2E;
      if (bridge === undefined) {
        throw new Error("payswap desktop durable-state E2E bridge not installed");
      }
      const durable = bridge.getDurableState();
      switch (cmd) {
        case "identity":
          return { databasePath: durable.databasePath };
        case "declareIntent":
          return durable.store.declareIntent(arg);
        case "listIntents":
          return durable.store.listIntents(arg);
        case "append":
          return durable.evidence.append(arg);
        case "read":
          return durable.readEvidence();
        case "recordsStrict":
          try {
            durable.evidence.records();
            return { threw: false, code: null, message: null };
          } catch (error) {
            const typed = error as { code?: unknown };
            return {
              threw: true,
              code: typeof typed.code === "string" ? typed.code : null,
              message: String(error),
            };
          }
        case "reconcile": {
          const params = arg as { now: string };
          const calls: string[] = [];
          const outcome = await durable.reconcileExecution({
            readBack: {
              readBackLeg: async (input) => {
                calls.push(input.idempotencyKey);
                return {
                  kind: "settled",
                  providerRef: `provider-${input.idempotencyKey}`,
                  settledAt: params.now,
                  // P8 §2B：settled 主张必须携带实际结算额（该腿期望金额 10.00 USD
                  // —— 证据里的 leg-submitted）；无金额主张按新法则永不关闭。
                  settledAmount: { value: "10.00", currency: "USD" },
                };
              },
            },
            now: params.now,
          });
          return { outcome, calls };
        }
        default:
          throw new Error(`unknown payswap durable bridge command: ${cmd}`);
      }
    },
    command,
    payload,
  ) as Promise<T>;
}

interface EvidenceReadOk {
  status: "ok";
  records: Array<{ kind: string }>;
}

describe("P8 wave D3：desktop durable-state native journey（生产装配、重启存活、篡改拒绝）", function () {
  this.timeout(600_000);

  before(async function () {
    await waitForDefaultWorkspaceReady(120_000);
  });

  after(async () => {
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("D3-E2E：真实数据根上的 durable 装配 — 证据入账/对账 → 进程重启存活 → 篡改 fail-closed", async function () {
    const expectedPath = join(
      getE2EAppDataPaths().homeDir,
      ".zcode",
      "payswap",
      "payswap-state.sqlite",
    );

    // --- 1) 固定路径与真实文件（生产装配拥有权） ---
    const identity = await durableBridge<{ databasePath: string }>("identity");
    expect(identity.databasePath).toBe(expectedPath);
    expect(existsSync(expectedPath)).toBe(true);

    // --- 2) 执行证据路径（无 provider 写）：证据经生产适配器入账 ---
    expect(
      await durableBridge("declareIntent", {
        principalId: PRINCIPAL_ID,
        intentId: INTENT_ID,
        intentRevision: 1,
        factsDigest: FACTS_DIGEST,
        declaredAt: NOW,
      }),
    ).toMatchObject({ status: "declared" });
    expect(
      await durableBridge("append", {
        kind: "authorization-consumed",
        at: NOW,
        operationId: OPERATION_ID,
        authorizationId: AUTHORIZATION_ID,
        payerPartyKey: PRINCIPAL_ID,
      }),
    ).toMatchObject({ status: "appended" });
    expect(
      await durableBridge("append", {
        kind: "leg-submitted",
        at: NOW,
        operationId: OPERATION_ID,
        legId: LEG_ID,
        idempotencyKey: IDEMPOTENCY_KEY,
        authorizationId: AUTHORIZATION_ID,
        payerPartyKey: PRINCIPAL_ID,
        providerOperation: "collections.read",
        amount: { value: "10.00", currency: "USD" },
      }),
    ).toMatchObject({ status: "appended" });

    // --- 3) 生产对账：消费同一 durable 账本；确定性端口（无真实 provider 触达） ---
    const reconciled = await durableBridge<{
      outcome: {
        kind: string;
        legs: Array<{
          legId: string;
          idempotencyKey: string;
          verdict: string;
          contradiction: boolean;
        }>;
      };
      calls: string[];
    }>("reconcile", { now: NOW });
    expect(reconciled.outcome).toMatchObject({
      kind: "reconciled",
      legs: [
        {
          legId: LEG_ID,
          idempotencyKey: IDEMPOTENCY_KEY,
          verdict: "settled",
          contradiction: false,
        },
      ],
    });
    expect(reconciled.calls).toEqual([IDEMPOTENCY_KEY]);

    const before = await durableBridge<EvidenceReadOk>("read");
    expect(before.status).toBe("ok");
    expect(before.records.map((record) => record.kind)).toEqual([
      "authorization-consumed",
      "leg-submitted",
      "read-back",
      "reconciliation-verdict",
    ]);

    // --- 4) 真实 Electron 进程重启：同一库、同一证据链、意图存活 ---
    await restartPluginLifecycleApp();

    const restartedIdentity = await durableBridge<{ databasePath: string }>("identity");
    expect(restartedIdentity.databasePath).toBe(expectedPath);
    expect(existsSync(expectedPath)).toBe(true);
    expect(
      await durableBridge("listIntents", { principalId: PRINCIPAL_ID }),
    ).toEqual([
      {
        principalId: PRINCIPAL_ID,
        intentId: INTENT_ID,
        intentRevision: 1,
        factsDigest: FACTS_DIGEST,
        declaredAt: NOW,
      },
    ]);
    const afterRestart = await durableBridge<EvidenceReadOk>("read");
    expect(afterRestart).toEqual(before);

    // --- 5) 篡改 fail-closed：裸 sqlite 改一行 payload（链摘要不再匹配） ---
    const raw = new DatabaseSync(expectedPath);
    try {
      const row = raw
        .prepare("SELECT payload FROM payswap_evidence WHERE seq = 1")
        .get() as { payload: string } | undefined;
      expect(row).toBeDefined();
      if (row === undefined) return;
      const tampered = row.payload.replace('"at":"', '"at":"tampered-');
      expect(tampered).not.toBe(row.payload);
      raw
        .prepare("UPDATE payswap_evidence SET payload = ? WHERE seq = 1")
        .run(tampered);
    } finally {
      raw.close();
    }

    expect(await durableBridge("read")).toEqual({
      status: "refused",
      code: "evidence_chain_tampered",
    });
    const strict = await durableBridge<{
      threw: boolean;
      code: string | null;
      message: string | null;
    }>("recordsStrict");
    expect(strict.threw).toBe(true);
    expect(strict.code).toBe("evidence_chain_tampered");

    const refused = await durableBridge<{ outcome: unknown; calls: string[] }>(
      "reconcile",
      { now: NOW },
    );
    expect(refused.outcome).toEqual({
      kind: "refused",
      code: "evidence_chain_tampered",
    });
    expect(refused.calls).toEqual([]);
  });
});
