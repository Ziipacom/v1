const fs = require("node:fs");
const path = require("node:path");

const scope = "ios-signed-device-qa";
const profileEnv = {
  EXPO_NO_DOTENV: "1",
  ZIIPA_BUILD_SCOPE: scope,
  EXPO_PUBLIC_BUILD_SCOPE: scope,
  ZIIPA_APPLE_TEAM_ID: "L6WH6BD2N5",
  ZIIPA_ADMOB_RELEASE_ADS: "false",
  ZIIPA_ADMOB_TEST_ADS: "false",
  EXPO_PUBLIC_BILLING_TEST_STORE: "false",
};
const productionEnv = {
  EXPO_OWNER: "ziipa",
  EXPO_EAS_PROJECT_ID: "a130b762-6812-4963-9ebd-5d103a24084e",
  APP_VARIANT: "production",
  ZIIPA_APP_ID: "com.ziipa.app",
  EXPO_PUBLIC_PORTAL_MODE: "false",
  EXPO_PUBLIC_API_URL: "https://api.ziipa.com",
  EXPO_PUBLIC_PRIVACY_URL: "https://ziipa.com/privacy",
  EXPO_PUBLIC_TERMS_URL: "https://ziipa.com/terms",
  EXPO_PUBLIC_COMMUNITY_URL: "https://ziipa.com/community",
  EXPO_PUBLIC_DELETE_ACCOUNT_URL: "https://ziipa.com/account-deletion",
  EXPO_PUBLIC_SUPPORT_EMAIL: "ziipaziipa@gmail.com",
  EXPO_PUBLIC_WALLET_ORIGIN: "https://ziipa.com",
  EXPO_PUBLIC_WALLETCONNECT_PROJECT_ID: "9c65a916dd054ea5033d0cc926ddab8e",
  EXPO_PUBLIC_ENABLE_DEMO: "false",
  EXPO_PUBLIC_ENABLE_CONCEPTS: "false",
};
const expectedProfile = {
  extends: "production",
  distribution: "internal",
  credentialsSource: "remote",
  developmentClient: false,
  autoIncrement: false,
};
const expectedIos = { enterpriseProvisioning: "adhoc", buildConfiguration: "Release" };
const usesValues = (object, expected) =>
  Object.entries(expected).every(([key, value]) => object?.[key] === value);
const hasOnlyKeys = (object, expected) =>
  Object.keys(object || {}).every((key) => Object.hasOwn(expected, key));

function assertSignedDeviceQaConfig(env) {
  if (
    !usesValues(env, { ...productionEnv, ...profileEnv }) ||
    (env.EAS_BUILD_PROFILE && env.EAS_BUILD_PROFILE !== scope) ||
    (env.EAS_BUILD_PLATFORM && env.EAS_BUILD_PLATFORM !== "ios")
  ) throw new Error("The Ziipa iPhone device QA scope, identity or feature configuration does not match.");

  const eas = JSON.parse(fs.readFileSync(path.join(__dirname, "../eas.json"), "utf8"));
  const production = eas.build?.production;
  const profile = eas.build?.[scope];
  if (
    !usesValues(profile, expectedProfile) ||
    !hasOnlyKeys(profile, { ...expectedProfile, ios: true, env: true }) ||
    !usesValues(profile?.ios, expectedIos) ||
    !hasOnlyKeys(profile?.ios, expectedIos) ||
    !usesValues(profile?.env, profileEnv) ||
    !hasOnlyKeys(profile?.env, profileEnv) ||
    !hasOnlyKeys(production, {
      distribution: true, credentialsSource: true, environment: true,
      autoIncrement: true, ios: true, android: true, env: true,
    }) ||
    production?.environment !== "production" ||
    !usesValues(production?.ios, { image: "macos-tahoe-26.6-xcode-27.2" }) ||
    !hasOnlyKeys(production.ios, { image: true }) ||
    !usesValues(production?.env, productionEnv) ||
    !hasOnlyKeys(production.env, productionEnv) ||
    eas.submit?.[scope] != null
  ) throw new Error("The signed iPhone QA profile must use owner-managed Ad Hoc distribution without a submit profile.");
}

function assertSignedDeviceQaBuild(env) {
  assertSignedDeviceQaConfig(env);
  if (env.ZIIPA_APP_ID_CONFIRMED !== "true" || env.ZIIPA_SIGNING_REVIEWED !== "true") {
    throw new Error("Verify Ziipa's production bundle and the owner-managed Ad Hoc signing before building.");
  }
  if (
    env.ZIIPA_ENCRYPTION_REVIEWED !== "true" ||
    !["true", "false"].includes(env.ZIIPA_USES_NON_EXEMPT_ENCRYPTION)
  ) throw new Error("Configure Ziipa's reviewed Apple export declaration before building.");
}

module.exports = { assertSignedDeviceQaConfig, assertSignedDeviceQaBuild, productionEnv };
