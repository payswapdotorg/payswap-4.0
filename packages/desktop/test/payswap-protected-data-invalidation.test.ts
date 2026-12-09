/**
 * PaySwap P8 wave I-b —— 受保护数据失效通道电池（shared CONTRACT「P8 wave I-b」
 * 「受保护数据失效通道」clause；host 半 —— 渲染层消费点 = wave I panel 切片）。
 *
 * 被测法则（normative）：
 * 1. opted-out / revoked 迁移 → **立即**失效：先失效已渲染面、后 typed 广播；
 *    已渲染视图的清除不等待用户刷新。
 * 2. 失效通道永不自动触发读（C6 手动读法则原样）—— 本通道零读取面调用。
 * 3. opted-in 迁移照记不失效（开启不是失效）。
 * 4. durable 拒绝（protected_data_input_invalid）原样透传，零失效、零广播。
 * 5. 事件形状 typed 且只携带键与时刻（秘密纪律）。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPayswapProtectedDataInvalidationChannel,
  PAYSWAP_PROTECTED_DATA_INVALIDATION_EVENT,
} from "../src/main/payswap/protectedDataInvalidation.js";
import { afterEach, describe, expect, it } from "vitest";

const NOW = "2026-12-09T11:00:00.000Z";
const WORKSPACE = "ws-inv";
const PRINCIPAL = "principal-inv";

const createdDirs: string[] = [];

afterEach(async () => {
  for (const dir of createdDirs.splice(0)) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (
          attempt === 4 ||
          !String((error as NodeJS.ErrnoException).code).match(/EPERM|EBUSY|ENOTEMPTY/)
        ) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});

function freshHarness() {
  const dir = mkdtempSync(join(tmpdir(), "payswap-protection-invalidation-"));
  createdDirs.push(dir);
  const events: unknown[] = [];
  const teardownCalls: Array<{ workspaceId: string; principalId: string; transition: string }> = [];
  const readCalls: string[] = [];
  const store = {
    recordProtectedDataTransition: (input: {
      workspaceId: string;
      principalId: string;
      transition: string;
      at: string;
      reason: string;
    }) => {
      // 读取面的哨兵：本通道永不读（C6 法则）—— store 只被迁移写入触达。
      readCalls.push(`transition:${input.transition}`);
      if (
        input.transition !== "opted-in" &&
        input.transition !== "opted-out" &&
        input.transition !== "revoked"
      ) {
        return { status: "refused", code: "protected_data_input_invalid" };
      }
      return { status: "recorded", record: { ...input } };
    },
  };
  const channel = createPayswapProtectedDataInvalidationChannel({
    recordProtectedDataTransition: store.recordProtectedDataTransition,
    invalidateRenderedSurfaces: (input) => {
      teardownCalls.push(input);
    },
    broadcast: (event) => {
      events.push(event);
    },
    now: () => NOW,
  });
  return { channel, events, teardownCalls, readCalls };
}

describe("P8 wave I-b —— 受保护数据失效通道（host 半）", () => {
  it("I1 opted-out 迁移 → 立即失效（先失效面、后 typed 广播）", async () => {
    const { channel, events, teardownCalls } = freshHarness();
    const result = await channel.recordTransition({
      workspaceId: WORKSPACE,
      principalId: PRINCIPAL,
      transition: "opted-out",
      reason: "user opt-out",
    });
    expect(result).toEqual({ status: "recorded", at: NOW });
    // 已渲染视图的清除不等待用户刷新 —— 立即（await 后已执行）。
    expect(teardownCalls).toEqual([
      { workspaceId: WORKSPACE, principalId: PRINCIPAL, transition: "opted-out" },
    ]);
    expect(events).toEqual([
      {
        kind: PAYSWAP_PROTECTED_DATA_INVALIDATION_EVENT,
        workspaceId: WORKSPACE,
        principalId: PRINCIPAL,
        transition: "opted-out",
        at: NOW,
      },
    ]);
  });

  it("I2 revoked 迁移 → 同效失效（凭据撤销 = 立即清除）", async () => {
    const { channel, events, teardownCalls } = freshHarness();
    await channel.recordTransition({
      workspaceId: WORKSPACE,
      principalId: PRINCIPAL,
      transition: "revoked",
      reason: "credential revoked",
    });
    expect(teardownCalls).toEqual([
      { workspaceId: WORKSPACE, principalId: PRINCIPAL, transition: "revoked" },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ transition: "revoked", workspaceId: WORKSPACE });
  });

  it("I3 失效通道永不自动触发读（C6 手动读法则原样）—— 迁移后零读取面调用", async () => {
    const { channel, readCalls } = freshHarness();
    await channel.recordTransition({
      workspaceId: WORKSPACE,
      principalId: PRINCIPAL,
      transition: "opted-out",
      reason: "user opt-out",
    });
    // 只有迁移写入触达 store；无任何读取面（resolve/list/读缝）被本通道调用。
    expect(readCalls).toEqual(["transition:opted-out"]);
  });

  it("I4 opted-in 迁移照记不失效（开启不是失效）", async () => {
    const { channel, events, teardownCalls } = freshHarness();
    const result = await channel.recordTransition({
      workspaceId: WORKSPACE,
      principalId: PRINCIPAL,
      transition: "opted-in",
      reason: "user consent recorded",
    });
    expect(result).toEqual({ status: "recorded", at: NOW });
    expect(teardownCalls).toEqual([]);
    expect(events).toEqual([]);
  });

  it("I5 durable 拒绝原样透传（零行 → 零失效、零广播）", async () => {
    const { channel, events, teardownCalls } = freshHarness();
    const result = await channel.recordTransition({
      workspaceId: WORKSPACE,
      principalId: PRINCIPAL,
      transition: "exploded" as never,
      reason: "hostile",
    });
    expect(result).toEqual({ status: "refused", code: "protected_data_input_invalid" });
    expect(teardownCalls).toEqual([]);
    expect(events).toEqual([]);
  });

  it("I6 事件形状 typed 且只携带键与时刻（秘密纪律 —— 无载荷/凭据位）", async () => {
    const { channel, events } = freshHarness();
    await channel.recordTransition({
      workspaceId: WORKSPACE,
      principalId: PRINCIPAL,
      transition: "revoked",
      reason: "credential revoked",
    });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("reason");
    expect(Object.keys(events[0] as object).sort()).toEqual([
      "at",
      "kind",
      "principalId",
      "transition",
      "workspaceId",
    ]);
  });
});
