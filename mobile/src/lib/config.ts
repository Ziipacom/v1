import { Platform } from "react-native";
import { browserPreviewApiOrigin } from "./preview-origin";
import { externalBetaPrivacyUrl, isIosExternalBeta, isIosLimitedBeta, isAndroidPlayInternalBeta, isLimitedStoreBeta } from "./internal-beta-policy";

export const iosLimitedTestflight = isIosLimitedBeta(Platform.OS, process.env.EXPO_PUBLIC_BUILD_SCOPE);
export const iosExternalTestflight = isIosExternalBeta(Platform.OS, process.env.EXPO_PUBLIC_BUILD_SCOPE);
// Keep platform-specific exports for existing iOS notices and compatibility.
export const iosInternalTestflight = iosLimitedTestflight;
export const androidPlayInternal = isAndroidPlayInternalBeta(Platform.OS, process.env.EXPO_PUBLIC_BUILD_SCOPE);
export const limitedStoreBeta = isLimitedStoreBeta(Platform.OS, process.env.EXPO_PUBLIC_BUILD_SCOPE);

export const checkoutDisabled =
  process.env.EXPO_PUBLIC_CHECKOUT === "false" ||
  (Platform.OS === "ios" &&
    (process.env.EXPO_PUBLIC_BUILD_SCOPE === "ios-full-internal-testflight" ||
      process.env.EXPO_PUBLIC_BUILD_SCOPE === "ios-manual-review"));

// EXPO_PUBLIC values are bundled and must never contain secrets.
export const portalMode =
  Platform.OS === "web" && process.env.EXPO_PUBLIC_PORTAL_MODE === "true";
export const canonicalApiOrigin = (
  process.env.EXPO_PUBLIC_CANONICAL_API_ORIGIN || "https://api.ziipa.com"
).replace(/\/$/, "");
export function authorizationHeaders(token?: string): Record<string, string> {
  if (!portalMode) return token ? { Authorization: `Bearer ${token}` } : {};
  const owner = token?.match(/^ziipa-portal-cookie:([1-9]\d*):\d+$/)?.[1];
  return owner ? { "X-Ziipa-User": owner } : {};
}
const configuredApiOrigin = (
  process.env.EXPO_PUBLIC_API_URL ||
  (Platform.OS === "web" && typeof globalThis.location !== "undefined"
    ? globalThis.location.origin
    : "") ||
  (__DEV__
    ? Platform.OS === "android"
      ? "http://10.0.2.2:8018"
      : "http://127.0.0.1:8018"
    : "")
).replace(/\/$/, "");
export const apiOrigin = browserPreviewApiOrigin(configuredApiOrigin, {
  development: __DEV__,
  web: Platform.OS === "web",
  portal: portalMode,
  pageHostname:
    typeof globalThis.location !== "undefined"
      ? globalThis.location.hostname
      : "",
});
export const demoEnabled =
  __DEV__ || process.env.EXPO_PUBLIC_ENABLE_DEMO === "true";
export const policyVersion = "2026-08-31";
export const legalUrls = {
  privacy: iosExternalTestflight || androidPlayInternal ? externalBetaPrivacyUrl : process.env.EXPO_PUBLIC_PRIVACY_URL || "",
  terms: process.env.EXPO_PUBLIC_TERMS_URL || "",
  community: process.env.EXPO_PUBLIC_COMMUNITY_URL || "",
};
export const supportEmail =
  process.env.EXPO_PUBLIC_SUPPORT_EMAIL || "ziipaziipa@gmail.com";
export const legalOperatorName = "Niche Labs LLC";

export function validateOrigin(origin = apiOrigin) {
  if (!origin)
    throw new Error("A Ziipa API address is required for this build.");
  const url = new URL(origin);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new Error(
      "Use an API origin without credentials, a path, or query parameters.",
    );
  const localPortal =
    portalMode &&
    typeof globalThis.location !== "undefined" &&
    origin === globalThis.location.origin &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.protocol !== "https:" &&
    !((__DEV__ || localPortal) && url.protocol === "http:")
  )
    throw new Error("Release builds require a secure HTTPS API.");
  return url.origin;
}
