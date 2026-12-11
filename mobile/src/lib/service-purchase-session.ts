import type {
  CheckoutEnvironment,
  PurchaseContext,
  Services,
} from "./commerce";

export const testStoragePlan = "storage_2";
export const storeKitSandboxProduct = "ziipa_storage_2_sandbox_monthly";

export function serviceTestStoreAllowed({
  enabled,
  preview,
  portal,
  apiOrigin,
  canonicalApiOrigin,
}: {
  enabled: boolean;
  preview: boolean;
  portal: boolean;
  apiOrigin: string;
  canonicalApiOrigin: string;
}) {
  if (!enabled || !preview || portal) return false;
  try {
    const origin = new URL(apiOrigin);
    const hostname = origin.hostname.replace(/\.$/, "");
    const canonicalHostname = new URL(canonicalApiOrigin).hostname.replace(
      /\.$/,
      "",
    );
    return (
      !!hostname &&
      (origin.protocol === "http:" || origin.protocol === "https:") &&
      hostname !== canonicalHostname &&
      hostname !== "ziipa-api.onrender.com" &&
      !/(^|\.)ziipa\.com$/i.test(hostname)
    );
  } catch {
    return false;
  }
}

export function serviceCheckoutEnvironment(
  allowTestStore: boolean,
  allowStoreKitSandbox = false,
): CheckoutEnvironment {
  if (allowStoreKitSandbox) return "storekit_sandbox";
  return allowTestStore ? "test_store" : "store";
}

export function matchesServiceCheckoutEnvironment(
  actual: CheckoutEnvironment | null | undefined,
  expected: CheckoutEnvironment,
  platform: string | null,
) {
  return (
    actual === expected ||
    (expected === "store" &&
      actual === "store_review" &&
      (platform === "ios" || platform === "android"))
  );
}

export function requireServiceCheckout(
  context: PurchaseContext,
  allowTestStore: boolean,
  platform: string,
  allowStoreKitSandbox = false,
) {
  const livePrefix = {
    ios: "appl_",
    android: "goog_",
    web: "rcb_",
  } as const;
  const prefix =
    allowTestStore && !allowStoreKitSandbox
      ? "test_"
      : livePrefix[platform as keyof typeof livePrefix];
  if (
    !matchesServiceCheckoutEnvironment(
      context.checkout_environment,
      serviceCheckoutEnvironment(allowTestStore, allowStoreKitSandbox),
      platform,
    ) ||
    (allowStoreKitSandbox && platform !== "ios") ||
    !prefix ||
    typeof context.public_key !== "string" ||
    !context.public_key.startsWith(prefix) ||
    context.public_key.length <= prefix.length ||
    context.public_key.trim() !== context.public_key ||
    (!allowTestStore && platform === "web" && context.public_key.startsWith("rcb_sb_"))
  )
    throw new Error("Purchases are unavailable right now.");
}

/** Keep the SDK's singleton identity fixed until the provider checkout returns. */
export function createServicePurchaseSession() {
  let generation = 0;
  let queue = Promise.resolve();

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const operation = queue.then(task);
    queue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  return {
    bind() {
      const started = generation;
      function requireCurrent() {
        if (started !== generation)
          throw new Error("Account changed. Reload Services.");
      }
      return <T>(task: (check: () => void) => Promise<T>) =>
        serialize(async () => {
          requireCurrent();
          return task(requireCurrent);
        });
    },
    clear(task: () => Promise<void>) {
      generation++;
      return serialize(task);
    },
  };
}

export function paidServicePlan(
  plans: Record<string, string>,
  product: string,
  environment: CheckoutEnvironment,
) {
  if (!Object.hasOwn(plans, product)) return null;
  const plan = plans[product];
  if (environment === "storekit_sandbox")
    return product === storeKitSandboxProduct && plan === testStoragePlan
      ? plan
      : null;
  if (environment === "test_store")
    return plan === testStoragePlan ? plan : null;
  if (environment === "store_review" && plan !== testStoragePlan) return null;
  // Production storage uses a separately reviewed SKU, never a sandbox SKU.
  if (
    product === storeKitSandboxProduct ||
    product === "ziipa_storage_2_monthly"
  )
    return null;
  return plan && plan !== "free" ? plan : null;
}

/** New live storage requires explicit server readiness; old clients retain 10/50 GiB. */
export function servicePlanAvailable(
  account: Pick<Services, "purchase_plan_ids" | "checkout_environment">,
  platform: string | null,
  plan: string,
) {
  if (
    !platform ||
    !["ios", "android", "web"].includes(platform) ||
    ![testStoragePlan, "storage_10", "storage_50"].includes(plan)
  )
    return false;
  if (
    account.checkout_environment === "store_review" &&
    (platform === "web" || plan !== testStoragePlan)
  )
    return false;
  if (account.purchase_plan_ids !== undefined) {
    const plans =
      account.purchase_plan_ids?.[platform as "ios" | "android" | "web"];
    return Array.isArray(plans) && plans.includes(plan);
  }
  if (account.checkout_environment === "store_review") return false;
  return account.checkout_environment === "test_store" ||
    account.checkout_environment === "storekit_sandbox"
    ? plan === testStoragePlan
    : plan !== testStoragePlan;
}

export function safeWebSubscriptionUrl(value: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port)
      return null;

    const allowed =
      (url.hostname === "api.revenuecat.com" &&
        /^\/rcbilling\/v1\/customerportal\/[A-Za-z0-9_-]+\/portal\/?$/.test(
          url.pathname,
        )) ||
      (url.hostname === "billing.revenuecat.com" && url.pathname !== "/") ||
      (url.hostname === "billing.stripe.com" &&
        url.pathname.startsWith("/p/")) ||
      (url.hostname === "apps.apple.com" &&
        url.pathname === "/account/subscriptions") ||
      (url.hostname === "play.google.com" &&
        url.pathname === "/store/account/subscriptions");
    return allowed ? url.href : null;
  } catch {
    return null;
  }
}
