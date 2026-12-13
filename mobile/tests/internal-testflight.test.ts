import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import * as policy from "../src/lib/internal-beta-policy.ts";
import * as readiness from "../src/lib/wallet-readiness.ts";
import * as apiFeedback from "../src/lib/api-feedback.ts";

const require = createRequire(import.meta.url);
const root = new URL("../", import.meta.url);
const eas = JSON.parse(readFileSync(new URL("eas.json", root), "utf8"));
const scope = policy.internalBetaScope;
const baseline = {
  ...eas.build.production.env,
  ...eas.build[scope].env,
  EAS_BUILD_PLATFORM: "ios",
  EAS_BUILD_PROFILE: scope,
};
function environment(values: Record<string, string>) {
  return {
    SystemRoot: process.env.SystemRoot || "",
    PATH: process.env.PATH || "",
    EXPO_NO_DOTENV: "1",
    NODE_ENV: "test" as const,
    ...values,
  };
}
function gate(changes: Record<string, string> = {}) {
  return spawnSync(
    process.execPath,
    [fileURLToPath(new URL("scripts/check-build-scope.cjs", root))],
    {
      env: environment({ ...baseline, ...changes }),
      encoding: "utf8",
    },
  );
}

test("first internal iOS build has explicit pending acceptance, exact identity and no false production acknowledgments", () => {
  const result = gate();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Device QA is pending/);
  assert.match(result.stdout, /no tester distribution until the owner/);
  assert.match(result.stdout, /External testing\/public release is forbidden/);
  assert.equal(
    Object.keys(baseline).some((key) => key.endsWith("_REVIEWED")),
    false,
  );
  for (const [key, value] of Object.entries({
    EAS_BUILD_PLATFORM: "android",
    EAS_BUILD_PROFILE: "production",
    ZIIPA_BUILD_SCOPE: "",
    EXPO_PUBLIC_BUILD_SCOPE: "typo",
    APP_VARIANT: "preview",
    ZIIPA_APP_ID: "com.ziipa.app.preview",
    ZIIPA_APPLE_TEAM_ID: "OTHERTEAM",
    ZIIPA_ASC_APP_ID: "1",
    EXPO_OWNER: "other",
    EXPO_EAS_PROJECT_ID: "00000000-0000-4000-8000-000000000001",
    EXPO_PUBLIC_API_URL: "http://127.0.0.1:8018",
    EXPO_PUBLIC_PORTAL_MODE: "true",
    EXPO_PUBLIC_ENABLE_DEMO: "true",
    EXPO_PUBLIC_ENABLE_CONCEPTS: "true",
    ZIIPA_TESTFLIGHT_DEVICE_QA: "passed",
    ZIIPA_TESTFLIGHT_PUBLIC_RELEASE: "allowed",
    ZIIPA_TESTFLIGHT_DISTRIBUTION: "external",
    ZIIPA_TESTFLIGHT_EXPORT_COMPLIANCE: "exempt",
  }))
    assert.equal(gate({ [key]: value }).status, 1, key);
});

test("production checker is byte-identical and dispatcher retains production/preview failure behavior", () => {
  const original = readFileSync(new URL("scripts/check-release.cjs", root));
  assert.equal(
    createHash("sha256").update(original).digest("hex"),
    "86f3055ff985b0da4deebd2f035e72cc4a1e43b9f57fbf9f7383f0534c40f622",
  );
  const env = environment({
    EAS_BUILD_PLATFORM: "ios",
    EAS_BUILD_PROFILE: "production",
    APP_VARIANT: "production",
  });
  const old = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("scripts/check-release.cjs", root))],
    { env, encoding: "utf8" },
  );
  const current = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("scripts/check-build-scope.cjs", root))],
    { env, encoding: "utf8" },
  );
  assert.equal(current.status, 1);
  assert.equal(current.stderr, old.stderr);
  assert.match(current.stderr, /WEB3.md/);
  const preview = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("scripts/check-build-scope.cjs", root))],
    { env: environment({ APP_VARIANT: "preview" }), encoding: "utf8" },
  );
  assert.equal(preview.status, 0);
  assert.match(preview.stdout, /Preview build/);
});

