/** Renderer-safe unsigned drafts. Nothing here resolves accounts or dispatches operations. */
import {
  parsePayswapProviderDefinition,
  type PayswapProviderDefinition,
} from "./provider-definition.js";
import {
  checkPayswapDefinitionProfilesWithContract,
  type PayswapExtendedResolvedProfileRequest,
} from "./contract-adapter-profiles.js";
import {
  PAYSWAP_PAYER_EMAIL_PROVIDER,
  projectPayswapProfileFields,
  type PayswapProviderProfile,
} from "./provider-profiles.js";

export { PAYSWAP_PROVIDER_DEFINITION_LIMITS } from "./provider-definition.js";
export type {
  PayswapProviderDefinition,
  PayswapProviderDefinitionOperation,
} from "./provider-definition.js";
export { PAYSWAP_PROVIDER_PROFILES } from "./provider-profiles.js";
export * from "./custom-psp.js";
export * from "./custom-psp-draft.js";
export * from "./custom-psp-templates.js";
export * from "./custom-psp-review-export.js";
export type { PayswapProviderProfile } from "./provider-profiles.js";

/** The two explicitly chosen requests must never grow when the host adds a profile. */
export function examplePayDefinition(): PayswapProviderDefinition {
  return {
    schemaVersion: 1,
    publisher: "example-labs",
    providerId: "example-labs.example-pay",
    version: "1.0.0",
    requestedOperations: [
      {
        operation: "payment_objects.read",
        environment: "sandbox",
        profile: "payment-lookup-v1",
        inputFields: ["paymentReference"],
        outputFields: ["reference", "amountMinor", "currency", "status"],
      },
      {
        operation: "collections.create",
        environment: "sandbox",
        profile: "hosted-collection-v1",
        inputFields: ["amountMinor", "currency", "payerContactRef"],
        outputFields: ["reference", "status", "checkoutActionUrl"],
      },
    ],
  };
}

/**
 * The collection-capable successor of the example, 1.2.0. Its checkout asks only for what an
 * approved plan carries — the amount and the currency — and its lookup says when a payment
 * settled, so a write through it can be read back. 1.0.0 stays exactly as it was signed: a
 * package signed against it keeps its bytes.
 */
export function examplePayCollectionDefinition(): PayswapProviderDefinition {
  const original = examplePayDefinition();
  const [lookup, checkout] = original.requestedOperations;
  if (lookup === undefined || checkout === undefined) {
    throw new Error("the Example Pay sample requests a lookup and a checkout");
  }
  return {
    ...original,
    version: "1.2.0",
    requestedOperations: [
      { ...lookup, outputFields: ["reference", "amountMinor", "currency", "status", "settledAt"] },
      { ...checkout, inputFields: ["amountMinor", "currency"] },
    ],
  };
}

/**
 * P8.4 PayPal sandbox definition authored through the adapter creator: seller lookup,
 * hosted order creation, separately authorised capture after buyer approval, and partial
 * refund bound to the settled order.
 */
export function paypalSandboxDefinition(): PayswapProviderDefinition {
  return {
    schemaVersion: 1,
    publisher: "paypal-sandbox",
    providerId: "paypal-sandbox.paypal",
    version: "1.0.0",
    requestedOperations: [
      {
        operation: "payment_objects.read",
        environment: "sandbox",
        profile: "payment-lookup-v1",
        inputFields: ["paymentReference"],
        outputFields: ["reference", "amountMinor", "currency", "status", "settledAt"],
      },
      {
        operation: "collections.create",
        environment: "sandbox",
        profile: "hosted-collection-v1",
        inputFields: ["amountMinor", "currency"],
        outputFields: ["reference", "status", "checkoutActionUrl"],
      },
      {
        operation: "collections.confirm",
        environment: "sandbox",
        profile: "order-capture-v1",
        inputFields: ["paymentReference"],
        outputFields: ["reference", "status", "amountMinor", "currency", "settledAt"],
      },
      {
        operation: "refunds.create",
        environment: "sandbox",
        profile: "payment-refund-v1",
        inputFields: ["paymentReference", "amountMinor", "currency"],
        outputFields: ["reference", "status", "amountMinor", "currency", "settledAt"],
      },
    ],
  };
}

