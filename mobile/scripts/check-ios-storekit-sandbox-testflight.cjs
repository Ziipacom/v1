const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const scope = "ios-storekit-sandbox-testflight";
const expected = {
  EXPO_NO_DOTENV: "1",
  ZIIPA_BUILD_SCOPE: scope,
  EXPO_PUBLIC_BUILD_SCOPE: scope,
  APP_VARIANT: "production",
  EXPO_OWNER: "ziipa",
  EXPO_EAS_PROJECT_ID: "a130b762-6812-4963-9ebd-5d103a24084e",
  ZIIPA_APP_ID: "com.ziipa.app",
  ZIIPA_APPLE_TEAM_ID: "L6WH6BD2N5",
  ZIIPA_ASC_APP_ID: "6827668999",
  EXPO_PUBLIC_PRIVACY_URL: "https://ziipa.com/privacy-beta",
  EXPO_PUBLIC_PORTAL_MODE: "false",
  EXPO_PUBLIC_ENABLE_DEMO: "false",
  EXPO_PUBLIC_ENABLE_CONCEPTS: "false",
  EXPO_PUBLIC_BILLING_TEST_STORE: "false",
  ZIIPA_TESTFLIGHT_DISTRIBUTION: "internal-only",
  ZIIPA_TESTFLIGHT_DEVICE_QA: "pending",
  ZIIPA_TESTFLIGHT_EXPORT_COMPLIANCE: "pending-owner-final-binary-review",
  ZIIPA_TESTFLIGHT_PUBLIC_RELEASE: "forbidden",
};

function assertStoreKitSandboxEnvironment(env) {
  if (Object.entries(expected).some(([label, value]) => env[label] !== value))
    throw new Error(
      "StoreKit sandbox requires the exact limited Ziipa iOS build configuration.",
    );

  try {
    const configured = env.EXPO_PUBLIC_STOREKIT_SANDBOX_API_ORIGIN;
    const url = new URL(configured);
    const host = url.hostname;
    const canonical = new URL(
      env.EXPO_PUBLIC_CANONICAL_API_ORIGIN || "https://api.ziipa.com",
    ).hostname;
    if (
      configured !== env.EXPO_PUBLIC_API_URL ||
      configured !== url.origin ||
      url.protocol !== "https:" ||
      url.port ||
      !host.includes(".") ||
      host.endsWith(".") ||
      net.isIP(host) ||
      /(?:^|\.)(?:localhost|local|test|example|invalid)$/.test(host) ||
      host === canonical ||
      [
        "ziipa.com",
        "www.ziipa.com",
        "api.ziipa.com",
        "ziipa-api.onrender.com",
      ].includes(host)
    )
      throw new Error();
  } catch {
    throw new Error(
      "Set EXPO_PUBLIC_API_URL and EXPO_PUBLIC_STOREKIT_SANDBOX_API_ORIGIN to the same dedicated public HTTPS sandbox origin.",
    );
  }
}

function assertStoreKitSandboxProfile(env) {
  assertStoreKitSandboxEnvironment(env);
  const eas = JSON.parse(
    fs.readFileSync(path.join(__dirname, "../eas.json"), "utf8"),
  );
  const profile = eas.build?.[scope];
  const submit = eas.submit?.[scope]?.ios;
  if (
    env.EAS_BUILD_PLATFORM !== "ios" ||
    env.EAS_BUILD_PROFILE !== scope ||
    !profile ||
    profile.extends != null ||
    profile.distribution !== "store" ||
    profile.credentialsSource !== "remote" ||
    profile.environment !== "preview" ||
    profile.autoIncrement !== true ||
    profile.autoSubmit === true ||
    profile.autoSubmitWithProfile != null ||
    profile.developmentClient === true ||
    profile.config != null ||
    profile.prebuildCommand != null ||
    profile.ios?.simulator === true ||
    profile.ios?.buildConfiguration !== "Release" ||
    profile.ios.image !== eas.build?.production?.ios?.image ||
    Object.keys(profile.ios).length !== 2 ||
    eas.cli?.appVersionSource !== "remote" ||
    submit?.ascAppId !== expected.ZIIPA_ASC_APP_ID ||
    submit?.appleTeamId !== expected.ZIIPA_APPLE_TEAM_ID ||
    Object.entries(expected).some(
      ([label, value]) => profile.env?.[label] !== value,
    )
  )
    throw new Error(
      "StoreKit sandbox requires the private Release/TestFlight profile for Ziipa.",
    );
}

module.exports = {
  assertStoreKitSandboxEnvironment,
  assertStoreKitSandboxProfile,
  scope,
};