test("beta app config pins iOS team, omits unreviewed encryption, and has a separate APNs-removal plugin", () => {
  const code =
    "const {default:c}=await import(process.argv[1]); console.log(JSON.stringify(c));";
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--input-type=module",
      "-e",
      code,
      new URL("app.config.ts", root).href,
    ],
    {
      env: environment({
        ...baseline,
        ZIIPA_ENCRYPTION_REVIEWED: "true",
        ZIIPA_USES_NON_EXEMPT_ENCRYPTION: "false",
      }),
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.deepEqual(config.platforms, ["ios"]);
  assert.equal(config.ios.bundleIdentifier, "com.ziipa.app");
  assert.equal(config.ios.appleTeamId, "L6WH6BD2N5");
  const avatarIcon = "./assets/brand/ziipa-favicon.png";
  assert.equal(config.icon, avatarIcon);
  assert.equal(config.android.adaptiveIcon.foregroundImage, avatarIcon);
  assert.equal(config.web.favicon, avatarIcon);
  const iconBytes = readFileSync(new URL("assets/brand/ziipa-favicon.png", root));
  assert.equal(createHash("sha256").update(iconBytes).digest("hex"), "f004365c505105d5f446488a00ccb3396a1fcd6df55e44055286fdd46fe6aa62");
  assert.equal(iconBytes.readUInt32BE(16), 1080);
  assert.equal(iconBytes.readUInt32BE(20), 1080);
  assert.equal(iconBytes[25], 2); // PNG RGB: no alpha channel.
  assert.equal("ITSAppUsesNonExemptEncryption" in config.ios.infoPlist, false);
  assert.equal(config.extra.publicReleaseAllowed, false);
  assert.equal(config.extra.deviceQA, "pending");
  const pluginNames = config.plugins.map((plugin: string | [string, unknown]) =>
    typeof plugin === "string" ? plugin : plugin[0],
  );
  assert.equal(
    pluginNames.filter((name: string) => name === "./scripts/with-internal-testflight.cjs").length,
    1,
  );
  for (const change of [
    { EXPO_OWNER: "other" },
    { EXPO_EAS_PROJECT_ID: "00000000-0000-4000-8000-000000000001" },
    { ZIIPA_APPLE_TEAM_ID: "OTHERTEAM" },
    { ZIIPA_ASC_APP_ID: "1" },
  ]) {
    const rejected = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        code,
        new URL("app.config.ts", root).href,
      ],
      {
        env: environment({ ...baseline, ...change }),
        encoding: "utf8",
      },
    );
    assert.equal(rejected.status, 1);
  }
  const pluginSource = readFileSync(
    new URL("scripts/with-internal-testflight.cjs", root),
    "utf8",
  );
  const module = { exports: null as any };
  new Function("module", "require", pluginSource)(module, (name: string) => {
    assert.equal(name, "expo/config-plugins");
    return {
      withEntitlementsPlist: (c: any, action: any) => {
        c.entitlements = action({ modResults: c.entitlements }).modResults;
        return c;
      },
      withInfoPlist: (c: any, action: any) => {
        c.info = action({ modResults: c.info }).modResults;
        return c;
      },
    };
  });
  const native = module.exports({
    extra: config.extra,
    entitlements: { "aps-environment": "development", keep: "untouched" },
    info: { UIBackgroundModes: ["remote-notification", "audio"] },
  });
  assert.deepEqual(native.entitlements, { keep: "untouched" });
  assert.deepEqual(native.info.UIBackgroundModes, ["audio"]);
  assert.throws(
    () => module.exports({ extra: {}, entitlements: {}, info: {} }),
    /explicit build scope/,
  );
});

