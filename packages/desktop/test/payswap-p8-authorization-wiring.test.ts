/**
 * PaySwap P8 wave J **J-FIX-20**（handoff 2026-12-17 §1 —— desktop 启动转发法则）：
 * J-FIX-19 的 `requestAuthorizationIssuer` 选项在桌面启动（`installDesktopPayswapConnections`
 * ← main/index.ts 已供 `payswapApprovalRegistration.host`）与受监督运行时
 * （accountRuntimeWiring 的授权 face）都已存在，但装配半曾把该选项丢在半路 ——
 * 授权 handler 永不装配，桥的 request_authorization 恒答 reader_error（诚实但无用）。
 *
 * 本电池钉住（删除启动转发即红）：
 *
 * 1. **源码法则**：`installDesktopPayswapConnections` → `createPayswapDesktopAccountRuntime`
 *    的装配携带 `requestAuthorizationIssuer` 的条件展开（与 writeExecution 同款纪律）；
 *    受监督运行时侧的消费点（issueProposal 接线）原样保留。
 * 2. **生产入口装配臂**：经**生产入口** `installDesktopPayswapConnections`（真实键 store
 *    double + 真实凭据/连接 store 隔离 + ipcMain 注入 —— protocol-runtime-wiring 同款）
 *    装配出的受监督运行时，真实提示词经桥编译 → request_authorization → proposal_issued
 *    → 渲染卡面真实 approve → 真实 grant → 写面对账 —— 桌面启动半断开 = reader_error。
 * 3. **fail-closed 对照臂**：启动不给发卡半 = 桥的授权 face 不接线 —— 诚实 reader_error
 *    （J-FIX-19 法则原样；绝不静默挂起）。
 * 4. **受信卡目标绑定（§2）**：发卡半的 webContentsId 由启动供给的解析面权威供给 ——
 *    两窗口各绑自己的卡、跨窗口解析被拒、重开窗口绑新 id、不可解析 = 不发卡
 *    （card_target_unresolved —— 固定窗口 id 永不回到发卡半）。
 * 5. **执行状态属主圈定（§2）**：durable 属主证据（规划提交的 workspaceId = 批准
 *    grant 的工作区，host 权威派生）先于过滤与限量 —— 属主工作区重启后仍可见、
 *    跨工作区恒不可见（诚实 fail-closed）。
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  buildPayswapAuthorizationCardPayload,
  createPayswapCardInstanceChallengeStore,
  createPayswapDesktopApprovalHost,
  createPayswapReaderBridgeClient,
  payswapTupleDigest,
  type PayswapCardInstanceChallengeStore,
  type PayswapIntentScopeResolution,
  type PayswapProviderSubmission,
} from "@zcode/shared/payswap";
import { setDataBaseDir } from "@zcode/services/node";
import {
  installDesktopPayswapConnections,
} from "../src/main/payswap/index.js";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  ipcMain: { handle: () => {}, removeHandler: () => {} },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => "",
  },
  webContents: { fromId: () => undefined },
}));

const NOW = "2026-12-15T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const INTENT_ID = "77777880-7777-7e70-9abc-0000000000a2";
const CONNECTION_ID = "conn-collect-1";
const ACCOUNT_ID = "acct_1Collect";
const TRUSTED_URL = "http://localhost:5173/index.html";
const SCOPE: PayswapIntentScopeResolution = {
  principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  workspaceKey: "ws-direct-law",
};
const CREATED_DIRS: string[] = [];

afterAll(() => {
  for (const dir of CREATED_DIRS) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

// ---------------------------------------------------------------------------
// 源码法则（全平台；删除启动转发即红）
// ---------------------------------------------------------------------------

describe("J-FIX-20 — the desktop startup forward carries the issuer into the supervised runtime (source law)", () => {
  const testsDir = dirname(fileURLToPath(import.meta.url));
  const bootstrapSource = readFileSync(join(testsDir, "..", "src", "main", "payswap", "desktopPayswapBootstrap.ts"), "utf8");
  const wiringSource = readFileSync(join(testsDir, "..", "src", "main", "payswap", "accountRuntimeWiring.ts"), "utf8");

  it("installDesktopPayswapConnections forwards requestAuthorizationIssuer into createPayswapDesktopAccountRuntime with the same conditional-spread discipline as writeExecution", () => {
    const spread =
      /\.\.\.\(options\.requestAuthorizationIssuer !== undefined\s*\?\s*\{\s*requestAuthorizationIssuer: options\.requestAuthorizationIssuer\s*\}\s*:\s*\{\}\)/;
    expect(bootstrapSource, "the startup forward must exist").toMatch(spread);
    // 恰一（漏转发 = 授权 face 不接线；双份 = 第二装配面 —— 都不是本法则）。
    expect(bootstrapSource.match(new RegExp(spread.source, "g"))).toHaveLength(1);
    // 选项面声明原样保留（启动侧的注入类型）。
    expect(bootstrapSource).toMatch(/requestAuthorizationIssuer\?: Pick<PayswapDesktopApprovalHost, "issueProposal">;/);
  });

  it("accountRuntimeWiring keeps consuming the issuer for the bridge's request_authorization face (J-FIX-19 law intact)", () => {
    expect(wiringSource).toMatch(/issueProposal: options\.requestAuthorizationIssuer!\.issueProposal/);
  });
});

// ---------------------------------------------------------------------------
// 生产入口装配臂（真实 installDesktopPayswapConnections → 桥旅程）
// ---------------------------------------------------------------------------

function safeStorageDouble() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (plain: string) => Buffer.from(plain, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8"),
  };
}

function fakeIpcMain() {
  return {
    handlers: new Map<string, unknown>(),
    handle(channel: string, handler: unknown) {
      this.handlers.set(channel, handler);
    },
    removeHandler(channel: string) {
      this.handlers.delete(channel);
    },
  };
}

/** 生产入口装配（protocol-runtime-wiring 同款隔离；发卡半 = 真实批准 host）。
 *  J-FIX-20 §2 注入面：resolveCardTarget（受信卡目标解析）、intentIds（多 intent
 *  臂的 id 序列）、reuseDir（重启臂 —— 同一 durable 根的第二个监督运行时）。 */
