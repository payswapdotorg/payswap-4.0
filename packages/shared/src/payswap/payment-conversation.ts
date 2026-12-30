
/** Payment routing and presentation. Actual write authority stays in the desktop broker. */
const PROVIDER = /\b(?:payswap|stripe|paypal|paystack)\b/i;
const MONEY_BODY = "[$€£₵₦]\\s*\\d|\\b(?:usd|eur|gbp|ghs|ngn)\\s*\\d|\\d\\s*(?:usd|eur|gbp|ghs|ngn|dollars?|cedis?|euros?|pounds?)\\b";
const MONEY = new RegExp(`(?:${MONEY_BODY})`, "i");
const PERSON = /\b(?:customers?|clients?|buyers?|payers?|patients?|tenants?|guests?|them|him|her)\b/i;
const PAYMENT = /\b(?:payments?|payment links?|checkout links?|checkout sessions?|payouts?|refunds?|deposits?|invoices?|transactions?|balances?|charges?|receipts?)\b/i;
const GATEWAY = "mcp__plugin_payswap_gateway__";
const OPERATIONS = new Set([
  "payswap_compile_intent", "payswap_check_eligibility", "payswap_discover_routes",
  "payswap_request_authorization", "payswap_get_execution_status", "payswap_get_account_overview",
  "payswap_get_control_surface", "payswap_submit_provider_write",
]);

