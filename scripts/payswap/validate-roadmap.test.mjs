import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { nextAction } from "./mvp-next.mjs";
import { validateRoadmap } from "./validate-roadmap.mjs";

const milestones = ["P1", "P2-Linux", "P2-Windows", "P3", "P4", "P5", "P6", "P7", "P8", "P9"];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "payswap-roadmap-test-"));
  const docs = join(root, "docs", "payswap");
  mkdirSync(join(docs, "p0"), { recursive: true });
  for (const path of [
    "p8/provider-matrix.md",
    "p8/00-takeover.md",
    "p8/windows-payment-journeys.md",
    "p9/provider-admission.md",
    "p9/payment-routes.md",
    "customer-journeys.md",
  ]) {
    const content = readFileSync(new URL("../../docs/payswap/" + path, import.meta.url), "utf8");
    const file = join(docs, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  }
  const links = {
    P8: ["p8/00-takeover.md", "p8/windows-payment-journeys.md", "p8/provider-matrix.md", "customer-journeys.md"],
    P9: ["p9/provider-admission.md", "p9/payment-routes.md", "customer-journeys.md"],
  };
  const headings = milestones.map((id) => {
    const refs = (links[id] ?? []).map((path) => `[test](../${path})`).join(" ");
    const scope =
      id === "P8"
        ? "#### First Windows MVP\nTest journey.\n#### Full P8\nCohort.\n1. **P8.1 — Protect the outcome.** A\n2. **P8.2 — Stripe vertical.** B\n3. **P8.3 — User adapter workflow.** C\n4. **P8.4 — PayPal and Paystack.** D\n5. **P8.5 — Combined experience.** E\n"
        : id === "P9"
          ? "1. **P9.1 — Open provider admission.** Prove one additional approved PSP.\n"
          : "";
    return `### ${id} — Example milestone\n${scope}${refs}`;
  }).join("\n");
  const rows = milestones.map((id) => `| ${id} — Example milestone | not_started | fixture |`).join("\n");
  writeFileSync(
    join(docs, "p0", "10-roadmap.md"),
    `## Live delivery status — single authoritative register\n${rows}\n## Execution authority and autonomous phase advancement\n${headings}\n`,
  );
  writeFileSync(join(docs, "README.md"), "The only authoritative roadmap is docs/payswap/p0/10-roadmap.md.\n");
  writeFileSync(
    join(docs, "IMPLEMENTATION-PLAYBOOK.md"),
    "Uses docs/payswap/p0/10-roadmap.md; do not ask for the next phase.\n",
  );
  return root;
}

test("accepts exactly one canonical P1–P9 roadmap with all status rows", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { force: true, recursive: true }));
  assert.deepEqual(validateRoadmap(root), []);
});

test("rejects a duplicate milestone definition outside the canonical roadmap", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { force: true, recursive: true }));
  writeFileSync(
    join(root, "docs", "payswap", "secondary-plan.md"),
    "### P3 — A copied milestone definition\n",
  );
  assert.ok(validateRoadmap(root).some((issue) => issue.includes("Milestone definitions found outside")));
});

test("rejects a second roadmap-named markdown document", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { force: true, recursive: true }));
  writeFileSync(join(root, "docs", "payswap", "roadmap-copy.md"), "This is a duplicate.\n");
  assert.ok(validateRoadmap(root).some((issue) => issue.includes("second roadmap-named document")));
});

test("rejects a missing milestone heading and invalid status", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const roadmapPath = join(root, "docs", "payswap", "p0", "10-roadmap.md");
  const original = readFileSync(roadmapPath, "utf8");
  writeFileSync(
    roadmapPath,
    original.replace("### P9 — Example milestone\n", "").replace(
      "| P4 — Example milestone | not_started | fixture |",
      "| P4 — Example milestone | done | fixture |",
    ),
  );
  const issues = validateRoadmap(root);
  assert.ok(issues.some((issue) => issue.includes("exactly one P9 milestone heading")));
  assert.ok(issues.some((issue) => issue.includes("valid status row for P4")));
});

// Use the committed product inputs as well as the minimal governance fixture.
function productFixture(t) {
  const root = fixture();
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const docs = join(root, "docs", "payswap");
  const path = "p0/10-roadmap.md";
  writeFileSync(join(docs, path), readFileSync(new URL("../../docs/payswap/" + path, import.meta.url)));
  return { root, docs };
}

test("rejects missing, duplicated or misclassified customer examples", (t) => {
  const { root, docs } = productFixture(t);
  const path = join(docs, "customer-journeys.md");
  const original = readFileSync(path, "utf8");
  assert.deepEqual(validateRoadmap(root), []);
  for (const changed of [
    original.replace(/^\| ST01 .*$/m, ""),
    original.replace("| PP02 |", "| PP01 |"),
    original.replace("| PS01 | Paystack |", "| PS01 | Stripe |"),
    original.replace("| MX15 | Cross-provider | Partner |", "| MX15 | Cross-provider | Enabled |"),
  ]) {
    assert.notEqual(changed, original);
    writeFileSync(path, changed);
    assert.ok(validateRoadmap(root).some((issue) => issue.includes("Customer journey")));
  }
});

