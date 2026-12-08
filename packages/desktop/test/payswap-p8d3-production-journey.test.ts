/**
 * PaySwap P8 wave D3 —— desktop 生产装配拥有权的真实装配旅程（shared CONTRACT
 * 「P8 wave D3」；desktop-payswap CONTRACT D3；2026-12-06 立法；RED 电池先行）。
 *
 * 证明的路径（零绕过装配；仅 Electron 门面与键 store 路径是注入面，账户/payaso
 * services 全部真实）：
 * `installDesktopPayswapConnections`（main/index.ts 的同一调用）→ 受监督运行时 →
 * `runtime.durableState`（createPayswapDurableStateProduction）→ 固定路径
 * `<CLI 数据根>/payswap/payswap-state.sqlite`。
 *
 * 被测法则：
 * 1. **桌面拥有权与固定路径**：安装即拥有恰一 production 装配；databasePath =
 *    `getZCodeDataRootDir()/payswap/payswap-state.sqlite`（setDataBaseDir 之后
 *    惰性解析）；store 文件真实创建。
 * 2. **重启存活**：close 后重装同数据根 → 意图与证据原样可读（同一库、无第二条
 *    写入路径）。
 * 3. **生产对账（真实 durable 账本）**：reconcileExecution 消费装配绑定的 durable
 *    证据、追加 read-back + reconciliation-verdict。
 * 4. **篡改 fail-closed**：裸 sqlite 改 payload → readEvidence 拒绝；生产对账
 *    typed 拒绝且零 read-back 端口调用。
 *
 * RED（base 79c9af67）：运行时无 durableState 面 / createPayswapDurableStateProduction
 * 尚未导出 —— 本电池以装配面缺席失败呈现（诚实 RED）。
 */

import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { IpcMain } from "electron";
import { setDataBaseDir } from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installDesktopPayswapConnections } from "../src/main/payswap/index.js";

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

const NOW = "2026-12-06T11:00:00.000Z";
const createdDirs: string[] = [];
const installations: Array<ReturnType<typeof installDesktopPayswapConnections>> = [];

