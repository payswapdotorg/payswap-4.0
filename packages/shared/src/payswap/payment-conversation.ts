
/** Payment routing and presentation. Actual write authority stays in the desktop broker. */
const PROVIDER = /\b(?:payswap|stripe|paypal|paystack)\b/i;
const OPERATION = /\b(?:create|make|generate|collect|charge|take|bill|paid|pay|send|check|show|view|get|list|find|request|issue|refund|submit|accept|receive|transfer|withdraw|cancel|verify|reconcile|retrieve|share|copy|open|using|my|our|me|which|how much)\b/i;
const PAYMENT = /\b(?:payments?|payment links?|checkout links?|checkout sessions?|payouts?|refunds?|deposits?|invoices?|transactions?|balances?|charges?|receipts?)\b/i;
const MONEY = /(?:[$€£₵₦]\s*\d|\b(?:usd|eur|gbp|ghs|ngn)\s*\d|\d\s*(?:usd|eur|gbp|ghs|ngn|dollars?|cedis?|euros?|pounds?)\b)/i;
const GATEWAY = "mcp__plugin_payswap_gateway__";
const OPERATIONS = new Set([
  "payswap_compile_intent", "payswap_check_eligibility", "payswap_discover_routes",
  "payswap_request_authorization", "payswap_get_execution_status", "payswap_get_account_overview",
  "payswap_get_control_surface", "payswap_submit_provider_write",
]);

export function isPaymentRequest(input: string): boolean {
  const text = input.normalize("NFKC");
  return (
    (PROVIDER.test(text) && (OPERATION.test(text) || PAYMENT.test(text) || MONEY.test(text) ||
      /\b(?:credentials?|keys?|accounts?|secrets?|checkout|activity)\b/i.test(text))) ||
    (OPERATION.test(text) && (PAYMENT.test(text) || MONEY.test(text))) ||
    (MONEY.test(text) && /\b(?:owe[sd]?|need|customer|client|payer|merchant|link|bill|card)\b/i.test(text)) ||
    /\b(?:pay me|pay by card|customer paid|client paid|been paid|has (?:he|she|the payer) paid|collect (?:a |the )?deposit)\b/i.test(text) ||
    /\b(?:payment (?:link|request)|checkout link|approved (?:the )?card|lien de paiement|encaisser|demande de paiement)\b/i.test(text) ||
    /收款链接|付款链接|创建收款|查询余额|发起支付|批准付款|支付请求/i.test(text) ||
    text.includes(GATEWAY)
  );
}

export function isPaymentContinuation(input: string): boolean {
  return /^(?:(?:yes|ok(?:ay)?|approved?|i approved|submit|send|do it|proceed|continue|try again|retry|go ahead|check again|no|cancel|confirm|use|oui|please proceed|same one|that one|status|open it|copy it)\b|继续|确认|提交|同意)/i.test(input.trim()) ||
    MONEY.test(input) || /^(?:usd|gbp|eur|ghs|ngn|automatic|stripe|card|[0-9.]+)[.!\s]*$/i.test(input.trim());
}

export function requireFinancialAccess(read: (() => boolean) | undefined): void {
  try {
    if (read?.() === true) return;
  } catch {
    // 读取失败与未授权相同，绝不回退到通用工具或透出配置。
  }
  throw new Error(
    "PaySwap unavailable. Enable PaySwap and Financial workspace in Settings → Plugins → PaySwap → Advanced details → Configuration. Save, then connect Stripe in Payment connections. Never paste keys in chat.",
  );
}

export function isPayswapGatewayTool(
  name: string,
  meta?: { serverName?: string; toolName?: string },
): boolean {
  return meta?.serverName === "plugin:payswap:gateway" && !!meta.toolName &&
    OPERATIONS.has(meta.toolName) && name === GATEWAY + meta.toolName;
}

