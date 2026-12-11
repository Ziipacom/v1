import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as helpers from "../src/lib/service-purchase-session.ts";
import * as betaPolicy from "../src/lib/internal-beta-policy.ts";
import type { PurchaseContext } from "../src/lib/commerce.ts";

type Adapter = typeof import("../src/lib/service-purchases.ts");

function loadAdapter(file: string, modules: Record<string, unknown>): Adapter {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {};
  new Function("exports", "require", outputText)(exports, (name: string) =>
    name === "./service-purchase-session" ? helpers : modules[name],
  );
  return exports as Adapter;
}

const context: PurchaseContext = {
  app_user_id: "one",
  public_key: "goog_example",
  checkout_environment: "store",
  product_plans: {
    "storage:monthly": "storage_10",
    "storage:yearly": "storage_10",
    "storage:prepaid": "storage_10",
  },
};
const testContext: PurchaseContext = {
  app_user_id: "one",
  public_key: "test_example",
  checkout_environment: "test_store",
  product_plans: { ...context.product_plans, "storage:monthly": "storage_2" },
};

test("the native reviewer context cannot be used by web or a sandbox-only build", () => {
  const review: PurchaseContext = {
    ...context,
    checkout_environment: "store_review",
    product_plans: { "storage:monthly": "storage_2" },
  };
  assert.doesNotThrow(() => helpers.requireServiceCheckout(review, false, "android"));
  assert.throws(() =>
    helpers.requireServiceCheckout({ ...review, public_key: "rcb_example" }, false, "web"),
  );
  assert.throws(() => helpers.requireServiceCheckout(review, true, "android"));
  assert.throws(() =>
    helpers.requireServiceCheckout({ ...review, public_key: "appl_example" }, false, "ios", true),
  );
  assert.throws(() =>
    helpers.requireServiceCheckout(
      { ...review, checkout_environment: "store", public_key: "rcb_sb_example" },
      false,
      "web",
    ),
  );
});

const nativeCodes = {
  PURCHASE_CANCELLED_ERROR: "1",
  PRODUCT_ALREADY_PURCHASED_ERROR: "6",
  PAYMENT_PENDING_ERROR: "20",
};
const productTypes = {
  AUTO_RENEWABLE_SUBSCRIPTION: "AUTO_RENEWABLE_SUBSCRIPTION",
  UNKNOWN: "UNKNOWN",
};

function native(
  limitedStoreBeta = false,
  platform: "ios" | "android" = "android",
  serviceTestStoreEnabled = false,
  serviceStoreKitSandboxEnabled = false,
) {
  let user: string | null = null;
  const calls: string[] = [];
  const configuredKeys: string[] = [];
  let buy = async () => {};
  const monthly = {
    identifier: "storage:monthly",
    title: "Storage",
    price: 2,
    priceString: platform === "ios" ? "€2" : "€0",
    subscriptionPeriod: "P1M",
    productType: productTypes.AUTO_RENEWABLE_SUBSCRIPTION,
    defaultOption: {
      isPrepaid: false,
      fullPricePhase: {
        billingPeriod: { iso8601: "P1M" },
        recurrenceMode: 1,
        price: { amountMicros: 2_000_000, formatted: "€2" },
      },
    },
  };
  const products = [
    platform === "ios" ? { ...monthly, defaultOption: null } : monthly,
    {
      ...monthly,
      identifier: helpers.storeKitSandboxProduct,
      defaultOption: null,
      priceString: "€2",
    },
    {
      ...monthly,
      identifier: "storage:yearly",
      defaultOption: null,
      subscriptionPeriod: "P1Y",
    },
    {
      ...monthly,
      identifier: "storage:prepaid",
      defaultOption: { ...monthly.defaultOption, isPrepaid: true },
    },
    { ...monthly, identifier: "unmapped" },
  ];
  const sdk = {
    isConfigured: async () => user !== null,
    configure: ({
      appUserID,
      apiKey,
    }: {
      appUserID: string;
      apiKey: string;
    }) => {
      user = appUserID;
      configuredKeys.push(apiKey);
    },
    getAppUserID: async () => user,
    logIn: async (id: string) => {
      user = id;
    },
    isAnonymous: async () => user === "anonymous",
    logOut: async () => {
      calls.push("logout");
      user = "anonymous";
    },
    restorePurchases: async () => {
      calls.push(`restore:${user}`);
    },
    getCustomerInfo: async () => {
      calls.push(`info:${user}`);
    },
    getOfferings: async () => ({
      current: {
        availablePackages: products.map((product) => ({
          identifier: product.identifier,
          product,
        })),
      },
    }),
    purchasePackage: async () => {
      calls.push(`purchase:${user}`);
      await buy();
    },
  };
  return {
    adapter: loadAdapter("../src/lib/service-purchases.ts", {
      "react-native": { Platform: { OS: platform } },
      "react-native-purchases": {
        __esModule: true,
        default: sdk,
        PURCHASES_ERROR_CODE: nativeCodes,
        PRODUCT_TYPE: productTypes,
        RECURRENCE_MODE: { INFINITE_RECURRING: 1 },
      },
      "./config": { limitedStoreBeta },
      "./service-purchase-config": {
        serviceTestStoreEnabled,
        serviceStoreKitSandboxEnabled,
      },
    }),
    calls,
    configuredKeys,
    setBuy(fn: () => Promise<void>) {
      buy = fn;
    },
  };
}

