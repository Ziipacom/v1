import Constants from "expo-constants";
import { NativeModules, Platform } from "react-native";
import {
  apiOrigin,
  canonicalApiOrigin,
  limitedStoreBeta,
  portalMode,
} from "./config";
import { serviceTestStoreAllowed } from "./service-purchase-session";

// Expo Go uses the SDK's preview adapter. Require the native module to test
// a real device integration, and keep Test Store keys away from Release builds.
export const serviceTestStoreEnabled =
  !limitedStoreBeta &&
  (Platform.OS === "web" || (__DEV__ && !!NativeModules.RNPurchases)) &&
  serviceTestStoreAllowed({
    enabled: process.env.EXPO_PUBLIC_BILLING_TEST_STORE === "true",
    preview: Constants.expoConfig?.extra?.variant === "preview",
    portal: portalMode,
    apiOrigin,
    canonicalApiOrigin,
  });
