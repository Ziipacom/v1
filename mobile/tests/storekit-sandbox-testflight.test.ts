import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertInternalBetaRequest,
  isLimitedStoreBeta,
  storeKitSandboxBetaScope,
} from "../src/lib/internal-beta-policy.ts";

const profile = JSON.parse(
  readFileSync(new URL("../eas.json", import.meta.url), "utf8"),
).build[storeKitSandboxBetaScope];
const api = "https://billing-sandbox.example.org";
const environment = {
  ...profile.env,
  EAS_BUILD_PLATFORM: "ios",
  EAS_BUILD_PROFILE: storeKitSandboxBetaScope,
  EXPO_PUBLIC_API_URL: api,
  EXPO_PUBLIC_STOREKIT_SANDBOX_API_ORIGIN: api,
};

function preinstall(overrides: Record<string, string> = {}) {
  return spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../scripts/check-build-scope.cjs", import.meta.url),
      ),
    ],
    { env: { ...process.env, ...environment, ...overrides }, encoding: "utf8" },
  );
}

test("the StoreKit scope is a restricted iOS Release profile with an exact isolated HTTPS origin", () => {
  assert.equal(preinstall().status, 0);
  for (const changes of [
    { EXPO_PUBLIC_STOREKIT_SANDBOX_API_ORIGIN: "" },
    { EXPO_PUBLIC_API_URL: "https://other.example.org" },
    {
      EXPO_PUBLIC_API_URL: "https://api.ziipa.com",
      EXPO_PUBLIC_STOREKIT_SANDBOX_API_ORIGIN: "https://api.ziipa.com",
    },
    {
      EXPO_PUBLIC_API_URL: "http://127.0.0.1:58092",
      EXPO_PUBLIC_STOREKIT_SANDBOX_API_ORIGIN: "http://127.0.0.1:58092",
    },
    { EXPO_PUBLIC_BILLING_TEST_STORE: "true" },
    { ZIIPA_TESTFLIGHT_PUBLIC_RELEASE: "allowed" },
    { EAS_BUILD_PLATFORM: "android" },
    { EAS_BUILD_PROFILE: "ios-internal-testflight" },
  ] as Record<string, string>[]) {
    const result = preinstall(changes);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /blocked/i);
  }
});

test("the StoreKit scope only exempts the exact purchase context POST", () => {
  assert.equal(isLimitedStoreBeta("ios", storeKitSandboxBetaScope), true);
  assert.equal(isLimitedStoreBeta("android", storeKitSandboxBetaScope), false);
  assert.throws(
    () =>
      assertInternalBetaRequest(true, "/api/services/purchase-context", "POST"),
    /Purchases/,
  );
  assert.doesNotThrow(() =>
    assertInternalBetaRequest(
      true,
      "/api/services/purchase-context",
      "POST",
      true,
    ),
  );
  for (const path of [
    "/api/services/purchase-context/",
    "/api/services/purchase-context?old=1",
  ]) {
    assert.throws(
      () => assertInternalBetaRequest(true, path, "POST", true),
      /Purchases/,
    );
  }
  assert.throws(
    () =>
      assertInternalBetaRequest(
        true,
        "/api/services/purchase-context",
        "PUT",
        true,
      ),
    /Purchases/,
  );
  assert.throws(
    () =>
      assertInternalBetaRequest(
        true,
        "/api/mobile/auth/register",
        "POST",
        true,
      ),
    /existing Ziipa account/,
  );
  assert.throws(
    () =>
      assertInternalBetaRequest(true, "/api/social/youtube/sync", "POST", true),
    /imports/,
  );
  assert.throws(
    () =>
      assertInternalBetaRequest(
        true,
        "/api/notifications/devices",
        "POST",
        true,
      ),
    /notification/i,
  );
});