function assembleStartupJourney(options: {
  withIssuer: boolean;
  resolveCardTarget?: (
    input: { sessionId: string; workspaceKey: string },
  ) => number | null | Promise<number | null>;
  intentIds?: readonly string[];
  reuseDir?: string;
}) {
  const dir = options.reuseDir ?? mkdtempSync(join(tmpdir(), "payswap-p8-startup-forward-"));
  if (options.reuseDir === undefined) CREATED_DIRS.push(dir);
  setDataBaseDir(dir);
  const senderRecord = {
    providerId: "stripe",
    connectionId: CONNECTION_ID,
    schemaVersion: 1,
    revision: 2,
    declaredAt: NOW,
    evidence: { kind: "read-back", outcomeKind: "verified", providerAccountId: ACCOUNT_ID, hasCapabilityEvidence: true },
    operations: [
      {
        operation: "collections.create",
        status: "enabled",
        restrictions: [
          { kind: "currency", allow: ["USD"] },
          { kind: "purpose", allow: ["business_payment"] },
        ],
      },
    ],
  } as never;
  const submitted: Array<Record<string, unknown>> = [];
  const intentIds = [...(options.intentIds ?? [INTENT_ID])];
  const { store: challengeStore, issued: issuedChallenges } = challengeCapturingStore();
  const approvalHost = createPayswapDesktopApprovalHost({
    getMainWindowFrameUrl: () => TRUSTED_URL,
    financialMode: () => ({ active: true }),
    now: () => NOW_MS,
    challengeStore,
  });
  const ipcMain = fakeIpcMain();
  const installation = installDesktopPayswapConnections({
    getMainWindowFrameUrl: () => TRUSTED_URL,
    ipcMain: ipcMain as never,
    platform: "linux",
    safeStorage: safeStorageDouble(),
    keyStoreDependencies: {
      resolveKeyStorePath: () => join(dir, "payswap-psp-safe-storage-key"),
      readFile: async (path) => {
        try {
          return await readFile(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        }
      },
      writeFile: async (path, data) => {
        await writeFile(path, data, { mode: 0o600 });
      },
    },
    runtimeDependencies: {
      resolveStorePath: () => join(dir, "payswap-connections.json"),
      apiClient: {
        async request() {
          throw new Error("unexpected provider transport call");
        },
      },
      mintConnectionId: () => "77777777-7777-4777-8777-777777777777",
    },
    intentResolvers: {
      resolvePrincipal: (sessionId: string) =>
        sessionId === "sess-direct-law" || sessionId === "sess-w7" || sessionId === "sess-w9"
          ? SCOPE
          : null,
      resolveSenderCapability: (senderConnectionId: string) =>
        senderConnectionId === CONNECTION_ID ? senderRecord : null,
      resolveRecipientEvidence: () => null,
    },
    intentRuntimeOptions: {
      now: () => NOW,
      idMinter: () => {
        const id = intentIds.shift();
        if (id === undefined) throw new Error("intent id sequence exhausted");
        return id;
      },
    },
    ...(options.withIssuer ? { requestAuthorizationIssuer: approvalHost } : {}),
    ...(options.resolveCardTarget !== undefined
      ? { resolveCardTarget: options.resolveCardTarget }
      : {}),
    writeExecution: {
      now: () => NOW,
      grantLedger: () => approvalHost.grantLedger(),
      approvalProposals: () => approvalHost.proposals(),
      resolveAdapterRegistry: () => {
        const registry = {
          resolve: (provider: string) =>
            provider === "stripe"
              ? {
                  provider: "stripe",
                  async submit(command: PayswapProviderSubmission) {
                    submitted.push(command as unknown as Record<string, unknown>);
                    return {
                      kind: "submitted" as const,
                      providerRef: { canonicalKind: "collection" as const, providerObjectId: "cs_test_startup" },
                      providerStatus: "open" as const,
                      acknowledgedAt: NOW,
                    };
                  },
                  async readBack() {
                    return {
                      kind: "settled" as const,
                      providerRef: { canonicalKind: "collection" as const, providerObjectId: "cs_test_startup" },
                      providerStatus: "succeeded" as const,
                      settledAt: NOW,
                      settledAmount: { value: "25.00", currency: "USD" },
                    };
                  },
                }
              : null,
          supports: (provider: string, operation: string) =>
            provider === "stripe" && operation === "collections.create",
        } as never;
        return registry;
      },
      resolveConnectionFacts: (connectionId: string) =>
        connectionId === CONNECTION_ID
          ? {
              mode: "test" as const,
              providerId: "stripe",
              status: "connected" as const,
              capability: senderRecord,
            }
          : null,
      resolveBeneficiary: async () => null,
    },
    e2eBridgeEnabled: false,
  });
  const [serverPort, clientPort] = pairedPorts();
  const server = installation.runtime.serve(serverPort);
  const client = createPayswapReaderBridgeClient({ port: clientPort, timeoutMs: 5_000 });
  return { submitted, approvalHost, issuedChallenges, installation, server, client, dir };
}

/** seam 臂的进程内桥端口对（direct-decision 电池同款 helper）。 */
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

describe("J-FIX-20 — the production startup assembly drives the authorization journey (behavioral)", () => {
  it("request_authorization through the production entry assembly issues one real card; a real approval mints the grant and the write face reconciles $25.00", async () => {
    const { submitted, approvalHost, issuedChallenges, installation, server, client, dir } = assembleStartupJourney({
      withIssuer: true,
      // J-FIX-20（§2）：测试单窗口面 —— 卡绑定到解析出的 webContentsId。
      resolveCardTarget: () => 1,
    });
    try {
      void dir;
      const compiled = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-direct-law",
        SCOPE,
      );
      expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
      if (compiled.kind !== "compiled") return;
      const issued = await client.requestAuthorization(compiled.intentId, "sess-direct-law", SCOPE);
      expect((issued as { kind?: string }).kind, JSON.stringify(issued)).toBe("proposal_issued");
      const wire = issued as { kind: "proposal_issued"; proposalId: string; operationKey: string; digest: string };
      expect(approvalHost.proposals()).toHaveLength(1);
      // 渲染卡面真实 approve（卡实例存储签发的 {challengeId, secret} —— 与受信 renderer
      // 卡面持有的一对完全一致；测试扮演卡实例，生产代码零改动）。
      expect(issuedChallenges).toHaveLength(1);
      const challenge = issuedChallenges[0]!;
      expect(challenge.proposalId).toBe(wire.proposalId);
      const card = buildPayswapAuthorizationCardPayload({ proposal: approvalHost.proposals()[0]!, challenge });
      expect(card.summary).toBe("Receive USD 25.00");
      expect(card.authorization).toMatchObject({
        checkout: { provider: "stripe", environment: "sandbox", captureMethod: "automatic",
          feeScope: "payswap", usage: "single" },
        fees: { maxTotalFees: "0.00" }, expiresAt: approvalHost.proposals()[0]!.expiresAt,
      });
      const verdict = approvalHost.handleApprovalResolution({
        ipcEvent: trustedCardFrameEvent(),
        payload: {
          proposalId: wire.proposalId,
          challengeId: challenge.challengeId,
          challengeSecret: challenge.secret,
          decision: "approve",
        },
      });
      expect(verdict.status, JSON.stringify(verdict)).toBe("approved");
      const grants = approvalHost.grants();
      expect(grants).toHaveLength(1);
      const grant = grants[0]!;
      const originalRequest = {
          contractVersion: "5.2.0",
          operation: "collections.create",
          provider: "stripe",
          environment: "sandbox",
          principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: SCOPE.workspaceKey },
          account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 2 },
          subject: { kind: "new_collection", money: { value: "25.00", currency: "USD" }, captureMethod: "automatic" },
          fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
          intent: {
            intentId: compiled.intentId,
            intentRevision: 1,
            routeId: `direct:${compiled.intentId}`,
            legId: `leg-direct:${compiled.intentId}`,
            factsDigest: wire.digest,
          },
          authorization: {
            authorizationId: grant.authorizationId,
            grantId: grant.authorizationId,
            grantSequence: grant.sequence,
          },
          approval: { approvalId: wire.proposalId, cardDigest: payswapTupleDigest(grant.tuple) },
          idempotency: { key: wire.operationKey, derivationVersion: 1 },
          requestedAt: NOW,
      } as const;
      for (const change of [
        { subject: { ...originalRequest.subject, captureMethod: "manual" } },
        { fees: { ...originalRequest.fees, basis: "host-estimated", amount: { value: "0.50", currency: "USD" } } },
        { environment: "live" },
      ]) {
        const refused = await client.submitProviderWrite(
          { ...originalRequest, ...change } as never, "sess-direct-law", SCOPE,
        );
        expect(refused).toMatchObject({ kind: "refused" });
        expect(submitted).toHaveLength(0);
      }
      const continuation = { contractVersion: "5.2.0", proposalId: wire.proposalId } as const;
      const outcome = await client.submitProviderWrite(continuation, "sess-direct-law", SCOPE);
      expect(outcome.kind === "reconciled" || outcome.kind === "executed", JSON.stringify(outcome)).toBe(true);
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toMatchObject({ amount: { value: "25.00", currency: "USD" }, captureMethod: "automatic" });
      for (let read = 0; read < 2; read++) {
        expect(await client.getExecutionStatus({ intentId: compiled.intentId }, "sess-direct-law", SCOPE))
          .toMatchObject({ kind: "execution_status", items: [{ status: "settled", idempotencyKey: wire.operationKey }] });
      }
      const repeat = await client.submitProviderWrite(continuation, "sess-direct-law", SCOPE);
      expect(repeat).toMatchObject({ kind: "executed", finalStatus: { status: "settled" } });
      expect(submitted).toHaveLength(1);
      expect(approvalHost.grants()).toHaveLength(1);
    } finally {
      client.dispose();
      server.stop();
      installation.registration.unregister();
    }
  });

  it("without the issuer the startup assembly honestly answers reader_error for request_authorization (fail-closed control arm)", async () => {
    const { approvalHost, installation, server, client } = assembleStartupJourney({ withIssuer: false });
    try {
      expect(approvalHost.proposals()).toHaveLength(0);
      await expect(
        client.requestAuthorization(INTENT_ID, "sess-direct-law", SCOPE),
      ).rejects.toMatchObject({ code: "reader_error" });
      expect(approvalHost.proposals()).toHaveLength(0);
    } finally {
      client.dispose();
      server.stop();
      installation.registration.unregister();
    }
  });

  it("§2 window binding: two windows bind their own cards — a cross-window approval is sender_rejected, the owning window approves", async () => {
    const { approvalHost, issuedChallenges, installation, server, client } = assembleStartupJourney({
      withIssuer: true,
      intentIds: [INTENT_ID, "77777880-7777-7e70-9abc-0000000000a3"],
      resolveCardTarget: (input) =>
        input.sessionId === "sess-w7" ? 7 : input.sessionId === "sess-w9" ? 9 : null,
    });
    try {
      const compiledA = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-w7",
        SCOPE,
      );
      expect(compiledA.kind, JSON.stringify(compiledA)).toBe("compiled");
      if (compiledA.kind !== "compiled") return;
      const issuedA = (await client.requestAuthorization(compiledA.intentId, "sess-w7", SCOPE)) as {
        kind?: string;
        proposalId?: string;
      };
      expect(issuedA.kind).toBe("proposal_issued");
      const compiledB = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-w9",
        SCOPE,
      );
      expect(compiledB.kind, JSON.stringify(compiledB)).toBe("compiled");
      if (compiledB.kind !== "compiled") return;
      const issuedB = (await client.requestAuthorization(compiledB.intentId, "sess-w9", SCOPE)) as {
        kind?: string;
        proposalId?: string;
      };
      expect(issuedB.kind).toBe("proposal_issued");
      // 两卡各自绑定自己的窗口（challenge 骑卡 —— 签发时的卡实例 webContentsId）。
      expect(issuedChallenges).toHaveLength(2);
      expect(issuedChallenges[0]?.webContentsId).toBe(7);
      expect(issuedChallenges[1]?.webContentsId).toBe(9);
      expect(issuedChallenges[0]?.proposalId).toBe(issuedA.proposalId);
      expect(issuedChallenges[1]?.proposalId).toBe(issuedB.proposalId);

      // 跨窗口解析：卡 A 的挑战从窗口 9 提交 → sender_rejected（bearer 不符）→ 零 grant。
      const cross = approvalHost.handleApprovalResolution({
        ipcEvent: trustedCardFrameEvent(9),
        payload: {
          proposalId: issuedA.proposalId,
          challengeId: issuedChallenges[0]?.challengeId,
          challengeSecret: issuedChallenges[0]?.secret,
          decision: "approve",
        },
      });
      expect(cross.status, JSON.stringify(cross)).toBe("sender_rejected");
      expect(approvalHost.grants()).toHaveLength(0);

      // 属主窗口：卡 A 的挑战从窗口 7 提交 → approved → 恰一 grant。
      const own = approvalHost.handleApprovalResolution({
        ipcEvent: trustedCardFrameEvent(7),
        payload: {
          proposalId: issuedA.proposalId,
          challengeId: issuedChallenges[0]?.challengeId,
          challengeSecret: issuedChallenges[0]?.secret,
          decision: "approve",
        },
      });
      expect(own.status, JSON.stringify(own)).toBe("approved");
      expect(approvalHost.grants()).toHaveLength(1);
    } finally {
      client.dispose();
      server.stop();
      installation.registration.unregister();
    }
  });

  it("§2 window binding: a reopened window binds the new card to the new webContentsId; the stale window id is rejected", async () => {
    const windows = { current: 7 };
    const { approvalHost, issuedChallenges, installation, server, client } = assembleStartupJourney({
      withIssuer: true,
      intentIds: [INTENT_ID, "77777880-7777-7e70-9abc-0000000000a3"],
      resolveCardTarget: (input) => (input.sessionId === "sess-w7" ? windows.current : null),
    });
    try {
      const compiledA = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-w7",
        SCOPE,
      );
      expect(compiledA.kind, JSON.stringify(compiledA)).toBe("compiled");
      if (compiledA.kind !== "compiled") return;
      const issuedA = (await client.requestAuthorization(compiledA.intentId, "sess-w7", SCOPE)) as {
        kind?: string;
        proposalId?: string;
      };
      expect(issuedA.kind).toBe("proposal_issued");
      // 重开窗口：同一 session 的受信窗口 id 变化（解析面权威供给新 id）。
      windows.current = 12;
      const compiledB = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-w7",
        SCOPE,
      );
      expect(compiledB.kind, JSON.stringify(compiledB)).toBe("compiled");
      if (compiledB.kind !== "compiled") return;
      const issuedB = (await client.requestAuthorization(compiledB.intentId, "sess-w7", SCOPE)) as {
        kind?: string;
        proposalId?: string;
      };
      expect(issuedB.kind).toBe("proposal_issued");
      expect(issuedChallenges).toHaveLength(2);
      expect(issuedChallenges[0]?.webContentsId).toBe(7);
      expect(issuedChallenges[1]?.webContentsId).toBe(12);

      // 旧窗口 id（已重开）的解析 = sender_rejected；新窗口 id = approved。
      const stale = approvalHost.handleApprovalResolution({
        ipcEvent: trustedCardFrameEvent(7),
        payload: {
          proposalId: issuedB.proposalId,
          challengeId: issuedChallenges[1]?.challengeId,
          challengeSecret: issuedChallenges[1]?.secret,
          decision: "approve",
        },
      });
      expect(stale.status, JSON.stringify(stale)).toBe("sender_rejected");
      const reopened = approvalHost.handleApprovalResolution({
        ipcEvent: trustedCardFrameEvent(12),
        payload: {
          proposalId: issuedB.proposalId,
          challengeId: issuedChallenges[1]?.challengeId,
          challengeSecret: issuedChallenges[1]?.secret,
          decision: "approve",
        },
      });
      expect(reopened.status, JSON.stringify(reopened)).toBe("approved");
      expect(approvalHost.grants()).toHaveLength(1);
    } finally {
      client.dispose();
      server.stop();
      installation.registration.unregister();
    }
  });

  it("§2 window binding: an unresolvable card target issues no card (typed card_target_unresolved)", async () => {
    const { approvalHost, issuedChallenges, installation, server, client } = assembleStartupJourney({
      withIssuer: true,
      resolveCardTarget: () => null,
    });
    try {
      // 先编译真实提示词（授权面先派生 direct 决策，后走发卡半 —— 卡目标门在发卡半）。
      const compiled = await client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-direct-law",
        SCOPE,
      );
      expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
      if (compiled.kind !== "compiled") return;
      const issued = (await client.requestAuthorization(compiled.intentId, "sess-direct-law", SCOPE)) as {
        kind?: string;
        refusal?: { code?: string };
      };
      expect(issued.kind).toBe("refused");
      expect(issued.refusal?.code).toBe("card_target_unresolved");
      // 不发卡：零 proposal、零 challenge（属主窗口不可解析 = 永不落到猜测的窗口）。
      expect(approvalHost.proposals()).toHaveLength(0);
      expect(issuedChallenges).toHaveLength(0);
    } finally {
      client.dispose();
      server.stop();
      installation.registration.unregister();
    }
  });

  it("§2 execution status: durable workspace ownership scopes the projection — visible to the owning workspace after restart, invisible cross-workspace", async () => {
    const first = assembleStartupJourney({ withIssuer: true, resolveCardTarget: () => 1 });
    let wire: { proposalId: string; operationKey: string; digest: string } | null = null;
    try {
      const compiled = await first.client.compileIntent(
        {
          description: "Create a $25 payment request using my Stripe account.",
          kind: "collect",
          amount: "25.00",
          currency: "USD",
          senderConnectionId: CONNECTION_ID,
          purpose: { code: "business_payment" },
          operation: "collections.create",
        },
        "sess-direct-law",
        SCOPE,
      );
      expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
      if (compiled.kind !== "compiled") return;
      const issued = (await first.client.requestAuthorization(compiled.intentId, "sess-direct-law", SCOPE)) as {
        kind?: string;
        proposalId?: string;
        operationKey?: string;
        digest?: string;
      };
      expect(issued.kind).toBe("proposal_issued");
      wire = { proposalId: issued.proposalId!, operationKey: issued.operationKey!, digest: issued.digest! };
      const verdict = first.approvalHost.handleApprovalResolution({
        ipcEvent: trustedCardFrameEvent(1),
        payload: {
          proposalId: issued.proposalId,
          challengeId: first.issuedChallenges[0]?.challengeId,
          challengeSecret: first.issuedChallenges[0]?.secret,
          decision: "approve",
        },
      });
      expect(verdict.status, JSON.stringify(verdict)).toBe("approved");
      const grant = first.approvalHost.grants()[0]!;
      const outcome = await first.client.submitProviderWrite(
        {
          contractVersion: "5.2.0",
          operation: "collections.create",
          provider: "stripe",
          environment: "sandbox",
          principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: SCOPE.workspaceKey },
          account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 2 },
          subject: { kind: "new_collection", money: { value: "25.00", currency: "USD" }, captureMethod: "automatic" },
          fees: { basis: "none", amount: { value: "0.00", currency: "USD" }, disclosedAt: NOW },
          intent: {
            intentId: compiled.intentId,
            intentRevision: 1,
            routeId: `direct:${compiled.intentId}`,
            legId: `leg-direct:${compiled.intentId}`,
            factsDigest: wire.digest,
          },
          authorization: {
            authorizationId: grant.authorizationId,
            grantId: grant.authorizationId,
            grantSequence: grant.sequence,
          },
          approval: { approvalId: issued.proposalId!, cardDigest: payswapTupleDigest(grant.tuple) },
          idempotency: { key: issued.operationKey!, derivationVersion: 1 },
          requestedAt: NOW,
        } as never,
        "sess-direct-law",
        SCOPE,
      );
      expect(outcome.kind === "reconciled" || outcome.kind === "executed", JSON.stringify(outcome)).toBe(true);
    } finally {
      first.client.dispose();
      first.server.stop();
      first.installation.registration.unregister();
      // 重启前释放 durable 根（sqlite 单写者 —— WAL 句柄随 dispose 关闭）。
      first.installation.runtime.dispose();
    }

    // 重启：同一 durable 根的全新监督运行时（意图注册表为空 —— 属主证据住 durable 半：
    // 规划提交的 workspaceId = 批准 grant 的工作区，host 权威派生）。
    const second = assembleStartupJourney({ withIssuer: false, reuseDir: first.dir });
    try {
      const status = (await second.client.getExecutionStatus(
        { intentId: INTENT_ID },
        "sess-direct-law",
        SCOPE,
      )) as { kind?: string; items?: Array<{ idempotencyKey?: string; legId?: string }> };
      expect(status.kind, JSON.stringify(status)).toBe("execution_status");
      expect(status.items).toHaveLength(1);
      expect(status.items?.[0]?.idempotencyKey).toBe(wire?.operationKey);
      expect(status.items?.[0]?.legId).toBe(`leg-direct:${INTENT_ID}`);

      // 跨工作区：同一桌面、同一 durable 记录 —— 另一工作区恒不可见（不泄露存在性）。
      const statusOther = (await second.client.getExecutionStatus(
        { intentId: INTENT_ID },
        "sess-other",
        { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: "ws-other-law" },
      )) as { kind?: string; items?: unknown[] };
      expect(statusOther.kind).toBe("execution_status");
      expect(statusOther.items).toHaveLength(0);
    } finally {
      second.client.dispose();
      second.server.stop();
      second.installation.registration.unregister();
      second.installation.runtime.dispose();
    }
  });
});

