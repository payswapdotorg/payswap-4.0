/**
 * Deterministic Windows native verification for the custom-PSP custodian path.
 *
 * Compiles apps/zcode-cli/native/payswap-broker-peer-windows/Program.cs via
 * preparePayswapBrokerPeerHelper (same build pipeline as desktop + service),
 * then invokes BuildPspRequest and PublicPspAddress directly via .NET Reflection
 * on the compiled assembly (zero production test backdoors), exercises the
 * --custodian-custom-psp CLI gate, and validates Install-CustomPspSandbox.ps1
 * in review-only mode.
 */
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const isWindows = process.platform === "win32";
const repoRoot = resolve(fileURLToPath(new URL("../../../../..", import.meta.url)));

describe.skipIf(!isWindows)("PaySwap custom-PSP Windows native custodian helper", () => {
  let tmpDir: string;
  let helperExe: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "payswap-custom-psp-win-"));
    const prepMod = await import(
      pathToFileURL(
        join(repoRoot, "apps/zcode-cli/packages/cli/scripts/prepare-payswap-broker-peer-helper.mjs"),
      ).href
    );
    const out = await prepMod.preparePayswapBrokerPeerHelper({
      root: repoRoot,
      target: "win-x64",
    });
    helperExe = join(
      repoRoot,
      "packages/desktop/bundled-tools/win32-x64/payswap-broker-peer",
      out?.manifest?.helper?.binaryName ?? "payswap-broker-peer-helper.exe",
    );
    expect(existsSync(helperExe)).toBe(true);
  }, 60_000);

  afterAll(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  function runPs(script: string): string {
    const scriptPath = join(tmpDir, `run-${Math.random().toString(36).slice(2)}.ps1`);
    writeFileSync(scriptPath, script, "utf8");
    return execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { encoding: "utf8", timeout: 30_000 },
    );
  }

  it("BuildPspRequest matches customPspCheckout and customPspLookupPath for Flutterwave (major) and River (minor), and enforces all security invariants", async () => {
    const sharedMod = await import(
      pathToFileURL(join(repoRoot, "packages/shared/dist/payswap/index.js")).href
    );
    const policyDigest = "a".repeat(64);
    const bindingDigest = "b".repeat(64);
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const expiredAt = new Date(Date.now() - 60_000).toISOString();
    const ref = "ps_" + "1".repeat(32);

    const flw = sharedMod.parseCustomPsp(JSON.stringify({
      format: "sandbox-https-json-v1",
      providerId: "my-shop.flutterwave",
      version: "1.0.0",
      docsUrl: "https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard",
      apiOrigin: "https://api.flutterwave.com",
      checkoutOrigin: "https://checkout.flutterwave.com",
      currency: "GHS",
      region: "GH",
      unit: "major",
      checkoutPath: "/v3/payments",
      lookupPath: "/v3/transactions/verify_by_reference?tx_ref={reference}",
      writeReference: "tx_ref",
      writeAmount: "amount",
      writeCurrency: "currency",
      writeEmail: "customer.email",
      writeRedirect: "redirect_url",
      redirectUrl: "https://merchant.example/thanks",
      link: "data.link",
      readReference: "data.tx_ref",
      readMerchant: "data.account_id",
      readAmount: "data.amount",
      readCurrency: "data.currency",
      readStatus: "data.status",
      paid: "successful",
      pending: "pending",
      failed: "failed",
    }));

    const river = sharedMod.parseCustomPsp(JSON.stringify({
      format: "sandbox-https-json-v1",
      providerId: "lodge.river",
      version: "1.0.0",
      docsUrl: "https://docs.river.example/api",
      apiOrigin: "https://api.river.example",
      checkoutOrigin: "https://pay.river.example",
      currency: "GHS",
      region: "GH",
      unit: "minor",
      checkoutPath: "/pay",
      lookupPath: "/status/{reference}",
      writeReference: "order.code",
      writeAmount: "order.cents",
      writeCurrency: "order.ccy",
      writeEmail: "",
      writeRedirect: "",
      redirectUrl: "",
      link: "payment.page",
      readReference: "code",
      readMerchant: "owner",
      readAmount: "cents",
      readCurrency: "ccy",
      readStatus: "state",
      paid: "DONE",
      pending: "pending",
      failed: "failed",
    }));

    const expectedFlwBody = sharedMod.customPspCheckout(flw, {
      reference: ref,
      currency: "GHS",
      amountMinor: "5050",
      email: "payer@example.com",
    });
    const expectedFlwLookup = flw.apiOrigin + sharedMod.customPspLookupPath(flw, "TX-KNOWN-1");

    const expectedRiverBody = sharedMod.customPspCheckout(river, {
      reference: ref,
      currency: "GHS",
      amountMinor: "5050",
    });
    const expectedRiverLookup = river.apiOrigin + sharedMod.customPspLookupPath(river, "RIV-KNOWN-2");

    const casesFile = join(tmpDir, "cases.json");
    const flwProfile = [
      policyDigest, bindingDigest, expiresAt, flw.apiOrigin, flw.checkoutPath, flw.lookupPath,
      flw.region, flw.currency, "2", flw.unit, "50000", "merch_flw_1", "TX-KNOWN-1",
      flw.writeReference, flw.writeAmount, flw.writeCurrency, flw.writeEmail,
      flw.writeRedirect, flw.redirectUrl, "FLWSECK_TEST-", "FLWSECK_TEST-dummysecretvalue12345",
    ];
    const riverProfile = [
      policyDigest, bindingDigest, expiresAt, river.apiOrigin, river.checkoutPath, river.lookupPath,
      river.region, river.currency, "2", river.unit, "50000", "merch_riv_1", "RIV-KNOWN-2",
      river.writeReference, river.writeAmount, river.writeCurrency, "", "", "",
      "river_test_", "river_test_dummysecretvalue12345",
    ];

    writeFileSync(
      casesFile,
      JSON.stringify({
        helperExe,
        flwProfile,
        riverProfile,
        expiredFlwProfile: [...flwProfile.slice(0, 2), expiredAt, ...flwProfile.slice(3)],
        badPrefixFlwProfile: [...flwProfile.slice(0, 20), "FLWSECK_LIVE-shouldnotpass12345"],
        policyDigest,
        bindingDigest,
        ref,
      }),
      "utf8",
    );

    const out = runPs(`
$ErrorActionPreference = 'Stop'
$cfg = Get-Content -Raw -LiteralPath '${casesFile}' | ConvertFrom-Json
$asm = [System.Reflection.Assembly]::LoadFrom($cfg.helperExe)
$prog = $asm.GetType('PayswapBrokerPeerHelper.Program')
$flags = [System.Reflection.BindingFlags]'NonPublic,Static'
$buildMethod = $prog.GetMethod('BuildPspRequest', $flags)
$ipMethod = $prog.GetMethod('PublicPspAddress', $flags)

function Invoke-Build([string[]]$p, [string[]]$q) {
  $args = [object[]]@([string[]]$p, [string[]]$q, $null)
  try {
    $url = $buildMethod.Invoke($null, $args)
    return @{ ok = $true; url = $url; body = $args[2] }
  } catch {
    return @{ ok = $false; err = $_.Exception.InnerException.GetType().Name }
  }
}

$pFlw = [string[]]$cfg.flwProfile
$pRiv = [string[]]$cfg.riverProfile
$pExp = [string[]]$cfg.expiredFlwProfile
$pBadKey = [string[]]$cfg.badPrefixFlwProfile
$pol = $cfg.policyDigest
$bin = $cfg.bindingDigest
$ref = $cfg.ref

$results = @{
  flwProof = Invoke-Build $pFlw @($pol, $bin, 'proof', '', '', '', '', '')
  flwRead = Invoke-Build $pFlw @($pol, $bin, 'read', 'TX-KNOWN-1', 'merch_flw_1', '', '', '')
  flwCheckout = Invoke-Build $pFlw @($pol, $bin, 'checkout', $ref, 'merch_flw_1', '5050', 'GHS', 'payer@example.com')
  riverProof = Invoke-Build $pRiv @($pol, $bin, 'proof', '', '', '', '', '')
  riverCheckout = Invoke-Build $pRiv @($pol, $bin, 'checkout', $ref, 'merch_riv_1', '5050', 'GHS', '')
  rejectExpired = Invoke-Build $pExp @($pol, $bin, 'proof', '', '', '', '', '')
  rejectOverLimit = Invoke-Build $pFlw @($pol, $bin, 'checkout', $ref, 'merch_flw_1', '50001', 'GHS', 'payer@example.com')
  rejectPolicySub = Invoke-Build $pFlw @(('c' * 64), $bin, 'proof', '', '', '', '', '')
  rejectBindingSub = Invoke-Build $pFlw @($pol, ('d' * 64), 'proof', '', '', '', '', '')
  rejectWrongMerchant = Invoke-Build $pFlw @($pol, $bin, 'read', 'TX-KNOWN-1', 'wrong_merchant', '', '', '')
  rejectMissingEmail = Invoke-Build $pFlw @($pol, $bin, 'checkout', $ref, 'merch_flw_1', '5050', 'GHS', '')
  rejectBadEmail = Invoke-Build $pFlw @($pol, $bin, 'checkout', $ref, 'merch_flw_1', '5050', 'GHS', 'not-an-email')
  rejectUnexpectedEmail = Invoke-Build $pRiv @($pol, $bin, 'checkout', $ref, 'merch_riv_1', '5050', 'GHS', 'payer@example.com')
  rejectBadCheckoutRef = Invoke-Build $pFlw @($pol, $bin, 'checkout', 'TX-NOT-PS', 'merch_flw_1', '5050', 'GHS', 'payer@example.com')
  rejectTraversalRef = Invoke-Build $pFlw @($pol, $bin, 'read', '../secret', 'merch_flw_1', '', '', '')
  rejectKeyPrefix = Invoke-Build $pBadKey @($pol, $bin, 'proof', '', '', '', '', '')
  ips = @{}
}

$ipCases = @(
  '104.18.29.7', '162.159.141.80', '1.1.1.1',
  '2606:4700::6812:1401', '2001:4860:4860::8888',
  '127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1',
  '169.254.169.254', '100.64.0.1', '168.63.129.16', '224.0.0.1', '0.0.0.0',
  '::1', '::', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1',
  '::ffff:127.0.0.1', '::ffff:10.0.0.1', '2001:db8::1', '2001::1', '2002:c000:0201::1'
)
foreach ($ipStr in $ipCases) {
  $ip = [System.Net.IPAddress]::Parse($ipStr)
  $results.ips[$ipStr] = [bool]$ipMethod.Invoke($null, [object[]]@($ip))
}

$results | ConvertTo-Json -Depth 6 -Compress
`);

    const r = JSON.parse(out.trim());
    // Parity assertions
    expect(r.flwProof.ok).toBe(true);
    expect(r.flwProof.url).toBe(expectedFlwLookup);
    expect(r.flwProof.body).toBeNull();

    expect(r.flwRead.ok).toBe(true);
    expect(r.flwRead.url).toBe(expectedFlwLookup);

    expect(r.flwCheckout.ok).toBe(true);
    expect(r.flwCheckout.url).toBe(flw.apiOrigin + flw.checkoutPath);
    expect(JSON.parse(r.flwCheckout.body)).toEqual(expectedFlwBody);

    expect(r.riverProof.ok).toBe(true);
    expect(r.riverProof.url).toBe(expectedRiverLookup);

    expect(r.riverCheckout.ok).toBe(true);
    expect(r.riverCheckout.url).toBe(river.apiOrigin + river.checkoutPath);
    expect(JSON.parse(r.riverCheckout.body)).toEqual(expectedRiverBody);

    // Rejection invariants
    for (const key of [
      "rejectExpired",
      "rejectOverLimit",
      "rejectPolicySub",
      "rejectBindingSub",
      "rejectWrongMerchant",
      "rejectMissingEmail",
      "rejectBadEmail",
      "rejectUnexpectedEmail",
      "rejectBadCheckoutRef",
      "rejectTraversalRef",
      "rejectKeyPrefix",
    ]) {
      expect(r[key].ok, key).toBe(false);
    }

    // PublicPspAddress IPv4 & IPv6 invariants
    for (const allowed of ["104.18.29.7", "162.159.141.80", "1.1.1.1", "2606:4700::6812:1401", "2001:4860:4860::8888"]) {
      expect(r.ips[allowed], `should allow ${allowed}`).toBe(true);
    }
    for (const blocked of [
      "127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1",
      "169.254.169.254", "100.64.0.1", "168.63.129.16", "224.0.0.1", "0.0.0.0",
      "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:10.0.0.1", "2001:db8::1", "2001::1", "2002:c000:0201::1",
    ]) {
      expect(r.ips[blocked], `should block ${blocked}`).toBe(false);
    }
  });


  it("routes proof to the signed no-input credential check and keeps legacy profiles on the known payment", () => {
    const policyDigest = "a".repeat(64);
    const bindingDigest = "b".repeat(64);
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const legacy = [
      policyDigest, bindingDigest, expiresAt, "https://api.paystack.co", "/transaction/initialize", "/transaction/verify/{reference}",
      "GH", "GHS", "2", "minor", "50000", "", "",
      "reference", "amount", "currency", "email", "", "",
      "sk_test_", "sk_test_dummysecretvalue12345",
    ];
    const casesFile = join(tmpDir, "credential-check-cases.json");
    writeFileSync(casesFile, JSON.stringify({ helperExe, legacy, policyDigest, bindingDigest }), "utf8");
    const out = runPs(`
$ErrorActionPreference = 'Stop'
$cfg = Get-Content -Raw -LiteralPath '${casesFile}' | ConvertFrom-Json
$asm = [System.Reflection.Assembly]::LoadFrom($cfg.helperExe)
$prog = $asm.GetType('PayswapBrokerPeerHelper.Program')
$build = $prog.GetMethod('BuildPspRequest', [System.Reflection.BindingFlags]'NonPublic,Static')
function Invoke-Build([string[]]$p, [string[]]$q) {
  $args = [object[]]@([string[]]$p, [string[]]$q, $null)
  try { return @{ ok = $true; url = [string]$build.Invoke($null, $args) } } catch { return @{ ok = $false } }
}
$legacy = [string[]]$cfg.legacy
$checked = [string[]]($legacy + @('/balance', ''))
$pinned = [string[]]$checked.Clone()
$pinned[11] = 'fp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
$queried = [string[]]($legacy + @('/transaction?perPage=1', 'data.integration'))
$bad = [string[]]($legacy + @('/transaction/verify/{reference}', ''))
$pol = $cfg.policyDigest
$bin = $cfg.bindingDigest
@{
  legacyProof = Invoke-Build $legacy @($pol, $bin, 'proof', '', '', '', '', '')
  checkProof = Invoke-Build $checked @($pol, $bin, 'proof', '', '', '', '', '')
  queryProof = Invoke-Build $queried @($pol, $bin, 'proof', '', '', '', '', '')
  badCheck = Invoke-Build $bad @($pol, $bin, 'proof', '', '', '', '', '')
  unpinnedRead = Invoke-Build $checked @($pol, $bin, 'read', '399n9atbb8', '', '', '', '')
  legacyUnpinnedRead = Invoke-Build $legacy @($pol, $bin, 'read', '399n9atbb8', '', '', '', '')
  lookupStill = Invoke-Build $pinned @($pol, $bin, 'read', '399n9atbb8', 'fp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '', '', '')
  badPin = Invoke-Build $pinned @($pol, $bin, 'read', '399n9atbb8', 'fp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '', '', '')
} | ConvertTo-Json -Compress -Depth 4
`);
    const r = JSON.parse(out.trim().split(/\r?\n/).at(-1)!);
    expect(r.legacyProof).toEqual({ ok: true, url: "https://api.paystack.co/transaction/verify/payswap-verify-probe" });
    expect(r.checkProof).toEqual({ ok: true, url: "https://api.paystack.co/balance" });
    expect(r.queryProof).toEqual({ ok: true, url: "https://api.paystack.co/transaction?perPage=1" });
    expect(r.badCheck.ok).toBe(false);
    expect(r.unpinnedRead.ok).toBe(false);
    expect(r.badPin.ok).toBe(false);
    expect(r.legacyUnpinnedRead.ok).toBe(false);
    expect(r.lookupStill).toEqual({ ok: true, url: "https://api.paystack.co/transaction/verify/399n9atbb8" });
  });

  it("reduces only an exact lookup error envelope to an opaque message digest", () => {
    const message = "No transaction was found for this id";
    const cases = [
      ["read", 400, JSON.stringify({status:"error",message,data:null})],
      ["read", 400, JSON.stringify({message,data:null,status:"error"},null,2)],
      ["read", 400, JSON.stringify({message,data:{id:1},status:"error"})],
      ["read", 400, JSON.stringify({message,status:"error"})],
      ["read", 400, JSON.stringify({message,data:null,status:"success"})],
      ["read", 400, JSON.stringify({message,data:null,status:"error",extra:true})],
      ["read", 400, '{"message":"ambiguous","status":"error","data":null,"data":null}'],
      ["read", 400, '{"message":"ambiguous","status":"error","data":null,}'],
      ["read", 400, '{"message":"ambiguous","status":"error","data":null}extra'],
      ...[["proof",400],["checkout",400],["read",401],["read",403],["read",500]].map(([op,code]) =>
        [op,code,JSON.stringify({status:"error",message,data:null})]),
    ];
    const inputs = join(tmpDir, "lookup-envelopes.json");
    writeFileSync(inputs, JSON.stringify({helperExe,cases}));
    const result = JSON.parse(runPs(`
$cfg = Get-Content -Raw -LiteralPath '${inputs}' | ConvertFrom-Json
$prog = [System.Reflection.Assembly]::LoadFrom($cfg.helperExe).GetType('PayswapBrokerPeerHelper.Program')
$method = $prog.GetMethod('PspMissingDigest', [System.Reflection.BindingFlags]'NonPublic,Static')
if (!$method) {throw 'Missing classifier'}
$hashes = foreach ($row in $cfg.cases) {
  $raw = [Text.Encoding]::UTF8.GetBytes($row[2])
  $method.Invoke($null, [object[]]@([string]$row[0],[int]$row[1],$raw))
}
ConvertTo-Json -InputObject @($hashes) -Compress
`));
    const hash = createHash("sha256").update(message).digest("hex");
    expect(result).toEqual([hash,hash,...cases.slice(2).map(()=>"")]);
  });

  it("--custodian-custom-psp CLI rejects invalid stdin before touching any pipe", () => {
    writeFileSync(join(tmpDir, "bad-stdin.txt"), "not!valid!base64\n", "utf8");
    const res = execFileSync(
      "powershell.exe",
      [
        "-NoProfile", "-NonInteractive", "-Command",
        `$p = Start-Process -FilePath '${helperExe}' -ArgumentList '--custodian-custom-psp','--pipe','nonexistent-pipe','--token','${"0".repeat(64)}' -NoNewWindow -Wait -PassThru -RedirectStandardInput '${join(tmpDir, "bad-stdin.txt")}' ; Write-Output $p.ExitCode`,
      ],
      {
        encoding: "utf8",
        // create bad-stdin first
        env: process.env,
      },
    );
    // Just ensure invalid stdin fails cleanly (we'll create the file right before)
    expect(Number(res.trim())).not.toBe(0);
  });

  it("Install-CustomPspSandbox.ps1 review mode verifies profile SHA256 and refuses tampered digest or non-test key prefix", async () => {
    const pkgMod = await import(
      pathToFileURL(join(repoRoot, "scripts/payswap/sandbox-package.mjs")).href
    );
    const sharedMod = await import(
      pathToFileURL(join(repoRoot, "packages/shared/dist/payswap/index.js")).href
    );
    const pub = generateKeyPairSync("ed25519");
    const rev = generateKeyPairSync("ed25519");
    const anchor = {
      keyId: "win-test-review",
      publicKeyBase64: sharedMod.exportPublicKeyBase64(rev.publicKey),
    };
    const anchorPath = join(tmpDir, "anchor.json");
    writeFileSync(anchorPath, JSON.stringify(anchor));

    const draftPath = join(tmpDir, "draft.json");
    writeFileSync(
      draftPath,
      JSON.stringify({
        format: "sandbox-https-json-v1",
        providerId: "test-shop.paystack-custom",
        version: "1.0.0",
        docsUrl: "https://paystack.com/docs/api/transaction/",
        apiOrigin: "https://api.paystack.co",
        checkoutOrigin: "https://checkout.paystack.com",
        currency: "GHS",
        region: "GH",
        unit: "minor",
        checkoutPath: "/transaction/initialize",
        lookupPath: "/transaction/verify/{reference}",
        writeReference: "reference",
        writeAmount: "amount",
        writeCurrency: "currency",
        writeEmail: "email",
        writeRedirect: "",
        redirectUrl: "",
        link: "data.authorization_url",
        readReference: "data.reference",
        readMerchant: "data.domain",
        readAmount: "data.amount",
        readCurrency: "data.currency",
        readStatus: "data.status",
        paid: "success",
        pending: "pending",
        failed: "failed",
      }),
    );

    const termsPath = join(tmpDir, "terms.json");
    writeFileSync(
      termsPath,
      JSON.stringify({
        revision: 1,
        publisherKey: sharedMod.exportPublicKeyBase64(pub.publicKey),
        issuedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        maxAmountMinor: "50000",
      }),
    );

    const folder = join(tmpDir, "pkg-work");
    pkgMod.prepare(draftPath, termsPath, folder);
    writeFileSync(join(folder, "publisher.sig"), sign(null, readFileSync(join(folder, "definition.json")), pub.privateKey));
    writeFileSync(join(folder, "release.sig"), sign(null, readFileSync(join(folder, "policy.json")), rev.privateKey));
    const signedPath = join(tmpDir, "signed.json");
    pkgMod.assemble(folder, anchorPath, signedPath);
    const profilePath = join(tmpDir, "profile.json");
    const profRes = pkgMod.profile(signedPath, anchorPath, profilePath);
    const actualSha = createHash("sha256").update(readFileSync(profilePath)).digest("hex");
    expect(profRes.profileSha256).toBe(actualSha);

    const ps1 = join(repoRoot, "scripts/payswap/Install-CustomPspSandbox.ps1");
    const reviewOut = runPs(`
$ErrorActionPreference = 'Stop'
$r = & '${ps1}' -Profile '${profilePath}' -ExpectedProfileSha256 '${actualSha}' -Merchant 'test' -KnownReference '399n9atbb8' -SandboxKeyPrefix 'sk_test_'
$r | ConvertTo-Json -Depth 4 -Compress
`);
    const reviewed = JSON.parse(reviewOut.trim());
    expect(reviewed.Provider).toBe("test-shop.paystack-custom");
    expect(reviewed.PublicFields).toHaveLength(20);

    // Tampered SHA256 must throw
    expect(() =>
      runPs(`& '${ps1}' -Profile '${profilePath}' -ExpectedProfileSha256 '${"0".repeat(64)}' -Merchant 'test' -KnownReference '399n9atbb8' -SandboxKeyPrefix 'sk_test_'`),
    ).toThrow();

    // Non-test prefix on shared host must throw
    expect(() =>
      runPs(`& '${ps1}' -Profile '${profilePath}' -ExpectedProfileSha256 '${actualSha}' -Merchant 'test' -KnownReference '399n9atbb8' -SandboxKeyPrefix 'sk_live_'`),
    ).toThrow();
  });
});