test("real iOS Info.plist retains photo-library read purpose after every native config plugin", { timeout: 60000 }, () => {
  const result = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("node_modules/expo/bin/cli", root)), "config", "--type", "introspect", "--json"],
    {
      cwd: fileURLToPath(root),
      env: environment({
        ...baseline,
        EXPO_OFFLINE: "1",
        EXPO_NO_TELEMETRY: "1",
        CI: "1",
      }),
      encoding: "utf8",
      timeout: 60000,
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  const generated = config._internal.modResults.ios.infoPlist;
  const purpose = "Allow Ziipa to access the photos and videos you choose to upload for creations, product listings, profile avatar and cover artwork.";
  assert.equal(generated.NSPhotoLibraryUsageDescription, purpose);
  assert.equal(config.ios.infoPlist.NSPhotoLibraryUsageDescription, purpose);
  assert.equal(config.plugins.find((plugin: any) => Array.isArray(plugin) && plugin[0] === "expo-image-picker")[1].photosPermission, purpose);
  assert.equal(config.ios.bundleIdentifier, "com.ziipa.app");
  assert.equal(config.ios.appleTeamId, "L6WH6BD2N5");
  assert.equal(config.icon, "./assets/brand/ziipa-favicon.png");
  assert.equal("aps-environment" in config._internal.modResults.ios.entitlements, false);
  assert.equal((generated.UIBackgroundModes || []).includes("remote-notification"), false);
  assert.equal("ITSAppUsesNonExemptEncryption" in generated, false);
  assert.equal("ITSEncryptionExportComplianceCode" in generated, false);
});

test("runtime restriction applies only to the explicit iOS binary and blocks normalized direct bypasses", () => {
  assert.equal(policy.isIosInternalBeta("ios", scope), true);
  for (const platform of ["android", "web"])
    assert.equal(policy.isIosInternalBeta(platform, scope), false);
  assert.equal(policy.isIosInternalBeta("ios", undefined), false);
  const blocked = [
    "/api/mobile/auth/register",
    "/api/auth/register?x=1",
    "/api/social/facebook/connect",
    "/api/social/bluesky/link",
    "/api/social/youtube/sync",
    "/api/social/instagram/import-target",
    "/api/social/oauth/facebook/authorize",
    "/api/os/workflows",
    "/api/os/workflows/old/run",
    "/api/os/workflows/runs/old/retry",
    "/api/notifications/devices",
    "/api/social%2ffacebook/connect",
    "/api/social//facebook/sync",
    "/api/creator/%2e%2e/web3/intents",
  ];
  for (const path of blocked) {
    assert.throws(
      () => policy.assertInternalBetaRequest(true, path, "POST"),
      /existing Ziipa account|imports are unavailable|setup is unavailable|request could not be completed/,
    );
    assert.doesNotThrow(() =>
      policy.assertInternalBetaRequest(false, path, "POST"),
    );
  }
  const allowed = [
    ["/api/mobile/auth/login", "POST"],
    ["/api/auth/forgot-password", "POST"],
    ["/api/me", "GET"],
    ["/api/creator/profile", "POST"],
    ["/api/creator/items", "POST"],
    ["/api/creator/media/presign", "POST"],
    ["/api/social/media/owned/export", "POST"],
    ["/api/social/facebook/disconnect", "POST"],
    ["/api/publishing/connections/tiktok/disconnect", "POST"],
    ["/api/publishing/oauth/tiktok/start", "POST"],
    ["/api/publishing/connections/youtube/target", "POST"],
    ["/api/social/hub", "GET"],
    ["/api/web3/config", "GET"],
    ["/api/web3/challenge", "POST"],
    ["/api/web3/metadata", "POST"],
    ["/api/web3/intents", "POST"],
    ["/api/web3/wallets", "GET"],
    ["/api/web3/wallets/12345678-1234-4123-8123-123456789012/unlink", "POST"],
    ["/api/notifications/preferences", "POST"],
    ["/api/notifications/devices/existing/revoke", "POST"],
    ["/api/os/workflows", "GET"],
    ["/api/os/workflows/old/pause", "POST"],
    ["/api/os/workflows/runs/old/cancel", "POST"],
    ["/api/os/workflows/old", "DELETE"],
    ["/api/os/memories", "POST"],
    ["/api/os/agent/tasks", "POST"],
  ];
  for (const [path, method] of allowed)
    assert.doesNotThrow(
      () => policy.assertInternalBetaRequest(true, path, method),
      `${method} ${path}`,
    );
});

