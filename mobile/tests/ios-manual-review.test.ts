import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { isLimitedStoreBeta } from "../src/lib/internal-beta-policy.ts";

const scope = "ios-manual-review";
const easFile = new URL("../eas.json", import.meta.url);
const eas = JSON.parse(fs.readFileSync(easFile, "utf8"));
const environment: Record<string, string | undefined> = {
  SystemRoot: process.env.SystemRoot,
  PATH: process.env.PATH,
  ...eas.build.production.env,
  ...eas.build[scope].env,
  EAS_BUILD_PROFILE: scope,
  EAS_BUILD_PLATFORM: "ios",
  ZIIPA_APP_ID_CONFIRMED: "true",
  ZIIPA_SIGNING_REVIEWED: "true",
  ZIIPA_ENCRYPTION_REVIEWED: "true",
  ZIIPA_USES_NON_EXEMPT_ENCRYPTION: "true",
};
function gate(changes: typeof environment = {}) {
  return spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../scripts/check-build-scope.cjs", import.meta.url))],
    { env: { ...environment, ...changes, NODE_ENV: "test" }, encoding: "utf8", timeout: 10000 },
  );
}

test("manual iOS review requires remote signing, locked commerce and no auto-submit", () => {
  assert.equal(gate().status, 0);
  assert.equal(eas.build[scope].autoIncrement, true);
  assert.equal(eas.build[scope].distribution, "store");
  assert.equal(eas.submit[scope], undefined);
  for (const overrides of [
    { ZIIPA_APP_ID_CONFIRMED: "false" },
    { ZIIPA_SIGNING_REVIEWED: "false" },
    { ZIIPA_ENCRYPTION_REVIEWED: "false" },
    { ZIIPA_USES_NON_EXEMPT_ENCRYPTION: "false" },
    { ZIIPA_ADMOB_RELEASE_ADS: "true" },
    { ZIIPA_ADMOB_TEST_ADS: "true" },
    { EXPO_PUBLIC_BILLING_TEST_STORE: "true" },
    { EXPO_PUBLIC_API_URL: "https://unrelated.invalid" },
    { EXPO_PUBLIC_BUILD_SCOPE: "" },
    { ZIIPA_BUILD_SCOPE: "ios-signed-device-qa" },
    { EAS_BUILD_PROFILE: "production" },
    { EAS_BUILD_PLATFORM: "android" },
    { ZIIPA_TESTFLIGHT_DISTRIBUTION: "external" },
    { ZIIPA_RELEASE_MODE: "automatic" },
    { EXPO_PUBLIC_CHECKOUT: "true" },
    { EXPO_PUBLIC_WALLET_ACCESS: "mint" },
    { EXPO_PUBLIC_STOREKIT_SANDBOX_API_ORIGIN: "https://sandbox.invalid" },
  ]) assert.equal(gate(overrides).status, 1, JSON.stringify(overrides));
});

test("manual review is full production iOS with push and viewing only", () => {
  const file = new URL("../app.config.ts", import.meta.url);
  const source = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const module = { exports: {} as any };
  new Function("module", "exports", "require", "process", source)(
    module, module.exports, createRequire(file), { env: environment },
  );
  const config = module.exports.default;
  assert.equal(config.name, "Ziipa");
  assert.deepEqual(config.platforms, ["ios"]);
  assert.equal(config.ios.bundleIdentifier, "com.ziipa.app");
  assert.equal(config.ios.appleTeamId, "L6WH6BD2N5");
  assert.equal("ITSAppUsesNonExemptEncryption" in config.ios.infoPlist, false);
  assert.equal("ITSEncryptionExportComplianceCode" in config.ios.infoPlist, false);
  assert.equal(config.extra.buildScope, scope);
  assert.equal(config.extra.releaseMode, "manual");
  assert.equal(config.extra.walletAccess, "view-only");
  assert.equal(config.extra.checkout, false);
  assert.equal(config.extra.variant, "production");
  assert.equal(config.extra.publicReleaseAllowed, undefined);
  assert.equal(isLimitedStoreBeta("ios", scope), false);
  const plugins = config.plugins.map((value: string | unknown[]) => Array.isArray(value) ? value[0] : value);
  assert.ok(plugins.includes("expo-notifications"));
  assert.ok(!plugins.includes("./scripts/with-internal-testflight.cjs"));
  assert.ok(!plugins.includes("react-native-google-mobile-ads"));
});