// A merchant's request and a developer's request about payment software share most of their words.
// What separates them is evidence: money that moves, a payment status, setup, or the merchant's own
// payment account. A request that carries engineering context is ordinary development unless an
// amount moves to a person or a phrase can only mean money.
const CORE_PHRASE = /\b(?:payment (?:links?|requests?)|checkout links?|checkout sessions?|pay me|pay by card|get paid|approved (?:the )?card)\b/i;
const MONEY_PHRASE = /\b(?:hosted checkout|pay (?:with|using) (?:a )?card|(?:customer|client|buyer)s? paid|been paid|accept(?:ing)? (?:card |online |mobile )?payments?|take (?:card )?payments?|receive payments?|collect (?:a |the )?deposit|lien de paiement|encaisser|demande de paiement)\b/i;
const TAKINGS = /\b(?:how much|what)\b[^.!?\n]{0,30}\b(?:money|revenue|takings|income|earnings)\b/i;
// "Did my build fail?" is not a payment inquiry. Require a money object for generic outcomes.
const MONEY_OBJECT = /\b(?:deposits?|payments?|checkouts?|charges?|invoices?|payouts?|refunds?|transfers?|receipts?|transactions?)\b/i;
const OUTCOME = /\b(?:status|paid|unpaid|pending|settle[ds]?|refunded|fail(?:ed)?|gone through|go through|come through|arrive[ds]?|received|complete[d]?|finish(?:ed)?|successful|declined|captured|cleared|expired)\b/i;
const PAID_QUESTION = /\b(?:did|has|have(?!\s+to)|was|were|is|whether|if)\b[^.!?\n]{0,60}?\b(?:pay|paid|paying)\b(?!\s+attention)/i;
const PAYMENT_STATUS = /\b(?:check|track|verify|confirm|look up)\b[^.!?\n]{0,45}\b(?:deposits?|payments?|checkout|payouts?|invoices?|refunds?|receipts?(?!\s+of\b))\b/i;
const PAYMENT_LINK = /\blink\b[^.!?\n]{0,50}\b(?:pay|payments?|checkout|deposits?|invoices?|collect)\b|\b(?:deposit|invoice|collection|pay)\s+link\b/i;
const MONEY_WORDS = /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\s+(?:dollars?|pounds?|euros?|cedis?|naira)\b/i;
const MOVE = /^(?:(?:please|kindly|can you|could you|would you|i want to|i need to|i(?:['’]d| would) like to|help me)\s+)*(?:collect|charge|request|take|process|refund|send|withdraw|deposit|transfer|pay|bill|invoice)\b/i;
const PERSONAL_STATUS = /\b(?:my|our|that|this|the)\s+(?:(?:latest|last|test|stripe)\s+)?(?:payments?|deposits?|invoices?|refunds?|payouts?)\b/i;
const CARD_DECLINED = /\b(?:my|our|the|customer['’]s)\s+card\s+(?:was\s+|get\s+|been\s+)?declined\b/i;
const DEVELOPMENT_INSTRUCTION = /^(?:(?:please|can you|could you|help)\s+)*(?:write (?:an? |the )?(?:function|test|script|component|example)|how (?:do i|to) (?:create|implement|test|mock|simulate)\b)/i;
const SOFTWARE_TASK = /\b(?:explain|example|sample|simulate|mock|write|build|implement|debug|fix|refactor|how (?:do|to)|unit tests?|testing|tests?|test cases?)\b/i;
const SETUP = /\b(?:set ?up|connect|configure|config|add|link|enable|install|onboard)\b[^.!?\n]{0,20}\b(?:payswap|stripe|paypal|paystack|payments?|my (?:stripe|paypal|paystack) account)\b/i;
const DETERMINER = "(?:a|an|the|my|our|this|that|these|those|another|one|two|new|full|partial|last|recent|latest|final|test|small)";
// A verb of movement or issue followed by its money object: "send an invoice", "take a card payment".
const ACTION = new RegExp(
  `\\b(?:create|make|generate|collect|send|issue|raise|request|take|accept|process|refund|withdraw|payout)\\b(?:\\s+(?:me|us))?\\s+${DETERMINER}\\b[^.!?\\n]{0,25}?\\b(?:payments?|payment links?|checkout|payouts?|refunds?|receipts?|deposits?|invoices?)\\b`,
  "i",
);
// A verb of movement with nothing but an amount: "Collect $25".
const AMOUNT = new RegExp(`\\b(?:collect|charge|request|take|process|refund|send|withdraw|deposit|transfer|pay|bill|invoice)\\b[^.!?\\n]{0,15}?(?:${MONEY_BODY})`, "i");
// "Charge" also means battery, accusation and responsibility: only an operation on a charge counts.
const CHARGE = new RegExp(`\\b(?:refund|dispute|reverse|void|cancel|charge)\\b\\s+${DETERMINER}\\b[^.!?\\n]{0,25}?\\bcharges?\\b`, "i");
const ACCOUNT_READ = /\b(?:show|list|check|get|view|find|see|read|export|pull|display)\b[^.!?\n]{0,40}\b(?:my|our|recent|latest|last|today'?s|this (?:week|month)|all|the|any|pending|unsettled|upcoming)\b[^.!?\n]{0,20}\b(?:payments?|transactions?|payouts?|refunds?|invoices?|receipts?(?!\s+of\b)|activity|sales|earnings|takings|disputes?)\b/i;
const MY_MONEY = /\b(?:my|our)\b[^.!?\n]{0,20}\b(?:balance|payouts?|refunds?|invoices?|receipts?|transactions|payments?|earnings|takings|deposits)\b/i;
const MY_CREDENTIALS = /\b(?:my|our)\b[^.!?\n]{0,30}\b(?:credentials?|secret keys?|api keys?|keys|secrets?)\b/i;
const PROVIDER_OBJECT = /\b(?:balance|account|payouts?|refunds?|transactions?|payments?|invoices?|checkout|receipts?|charges?|dashboard|keys?|secrets?|credentials|activity|sales|takings|earnings|fees?)\b/i;
const MONEY_PARTY = /\b(?:owe[sd]?|need|customer|client|payer|merchant|link|bill|card)\b/i;
// Terms of software work. With these present a request stays ordinary unless money moves to a person.
const CODE_WORDS = "api|sdk|webhooks?|endpoints?|integration|integrate|code|coding|functions?|classes|methods?|typescript|javascript|python|java|golang|rust|ruby|php|node|react|vue|angular|svelte|next\\.js|django|rails|laravel|spring|bugs?|errors?|debug|refactor|implement|deploy|compile|schema|migration|databases?|sql|orm|components?|modules?|library|packages?|npm|pip|repo|git|unit tests?|testing|templates?|ui|css|html|http|simulation|calculation|logging|callbacks?|regex|json|xml|yaml|docker|backend|frontend|login|authentication|validation|handler|controller|router|tables?|ssh|gpg|pgp";
// The artefacts of payment software: a form, a page, a service, a paid plan.
const SOFTWARE_WORDS = "(?:payment|payments|checkout|refund|refunds|invoice|invoices|billing|payout|card|paid|free|trial)\\s+(?:forms?|pages?|dialogs?|modals?|screens?|components?|templates?|buttons?|flows?|handlers?|validation|fields?|ui|layout|logic|steps?|polic(?:y|ies)|terms|wording|text|copy|email|gateway|services?|system|status|intent|plans?|tiers?|version|account)";
const ENGINEERING = new RegExp(`\\b(?:${CODE_WORDS}|${SOFTWARE_WORDS})\\b`, "i");
const CHINESE = /收款|付款链接|查询余额|发起支付|批准付款|支付请求|给客户退款|开发票/i;

export function isPaymentRequest(input: string): boolean {
  const text = input.normalize("NFKC");
  // Never treat an explicit request followed by a long invoice as an ordinary document.
  if (text.length > 1500 && /^(?:summari[sz]e|translate|proofread)\b/i.test(text.trimStart())) return false;
  if (text.includes(GATEWAY) || CHINESE.test(text)) return true;
  const money = MONEY.test(text) || MONEY_WORDS.test(text);
  const status = ((money || MONEY_OBJECT.test(text)) && OUTCOME.test(text)) || PAYMENT_STATUS.test(text);
  const development = ENGINEERING.test(text);
  const instruction = text.trimStart();
  // 商家可以为软件工程收取订金；费用用途本身不能把收款请求变成编程任务。
  const deposit = /\bdeposit\b(?!\s+(?:form|calculator|page|component))/i.test(instruction);
  if (MOVE.test(instruction) && (money || deposit)) return true;
  if (PERSON.test(text) && PAID_QUESTION.test(text) && !DEVELOPMENT_INSTRUCTION.test(instruction)) return true;
  if (development && DEVELOPMENT_INSTRUCTION.test(instruction) && !MY_CREDENTIALS.test(text) &&
      !/\b(?:my|our)\s+(?:stripe|paypal|paystack)\b/i.test(text)) return false;
  if (!development || !SOFTWARE_TASK.test(text)) {
    if (PAYMENT_LINK.test(text) || CARD_DECLINED.test(text) ||
        (status && (!development || PERSONAL_STATUS.test(text) || money))) return true;
  }
  if (development) {
    return (MONEY.test(text) && PERSON.test(text)) || CORE_PHRASE.test(text) ||
      (PROVIDER.test(text) && MY_CREDENTIALS.test(text));
  }
  if (CORE_PHRASE.test(text) || MONEY_PHRASE.test(text) || TAKINGS.test(text) || PAID_QUESTION.test(text) ||
      SETUP.test(text) || ACTION.test(text) || AMOUNT.test(text) || CHARGE.test(text) || ACCOUNT_READ.test(text) ||
      MY_MONEY.test(text) || MY_CREDENTIALS.test(text) || /\bbalance\s*[?.!]*$/i.test(text.trim()) ||
      (MONEY.test(text) && MONEY_PARTY.test(text)) ||
      (PROVIDER.test(text) && (/\b(?:my|our)\b/i.test(text) || PROVIDER_OBJECT.test(text)))) {
    return true;
  }
  return false;
}

const CONFIRMATION = /^(?:(?:yes|ok(?:ay)?|approved?|i approved(?: (?:the )?(?:card|it|that))?|denied?|i deny|submit|send|do it|proceed|continue|try again|retry|go ahead|check again|no|cancel|confirm|use|oui|please proceed|same one|that one|status|open it|copy it)\b|继续|确认|提交|同意)/i;
const BARE_ANSWER = /^(?:usd|gbp|eur|ghs|ngn|automatic|stripe|card|[0-9.,]+)\s*[.!\s]*$/i;
const ORDINARY_TASK = /\b(?:email|e-mail|mail|files?|documents?|docs?|spreadsheets?|sheets?|images?|pictures?|photos?|slides?|meetings?|calendar|reminders?|remind|search|google|browse|launch|delete|rename|write|draft|compose|translate|summarise|summarize|explain|haiku)\b/i;

export function isPaymentContinuation(input: string): boolean {
  const text = input.trim();
  // A continuation answers the gateway's own question in a few words. A new task in the same chat,
  // even one that starts with "send" or "status", keeps the ordinary tools.
  return text.length <= 80 && (CONFIRMATION.test(text) || MONEY.test(text) || BARE_ANSWER.test(text)) &&
    !ENGINEERING.test(text) && !ORDINARY_TASK.test(text);
}

/** What a merchant is told when PaySwap cannot take a payment task. It carries no account data. */
export const PAYSWAP_SETUP_GUIDANCE =
  "I can’t confirm payment access in this profile. In Settings → Plugins, enable PaySwap. Then open Advanced details → Configuration and turn on Financial workspace if you want to allow payment tasks. Save and ask again. Manage provider accounts in Settings → Payment connections. Never paste keys in chat.";

/** The setup guidance when PaySwap cannot take a payment task, or undefined when it can. */
export function financialAccessGuidance(read: (() => boolean) | undefined): string | undefined {
  try {
    if (read?.() === true) return undefined;
  } catch {
    // 读取失败与未授权相同，绝不回退到通用工具或透出配置。
  }
  return PAYSWAP_SETUP_GUIDANCE;
}

export function requireFinancialAccess(read: (() => boolean) | undefined): void {
  const guidance = financialAccessGuidance(read);
  if (guidance !== undefined) throw new Error(guidance);
}

export function isPayswapGatewayTool(
  name: string,
  meta?: { serverName?: string; toolName?: string },
): boolean {
  return meta?.serverName === "plugin:payswap:gateway" && !!meta.toolName &&
    OPERATIONS.has(meta.toolName) && name === GATEWAY + meta.toolName;
}

const CHECKOUT = /(?:checkout\.stripe\.com|buy\.stripe\.com|paystack\.com\/pay|paypal\.me|paypal\.com\/checkout)/i;
// A link carries a scheme, a www. prefix, markdown link syntax, an IP address, a bare // host, or
// a domain with a path, port or query ("example.invalid/pay"). A plain domain in a sentence ("read
// more at docs.stripe.com") is text: a merchant's directions name menu paths and sites, and
// replacing those with the link notice would hide what they were told.
const LINK = /(?:[a-z][\w+.-]*:\/\/|www\.|(?:data|javascript|mailto|tel|file):|\]\s*\(|<\s*(?:a|img)\b|\/\/\S+|(?:\d{1,3}\.){3}\d{1,3}|\b[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?::\d+)?[/?#]\S*)/i;
const REFERENCE = /\b(?:(?:acct|cs|pi|ch|cus|pm|pyr|in|re|txn|evt|seti|src|tr|po|link|plink|price|prod|req|tok|sk_test|sk_live|pk_test|pk_live|rk_test|rk_live|whsec)_[\w-]+|[a-f\d]{32,}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}|(?:\d[ -]?){12,18}\d)\b/gi;
const LINK_NOTICE = "Use Copy payment link on the verified PaySwap card. If no link is available, check the payment status in PaySwap.";
const HIDDEN = "Payment details hidden. Enable PaySwap and Financial workspace in Settings → Plugins → PaySwap → Advanced details → Configuration to view them.";

// A reply about taking money, in the words the assistant itself uses. A payment request the
// classifier does not confine is answered in an ordinary turn, and a link in such a reply is never
// the verified one.
const PAYMENT_TALK = /\b(?:pay(?:ment)?s?|checkout|invoice[sd]?|refund(?:ed|s)?|payout|charge[sd]?|collect)\b[^.!?\n]{0,40}\b(?:link|url|here|now|below|at this|at|via|through|using)\b|\b(?:link|url)\b[^.!?\n]{0,40}\b(?:to pay|for (?:the )?(?:payment|invoice|checkout)|payment (?:link|page))\b/i;

export function safePaymentReply(text: string, financial: boolean): string {
  const normalized = text.normalize("NFKC").replace(/[\u200B-\u200F\uFEFF]/g, "");
  // A link the assistant writes is never the verified one where money is concerned: in a financial
  // turn, in any reply that carries a checkout host, and in any reply about taking a payment.
  // Ordinary documentation links are kept. Menu paths and plain domain names are not links.
  if (CHECKOUT.test(normalized) || LINK.test(normalized) && (financial || PAYMENT_TALK.test(normalized))) return LINK_NOTICE;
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
        // The setup guidance is what a merchant needs while PaySwap is off, and it holds no account data.
        if (row.text === PAYSWAP_SETUP_GUIDANCE) { visible.push(raw); return; }
        if (!hidden.has(id)) visible.push({ ...raw, text: HIDDEN });
        hidden.add(id);
        return;
      }
    }
    if (typeof row.text === "string" && row.kind === "assistantText") {
      // Only the assistant's words are rewritten. A merchant always sees what they typed: pasting a
      // link or an account reference into the request is the merchant's own doing, not a leak.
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

/**
 * Standing rule for every main-agent context, present whether or not PaySwap is enabled. The
 * classifier above decides which turns are confined to the gateway; this covers the phrasings it
 * cannot see, so a payment request is still answered without a credential hunt or an invented link.
 */
export const PAYSWAP_PAYMENT_CONDUCT = [
  "PaySwap payment conduct. Taking a payment, requesting money, issuing a refund or payout, reading the balance or activity of a payment account, and obtaining a payment provider's credentials are payment tasks.",
  "Handle a payment task only with the PaySwap tools. When they are not available, do not search files, environment variables or the web for payment credentials, do not construct a payment or checkout link, and do not move money through another service.",
  "Say that PaySwap must be enabled under Settings → Plugins → PaySwap → Advanced details → Configuration, and that a provider key is entered only in Settings → Payment connections, never in chat.",
  "Building or changing payment software is an ordinary development task.",
].join(" ");
