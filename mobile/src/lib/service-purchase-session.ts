import type { CheckoutEnvironment, PurchaseContext } from "./commerce";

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
    context.checkout_environment !==
      serviceCheckoutEnvironment(allowTestStore, allowStoreKitSandbox) ||
    (allowStoreKitSandbox && platform !== "ios") ||
    !prefix ||
    typeof context.public_key !== "string" ||
    !context.public_key.startsWith(prefix) ||
    context.public_key.length <= prefix.length ||
    context.public_key.trim() !== context.public_key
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
  return plan && plan !== "free" && plan !== testStoragePlan ? plan : null;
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
