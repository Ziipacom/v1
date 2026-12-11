import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as purchaseHelpers from "../src/lib/service-purchase-session.ts";
import type {
  PurchaseContext,
  PurchaseOption,
  PurchaseOutcome,
  Services,
} from "../src/lib/commerce.ts";

type Node = {
  type: unknown;
  props: {
    children?: unknown;
    title?: string;
    text?: string;
    disabled?: boolean;
    onPress?: () => void;
  };
};

const source = readFileSync(
  new URL("../src/components/store-services.tsx", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;

const product = "web_storage10";
const plan = "storage_10";
const providerPrice = "€2,49";
const gib = 1024 ** 3;
const catalog = {
  currency: "USD",
  pricing_status: "draft",
  plans: [
    {
      id: plan,
      name: "Storage 10",
      monthly_price_cents: 999,
      storage_gib: 10,
      summary: "More account storage",
    },
  ],
  features: [],
};
const context: PurchaseContext = {
  app_user_id: "ziipa_test",
  public_key: "rcb_sdk_key",
  checkout_environment: "store",
  product_plans: { [product]: plan },
};
const grant = {
  plan,
  product,
  expires_at: "2027-01-01T00:00:00Z",
  store: "rc_billing",
  sandbox: true,
};
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function walk(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(walk);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const node = value as Node;
  return [node, ...walk(node.props.children)];
}

function sameDeps(current: readonly unknown[], old?: readonly unknown[]) {
  return (
    old?.length === current.length &&
    current.every((dependency, index) => Object.is(dependency, old[index]))
  );
}

function services(
  availablePlatforms: string[],
  outcome: PurchaseOutcome,
  {
    sandbox = false,
    lab = false,
    storeKit = false,
    liveTwo = false,
    nativeIos = false,
    nativeAndroid = false,
    storeReview = false,
    purchaseFails = false,
    purchasePlanIds = undefined as Services["purchase_plan_ids"],
  } = {},
) {
  const slots: unknown[] = [];
  const callbacks = new Map<
    number,
    { fn: unknown; deps: readonly unknown[] }
  >();
  const effects = new Map<number, readonly unknown[]>();
  const queued: (() => void)[] = [];
  const requests: { path: string; body?: unknown }[] = [];
  let cursor = 0;
  let providerLoads = 0;
  let purchaseCalls = 0;
  let grants: Services["grants"] = [];
  let limit = gib;
  const openedLinks: string[] = [];
  const activePlan = sandbox || storeKit || liveTwo || storeReview ? "storage_2" : plan;
  const activeProduct = storeKit
    ? purchaseHelpers.storeKitSandboxProduct
    : sandbox
      ? "sandbox_storage_2"
      : storeReview && nativeAndroid
        ? "ziipa_storage_2_live_monthly:monthly"
      : liveTwo || storeReview
        ? "ziipa_storage_2_live_monthly"
        : product;
  const environment = storeKit
    ? "storekit_sandbox"
    : sandbox
      ? "test_store"
      : storeReview
        ? "store_review"
        : "store";
  const activeContext: PurchaseContext =
    sandbox || storeKit || liveTwo || nativeIos || nativeAndroid || storeReview
      ? {
          ...context,
          public_key:
            storeKit || nativeIos
              ? "appl_sdk_key"
              : sandbox
                ? "test_sdk_key"
                : nativeAndroid
                  ? "goog_sdk_key"
                  : "rcb_sdk_key",
          checkout_environment: environment,
          product_plans: { [activeProduct]: activePlan },
        }
      : context;
  const snapshot = (): Services => ({
    catalog:
      sandbox || storeKit || liveTwo || storeReview
        ? {
            ...catalog,
            plans: [{ ...catalog.plans[0], id: activePlan, storage_gib: 2 }],
          }
        : catalog,
    billing_enabled: true,
    available_platforms: availablePlatforms,
    ...(purchasePlanIds !== undefined
      ? { purchase_plan_ids: purchasePlanIds }
      : {}),
    checkout_environment: environment,
    grants,
    storage: { used_bytes: 0, limit_bytes: limit },
    purchase_requirements: "",
  });
  const api = async (path: string, body?: unknown) => {
    requests.push({ path, body });
    if (path === "/api/services/purchase-context") return activeContext;
    if (path === "/api/services/catalog" || path === "/api/services/refresh")
      return snapshot();
    assert.fail(`Unexpected API call ${path}`);
  };
  const option: PurchaseOption = {
    id: "storage-package",
    product: activeProduct,
    plan: activePlan,
    title: "Provider storage",
    price: providerPrice,
    purchase: async () => {
      purchaseCalls += 1;
      if (purchaseFails) throw new Error("Uncertain store result");
      return outcome;
    },
  };
  const jsx = (type: unknown, props: Node["props"]) => ({ type, props });
  const imports: Record<string, unknown> = {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    react: {
      useState(initial: unknown) {
        const slot = cursor++;
        if (!(slot in slots)) slots[slot] = initial;
        return [
          slots[slot],
          (value: unknown) => {
            slots[slot] = value;
          },
        ];
      },
      useRef(initial: unknown) {
        const slot = cursor++;
        return (slots[slot] ??= { current: initial });
      },
      useCallback(fn: unknown, deps: readonly unknown[]) {
        const slot = cursor++;
        const prior = callbacks.get(slot);
        if (prior && sameDeps(deps, prior.deps)) return prior.fn;
        callbacks.set(slot, { fn, deps });
        return fn;
      },
      useEffect(effect: () => unknown, deps: readonly unknown[]) {
        const slot = cursor++;
        if (sameDeps(deps, effects.get(slot))) return;
        effects.set(slot, deps);
        queued.push(effect);
      },
    },
    "react-native": {
      Platform: { OS: storeKit || nativeIos ? "ios" : nativeAndroid ? "android" : "web" },
      Pressable: "Pressable",
      Linking: {
        openURL: async (url: string) => {
          openedLinks.push(url);
        },
      },
      Text: "Text",
      View: "View",
    },
    "lucide-react-native": { Package: "Package", RefreshCw: "RefreshCw" },
    "./ui": { Action: "Action", IconButton: "IconButton", Notice: "Notice" },
    "../lib/config": { limitedStoreBeta: storeKit },
    "../lib/service-purchase-config": {
      serviceTestStoreEnabled: lab,
      serviceStoreKitSandboxEnabled: storeKit,
    },
    "../lib/service-purchase-session": purchaseHelpers,
    "../lib/service-purchases": {
      async serviceOptions(value: PurchaseContext) {
        assert.equal(value, activeContext);
        providerLoads += 1;
        return [option];
      },
    },
    "../provider": { useZiipa: () => ({ api }) },
    "../theme": { color: {}, styles: {} },
  };
  const exported = {} as {
    StoreServices: (props: { visible: boolean }) => unknown;
  };
  new Function("exports", "require", compiled)(exported, (name: string) => {
    assert.ok(name in imports, `Unexpected import ${name}`);
    return imports[name];
  });
  function render() {
    cursor = 0;
    const nodes = walk(exported.StoreServices({ visible: true }));
    while (queued.length) queued.shift()!();
    return nodes;
  }
  function action(names: RegExp) {
    return render().find(
      ({ type, props }) => type === "Action" && names.test(props.title ?? ""),
    );
  }
  function press(names: RegExp) {
    const button = action(names);
    assert.ok(button?.props.onPress, `Missing action ${names}`);
    assert.equal(!!button.props.disabled, false);
    button.props.onPress();
  }
  return {
    render,
    action,
    press,
    requests,
    openedLinks,
    text: () =>
      render()
        .filter((node) => node.type === "Text")
        .flatMap((node) => node.props.children)
        .filter(
          (value) => typeof value === "string" || typeof value === "number",
        )
        .join(" "),
    setVerifiedAccount(value: Services["grants"], storageLimit: number) {
      grants = value;
      limit = storageLimit;
    },
    activated: () =>
      render().some(
        ({ type, props }) =>
          type === "Notice" && /upgrade is active/i.test(props.text ?? ""),
      ),
    purchaseCalls: () => purchaseCalls,
    providerLoads: () => providerLoads,
    verifications: () =>
      requests.filter(({ path }) => path === "/api/services/refresh").length,
  };
}

test("Services loads offers only when the current platform can purchase", async () => {
  const ui = services(["ios"], "submitted");
  ui.render();
  await flush();
  assert.deepEqual(ui.requests, [
    { path: "/api/services/catalog", body: undefined },
  ]);
  assert.equal(ui.providerLoads(), 0);
  assert.equal(ui.action(/subscribe/i), undefined);
});

test("Services shows the provider price and waits for an exact verified purchase", async () => {
  const ui = services(["web"], "pending");
  ui.render();
  await flush();
  assert.equal(ui.providerLoads(), 1);
  assert.deepEqual(ui.requests[1], {
    path: "/api/services/purchase-context",
    body: { platform: "web" },
  });
  assert.ok(ui.action(/€2,49/));
  assert.equal(ui.action(/\$9\.99/), undefined);

  ui.press(/€2,49/);
  await flush();
  assert.equal(ui.purchaseCalls(), 1);
  assert.equal(ui.verifications(), 0);
  assert.ok(ui.action(/check purchase status/i));
  assert.equal(ui.activated(), false);

  ui.setVerifiedAccount([{ ...grant, product: "other_storage10" }], 10 * gib);
  ui.press(/check purchase status/i);
  await flush();
  assert.equal(ui.verifications(), 1);
  assert.ok(ui.action(/check purchase status/i));
  assert.equal(ui.activated(), false);

  ui.setVerifiedAccount([grant], gib);
  ui.press(/check purchase status/i);
  await flush();
  assert.equal(ui.verifications(), 2);
  assert.ok(ui.action(/check purchase status/i));
  assert.equal(ui.activated(), false);

  ui.setVerifiedAccount([grant], 10 * gib);
  ui.press(/check purchase status/i);
  await flush();
  assert.equal(ui.verifications(), 3);
  assert.equal(ui.action(/check purchase status/i), undefined);
  assert.equal(ui.activated(), true);
});

test("cancelling a service checkout never verifies or grants an upgrade", async () => {
  const ui = services(["web"], "cancelled");
  ui.render();
  await flush();
  ui.press(/€2,49/);
  await flush();
  assert.equal(ui.purchaseCalls(), 1);
  assert.equal(ui.verifications(), 0);
  assert.ok(ui.action(/€2,49/));
  assert.equal(ui.action(/check purchase status/i), undefined);
  assert.equal(ui.activated(), false);
});

test("opted-in Test Store checkout has no charge and requires its verified sandbox grant", async () => {
  const ui = services(["web"], "submitted", { sandbox: true, lab: true });
  ui.render();
  await flush();
  assert.ok(ui.action(/test checkout · no charge/i));
  assert.equal(ui.action(/subscribe/i), undefined);
  assert.equal(ui.providerLoads(), 1);

  ui.setVerifiedAccount(
    [
      {
        ...grant,
        product: "sandbox_storage_2",
        plan: "storage_2",
        sandbox: false,
      },
    ],
    2 * gib,
  );
  ui.press(/test checkout · no charge/i);
  await flush();
  assert.deepEqual(
    ui.requests.filter(({ path }) => path === "/api/services/purchase-context"),
    Array(2).fill({
      path: "/api/services/purchase-context",
      body: { platform: "web", allow_test_store: true },
    }),
  );
  assert.equal(ui.activated(), false);
  ui.setVerifiedAccount(
    [
      {
        ...grant,
        product: "sandbox_storage_2",
        plan: "storage_2",
        sandbox: true,
      },
    ],
    2 * gib,
  );
  ui.press(/check purchase status/i);
  await flush();
  assert.equal(ui.activated(), true);
  assert.equal(ui.action(/manage subscription/i), undefined);
});

test("Service offers fail closed when the build and catalog modes disagree", async () => {
  for (const config of [
    { sandbox: true, lab: false },
    { sandbox: false, lab: true },
  ]) {
    const ui = services(["web"], "submitted", config);
    ui.render();
    await flush();
    assert.deepEqual(ui.requests, [
      { path: "/api/services/catalog", body: undefined },
    ]);
    assert.equal(ui.providerLoads(), 0);
    assert.equal(ui.action(/subscribe|test checkout/i), undefined);
  }
});

test("the StoreKit beta activates only an exact Apple sandbox receipt and quota", async () => {
  const ui = services(["ios"], "submitted", { storeKit: true });
  ui.render();
  await flush();
  ui.press(/test checkout · no charge/i);
  await flush();
  assert.deepEqual(
    ui.requests.filter(({ path }) => path === "/api/services/purchase-context"),
    Array(2).fill({
      path: "/api/services/purchase-context",
      body: { platform: "ios", allow_storekit_sandbox: true },
    }),
  );
  const appleSandboxGrant = {
    ...grant,
    plan: "storage_2",
    product: purchaseHelpers.storeKitSandboxProduct,
    store: "app_store",
    sandbox: true,
  };
  for (const [invalid, cap] of [
    [{ ...appleSandboxGrant, sandbox: false }, 2 * gib],
    [{ ...appleSandboxGrant, store: "test_store" }, 2 * gib],
    [{ ...appleSandboxGrant, product: "another_apple_product" }, 2 * gib],
    [appleSandboxGrant, gib],
  ] as const) {
    ui.setVerifiedAccount([invalid], cap);
    ui.press(/check purchase status/i);
    await flush();
    assert.equal(ui.activated(), false);
  }
  ui.setVerifiedAccount([appleSandboxGrant], 2 * gib);
  ui.press(/check purchase status/i);
  await flush();
  assert.equal(ui.activated(), true);
  assert.equal(ui.action(/manage subscription/i), undefined);
});

test("live 2 GiB requires explicit current-platform plan readiness and a real provider price", async () => {
  for (const readiness of [
    undefined,
    {},
    { ios: ["storage_2"] },
    { web: [] },
  ]) {
    const ui = services(["web"], "submitted", {
      liveTwo: true,
      purchasePlanIds: readiness,
    });
    ui.render();
    await flush();
    assert.equal(ui.providerLoads(), 0);
    assert.equal(ui.action(/subscribe/i), undefined);
    assert.match(ui.text(), /subscriptions are currently unavailable/i);
  }
  const ui = services(["web"], "pending", {
    liveTwo: true,
    purchasePlanIds: { web: ["storage_2"] },
  });
  ui.render();
  await flush();
  assert.equal(ui.providerLoads(), 1);
  assert.ok(ui.action(/€2,49/));
  assert.equal(ui.action(/test checkout|free|\$0/i), undefined);
  assert.match(ui.text(), /2\s+GiB total storage/);
  ui.press(/€2,49/);
  await flush();
  const exact = {
    ...grant,
    plan: "storage_2",
    product: "ziipa_storage_2_live_monthly",
    sandbox: false,
  };
  ui.setVerifiedAccount([{ ...exact, sandbox: true }], 2 * gib);
  ui.press(/check purchase status/i);
  await flush();
  assert.equal(ui.activated(), false);
  ui.setVerifiedAccount([exact], 2 * gib);
  ui.press(/check purchase status/i);
  await flush();
  assert.equal(ui.activated(), true);
  assert.match(ui.text(), /Billed through Ziipa web/);
  assert.doesNotMatch(ui.text(), /Sandbox subscription/);
  assert.ok(ui.action(/manage subscription/i));
});

test("live Apple 2 GiB grants remain manageable without being labeled sandbox", async () => {
  const ui = services(["ios"], "submitted", {
    liveTwo: true,
    nativeIos: true,
    purchasePlanIds: { ios: ["storage_2"] },
  });
  ui.setVerifiedAccount(
    [
      {
        ...grant,
        plan: "storage_2",
        product: "ziipa_storage_2_live_monthly",
        store: "app_store",
        sandbox: false,
      },
    ],
    2 * gib,
  );
  ui.render();
  await flush();
  assert.match(ui.text(), /Active subscriptions/);
  assert.match(ui.text(), /Billed through Apple/);
  assert.doesNotMatch(ui.text(), /Sandbox subscription/);
  assert.ok(ui.action(/manage subscription/i));
  assert.equal(ui.action(/subscribe ·/i), undefined);
  assert.deepEqual(ui.openedLinks, []);
});

test("native store reviewers reconcile the exact sandbox receipt and get the upgraded quota", async () => {
  for (const [platform, store, product] of [
    ["ios", "app_store", "ziipa_storage_2_live_monthly"],
    ["android", "play_store", "ziipa_storage_2_live_monthly:monthly"],
  ] as const) {
    const ui = services([platform], "submitted", {
      storeReview: true,
      nativeIos: platform === "ios",
      nativeAndroid: platform === "android",
      purchasePlanIds: { [platform]: ["storage_2"] },
    });
    ui.render();
    await flush();
    ui.press(/€2,49/);
    await flush();
    assert.deepEqual(
      ui.requests.filter(({ path }) => path === "/api/services/purchase-context"),
      Array(2).fill({ path: "/api/services/purchase-context", body: { platform } }),
    );
    const exact = { ...grant, plan: "storage_2", product, sandbox: true, store };
    for (const [value, quota] of [
      [{ ...exact, product: "different_product" }, 2 * gib],
      [{ ...exact, store: "rc_billing" }, 2 * gib],
      [{ ...exact, sandbox: false }, 2 * gib],
      [exact, gib],
    ] as const) {
      ui.setVerifiedAccount([value], quota);
      ui.press(/check purchase status/i);
      await flush();
      assert.equal(ui.activated(), false);
    }
    ui.setVerifiedAccount([exact], 2 * gib);
    ui.press(/check purchase status/i);
    await flush();
    assert.equal(ui.activated(), true);
    assert.equal(ui.action(/manage subscription/i), undefined);
  }
});

test("web does not open native store reviewer checkout", async () => {
  const ui = services(["web"], "submitted", {
    storeReview: true,
    purchasePlanIds: { web: ["storage_2"] },
  });
  ui.render();
  await flush();
  assert.equal(ui.providerLoads(), 0);
  assert.equal(ui.action(/subscribe/i), undefined);
});

test("explicit server no-sale readiness suppresses even a legacy mapped offer", async () => {
  const ui = services(["web"], "submitted", { purchasePlanIds: { web: [] } });
  ui.render();
  await flush();
  assert.equal(ui.providerLoads(), 0);
  assert.equal(ui.action(/subscribe/i), undefined);
});

test("uncertain checkout keeps status reconciliation available instead of selling again", async () => {
  const ui = services(["web"], "submitted", { purchaseFails: true });
  ui.render();
  await flush();
  ui.press(/€2,49/);
  await flush();
  assert.equal(ui.purchaseCalls(), 1);
  assert.ok(ui.action(/check purchase status/i));
  assert.equal(ui.action(/subscribe/i), undefined);
});