/**
 * P8.4 Paystack sandbox definition authored through the adapter creator: business lookup /
 * transaction verification (`payment-lookup-v1`), hosted collection (`hosted-collection-v1`),
 * and partial refund (`payment-refund-v1`). Paystack has no server-side capture step;
 * completion on hosted checkout is verified via read-back.
 */
export function paystackSandboxDefinition(): PayswapProviderDefinition {
  return {
    schemaVersion: 1,
    publisher: "paystack-sandbox",
    providerId: PAYSWAP_PAYER_EMAIL_PROVIDER,
    version: "1.0.1",
    requestedOperations: [
      {
        operation: "payment_objects.read",
        environment: "sandbox",
        profile: "payment-lookup-v1",
        inputFields: ["paymentReference"],
        outputFields: ["reference", "amountMinor", "currency", "status", "settledAt"],
      },
      {
        operation: "collections.create",
        environment: "sandbox",
        profile: "hosted-collection-v1",
        inputFields: ["amountMinor", "currency", "payerContactRef"],
        outputFields: ["reference", "status", "checkoutActionUrl"],
      },
      {
        operation: "refunds.create",
        environment: "sandbox",
        profile: "payment-refund-v1",
        inputFields: ["paymentReference", "amountMinor", "currency"],
        outputFields: ["reference", "status", "amountMinor", "currency", "settledAt"],
      },
    ],
  };
}

/**
 * P8 Blockchain rail MVP sandbox definition: USDC on Base Sepolia (eip155:84532)
 * via custodial provider API. Accounting currency is USD; token/chain pinned in binding v2.
 */
export function baseSepoliaUsdcSandboxDefinition(): PayswapProviderDefinition {
  return {
    schemaVersion: 1,
    publisher: "example-chain",
    providerId: "example-chain.base-sepolia-usdc",
    version: "0.1.0",
    requestedOperations: [
      {
        operation: "payment_objects.read",
        environment: "sandbox",
        profile: "chain-transfer-lookup-v1",
        inputFields: ["paymentReference"],
        outputFields: ["reference", "status", "amountMinor", "currency", "settledAt"],
      },
      {
        operation: "collections.create",
        environment: "sandbox",
        profile: "chain-payment-request-v1",
        inputFields: ["amountMinor", "currency"],
        outputFields: ["reference", "status", "checkoutActionUrl", "expiresAt"],
      },
      {
        operation: "refunds.create",
        environment: "sandbox",
        profile: "chain-return-transfer-v1",
        inputFields: ["paymentReference", "amountMinor", "currency"],
        outputFields: ["reference", "status", "amountMinor", "currency", "settledAt"],
      },
    ],
  };
}

/**
 * P8 Smart-contract adapter sandbox definition (Catalogue v3): Circle USDC ERC-20 on Base Sepolia
 * (0x036CbD53842c5426634e7929541eC2318f3dCF7e). Read functions + explicitly allowlisted transfer.
 */
export function baseSepoliaUsdcContractSandboxDefinition(): PayswapProviderDefinition {
  return {
    schemaVersion: 1,
    publisher: "example-contract",
    providerId: "example-contract.base-sepolia-usdc",
    version: "0.1.0",
    requestedOperations: [
      {
        operation: "payment_objects.read",
        environment: "sandbox",
        profile: "contract-call-read-v1",
        inputFields: ["contractAddress", "functionName", "argsJson"],
        outputFields: ["reference", "status", "decodedResultJson", "amountMinor", "currency", "settledAt"],
      },
      {
        operation: "transfers.create",
        environment: "sandbox",
        profile: "contract-call-write-v1",
        inputFields: ["contractAddress", "functionName", "argsJson", "amountMinor", "currency"],
        outputFields: ["reference", "status", "amountMinor", "currency"],
      },
    ],
  };
}

