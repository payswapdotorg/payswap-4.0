#!/usr/bin/env node
// A local routing hint for the TL. No network, credentials, writes or progress store.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const providers = ["stripe", "paypal", "paystack", "chain"];
const stages = ["untried", "ready", "read", "card", "paid", "restarted"];
const allowed = new Set([...stages, "pending", "blocked", "stalled"]);
const tasks = {
  stripe: "Collect USD 25 via one hosted Checkout Session. Verify that Session, payment and captured charge.",
  paypal: "Request USD 40. Obtain buyer approval, then exact seller approval for capture. Verify the capture.",
  paystack: "Collect GHS 500 via hosted checkout. Verify the original reference, test account and 50000 minor units.",
  chain: "Use one eligible testnet transfer. Verify external signature, broadcast identity, transfer and finality.",
};
const help = [
  "node scripts/payswap/mvp-next.mjs [provider=stage ...] [--shared] [--uncertain]",
  "Providers: stripe, paypal, paystack, chain. Supply only non-sensitive observations.",
  "Stages: untried, ready, read, card, pending, paid, restarted, blocked, stalled.",
  "Chain requires an existing usable testnet path. See docs/payswap/p8/00-takeover.md.",
].join("\n");

export function nextAction(args) {
  const observations = new Map();
  const invalid = () => {
    throw new Error("Invalid input. Use --help without credentials or customer data.");
  };
  for (const arg of args) {
    if (arg === "--shared" || arg === "--uncertain") continue;
    const fields = arg.split("=");
    const [name, stage] = fields;
    if (fields.length !== 2 || !providers.includes(name) || !allowed.has(stage) ||
        (name === "chain" && stage === "untried") || observations.has(name)) invalid();
    observations.set(name, stage);
  }

  const pending = providers.filter((name) => observations.get(name) === "pending");
  if (pending.length || args.includes("--uncertain")) {
    return { action: "recover", message: "Freeze this request. Retrieve the existing attempt and reconcile before any retry or provider switch." };
  }
  if (args.includes("--shared")) {
    return { action: "shared", message: "Repair the first shared failing boundary. Reproduce with the same prompt and rerun on the packaged app. Do not rotate providers." };
  }

  // Prefer the furthest verified safe step. Ties use the inspected desktop wiring.
  let best = -1;
  let provider;
  for (const name of providers) {
    const stage = observations.get(name) ?? (name === "chain" ? "blocked" : "untried");
    const rank = stages.indexOf(stage);
    if (rank > best) {
      provider = name;
      best = rank;
    }
  }
  if (!provider) {
    return { action: "unblock", message: "No runnable candidate. Name the smallest missing prerequisite, owner and next check. Continue safe local fixes. Do not claim payment success." };
  }

  const [action, message] = {
    untried: ["preflight", "Check authorised test access, Windows custody and the usable path. Mark missing access blocked immediately."],
    ready: ["read", "Connect the test account or wallet in installed Windows New Task. Verify identity, mode, balance and activity."],
    read: ["card", "Exercise the real approval card. Prove wrong-window, denied and changed terms cause zero writes."],
    card: ["payment", "For a fresh request only, approve the exact operation once and reconcile the original payment."],
    paid: ["restart", "Restart the desktop. Recover the same verified receipt and prove duplicate handling with no new dispatch."],
    restarted: ["review", "Check every First Windows MVP criterion and deliver the tested installer with its hash and redacted evidence. This command cannot grant acceptance."],
  }[stages[best]];
  return { provider, action, message, journey: tasks[provider] };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(help);
  } else {
    try {
      const step = nextAction(args);
      console.log([step.provider, step.action, step.message, step.journey].filter(Boolean).join(" · "));
      console.log("Sandbox or testnet only. Follow docs/payswap/p0/10-roadmap.md and docs/payswap/p8/00-takeover.md.");
    } catch (error) {
      console.error(error.message);
      process.exitCode = 2;
    }
  }
}