test("keeps the takeover and implementation links attached to their own milestones", (t) => {
  const { root, docs } = productFixture(t);
  const path = join(docs, "p0", "10-roadmap.md");
  const original = readFileSync(path, "utf8");
  writeFileSync(path, original.replaceAll("../p9/provider-admission.md", "../p9/unknown.md"));
  assert.ok(validateRoadmap(root).some((issue) => issue.includes("P9 must link")));
  writeFileSync(path, original);
  const misplaced = original.replaceAll("../p9/payment-routes.md", "../p9/unknown.md");
  writeFileSync(path, "[only a historical reference](../p9/payment-routes.md)\n" + misplaced);
  assert.ok(validateRoadmap(root).some((issue) => issue.includes("P9 must link")));
  writeFileSync(path, original);
  rmSync(join(docs, "p8", "windows-payment-journeys.md"));
  assert.ok(validateRoadmap(root).some((issue) => issue.includes("windows-payment-journeys.md")));
});

test("keeps a distinct MVP release inside P8 before full cohort acceptance", (t) => {
  const { root, docs } = productFixture(t);
  const path = join(docs, "p0", "10-roadmap.md");
  const original = readFileSync(path, "utf8");
  for (const changed of [
    original.replace("#### First Windows MVP", "#### Other work"),
    original.replace("#### Full P8", "#### Other work"),
    original.replace("#### First Windows MVP", "#### Full P8\n#### First Windows MVP"),
  ]) {
    assert.notEqual(changed, original);
    writeFileSync(path, changed);
    assert.ok(validateRoadmap(root).some((issue) => issue.includes("First Windows MVP")));
  }
});

// The cohort order is product direction (27 December 2026): the user adapter
// workflow is proven before it carries the PayPal and Paystack definitions,
// and P9.1 extends that mechanism without dropping its own additional-provider proof.
test("keeps the user adapter workflow ahead of the PayPal and Paystack adapters", (t) => {
  const { root, docs } = productFixture(t);
  const path = join(docs, "p0", "10-roadmap.md");
  const original = readFileSync(path, "utf8");
  assert.deepEqual(validateRoadmap(root), []);
  const workflow = original.match(/^\d+\. \*\*P8\.3 — User adapter workflow\.\*\*[^\n]*\n/m)?.[0];
  const providers = original.match(/^\d+\. \*\*P8\.4 — PayPal and Paystack[^\n]*\n/m)?.[0];
  assert.ok(workflow && providers, "the committed roadmap carries both steps");
  const swapped = original
    .replace(workflow, "")
    .replace(
      providers,
      `${providers.replace("**P8.4 —", "**P8.3 —")}${workflow.replace("**P8.3 —", "**P8.4 —")}`,
    );
  for (const [changed, expected] of [
    [original.replace(workflow, ""), "P8 cohort order"],
    [swapped, "P8 cohort order"],
    [original.replace("**P8.3 — User adapter workflow.", "**P8.4 — User adapter workflow."), "numbered P8.3"],
    [original.replace("one additional approved PSP", "one additional provider"), "P9.1"],
    [original.replace("**P9.1 — Open provider admission.**", "**Provider admission.**"), "P9.1"],
  ]) {
    assert.notEqual(changed, original);
    writeFileSync(path, changed);
    assert.ok(
      validateRoadmap(root).some((issue) => issue.includes(expected)),
      `expected an issue containing "${expected}"`,
    );
  }
});

test("the minimal governance fixture must still carry the ordered cohort steps", (t) => {
  const root = fixture();
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const path = join(root, "docs", "payswap", "p0", "10-roadmap.md");
  const original = readFileSync(path, "utf8");
  for (const [changed, expected] of [
    [original.replace("3. **P8.3 — User adapter workflow.** C\n", ""), "P8 cohort order"],
    [
      original.replace(
        "3. **P8.3 — User adapter workflow.** C\n4. **P8.4 — PayPal and Paystack.** D\n",
        "3. **P8.3 — PayPal and Paystack.** D\n4. **P8.4 — User adapter workflow.** C\n",
      ),
      "P8 cohort order",
    ],
    [original.replace("1. **P9.1 — Open provider admission.** Prove one additional approved PSP.\n", ""), "P9.1"],
  ]) {
    assert.notEqual(changed, original);
    writeFileSync(path, changed);
    assert.ok(validateRoadmap(root).some((issue) => issue.includes(expected)), expected);
  }
});

test("prefer a demonstrably shorter path and skip provider-only blockers", () => {
  assert.equal(nextAction([]).provider, "stripe");
  assert.equal(nextAction(["stripe=blocked", "paystack=read"]).provider, "paystack");
  assert.equal(nextAction(["stripe=stalled", "paypal=card"]).provider, "paypal");
  assert.equal(nextAction(["stripe=read", "chain=card"]).provider, "chain");
  assert.equal(nextAction(["paypal=read", "stripe=read"]).provider, "stripe");
  assert.equal(nextAction(["stripe=blocked", "paypal=blocked", "paystack=blocked"]).action, "unblock");
});

test("an unresolved write or shared failure takes precedence over new attempts", () => {
  assert.equal(nextAction(["--shared", "stripe=card"]).action, "shared");
  assert.equal(nextAction(["paystack=pending", "paypal=card", "--shared"]).action, "recover");
  assert.equal(nextAction(["--uncertain", "stripe=blocked"]).action, "recover");
  assert.equal(nextAction(["chain=pending", "paypal=restarted"]).action, "recover");
  assert.equal(nextAction(["stripe=paid", "paypal=card"]).action, "restart");
  assert.equal(nextAction(["paystack=restarted"]).action, "review");
});

test("no arbitrary arguments, duplicate providers or self-certified releases", () => {
  for (const args of [["stripe=live"], ["other=paid"], ["stripe=read", "stripe=blocked"],
    ["chain=untried"], ["--force"], ["stripe=complete"], ["stripe=paid=other"]]) {
    assert.throws(() => nextAction(args), /Invalid input/);
  }
});
