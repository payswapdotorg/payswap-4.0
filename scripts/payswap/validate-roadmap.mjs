#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CANONICAL_RELATIVE = "docs/payswap/p0/10-roadmap.md";
// P2 is decomposed (2026-11-17 TL ruling): P2-Linux and P2-Windows are two
// independently closable milestones sharing one engineering law; both must exist.
const REQUIRED_MILESTONES = ["P1", "P2-Linux", "P2-Windows", "P3", "P4", "P5", "P6", "P7", "P8", "P9"];
const VALID_STATUSES = "not_started|in_progress|blocked|gate_passed|complete";

function markdownFiles(directory) {
  const found = [];
  for (const entry of readdirSync(directory)) {
    const absolute = join(directory, entry);
    if (statSync(absolute).isDirectory()) found.push(...markdownFiles(absolute));
    else if (entry.endsWith(".md")) found.push(absolute);
  }
  return found;
}

function readRequired(path, label, errors) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    errors.push(`Cannot read ${label}: ${error instanceof Error ? error.message : String(error)}`);
    return "";
  }
}

// Guard the route from each milestone to its implementation material.
// A link in historical notes or in a different milestone cannot satisfy this.
function validateProviderDocs(docsRoot, roadmap, errors) {
  const sections = roadmap.split(/^(?=#{2,3} )/m);
  const references = {
    P8: ["p8/00-takeover.md", "p8/windows-payment-journeys.md", "p8/provider-matrix.md", "customer-journeys.md"],
    P9: ["p9/provider-admission.md", "p9/payment-routes.md", "customer-journeys.md"],
  };
  for (const [milestone, paths] of Object.entries(references)) {
    const section = sections.find((part) => part.startsWith(`### ${milestone} —`)) ?? "";
    if (milestone === "P8") {
      const gates = section.match(/^#### (?:First Windows MVP|Full P8)\s*$/gm) ?? [];
      if (gates.length !== 2 || gates[0].trim() !== "#### First Windows MVP") {
        errors.push("P8 must define First Windows MVP once before the distinct Full P8 gate.");
      }
    }
    for (const path of paths) {
      if (!section.includes(`](../${path})`)) errors.push(`${milestone} must link to ${path}.`);
      const file = join(docsRoot, path);
      if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size === 0) {
        errors.push(`Missing or empty provider document: ${path}`);
      }
    }
  }

  const catalogue = readRequired(join(docsRoot, "customer-journeys.md"), "customer journeys", errors);
  const expected = new Map();
  for (const [prefix, provider, count] of [
    ["ST", "Stripe", 30],
    ["PP", "PayPal", 30],
    ["PS", "Paystack", 30],
    ["MX", "Cross-provider", 15],
  ]) {
    for (let i = 1; i <= count; i++) expected.set(prefix + String(i).padStart(2, "0"), provider);
  }

  for (const row of catalogue.split(/\r?\n/)) {
    if (!/^\|\s*[A-Z]+\d/.test(row)) continue;
    const cells = row.split("|").slice(1, -1).map((cell) => cell.trim());
    const [id, provider, priority] = cells;
    if (!expected.has(id) || expected.get(id) !== provider) {
      errors.push(`Customer journey ${id} has an unknown ID, duplicate or wrong provider.`);
    }
    if (cells.length !== 7 || cells.some((value) => !value) || !["Start", "Next", "Partner"].includes(priority)) {
      errors.push(`Customer journey ${id} needs seven fields and a valid priority.`);
    }
    expected.delete(id);
  }
  if (expected.size > 0) errors.push(`Customer journey IDs missing: ${[...expected.keys()].join(", ")}`);
}

// Product direction of 27 December 2026: the user adapter workflow is built and
// proven before it carries the PayPal and Paystack definitions, the combined
// experience follows both, and P9.1 extends that mechanism while keeping its own
// proof with one additional provider.
const P8_COHORT_ORDER = [
  "Protect the outcome",
  "Stripe vertical",
  "User adapter workflow",
  "PayPal and Paystack",
  "Combined experience",
];

function validateCohortOrder(roadmap, errors) {
  const sections = roadmap.split(/^(?=#{2,3} )/m);
  const cohort = sections.find((part) => part.startsWith("### P8 —")) ?? "";
  const expansion = sections.find((part) => part.startsWith("### P9 —")) ?? "";
  const steps = [...cohort.matchAll(/^(\d+)\. \*\*P8\.(\d+) — ([^*\n]+?)\.\*\*/gm)].map((match) => ({
    position: Number(match[1]),
    number: Number(match[2]),
    title: match[3],
  }));
  P8_COHORT_ORDER.forEach((title, index) => {
    if (steps[index]?.title.startsWith(title) !== true) {
      errors.push(
        `P8 cohort order: list step ${index + 1} as P8.${index + 1} — ${title} (the user adapter workflow precedes the PayPal and Paystack adapters, and the combined experience follows both).`,
      );
    }
  });
  steps.forEach((step, index) => {
    if (step.position !== index + 1 || step.number !== index + 1) {
      errors.push(
        `P8 cohort step at list position ${index + 1} must be numbered P8.${index + 1} (found list ${step.position}, P8.${step.number}).`,
      );
    }
  });
  const admission = expansion.match(/^\d+\. \*\*P9\.1 — Open provider admission\.\*\*(.*)$/m);
  if (!admission || !admission[1].includes("one additional approved PSP")) {
    errors.push(
      "P9.1 — Open provider admission must extend the P8.3 mechanism and keep its proof with one additional approved PSP.",
    );
  }
}

export function validateRoadmap(repositoryRoot = DEFAULT_ROOT) {
  const root = resolve(repositoryRoot);
  const docsRoot = join(root, "docs", "payswap");
  const canonicalPath = join(root, CANONICAL_RELATIVE);
  const indexPath = join(docsRoot, "README.md");
  const playbookPath = join(docsRoot, "IMPLEMENTATION-PLAYBOOK.md");
  const errors = [];

  if (!existsSync(docsRoot)) return ["Missing docs/payswap directory."];

  const roadmap = readRequired(canonicalPath, "canonical roadmap", errors);
  const index = readRequired(indexPath, "PaySwap documentation index", errors);
  const playbook = readRequired(playbookPath, "implementation playbook", errors);

  if (!roadmap.includes("## Live delivery status — single authoritative register")) {
    errors.push("Canonical roadmap is missing its authoritative live-status register.");
  }
  if (!roadmap.includes("## Execution authority and autonomous phase advancement")) {
    errors.push("Canonical roadmap is missing the autonomous phase-advancement contract.");
  }
  if (!index.includes(CANONICAL_RELATIVE) || !index.includes("only authoritative roadmap")) {
    errors.push("Documentation index must identify and link the only authoritative roadmap.");
  }
  if (!playbook.includes(CANONICAL_RELATIVE) || !playbook.includes("do not ask for the next phase")) {
    errors.push("Implementation playbook must bind to the canonical roadmap and autonomous advancement.");
  }

  for (const milestone of REQUIRED_MILESTONES) {
    const headingPattern = new RegExp(`^### ${milestone}\\s+—\\s+.+$`, "gm");
    const count = [...roadmap.matchAll(headingPattern)].length;
    if (count !== 1) {
      errors.push(`Canonical roadmap must define exactly one ${milestone} milestone heading; found ${count}.`);
    }
    const statusPattern = new RegExp(`^\\| ${milestone}(?: — [^|]+)? \\| (${VALID_STATUSES}) \\|`, "m");
    if (!statusPattern.test(roadmap)) {
      errors.push(`Canonical status register is missing a valid status row for ${milestone}.`);
    }
  }

  validateProviderDocs(docsRoot, roadmap, errors);
  validateCohortOrder(roadmap, errors);

  for (const path of markdownFiles(docsRoot)) {
    if (path === canonicalPath) continue;
    if (/roadmap/i.test(basename(path))) {
      errors.push(`A second roadmap-named document is not allowed: ${relative(root, path)}`);
    }
    const content = readFileSync(path, "utf8");
    const duplicateHeadings = content.match(/^### P[1-9]\s+—\s+.+$/gm) ?? [];
    if (duplicateHeadings.length > 0) {
      errors.push(`Milestone definitions found outside the canonical roadmap: ${relative(root, path)}`);
    }
  }

  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = validateRoadmap();
  if (errors.length > 0) {
    console.error(`PaySwap roadmap integrity FAILED (${errors.length} finding(s)):`);
    for (const error of errors) console.error(`- ${error}`);
    process.exitCode = 1;
  } else {
    console.log("PaySwap roadmap integrity passed: one canonical P1–P9 roadmap and status register.");
  }
}
