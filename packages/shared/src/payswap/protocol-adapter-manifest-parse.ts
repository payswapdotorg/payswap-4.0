/**
 * PaySwap P8 — Strict parser for the signed protocol manifest embedded in
 * binding.contract.protocolManifest (protocol adapters, migration step 6).
 *
 * Pure & total: zero I/O, never throws. Unknown keys are rejected so the signed
 * bytes cannot smuggle unreviewed fields, and secret-looking keys are refused.
 * The manifest is stored inside the binding, so bindingDigest and the reviewer's
 * release.sig cover every role, address-book entry, child rule, action and limit.
 */

import { getAddress, isAddress } from "viem";
import type {
  PayswapProtocolActionSpec,
  PayswapProtocolActionStepSpec,
  PayswapProtocolAddressBookEntry,
  PayswapProtocolChildRule,
  PayswapProtocolContractEntry,
  PayswapProtocolContractRole,
  PayswapProtocolManifestV1,
  PayswapProtocolWriteRule,
} from "./protocol-adapter-manifest-types.js";
import { isBlockedMainnetChainId, parseEvmChainId } from "./evm-network-registry.js";

export interface PayswapProtocolManifestIssue {
  readonly path: string;
  readonly message: string;
}

export type PayswapProtocolManifestParseResult =
  | { readonly kind: "valid"; readonly manifest: PayswapProtocolManifestV1 }
  | { readonly kind: "invalid"; readonly issues: readonly PayswapProtocolManifestIssue[] };

export const PAYSWAP_PROTOCOL_CONTRACT_ROLES: readonly PayswapProtocolContractRole[] = Object.freeze([
  "target",
  "factory",
  "router",
  "quoter",
  "approval_manager",
  "token",
  "position_manager",
  "multicall",
  "child_pool",
]);

export const PAYSWAP_PROTOCOL_MANIFEST_MAX_CONTRACTS = 16;

const CONTRACT_ID_RE = /^[a-z][a-zA-Z0-9_]{0,47}$/;
const ACTION_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const PROTOCOL_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?$/;
const SELECTOR_RE = /^0x[0-9a-fA-F]{8}$/;
const HASH32_RE = /^0x[0-9a-fA-F]{64}$/;
const POSITIVE_UINT_RE = /^[1-9][0-9]{0,77}$/;
const FUNCTION_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const ZERO_HASH32 = "0x" + "0".repeat(64);
const ZERO_SHA256_DIGEST = "sha256:" + "0".repeat(64);
const SECRET_KEY_RE = /(secret|private|mnemonic|password|apikey|api_key|token_key)/i;

function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

class Ctx {
  readonly issues: PayswapProtocolManifestIssue[] = [];
  fail(path: string, message: string): void {
    this.issues.push({ path, message });
  }
  keys(obj: Record<string, unknown>, allowed: readonly string[], path: string): void {
    for (const k of Object.keys(obj)) {
      if (SECRET_KEY_RE.test(k)) this.fail(path ? `${path}.${k}` : k, "secret-looking field is forbidden");
      else if (!allowed.includes(k)) this.fail(path ? `${path}.${k}` : k, `unexpected field ${k}`);
    }
  }
  str(v: unknown, re: RegExp, path: string, what: string, max = 200): string | null {
    if (typeof v !== "string" || v.length === 0 || v.length > max || !re.test(v)) {
      this.fail(path, `${what} is invalid`);
      return null;
    }
    return v;
  }
  text(v: unknown, path: string, what: string, max: number): string | null {
    if (typeof v !== "string" || v.trim().length === 0 || v.length > max) {
      this.fail(path, `${what} must be a non-empty string of at most ${max} characters`);
      return null;
    }
    return v.trim();
  }
  selectors(v: unknown, path: string, max = 128): string[] | null {
    if (!Array.isArray(v) || v.length > max) {
      this.fail(path, `must be an array of at most ${max} selectors`);
      return null;
    }
    const out: string[] = [];
    v.forEach((s, i) => {
      if (typeof s !== "string" || !SELECTOR_RE.test(s)) this.fail(`${path}[${i}]`, "selector must be 0x + 8 hex");
      else if (out.includes(s.toLowerCase())) this.fail(`${path}[${i}]`, "duplicate selector");
      else out.push(s.toLowerCase());
    });
    return out;
  }
}

