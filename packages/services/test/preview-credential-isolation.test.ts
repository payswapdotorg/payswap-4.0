import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createCredentialService,
  DEFAULT_CREDENTIAL_FILE_NAME,
  PREVIEW_CREDENTIAL_FILE_NAME,
  resolveCredentialFileName,
  ZCODE_CREDENTIAL_STORE_VARIANT_ENV,
} from "../src/credential/credentialService.js";
import { resolveCredentialFilePath } from "../src/model-provider/providerProvisioningSource.js";
import { OAuthCredentialRepo } from "../src/oauth/repo/oauthCredentialRepo.js";
import { getAppConfigDir, setDataBaseDir } from "../src/paths.js";

describe("ZCode Preview isolated credential store", () => {
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "zcode-preview-cred-iso-"));
    setDataBaseDir(tempRoot);
  });

  afterEach(async () => {
    setDataBaseDir(null);
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("resolves distinct credential filenames for regular vs Preview identities", () => {
    expect(resolveCredentialFileName({})).toBe(DEFAULT_CREDENTIAL_FILE_NAME);
    expect(resolveCredentialFileName({ [ZCODE_CREDENTIAL_STORE_VARIANT_ENV]: "production" })).toBe(
      DEFAULT_CREDENTIAL_FILE_NAME,
    );
    expect(resolveCredentialFileName({ [ZCODE_CREDENTIAL_STORE_VARIANT_ENV]: "preview" })).toBe(
      PREVIEW_CREDENTIAL_FILE_NAME,
    );
    expect(resolveCredentialFileName({ [ZCODE_CREDENTIAL_STORE_VARIANT_ENV]: "  PREVIEW " })).toBe(
      PREVIEW_CREDENTIAL_FILE_NAME,
    );

    const appConfigDir = getAppConfigDir();
    expect(resolveCredentialFilePath(appConfigDir, {})).toBe(
      join(appConfigDir, DEFAULT_CREDENTIAL_FILE_NAME),
    );
    expect(
      resolveCredentialFilePath(appConfigDir, {
        [ZCODE_CREDENTIAL_STORE_VARIANT_ENV]: "preview",
      }),
    ).toBe(join(appConfigDir, PREVIEW_CREDENTIAL_FILE_NAME));
  });

  it("isolates Preview OAuth login state from concurrent regular ZCode writes and logouts", async () => {
    const regularCreds = createCredentialService({ env: {} });
    const previewCreds = createCredentialService({
      env: { [ZCODE_CREDENTIAL_STORE_VARIANT_ENV]: "preview" },
    });
    const regularOAuth = new OAuthCredentialRepo(regularCreds);
    const previewOAuth = new OAuthCredentialRepo(previewCreds);

    await regularOAuth.saveActiveProvider("zai");
    await regularOAuth.saveActiveTokenSet({
      accessToken: "regular-access-token",
      zcodeJwtToken: "regular-jwt",
    });

    await previewOAuth.saveActiveProvider("zai");
    await previewOAuth.saveActiveTokenSet({
      accessToken: "preview-access-token",
      zcodeJwtToken: "preview-jwt",
    });

    // Simulate regular ZCode mutating or clearing its active session (the side-by-side collision).
    await regularCreds.save("oauth:session_revision", "42");
    await regularOAuth.clearActiveSession();

    // Preview's login state must remain completely intact.
    expect(await previewOAuth.getActiveProvider()).toBe("zai");
    expect(await previewOAuth.loadActiveTokenSet()).toEqual({
      accessToken: "preview-access-token",
      zcodeJwtToken: "preview-jwt",
    });
    expect(await previewCreds.load("oauth:session_revision")).toBeNull();

    // Conversely, Preview logging out must never alter regular ZCode's credentials.json.
    await regularOAuth.saveActiveProvider("zai");
    await regularOAuth.saveActiveTokenSet({
      accessToken: "regular-access-token-2",
      zcodeJwtToken: "regular-jwt-2",
    });
    await previewOAuth.clearActiveSession();

    expect(await regularOAuth.getActiveProvider()).toBe("zai");
    expect(await regularOAuth.loadActiveTokenSet()).toEqual({
      accessToken: "regular-access-token-2",
      zcodeJwtToken: "regular-jwt-2",
    });

    // Verify separate backing files inside ~/.zcode/v2 without touching PaySwap roots.
    const regularRaw = JSON.parse(
      await readFile(join(getAppConfigDir(), DEFAULT_CREDENTIAL_FILE_NAME), "utf8"),
    ) as Record<string, string>;
    const previewRaw = JSON.parse(
      await readFile(join(getAppConfigDir(), PREVIEW_CREDENTIAL_FILE_NAME), "utf8"),
    ) as Record<string, string>;
    expect(Object.keys(regularRaw)).toContain("oauth:active_provider");
    expect(Object.keys(previewRaw)).not.toContain("oauth:active_provider");
  });
  it("starts Preview signed out and preserves existing non-login credentials in place", async () => {
    const regular = createCredentialService({ env: {} });
    const preview = createCredentialService({
      env: { [ZCODE_CREDENTIAL_STORE_VARIANT_ENV]: "preview" },
    });
    await regular.save("oauth:active_provider", "zai");
    await regular.save("oauth:zai:access_token", "regular-access");
    await regular.save("zcodejwttoken", "regular-jwt");
    await regular.save("mcp:oauth:test:credentials", "existing-mcp");

    expect(await preview.load("oauth:active_provider")).toBeNull();
    expect(await preview.load("oauth:zai:access_token")).toBeNull();
    expect(await preview.load("zcodejwttoken")).toBeNull();
    expect(await preview.load("mcp:oauth:test:credentials")).toBe("existing-mcp");

    await Promise.all(
      Array.from({ length: 5 }, async (_, index) => {
        await preview.save("oauth:active_provider", "zai");
        await regular.save("oauth:session_revision", String(index + 1));
        await regular.delete("oauth:active_provider");
      }),
    );
    expect(await preview.load("oauth:active_provider")).toBe("zai");
    expect(await regular.load("oauth:active_provider")).toBeNull();

    await preview.save("mcp:oauth:test:credentials", "updated-mcp");
    expect(await regular.load("mcp:oauth:test:credentials")).toBe("updated-mcp");
    const previewRaw = JSON.parse(
      await readFile(join(getAppConfigDir(), PREVIEW_CREDENTIAL_FILE_NAME), "utf8"),
    ) as Record<string, string>;
    expect(Object.keys(previewRaw)).toEqual(["oauth:active_provider"]);
  });

  it("routes the Preview agent login separately while retaining common CLI credentials", async () => {
    const cli =
      await import("../../../apps/zcode-cli/packages/adapters/src/auth/shared-credentials.js");
    const regular = cli.createSharedZCodeCredentialStore({ baseDir: tempRoot, env: {} });
    const previewEnv = { [ZCODE_CREDENTIAL_STORE_VARIANT_ENV]: "preview" };
    const preview = cli.createSharedZCodeCredentialStore({ baseDir: tempRoot, env: previewEnv });

    await regular.saveMany({
      "oauth:active_provider": "zai",
      zcodejwttoken: "regular-jwt",
      "mcp:oauth:test:credentials": "existing-mcp",
    });
    expect(await preview.loadMany(["oauth:active_provider", "mcp:oauth:test:credentials"])).toEqual(
      {
        "oauth:active_provider": null,
        "mcp:oauth:test:credentials": "existing-mcp",
      },
    );
    await preview.saveMany({
      "oauth:active_provider": "bigmodel",
      zcodejwttoken: "preview-jwt",
      "mcp:oauth:test:credentials": "updated-mcp",
    });
    expect(await regular.load("oauth:active_provider")).toBe("zai");
    expect(await regular.load("zcodejwttoken")).toBe("regular-jwt");
    expect(await regular.load("mcp:oauth:test:credentials")).toBe("updated-mcp");
    expect(
      cli.loadSharedZCodeCredentialSync("zcodejwttoken", { baseDir: tempRoot, env: previewEnv }),
    ).toBe("preview-jwt");
    expect(
      cli.loadSharedZCodeCredentialSync("mcp:oauth:test:credentials", {
        baseDir: tempRoot,
        env: previewEnv,
      }),
    ).toBe("updated-mcp");
    expect(preview.commonCredentialsFilePath).toBe(regular.filePath);

    await preview.clearZaiLoginCredentials();
    await preview.deleteIfValues({
      "oauth:active_provider": "bigmodel",
      "mcp:oauth:test:credentials": "updated-mcp",
    });
    expect(await preview.load("oauth:active_provider")).toBeNull();
    expect(await regular.load("mcp:oauth:test:credentials")).toBeNull();
    expect(await regular.load("zcodejwttoken")).toBe("regular-jwt");
  });
});
