/**
 * PaySwap P8 hotfix（正式交接 §2 Finding E）—— 内部伪标识在生产解析面的
 * **不被接受**证明（desktop 生产 resolver 半）。
 *
 * 被测法则：参与方补偿 grant 的内部伪标识（`payswap-internal:participant:…`）
 * 永不被生产解析面当作真实身份/证据键解析 —— 传给生产意图证据解析半
 * （createPayswapProductionIntentResolvers → 真实收款方证据注册表 / 真实账户
 * 服务读取半）一律答 null（缺席即 typed 拒绝由编译/引擎裁决），绝不冒充已验证
 * 证据或已连接账户。
 */

import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPayswapInternalParticipantAccountRef,
  buildPayswapInternalParticipantEvidenceRef,
  PAYSWAP_PARTY_EVIDENCE_SOURCES,
} from "@zcode/shared/payswap";
import { setDataBaseDir } from "@zcode/services/node";
import { afterAll, describe, expect, it } from "vitest";
import {
  createPayswapProductionIntentResolvers,
  createPayswapRecipientEvidenceRegistry,
} from "../src/main/payswap/index.js";

const NOW_ISO = "2026-12-04T12:00:00.000Z";
const createdDirs: string[] = [];

afterAll(async () => {
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeResolvers() {
  // 纯内存面：数据基目录仅作解析基准（无磁盘触达 —— 注册表/解析半皆内存）。
  const dir = createdDirs[createdDirs.push(join(tmpdir(), "payswap-ws-e-resolver")) - 1];
  setDataBaseDir(dir);
  const registry = createPayswapRecipientEvidenceRegistry();
  const declared = registry.declare({
    kind: "verified-recipient",
    recipientId: "merchant-real",
    identity: {
      evidenceRef: "ev-merchant-real",
      source: PAYSWAP_PARTY_EVIDENCE_SOURCES[0]!,
      verifiedAt: NOW_ISO,
    },
    acceptances: [{ rail: { class: "card" } }],
    freshnessBoundMs: 3_600_000,
  });
  expect(declared.kind).toBe("declared");
  const resolvers = createPayswapProductionIntentResolvers({
    getAccountService: async () => {
      throw new Error("the account service must never be reached by an internal pseudo-ref");
    },
    now: () => NOW_ISO,
    recipientRegistry: registry,
  });
  return { registry, resolvers };
}

describe("P8 hotfix — internal participant pseudo-refs are never accepted by the production resolver face (Finding E)", () => {
  it("E6: the internal account ref resolves to no sender capability and the internal evidence ref resolves to no verified recipient — even though a real recipient is declared", async () => {
    const { resolvers } = makeResolvers();
    const internalAccount = buildPayswapInternalParticipantAccountRef("participant-7");
    const internalEvidence = buildPayswapInternalParticipantEvidenceRef("merchant-real");
    // 生产读取半：内部伪标识 ≠ 已连接账户（null，非 verified 能力记录）。
    expect(await resolvers.resolveSenderCapability(internalAccount)).toBeNull();
    // 生产读取半：内部伪标识 ≠ 已验证收款方证据（null —— 即便真实收款方在册）。
    expect(resolvers.resolveRecipientEvidence(internalEvidence)).toBeNull();
    expect(resolvers.resolveRecipientEvidence(internalAccount)).toBeNull();
    // 对照：真实收款方照常解析（解析面未被削弱）。
    expect(resolvers.resolveRecipientEvidence("merchant-real")).toMatchObject({
      recipientId: "merchant-real",
    });
  });
});