function parseContract(ctx: Ctx, raw: unknown, path: string): PayswapProtocolContractEntry | null {
  if (!isPlain(raw)) {
    ctx.fail(path, "contract entry must be an object");
    return null;
  }
  ctx.keys(
    raw,
    [
      "contractId", "label", "role", "discoveryMode", "abiDigest", "abiVerified", "proxyKind",
      "implementationAddress", "implementationCodeHash", "upgradeAdmin", "allowedReadSelectors", "allowedWriteSelectors",
    ],
    path,
  );
  const contractId = ctx.str(raw.contractId, CONTRACT_ID_RE, `${path}.contractId`, "contractId", 48);
  const label = ctx.text(raw.label, `${path}.label`, "label", 120);
  const role = PAYSWAP_PROTOCOL_CONTRACT_ROLES.includes(raw.role as PayswapProtocolContractRole)
    ? (raw.role as PayswapProtocolContractRole)
    : null;
  if (!role) ctx.fail(`${path}.role`, `role must be one of ${PAYSWAP_PROTOCOL_CONTRACT_ROLES.join(", ")}`);
  const discoveryMode = raw.discoveryMode === "fixed" || raw.discoveryMode === "discovered" ? raw.discoveryMode : null;
  if (!discoveryMode) ctx.fail(`${path}.discoveryMode`, "discoveryMode must be fixed or discovered");
  const rawAbiDigest = ctx.str(raw.abiDigest, SHA256_DIGEST_RE, `${path}.abiDigest`, "abiDigest", 80);
  const abiDigest = rawAbiDigest && rawAbiDigest !== ZERO_SHA256_DIGEST ? rawAbiDigest : null;
  if (rawAbiDigest === ZERO_SHA256_DIGEST) ctx.fail(`${path}.abiDigest`, "abiDigest must not be all-zero");
  if (typeof raw.abiVerified !== "boolean") ctx.fail(`${path}.abiVerified`, "abiVerified must be boolean");
  let proxyKind: PayswapProtocolContractEntry["proxyKind"];
  if (raw.proxyKind !== undefined) {
    const allowed = ["none", "eip-1967", "eip-1822", "eip-1967-beacon", "eip-897", "zeppelinos"];
    if (typeof raw.proxyKind === "string" && allowed.includes(raw.proxyKind)) {
      proxyKind = raw.proxyKind as PayswapProtocolContractEntry["proxyKind"];
    } else ctx.fail(`${path}.proxyKind`, "unknown proxy kind");
  }
  let implementationAddress: string | undefined;
  if (raw.implementationAddress !== undefined) {
    if (typeof raw.implementationAddress === "string" && isAddress(raw.implementationAddress)) {
      implementationAddress = getAddress(raw.implementationAddress);
    } else ctx.fail(`${path}.implementationAddress`, "implementationAddress must be an EVM address");
  }
  let implementationCodeHash: string | undefined;
  if (raw.implementationCodeHash !== undefined) {
    if (typeof raw.implementationCodeHash === "string" && HASH32_RE.test(raw.implementationCodeHash)) {
      implementationCodeHash = raw.implementationCodeHash.toLowerCase();
    } else ctx.fail(`${path}.implementationCodeHash`, "implementationCodeHash must be 0x + 64 hex");
  }
  let upgradeAdmin: string | undefined;
  if (raw.upgradeAdmin !== undefined) {
    if (typeof raw.upgradeAdmin === "string" && isAddress(raw.upgradeAdmin)) upgradeAdmin = getAddress(raw.upgradeAdmin);
    else ctx.fail(`${path}.upgradeAdmin`, "upgradeAdmin must be an EVM address");
  }
  const reads = ctx.selectors(raw.allowedReadSelectors, `${path}.allowedReadSelectors`);
  const writes = ctx.selectors(raw.allowedWriteSelectors, `${path}.allowedWriteSelectors`);
  if (raw.abiVerified === false && writes && writes.length > 0) {
    ctx.fail(`${path}.allowedWriteSelectors`, "unverified contracts cannot enable write selectors");
  }
  if (discoveryMode === "discovered" && writes && writes.length > 0) {
    ctx.fail(`${path}.allowedWriteSelectors`, "discovered child contracts cannot enable direct writes");
  }
  if (!contractId || !label || !role || !discoveryMode || !abiDigest || !reads || !writes) return null;
  return Object.freeze({
    contractId,
    label,
    role,
    discoveryMode,
    abiDigest,
    abiVerified: raw.abiVerified === true,
    ...(proxyKind ? { proxyKind } : {}),
    ...(implementationAddress ? { implementationAddress } : {}),
    ...(implementationCodeHash ? { implementationCodeHash } : {}),
    ...(upgradeAdmin ? { upgradeAdmin } : {}),
    allowedReadSelectors: Object.freeze(reads),
    allowedWriteSelectors: Object.freeze(writes),
  });
}

