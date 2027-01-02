/**
 * PaySwap P8.3 —— “Request GHS 300 for booking AC-44.” 的**真实桌面生产装配**写旅程
 * （services CONTRACT 「P8.3 · A write through an installed release」与「The registration
 * loop and the permission before planning」；shared CONTRACT 「The release a write is
 * approved under」）。
 *
 * 证明整条生产路径（零绕过装配、零 mock 账户服务 / 桥 / 发卡面 / 写面 / 腿端口；provider 是
 * 受控的内存账本）：
 * `installDesktopPayswapConnections`（真实入口装配，携 adapterCatalogue —— 读与写
 * transport，携真实桌面批准宿主）→ 真实签名安装 → 真实账户服务 connect（许可 write +
 * lookup）→ 真实 intent runtime → `request_authorization` 过桥 → 真实发卡面（许可 → 点名
 * release 与安装 → `issueProposal`）→ 卡上人的决定（受信主框架）→ P7 grant → 真实
 * `submit_provider_write` 过桥 → 写面（批准仍点名现行 release 与安装 → 注册环 → 许可 →
 * 规划门 → durable 规划表 → saga → 腿端口）→ 已安装 adapter → 受控 provider → 读回对账。
 *
 * 宿主替身只有两处结构面：发送方能力记录与连接事实（`intentResolvers` /
 * `resolveConnectionFacts`；生产中由内置 provider 的概览读、或已安装 adapter 账户的宿主证据
 * 推导 —— 后者的法则与证明住 AC-44 A 与 services 电池），以及 challenge 端口只记下真实存储
 * 签发了什么（卡把它带给 renderer，而不是带给测试）。批准的 tuple 一字不由测试供给。
 *
 * 被测法则：
 * 1. **W1 恰一次写**：安装即注册 —— 规划门解析到现行 release 的 adapter；批准一次 →
 *    恰一次 checkout（金额与币种来自批准的规划）；读回经同一 release 的 lookup。
 * 2. **W2 许可先于卡、先于规划**：账户未许可该 write → 不发卡（`account_not_consented`），
 *    零 proposal、零 provider 写。
 * 3. **W3 停掉的 adapter 不派发**：批准后暂停 → `release_not_running`，零 provider 写。
 * 4. **W4 移除后旧批准不运行**：批准后移除 → `release_not_running`，零 provider 写。
 * 5. **W5 重启后凭商户的引用找到收据**：`get_execution_status({ intentId })` 从 durable 记录
 *    点名 provider 与 provider 返回的标识 —— 无硬编码 provider、无模型记忆；不再写。
 * 6. **AC-44 A/B/C**：产品负责人的三条验收 —— 生产 resolver 得到决策；仅凭 proposal 引用续接
 *    一次许可的收款（恰一次写）；付款后 pending → settled。
 * 7. **W2b 拒绝即零写**；**B2** 卡与 grant 点名被审阅的 release 与安装；**B3/B4** 更新后、
 *    或同样的字节重装后，旧批准在两条路上都是 `approval_stale`；**B5** 不点名 release 的批准
 *    不是已安装写的批准（`approval_not_bound` / `continuation_provider_unknown`）。
 */

import { createReceiptOwnerReader, readExecutionStatus } from "../src/main/payswap/merchantHistory.js";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { createCollectionGuard } from "../src/main/payswap/collectionGuard.js";
import { reconcileDesktopPayments } from "../src/main/payswap/writeExecutionInstalled.js";
import { createPaymentWindows } from "../src/main/payswap/paymentWindows.js";
import { join } from "node:path";
import type { IpcMain } from "electron";
import {
  PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID,
  createPayswapCardInstanceChallengeStore,
  createPayswapDesktopApprovalHost,
  createPayswapGrantLedger,
  createPayswapProviderAdapterRegistry,
  createPayswapReaderBridgeClient,
  payswapTupleDigest,
  type PayswapAdapterDestination,
  type PayswapAuthorizationTuple,
  type PayswapDesktopApprovalHost,
  type PayswapGrantRecord,
  type PayswapReaderBridgePort,
} from "@zcode/shared/payswap";
import { encodeProviderDraft, examplePayCollectionDefinition } from "@zcode/shared/payswap-provider-draft";
import {
  createPayswapIntentRuntime,
  setDataBaseDir,
  type PayswapCapabilityRecord,
  type PayswapIntentRuntimeDependencies,
} from "@zcode/services/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPayswapProductionIntentResolvers,
  installDesktopPayswapConnections,
  type InstallDesktopPayswapConnectionsOptions,
  type PayswapDesktopConnectionsInstallation,
} from "../src/main/payswap/index.js";
import { createPayswapControlledExamplePay } from "../../services/test/helpers/payswapControlledExamplePay.js";
import {
  RELEASE_FIXTURE_EXPIRES_AT,
  RELEASE_FIXTURE_PROVIDER_ID as PROVIDER,
  createPayswapReleaseFixture,
  sha256Hex,
} from "../../services/test/helpers/payswapReleaseFixture.js";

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

const TRUSTED_URL = "http://localhost:5173/index.html?workspace=w1";
const NOW_ISO = "2026-12-28T09:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const LOOKUP = "payment_objects.read";
const CREATE = "collections.create";
const SERVICE = "Example Pay";
const OWNER_SCOPE = { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceKey: "ws-p83w" };
const SESSION = "sess-p83w";
const INTENT_ID = "77777880-7777-7e70-9abc-000000000c44";
const CONNECTION_ID = "conn-example-pay";
const ACCOUNT_ID = "acct_controlled_1";

const signer = createPayswapReleaseFixture();
/** 1.2.0 · the builder's example: its checkout asks only for the amount and the currency, so a plan carries it. */
const WRITABLE = signer.bundle({
  definition: encodeProviderDraft(examplePayCollectionDefinition()),
  policyOverrides: {
    issuedAt: "2026-12-27T12:00:00.000Z",
    expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
    regions: ["GH"],
    version: "1.2.0",
    revision: 3,
    limits: { maxAmountMinor: "50000" },
  },
});
/** An update of the same package: another version, the same lookup and checkout, the same publisher. */
const UPDATED = signer.bundle({
  definition: encodeProviderDraft({ ...examplePayCollectionDefinition(), version: "1.2.1" }),
  policyOverrides: {
    issuedAt: "2026-12-27T12:00:00.000Z",
    expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
    regions: ["GH"],
    version: "1.2.1",
    revision: 4,
    limits: { maxAmountMinor: "50000" },
  },
});
/** An update whose lookup says only which payment and whether it is paid — never when, never for how much. */
const NARROWED = signer.bundle({
  definition: encodeProviderDraft({
    ...examplePayCollectionDefinition(),
    version: "1.2.2",
    requestedOperations: examplePayCollectionDefinition().requestedOperations.map((requested) =>
      requested.operation === LOOKUP ? { ...requested, outputFields: ["reference", "status"] } : requested,
    ),
  }),
  policyOverrides: {
    issuedAt: "2026-12-27T12:00:00.000Z",
    expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
    regions: ["GH"],
    version: "1.2.2",
    revision: 5,
    limits: { maxAmountMinor: "50000" },
  },
});

const CATALOGUE: readonly PayswapAdapterDestination[] = [
  {
    providerId: PROVIDER,
    bindingDigest: sha256Hex(signer.binding),
    service: SERVICE,
    destinations: ["Controlled test ledger"],
    domains: [],
    simulated: true,
  },
];

/** The installed account's capability record, as the host would derive it. */
function capabilityRecord(connectionId: string): PayswapCapabilityRecord {
  return {
    providerId: PROVIDER,
    connectionId,
    schemaVersion: 1,
    revision: 1,
    declaredAt: NOW_ISO,
    evidence: {
      kind: "read-back",
      outcomeKind: "verified",
      providerAccountId: ACCOUNT_ID,
      hasCapabilityEvidence: true,
    },
    operations: [
      {
        operation: CREATE,
        status: "enabled",
        restrictions: [
          { kind: "currency", allow: ["GHS"] },
          { kind: "purpose", allow: ["business_payment"] },
        ],
      },
    ],
  };
}

const DRAFT = {
  description: "Request GHS 300 for booking AC-44.",
  kind: "collect",
  amount: "300.00",
  currency: "GHS",
  senderConnectionId: CONNECTION_ID,
  purpose: { code: "business_payment" },
  operation: CREATE,
} as const;

const createdDirs: string[] = [];
const openServers: Array<{ stop: () => void }> = [];
const openClients: Array<ReturnType<typeof createPayswapReaderBridgeClient>> = [];
const openInstallations: PayswapDesktopConnectionsInstallation[] = [];

