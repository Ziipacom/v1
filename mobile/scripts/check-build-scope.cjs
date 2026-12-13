// Scoped builds require their exact profile, platform and dual markers.
// The unrestricted production release contract remains separate and unchanged.
const env = process.env;
const scopes = {
  "ios-manual-review": { platform: "ios", check: "./check-ios-manual-review.cjs" },
  "ios-full-internal-testflight": { platform: "ios", check: "./check-ios-full-internal-testflight.cjs" },
  "ios-signed-device-qa": { platform: "ios", check: "./check-ios-signed-device-qa.cjs" },
  "ios-internal-testflight": { platform: "ios", check: "./check-ios-internal-testflight.cjs" },
  "ios-external-testflight": { platform: "ios", check: "./check-ios-external-testflight.cjs" },
  "ios-storekit-sandbox-testflight": { platform: "ios", check: "./check-ios-storekit-sandbox-testflight.cjs" },
  "android-play-internal": { platform: "android", check: "./check-android-play-internal.cjs" },
};
const requested = [env.ZIIPA_BUILD_SCOPE, env.EXPO_PUBLIC_BUILD_SCOPE];
if (requested.some((value) => value !== undefined && value !== "")) {
  const scope = requested[0];
  if (
    !Object.hasOwn(scopes, scope || "") ||
    requested.some((value) => value !== scope) ||
    env.EAS_BUILD_PROFILE !== scope ||
    env.EAS_BUILD_PLATFORM !== scopes[scope].platform
  ) {
    console.error(
      "Build blocked: a scoped build requires its exact profile, platform and both matching scope markers.",
    );
    process.exit(1);
  }
  const check = require(scopes[scope].check);
  if (scope === "ios-manual-review") check.assertManualReview(env, true);
  if (scope === "ios-full-internal-testflight") check.assertFullTestFlight(env, true);
  if (scope === "android-play-internal") check.assertPlayInternalConfig(env);
  if (scope === "ios-signed-device-qa") {
    try {
      check.assertSignedDeviceQaBuild(env);
    } catch (error) {
      console.error("Signed iPhone QA build blocked. " + error.message);
      process.exit(1);
    }
  }
  if (scope === "ios-storekit-sandbox-testflight") {
    try {
      check.assertStoreKitSandboxProfile(env);
    } catch (error) {
      console.error("StoreKit sandbox build blocked. " + error.message);
      process.exit(1);
    }
  }
} else {
  if (Object.hasOwn(scopes, env.EAS_BUILD_PROFILE || "")) {
    console.error(
      "Build blocked: the scoped build profile is missing its explicit scope markers.",
    );
    process.exit(1);
  }
  require("./check-release.cjs");
}
