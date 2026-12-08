import {
  ErrorCode,
  ProductType,
  Purchases,
  PurchasesError,
} from "@revenuecat/purchases-js";
import { serviceTestStoreEnabled } from "./service-purchase-config";
import type {
  PurchaseContext,
  PurchaseOption,
  PurchaseOutcome,
} from "./commerce";
import {
  createServicePurchaseSession,
  paidServicePlan,
  requireServiceCheckout,
  safeWebSubscriptionUrl,
} from "./service-purchase-session";

const session = createServicePurchaseSession();
let instance: Purchases | null = null;
let configuredKey: string | undefined;

function closeIdentity() {
  const previous = instance;
  instance = null;
  configuredKey = undefined;
  previous?.close();
}

async function identify(context: PurchaseContext, check: () => void) {
  requireServiceCheckout(context, serviceTestStoreEnabled, "web");
  check();
  if (!instance || configuredKey !== context.public_key) {
    closeIdentity();
    instance = Purchases.configure({
      apiKey: context.public_key,
      appUserId: context.app_user_id,
    });
    configuredKey = context.public_key;
  } else if (instance.getAppUserId() !== context.app_user_id) {
    await instance.changeUser(context.app_user_id);
  }
  check();
  if (instance.getAppUserId() !== context.app_user_id)
    throw new Error("Account changed. Reload Services.");
  return instance;
}

async function submit(
  purchase: () => Promise<unknown>,
): Promise<PurchaseOutcome> {
  try {
    await purchase();
    return "submitted";
  } catch (cause) {
    const code = cause instanceof PurchasesError ? cause.errorCode : undefined;
    if (code === ErrorCode.UserCancelledError) return "cancelled";
    if (
      code === ErrorCode.PaymentPendingError ||
      code === ErrorCode.ProductAlreadyPurchasedError
    )
      return "pending";
    throw new Error(
      "Checkout couldn’t be confirmed. Check your purchases before trying again.",
    );
  }
}

export async function serviceOptions(
  context: PurchaseContext,
): Promise<PurchaseOption[]> {
  const run = session.bind();
  return run(async (check) => {
    const client = await identify(context, check);
    const offerings = await client.getOfferings();
    check();
    return (offerings.current?.availablePackages || []).flatMap((pkg) => {
      const product = pkg.product.identifier;
      const plan = paidServicePlan(
        context.product_plans,
        product,
        context.checkout_environment,
      );
      const price = pkg.product.price;
      if (
        !plan ||
        pkg.product.productType !== ProductType.Subscription ||
        !pkg.product.defaultSubscriptionOption ||
        pkg.product.normalPeriodDuration !== "P1M" ||
        !price ||
        !(price.amountMicros > 0) ||
        !price.formattedPrice.trim()
      )
        return [];
      return [
        {
          id: pkg.identifier,
          product,
          plan,
          title: pkg.product.title,
          price: price.formattedPrice,
          purchase: () =>
            run(async () => {
              if (
                instance !== client ||
                configuredKey !== context.public_key ||
                client.getAppUserId() !== context.app_user_id
              )
                throw new Error("Account changed. Reload Services.");
              return submit(() => client.purchase({ rcPackage: pkg }));
            }),
        },
      ];
    });
  });
}

export async function restoreServices(context: PurchaseContext) {
  return session.bind()(async (check) => {
    const client = await identify(context, check);
    await client.getCustomerInfo();
    check();
  });
}

export async function serviceManagementUrl(context: PurchaseContext) {
  return session.bind()(async (check) => {
    const client = await identify(context, check);
    const customer = await client.getCustomerInfo();
    check();
    if (context.checkout_environment === "test_store") return null;
    return safeWebSubscriptionUrl(customer.managementURL);
  });
}

export async function clearPurchaseIdentity() {
  return session.clear(async () => closeIdentity());
}