const CHECKOUT = /(?:checkout\.stripe\.com|buy\.stripe\.com|paystack\.com\/pay|paypal\.me|paypal\.com\/checkout)/i;
const LINK = /(?:[a-z][\w+.-]*:\/\/|www\.|(?:data|javascript|mailto|tel|file):|\]\s*\[|\]\s*\(|<\s*(?:a|img)\b|\b[\w-]+\.[a-z]{2,}\b|\/\/\S+|(?:\d{1,3}\.){3}\d{1,3})/i;
const REFERENCE = /\b(?:(?:acct|cs|pi|ch|cus|pm|pyr|in|re|txn|evt|seti|src|tr|po|link|plink|price|prod|req|tok|sk_test|sk_live|pk_test|pk_live|rk_test|rk_live|whsec)_[\w-]+|[a-f\d]{32,}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|(?:\d[ -]?){12,18}\d)\b/gi;
const LINK_NOTICE = "Use Copy payment link on the verified PaySwap card. If no link is available, check the payment status in PaySwap.";
const HIDDEN = "Payment details hidden. Enable PaySwap and Financial workspace in Settings → Plugins → PaySwap → Advanced details → Configuration to view them.";

export function safePaymentReply(text: string, financial: boolean): string {
  if (!financial && !CHECKOUT.test(text)) {
    return text.replace(/\b(?:(?:sk|pk|rk)_(?:test|live)|whsec|cs_test|cs_live|acct)_[\w-]+/gi, "[hidden]");
  }
  const normalized = text.normalize("NFKC").replace(/[\u200B-\u200F\uFEFF]/g, "");
  if (CHECKOUT.test(normalized) || (financial && LINK.test(normalized))) return LINK_NOTICE;
  return (financial ? normalized : text).replace(REFERENCE, "[hidden]");
}

type DisplayRow = { kind: string; turnId?: string; text?: string; toolName?: string; state?: unknown };

/** Filter a view, never rewrite the source of record. Inspect the whole turn before rendering. */
export function projectPaymentHistory<T extends { kind: string }>(rows: readonly T[], active: boolean): T[] {
  const financial = new Set<string | number>();
  let previousPayment = false;
  function key(row: DisplayRow, index: number) {
    return row.turnId ?? index;
  }
  rows.forEach((raw, index) => {
    const row: DisplayRow = raw;
    const text = typeof row.text === "string" ? row.text : "";
    if (row.kind === "userInput") {
      previousPayment = isPaymentRequest(text) || (previousPayment && isPaymentContinuation(text));
      if (previousPayment) financial.add(key(row, index));
    }
    if (row.toolName?.startsWith(GATEWAY) || row.toolName?.startsWith("payswap_") ||
        (row.kind === "assistantText" && PROVIDER.test(text) && (PAYMENT.test(text) || MONEY.test(text))) ||
        CHECKOUT.test(text) || /\b(?:acct|cs_test|cs_live|pi|ch)_[\w-]+/i.test(text)) {
      financial.add(key(row, index));
      previousPayment = true;
    }
  });
  const visible: T[] = [];
  const hidden = new Set<string | number>();
  rows.forEach((raw, index) => {
    const row: DisplayRow = raw;
    const id = key(row, index);
    const protectedTurn = financial.has(id);
    if (protectedTurn && row.kind !== "userInput") {
      // 工具详情、推理与流式片段都可能泄露账号或半截链接。
      if (row.kind !== "assistantText") return;
      if (!active) {
        if (!hidden.has(id)) visible.push({ ...raw, text: HIDDEN });
        hidden.add(id);
        return;
      }
    }
    if (typeof row.text === "string" && (row.kind === "assistantText" || row.kind === "userInput")) {
      const text = protectedTurn && row.state === "streaming" ? "…" : safePaymentReply(row.text, protectedTurn);
      if (text !== row.text) {
        visible.push({ ...raw, text });
        return;
      }
    }
    visible.push(raw);
  });
  return visible;
}