function evaluate(
  relative: string,
  imports: (name: string) => any,
  values: Record<string, unknown> = {},
) {
  const exports: any = {};
  const source = ts.transpileModule(
    readFileSync(new URL(relative, root), "utf8"),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  new Function("exports", "require", ...Object.keys(values), source)(
    exports,
    imports,
    ...Object.values(values),
  );
  return exports;
}

test("Wallet route renders the full guarded wallet without starting a connection", () => {
  let connections = 0;
  const jsx = (type: any, props: any) => ({ type, props });
  const wallet = evaluate("src/screens/wallet.tsx", (name) => {
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "../theme") return { themedStyles: () => ({}) };
    if (name === "../lib/wallet-connector")
      return { connectWallet: () => { connections++; } };
    // Imports are inert here; the child performs its own normal reads only
    // after React mounts it. Rendering this route must not pair or sign.
    return {};
  });
  const navigation = { navigate() {} };
  const item = { id: "owned-source" };
  const view = wallet.WalletScreen({ navigation, initialItem: item });
  assert.equal(view.type.name, "FullWalletScreen");
  assert.equal(view.props.navigation, navigation);
  assert.equal(view.props.initialItem, item);
  assert.equal(connections, 0);
});

test("deployed and preview Android beta names share one scope, wallet notice and platform guard", () => {
  assert.equal(policy.playInternalBetaScope, policy.androidPlayInternalScope);
  assert.equal(policy.playInternalBetaNotice, policy.androidPlayInternalNotice);
  assert.match(policy.androidPlayInternalNotice, /Use an existing Ziipa account/);
  for (const platform of ["ios", "android", "web"])
    for (const buildScope of [policy.androidPlayInternalScope, policy.externalBetaScope, undefined]) {
      assert.equal(policy.isPlayInternalBeta(platform, buildScope), policy.isAndroidPlayInternalBeta(platform, buildScope));
      assert.equal(policy.isLimitedStoreBeta(platform, buildScope), policy.isIosLimitedBeta(platform, buildScope) || policy.isAndroidPlayInternalBeta(platform, buildScope));
    }
});

test("real native request and direct creator transport reject writes before any fetch, while normal sign-in and drafts continue", async () => {
  for (const [locked, storeKitSandbox] of [[true, false], [true, true], [false, false]]) {
    const calls: string[] = [];
    const fetch = async (url: string) => {
      calls.push(url);
      return { ok: true, json: async () => ({ ok: true }) };
    };
    const config = {
      limitedStoreBeta: locked,
      validateOrigin: () => "https://api.ziipa.test",
      authorizationHeaders: () => ({}),
      portalMode: false,
    };
    const imports = (name: string): any => {
      if (name === "./config") return config;
      if (name === "./api-feedback") return apiFeedback;
      if (name === "./internal-beta-policy") return policy;
      if (name === "./service-purchase-config") return { serviceStoreKitSandboxEnabled: storeKitSandbox };
      if (name === "./api") return { ApiError: class extends Error {} };
      if (name === "./request-deadline")
        return {
          ApiRequestError: class extends Error {},
          OperationTimeoutError: class extends Error {},
          withDeadline: async (job: any) => job(() => true),
        };
      if (name === "expo-secure-store" || name === "expo-file-system/legacy")
        return {};
      throw new Error(name);
    };
    const native = evaluate("src/lib/api.ts", imports, { fetch });
    const direct = evaluate("src/lib/creator-request.ts", imports, { fetch });
    if (locked) {
      await assert.rejects(
        native.request("/api/mobile/auth/register", undefined, {}),
        /existing Ziipa account/,
      );
      await assert.rejects(
        direct.creatorRequest(
          "/api/social/facebook/import-target",
          "owner",
          "PUT",
          {},
        ),
        /imports are unavailable/,
      );
      for (const body of [
        { platform: "ios" },
        { platform: "android", allow_storekit_sandbox: true },
        { platform: "ios", allow_storekit_sandbox: true, allow_test_store: true },
      ]) {
        await assert.rejects(native.request("/api/services/purchase-context", "owner", body), /Purchases/);
      }
      assert.deepEqual(calls, []);
      const storeKitBody = { platform: "ios", allow_storekit_sandbox: true };
      if (storeKitSandbox) {
        await native.request("/api/services/purchase-context", "owner", storeKitBody);
        assert.deepEqual(calls, ["https://api.ziipa.test/api/services/purchase-context"]);
      } else {
        await assert.rejects(native.request("/api/services/purchase-context", "owner", storeKitBody), /Purchases/);
      }
    } else await native.request("/api/mobile/auth/register", undefined, {});
    await native.request("/api/mobile/auth/login", undefined, {});
    await native.request("/api/creator/items", "owner", {
      visibility: "draft",
    });
    await direct.creatorRequest("/api/creator/items/owned", "owner", "PUT", {
      title: "Draft",
    });
    assert.equal(calls.length, locked && !storeKitSandbox ? 3 : 4);
  }
});

