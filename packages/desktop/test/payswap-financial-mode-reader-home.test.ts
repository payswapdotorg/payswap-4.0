import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDesktopPayswapFinancialModeReader } from "../src/main/payswap/financialModeReader.js";

/**
 * Windows desktop processes usually have no HOME, only USERPROFILE. The settings page writes
 * ~/.zcode/cli/config.json through HOME || USERPROFILE || homedir(), so the desktop financial
 * mode reader must resolve the same home, or an enabled Financial workspace reads as off and
 * the renderer hides every payment turn ("Payment details hidden...").
 */

const PAYSWAP = "payswap@zcode-plugins-official";
const roots: string[] = [];

function homeWith(config: unknown): string {
  const root = mkdtempSync(join(tmpdir(), "payswap-financial-mode-"));
  roots.push(root);
  mkdirSync(join(root, ".zcode", "cli"), { recursive: true });
  writeFileSync(
    join(root, ".zcode", "cli", "config.json"),
    typeof config === "string" ? config : JSON.stringify(config),
  );
  return root;
}

function plugins(enabled: boolean, financialWorkspace: unknown) {
  return { plugins: { enabledPlugins: { [PAYSWAP]: enabled }, options: { [PAYSWAP]: { financialWorkspace } } } };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("desktop financial mode reader home resolution", () => {
  it("reads the saved Financial workspace opt-in when only USERPROFILE is set (Windows)", () => {
    const home = homeWith(plugins(true, true));
    expect(createDesktopPayswapFinancialModeReader({ USERPROFILE: home })()).toEqual({ active: true });
  });

  it("reads the opt-in from the process environment on Windows, where HOME is unset", () => {
    if (process.platform !== "win32") return;
    const home = homeWith(plugins(true, true));
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    try {
      delete process.env.HOME;
      process.env.USERPROFILE = home;
      expect(createDesktopPayswapFinancialModeReader()()).toEqual({ active: true });
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedProfile;
    }
  });

  it("keeps payment details gated when Financial workspace is off under USERPROFILE", () => {
    const home = homeWith(plugins(true, false));
    expect(createDesktopPayswapFinancialModeReader({ USERPROFILE: home })()).toEqual({ active: false });
  });

  it("keeps payment details gated when PaySwap is disabled under USERPROFILE", () => {
    const home = homeWith(plugins(false, true));
    expect(createDesktopPayswapFinancialModeReader({ USERPROFILE: home })()).toEqual({ active: false });
  });

  it("keeps payment details gated when the opt-in is not a strict true", () => {
    const home = homeWith(plugins(true, "true"));
    expect(createDesktopPayswapFinancialModeReader({ USERPROFILE: home })()).toEqual({ active: false });
  });

  it("fails closed on a malformed config under USERPROFILE", () => {
    const home = homeWith("{ not json");
    expect(createDesktopPayswapFinancialModeReader({ USERPROFILE: home })()).toEqual({ active: false });
  });

  it("prefers HOME over USERPROFILE when both are set", () => {
    const home = homeWith(plugins(true, true));
    const profile = homeWith(plugins(true, false));
    expect(createDesktopPayswapFinancialModeReader({ HOME: home, USERPROFILE: profile })()).toEqual({ active: true });
    expect(createDesktopPayswapFinancialModeReader({ HOME: profile, USERPROFILE: home })()).toEqual({ active: false });
  });

  it("still reads HOME alone, as before", () => {
    const home = homeWith(plugins(true, true));
    expect(createDesktopPayswapFinancialModeReader({ HOME: home })()).toEqual({ active: true });
  });
});
