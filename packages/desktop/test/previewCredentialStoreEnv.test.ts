import { describe, expect, it } from "vitest";
import { ZCODE_CREDENTIAL_STORE_VARIANT_ENV } from "@zcode/services/node";
import { resolveCredentialStoreVariantHostEnv } from "../src/main/desktopRuntimeEnv.js";

describe("resolveCredentialStoreVariantHostEnv", () => {
  it("forces preview credential store variant for packaged Preview builds", () => {
    expect(
      resolveCredentialStoreVariantHostEnv({
        inheritedValue: undefined,
        isPackaged: true,
        isPreview: true,
      }),
    ).toEqual({ [ZCODE_CREDENTIAL_STORE_VARIANT_ENV]: "preview" });
  });

  it("never enables preview credential store for packaged production builds even if inherited", () => {
    expect(
      resolveCredentialStoreVariantHostEnv({
        inheritedValue: "preview",
        isPackaged: true,
        isPreview: false,
      }),
    ).toEqual({});
  });

  it("defaults to regular store in unpacked dev and honors explicit preview override", () => {
    expect(
      resolveCredentialStoreVariantHostEnv({
        inheritedValue: undefined,
        isPackaged: false,
        isPreview: false,
      }),
    ).toEqual({});
    expect(
      resolveCredentialStoreVariantHostEnv({
        inheritedValue: "preview",
        isPackaged: false,
        isPreview: false,
      }),
    ).toEqual({ [ZCODE_CREDENTIAL_STORE_VARIANT_ENV]: "preview" });
    expect(
      resolveCredentialStoreVariantHostEnv({
        inheritedValue: "other",
        isPackaged: false,
        isPreview: false,
      }),
    ).toEqual({});
  });
});