afterEach(async () => {
  for (const client of openClients.splice(0)) client.dispose();
  for (const server of openServers.splice(0)) server.stop();
  // Windows file locks: close every durable connection before the data roots are removed.
  for (const installation of openInstallations.splice(0)) installation.runtime.dispose();
  vi.restoreAllMocks();
  await Promise.all(createdDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

// ---------------------------------------------------------------------------
// doubles（结构面：ipc / safeStorage / 配对端口）
// ---------------------------------------------------------------------------

function createTappedPairedPorts(): { server: PayswapReaderBridgePort; client: PayswapReaderBridgePort } {
  const listeners: { server: Set<(m: unknown) => void>; client: Set<(m: unknown) => void> } = {
    server: new Set(),
    client: new Set(),
  };
  function makeSide(self: "server" | "client"): PayswapReaderBridgePort {
    const peer = self === "server" ? "client" : "server";
    return {
      post(message) {
        const payload = structuredClone(message);
        queueMicrotask(() => {
          for (const listener of listeners[peer]) listener(payload);
        });
      },
      subscribe(listener) {
        listeners[self].add(listener);
        return () => listeners[self].delete(listener);
      },
    };
  }
  return { server: makeSide("server"), client: makeSide("client") };
}

function fakeIpcMain() {
  return {
    handle: () => undefined,
    removeHandler: () => undefined,
  } as unknown as Pick<IpcMain, "handle" | "removeHandler">;
}

function safeStorageDouble() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (plain: string) => Buffer.from(plain, "utf8"),
    decryptString: (encrypted: Buffer) => encrypted.toString("utf8"),
  };
}

interface Host {
  readonly dir: string;
  readonly installation: PayswapDesktopConnectionsInstallation;
  readonly client: ReturnType<typeof createPayswapReaderBridgeClient>;
  readonly examplePay: ReturnType<typeof createPayswapControlledExamplePay>;
  /** The approval host: the real desktop host, whose proposals and grants the write face reads. */
  readonly approval: PayswapDesktopApprovalHost;
  /** What the real challenge store issued, as the card carries it to the renderer. */
  readonly secrets: Map<string, string>;
}

/** One real entry assembly on a fresh data root, with the write half of the bridge wired. */
async function assemble(
  dir: string,
  examplePay: ReturnType<typeof createPayswapControlledExamplePay>,
  catalogue: boolean,
  production = false,
  nextId: string = INTENT_ID,
  history?: { owner: string | null; active: boolean },
): Promise<Host> {
  const ledger = createPayswapGrantLedger({ now: () => NOW_MS });
  const secrets = new Map<string, string>();
  const challengeStore = createPayswapCardInstanceChallengeStore({ now: () => NOW_MS });
  // The real desktop approval host; the challenge port only remembers what the real store
  // issued, as the card carries it to the renderer.
  const approval = createPayswapDesktopApprovalHost({
    now: () => NOW_MS,
    challengeStore: {
      ...challengeStore,
      issue: (input) => {
        const issued = challengeStore.issue(input);
        if (issued !== null) secrets.set(issued.challengeId, issued.secret);
        return issued;
      },
    },
    ledger: ledger.ledger,
    minter: ledger.minter,
    financialMode: () => ({ active: true }),
    getMainWindowFrameUrl: () => TRUSTED_URL,
  });
  const live = createPayswapProductionIntentResolvers({
    resolveScope: () => OWNER_SCOPE,
    getAccountService: async () => (await installation.runtime.getRuntime()).accountService,
    readWriteCapabilityEvidence: async id => (await installation.runtime.getRuntime()).writeCapabilityEvidence(id),
    now: () => NOW_ISO,
  });
  let sequence = 0;
  const options: InstallDesktopPayswapConnectionsOptions = {
    ...(history ? {
      readReceiptOwner: async () => history.owner,
      financialWorkspaceActive: () => history.active,
    } : {}),
    getMainWindowFrameUrl: () => TRUSTED_URL,
    ipcMain: fakeIpcMain(),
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
      mintConnectionId: () => CONNECTION_ID,
      now: () => NOW_ISO,
    },
    intentRuntimeOptions: { now: () => NOW_ISO, idMinter: () => !history || sequence++ === 0 ? nextId : nextId.slice(0, -4) + (0xa000 + sequence).toString(16) },
    intentResolvers: production ? live : {
      resolvePrincipal: (sessionId) => (sessionId === SESSION ? OWNER_SCOPE : null),
      resolveSenderCapability: (connectionId) =>
        connectionId === CONNECTION_ID ? capabilityRecord(connectionId) : null,
      resolveRecipientEvidence: () => null,
    },
    writeExecution: {
      now: () => NOW_ISO,
      grantLedger: () => approval.grantLedger(),
      approvalProposals: () => approval.proposals(),
      // The production composition registers its built-in adapters here; a host with none.
      resolveAdapterRegistry: () => createPayswapProviderAdapterRegistry(),
      resolveConnectionFacts: production ? async (id: string) => {
        const service = await installation.runtime.getRuntime();
        const row = (await service.accountService.listConnections()).find(x => x.connectionId === id);
        if (!row || row.status !== "connected") return null;
        return { mode: row.mode, providerId: row.providerId, status: row.status,
                 capability: await live.resolveSenderCapability(id) };
      } : (connectionId) =>
        connectionId === CONNECTION_ID
          ? {
              mode: "test" as const,
              providerId: PROVIDER,
              status: "connected" as const,
              capability: capabilityRecord(connectionId),
            }
          : null,
      resolveBeneficiary: async () => null,
    },
    // The card's trusted window, as the desktop resolves it; the approval host issues.
    resolveCardTarget: () => 1,
    requestAuthorizationIssuer: approval,
    ...(catalogue
      ? {
          adapterCatalogue: {
            trustAnchors: [signer.anchor],
            bindings: CATALOGUE,
            services: [
              {
                service: SERVICE,
                simulated: true,
                // The controlled provider confirms the account and what it collects in: GHS, Ghana.
                verify: async () => ({
                  kind: "verified" as const,
                  providerAccountId: ACCOUNT_ID,
                  currencies: ["GHS"],
                  country: "GH",
                }),
              },
            ],
            transports: [examplePay.transport],
            writeTransports: [examplePay.writeTransport],
          },
        }
      : {}),
  };
  const installation = installDesktopPayswapConnections(options);
  openInstallations.push(installation);
  const ports = createTappedPairedPorts();
  openServers.push(installation.runtime.serve(ports.server));
  // 旧的 5 秒覆盖值会在写入已成功但回执稍慢时触发超时。沿用正式桥接的各操作预算，测试总时限仍由 Vitest 控制。
  const client = createPayswapReaderBridgeClient({ port: ports.client });
  openClients.push(client);
  return { dir, installation, client, examplePay, approval, secrets };
}

async function freshHost(catalogue = true): Promise<Host> {
  const dir = await mkdtemp(join(tmpdir(), "payswap-p83-write-"));
  createdDirs.push(dir);
  setDataBaseDir(dir);
  return assemble(dir, createPayswapControlledExamplePay(), catalogue);
}

function install(host: Host, bytes: Uint8Array = WRITABLE) {
  const result = host.installation.runtime.durableState.installedReleases.install(bytes);
  if (result.kind === "refused") {
    throw new Error(`the fixture must install: ${result.issues.map((issue) => issue.code).join(", ")}`);
  }
}

async function connectAccount(host: Host, enabledOperations: readonly string[] = [LOOKUP, CREATE]) {
  const service = (await host.installation.runtime.getRuntime()).accountService;
  const connected = await service.connect({ providerId: PROVIDER, enabledOperations });
  if (connected.kind !== "connected") throw new Error(`the account must connect: ${JSON.stringify(connected)}`);
  return connected.connection.connectionId;
}

interface Authority {
  /** The proposal the authorization face issued, as the plugin would reference it. */
  readonly proposalId: string;
  readonly idempotencyKey: string;
  readonly grant: PayswapGrantRecord;
  /** The full write request, as the plugin would present it after the merchant approved. */
  readonly request: Record<string, unknown>;
}

interface Card {
  readonly proposalId: string;
  readonly challengeId: string;
  readonly challengeSecret: string;
  /** The tuple the face derived — the card's terms, as the approval host holds them. */
  readonly tuple: PayswapAuthorizationTuple;
  /** The route's id and leg, which the zero-credential wire does not carry. */
  readonly routeId: string;
  readonly legId: string;
  readonly amount: { readonly value: string; readonly currency: string };
  readonly provider: string;
  readonly environment: string;
}

/**
 * Asks the real authorization face for the card, over the real bridge: the host derives the
 * decision, the account, the account's permission and the release and installation reviewed,
 * and the approval host issues the proposal. Nothing of the tuple is supplied here.
 */
async function requestCard(host: Host): Promise<Card> {
  const compiled = await host.client.compileIntent(DRAFT, SESSION, OWNER_SCOPE);
  expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");

  // The bridge carries a summary, not the intent; an identical runtime derives the same decision.
  const deps: PayswapIntentRuntimeDependencies = {
    now: () => NOW_ISO,
    idMinter: () => INTENT_ID,
    resolvePrincipal: (sessionId) => (sessionId === SESSION ? OWNER_SCOPE : null),
    resolveSenderCapability: (connectionId) =>
      connectionId === CONNECTION_ID ? (capabilityRecord(connectionId)) : null,
    resolveRecipientEvidence: () => null,
  };
  const twin = createPayswapIntentRuntime(deps);
  const twinCompiled = await twin.compile({ ...DRAFT }, SESSION);
  if (twinCompiled.kind !== "compiled") throw new Error(`the twin must compile: ${JSON.stringify(twinCompiled)}`);
  const decision = await twin.directOperationDecision(INTENT_ID, SESSION);
  if (decision.kind !== "opportunities" || decision.opportunities.length !== 1) {
    throw new Error(`the twin must derive one direct decision: ${JSON.stringify(decision)}`);
  }
  const route = decision.opportunities[0]!.settlementRoute;
  if (route === null) throw new Error("the direct decision carries no route");

  const issued = await host.client.requestAuthorization(INTENT_ID, SESSION, OWNER_SCOPE);
  if (typeof issued !== "object" || issued === null || (issued as { kind?: string }).kind !== "proposal_issued") {
    throw new Error(`expected the authorization face to issue a card: ${JSON.stringify(issued)}`);
  }
  const wire = issued as {
    proposalId: string; operationKey: string; amount: Card["amount"]; provider: string; environment: string;
  };
  const proposal = host.approval.proposals().find((row) => row.proposalId === wire.proposalId);
  if (proposal === undefined) throw new Error("the approval host must hold the proposal it issued");
  const challengeSecret = host.secrets.get(proposal.challengeId);
  if (challengeSecret === undefined) throw new Error("the card must carry the challenge the real store issued");
  return {
    proposalId: wire.proposalId,
    challengeId: proposal.challengeId,
    challengeSecret,
    tuple: proposal.tuple,
    routeId: route.routeId,
    legId: route.legs[0]!.legId,
    amount: wire.amount,
    provider: wire.provider,
    environment: wire.environment,
  };
}