test("native wallet allows proofs only and web permits explicit testnet transactions only", async () => {
  for (const platform of ["ios", "android", "web"]) {
    const calls: string[] = [];
    const provider = {
      request: async ({ method }: { method: string }) => {
        calls.push(method);
        if (method === "eth_requestAccounts" || method === "eth_accounts")
          return ["0x" + "1".repeat(40)];
        if (method === "eth_chainId") return "0x14a34";
        if (method === "personal_sign") return "synthetic-signature";
        if (method === "eth_sendTransaction") return "0x" + "2".repeat(64);
      },
      on() {},
      removeListener() {},
    };
    const wallet = evaluate(
      "src/lib/wallet-connector.ts",
      (name) => {
        if (name === "buffer") return require("node:buffer");
        if (name === "react-native") return { Platform: { OS: platform } };
        if (name === "./config") return { limitedStoreBeta: platform !== "web" };
        if (name === "./wallet-readiness") return readiness;
        if (name === "./wallet-injected")
          return { injectedWallet: () => provider };
        throw new Error(`Unexpected external wallet import ${name}`);
      },
      {
        process: { env: { EXPO_PUBLIC_WALLETCONNECT_PROJECT_ID: "a".repeat(32) } },
        __DEV__: false,
      },
    );
    const intent = {
      status: "prepared",
      chain_id: 84532,
      transaction: { from: "0x" + "1".repeat(40), chainId: "0x14a34" },
    };
    assert.equal(wallet.walletConnectConfigured, true);
    await assert.rejects(wallet.connectWallet(1, "injected", () => {}), /Select Base Sepolia or Ethereum Sepolia/);
    await assert.rejects(wallet.connectWallet(31337, "injected", () => {}), /Select Base Sepolia or Ethereum Sepolia/);
    assert.equal(calls.length, 0);
    await wallet.connectWallet(84532, "injected", () => {});
    assert.equal(await wallet.signWalletProof("fixture", intent.transaction.from, 84532), "synthetic-signature");
    assert.equal(wallet.walletTransactionsEnabled, platform === "web");
    if (platform === "web") {
      await assert.rejects(wallet.sendWalletTransaction({...intent, transaction: {...intent.transaction, chainId: "0x1"}}), /does not match/);
      assert.equal(calls.includes("eth_sendTransaction"), false);
      assert.equal(await wallet.sendWalletTransaction(intent), "0x" + "2".repeat(64));
      assert.ok(calls.includes("eth_sendTransaction"));
    } else {
      await assert.rejects(wallet.sendWalletTransaction(intent), /for viewing assets/);
      assert.equal(calls.includes("eth_sendTransaction"), false);
    }
    await wallet.disconnectWallet();
    await wallet.cancelPairing();
  }
});

