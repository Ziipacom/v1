// App Store distribution with manual release, no ads, checkout or on-device
// blockchain transactions. Do not assert device QA or mainnet launch readiness.
// Verify the resulting signed artifact and manual hold in App Store Connect.
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { productionEnv } = require("./check-ios-signed-device-qa.cjs");
const scope = "ios-manual-review";
const profile = {
  extends: "production",
  distribution: "store",
  credentialsSource: "remote",
  environment: "production",
  developmentClient: false,
  autoIncrement: true,
  ios: { buildConfiguration: "Release" },
  env: {
    EXPO_NO_DOTENV: "1",
    ZIIPA_BUILD_SCOPE: scope,
    EXPO_PUBLIC_BUILD_SCOPE: scope,
    ZIIPA_APPLE_TEAM_ID: "L6WH6BD2N5",
    ZIIPA_ASC_APP_ID: "6827668999",
    ZIIPA_ADMOB_RELEASE_ADS: "false",
    ZIIPA_ADMOB_TEST_ADS: "false",
    EXPO_PUBLIC_BILLING_TEST_STORE: "false",
    ZIIPA_RELEASE_MODE: "manual",
    EXPO_PUBLIC_CHECKOUT: "false",
    EXPO_PUBLIC_WALLET_ACCESS: "view-only",
  },
};

function assertManualReview(env, building = false) {
  const eas = JSON.parse(fs.readFileSync(path.join(__dirname, "../eas.json"), "utf8"));
  const base = eas.build?.production;
  const expected = { ...productionEnv, ...profile.env };
  if (
    !isDeepStrictEqual(eas.build?.[scope], profile) ||
    !isDeepStrictEqual(base, {
      distribution: "store", credentialsSource: "remote", environment: "production",
      autoIncrement: true, ios: { image: "macos-tahoe-26.6-xcode-27.2" },
      android: { buildType: "app-bundle" }, env: productionEnv,
    }) ||
    eas.cli?.appVersionSource !== "remote" || eas.submit?.[scope] != null ||
    env.ZIIPA_TESTFLIGHT_DISTRIBUTION || env.EXPO_PUBLIC_STOREKIT_SANDBOX_API_ORIGIN ||
    Object.entries(expected).some(([key, value]) => env[key] !== value) ||
    ((building || env.EAS_BUILD_PROFILE) && env.EAS_BUILD_PROFILE !== scope) ||
    ((building || env.EAS_BUILD_PLATFORM) && env.EAS_BUILD_PLATFORM !== "ios")
  ) throw new Error("Ziipa requires the exact manual App Store review profile and production identity.");
  if (building && (
    env.ZIIPA_APP_ID_CONFIRMED !== "true" || env.ZIIPA_SIGNING_REVIEWED !== "true" ||
    env.ZIIPA_ENCRYPTION_REVIEWED !== "true" || env.ZIIPA_USES_NON_EXEMPT_ENCRYPTION !== "true"
  )) throw new Error("Check the Apple signing profile and non-exempt encryption declaration.");
}

module.exports = { assertManualReview };