test("native only offers mapped monthly subscriptions at the full localized recurring price", async () => {
  const { adapter, setBuy, calls } = native();
  const [option, ...other] = await adapter.serviceOptions(context);
  assert.deepEqual(other, []);
  assert.equal(option.product, "storage:monthly");
  assert.equal(option.price, "€2");
  setBuy(async () => {
    throw { code: nativeCodes.PURCHASE_CANCELLED_ERROR };
  });
  assert.equal(await option.purchase(), "cancelled");
  setBuy(async () => {
    throw { code: nativeCodes.PAYMENT_PENDING_ERROR };
  });
  assert.equal(await option.purchase(), "pending");
  await adapter.restoreServices(context);
  assert.deepEqual(calls, ["purchase:one", "purchase:one", "restore:one"]);
  assert.equal(
    await adapter.serviceManagementUrl(context),
    "https://play.google.com/store/account/subscriptions",
  );
});

test("native logout invalidates a queued purchase before the next account is identified", async () => {
  const { adapter, setBuy, calls } = native();
  const firstStarted = Promise.withResolvers<void>();
  const firstFinished = Promise.withResolvers<void>();
  setBuy(() => {
    firstStarted.resolve();
    return firstFinished.promise;
  });
  const [option] = await adapter.serviceOptions(context);
  const inFlight = option.purchase();
  await firstStarted.promise;
  const queued = assert.rejects(option.purchase(), /Account changed/);
  const cleared = adapter.clearPurchaseIdentity();
  const signedIn = adapter.serviceOptions({ ...context, app_user_id: "two" });
  assert.deepEqual(calls, ["purchase:one"]);
  firstFinished.resolve();
  assert.equal(await inFlight, "submitted");
  await queued;
  await cleared;
  const [next] = await signedIn;
  assert.equal(await next.purchase(), "submitted");
  assert.deepEqual(calls, ["purchase:one", "logout", "purchase:two"]);
});

test("the limited native beta keeps purchase and restore paths disabled", async () => {
  const { adapter, calls } = native(true);
  await assert.rejects(
    adapter.serviceOptions(context),
    /Purchases are unavailable/,
  );
  await assert.rejects(
    adapter.restoreServices(context),
    /Purchases are unavailable/,
  );
  assert.deepEqual(calls, []);
});

test("iOS uses StoreKit pricing and its own subscription management page", async () => {
  const { adapter, calls } = native(false, "ios");
  const appleContext = { ...context, public_key: "appl_example" };
  const [option, ...other] = await adapter.serviceOptions(appleContext);
  assert.deepEqual(other, []);
  assert.equal(option.price, "€2");
  assert.equal(await option.purchase(), "submitted");
  assert.deepEqual(calls, ["purchase:one"]);
  assert.equal(
    await adapter.serviceManagementUrl(appleContext),
    "https://apps.apple.com/account/subscriptions",
  );
});