export function parsePayswapProtocolManifest(raw: unknown): PayswapProtocolManifestParseResult {
  const ctx = new Ctx();
  if (!isPlain(raw)) return { kind: "invalid", issues: [{ path: "", message: "protocol manifest must be an object" }] };
  ctx.keys(
    raw,
    [
      "schemaVersion", "protocolId", "protocolName", "publisher", "manifestVersion", "protocolVersionLabel",
      "previousVersionDigest", "migratedFromSingleContract", "contracts", "addressesByNetwork", "childRules",
      "actions", "writeRules", "protocolDailyMaxAmountBaseUnits", "allowPermit2TypedData",
    ],
    "",
  );
  if (raw.schemaVersion !== 1) ctx.fail("schemaVersion", "schemaVersion must be 1");
  const protocolId = ctx.str(raw.protocolId, PROTOCOL_ID_RE, "protocolId", "protocolId", 64);
  const protocolName = ctx.text(raw.protocolName, "protocolName", "protocolName", 120);
  const publisher = ctx.str(raw.publisher, SLUG_RE, "publisher", "publisher", 64);
  const manifestVersion = ctx.str(raw.manifestVersion, SEMVER_RE, "manifestVersion", "manifestVersion", 40);
  const protocolVersionLabel = ctx.text(raw.protocolVersionLabel, "protocolVersionLabel", "protocolVersionLabel", 40);
  let previousVersionDigest: string | undefined;
  if (raw.previousVersionDigest !== undefined) {
    previousVersionDigest = ctx.str(raw.previousVersionDigest, SHA256_DIGEST_RE, "previousVersionDigest", "previousVersionDigest", 80) ?? undefined;
  }
  if (raw.allowPermit2TypedData !== undefined && raw.allowPermit2TypedData !== false) {
    ctx.fail("allowPermit2TypedData", "Permit2 typed-data signing stays denied by default");
  }

  const contracts: PayswapProtocolContractEntry[] = [];
  if (!Array.isArray(raw.contracts) || raw.contracts.length === 0 || raw.contracts.length > PAYSWAP_PROTOCOL_MANIFEST_MAX_CONTRACTS) {
    ctx.fail("contracts", "contracts must be a non-empty array of 1..16 entries");
  } else {
    raw.contracts.forEach((c, i) => {
      const parsed = parseContract(ctx, c, `contracts[${i}]`);
      if (parsed) {
        if (contracts.some((x) => x.contractId === parsed.contractId)) {
          ctx.fail(`contracts[${i}].contractId`, `duplicate contractId ${parsed.contractId}`);
        }
        contracts.push(parsed);
      }
    });
  }
  const byId = new Map(contracts.map((c) => [c.contractId, c]));

  const addressesByNetwork: Record<string, Record<string, PayswapProtocolAddressBookEntry>> = {};
  if (!isPlain(raw.addressesByNetwork) || Object.keys(raw.addressesByNetwork).length === 0) {
    ctx.fail("addressesByNetwork", "addressesByNetwork must list at least one network");
  } else {
    for (const [net, book] of Object.entries(raw.addressesByNetwork)) {
      const n = parseEvmChainId(net);
      if (n === null || net !== `eip155:${n}`) {
        ctx.fail(`addressesByNetwork.${net}`, "network key must be a CAIP-2 eip155:<chainId>");
        continue;
      }
      if (isBlockedMainnetChainId(n)) {
        ctx.fail(`addressesByNetwork.${net}`, `${isBlockedMainnetChainId(n)} is a mainnet; protocol drafts are testnet only`);
        continue;
      }
      if (!isPlain(book)) {
        ctx.fail(`addressesByNetwork.${net}`, "address book must be an object keyed by contractId");
        continue;
      }
      const out: Record<string, PayswapProtocolAddressBookEntry> = {};
      const seenAddr = new Map<string, string>();
      for (const [cid, entry] of Object.entries(book)) {
        const p = `addressesByNetwork.${net}.${cid}`;
        const c = byId.get(cid);
        if (!c) {
          ctx.fail(p, `unknown contractId ${cid}`);
          continue;
        }
        if (c.discoveryMode === "discovered") {
          ctx.fail(p, "discovered child contracts have no fixed address; resolve them through the factory");
          continue;
        }
        if (!isPlain(entry)) {
          ctx.fail(p, "address book entry must be an object");
          continue;
        }
        ctx.keys(entry, ["address", "deployerAddress"], p);
        if (typeof entry.address !== "string" || !isAddress(entry.address)) {
          ctx.fail(`${p}.address`, "address must be an EVM address");
          continue;
        }
        const addr = getAddress(entry.address);
        const prev = seenAddr.get(addr.toLowerCase());
        if (prev) ctx.fail(`${p}.address`, `address already used by ${prev} on ${net}`);
        seenAddr.set(addr.toLowerCase(), cid);
        let deployerAddress: string | undefined;
        if (entry.deployerAddress !== undefined) {
          if (typeof entry.deployerAddress === "string" && isAddress(entry.deployerAddress)) deployerAddress = getAddress(entry.deployerAddress);
          else ctx.fail(`${p}.deployerAddress`, "deployerAddress must be an EVM address");
        }
        out[cid] = Object.freeze({ address: addr, ...(deployerAddress ? { deployerAddress } : {}) });
      }
      addressesByNetwork[net] = Object.freeze(out);
    }
  }
  for (const c of contracts) {
    if (c.discoveryMode !== "fixed") continue;
    if (!Object.values(addressesByNetwork).some((book) => book[c.contractId] !== undefined)) {
      ctx.fail("addressesByNetwork", `fixed contract ${c.contractId} has no address on any network`);
    }
  }

  const childRules: PayswapProtocolChildRule[] = [];
  if (!Array.isArray(raw.childRules) || raw.childRules.length > 16) {
    ctx.fail("childRules", "childRules must be an array of at most 16 rules");
  } else {
    raw.childRules.forEach((r, i) => {
      const p = `childRules[${i}]`;
      if (!isPlain(r)) return ctx.fail(p, "child rule must be an object");
      ctx.keys(r, ["childContractId", "factoryContractId", "lookupFunction", "initCodeHash", "expectedCodeHash", "allowedChildSelectors", "allowDirectWrite"], p);
      const child = typeof r.childContractId === "string" ? byId.get(r.childContractId) : undefined;
      const factory = typeof r.factoryContractId === "string" ? byId.get(r.factoryContractId) : undefined;
      if (!child || child.discoveryMode !== "discovered") ctx.fail(`${p}.childContractId`, "childContractId must name a discovered contract");
      if (!factory || factory.discoveryMode !== "fixed" || factory.role !== "factory") ctx.fail(`${p}.factoryContractId`, "factoryContractId must name a fixed contract with role factory");
      const lookupFunction = ctx.str(r.lookupFunction, FUNCTION_NAME_RE, `${p}.lookupFunction`, "lookupFunction", 128);
      const initCodeHash =
        typeof r.initCodeHash === "string" &&
        HASH32_RE.test(r.initCodeHash) &&
        r.initCodeHash.toLowerCase() !== ZERO_HASH32
          ? r.initCodeHash.toLowerCase()
          : null;
      if (!initCodeHash) ctx.fail(`${p}.initCodeHash`, "initCodeHash must be a non-zero 0x + 64 hex hash");
      let expectedCodeHash: string | undefined;
      if (r.expectedCodeHash !== undefined) {
        if (
          typeof r.expectedCodeHash === "string" &&
          HASH32_RE.test(r.expectedCodeHash) &&
          r.expectedCodeHash.toLowerCase() !== ZERO_HASH32
        ) {
          expectedCodeHash = r.expectedCodeHash.toLowerCase();
        } else {
          ctx.fail(`${p}.expectedCodeHash`, "expectedCodeHash must be a non-zero 0x + 64 hex hash when provided");
        }
      }
      const sels = ctx.selectors(r.allowedChildSelectors, `${p}.allowedChildSelectors`, 32);
      if (r.allowDirectWrite !== false) ctx.fail(`${p}.allowDirectWrite`, "allowDirectWrite must be false; children are reached through the router");
      if (child && childRules.some((x) => x.childContractId === child.contractId)) ctx.fail(`${p}.childContractId`, "duplicate child rule");
      if (child && factory && lookupFunction && initCodeHash && sels && (r.expectedCodeHash === undefined || expectedCodeHash !== undefined)) {
        childRules.push(Object.freeze({
          childContractId: child.contractId,
          factoryContractId: factory.contractId,
          lookupFunction,
          initCodeHash,
          ...(expectedCodeHash !== undefined ? { expectedCodeHash } : {}),
          allowedChildSelectors: Object.freeze(sels),
          allowDirectWrite: false as const,
        }));
      }
    });
    for (const c of contracts) {
      if (c.discoveryMode === "discovered" && !childRules.some((r) => r.childContractId === c.contractId)) {
        ctx.fail("childRules", `discovered contract ${c.contractId} needs a factory/child rule`);
      }
    }
  }

  const writeRules: PayswapProtocolWriteRule[] = [];
  if (!Array.isArray(raw.writeRules) || raw.writeRules.length > 64) {
    ctx.fail("writeRules", "writeRules must be an array of at most 64 rules");
  } else {
    const seen = new Set<string>();
    raw.writeRules.forEach((r, i) => {
      const p = `writeRules[${i}]`;
      if (!isPlain(r)) return ctx.fail(p, "write rule must be an object");
      ctx.keys(r, ["contractId", "selector", "functionName", "enabled", "maxAmountBaseUnits", "dailyMaxAmountBaseUnits", "allowedTokens", "maxSlippageBps", "maxDeadlineSeconds"], p);
      const c = typeof r.contractId === "string" ? byId.get(r.contractId) : undefined;
      if (!c) ctx.fail(`${p}.contractId`, "every protocol write rule must name a contractId in the manifest");
      else if (c.discoveryMode === "discovered") ctx.fail(`${p}.contractId`, "discovered child contracts cannot carry write rules");
      const selector = typeof r.selector === "string" && SELECTOR_RE.test(r.selector) ? r.selector.toLowerCase() : null;
      if (!selector) ctx.fail(`${p}.selector`, "selector must be 0x + 8 hex");
      const functionName = ctx.str(r.functionName, FUNCTION_NAME_RE, `${p}.functionName`, "functionName", 128);
      if (typeof r.enabled !== "boolean") ctx.fail(`${p}.enabled`, "enabled must be boolean");
      const max = typeof r.maxAmountBaseUnits === "string" && POSITIVE_UINT_RE.test(r.maxAmountBaseUnits) ? r.maxAmountBaseUnits : null;
      const daily = typeof r.dailyMaxAmountBaseUnits === "string" && POSITIVE_UINT_RE.test(r.dailyMaxAmountBaseUnits) ? r.dailyMaxAmountBaseUnits : null;
      if (!max) ctx.fail(`${p}.maxAmountBaseUnits`, "maxAmountBaseUnits must be a positive integer string");
      if (!daily) ctx.fail(`${p}.dailyMaxAmountBaseUnits`, "dailyMaxAmountBaseUnits must be a positive integer string");
      if (max && daily && BigInt(daily) < BigInt(max)) ctx.fail(`${p}.dailyMaxAmountBaseUnits`, "dailyMaxAmountBaseUnits must be >= maxAmountBaseUnits");
      if (functionName && r.enabled === true) {
        const lf = functionName.toLowerCase();
        if (lf === "setapprovalforall") ctx.fail(`${p}.functionName`, "setApprovalForAll cannot be enabled");
        if ((lf === "approve" || lf === "increaseallowance") && max && BigInt(max) >= 1n << 255n) {
          ctx.fail(`${p}.maxAmountBaseUnits`, "unlimited ERC-20 approval cap (>= 2^255) is forbidden");
        }
      }
      if (c && selector) {
        const key = `${c.contractId}:${selector}`;
        if (seen.has(key)) ctx.fail(`${p}.selector`, `duplicate write rule for ${c.contractId} ${selector}`);
        seen.add(key);
        if (r.enabled === true && !c.allowedWriteSelectors.includes(selector)) {
          ctx.fail(`${p}.selector`, `selector ${selector} is not in ${c.contractId}.allowedWriteSelectors`);
        }
      }
      const tokens: string[] = [];
      if (!Array.isArray(r.allowedTokens) || r.allowedTokens.length > 64 || !r.allowedTokens.every((t) => typeof t === "string" && t.length <= 200)) {
        ctx.fail(`${p}.allowedTokens`, "allowedTokens must be an array of at most 64 CAIP-19 IDs");
      } else tokens.push(...(r.allowedTokens as string[]));
      let maxSlippageBps: number | undefined;
      if (r.maxSlippageBps !== undefined) {
        if (typeof r.maxSlippageBps === "number" && Number.isInteger(r.maxSlippageBps) && r.maxSlippageBps >= 1 && r.maxSlippageBps <= 5000) maxSlippageBps = r.maxSlippageBps;
        else ctx.fail(`${p}.maxSlippageBps`, "maxSlippageBps must be an integer 1..5000");
      }
      let maxDeadlineSeconds: number | undefined;
      if (r.maxDeadlineSeconds !== undefined) {
        if (typeof r.maxDeadlineSeconds === "number" && Number.isInteger(r.maxDeadlineSeconds) && r.maxDeadlineSeconds >= 30 && r.maxDeadlineSeconds <= 3600) maxDeadlineSeconds = r.maxDeadlineSeconds;
        else ctx.fail(`${p}.maxDeadlineSeconds`, "maxDeadlineSeconds must be an integer 30..3600");
      }
      if (c && selector && functionName && max && daily && typeof r.enabled === "boolean") {
        writeRules.push(Object.freeze({
          contractId: c.contractId,
          selector,
          functionName,
          enabled: r.enabled,
          maxAmountBaseUnits: max,
          dailyMaxAmountBaseUnits: daily,
          allowedTokens: Object.freeze(tokens),
          ...(maxSlippageBps !== undefined ? { maxSlippageBps } : {}),
          ...(maxDeadlineSeconds !== undefined ? { maxDeadlineSeconds } : {}),
        }));
      }
    });
    for (const c of contracts) {
      for (const sel of c.allowedWriteSelectors) {
        if (!writeRules.some((r) => r.enabled && r.contractId === c.contractId && r.selector === sel)) {
          ctx.fail("writeRules", `enabled write selector ${sel} on ${c.contractId} has no matching enabled contract-keyed rule`);
        }
      }
    }
  }

  const actions: PayswapProtocolActionSpec[] = [];
  if (!Array.isArray(raw.actions) || raw.actions.length > 32) {
    ctx.fail("actions", "actions must be an array of at most 32 actions");
  } else {
    raw.actions.forEach((a, i) => {
      const p = `actions[${i}]`;
      if (!isPlain(a)) return ctx.fail(p, "action must be an object");
      ctx.keys(a, ["actionId", "label", "description", "steps", "maxActionAmountBaseUnits"], p);
      const actionId = ctx.str(a.actionId, ACTION_ID_RE, `${p}.actionId`, "actionId", 64);
      if (actionId && actions.some((x) => x.actionId === actionId)) ctx.fail(`${p}.actionId`, `duplicate actionId ${actionId}`);
      const label = ctx.text(a.label, `${p}.label`, "label", 120);
      const description = ctx.text(a.description, `${p}.description`, "description", 400);
      let maxAction: string | undefined;
      if (a.maxActionAmountBaseUnits !== undefined) {
        if (typeof a.maxActionAmountBaseUnits === "string" && POSITIVE_UINT_RE.test(a.maxActionAmountBaseUnits)) maxAction = a.maxActionAmountBaseUnits;
        else ctx.fail(`${p}.maxActionAmountBaseUnits`, "maxActionAmountBaseUnits must be a positive integer string");
      }
      const steps: PayswapProtocolActionStepSpec[] = [];
      if (!Array.isArray(a.steps) || a.steps.length === 0 || a.steps.length > 8) {
        ctx.fail(`${p}.steps`, "steps must be an array of 1..8 steps");
      } else {
        a.steps.forEach((s, j) => {
          const sp = `${p}.steps[${j}]`;
          if (!isPlain(s)) return ctx.fail(sp, "step must be an object");
          ctx.keys(s, ["stepId", "contractId", "functionName", "selector", "kind", "optional", "description"], sp);
          const stepId = ctx.str(s.stepId, ACTION_ID_RE, `${sp}.stepId`, "stepId", 64);
          const c = typeof s.contractId === "string" ? byId.get(s.contractId) : undefined;
          if (!c) ctx.fail(`${sp}.contractId`, "step contractId must name a manifest contract");
          const functionName = ctx.str(s.functionName, FUNCTION_NAME_RE, `${sp}.functionName`, "functionName", 128);
          const selector = typeof s.selector === "string" && SELECTOR_RE.test(s.selector) ? s.selector.toLowerCase() : null;
          if (!selector) ctx.fail(`${sp}.selector`, "selector must be 0x + 8 hex");
          const kind = s.kind === "read" || s.kind === "write" ? s.kind : null;
          if (!kind) ctx.fail(`${sp}.kind`, "kind must be read or write");
          if (s.optional !== undefined && typeof s.optional !== "boolean") ctx.fail(`${sp}.optional`, "optional must be boolean");
          const sdesc = ctx.text(s.description, `${sp}.description`, "description", 300);
          if (c && selector && kind === "write") {
            if (c.discoveryMode === "discovered") ctx.fail(`${sp}.contractId`, "write steps cannot target discovered child contracts");
            else if (!writeRules.some((r) => r.enabled && r.contractId === c.contractId && r.selector === selector)) {
              ctx.fail(`${sp}.selector`, `write step ${selector} on ${c.contractId} has no enabled contract-keyed write rule`);
            }
          }
          if (stepId && c && functionName && selector && kind && sdesc) {
            steps.push(Object.freeze({
              stepId,
              contractId: c.contractId,
              functionName,
              selector,
              kind,
              ...(s.optional === true ? { optional: true } : {}),
              description: sdesc,
            }));
          }
        });
      }
      if (actionId && label && description) {
        actions.push(Object.freeze({
          actionId,
          label,
          description,
          steps: Object.freeze(steps),
          ...(maxAction ? { maxActionAmountBaseUnits: maxAction } : {}),
        }));
      }
    });
  }

  let protocolDaily: string | undefined;
  if (raw.protocolDailyMaxAmountBaseUnits !== undefined) {
    if (typeof raw.protocolDailyMaxAmountBaseUnits === "string" && POSITIVE_UINT_RE.test(raw.protocolDailyMaxAmountBaseUnits)) {
      protocolDaily = raw.protocolDailyMaxAmountBaseUnits;
    } else ctx.fail("protocolDailyMaxAmountBaseUnits", "protocolDailyMaxAmountBaseUnits must be a positive integer string");
  }

  if (ctx.issues.length > 0 || !protocolId || !protocolName || !publisher || !manifestVersion || !protocolVersionLabel) {
    return { kind: "invalid", issues: Object.freeze(ctx.issues) };
  }
  return {
    kind: "valid",
    manifest: Object.freeze({
      schemaVersion: 1 as const,
      protocolId,
      protocolName,
      publisher,
      manifestVersion,
      protocolVersionLabel,
      ...(previousVersionDigest ? { previousVersionDigest } : {}),
      ...(raw.migratedFromSingleContract === true ? { migratedFromSingleContract: true } : {}),
      contracts: Object.freeze(contracts),
      addressesByNetwork: Object.freeze(addressesByNetwork),
      childRules: Object.freeze(childRules),
      actions: Object.freeze(actions),
      writeRules: Object.freeze(writeRules),
      ...(protocolDaily ? { protocolDailyMaxAmountBaseUnits: protocolDaily } : {}),
      allowPermit2TypedData: false as const,
    }),
  };
}

/** Deterministic JSON (sorted keys) for manifest digests. */
export function canonicalizePayswapProtocolManifest(manifest: PayswapProtocolManifestV1): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (isPlain(v)) {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v).sort()) out[k] = sort(v[k]);
      return out;
    }
    return v;
  };
  return JSON.stringify(sort(manifest));
}