test("limited auth routes stale registration links to sign-in while public registration uses linked policies on submit", async () => {
  for (const internal of [true, false]) {
    const slots: any[] = [];
    let cursor = 0;
    const signedIn: any[] = [], opened: string[] = [],
      navigated: any[] = [];
    const jsx = (type: any, props: any) => typeof type === "function" ? type(props) : ({ type, props });
    const flat = (value: any): any[] =>
      Array.isArray(value)
        ? value.flatMap(flat)
        : value?.props
          ? [value, ...flat(value.props.children)]
          : [];
    const exports: any = {};
    const compiled = ts.transpileModule(
      readFileSync(new URL("src/screens/auth.tsx", root), "utf8"),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      },
    ).outputText;
    new Function("exports", "require", "__DEV__", compiled)(
      exports,
      (name: string) => {
        if (name === "react")
          return {
            useState(initial: any) {
              const index = cursor++;
              if (!(index in slots)) slots[index] = initial;
              return [
                slots[index],
                (value: any) => {
                  slots[index] = typeof value === "function" ? value(slots[index]) : value;
                },
              ];
            },
          };
        if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
        if (name === "react-native")
          return new Proxy(
            { Platform: { OS: internal ? "ios" : "android" }, Linking: { openURL: async (url: string) => opened.push(url) } },
            {
              get: (target, key) =>
                key in target
                  ? target[key as keyof typeof target]
                  : String(key),
            },
          );
        if (name === "../lib/config")
          return { demoEnabled: false, limitedStoreBeta: internal };
        if (name === "../provider")
          return {
            useZiipa: () => ({
              enterGuest() {},
              authenticate: async (...args: any[]) => {
                signedIn.push(args);
              },
            }),
          };
        if (name === "../theme") return { color: {}, font: {}, styles: {} };
        return new Proxy({}, { get: (_, key) => String(key) });
      },
      false,
    );
    const navigation = { navigate: (...args: any[]) => navigated.push(args) };
    const welcome = flat(exports.WelcomeScreen({ navigation }));
    const welcomeLinks = welcome.filter(node => node.props.accessibilityRole === "link");
    assert.equal(welcome.filter(node => node.props.title === "Sign in").length, 1);
    assert.equal(welcome.filter(node => node.props.title === "Register").length, 1);
    for (const link of welcomeLinks) link.props.onPress();
    assert.deepEqual([...navigated], ["terms", "community", "privacy"].map(kind => ["Legal", { kind }]));
    navigated.length = 0;
    welcome.find(node => node.props.title === "Sign in")!.props.onPress();
    welcome.find(node => node.props.title === "Register")!.props.onPress();
    assert.deepEqual(navigated[0], ["Login", { register: false }]);
    if (internal) assert.deepEqual(opened, ["https://ziipa.com/portal?mode=register"]);
    else assert.deepEqual(navigated[1], ["Login", { register: true }]);
    navigated.length = 0;
    slots.length = 0; // Welcome and Login have separate React hook state.
    const render = () => {
      cursor = 0;
      return flat(
        exports.LoginScreen({
          navigation,
          route: { params: { register: true } },
        }),
      );
    };
    let nodes = render();
    assert.ok(!nodes.some((node) => node.type === "AgeOnboarding" || node.props.accessibilityRole === "checkbox"));
    const links = nodes.filter((node) => node.props.accessibilityRole === "link");
    for (const link of links) link.props.onPress();
    assert.deepEqual([...navigated], ["terms", "community", "privacy"].map(kind => ["Legal", { kind }]));
    assert.equal(nodes.some((node) => node.props.label === "Your name"), !internal);
    if (internal) {
      assert.equal(
        nodes.some(
          (node) => node.props.title === "New to Ziipa? Create an account",
        ),
        false,
      );
      nodes
        .find((node) => node.props.label === "Email address")!
        .props.onChangeText("owner@example.test");
      nodes
        .find((node) => node.props.label === "Password")!
        .props.onChangeText("synthetic-signin");
      nodes = render();
      const passwordField = (tree: ReturnType<typeof render>) => tree.find((node) => node.props.label === "Password")!;
      assert.equal(passwordField(nodes).props.secureTextEntry, true);
      nodes.find((node) => node.props.accessibilityLabel === "Show password")!.props.onPress();
      nodes = render();
      assert.equal(passwordField(nodes).props.secureTextEntry, false);
      assert.equal(passwordField(nodes).props.value, "synthetic-signin");
      nodes.find((node) => node.props.accessibilityLabel === "Hide password")!.props.onPress();
      nodes = render();
      assert.equal(passwordField(nodes).props.secureTextEntry, true);
      nodes
        .find((node) => node.props.testID === "auth-submit")!
        .props.onPress();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(signedIn, [
        ["owner@example.test", "synthetic-signin", undefined],
      ]);
    } else {
      nodes.find((node) => node.props.label === "Your name")!.props.onChangeText("Creator");
      nodes.find((node) => node.props.label === "Email address")!.props.onChangeText("creator@example.test");
      nodes.find((node) => node.props.label === "Password · at least 12 characters")!.props.onChangeText("synthetic-password");
      nodes = render();
      nodes.find((node) => node.props.testID === "auth-submit")!.props.onPress();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(signedIn, [
        ["creator@example.test", "synthetic-password", { name: "Creator" }],
      ]);
    }
  }
});