test("native never falls back between Test Store and real billing", async () => {
  const regular = native();
  await assert.rejects(
    regular.adapter.serviceOptions(testContext),
    /unavailable/,
  );
  await assert.rejects(
    regular.adapter.restoreServices(testContext),
    /unavailable/,
  );
  assert.deepEqual(regular.configuredKeys, []);

  for (const platform of ["ios", "android"] as const) {
    const { adapter, calls, configuredKeys } = native(false, platform, true);
    const live = {
      ...context,
      public_key: platform === "ios" ? "appl_example" : "goog_example",
    };
    await assert.rejects(adapter.serviceOptions(live), /unavailable/);
    await assert.rejects(
      adapter.serviceOptions({ ...testContext, public_key: live.public_key }),
      /unavailable/,
    );
    assert.deepEqual(configuredKeys, []);
    const [only, ...others] = await adapter.serviceOptions(testContext);
    assert.equal(only.plan, "storage_2");
    assert.deepEqual(others, []);
    assert.equal(await only.purchase(), "submitted");
    await adapter.restoreServices(testContext);
    assert.equal(await adapter.serviceManagementUrl(testContext), null);
    assert.deepEqual(configuredKeys, ["test_example"]);
    assert.deepEqual(calls, ["purchase:one", "info:one"]);
  }
});

test("Test Store build opt-in excludes production origins, portal mode and production variants", () => {
  const preview = {
    enabled: true,
    preview: true,
    portal: false,
    apiOrigin: "https://ziipa-sandbox.example",
    canonicalApiOrigin: "https://ziipa-prod.example",
  };
  assert.equal(helpers.serviceTestStoreAllowed(preview), true);
  for (const origin of [
    "https://ziipa.com",
    "https://api.ziipa.com.",
    "https://ziipa-api.onrender.com",
    "https://ziipa-prod.example:8443",
    "",
  ]) {
    assert.equal(
      helpers.serviceTestStoreAllowed({ ...preview, apiOrigin: origin }),
      false,
    );
  }
  for (const settings of [
    { enabled: false },
    { preview: false },
    { portal: true },
  ]) {
    assert.equal(
      helpers.serviceTestStoreAllowed({ ...preview, ...settings }),
      false,
    );
  }
});

