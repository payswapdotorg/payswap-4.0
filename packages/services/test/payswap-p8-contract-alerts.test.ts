import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeAbiParameters, encodeEventTopics, parseAbi, type Abi, type Hex } from "viem";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalizePayswapAdapterBinding,
  checkContractAlertAllowed,
  decodeAndFormatContractAlertLog,
  encodeAlertEventTopics,
  formatAlertTokenAmount,
  sha256PrefixedHex,
  type PayswapAdapterBindingV2,
  type PayswapContractAlertRawLog,
  type PayswapContractAlertRule,
} from "@zcode/shared/payswap";
import {
  BASE_SEPOLIA_USDC_ADDRESS,
  BASE_SEPOLIA_USDC_ERC20_ABI,
  checkReviewedRpcEgressUrl,
  PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING,
  PayswapContractAlertPoller,
  PayswapContractAlertStore,
  type PayswapContractRpcClient,
  type RpcDnsLookupFn,
} from "../src/payswap/contractAdapter/index.js";

const TRANSFER_TOPIC0 =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as Hex;
const APPROVAL_TOPIC0 =
  "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925" as Hex;

const UNISWAP_V3_SWAP_ABI = parseAbi([
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
]) as Abi;

const ALICE = "0x1111111111111111111111111111111111111111";
const BOB = "0x2222222222222222222222222222222222222222";
const CAROL = "0x3333333333333333333333333333333333333333";

const PUBLIC_DNS: RpcDnsLookupFn = async () => [{ address: "104.18.0.1", family: 4 }];

const tmpDirs: string[] = [];
function makeTmpStoreFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "payswap-alerts-"));
  tmpDirs.push(dir);
  return path.join(dir, "alerts.json");
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTransferLog(params: {
  from: string;
  to: string;
  value: bigint;
  blockNumber: number;
  blockHash: string;
  txHash: string;
  logIndex: number;
  removed?: boolean;
}): PayswapContractAlertRawLog {
  const topics = encodeEventTopics({
    abi: BASE_SEPOLIA_USDC_ERC20_ABI,
    eventName: "Transfer",
    args: { from: params.from as Hex, to: params.to as Hex },
  }) as Hex[];
  const data = encodeAbiParameters([{ type: "uint256" }], [params.value]);
  return {
    address: BASE_SEPOLIA_USDC_ADDRESS,
    topics,
    data,
    blockNumber: `0x${params.blockNumber.toString(16)}`,
    blockHash: params.blockHash,
    transactionHash: params.txHash,
    logIndex: `0x${params.logIndex.toString(16)}`,
    ...(params.removed ? { removed: true } : {}),
  };
}