/**
 * P8 Smart-contract adapter sandbox definition (Catalogue v3): Uniswap V3 QuoterV2 on Base Sepolia
 * (0xC5290058841028F1614F3A6F0F5816cAd0df5E27). Read-only quote adapter with zero write selectors.
 */
export function baseSepoliaUniswapQuoterSandboxDefinition(): PayswapProviderDefinition {
  return {
    schemaVersion: 1,
    publisher: "example-contract",
    providerId: "example-contract.base-sepolia-uniswap-quoter",
    version: "0.1.0",
    requestedOperations: [
      {
        operation: "payment_objects.read",
        environment: "sandbox",
        profile: "contract-call-read-v1",
        inputFields: ["contractAddress", "functionName", "argsJson"],
        outputFields: ["reference", "status", "decodedResultJson", "settledAt"],
      },
    ],
  };
}

export function encodeProviderDraft(definition: PayswapProviderDefinition): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(definition, null, 2) + "\n");
}

export function inspectProviderDraft(bytes: Uint8Array, options?: { readonly includeChainRail?: boolean; readonly includeContractAdapter?: boolean }) {
  const parsed = parsePayswapProviderDefinition(bytes);
  if (parsed.kind === "invalid") {
    const { code, path } = parsed.issues[0] ?? { code: "definition_invalid_input", path: "" };
    // Even a syntax error can carry arbitrary object keys in its location.
    // Keep indices for corrections, but only echo names defined by our schema.
    const known =
      /^(schemaVersion|publisher|providerId|version|requestedOperations|operation|environment|profile|inputFields|outputFields)(\[\d+\])*$/;
    const location = path.split(".").every((part) => known.test(part)) ? path : "";
    return { kind: "invalid", issue: { code, path: location } } as const;
  }
  const { definition } = parsed;
  const result = checkPayswapDefinitionProfilesWithContract(definition, options);
  if (result.kind === "compatible") {
    return { kind: "ready", definition, requests: result.requests } as const;
  }
  // Review-only export is reserved for a new profile, never a broken known mapping.
  const issue = result.issues.find((item) => item.code !== "profile_unknown");
  if (issue) return { kind: "incompatible", issue } as const;
  return { kind: "review", definition, missing: result.issues.map((item) => item.path) } as const;
}

type Ready = Extract<ReturnType<typeof inspectProviderDraft>, { kind: "ready" }>;
type ExampleFields = Readonly<Record<string, string | null>>;
export interface ProviderDraftExample {
  operation: PayswapExtendedResolvedProfileRequest["operation"];
  inputs: ExampleFields;
  outputs: ExampleFields;
}

function projectExample(request: PayswapExtendedResolvedProfileRequest, side: "inputs" | "outputs") {
  const { profile } = request;
  const result = projectPayswapProfileFields({
    profile: profile as PayswapProviderProfile,
    side,
    selectedFields: side === "inputs" ? request.inputFields : request.outputFields,
    values: profile.example[side],
  });
  if (result.kind === "refused") return result;
  // A null value tells the presentation layer to render its localized protected-action label.
  const fields: Record<string, string | null> = {};
  for (const field of profile[side]) {
    const value = result.fields[field.name];
    if (value !== undefined && Object.hasOwn(result.fields, field.name)) {
      fields[field.name] = field.kind === "httpsUrl" ? null : value;
    }
  }
  return { kind: "projected", fields } as const;
}

export function previewProviderDraft(draft: Ready) {
  const examples: ProviderDraftExample[] = [];
  for (const request of draft.requests) {
    const inputs = projectExample(request, "inputs");
    if (inputs.kind === "refused") return inputs;
    const outputs = projectExample(request, "outputs");
    if (outputs.kind === "refused") return outputs;
    examples.push({ operation: request.operation, inputs: inputs.fields, outputs: outputs.fields });
  }
  return { kind: "preview", examples } as const;
}