test("native Test Store requires a debug bundle and the real native SDK", () => {
  const source = readFileSync(
    new URL("../src/lib/service-purchase-config.ts", import.meta.url),
    "utf8",
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const evaluate = (
    platform: "ios" | "android" | "web",
    development: boolean,
    native: boolean,
    limitedStoreBeta = false,
    storeKit = false,
    apiOrigin = "https://billing-qa.example",
  ) => {
    const sandboxOrigin = "https://billing-qa.example";
    const exported = {} as {
      serviceTestStoreEnabled: boolean;
      serviceStoreKitSandboxEnabled: boolean;
    };
    const imports: Record<string, unknown> = {
      "expo-constants": {
        __esModule: true,
        default: {
          expoConfig: {
            extra: storeKit
              ? {
                  variant: "production",
                  buildScope: betaPolicy.storeKitSandboxBetaScope,
                  storeKitSandboxApiOrigin: sandboxOrigin,
                }
              : { variant: "preview" },
          },
        },
      },
      "react-native": {
        Platform: { OS: platform },
        NativeModules: native ? { RNPurchases: {} } : {},
      },
      "./config": {
        limitedStoreBeta,
        portalMode: false,
        apiOrigin,
        canonicalApiOrigin: "https://api.ziipa.com",
      },
      "./service-purchase-session": helpers,
      "./internal-beta-policy": betaPolicy,
    };
    new Function("exports", "require", "__DEV__", "process", outputText)(
      exported,
      (name: string) => imports[name],
      development,
      {
        env: storeKit
          ? {
              EXPO_PUBLIC_BILLING_TEST_STORE: "false",
              EXPO_PUBLIC_BUILD_SCOPE: betaPolicy.storeKitSandboxBetaScope,
              EXPO_PUBLIC_STOREKIT_SANDBOX_API_ORIGIN: sandboxOrigin,
            }
          : { EXPO_PUBLIC_BILLING_TEST_STORE: "true" },
      },
    );
    return exported;
  };

  for (const platform of ["ios", "android"] as const) {
    assert.equal(evaluate(platform, true, true).serviceTestStoreEnabled, true);
    assert.equal(
      evaluate(platform, false, true).serviceTestStoreEnabled,
      false,
    );
    assert.equal(
      evaluate(platform, true, false).serviceTestStoreEnabled,
      false,
    );
    assert.equal(
      evaluate(platform, true, true, true).serviceTestStoreEnabled,
      false,
    );
  }
  assert.equal(evaluate("web", false, false).serviceTestStoreEnabled, true);
  assert.equal(
    evaluate("ios", false, true, true, true).serviceStoreKitSandboxEnabled,
    true,
  );
  assert.equal(
    evaluate("ios", true, true, true, true).serviceStoreKitSandboxEnabled,
    false,
  );
  assert.equal(
    evaluate("ios", false, false, true, true).serviceStoreKitSandboxEnabled,
    false,
  );
  assert.equal(
    evaluate("android", false, true, true, true).serviceStoreKitSandboxEnabled,
    false,
  );
  assert.equal(
    evaluate("ios", false, true, true, true, "https://api.ziipa.com")
      .serviceStoreKitSandboxEnabled,
    false,
  );
});

test("the restricted iOS SDK adapter accepts only the Apple sandbox product", async () => {
  const sandboxContext: PurchaseContext = {
    app_user_id: "one",
    public_key: "appl_sandbox",
    checkout_environment: "storekit_sandbox",
    product_plans: {
      [helpers.storeKitSandboxProduct]: "storage_2",
      "storage:monthly": "storage_2",
    },
  };
  const ordinaryBeta = native(true, "ios");
  await assert.rejects(
    ordinaryBeta.adapter.serviceOptions(sandboxContext),
    /unavailable/,
  );
  assert.deepEqual(ordinaryBeta.configuredKeys, []);

  const { adapter, calls, configuredKeys } = native(true, "ios", false, true);
  await assert.rejects(adapter.serviceOptions(testContext), /unavailable/);
  await assert.rejects(
    adapter.serviceOptions({ ...sandboxContext, public_key: "test_sandbox" }),
    /unavailable/,
  );
  await assert.rejects(
    adapter.serviceOptions({
      ...sandboxContext,
      checkout_environment: "store",
    }),
    /unavailable/,
  );
  assert.deepEqual(configuredKeys, []);
  const [only, ...others] = await adapter.serviceOptions(sandboxContext);
  assert.deepEqual(others, []);
  assert.equal(only.product, helpers.storeKitSandboxProduct);
  assert.equal(only.plan, "storage_2");
  assert.equal(await only.purchase(), "submitted");
  await adapter.restoreServices(sandboxContext);
  assert.equal(await adapter.serviceManagementUrl(sandboxContext), null);
  assert.deepEqual(configuredKeys, ["appl_sandbox"]);
  assert.deepEqual(calls, ["purchase:one", "restore:one"]);
});

function web(serviceTestStoreEnabled = false) {
  let user = "";
  const configuredKeys: string[] = [];
  let checkoutCount = 0;
  let purchaseError: number | null = 1;
  let managementURL = "https://billing.revenuecat.com/app/sub?token=sample";
  class WebPurchaseError extends Error {
    readonly errorCode: number;
    constructor(errorCode: number) {
      super("Synthetic provider error");
      this.errorCode = errorCode;
    }
  }
  const product = {
    identifier: "storage:monthly",
    title: "Storage",
    productType: "subscription",
    defaultSubscriptionOption: {},
    normalPeriodDuration: "P1M",
    price: { amountMicros: 2_000_000, formattedPrice: "€2" },
  };
  const client = {
    getAppUserId: () => user,
    changeUser: async (id: string) => {
      user = id;
    },
    getCustomerInfo: async () => ({ managementURL }),
    getOfferings: async () => ({
      current: {
        availablePackages: [
          { identifier: "storage", product },
          {
            identifier: "yearly",
            product: {
              ...product,
              identifier: "storage:yearly",
              normalPeriodDuration: "P1Y",
            },
          },
        ],
      },
    }),
    purchase: async () => {
      checkoutCount++;
      if (purchaseError !== null) throw new WebPurchaseError(purchaseError);
    },
    close: () => {
      user = "";
    },
  };
  const adapter = loadAdapter("../src/lib/service-purchases.web.ts", {
    "./service-purchase-config": { serviceTestStoreEnabled },
    "@revenuecat/purchases-js": {
      Purchases: {
        configure({
          appUserId,
          apiKey,
        }: {
          appUserId: string;
          apiKey: string;
        }) {
          user = appUserId;
          configuredKeys.push(apiKey);
          return client;
        },
      },
      PurchasesError: WebPurchaseError,
      ErrorCode: {
        UserCancelledError: 1,
        PaymentPendingError: 20,
        ProductAlreadyPurchasedError: 6,
      },
      ProductType: { Subscription: "subscription" },
    },
  });
  return {
    adapter,
    configuredKeys,
    getCheckoutCount: () => checkoutCount,
    setManagementUrl: (url: string) => {
      managementURL = url;
    },
    setPurchaseError: (code: number | null) => {
      purchaseError = code;
    },
  };
}

const webContext = { ...context, public_key: "rcb_example" };
test("web charges from the current SDK identity and only opens a recognized management URL", async () => {
  const { adapter, configuredKeys, setManagementUrl, getCheckoutCount } = web();
  await assert.rejects(adapter.serviceOptions(testContext), /unavailable/);
  assert.deepEqual(configuredKeys, []);
  const [first, ...other] = await adapter.serviceOptions(webContext);
  assert.deepEqual(other, []);
  assert.equal(first.product, "storage:monthly");
  assert.equal(await first.purchase(), "cancelled");
  assert.equal(
    await adapter.serviceManagementUrl(webContext),
    "https://billing.revenuecat.com/app/sub?token=sample",
  );
  setManagementUrl("https://billing.revenuecat.com.example.invalid/portal");
  assert.equal(await adapter.serviceManagementUrl(webContext), null);
  const secondContext = { ...webContext, app_user_id: "two" };
  const [second] = await adapter.serviceOptions(secondContext);
  await assert.rejects(first.purchase(), /Account changed/);
  await adapter.clearPurchaseIdentity();
  await assert.rejects(second.purchase(), /Account changed/);
  assert.equal(getCheckoutCount(), 1);
});

test("web Test Store loads only sandbox storage and handles genuine SDK outcomes", async () => {
  const { adapter, configuredKeys, getCheckoutCount, setPurchaseError } =
    web(true);
  await assert.rejects(adapter.serviceOptions(webContext), /unavailable/);
  await assert.rejects(
    adapter.serviceOptions({
      ...testContext,
      public_key: webContext.public_key,
    }),
    /unavailable/,
  );
  assert.deepEqual(configuredKeys, []);
  const [only, ...others] = await adapter.serviceOptions(testContext);
  assert.equal(only.plan, "storage_2");
  assert.deepEqual(others, []);
  assert.equal(await only.purchase(), "cancelled");
  setPurchaseError(42);
  await assert.rejects(only.purchase(), /couldn’t be confirmed/);
  setPurchaseError(null);
  assert.equal(await only.purchase(), "submitted");
  assert.equal(await adapter.serviceManagementUrl(testContext), null);
  assert.deepEqual(configuredKeys, ["test_example"]);
  assert.equal(getCheckoutCount(), 3);
});

test("native real store accepts a separately mapped monthly 2 GiB SKU and rejects reserved sandbox SKUs", async () => {
  const { adapter } = native();
  const [option, ...others] = await adapter.serviceOptions({
    ...context,
    product_plans: { "storage:monthly": "storage_2" },
  });
  assert.equal(option.plan, "storage_2");
  assert.equal(option.price, "€2");
  assert.deepEqual(others, []);
  assert.deepEqual(
    await adapter.serviceOptions({
      ...context,
      product_plans: { [helpers.storeKitSandboxProduct]: "storage_2" },
    }),
    [],
  );
});

test("web real store accepts mapped monthly 2 GiB only at the SDK localized price", async () => {
  const { adapter, setPurchaseError } = web();
  const [option, ...others] = await adapter.serviceOptions({
    ...webContext,
    product_plans: { "storage:monthly": "storage_2" },
  });
  assert.equal(option.plan, "storage_2");
  assert.equal(option.price, "€2");
  assert.deepEqual(others, []);
  setPurchaseError(null);
  assert.equal(await option.purchase(), "submitted");
});