describe("PaySwap P8 smart-contract on-chain alerts", () => {
  it("encodes event topic0 and indexed address filters and refuses invalid filters", () => {
    const toOnly = encodeAlertEventTopics({
      abi: BASE_SEPOLIA_USDC_ERC20_ABI,
      eventName: "Transfer",
      addressFilters: [{ paramName: "to", address: BOB.toLowerCase() }],
    });
    expect(toOnly.kind).toBe("encoded");
    if (toOnly.kind === "encoded") {
      expect(toOnly.topic0).toBe(TRANSFER_TOPIC0);
      expect(toOnly.topics).toEqual([
        TRANSFER_TOPIC0,
        null,
        "0x0000000000000000000000002222222222222222222222222222222222222222",
      ]);
    }

    const fromOnly = encodeAlertEventTopics({
      abi: BASE_SEPOLIA_USDC_ERC20_ABI,
      eventName: "Transfer",
      addressFilters: [{ paramName: "from", address: ALICE }],
    });
    expect(fromOnly.kind).toBe("encoded");
    if (fromOnly.kind === "encoded") {
      expect(fromOnly.topics).toEqual([
        TRANSFER_TOPIC0,
        "0x0000000000000000000000001111111111111111111111111111111111111111",
      ]);
    }

    const swapEnc = encodeAlertEventTopics({
      abi: UNISWAP_V3_SWAP_ABI,
      eventName: "Swap",
      addressFilters: [{ paramName: "recipient", address: CAROL }],
    });
    expect(swapEnc.kind).toBe("encoded");
    if (swapEnc.kind === "encoded") {
      expect(swapEnc.topics.length).toBe(3);
      expect(swapEnc.topics[1]).toBeNull();
      expect(swapEnc.topics[2]).toBe(
        "0x0000000000000000000000003333333333333333333333333333333333333333",
      );
    }

    const nonIndexed = encodeAlertEventTopics({
      abi: BASE_SEPOLIA_USDC_ERC20_ABI,
      eventName: "Transfer",
      addressFilters: [{ paramName: "value", address: ALICE }],
    });
    expect(nonIndexed.kind).toBe("refused");
    if (nonIndexed.kind === "refused") expect(nonIndexed.code).toBe("invalid_filter_param");

    const badAddr = encodeAlertEventTopics({
      abi: BASE_SEPOLIA_USDC_ERC20_ABI,
      eventName: "Transfer",
      addressFilters: [{ paramName: "to", address: "0x1234" }],
    });
    expect(badAddr.kind).toBe("refused");
    if (badAddr.kind === "refused") expect(badAddr.code).toBe("invalid_filter_address");

    const unknown = encodeAlertEventTopics({
      abi: BASE_SEPOLIA_USDC_ERC20_ABI,
      eventName: "DoesNotExist",
    });
    expect(unknown.kind).toBe("refused");
    if (unknown.kind === "refused") expect(unknown.code).toBe("unknown_event");
  });

  it("enforces signed alertEventTopics, refuses unsigned events and tampered bindings, and gates unverified contracts", () => {
    const bindingBytes = canonicalizePayswapAdapterBinding(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING);
    const bindingDigest = sha256PrefixedHex(bindingBytes);

    // Signed Transfer topic is allowed
    const allowed = checkContractAlertAllowed({
      bindingBytes,
      expectedBindingDigest: bindingDigest,
      contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
      topic0: TRANSFER_TOPIC0,
    });
    expect(allowed.kind).toBe("allowed");

    // Unsigned Approval topic is refused
    const unsigned = checkContractAlertAllowed({
      bindingBytes,
      expectedBindingDigest: bindingDigest,
      contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
      topic0: APPROVAL_TOPIC0,
    });
    expect(unsigned.kind).toBe("refused");
    if (unsigned.kind === "refused") expect(unsigned.code).toBe("alert_event_not_allowed");

    // Tampered binding bytes (adding Approval topic without updating signed digest) are refused
    const tamperedBinding: PayswapAdapterBindingV2 = {
      ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING,
      contract: {
        ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!,
        contracts: [
          {
            ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!.contracts[0]!,
            alertEventTopics: [TRANSFER_TOPIC0, APPROVAL_TOPIC0],
          },
        ],
      },
    };
    const tamperedBytes = canonicalizePayswapAdapterBinding(tamperedBinding);
    const tampered = checkContractAlertAllowed({
      bindingBytes: tamperedBytes,
      expectedBindingDigest: bindingDigest,
      contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
      topic0: APPROVAL_TOPIC0,
    });
    expect(tampered.kind).toBe("refused");
    if (tampered.kind === "refused") expect(tampered.code).toBe("binding_tampered");

    // Unverified contract without reviewed alertEventTopics is refused
    const unverifiedNoAlerts: PayswapAdapterBindingV2 = {
      ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING,
      contract: {
        ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!,
        verificationPolicy: "allow-unverified-read-only",
        contracts: [
          {
            ...PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.contract!.contracts[0]!,
            abiVerified: false,
            allowedWriteSelectors: [],
            alertEventTopics: [],
          },
        ],
        writePolicy: undefined,
      },
    };
    const unvRefused = checkContractAlertAllowed({
      binding: unverifiedNoAlerts,
      contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
      topic0: TRANSFER_TOPIC0,
    });
    expect(unvRefused.kind).toBe("refused");
    if (unvRefused.kind === "refused") {
      expect(unvRefused.code).toBe("unverified_contract_alerts_forbidden");
    }

    // Unverified contract WITH reviewed profile explicitly allowing topic0 is permitted
    const unverifiedReviewed: PayswapAdapterBindingV2 = {
      ...unverifiedNoAlerts,
      contract: {
        ...unverifiedNoAlerts.contract!,
        contracts: [
          {
            ...unverifiedNoAlerts.contract!.contracts[0]!,
            alertEventTopics: [TRANSFER_TOPIC0],
          },
        ],
      },
    };
    const unvAllowed = checkContractAlertAllowed({
      binding: unverifiedReviewed,
      contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
      topic0: TRANSFER_TOPIC0,
    });
    expect(unvAllowed.kind).toBe("allowed");
  });

  it("enforces egress hardening: HTTPS, reviewed host allowlist, DNS & IPv6/IPv4-mapped private IP blocking", async () => {
    const allowedHosts = ["sepolia.base.org"];

    const ok = await checkReviewedRpcEgressUrl({
      rpcUrl: "https://sepolia.base.org",
      allowedHosts,
      dnsLookup: PUBLIC_DNS,
    });
    expect(ok.kind).toBe("allowed");

    const httpBlocked = await checkReviewedRpcEgressUrl({
      rpcUrl: "http://sepolia.base.org",
      allowedHosts,
      dnsLookup: PUBLIC_DNS,
    });
    expect(httpBlocked.kind).toBe("blocked");
    if (httpBlocked.kind === "blocked") expect(httpBlocked.code).toBe("https_required");

    const unreviewedHost = await checkReviewedRpcEgressUrl({
      rpcUrl: "https://evil.example.com",
      allowedHosts,
      dnsLookup: PUBLIC_DNS,
    });
    expect(unreviewedHost.kind).toBe("blocked");
    if (unreviewedHost.kind === "blocked") expect(unreviewedHost.code).toBe("host_not_allowlisted");

    const rawIp = await checkReviewedRpcEgressUrl({
      rpcUrl: "https://127.0.0.1:8545",
      allowedHosts: ["127.0.0.1"],
      dnsLookup: PUBLIC_DNS,
    });
    expect(rawIp.kind).toBe("blocked");
    if (rawIp.kind === "blocked") expect(rawIp.code).toBe("ip_literal_forbidden");

    const localhostBlocked = await checkReviewedRpcEgressUrl({
      rpcUrl: "https://localhost:8545",
      allowedHosts: ["localhost"],
      dnsLookup: PUBLIC_DNS,
    });
    expect(localhostBlocked.kind).toBe("blocked");
    if (localhostBlocked.kind === "blocked") {
      expect(localhostBlocked.code).toBe("single_label_host_forbidden");
    }

    const privateIps = [
      { address: "127.0.0.1", family: 4 },
      { address: "10.0.0.5", family: 4 },
      { address: "169.254.169.254", family: 4 },
      { address: "192.168.1.1", family: 4 },
      { address: "::1", family: 6 },
      { address: "fc00::1", family: 6 },
      { address: "fe80::1", family: 6 },
      { address: "::ffff:7f00:1", family: 6 },
      { address: "::ffff:a9fe:a9fe", family: 6 },
    ];
    for (const badIp of privateIps) {
      const res = await checkReviewedRpcEgressUrl({
        rpcUrl: "https://sepolia.base.org",
        allowedHosts,
        dnsLookup: async () => [{ address: "104.18.0.1", family: 4 }, badIp],
      });
      expect(res.kind).toBe("blocked");
      if (res.kind === "blocked") expect(res.code).toBe("private_ip_blocked");
    }
  });

  it("decodes USDC Transfer and Uniswap Swap logs into plain-language notifications with decimals & explorer links", () => {
    expect(formatAlertTokenAmount(5_000_000n, 6)).toBe("5.00");
    expect(formatAlertTokenAmount(1_234_567n, 6)).toBe("1.234567");

    const txHash = "0x" + "ab".repeat(32);
    const log = makeTransferLog({
      from: ALICE,
      to: BOB,
      value: 5_000_000n,
      blockNumber: 12000,
      blockHash: "0x" + "11".repeat(32),
      txHash,
      logIndex: 2,
    });

    const received = decodeAndFormatContractAlertLog({
      abi: BASE_SEPOLIA_USDC_ERC20_ABI,
      log,
      alertId: "usdc-in",
      providerId: PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.providerId,
      chainId: "eip155:84532",
      tokenMeta: { symbol: "USDC", decimals: 6 },
      addressFilters: [{ paramName: "to", address: BOB }],
      confirmations: 4,
      timestampMs: 1_700_000_000_000,
    });
    expect(received.kind).toBe("decoded");
    if (received.kind === "decoded") {
      expect(received.notification.summary).toBe(
        "Received 5.00 USDC from 0x1111…1111 on Base Sepolia",
      );
      expect(received.notification.explorerTxUrl).toBe(
        `https://sepolia.basescan.org/tx/${txHash}`,
      );
      expect(received.notification.fields.formattedAmount).toBe("5.00 USDC");
    }

    const swapTopics = encodeEventTopics({
      abi: UNISWAP_V3_SWAP_ABI,
      eventName: "Swap",
      args: { sender: ALICE as Hex, recipient: CAROL as Hex },
    }) as Hex[];
    const swapData = encodeAbiParameters(
      [
        { type: "int256" },
        { type: "int256" },
        { type: "uint160" },
        { type: "uint128" },
        { type: "int24" },
      ],
      [-5_000_000n, 2_000_000_000_000_000n, 1n, 100n, 10],
    );
    const swapDecoded = decodeAndFormatContractAlertLog({
      abi: UNISWAP_V3_SWAP_ABI,
      log: {
        address: BASE_SEPOLIA_USDC_ADDRESS,
        topics: swapTopics,
        data: swapData,
        blockNumber: "0x2ee0",
        blockHash: "0x" + "22".repeat(32),
        transactionHash: "0x" + "cd".repeat(32),
        logIndex: "0x0",
      },
      alertId: "swap-1",
      providerId: "example-contract.base-sepolia-pool",
      chainId: "eip155:84532",
      confirmations: 3,
      timestampMs: 1_700_000_000_000,
    });
    expect(swapDecoded.kind).toBe("decoded");
    if (swapDecoded.kind === "decoded") {
      expect(swapDecoded.notification.summary).toContain("Swap on Base Sepolia");
      expect(swapDecoded.notification.summary).toContain("0x1111…1111 → 0x3333…3333");
    }
  });

  it("persists durable cursor across restart, handles reorgs with confirmation depth, and deduplicates logs", async () => {
    const storeFile = makeTmpStoreFile();
    const bindingBytes = canonicalizePayswapAdapterBinding(PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING);
    const bindingDigest = sha256PrefixedHex(bindingBytes);

    const rule: PayswapContractAlertRule = {
      alertId: "usdc-to-bob",
      providerId: PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.providerId,
      chainId: "eip155:84532",
      contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
      eventName: "Transfer",
      topic0: TRANSFER_TOPIC0,
      addressFilters: [{ paramName: "to", address: BOB }],
      tokenMeta: { symbol: "USDC", decimals: 6 },
      enabled: true,
    };

    const tx1 = "0x" + "aa".repeat(32);
    const tx2 = "0x" + "bb".repeat(32);
    const log1 = makeTransferLog({
      from: ALICE,
      to: BOB,
      value: 5_000_000n,
      blockNumber: 100,
      blockHash: "0x" + "01".repeat(32),
      txHash: tx1,
      logIndex: 0,
    });
    const removedLog = makeTransferLog({
      from: ALICE,
      to: BOB,
      value: 9_000_000n,
      blockNumber: 100,
      blockHash: "0x" + "01".repeat(32),
      txHash: "0x" + "99".repeat(32),
      logIndex: 1,
      removed: true,
    });

    let tip = 103; // with confirmationDepth=3 -> safeHead=100
    let block100Hash = "0x" + "01".repeat(32);
    let logsForRange: PayswapContractAlertRawLog[] = [log1, removedLog];
    const requestedRanges: { fromBlock: string; toBlock: string }[] = [];

    const rpcClient: PayswapContractRpcClient = {
      async call(method, params) {
        if (method === "eth_blockNumber") return `0x${tip.toString(16)}`;
        if (method === "eth_getBlockByNumber") {
          const tag = params[0] as string;
          if (tag === "0x64") return { hash: block100Hash };
          return { hash: "0x" + "02".repeat(32) };
        }
        if (method === "eth_getLogs") {
          const filter = params[0] as { fromBlock: string; toBlock: string };
          requestedRanges.push({ fromBlock: filter.fromBlock, toBlock: filter.toBlock });
          return logsForRange;
        }
        throw new Error(`Unexpected RPC method ${method}`);
      },
    };

    const store1 = new PayswapContractAlertStore({ filePath: storeFile, maxHistory: 3 });
    store1.upsertRule(rule);

    let clock = 1_700_000_000_000;
    const poller1 = new PayswapContractAlertPoller({
      store: store1,
      rpcUrl: "https://sepolia.base.org",
      abi: BASE_SEPOLIA_USDC_ERC20_ABI,
      bindingBytes,
      expectedBindingDigest: bindingDigest,
      dnsLookup: PUBLIC_DNS,
      rpcClient,
      confirmationDepth: 3,
      initialLookbackBlocks: 5,
      minRequestIntervalMs: 0,
      now: () => clock,
    });

    const r1 = await poller1.pollOnce();
    expect(r1.kind).toBe("ok");
    expect(r1.safeHead).toBe(100);
    expect(r1.notifications).toHaveLength(1);
    expect(r1.notifications[0]?.summary).toBe("Received 5.00 USDC from 0x1111…1111 on Base Sepolia");
    expect(store1.getCursor("usdc-to-bob")?.lastFinalizedBlock).toBe(100);

    // Simulate restart: brand-new store & poller on the same file
    const store2 = new PayswapContractAlertStore({ filePath: storeFile, maxHistory: 3 });
    expect(store2.getCursor("usdc-to-bob")?.lastFinalizedBlock).toBe(100);
    expect(store2.listNotifications()).toHaveLength(1);

    // Simulate a reorg at block 100 + advance tip to 105 (safeHead=102)
    tip = 105;
    block100Hash = "0x" + "ff".repeat(32); // hash changed -> reorg!
    const log2 = makeTransferLog({
      from: CAROL,
      to: BOB,
      value: 2_500_000n,
      blockNumber: 101,
      blockHash: "0x" + "02".repeat(32),
      txHash: tx2,
      logIndex: 0,
    });
    // RPC returns both log1 (duplicate) and log2 (new) on rewind scan
    logsForRange = [log1, log2];

    const poller2 = new PayswapContractAlertPoller({
      store: store2,
      rpcUrl: "https://sepolia.base.org",
      abi: BASE_SEPOLIA_USDC_ERC20_ABI,
      bindingBytes,
      expectedBindingDigest: bindingDigest,
      dnsLookup: PUBLIC_DNS,
      rpcClient,
      confirmationDepth: 3,
      minRequestIntervalMs: 0,
      now: () => clock,
    });

    const r2 = await poller2.pollOnce();
    expect(r2.kind).toBe("ok");
    expect(r2.reorgDetected).toBe(true);
    // log1 was deduplicated; only log2 is emitted!
    expect(r2.notifications).toHaveLength(1);
    expect(r2.notifications[0]?.transactionHash).toBe(tx2);
    expect(r2.notifications[0]?.summary).toBe("Received 2.50 USDC from 0x3333…3333 on Base Sepolia");
    expect(store2.listNotifications()).toHaveLength(2);
    expect(store2.getCursor("usdc-to-bob")?.lastFinalizedBlock).toBe(102);
    expect(requestedRanges[1]?.fromBlock).toBe("0x5e"); // rewound from 100 by 6 blocks -> 94 (0x5e)
  });

  it("enforces rate limits and exponential backoff with no retry storms", async () => {
    const storeFile = makeTmpStoreFile();
    const store = new PayswapContractAlertStore({ filePath: storeFile });
    store.upsertRule({
      alertId: "usdc-rate",
      providerId: PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING.providerId,
      chainId: "eip155:84532",
      contractAddress: BASE_SEPOLIA_USDC_ADDRESS,
      eventName: "Transfer",
      topic0: TRANSFER_TOPIC0,
      enabled: true,
    });

    let clock = 1_700_000_000_000;
    let rpcCalls = 0;
    let shouldFail = true;
    const rpcClient: PayswapContractRpcClient = {
      async call(method) {
        rpcCalls += 1;
        if (shouldFail) throw new Error("429 Too Many Requests");
        if (method === "eth_blockNumber") return "0x64";
        if (method === "eth_getLogs") return [];
        if (method === "eth_getBlockByNumber") return { hash: "0x" + "01".repeat(32) };
        return null;
      },
    };

    const poller = new PayswapContractAlertPoller({
      store,
      rpcUrl: "https://sepolia.base.org",
      abi: BASE_SEPOLIA_USDC_ERC20_ABI,
      binding: PAYSWAP_BASE_SEPOLIA_USDC_CONTRACT_BINDING,
      dnsLookup: PUBLIC_DNS,
      rpcClient,
      baseBackoffMs: 1_000,
      maxBackoffMs: 10_000,
      minRequestIntervalMs: 0,
      maxRequestsPerMinute: 2,
      now: () => clock,
    });

    // First failure -> 1000ms backoff
    const e1 = await poller.pollOnce();
    expect(e1.kind).toBe("error");
    expect(e1.retryAfterMs).toBe(1_000);
    expect(rpcCalls).toBe(1);

    // Immediate retry during backoff does NOT hit RPC
    const b1 = await poller.pollOnce();
    expect(b1.kind).toBe("backoff");
    expect(rpcCalls).toBe(1);

    // Advance past backoff, fail again -> 2000ms backoff
    clock += 1_000;
    const e2 = await poller.pollOnce();
    expect(e2.kind).toBe("error");
    expect(e2.retryAfterMs).toBe(2_000);
    expect(rpcCalls).toBe(2);

    // Advance past backoff & recover, but maxRequestsPerMinute=2 still within 60s -> rate_limited
    clock += 2_000;
    shouldFail = false;
    const rl = await poller.pollOnce();
    expect(rl.kind).toBe("rate_limited");

    // Advance past 60s window -> succeeds and resets backoff
    clock += 61_000;
    const ok = await poller.pollOnce();
    expect(ok.kind).toBe("ok");
    expect(poller.getBackoffState().consecutiveErrors).toBe(0);
  });
});