/** 真实卡面解析的 IPC 事件形状（senderFrame 与 mainFrame 引用同一 —— Electron 语义）。 */
function trustedCardFrameEvent(webContentsId = 1) {
  const mainFrame = { url: TRUSTED_URL };
  return { sender: { id: webContentsId, mainFrame }, senderFrame: mainFrame };
}

/** 卡实例 challenge 的受信 renderer 侧登记面（§1.6.2 item 1 —— challenge 骑卡）：
 *  原样转发到真实卡实例存储，并留存签发结果（含卡实例 webContentsId —— 卡面绑定
 *  的权威观察面）供卡面解析臂使用。 */
function challengeCapturingStore(): {
  store: PayswapCardInstanceChallengeStore;
  issued: Array<{ proposalId: string; challengeId: string; secret: string; webContentsId: number }>;
} {
  const inner = createPayswapCardInstanceChallengeStore({ now: () => NOW_MS });
  const issued: Array<{ proposalId: string; challengeId: string; secret: string; webContentsId: number }> = [];
  const store: PayswapCardInstanceChallengeStore = {
    issue(input) {
      const challenge = inner.issue(input);
      if (challenge !== null) {
        issued.push({
          proposalId: input.proposalId,
          challengeId: challenge.challengeId,
          secret: challenge.secret,
          webContentsId: input.bearer.webContentsId,
        });
      }
      return challenge;
    },
    resolve(input) {
      return inner.resolve(input);
    },
    invalidateProposal(proposalId: string) {
      inner.invalidateProposal(proposalId);
    },
    pendingCount() {
      return inner.pendingCount();
    },
  };
  return { store, issued };
}