/** The human's decision on the card, arriving from the trusted main frame it was issued to. */
function decide(host: Host, card: Pick<Card, "proposalId" | "challengeId" | "challengeSecret">, decision: "approve" | "deny") {
  const frame = { url: "http://localhost:5173/index.html" };
  return host.approval.handleApprovalResolution({
    ipcEvent: { sender: { id: 1, mainFrame: frame }, senderFrame: frame },
    payload: {
      proposalId: card.proposalId,
      challengeId: card.challengeId,
      challengeSecret: card.challengeSecret,
      decision,
    },
  });
}

/**
 * Issues a card for a tuple the caller already holds and approves it from the trusted frame —
 * for a tuple no face would derive. Nothing else is minted for the intent.
 */
function approveTuple(host: Host, tuple: PayswapAuthorizationTuple) {
  const issued = host.approval.issueProposal({
    tuple,
    workspaceId: OWNER_SCOPE.workspaceKey,
    target: { kind: "card_instance", webContentsId: 1, principal: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID },
  });
  if (issued.status !== "issued") throw new Error(`expected an issued proposal: ${JSON.stringify(issued)}`);
  const proposal = host.approval.proposals().find((row) => row.proposalId === issued.proposalId)!;
  const frame = { url: "http://localhost:5173/index.html" };
  const resolution = host.approval.handleApprovalResolution({
    ipcEvent: { sender: { id: 1, mainFrame: frame }, senderFrame: frame },
    payload: {
      proposalId: proposal.proposalId,
      challengeId: proposal.challengeId,
      challengeSecret: host.secrets.get(proposal.challengeId),
      decision: "approve",
    },
  });
  if (resolution.status !== "approved") throw new Error(`expected approved: ${JSON.stringify(resolution)}`);
  return { proposalId: proposal.proposalId, grant: resolution.grant };
}

/** The full write request, as the plugin would present it once the merchant approved. */
function fullRequest(card: Card, grant: PayswapGrantRecord, proposalId: string): Record<string, unknown> {
  return {
    contractVersion: "6.0.0",
    operation: CREATE,
    // The wire names the connection's mode; the request names the operation environment.
    provider: card.provider,
    environment: card.environment === "test" ? "sandbox" : "live",
    principal: { principalId: PAYSWAP_LOCAL_DESKTOP_PRINCIPAL_ID, workspaceId: OWNER_SCOPE.workspaceKey },
    account: { connectionId: CONNECTION_ID, providerAccountId: ACCOUNT_ID, capabilityRevision: 1 },
    subject: { kind: "new_collection", money: card.amount, captureMethod: "automatic" },
    fees: { basis: "none", amount: { value: "0.00", currency: card.amount.currency }, disclosedAt: NOW_ISO },
    intent: {
      intentId: INTENT_ID,
      intentRevision: 1,
      routeId: card.routeId,
      legId: card.legId,
      factsDigest: grant.tuple.intent!.factsDigest,
    },
    authorization: {
      authorizationId: grant.authorizationId,
      grantId: grant.authorizationId,
      grantSequence: grant.sequence,
    },
    approval: { approvalId: proposalId, cardDigest: payswapTupleDigest(grant.tuple) },
    idempotency: { key: grant.tuple.route.legs[0]!.idempotencyKey, derivationVersion: 1 },
    requestedAt: NOW_ISO,
  };
}

/** The card is issued by the real face and approved; returns the grant and the full request. */
async function approveGhs300(host: Host): Promise<Authority> {
  const card = await requestCard(host);
  const resolution = decide(host, card, "approve");
  if (resolution.status !== "approved") throw new Error(`expected approved: ${JSON.stringify(resolution)}`);
  const grant = resolution.grant;
  const request = fullRequest(card, grant, card.proposalId);
  return { proposalId: card.proposalId, idempotencyKey: grant.tuple.route.legs[0]!.idempotencyKey, grant, request };
}

/** The card is issued by the real face and declined; returns the proposal's id. */
async function declineGhs300(host: Host): Promise<string> {
  const card = await requestCard(host);
  const resolution = decide(host, card, "deny");
  if (resolution.status !== "denied") throw new Error(`expected denied: ${JSON.stringify(resolution)}`);
  return card.proposalId;
}

const submit = (host: Host, request: Record<string, unknown>) =>
  host.client.submitProviderWrite(request as never, SESSION, OWNER_SCOPE);

