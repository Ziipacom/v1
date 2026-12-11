import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { isLimitedStoreBeta } from "../src/lib/internal-beta-policy.ts";

const scope = "ios-signed-device-qa";
const require = createRequire(import.meta.url);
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
  ZIIPA_USES_NON_EXEMPT_ENCRYPTION: "false",
};
const { assertSignedDeviceQaConfig } = require("../scripts/check-ios-signed-device-qa.cjs");
function gate(changes: typeof environment = {}) {
  return spawnSync(
    process.execPath,
    [fileURLToPath(new URL("../scripts/check-build-scope.cjs", import.meta.url))],
    { env: { ...environment, ...changes, NODE_ENV: "test" }, encoding: "utf8", timeout: 10000 },
  );
}

test("signed iPhone QA requires verified signing and export without marking device and Web3 checks complete", () => {
  assert.equal(gate().status, 0);
  assert.equal(gate({ ZIIPA_USES_NON_EXEMPT_ENCRYPTION: "true" }).status, 0);
  for (const changes of [
    { EAS_BUILD_PROFILE: "production" },
    { EAS_BUILD_PLATFORM: "android" },
    { ZIIPA_BUILD_SCOPE: "", EXPO_PUBLIC_BUILD_SCOPE: "" },
    { EXPO_PUBLIC_BUILD_SCOPE: "ios-internal-testflight" },
    { ZIIPA_SIGNING_REVIEWED: "false" },
    { ZIIPA_APP_ID_CONFIRMED: "false" },
    { ZIIPA_ENCRYPTION_REVIEWED: "false" },
    { ZIIPA_USES_NON_EXEMPT_ENCRYPTION: "" },
    { ZIIPA_APPLE_TEAM_ID: "OTHERTEAM" },
    { ZIIPA_APP_ID: "com.ziipa.app.preview" },
    { EXPO_OWNER: "other" },
    { EXPO_PUBLIC_API_URL: "https://other.invalid" },
    { ZIIPA_ADMOB_RELEASE_ADS: "true" },
    { ZIIPA_ADMOB_TEST_ADS: "true" },
    { EXPO_PUBLIC_BILLING_TEST_STORE: "true" },
  ]) assert.equal(gate(changes).status, 1, JSON.stringify(changes));

  const production = gate({ EAS_BUILD_PROFILE: "production", ZIIPA_BUILD_SCOPE: "", EXPO_PUBLIC_BUILD_SCOPE: "" });
  assert.equal(production.status, 1);
  assert.match(production.stderr, /device testing/);
  assert.match(production.stderr, /physical-wallet\/device QA/);
});

test("signed iPhone QA rejects store, unsigned, universal, simulator and submit configurations", (t) => {
  const baseRead = fs.readFileSync;
  let config = eas;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) =>
    args[0] === fileURLToPath(easFile) ? JSON.stringify(config) : baseRead(...args),
  );
  for (const alter of [
    (value: typeof eas) => { value.build[scope].distribution = "store"; },
    (value: typeof eas) => { value.build[scope].credentialsSource = "local"; },
    (value: typeof eas) => { value.build[scope].ios.withoutCredentials = true; },
    (value: typeof eas) => { value.build[scope].ios.enterpriseProvisioning = "universal"; },
    (value: typeof eas) => { value.build[scope].ios.simulator = true; },
    (value: typeof eas) => { value.build[scope].developmentClient = true; },
    (value: typeof eas) => { value.build[scope].autoSubmit = true; },
    (value: typeof eas) => { value.submit[scope] = value.submit.production; },
    (value: typeof eas) => { value.build.production.ios.withoutCredentials = true; },
    (value: typeof eas) => { value.build.production.environment = "preview"; },
  ]) {
    config = structuredClone(eas);
    alter(config);
    assert.throws(() => assertSignedDeviceQaConfig(environment), /Ad Hoc distribution/);
  }
});

test("the signed iPhone target uses production app features and keeps native notifications available", () => {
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
  assert.equal(config.ios.infoPlist.ITSAppUsesNonExemptEncryption, false);
  assert.equal(config.extra.variant, "production");
  assert.equal(config.extra.publicReleaseAllowed, false);
  assert.equal(isLimitedStoreBeta("ios", scope), false);
  const plugins = config.plugins.map((value: string | unknown[]) => Array.isArray(value) ? value[0] : value);
  assert.ok(plugins.includes("expo-notifications"));
  assert.ok(!plugins.includes("./scripts/with-internal-testflight.cjs"));
  assert.ok(!plugins.includes("react-native-google-mobile-ads"));
});
