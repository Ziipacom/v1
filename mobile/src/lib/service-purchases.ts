import { Platform } from "react-native";
import Purchases, {
  PRODUCT_TYPE,
  PURCHASES_ERROR_CODE,
  RECURRENCE_MODE,
  type PurchasesStoreProduct,
} from "react-native-purchases";
import { fullInternalTestFlight, limitedStoreBeta } from "./config";
import {
  serviceStoreKitSandboxEnabled,
  serviceTestStoreEnabled,
} from "./service-purchase-config";
import type {
  PurchaseContext,
  PurchaseOption,
  PurchaseOutcome,
} from "./commerce";
import {
  createServicePurchaseSession,
  paidServicePlan,
  requireServiceCheckout,
} from "./service-purchase-session";

const session = createServicePurchaseSession();
let configuredKey: string | undefined;

function requirePurchaseAccess(context: PurchaseContext) {
  if (fullInternalTestFlight || (limitedStoreBeta && !serviceStoreKitSandboxEnabled))
    throw new Error("Purchases are unavailable right now.");
  requireServiceCheckout(
    context,
    serviceTestStoreEnabled,
    Platform.OS,
    serviceStoreKitSandboxEnabled,
  );
}

async function requireIdentity(context: PurchaseContext, check: () => void) {
  const user = await Purchases.getAppUserID();
  check();
  if (user !== context.app_user_id || configuredKey !== context.public_key)
    throw new Error("Account changed. Reload Services.");
}

async function identify(context: PurchaseContext, check: () => void) {
  requirePurchaseAccess(context);
  const configured = await Purchases.isConfigured();
  check();
  if (!configured) {
    Purchases.configure({
      apiKey: context.public_key,
      appUserID: context.app_user_id,
    });
    configuredKey = context.public_key;
  } else {
    if (configuredKey !== context.public_key)
      throw new Error("Restart Ziipa to reconnect to your store.");
    const user = await Purchases.getAppUserID();
    check();
    if (user !== context.app_user_id)
      await Purchases.logIn(context.app_user_id);
    configuredKey = context.public_key;
  }
  await requireIdentity(context, check);
}

function monthlyPrice(product: PurchasesStoreProduct): string | null {
  const option = product.defaultOption;
  if (
    product.productType !== PRODUCT_TYPE.AUTO_RENEWABLE_SUBSCRIPTION &&
    product.productType !== PRODUCT_TYPE.UNKNOWN
  )
    return null;
  if (product.installmentsInfo || option?.installmentsInfo || option?.isPrepaid)
    return null;
  if (option) {
    const phase = option.fullPricePhase;
    return phase?.billingPeriod.iso8601 === "P1M" &&
      phase.recurrenceMode === RECURRENCE_MODE.INFINITE_RECURRING &&
      phase.price.amountMicros > 0 &&
      phase.price.formatted.trim()
      ? phase.price.formatted
      : null;
  }
  return product.subscriptionPeriod === "P1M" &&
    product.price > 0 &&
    product.priceString.trim()
    ? product.priceString
    : null;
}

async function submit(
  purchase: () => Promise<unknown>,
): Promise<PurchaseOutcome> {
  try {
    await purchase();
    return "submitted";
  } catch (cause) {
    const code =
      cause && typeof cause === "object" && "code" in cause
        ? String(cause.code)
        : undefined;
    if (code === PURCHASES_ERROR_CODE.PURCHASE_CANCELLED_ERROR)
      return "cancelled";
    if (
      code === PURCHASES_ERROR_CODE.PAYMENT_PENDING_ERROR ||
      code === PURCHASES_ERROR_CODE.PRODUCT_ALREADY_PURCHASED_ERROR
    )
      return "pending";
    throw new Error(
      "The store couldn’t confirm checkout. Check your purchases before trying again.",
    );
  }
}

export async function serviceOptions(
  context: PurchaseContext,
): Promise<PurchaseOption[]> {
  const run = session.bind();
  return run(async (check) => {
    await identify(context, check);
    const offerings = await Purchases.getOfferings();
    check();
    return (offerings.current?.availablePackages || []).flatMap((pkg) => {
      const product = pkg.product.identifier;
      const plan = paidServicePlan(
        context.product_plans,
        product,
        context.checkout_environment,
      );
      const price = monthlyPrice(pkg.product);
      if (!plan || !price) return [];
      return [
        {
          id: pkg.identifier,
          product,
          plan,
          title: pkg.product.title,
          price,
          purchase: () =>
            run(async (assertCurrent) => {
              await requireIdentity(context, assertCurrent);
              return submit(() => Purchases.purchasePackage(pkg));
            }),
        },
      ];
    });
  });
}

export async function restoreServices(context: PurchaseContext) {
  return session.bind()(async (check) => {
    await identify(context, check);
    if (context.checkout_environment === "test_store")
      await Purchases.getCustomerInfo();
    else await Purchases.restorePurchases();
    check();
  });
}

export async function serviceManagementUrl(context: PurchaseContext) {
  requirePurchaseAccess(context);
  if (context.checkout_environment !== "store") return null;
  if (Platform.OS === "ios")
    return "https://apps.apple.com/account/subscriptions";
  if (Platform.OS === "android")
    return "https://play.google.com/store/account/subscriptions";
  return null;
}

export async function clearPurchaseIdentity() {
  return session.clear(async () => {
    if (
      configuredKey &&
      (await Purchases.isConfigured()) &&
      !(await Purchases.isAnonymous())
    )
      await Purchases.logOut();
  });
}