afterEach(async () => {
  for (const installation of installations.splice(0)) installation.runtime.dispose();
  setDataBaseDir(null);
  vi.restoreAllMocks();
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fakeIpcMain(): Pick<IpcMain, "handle" | "removeHandler"> {
  return { handle: () => undefined, removeHandler: () => undefined };
}

async function freshDataBaseDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p8d3-desktop-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  return dir;
}

function install(): ReturnType<typeof installDesktopPayswapConnections> {
  const installation = installDesktopPayswapConnections({
    getMainWindowFrameUrl: () => "http://localhost:5173/index.html",
    ipcMain: fakeIpcMain(),
    // 键 store 不触达（本电池只证明 durable 装配拥有权；enabled=false 时 safeStorage 拒绝）。
    keyStoreDependencies: {
      resolveKeyStorePath: () => join(tmpdir(), "payswap-p8d3-unused-key-store"),
      readFile: async () => null,
      writeFile: async () => undefined,
    },
  });
  installations.push(installation);
  return installation;
}

function appendAuthorization(
  evidence: ReturnType<typeof install>["runtime"]["durableState"]["evidence"],
  authorizationId: string,
): void {
  expect(
    evidence.append({
      kind: "authorization-consumed",
      at: NOW,
      operationId: "op-p8d3-d",
      authorizationId,
      payerPartyKey: "principal-d",
    }),
  ).toMatchObject({ status: "appended" });
}

function appendSubmission(
  evidence: ReturnType<typeof install>["runtime"]["durableState"]["evidence"],
  authorizationId: string,
  legId: string,
  idempotencyKey: string,
): void {
  expect(
    evidence.append({
      kind: "leg-submitted",
      at: NOW,
      operationId: "op-p8d3-d",
      legId,
      idempotencyKey,
      authorizationId,
      payerPartyKey: "principal-d",
      providerOperation: "collections.read",
      amount: { value: "10.00", currency: "USD" },
    }),
  ).toMatchObject({ status: "appended" });
}

describe("P8 wave D3 — desktop production durable assembly", () => {
  it("D3-D1: the real install surface owns the production assembly at the CLI data root", async () => {
    const dataBaseDir = await freshDataBaseDir();
    const installation = install();
    const durableState = installation.runtime.durableState;
    const expectedPath = join(dataBaseDir, ".zcode", "payswap", "payswap-state.sqlite");
    expect(durableState.databasePath).toBe(expectedPath);
    expect(existsSync(expectedPath)).toBe(true);
    expect(durableState.readEvidence()).toEqual({ status: "ok", records: [] });
  });

  it("D3-D2: intents and evidence survive a runtime restart through a fresh install of the same data root", async () => {
    await freshDataBaseDir();
    const first = install();
    expect(
      first.runtime.durableState.store.declareIntent({
        principalId: "principal-d",
        intentId: "intent-p8d3-d",
        intentRevision: 1,
        factsDigest: "facts-p8d3-d",
        declaredAt: NOW,
      }),
    ).toMatchObject({ status: "declared" });
    appendAuthorization(first.runtime.durableState.evidence, "auth-p8d3-d");
    appendSubmission(first.runtime.durableState.evidence, "auth-p8d3-d", "leg-d-1", "key-d-1");
    const before = first.runtime.durableState.readEvidence();
    expect(before.status).toBe("ok");
    first.runtime.dispose();
    installations.splice(installations.indexOf(first), 1);

    const second = install();
    expect(second.runtime.durableState.store.listIntents({ principalId: "principal-d" })).toEqual([
      {
        principalId: "principal-d",
        intentId: "intent-p8d3-d",
        intentRevision: 1,
        factsDigest: "facts-p8d3-d",
        declaredAt: NOW,
      },
    ]);
    expect(second.runtime.durableState.readEvidence()).toEqual(before);
  });

  it("D3-D3: production reconciliation consumes the durable ledger and appends read-back/verdict events", async () => {
    await freshDataBaseDir();
    const installation = install();
    const durableState = installation.runtime.durableState;
    appendAuthorization(durableState.evidence, "auth-p8d3-d");
    appendSubmission(durableState.evidence, "auth-p8d3-d", "leg-d-1", "key-d-1");
    const calls: string[] = [];
    const reconciled = await durableState.reconcileExecution({
      readBack: {
        readBackLeg: async ({ idempotencyKey }) => {
          calls.push(idempotencyKey);
          // P8 §2B：settled 主张携带实际结算额（该腿期望金额 —— appendSubmission 的 amount）。
          return {
            kind: "settled",
            providerRef: "provider-d-1",
            settledAt: NOW,
            settledAmount: { value: "10.00", currency: "USD" },
          };
        },
      },
      now: NOW,
    });
    expect(reconciled).toMatchObject({
      kind: "reconciled",
      legs: [{ legId: "leg-d-1", idempotencyKey: "key-d-1", verdict: "settled", contradiction: false }],
    });
    expect(calls).toEqual(["key-d-1"]);
    const records = durableState.readEvidence();
    expect(records.status).toBe("ok");
    if (records.status !== "ok") return;
    expect(records.records.map((record) => record.kind)).toEqual([
      "authorization-consumed",
      "leg-submitted",
      "read-back",
      "reconciliation-verdict",
    ]);
  });

  it("D3-D4: tampering the desktop-owned sqlite fails closed — reconciliation refuses with zero read-back calls", async () => {
    const dataBaseDir = await freshDataBaseDir();
    const installation = install();
    const durableState = installation.runtime.durableState;
    appendAuthorization(durableState.evidence, "auth-p8d3-d");
    appendSubmission(durableState.evidence, "auth-p8d3-d", "leg-d-1", "key-d-1");
    const databasePath = join(dataBaseDir, ".zcode", "payswap", "payswap-state.sqlite");
    installation.runtime.dispose();
    installations.splice(installations.indexOf(installation), 1);

    const raw = new DatabaseSync(databasePath);
    try {
      const row = raw.prepare("SELECT payload FROM payswap_evidence WHERE seq = 1").get() as
        | { payload: string }
        | undefined;
      expect(row).toBeDefined();
      if (row === undefined) return;
      raw.prepare("UPDATE payswap_evidence SET payload = ? WHERE seq = 1").run(
        row.payload.replace('"at":"', '"at":"tampered-'),
      );
    } finally {
      raw.close();
    }

    const reopened = install();
    expect(reopened.runtime.durableState.readEvidence()).toEqual({
      status: "refused",
      code: "evidence_chain_tampered",
    });
    const calls: string[] = [];
    const refused = await reopened.runtime.durableState.reconcileExecution({
      readBack: {
        readBackLeg: async ({ idempotencyKey }) => {
          calls.push(idempotencyKey);
          return { kind: "settled", providerRef: "must-not-be-asked", settledAt: NOW };
        },
      },
      now: NOW,
    });
    expect(refused).toEqual({ kind: "refused", code: "evidence_chain_tampered" });
    expect(calls).toHaveLength(0);
  });
});
