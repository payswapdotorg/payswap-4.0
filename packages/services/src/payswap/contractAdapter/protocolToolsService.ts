/**
 * PaySwap P8 — Curated protocol tools service (protocol_describe, protocol_read,
 * protocol_plan_action, protocol_action_status; protocol_call off by default).
 */

import { decodeFunctionResult, getAddress, isAddress, type Abi, type Hex } from "viem";
import {
  computeAbiDigest,
  validateAndEncodeTypedIntent,
  type PayswapProtocolManifestV1,
} from "@zcode/shared/payswap";
import type { PayswapContractRpcClient } from "./abiFetcher.js";
import type { PayswapContractSimulator } from "./simulator.js";
import type { PayswapContractDailySpendLedger } from "./writeExecutor.js";
import {
  createPayswapProtocolActionStatusStore,
  type PayswapProtocolActionStatusStore,
} from "./protocolActionStore.js";
import {
  planProtocolActionBundle,
  resolveAndVerifyChildPool,
  type ProtocolActionStepIntent,
} from "./protocolRuntime.js";

export function createPayswapProtocolToolsService(options: {
  readonly manifests: readonly PayswapProtocolManifestV1[];
  readonly abisByProtocol?: Readonly<Record<string, Readonly<Record<string, Abi>>>>;
  readonly rpcClient?: PayswapContractRpcClient;
  readonly simulator?: PayswapContractSimulator;
  readonly dailySpendLedger?: PayswapContractDailySpendLedger;
  readonly statusStore?: PayswapProtocolActionStatusStore;
  readonly allowLowLevelProtocolCall?: boolean;
  /** Host-side wallet capability resolver (derives EIP-5792 atomic batch support; never trusted from caller). */
  readonly resolveWalletCapabilities?: (input: {
    readonly fromAddress: string;
    readonly chainId: string;
  }) =>
    | Promise<{ readonly eip5792AtomicBatch: boolean }>
    | { readonly eip5792AtomicBatch: boolean };
}) {
  const allowLowLevel = options.allowLowLevelProtocolCall === true;
  const statusStore = options.statusStore ?? createPayswapProtocolActionStatusStore();

  function findManifest(protocolId: string): PayswapProtocolManifestV1 | null {
    return options.manifests.find((m) => m.protocolId === protocolId) ?? null;
  }

  return {
    describe() {
      return {
        ok: true as const,
        tool: "protocol_describe" as const,
        lowLevelProtocolCallEnabled: allowLowLevel,
        protocols: options.manifests.map((m) => ({
          protocolId: m.protocolId,
          protocolName: m.protocolName,
          manifestVersion: m.manifestVersion,
          contractCount: m.contracts.length,
          actions: m.actions.map((a) => ({
            actionId: a.actionId,
            label: a.label,
            description: a.description,
          })),
        })),
      };
    },

    async read(input: {
      readonly protocolId: string;
      readonly chainId: string;
      readonly contractId: string;
      readonly functionName: string;
      readonly args: readonly unknown[];
      readonly blockTag?: string;
      /** Required when reading a discovered child contract (e.g. UniswapV3Pool). */
      readonly childPoolLookup?: {
        readonly tokenA: string;
        readonly tokenB: string;
        readonly fee: number;
      };
    }) {
      if (!options.rpcClient) {
        return {
          ok: false as const,
          tool: "protocol_read" as const,
          code: "rpc_client_unavailable" as const,
          message: "Protocol read RPC client is not configured.",
        };
      }
      const manifest = findManifest(input.protocolId);
      if (!manifest) {
        return {
          ok: false as const,
          tool: "protocol_read" as const,
          code: "unknown_protocol" as const,
          message: `Protocol "${input.protocolId}" is not installed.`,
        };
      }
      const contract = manifest.contracts.find((c) => c.contractId === input.contractId);
      if (!contract) {
        return {
          ok: false as const,
          tool: "protocol_read" as const,
          code: "contract_not_in_manifest" as const,
          message: `Contract "${input.contractId}" is not declared in "${input.protocolId}".`,
        };
      }
      const abi = options.abisByProtocol?.[input.protocolId]?.[input.contractId];
      if (!abi || computeAbiDigest(abi) !== contract.abiDigest) {
        return {
          ok: false as const,
          tool: "protocol_read" as const,
          code: "abi_missing_or_digest_mismatch" as const,
          message: `ABI for "${input.contractId}" is missing or does not match signed abiDigest.`,
        };
      }
      let targetAddress: string;
      if (contract.discoveryMode === "discovered") {
        if (!input.childPoolLookup) {
          return {
            ok: false as const,
            tool: "protocol_read" as const,
            code: "child_pool_lookup_required" as const,
            message: `Discovered child contract "${input.contractId}" requires childPoolLookup (tokenA, tokenB, fee) for factory + CREATE2 verification.`,
          };
        }
        const preEncode = validateAndEncodeTypedIntent({
          abi,
          intent: {
            contractAddress: "0x0000000000000000000000000000000000000001",
            functionName: input.functionName,
            args: input.args,
          },
        });
        if (preEncode.kind === "refused") {
          return {
            ok: false as const,
            tool: "protocol_read" as const,
            code: "invalid_read_intent" as const,
            message: preEncode.message,
          };
        }
        const verified = await resolveAndVerifyChildPool({
          manifest,
          chainId: input.chainId,
          childContractId: input.contractId,
          tokenA: input.childPoolLookup.tokenA,
          tokenB: input.childPoolLookup.tokenB,
          fee: input.childPoolLookup.fee,
          rpcClient: options.rpcClient,
          requestedSelector: preEncode.encoded.selector,
        });
        if (!verified.ok) {
          return {
            ok: false as const,
            tool: "protocol_read" as const,
            code: verified.code,
            message: verified.message,
          };
        }
        targetAddress = verified.poolAddress;
      } else {
        const addrEntry = manifest.addressesByNetwork[input.chainId]?.[input.contractId];
        if (!addrEntry || !isAddress(addrEntry.address)) {
          return {
            ok: false as const,
            tool: "protocol_read" as const,
            code: "contract_not_in_address_book" as const,
            message: `Signed address for "${input.contractId}" is missing on ${input.chainId}.`,
          };
        }
        targetAddress = getAddress(addrEntry.address);
      }
      const encodedRes = validateAndEncodeTypedIntent({
        abi,
        intent: {
          contractAddress: targetAddress,
          functionName: input.functionName,
          args: input.args,
        },
      });
      if (encodedRes.kind === "refused") {
        return {
          ok: false as const,
          tool: "protocol_read" as const,
          code: "invalid_read_intent" as const,
          message: encodedRes.message,
        };
      }
      const encoded = encodedRes.encoded;
      if (
        !contract.allowedReadSelectors.some(
          (s) => s.toLowerCase() === encoded.selector.toLowerCase(),
        )
      ) {
        return {
          ok: false as const,
          tool: "protocol_read" as const,
          code: "read_selector_not_allowed" as const,
          message: `Read function "${encoded.functionName}" (${encoded.selector}) is not in signed allowedReadSelectors.`,
        };
      }
      const raw = await options.rpcClient.call("eth_call", [
        { to: encoded.contractAddress, data: encoded.calldata },
        input.blockTag ?? "latest",
      ]);
      if (typeof raw !== "string" || !raw.startsWith("0x")) {
        return {
          ok: false as const,
          tool: "protocol_read" as const,
          code: "rpc_read_failed" as const,
          message: "eth_call returned non-hex result.",
        };
      }
      const decoded = decodeFunctionResult({
        abi,
        functionName: encoded.functionName,
        data: raw as Hex,
      });
      const jsonSafe = (v: unknown): unknown =>
        typeof v === "bigint"
          ? v.toString()
          : Array.isArray(v)
            ? v.map(jsonSafe)
            : v && typeof v === "object"
              ? Object.fromEntries(Object.entries(v).map(([k, val]) => [k, jsonSafe(val)]))
              : v;
      return {
        ok: true as const,
        tool: "protocol_read" as const,
        protocolId: input.protocolId,
        chainId: input.chainId,
        contractId: input.contractId,
        contractAddress: encoded.contractAddress,
        functionName: encoded.functionName,
        selector: encoded.selector,
        rawResult: raw,
        decodedResult: jsonSafe(decoded),
      };
    },

    async planAction(input: {
      readonly protocolId: string;
      readonly actionId: string;
      readonly chainId: string;
      readonly fromAddress: string;
      readonly stepIntents: readonly ProtocolActionStepIntent[];
      readonly nowIso?: string;
    }) {
      const manifest = findManifest(input.protocolId);
      if (!manifest) {
        return {
          ok: false as const,
          tool: "protocol_plan_action" as const,
          code: "unknown_protocol" as const,
          message: `Protocol "${input.protocolId}" is not installed.`,
        };
      }
      if (!options.simulator || !options.dailySpendLedger) {
        return {
          ok: false as const,
          tool: "protocol_plan_action" as const,
          code: "planner_not_configured" as const,
          message: "Protocol planner requires simulator and durable dailySpendLedger.",
        };
      }
      const walletCaps = options.resolveWalletCapabilities
        ? await options.resolveWalletCapabilities({
            fromAddress: input.fromAddress,
            chainId: input.chainId,
          })
        : { eip5792AtomicBatch: false };
      const result = await planProtocolActionBundle({
        manifest,
        actionId: input.actionId,
        chainId: input.chainId,
        fromAddress: input.fromAddress,
        stepIntents: input.stepIntents,
        abisByContractId: options.abisByProtocol?.[input.protocolId] ?? {},
        simulator: options.simulator,
        dailySpendLedger: options.dailySpendLedger,
        ...(options.rpcClient ? { rpcClient: options.rpcClient } : {}),
        statusStore,
        walletSupportsEip5792AtomicBatch: Boolean(walletCaps.eip5792AtomicBatch),
        ...(input.nowIso !== undefined ? { nowIso: input.nowIso } : {}),
      });
      return {
        tool: "protocol_plan_action" as const,
        ...result,
      };
    },

    actionStatus(input?: { readonly bundleDigest?: string }) {
      if (input?.bundleDigest) {
        const bundle = statusStore.getBundle(input.bundleDigest);
        if (!bundle) {
          return {
            ok: false as const,
            tool: "protocol_action_status" as const,
            code: "bundle_not_found" as const,
            message: `Protocol action bundle "${input.bundleDigest}" not found.`,
          };
        }
        return {
          ok: true as const,
          tool: "protocol_action_status" as const,
          bundle,
        };
      }
      return {
        ok: true as const,
        tool: "protocol_action_status" as const,
        bundles: statusStore.listBundles(),
      };
    },

    callLowLevel() {
      if (!allowLowLevel) {
        return {
          ok: false as const,
          tool: "protocol_call" as const,
          code: "low_level_protocol_call_disabled",
          message: "Low-level protocol_call is disabled by default. Use curated protocol_plan_action instead.",
        };
      }
      return { ok: true as const, tool: "protocol_call" as const };
    },
  };
}