describe("PaySwap P8.3 — a write through an installed release, on the real desktop production assembly", () => {
  const testKit = join(import.meta.dirname, "../../services/test/helpers/payswap-example-pay");
  const { createDurableExamplePay } = createRequire(import.meta.url)(join(testKit, "example-pay.cjs")) as {
    createDurableExamplePay(base: string): Pick<Host["examplePay"], "transport" | "writeTransport">;
  };
  function payer(host: Host, ...args: string[]) {
    const data = execFileSync(process.execPath, [join(host.dir, "operator/payer.cjs"), "A", ...args], {
      env: { APPDATA: host.dir, SystemRoot: process.env.SystemRoot, NODE_NO_WARNINGS: "1" },
      windowsHide: true, encoding: "utf8",
    });
    return JSON.parse(data) as {
      counts: { reads: number; writes: number; recoveries: number; settlements: number; drop_next: number };
      payments: Array<{ reference: string; status: string }>;
    };
  }

  async function openReviewHost(
    existing?: Host, loseReply = false, nextId: string = INTENT_ID,
    history?: { owner: string | null; active: boolean },
  ) {
    const dir = existing?.dir ?? await mkdtemp(join(tmpdir(), "payswap-merchant-review-"));
    const pin = "PaySwap-Only-Test-ABCDEFGH123456";
    if (!existing) {
      createdDirs.push(dir);
      await mkdir(join(dir, "operator"));
      for (const file of ["example-pay.cjs", "payer.cjs"]) {
        await copyFile(join(testKit, file), join(dir, "operator", file));
      }
      await writeFile(join(dir, "operator/profile-name.txt"), pin);
    }
    setDataBaseDir(dir);
    // Reopen from disk every time. The old process never gives the new one its map.
    const provider = createDurableExamplePay(join(dir, pin, "A"));
    const examplePay = { ...createPayswapControlledExamplePay(), ...provider };
    const host = await assemble(dir, examplePay, true, true, nextId, history);
    if (!existing) {
      install(host);
      await connectAccount(host);
    } else {
      await reconcileDesktopPayments(host.installation.runtime, () => createPayswapProviderAdapterRegistry(), undefined, NOW_ISO);
    }
    if (loseReply) payer(host, "drop-next");
    return { host, lost: () => payer(host, "list").counts.drop_next === 0 };
  }

  async function requestByBooking(host: Host, booking: string) {
    const writesBefore = payer(host, "list").counts.writes;
    const compiled = await host.client.compileIntent({
      ...DRAFT, reference: booking, description: "Request GHS 300 for booking " + booking + ".",
    }, SESSION, OWNER_SCOPE);
    if (compiled.kind !== "compiled") throw new Error("No eligible account for " + booking);
    const issued = await host.client.requestAuthorization(compiled.intentId, SESSION, OWNER_SCOPE);
    expect(issued).toMatchObject({ kind: "proposal_issued" });
    const { proposalId } = issued as { proposalId: string };
    const card = host.approval.proposals().find(row => row.proposalId === proposalId);
    if (!card) throw new Error("The host did not retain its proposal");
    const challengeSecret = host.secrets.get(card.challengeId);
    if (!challengeSecret) throw new Error("No challenge for this card");
    expect(payer(host, "list").counts.writes).toBe(writesBefore);
    const priorCollections = payer(host, "list").payments.length;
    const approval = decide(host, { proposalId, challengeId: card.challengeId, challengeSecret }, "approve");
    expect(approval.status).toBe("approved");
    const continuation = { contractVersion: "6.0.0", proposalId };
    const outcome = await submit(host, continuation);
    expect(payer(host, "list").counts.writes).toBe(writesBefore + 1);
    expect(payer(host, "list").payments.length).toBe(priorCollections + 1);
    return { outcome, continuation };
  }

  function firstCollection(host: Host) {
    const reference = payer(host, "list").payments[0]?.reference;
    if (!reference) throw new Error("The service did not receive the request");
    return reference;
  }

  async function repeatBooking(host: Host, reference = "AC-44", amount = "300.00", session = "fresh-session") {
    const scope = { ...freshTask, workspaceKey: session + "-workspace" };
    const compiled = await host.client.compileIntent({
      ...DRAFT, amount, reference, description: "Request GHS " + amount + " for booking " + reference + ".",
    }, session, scope);
    if (compiled.kind !== "compiled") throw new Error("No eligible account for the second task");
    return host.client.requestAuthorization(compiled.intentId, session, scope);
  }

  it("duplicate: a new task finds the pending request and, after a cold restart, the same paid receipt", async () => {
    const user = merchant();
    const { host } = await openReviewHost(undefined, false, INTENT_ID, user);
    await requestByBooking(host, "AC-44");
    const paymentReference = firstCollection(host);
    const counts = payer(host, "list").counts;
    const answer = await repeatBooking(host);
    expect(answer).toMatchObject({
      kind: "existing_collection", status: "pending_at_provider", merchantReference: "AC-44",
      paymentReference, provider: PROVIDER, mode: "test", amount: "300.00", currency: "GHS",
    });
    expect(JSON.stringify(answer)).not.toMatch(/proposalId|challenge|intentId|workspace|idempotencyKey|receiptOwner|https?:/i);
    expect(host.approval.proposals()).toHaveLength(1);
    expect(payer(host, "list").counts).toEqual(counts);
    host.installation.runtime.dispose();
    payer(host, "pay", paymentReference, "300.00");
    const { host: next } = await openReviewHost(host, false, "77777880-7777-7e70-9abc-000000000c78", user);
    const before = payer(next, "list").counts;
    expect(await repeatBooking(next)).toMatchObject({
      kind: "existing_collection", status: "settled", paymentReference, settledAt: expect.any(String),
    });
    expect(next.approval.proposals()).toHaveLength(0);
    expect(payer(next, "list").counts).toEqual(before);
    expect(before.writes).toBe(1);
  });

  it("duplicate: lost reply stays unknown, even if the merchant asks in a new task", async () => {
    const { host } = await openReviewHost(undefined, true, INTENT_ID, merchant());
    await requestByBooking(host, "AC-45");
    const counts = payer(host, "list").counts;
    expect(await repeatBooking(host, "AC-45")).toMatchObject({
      kind: "existing_collection", status: "unknown_do_not_resubmit", paymentReference: null,
    });
    expect(host.approval.proposals()).toHaveLength(1);
    expect(counts.writes).toBe(1);
    expect(payer(host, "list").counts).toEqual(counts);
  });

  it("duplicate: simultaneous tasks get only one card, decline permits fresh approval", async () => {
    const { host } = await openReviewHost(undefined, false, INTENT_ID, merchant());
    const results = await Promise.all(["left", "right"].map(task => repeatBooking(host, "AC-46", "300.00", task)));
    expect(results).toContainEqual(expect.objectContaining({ kind: "proposal_issued" }));
    expect(results).toContainEqual(expect.objectContaining({ kind: "refused",
      refusal: expect.objectContaining({ code: "collection_approval_pending" }) }));
    expect(host.approval.proposals()).toHaveLength(1);
    const [card] = host.approval.proposals();
    expect(decide(host, { ...card!, challengeSecret: host.secrets.get(card!.challengeId)! }, "deny").status).toBe("denied");
    expect(await repeatBooking(host, "AC-46")).toMatchObject({ kind: "proposal_issued" });
    expect(payer(host, "list").counts.writes).toBe(0);
  });

  it("duplicate: a card still open in an earlier task blocks a later task", async () => {
    const { host } = await openReviewHost(undefined, false, INTENT_ID, merchant());
    expect(await repeatBooking(host, "AC-46", "300.00", "earlier")).toMatchObject({ kind: "proposal_issued" });
    expect(await repeatBooking(host, "AC-46", "300.00", "later")).toMatchObject({
      kind: "refused", refusal: { code: "collection_approval_pending" },
    });
    expect(host.approval.proposals()).toHaveLength(1);
    expect(host.approval.proposals()[0]!.status).toBe("pending");
    expect(payer(host, "list").counts.writes).toBe(0);
  });

  it("review: opening a second window cannot strand the first window's approved checkout", async () => {
    const { host } = await openReviewHost(undefined, false, INTENT_ID, merchant());
    const windows = createPaymentWindows(() => [1, 2].map(id => ({
      id, sessionId: SESSION, workspaces: new Set([OWNER_SCOPE.workspaceKey]),
    })), () => true, OWNER_SCOPE.principalId);
    const connect = (id: number) => {
      const ports = createTappedPairedPorts();
      openServers.push(host.installation.runtime.serve(ports.server, windows.attach(id)));
      const client = createPayswapReaderBridgeClient({ port: ports.client });
      openClients.push(client);
      return client;
    };
    const first = connect(1);
    const compiled = await first.compileIntent({ ...DRAFT, reference: "AC-77" }, SESSION, OWNER_SCOPE);
    if (compiled.kind !== "compiled") throw new Error("expected compiled collection");
    const issued = await first.requestAuthorization(compiled.intentId, SESSION, OWNER_SCOPE);
    expect(issued).toMatchObject({ kind: "proposal_issued" });
    const proposalId = (issued as { proposalId: string }).proposalId;
    const card = host.approval.proposals().find(row => row.proposalId === proposalId)!;
    expect(card.targetWebContentsId).toBe(1);
    const second = connect(2);
    const challengeSecret = host.secrets.get(card.challengeId)!;
    expect(decide(host, { proposalId, challengeId: card.challengeId, challengeSecret }, "approve").status).toBe("approved");
    const outcome = await host.installation.runtime.approvals!.continueApproved(proposalId);
    expect(["executed", "reconciled"]).toContain(outcome?.kind);
    expect(payer(host, "list").counts.writes).toBe(1);
    const request = { proposalId, contractVersion: "6.0.0" as const };
    expect(await second.submitProviderWrite(request, SESSION, OWNER_SCOPE)).toMatchObject({ kind: "refused" });
    expect(payer(host, "list").counts.writes).toBe(1);
  });

  it("approval continues the request: the host itself submits once, and a later agent call returns the same outcome", async () => {
    const { host } = await openReviewHost(undefined, false, INTENT_ID, merchant());
    const compiled = await host.client.compileIntent({
      ...DRAFT, reference: "AC-64", description: "Request GHS 300 for booking AC-64.",
    }, SESSION, OWNER_SCOPE);
    if (compiled.kind !== "compiled") throw new Error("No eligible account for AC-64");
    const issued = await host.client.requestAuthorization(compiled.intentId, SESSION, OWNER_SCOPE);
    expect(issued).toMatchObject({ kind: "proposal_issued" });
    const { proposalId } = issued as { proposalId: string };
    const card = host.approval.proposals().find((row) => row.proposalId === proposalId)!;
    // The card names what is approved, in the merchant's terms, and remembers the task that asked.
    expect(card.targetSessionId).toBe(SESSION);
    expect(card.presentation).toMatchObject({
      provider: "Example Pay", booking: "AC-64", purpose: "business_payment", environment: "simulated",
    });
    expect(typeof card.presentation?.account).toBe("string");
    const challengeSecret = host.secrets.get(card.challengeId)!;
    expect(decide(host, { proposalId, challengeId: card.challengeId, challengeSecret }, "approve").status).toBe("approved");
    const approvals = host.installation.runtime.approvals!;
    const first = await approvals.continueApproved(proposalId);
    expect(first).not.toBeNull();
    const status = (first as { finalStatus: { status: string; userMessage: string } }).finalStatus;
    expect(["pending_at_provider", "provider_acknowledged_not_settled", "submitted_awaiting_readback"]).toContain(status.status);
    expect(status.userMessage).toMatch(/^Simulated — no real money moved\./);
    expect(payer(host, "list").counts.writes).toBe(1);
    expect(await approvals.continueApproved(proposalId)).toEqual(first);
    // A later agent call is answered from the ledger — never a second write — with a status
    // that is still open (the recorded outcome is not closed until a verdict settles it).
    const later = await submit(host, { contractVersion: "6.0.0", proposalId });
    expect(["executed", "reconciled"]).toContain((later as { kind: string }).kind);
    expect(["unknown_do_not_resubmit", "pending_at_provider", "provider_acknowledged_not_settled", "submitted_awaiting_readback"])
      .toContain((later as { finalStatus: { status: string } }).finalStatus.status);
    expect(payer(host, "list").counts.writes).toBe(1);
    // A decline announces itself and sends nothing.
    const declined = await host.client.requestAuthorization((await host.client.compileIntent({
      ...DRAFT, reference: "AC-65", description: "Request GHS 300 for booking AC-65.",
    }, SESSION, OWNER_SCOPE) as { intentId: string }).intentId, SESSION, OWNER_SCOPE);
    const declinedCard = host.approval.proposals().find((row) => row.proposalId === (declined as { proposalId: string }).proposalId)!;
    expect(decide(host, { proposalId: declinedCard.proposalId, challengeId: declinedCard.challengeId,
      challengeSecret: host.secrets.get(declinedCard.challengeId)! }, "deny").status).toBe("denied");
    approvals.denied(declinedCard.proposalId);
    expect(await approvals.continueApproved(declinedCard.proposalId)).toBeNull();
    expect(payer(host, "list").counts.writes).toBe(1);
  });

  it("duplicate: a changed amount needs clarification and an explicit second reference needs its own approval", async () => {
    const { host } = await openReviewHost(undefined, false, INTENT_ID, merchant());
    await requestByBooking(host, "AC-44");
    expect(await repeatBooking(host, "AC-44", "305.00")).toMatchObject({
      kind: "refused", refusal: { code: "collection_reference_conflict" },
    });
    expect(host.approval.proposals()).toHaveLength(1);
    await requestByBooking(host, "AC-44-2");
    expect(host.approval.proposals()).toHaveLength(2);
    expect(payer(host, "list").counts.writes).toBe(2);
  });

  it("duplicate: a signed-out task cannot bypass the check, another sign-in never inherits a payment", async () => {
    const user = merchant();
    const { host } = await openReviewHost(undefined, false, INTENT_ID, user);
    await requestByBooking(host, "AC-44");
    user.owner = null;
    expect(await repeatBooking(host)).toMatchObject({ kind: "refused", refusal: { code: "collection_check_unavailable" } });
    user.owner = "b".repeat(64);
    expect(await repeatBooking(host)).toMatchObject({ kind: "proposal_issued" });
    expect(payer(host, "list").counts.writes).toBe(1);
  });

  it("duplicate: approval without submission stays exclusive, inactive financial access hides prior decisions", async () => {
    const user = merchant();
    const { host } = await openReviewHost(undefined, false, INTENT_ID, user);
    expect(await repeatBooking(host)).toMatchObject({ kind: "proposal_issued" });
    const [card] = host.approval.proposals();
    const decision = decide(host, { ...card!, challengeSecret: host.secrets.get(card!.challengeId)! }, "approve");
    expect(decision.status).toBe("approved");
    expect(await repeatBooking(host, "AC-44", "300.00", "later")).toMatchObject({
      kind: "refused", refusal: { code: "collection_approval_pending" },
    });
    user.active = false;
    expect(await repeatBooking(host)).toMatchObject({ kind: "refused", refusal: { code: "collection_check_unavailable" } });
    expect(host.approval.proposals()).toHaveLength(1);
    expect(payer(host, "list").counts.writes).toBe(0);
  });

  it("duplicate: invalid references require clarification and surrounding spaces cannot evade a match", async () => {
    const { host } = await openReviewHost(undefined, false, INTENT_ID, merchant());
    await requestByBooking(host, "AC-44");
    expect(await host.client.compileIntent({ ...DRAFT, reference: "AC 44" }, "another", freshTask))
      .toMatchObject({ kind: "clarification", requests: [{ field: "reference" }] });
    expect(await repeatBooking(host, " AC-44 ")).toMatchObject({ kind: "existing_collection", merchantReference: "AC-44" });
    expect(host.approval.proposals()).toHaveLength(1);
    expect(payer(host, "list").counts.writes).toBe(1);
  });

  it("duplicate: dispatch rechecks old cards and reserves the booking across different operation keys", async () => {
    const { host } = await openReviewHost(undefined, false, INTENT_ID, merchant());
    await requestByBooking(host, "AC-44");
    const durable = host.installation.runtime.durableState;
    const event = durable.evidence.records().find(row => row.kind === "leg-submitted")!;
    const plan = durable.plannedOperations.lookup(event.idempotencyKey)!;
    const guard = createCollectionGuard(() => durable, () => [], () => true);
    const late = { ...plan, idempotencyKey: "different-approved-key" };
    expect(guard.reserve(late)).toMatchObject({ kind: "refused", refusal: { code: "collection_in_progress" } });
    const fresh = { ...late, merchantReference: "AC-70" };
    const release = guard.reserve(fresh);
    if (typeof release !== "function") throw new Error("missing booking reservation");
    const rival = { ...fresh, idempotencyKey: "second-approved-key" };
    expect(guard.reserve(rival)).toMatchObject({ kind: "refused" });
    for (const isolated of [
      { ...rival, connectedAccountId: "another-connection" }, { ...rival, environment: "live" as const },
      { ...rival, receiptOwner: "b".repeat(64) }, { ...rival, providerAccountId: "another-account" },
    ]) {
      const unlock = guard.reserve(isolated);
      if (typeof unlock !== "function") throw new Error("unrelated booking was blocked");
      unlock();
    }
    release();
    const retry = guard.reserve(rival);
    expect(typeof retry).toBe("function");
    if (typeof retry === "function") retry();
    expect(payer(host, "list").counts.writes).toBe(1);
  });

  it("duplicate: only confirmed failure frees the reference, a missing provider record remains blocked", async () => {
    const { host } = await openReviewHost(undefined, false, INTENT_ID, merchant());
    await requestByBooking(host, "AC-44");
    const durable = host.installation.runtime.durableState;
    const row = durable.evidence.records().find(entry => entry.kind === "leg-submitted")!;
    const [card] = host.approval.proposals();
    const { legId, idempotencyKey } = row;
    const read = { kind: "read-back", seq: 2, legId, idempotencyKey, outcome: "failed" };
    const verdict = { kind: "reconciliation-verdict", seq: 3, legId, idempotencyKey,
      verdict: "failed", readBackEventId: 2, contradiction: false };
    const check = (log: unknown[], expiresAt = card!.expiresAt) => {
      const fixture = {
        store: durable.store, plannedOperations: durable.plannedOperations, evidence: { records: () => log },
      } as unknown as typeof durable;
      return createCollectionGuard(() => fixture, () => [{ ...card!, expiresAt }], () => true)
        .beforeCard(card!.tuple, "test", freshTask.workspaceKey);
    };
    expect(check([], 0)).toBeNull();
    expect(check([row])).toMatchObject({ kind: "existing_collection", status: "submitted" });
    const guard = createCollectionGuard(() => durable, () => [], () => true);
    const tuple = card!.tuple;
    expect(guard.beforeCard({ ...tuple, amount: { ...tuple.amount, value: "300" } }, "test", freshTask.workspaceKey))
      .toMatchObject({ kind: "existing_collection", amount: "300.00" });
    expect(guard.beforeCard({ ...tuple, amount: { ...tuple.amount, currency: "USD" } }, "test", freshTask.workspaceKey))
      .toMatchObject({ kind: "refused", refusal: { code: "collection_reference_conflict" } });
    expect(check([row, read])).toMatchObject({ kind: "existing_collection", status: "unknown_do_not_resubmit" });
    expect(check([row, read, { ...verdict, verdict: "no-provider-record" }]))
      .toMatchObject({ kind: "existing_collection", status: "contradiction_needs_operator" });
    expect(check([row, read, verdict])).toBeNull();
  });

  const freshTask = { ...OWNER_SCOPE, workspaceKey: "a-new-draft-workspace" };
  const merchant = () => ({ owner: "a".repeat(64) as string | null, active: true });

  it("history: independent clean profiles never share AC-90, even with matching merchant and task IDs", async () => {
    const user = merchant();
    const { host: a } = await openReviewHost(undefined, false, INTENT_ID, user);
    await requestByBooking(a, "AC-90");
    const reference = firstCollection(a);
    a.installation.runtime.dispose();
    payer(a, "pay", reference, "300.00");

    const { host: b } = await openReviewHost(undefined, false, INTENT_ID, user);
    expect(b.dir).not.toBe(a.dir);
    const find = (host: Host) => host.client.getExecutionStatus({ merchantReference: "AC-90" }, "new-task", freshTask);
    expect(await find(b)).toMatchObject({ items: [] });
    expect(await b.client.getExecutionStatus({ history: "all" }, "new-task", freshTask)).toMatchObject({ items: [] });
    expect(payer(b, "list").counts).toMatchObject({ reads: 0, writes: 0 });
    b.installation.runtime.dispose();

    const { host: again } = await openReviewHost(a, false, INTENT_ID, user);
    expect(await find(again)).toMatchObject({ items: [{ merchantReference: "AC-90", paymentReference: reference, status: "settled" }] });
    expect(payer(again, "list").counts.writes).toBe(1);
  });

  it("history: AC-44 from a fresh task, pending then settled after restart, without a provider call", async () => {
    const user = merchant();
    const { host } = await openReviewHost(undefined, false, INTENT_ID, user);
    await requestByBooking(host, "AC-44");
    const paymentReference = firstCollection(host);
    const before = payer(host, "list").counts;
    const pending = await host.client.getExecutionStatus({ merchantReference: "AC-44" }, "another-task", freshTask);
    expect(pending).toMatchObject({ items: [{ kind: "receipt", status: "pending_at_provider",
      provider: PROVIDER, merchantReference: "AC-44", paymentReference, amount: "300.00", currency: "GHS" }] });
    expect(JSON.stringify(pending)).not.toMatch(/idempotencyKey|intentId|workspace|operationId|legId|receiptOwner|challenge|approval/i);
    expect(await host.client.getExecutionStatus({ history: "outstanding" }, "another-task", freshTask)).toEqual(pending);
    expect(await host.client.getExecutionStatus({ intentId: INTENT_ID }, "another-task", freshTask)).toMatchObject({ items: [] });
    expect(await host.client.getExecutionStatus({}, "another-task", freshTask)).toMatchObject({ items: [] });
    expect(payer(host, "list").counts).toEqual(before);
    host.installation.runtime.dispose();
    payer(host, "pay", paymentReference, "300.00");
    const { host: next } = await openReviewHost(host, false, INTENT_ID, user);
    const after = payer(next, "list").counts;
    expect(await next.client.getExecutionStatus({ merchantReference: "AC-44" }, "monday", freshTask))
      .toMatchObject({ items: [{ status: "settled", paymentReference, settledAt: expect.any(String) }] });
    expect(await next.client.getExecutionStatus({ history: "outstanding" }, "monday", freshTask)).toMatchObject({ items: [] });
    expect(await next.client.getExecutionStatus({ history: "all" }, "monday", freshTask))
      .toMatchObject({ items: [{ status: "settled", paymentReference }] });
    expect(payer(next, "list").counts).toEqual(after);
    expect(after.writes).toBe(1);
  });

  it("history: switching users, signing out, disabling financial access and revoking the account hide the receipt", async () => {
    const user = merchant();
    const { host } = await openReviewHost(undefined, false, INTENT_ID, user);
    await requestByBooking(host, "AC-44");
    const find = () => host.client.getExecutionStatus({ merchantReference: "AC-44" }, "next-task", freshTask);
    expect(await find()).toMatchObject({ items: [{ merchantReference: "AC-44" }] });
    user.owner = "b".repeat(64);
    expect(await find()).toMatchObject({ items: [] });
    expect(await host.client.getExecutionStatus({ intentId: INTENT_ID }, SESSION, OWNER_SCOPE)).toMatchObject({ items: [] });
    user.owner = null;
    expect(await find()).toMatchObject({ items: [] });
    user.owner = merchant().owner;
    user.active = false;
    expect(await find()).toMatchObject({ items: [] });
    user.active = true;
    const accounts = (await host.installation.runtime.getRuntime()).accountService;
    const [connection] = await accounts.listConnections();
    expect((await accounts.revoke({ connectionId: connection!.connectionId })).kind).toBe("revoked");
    expect(await find()).toMatchObject({ items: [] });
  });

  it("history: ambiguous booking labels return both collections and unknown remains outstanding", async () => {
    const user = merchant();
    const { host } = await openReviewHost(undefined, false, INTENT_ID, user);
    await requestByBooking(host, "AC-44");
    host.installation.runtime.dispose();
    const { host: next } = await openReviewHost(host, true, "77777880-7777-7e70-9abc-000000000c46", user);
    await requestByBooking(next, "AC-44-2");
    // Re-create a legacy pair with the same label without authorizing a duplicate on today's path.
    const durable = next.installation.runtime.durableState;
    const previous = {
      store: durable.store, evidence: durable.evidence,
      plannedOperations: {
        lookup: (key: string) => ({ ...durable.plannedOperations.lookup(key)!, merchantReference: "AC-44" }),
        dispatch: (key: string) => durable.plannedOperations.dispatch(key),
      },
    } as unknown as typeof durable;
    const access = {
      currentOwner: async () => user.owner, financialActive: () => true,
      accounts: async () => (await next.installation.runtime.getRuntime()).accountService.listConnections(),
    };
    const results = await readExecutionStatus(previous, { merchantReference: "AC-44" }, freshTask, access);
    expect(results).toMatchObject({ items: [
      { status: "unknown_do_not_resubmit", paymentReference: null },
      { status: "pending_at_provider", paymentReference: expect.any(String) },
    ] });
    expect(await readExecutionStatus(previous, { history: "outstanding" }, freshTask, access)).toEqual(results);
    expect(payer(next, "list").counts.writes).toBe(2);
  });

  it("history: a different sign-in cannot submit a previously approved request", async () => {
    const user = merchant();
    const { host } = await openReviewHost(undefined, false, INTENT_ID, user);
    const { proposalId } = await approveGhs300(host);
    user.owner = "b".repeat(64);
    expect(await submit(host, { contractVersion: "6.0.0", proposalId })).toMatchObject({
      kind: "refused", refusal: { code: "account_mismatch" },
    });
    expect(payer(host, "list").counts.writes).toBe(0);
  });

  it("history: opt-out at the originating workspace closes a receipt to another task", async () => {
    const { host } = await openReviewHost(undefined, false, INTENT_ID, merchant());
    await requestByBooking(host, "AC-44");
    const store = host.installation.runtime.durableState.store;
    for (const transition of ["opted-in", "opted-out"] as const) {
      expect(store.recordProtectedDataTransition({
        transition, principalId: OWNER_SCOPE.principalId, workspaceId: OWNER_SCOPE.workspaceKey,
        reason: "merchant choice", at: NOW_ISO,
      }).status).toBe("recorded");
    }
    expect(await repeatBooking(host)).toMatchObject({ kind: "refused", refusal: { code: "collection_check_unavailable" } });
    expect(await host.client.getExecutionStatus({ history: "all" }, "next-task", freshTask)).toMatchObject({ items: [] });
    expect(await host.client.getExecutionStatus({ merchantReference: "AC-44" }, "next-task", freshTask))
      .toMatchObject({ items: [] });
  });

  it("history: the desktop sign-in is issuer-specific and unavailable while the account changes", async () => {
    const stable = createReceiptOwnerReader(async () => "issuer", async () => "merchant");
    const other = createReceiptOwnerReader(async () => "other", async () => "merchant");
    const tag = await stable();
    expect(tag).toMatch(/^[0-9a-f]{64}$/);
    expect(await stable()).toBe(tag);
    expect(await other()).not.toBe(tag);
    const identities = ["merchant", "other"];
    expect(await createReceiptOwnerReader(async () => "issuer", async () => identities.shift()!)()).toBeNull();
    expect(await createReceiptOwnerReader(async () => null, async () => "merchant")()).toBeNull();
    expect(await createReceiptOwnerReader(async () => "issuer", async () => { throw new Error("signed out"); })()).toBeNull();
  });

  it("history: access checks precede page size, pagination and returning a receipt", async () => {
    const user = merchant();
    const { host } = await openReviewHost(undefined, false, INTENT_ID, user);
    await requestByBooking(host, "AC-44");
    const durable = host.installation.runtime.durableState;
    const event = durable.evidence.records().find(item => item.kind === "leg-submitted")!;
    const plan = durable.plannedOperations.lookup(event.idempotencyKey)!;
    const accounts = (await host.installation.runtime.getRuntime()).accountService;
    const rows = await accounts.listConnections();
    // Synthetic history over a real approved plan. The 65th newest row belongs to another user.
    const log = Array.from({ length: 66 }, (_, i) => ({ ...event, idempotencyKey: String(i) }));
    const history = {
      store: durable.store,
      evidence: { records: () => log },
      plannedOperations: {
        lookup: (key: string) => ({
          ...plan, idempotencyKey: key, merchantReference: "AC-" + key,
          receiptOwner: key === "1" ? "b".repeat(64) : plan.receiptOwner,
        }),
        dispatch: () => null,
      },
    } as unknown as typeof durable;
    const access = {
      currentOwner: async () => user.owner, financialActive: () => true, accounts: async () => rows,
    };
    const one = await readExecutionStatus(history, { history: "all" }, freshTask, access);
    expect(one.items).toHaveLength(64);
    expect(one).toMatchObject({ nextOffset: 64 });
    const two = await readExecutionStatus(history, { history: "all", offset: 64 }, freshTask, access);
    expect(two).toMatchObject({ items: [{ merchantReference: "AC-0" }] });
    expect(two).not.toHaveProperty("nextOffset");
    expect(await readExecutionStatus(history, { history: "all" }, freshTask, {
      ...access, accounts: async () => rows.map(row => ({ ...row, mode: "live" as const })),
    })).toMatchObject({ items: [] });
    expect(await readExecutionStatus(history, { history: "all" }, freshTask, {
      ...access, accounts: async () => { user.owner = "b".repeat(64); return rows; },
    })).toMatchObject({ items: [] });
  });

  it("AC-44 D: production eligibility through proposal-only approval creates one pending checkout", async () => {
    const { host } = await openReviewHost();
    const { outcome } = await requestByBooking(host, "AC-44");
    expect(outcome.kind === "executed" || outcome.kind === "reconciled").toBe(true);
    const paymentReference = firstCollection(host);
    const lookup = await host.client.adapterLookup({ providerId: PROVIDER, paymentReference }, SESSION, OWNER_SCOPE);
    expect(lookup).toMatchObject({ kind: "read", fields: { status: "pending", amountMinor: "30000", currency: "GHS" } });
  });

  it("AC-44 E: after a restart the merchant can find the receipt by booking without an intent ID", async () => {
    const { host } = await openReviewHost();
    await requestByBooking(host, "AC-44");
    host.installation.runtime.dispose();
    const { host: restarted } = await openReviewHost(host);
    const rows = await restarted.client.getExecutionStatus({ merchantReference: "AC-44" }, "fresh-session", OWNER_SCOPE);
    expect(rows).toMatchObject({ items: [{ merchantReference: "AC-44", paymentReference: firstCollection(host) }] });
  });

  it("AC-44 F: a payment made while the desktop was closed reaches durable settled status", async () => {
    const { host } = await openReviewHost();
    await requestByBooking(host, "AC-44");
    const paymentReference = firstCollection(host);
    host.installation.runtime.dispose();
    payer(host, "pay", paymentReference, "300.00");
    const { host: restarted } = await openReviewHost(host);
    const receipt = await restarted.client.adapterLookup({ providerId: PROVIDER, paymentReference }, "fresh-session", OWNER_SCOPE);
    expect(receipt).toMatchObject({ kind: "read", fields: { status: "settled", amountMinor: "30000", currency: "GHS" } });
    const rows = await restarted.client.getExecutionStatus({}, "fresh-session", OWNER_SCOPE);
    expect(payer(restarted, "list").counts.writes).toBe(1);
    expect(rows).toMatchObject({ items: [{ status: "settled", paymentReference }] });
    restarted.installation.runtime.dispose();
    const { host: reopened } = await openReviewHost(restarted);
    expect(await reopened.client.getExecutionStatus({ merchantReference: "AC-44" }, "next-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ status: "settled", paymentReference, merchantReference: "AC-44" }] });
    expect(payer(reopened, "list").counts).toMatchObject({ writes: 1, settlements: 1 });
  });

  it("AC-44 G: restarting the staged provider must not reuse a reference for a second booking", async () => {
    const { host } = await openReviewHost();
    await requestByBooking(host, "AC-44");
    const original = firstCollection(host);
    host.installation.runtime.dispose();
    const { host: restarted } = await openReviewHost(host, false, "77777880-7777-7e70-9abc-000000000c46");
    await requestByBooking(restarted, "AC-46");
    const status = await restarted.client.getExecutionStatus({}, "fresh-session", OWNER_SCOPE);
    expect(status).toMatchObject({ items: expect.arrayContaining([
      expect.objectContaining({ intentId: INTENT_ID, paymentReference: original }),
      expect.objectContaining({ intentId: "77777880-7777-7e70-9abc-000000000c46", paymentReference: expect.any(String) }),
    ]) });
    const rows = (status as { items: Array<{ paymentReference: string }> }).items;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(item => item.paymentReference)).size).toBe(2);
    expect(await restarted.client.getExecutionStatus({ merchantReference: "AC-44" }, "fresh-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ paymentReference: original, merchantReference: "AC-44" }] });
    expect(await restarted.client.getExecutionStatus({ merchantReference: "AC-44" }, "fresh-session",
      { ...OWNER_SCOPE, workspaceKey: "elsewhere" })).toMatchObject({ items: [] });
  });

  it("AC-45: recover the accepted collection when the reply was lost, without a second write", async () => {
    const { host, lost } = await openReviewHost(undefined, true);
    const { continuation } = await requestByBooking(host, "AC-45");
    expect(lost()).toBe(true);
    const before = await host.client.getExecutionStatus({}, SESSION, OWNER_SCOPE);
    expect(before).toMatchObject({ items: [{ status: "unknown_do_not_resubmit" }] });
    await submit(host, continuation);
    host.installation.runtime.dispose();
    const { host: restarted } = await openReviewHost(host);
    const recovered = await restarted.client.getExecutionStatus({}, "fresh-session", OWNER_SCOPE);
    expect(payer(restarted, "list").counts.writes).toBe(1);
    expect(payer(restarted, "list").payments.length).toBe(1);
    expect(payer(restarted, "list").counts.recoveries).toBe(1);
    expect(recovered).toMatchObject({ items: [{ status: "pending_at_provider", paymentReference: firstCollection(host) }] });
    const ref = firstCollection(restarted);
    restarted.installation.runtime.dispose();
    payer(restarted, "pay", ref, "300.00");
    const { host: paid } = await openReviewHost(restarted);
    expect(await paid.client.getExecutionStatus({ merchantReference: "AC-45" }, "paid-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ status: "settled", paymentReference: ref }] });
    expect(payer(paid, "list").counts).toMatchObject({ writes: 1, settlements: 1 });
  });

  it("AC-45: while paused a restart cannot ask the provider to recover a lost reply", async () => {
    const { host } = await openReviewHost(undefined, true);
    await requestByBooking(host, "AC-45");
    host.installation.runtime.durableState.installedReleases.pause(PROVIDER);
    const previous = payer(host, "list").counts;
    host.installation.runtime.dispose();
    const { host: paused } = await openReviewHost(host);
    expect(payer(paused, "list").counts).toEqual(previous);
    expect(await paused.client.getExecutionStatus({ merchantReference: "AC-45" }, "paused-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ status: "unknown_do_not_resubmit", paymentReference: null }] });
    paused.installation.runtime.durableState.installedReleases.resume(PROVIDER);
    paused.installation.runtime.dispose();
    const { host: resumed } = await openReviewHost(paused);
    expect(await resumed.client.getExecutionStatus({ merchantReference: "AC-45" }, "resumed-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ status: "pending_at_provider", paymentReference: firstCollection(resumed) }] });
    expect(payer(resumed, "list").counts).toMatchObject({ writes: 1, recoveries: 1 });
  });

  it("AC-46: a payment that settled after an adapter update is verified under the release that runs now", async () => {
    const { host } = await openReviewHost();
    await requestByBooking(host, "AC-46");
    const paymentReference = firstCollection(host);
    // The update comes first; the customer pays afterwards, with the desktop closed.
    install(host, UPDATED);
    host.installation.runtime.dispose();
    payer(host, "pay", paymentReference, "300.00");
    const { host: restarted } = await openReviewHost(host);
    // Verifying is a read: the plan's release may be an earlier one. The old approval is not reused,
    // nothing is submitted, and the write count does not move.
    expect(await restarted.client.getExecutionStatus({ merchantReference: "AC-46" }, "fresh-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ status: "settled", paymentReference, merchantReference: "AC-46" }] });
    expect(payer(restarted, "list").counts).toMatchObject({ writes: 1, settlements: 1 });
  });

  it("AC-47: a removed adapter reads nothing; after a reinstall nothing is verified until the merchant permits again", async () => {
    const { host } = await openReviewHost();
    await requestByBooking(host, "AC-47");
    const paymentReference = firstCollection(host);
    host.installation.runtime.durableState.installedReleases.remove(PROVIDER);
    host.installation.runtime.dispose();
    payer(host, "pay", paymentReference, "300.00");
    const before = payer(host, "list").counts;
    // Removed: the provider is never asked, and nothing is verified.
    const { host: removed } = await openReviewHost(host);
    expect(payer(removed, "list").counts).toEqual(before);
    expect(await removed.client.getExecutionStatus({ merchantReference: "AC-47" }, "fresh-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ paymentReference, status: expect.not.stringMatching(/^settled$/) }] });
    // The same bytes installed again are another installation: the earlier permission does not carry.
    install(removed);
    removed.installation.runtime.dispose();
    const { host: reinstalled } = await openReviewHost(removed);
    expect(payer(reinstalled, "list").counts).toEqual(before);
    expect(await reinstalled.client.getExecutionStatus({ merchantReference: "AC-47" }, "reinstalled-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ paymentReference, status: expect.not.stringMatching(/^settled$/) }] });
    // The merchant permits again; the next read verifies the payment, and no write is submitted.
    await connectAccount(reinstalled);
    await reconcileDesktopPayments(reinstalled.installation.runtime, () => createPayswapProviderAdapterRegistry(), undefined, NOW_ISO);
    expect(await reinstalled.client.getExecutionStatus({ merchantReference: "AC-47" }, "permitted-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ status: "settled", paymentReference, merchantReference: "AC-47" }] });
    expect(payer(reinstalled, "list").counts).toMatchObject({ writes: 1, settlements: 1 });
  });

  it("AC-48: a lost reply is not recovered by a later release — the payment stays unknown with one write", async () => {
    const { host, lost } = await openReviewHost(undefined, true);
    await requestByBooking(host, "AC-48");
    expect(lost()).toBe(true);
    install(host, UPDATED);
    host.installation.runtime.dispose();
    const { host: restarted } = await openReviewHost(host);
    // Only the release and installation that sent the write can name the object its own key produced.
    expect(payer(restarted, "list").counts).toMatchObject({ writes: 1, recoveries: 0 });
    expect(await restarted.client.getExecutionStatus({ merchantReference: "AC-48" }, "fresh-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ status: "unknown_do_not_resubmit", paymentReference: null }] });
  });

  it("AC-49: a release whose lookup cannot say when or for how much leaves a settled payment unverified", async () => {
    const { host } = await openReviewHost();
    await requestByBooking(host, "AC-49");
    const paymentReference = firstCollection(host);
    const before = payer(host, "list").counts;
    install(host, NARROWED);
    host.installation.runtime.dispose();
    payer(host, "pay", paymentReference, "300.00");
    const { host: restarted } = await openReviewHost(host);
    // A lookup that cannot say when or for how much a payment settled serves no write at all
    // (`write_read_cannot_close`), so no adapter is registered: the provider is not asked, the
    // receipt stays unverified, and nothing is submitted.
    expect(payer(restarted, "list").counts).toMatchObject({ reads: before.reads, writes: 1, settlements: 1 });
    expect(await restarted.client.getExecutionStatus({ merchantReference: "AC-49" }, "fresh-session", OWNER_SCOPE))
      .toMatchObject({ items: [{ paymentReference, merchantReference: "AC-49", status: "unknown_do_not_resubmit" }] });
  });

  it("AC-44 A: a connected merchant gets a decision using the production account resolver", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const runtime = host.installation.runtime;
    const resolvers = createPayswapProductionIntentResolvers({
      resolveScope: (sessionId) => sessionId === SESSION ? OWNER_SCOPE : null,
      getAccountService: async () => (await runtime.getRuntime()).accountService,
      readWriteCapabilityEvidence: async (id) => (await runtime.getRuntime()).writeCapabilityEvidence(id),
      now: () => NOW_ISO,
    });
    const intents = createPayswapIntentRuntime({
      ...resolvers, now: () => NOW_ISO, idMinter: () => INTENT_ID,
    });
    const compiled = await intents.compile({ ...DRAFT }, SESSION);
    expect(compiled.kind, JSON.stringify(compiled)).toBe("compiled");
    const decision = await intents.directOperationDecision(INTENT_ID, SESSION);
    expect(host.examplePay.writeCalls).toHaveLength(0);
    expect(decision.kind, JSON.stringify(decision)).toBe("opportunities");
    if (decision.kind === "opportunities") expect(decision.opportunities).toHaveLength(1);
  });

  it("AC-44 B: the proposal reference alone continues a permitted collection once", async () => {
    // Hold the sender facts fixed to isolate continuation from the preceding decision.
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const authority = await approveGhs300(host);
    const continuation = { contractVersion: "6.0.0", proposalId: authority.proposalId };
    const outcome = await submit(host, continuation);
    expect(outcome.kind === "reconciled" || outcome.kind === "executed", JSON.stringify(outcome)).toBe(true);
    expect(host.examplePay.writeCalls).toHaveLength(1);
    await submit(host, continuation);
    expect(host.examplePay.writeCalls).toHaveLength(1);
  });

  it("AC-44 C: a checkout is pending until the controlled payer pays", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const authority = await approveGhs300(host);
    await submit(host, authority.request);
    const [paymentReference] = host.examplePay.collections.keys();
    if (!paymentReference) throw new Error("The controlled service did not create the request");
    const lookup = () => host.client.adapterLookup(
      { providerId: PROVIDER, paymentReference }, SESSION, OWNER_SCOPE,
    );
    expect(await lookup()).toMatchObject({ kind: "read", fields: { reference: paymentReference, status: "pending" } });
    host.examplePay.settle(paymentReference, NOW_ISO);
    expect(await lookup()).toMatchObject({
      kind: "read", fields: { reference: paymentReference, status: "settled", amountMinor: "30000", currency: "GHS" },
    });
    expect(host.examplePay.writeCalls).toHaveLength(1);
  });

  it("W1: installation registers the running release's adapter — one approval is one checkout, read back through the release's own lookup", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const authority = await approveGhs300(host);

    const outcome = await submit(host, authority.request);
    expect(outcome.kind === "reconciled" || outcome.kind === "executed", JSON.stringify(outcome)).toBe(true);

    // The plan carried the release it was approved under, and the installation it was approved in.
    const plan = host.installation.runtime.durableState.plannedOperations.lookup(authority.idempotencyKey);
    expect(plan).toMatchObject({
      provider: PROVIDER,
      operation: CREATE,
      release: { providerId: PROVIDER, version: "1.2.0", policyRevision: 3 },
    });
    // Exactly one write, bound from the approved plan and nothing else.
    expect(host.examplePay.writeCalls).toHaveLength(1);
    expect(host.examplePay.writeCalls[0]!.inputs).toEqual({ amountMinor: "30000", currency: "GHS" });
    expect(host.examplePay.writeCalls[0]!.idempotencyKey).toBe(authority.idempotencyKey);
    expect(host.examplePay.collections.size).toBe(1);

    // The provider was read back once, through the release's lookup, for the created reference.
    expect(host.examplePay.calls).toHaveLength(1);
    expect(host.examplePay.calls[0]!.inputs).toEqual({ paymentReference: "col_controlled_1" });

    // Asking again never creates a second checkout.
    await submit(host, authority.request);
    expect(host.examplePay.collections.size).toBe(1);
  });

  it("W2: permission is asked before a card and before planning — an account that permitted only the lookup gets no card, zero writes and nothing planned", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host, [LOOKUP]);
    const compiled = await host.client.compileIntent(DRAFT, SESSION, OWNER_SCOPE);
    expect(compiled.kind).toBe("compiled");

    // The merchant is never asked to approve a write the account has not permitted.
    const issued = await host.client.requestAuthorization(INTENT_ID, SESSION, OWNER_SCOPE);
    expect(issued).toMatchObject({ kind: "refused", refusal: { code: "account_not_consented" } });
    expect(host.approval.proposals()).toHaveLength(0);
    expect(host.examplePay.writeCalls).toHaveLength(0);
  });

  it("W2b: a declined card is never a write — the proposal reference answers approval_denied, once and again", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const proposalId = await declineGhs300(host);

    const outcome = await submit(host, { contractVersion: "6.0.0", proposalId });
    expect(outcome).toMatchObject({ kind: "refused", refusal: { code: "approval_denied" } });
    expect(await submit(host, { contractVersion: "6.0.0", proposalId })).toMatchObject({
      kind: "refused",
      refusal: { code: "approval_denied" },
    });
    expect(host.examplePay.writeCalls).toHaveLength(0);
    expect(host.approval.grants()).toHaveLength(0);
  });

  it("B2: the card names the release and the installation it was reviewed under, and the grant carries them", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const authority = await approveGhs300(host);
    const running = host.installation.runtime.durableState.installedReleases.resolve(PROVIDER);
    if (running.kind !== "active") throw new Error("the release must be running");
    expect(authority.grant.tuple.release).toEqual(running.release.ref);
    // Never removed or revoked: the installation is named by the absence of a barrier.
    expect(authority.grant.tuple.consentBarrier).toBeUndefined();
    // The plan is approved under the same release the merchant saw on the card.
    await submit(host, authority.request);
    const plan = host.installation.runtime.durableState.plannedOperations.lookup(authority.idempotencyKey);
    expect(plan?.release).toEqual(running.release.ref);
  });

  it("B3: an approval given under one release is stale after an update — on either route, with zero writes", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const authority = await approveGhs300(host);
    // An update: the same checkout under another version, signed by the same publisher.
    const updated = signer.bundle({
      definition: encodeProviderDraft({ ...examplePayCollectionDefinition(), version: "1.2.1" }),
      policyOverrides: {
        issuedAt: "2026-12-27T12:00:00.000Z",
        expiresAt: RELEASE_FIXTURE_EXPIRES_AT,
        regions: ["GH"],
        version: "1.2.1",
        revision: 4,
        limits: { maxAmountMinor: "50000" },
      },
    });
    install(host, updated);

    expect(await submit(host, authority.request)).toMatchObject({
      kind: "refused",
      refusal: { code: "approval_stale" },
    });
    expect(await submit(host, { contractVersion: "6.0.0", proposalId: authority.proposalId })).toMatchObject({
      kind: "refused",
      refusal: { code: "approval_stale" },
    });
    expect(host.examplePay.writeCalls).toHaveLength(0);
    expect(host.installation.runtime.durableState.plannedOperations.lookup(authority.idempotencyKey)).toBeNull();

    // The merchant approves afresh: the next card names the release that runs now.
    const issued = await host.client.requestAuthorization(INTENT_ID, SESSION, OWNER_SCOPE);
    expect(issued).toMatchObject({ kind: "proposal_issued" });
    const next = host.approval.proposals().at(-1)!;
    expect(next.tuple.release).toMatchObject({ version: "1.2.1", policyRevision: 4 });
    expect(host.examplePay.writeCalls).toHaveLength(0);
  });

  it("B4: the same bytes installed again are another installation — the earlier approval is stale even though the release is running", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const authority = await approveGhs300(host);
    const record = host.installation.runtime.durableState.installedReleases;
    record.remove(PROVIDER);
    expect(install(host)).toBeUndefined();
    // The same four fields as the approval names, and running — only the installation differs.
    const again = record.resolve(PROVIDER);
    expect(again.kind).toBe("active");
    expect(again.kind === "active" && again.release.ref).toEqual(authority.grant.tuple.release);

    expect(await submit(host, authority.request)).toMatchObject({
      kind: "refused",
      refusal: { code: "approval_stale" },
    });
    expect(await submit(host, { contractVersion: "6.0.0", proposalId: authority.proposalId })).toMatchObject({
      kind: "refused",
      refusal: { code: "approval_stale" },
    });
    expect(host.examplePay.writeCalls).toHaveLength(0);
  });

  it("B5: an approval that names no release is no approval of an installed write — approval_not_bound, zero writes", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    // The face's own card, left pending, with the binding stripped: what a host that binds
    // nothing would show. It is the only approval minted for the intent.
    const card = await requestCard(host);
    const { release: _release, consentBarrier: _barrier, ...unbound } = card.tuple;
    const { proposalId, grant } = approveTuple(host, unbound as PayswapAuthorizationTuple);

    expect(await submit(host, fullRequest(card, grant, proposalId))).toMatchObject({
      kind: "refused",
      refusal: { code: "approval_not_bound" },
    });
    expect(await submit(host, { contractVersion: "6.0.0", proposalId })).toMatchObject({
      kind: "refused",
      refusal: { code: "continuation_provider_unknown" },
    });
    expect(host.examplePay.writeCalls).toHaveLength(0);
  });

  it("W3: a paused adapter does not dispatch — release_not_running with zero writes", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const authority = await approveGhs300(host);
    host.installation.runtime.durableState.installedReleases.pause(PROVIDER);

    const outcome = await submit(host, authority.request);
    expect(outcome).toMatchObject({ kind: "refused", refusal: { code: "release_not_running" } });
    expect(host.examplePay.writeCalls).toHaveLength(0);
  });

  it("W4: a removed adapter never runs an earlier approval — release_not_running with zero writes", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const authority = await approveGhs300(host);
    host.installation.runtime.durableState.installedReleases.remove(PROVIDER);

    const outcome = await submit(host, authority.request);
    expect(outcome).toMatchObject({ kind: "refused", refusal: { code: "release_not_running" } });
    expect(host.examplePay.writeCalls).toHaveLength(0);
  });

  it("W5: lookup alone leaves the status pending until reconciliation", async () => {
    const host = await freshHost();
    install(host);
    await connectAccount(host);
    const authority = await approveGhs300(host);
    await submit(host, authority.request);
    expect(host.examplePay.collections.size).toBe(1);
    // The controlled provider keeps what it created across a restart, as a real provider would.
    const journal = [...host.examplePay.collections].map(([, collection]) => ({
      key: host.examplePay.writeCalls[0]!.idempotencyKey,
      collection,
    }));
    host.installation.runtime.dispose();
    const restarted = await assemble(
      host.dir,
      createPayswapControlledExamplePay(undefined, journal.map((entry) => ({ key: entry.key, collection: entry.collection }))),
      true,
    );

    // This older case uses the internal ID and a replayed test journal. AC-44 E-G cover booking labels.
    const status = await restarted.client.getExecutionStatus({ intentId: INTENT_ID }, SESSION, OWNER_SCOPE);
    expect(status).toMatchObject({
      kind: "execution_status",
      items: [{
        idempotencyKey: authority.idempotencyKey,
        intentId: INTENT_ID,
        provider: PROVIDER,
        paymentReference: "col_controlled_1",
        status: "pending_at_provider",
      }],
    });
    const item = (status as { items: Array<{ provider: string | null; paymentReference: string | null }> }).items[0]!;
    expect(item.provider).not.toBeNull();
    expect(item.paymentReference).not.toBeNull();

    // The payer pays; the receipt's terms are asked with exactly what the status named.
    restarted.examplePay.settle(item.paymentReference!, NOW_ISO);
    const receipt = await restarted.client.adapterLookup(
      { providerId: item.provider!, paymentReference: item.paymentReference! },
      SESSION,
      OWNER_SCOPE,
    );
    expect(receipt).toMatchObject({
      kind: "read",
      fields: { reference: "col_controlled_1", status: "settled", amountMinor: "30000", currency: "GHS" },
    });
    // The status still says pending: only a recorded reconciliation decides a payment's
    // result, and the lookup is a read. The reference it names does not change.
    expect(await restarted.client.getExecutionStatus({ intentId: INTENT_ID }, SESSION, OWNER_SCOPE)).toMatchObject({
      kind: "execution_status",
      items: [{ status: "pending_at_provider", provider: PROVIDER, paymentReference: "col_controlled_1" }],
    });
    expect(restarted.examplePay.writeCalls).toHaveLength(0);
  });
});
