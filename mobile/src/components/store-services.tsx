import { useCallback, useEffect, useRef, useState } from "react";
import { Linking, Platform, Text, View } from "react-native";
import { Package, RefreshCw } from "lucide-react-native";
import { Action, IconButton, Notice } from "./ui";
import { limitedStoreBeta } from "../lib/config";
import {
  serviceStoreKitSandboxEnabled,
  serviceTestStoreEnabled,
} from "../lib/service-purchase-config";
import type {
  PurchaseContext,
  PurchaseOption,
  Services,
} from "../lib/commerce";
import {
  restoreServices,
  serviceManagementUrl,
  serviceOptions,
} from "../lib/service-purchases";
import {
  serviceCheckoutEnvironment,
  storeKitSandboxProduct,
  testStoragePlan,
} from "../lib/service-purchase-session";
import { useZiipa } from "../provider";
import { color, styles } from "../theme";

const platform =
  Platform.OS === "ios" || Platform.OS === "android" || Platform.OS === "web"
    ? Platform.OS
    : null;
const storagePlans = new Set([testStoragePlan, "storage_10", "storage_50"]);
const purchasesLocked = limitedStoreBeta && !serviceStoreKitSandboxEnabled;
const checkoutEnvironment = serviceCheckoutEnvironment(
  serviceTestStoreEnabled,
  serviceStoreKitSandboxEnabled,
);
const checkoutRequest = {
  platform,
  ...(serviceTestStoreEnabled ? { allow_test_store: true } : {}),
  ...(serviceStoreKitSandboxEnabled ? { allow_storekit_sandbox: true } : {}),
};
const gib = 1024 ** 3;

function verifiedGrants(account: Services) {
  if (
    !serviceStoreKitSandboxEnabled &&
    account.checkout_environment !== "storekit_sandbox"
  )
    return account.grants;
  if (
    account.checkout_environment !== "storekit_sandbox" ||
    account.storage.limit_bytes < 2 * gib
  )
    return [];
  return account.grants.filter(
    (grant) =>
      grant.plan === testStoragePlan &&
      grant.product === storeKitSandboxProduct &&
      grant.store === "app_store" &&
      grant.sandbox === true,
  );
}

function billingSource(store: string) {
  if (store === "app_store") return "Apple";
  if (store === "play_store") return "Google Play";
  return "Ziipa web";
}

export function StoreServices({ visible }: { visible: boolean }) {
  const { api } = useZiipa();
  const [account, setAccount] = useState<Services | null>(null);
  const [offering, setOffering] = useState<{
    context: PurchaseContext;
    options: PurchaseOption[];
  } | null>(null);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<PurchaseOption | null>(null);
  const [billingPortalUrl, setBillingPortalUrl] = useState<string | null>(null);
  const sequence = useRef(0);
  const operation = useRef(0);

  const run = useCallback(
    async (
      name: string,
      fallback: string,
      work: (current: () => boolean) => Promise<void>,
    ) => {
      if (operation.current) return;
      const attempt = ++sequence.current;
      operation.current = attempt;
      const current = () => operation.current === attempt;
      setBusy(name);
      setMessage("");
      setError("");
      setBillingPortalUrl(null);
      try {
        await work(current);
      } catch {
        if (current()) setError(fallback);
      } finally {
        if (current()) {
          operation.current = 0;
          setBusy("");
        }
      }
    },
    [],
  );

  const load = useCallback(
    () =>
      run(
        "load",
        "Services couldn’t load. Try refreshing.",
        async (current) => {
          setOffering(null);
          const result = await api<Services>("/api/services/catalog");
          if (!current()) return;
          setAccount(result);
          if (
            !platform ||
            purchasesLocked ||
            result.checkout_environment !== checkoutEnvironment ||
            !result.available_platforms.includes(platform)
          )
            return;
          const context = await api<PurchaseContext>(
            "/api/services/purchase-context",
            checkoutRequest,
          );
          if (!current()) return;
          if (context.checkout_environment !== checkoutEnvironment)
            throw new Error("Billing environment changed");
          const offered = await serviceOptions(context);
          if (current()) {
            setOffering({
              context,
              options: offered.filter((option) =>
                storagePlans.has(option.plan),
              ),
            });
          }
        },
      ),
    [api, run],
  );

  useEffect(() => {
    if (visible) void load();
  }, [load, visible]);
  useEffect(
    () => () => {
      operation.current = 0;
    },
    [],
  );

  async function verifyPurchase(
    option: PurchaseOption,
    current: () => boolean,
  ) {
    const result = await api<Services>("/api/services/refresh", {});
    if (!current()) return;
    setAccount(result);
    const verified = verifiedGrants(result).some(
      ({ plan, product, sandbox }) =>
        plan === option.plan &&
        product === option.product &&
        (checkoutEnvironment === "store" || sandbox === true),
    );
    const plan = result.catalog.plans.find((value) => value.id === option.plan);
    if (
      !verified ||
      !plan ||
      result.storage.limit_bytes < plan.storage_gib * gib
    )
      return;
    setPending(null);
    setMessage("Your storage upgrade is active.");
  }

  function purchase(option: PurchaseOption) {
    if (
      !platform ||
      purchasesLocked ||
      pending ||
      (account && verifiedGrants(account).length > 0) ||
      !offering
    )
      return;
    void run(
      "purchase",
      "Checkout couldn’t finish. Check your purchase status before trying again.",
      async (current) => {
        const context = await api<PurchaseContext>(
          "/api/services/purchase-context",
          checkoutRequest,
        );
        if (!current()) return;
        if (
          context.product_plans[option.product] !== option.plan ||
          context.checkout_environment !==
            offering.context.checkout_environment ||
          context.app_user_id !== offering.context.app_user_id ||
          context.public_key !== offering.context.public_key
        )
          throw new Error("Plans changed");
        const outcome = await option.purchase();
        if (!current() || outcome === "cancelled") return;
        setPending(option);
        if (outcome === "submitted") await verifyPurchase(option, current);
      },
    );
  }

  function restore() {
    if (!platform) return;
    void run(
      "restore",
      "Purchases couldn’t sync. Try again shortly.",
      async (current) => {
        if (platform !== "web" && !serviceTestStoreEnabled) {
          const context = await api<PurchaseContext>(
            "/api/services/purchase-context",
            {
              ...checkoutRequest,
              purpose: "restore",
            },
          );
          if (!current()) return;
          await restoreServices(context);
        }
        if (!current()) return;
        const result = await api<Services>("/api/services/refresh", {});
        if (!current()) return;
        setAccount(result);
        setMessage(
          verifiedGrants(result).length
            ? "Your purchases are up to date."
            : "No active purchases found.",
        );
      },
    );
  }

  function manage() {
    if (!platform) return;
    if (billingPortalUrl) {
      setBillingPortalUrl(null);
      void Linking.openURL(billingPortalUrl).catch(() => {
        setError(
          "Open the original billing receipt to manage your subscription.",
        );
      });
      return;
    }
    void run(
      "manage",
      "Open the original billing receipt to manage your subscription.",
      async (current) => {
        const context = await api<PurchaseContext>(
          "/api/services/purchase-context",
          {
            platform,
            purpose: "restore",
          },
        );
        if (!current()) return;
        const url = await serviceManagementUrl(context);
        if (!current()) return;
        if (!url) throw new Error("Billing portal unavailable");
        if (platform === "web") setBillingPortalUrl(url);
        else await Linking.openURL(url);
      },
    );
  }

  if (!visible) return null;
  const restoreAllowed =
    !purchasesLocked &&
    !!platform &&
    (checkoutEnvironment === "store"
      ? account?.checkout_environment == null ||
        account.checkout_environment === "store"
      : account?.checkout_environment === checkoutEnvironment) &&
    (account?.restore_platforms ?? account?.available_platforms)?.includes(
      platform,
    );
  const grant = account && verifiedGrants(account)[0];
  const canManage =
    restoreAllowed &&
    grant &&
    grant.plan !== testStoragePlan &&
    checkoutEnvironment === "store" &&
    ((platform === "ios" && grant.store === "app_store") ||
      (platform === "android" && grant.store === "play_store") ||
      (platform === "web" &&
        grant.store !== "app_store" &&
        grant.store !== "play_store"));
  const offers =
    account?.catalog.plans.flatMap((plan) => {
      const option = offering?.options.find((item) => item.plan === plan.id);
      return option ? [{ plan, option }] : [];
    }) ?? [];

  return (
    <View style={{ gap: 14 }}>
      <View style={styles.between}>
        <Text accessibilityRole="header" style={styles.heading}>
          Your storage
        </Text>
        <IconButton
          icon={RefreshCw}
          label="Refresh services"
          disabled={!!busy}
          onPress={() => void load()}
        />
      </View>
      {account && (
        <View style={styles.panel}>
          <View style={styles.row}>
            <Package color={color.lime} size={20} />
            <Text style={styles.label}>
              {(account.storage.used_bytes / gib).toFixed(2)} of{" "}
              {account.storage.limit_bytes / gib} GiB used
            </Text>
          </View>
          <Text style={styles.small}>
            {grant?.plan === testStoragePlan
              ? "Sandbox storage"
              : grant
                ? `Billed through ${billingSource(grant.store)}`
                : "Free plan"}
          </Text>
        </View>
      )}
      {!!error && <Notice error text={error} />}
      {!!message && <Notice text={message} />}
      {pending ? (
        <>
          <Notice text="Your purchase is awaiting confirmation." />
          <Action
            title="Check purchase status"
            busy={busy === "verify"}
            disabled={!!busy}
            secondary
            onPress={() =>
              void run(
                "verify",
                "Purchase confirmation is unavailable. Try again shortly.",
                (current) => verifyPurchase(pending, current),
              )
            }
          />
        </>
      ) : !grant && offers.length > 0 ? (
        <>
          <Text accessibilityRole="header" style={styles.heading}>
            Storage upgrades
          </Text>
          {offers.map(({ plan, option }) => (
            <View key={option.product} style={styles.panel}>
              <Text style={styles.label}>{plan.storage_gib} GiB storage</Text>
              <Action
                title={
                  checkoutEnvironment !== "store"
                    ? "Test checkout · No charge"
                    : `Subscribe · ${option.price}/month`
                }
                disabled={!!busy}
                onPress={() => purchase(option)}
              />
            </View>
          ))}
        </>
      ) : !grant && account && !busy && !error ? (
        <Text style={styles.small}>
          Storage upgrades are currently unavailable.
        </Text>
      ) : null}
      {busy === "load" && <Text style={styles.small}>Loading services…</Text>}
      {canManage && (
        <Action
          title={
            billingPortalUrl ? "Open billing portal" : "Manage subscription"
          }
          secondary
          disabled={!!busy}
          onPress={manage}
        />
      )}
      {restoreAllowed && !pending && (
        <Action
          title={
            platform === "web" || serviceTestStoreEnabled
              ? "Sync purchases"
              : "Restore purchases"
          }
          secondary
          busy={busy === "restore"}
          disabled={!!busy}
          onPress={restore}
        />
      )}
    </View>
  );
}
