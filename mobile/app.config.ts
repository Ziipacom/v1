import type { ExpoConfig } from "expo/config";

const production = process.env.APP_VARIANT === "production";
const portal = process.env.EXPO_PUBLIC_PORTAL_MODE === "true";
const admobTestAds = !production && !portal && process.env.ZIIPA_ADMOB_TEST_ADS === "true";
const identifier = admobTestAds
  ? "com.ziipa.app.adtest"
  : process.env.ZIIPA_APP_ID || "com.ziipa.app";
const projectId = process.env.EXPO_EAS_PROJECT_ID;
const internalTestflight =
  process.env.ZIIPA_BUILD_SCOPE === "ios-internal-testflight" ||
  process.env.EXPO_PUBLIC_BUILD_SCOPE === "ios-internal-testflight";
const externalTestflight =
  process.env.ZIIPA_BUILD_SCOPE === "ios-external-testflight" ||
  process.env.EXPO_PUBLIC_BUILD_SCOPE === "ios-external-testflight";
const storeKitSandboxScope = "ios-storekit-sandbox-testflight";
const storeKitSandboxTestflight =
  process.env.ZIIPA_BUILD_SCOPE === storeKitSandboxScope ||
  process.env.EXPO_PUBLIC_BUILD_SCOPE === storeKitSandboxScope;
if (storeKitSandboxTestflight)
  require("./scripts/check-ios-storekit-sandbox-testflight.cjs")
    .assertStoreKitSandboxEnvironment(process.env);
const limitedTestflight =
  internalTestflight || externalTestflight || storeKitSandboxTestflight;
const manualReviewScope = "ios-manual-review";
const manualReview =
  process.env.ZIIPA_BUILD_SCOPE === manualReviewScope ||
  process.env.EXPO_PUBLIC_BUILD_SCOPE === manualReviewScope;
if (manualReview)
  require("./scripts/check-ios-manual-review.cjs").assertManualReview(process.env);
const fullTestFlightScope = "ios-full-internal-testflight";
const fullTestFlight =
  process.env.ZIIPA_BUILD_SCOPE === fullTestFlightScope ||
  process.env.EXPO_PUBLIC_BUILD_SCOPE === fullTestFlightScope;
if (fullTestFlight)
  require("./scripts/check-ios-full-internal-testflight.cjs").assertFullTestFlight(process.env);
const signedDeviceQaScope = "ios-signed-device-qa";
const signedDeviceQa =
  process.env.ZIIPA_BUILD_SCOPE === signedDeviceQaScope ||
  process.env.EXPO_PUBLIC_BUILD_SCOPE === signedDeviceQaScope;
if (signedDeviceQa)
  require("./scripts/check-ios-signed-device-qa.cjs").assertSignedDeviceQaConfig(process.env);
const playInternalScope = "android-play-internal";
const playInternal =
  process.env.ZIIPA_BUILD_SCOPE === playInternalScope ||
  process.env.EXPO_PUBLIC_BUILD_SCOPE === playInternalScope;
if (playInternal)
  require("./scripts/check-android-play-internal.cjs").assertPlayInternalConfig(process.env);
const admobReleaseAds =
  production &&
  !portal &&
  !limitedTestflight &&
  !signedDeviceQa &&
  !fullTestFlight &&
  !manualReview &&
  !playInternal &&
  identifier === "com.ziipa.app" &&
  process.env.ZIIPA_ADMOB_RELEASE_ADS === "true";
const limitedScope = internalTestflight
  ? "ios-internal-testflight"
  : "ios-external-testflight";
if (
  (internalTestflight || externalTestflight) &&
  (process.env.ZIIPA_BUILD_SCOPE !== limitedScope ||
    process.env.EXPO_PUBLIC_BUILD_SCOPE !== limitedScope ||
    !production ||
    portal ||
    identifier !== "com.ziipa.app" ||
    process.env.EXPO_OWNER !== "ziipa" ||
    projectId !== "a130b762-6812-4963-9ebd-5d103a24084e" ||
    process.env.ZIIPA_APPLE_TEAM_ID !== "L6WH6BD2N5" ||
    process.env.ZIIPA_ASC_APP_ID !== "6827668999" ||
    process.env.EXPO_PUBLIC_API_URL !== "https://api.ziipa.com" ||
    process.env.EXPO_PUBLIC_ENABLE_DEMO !== "false" ||
    process.env.EXPO_PUBLIC_ENABLE_CONCEPTS !== "false")
)
  throw new Error(
    "The limited iOS beta requires its matching scope, production identity, live HTTPS API and disabled demo/concept flags.",
  );
if (
  externalTestflight &&
  process.env.EXPO_PUBLIC_PRIVACY_URL !== "https://ziipa.com/privacy-beta"
)
  throw new Error(
    "External beta preparation requires the exact Ziipa beta privacy URL; publication and review remain separate checks.",
  );
// Owner-provided Firebase client configuration (an EAS file variable or local
// path), never the FCM service-account private key. Web exports do not use it.
const googleServicesFile = portal || playInternal
  ? undefined
  : process.env.GOOGLE_SERVICES_JSON?.trim();
// Apple rejects a non-exempt flag without its matching approval code (90592).
// Leave both keys out in that case and answer the questionnaire in App Store Connect.
const exportCode = process.env.ZIIPA_APPLE_ENCRYPTION_COMPLIANCE_CODE?.trim();
const encryptionDeclaration = process.env.ZIIPA_USES_NON_EXEMPT_ENCRYPTION;
const encryptionReviewed = process.env.ZIIPA_ENCRYPTION_REVIEWED === "true";
const cameraPermission =
  "Allow Ziipa to take product photos and preview your camera for recording or livestreaming. Video is only broadcast when you choose Go live.";
const microphonePermission =
  "Allow Ziipa to use your microphone for recordings, livestreams and voice-to-text. Livestream audio starts only when you choose Go live.";
const photoLibraryPermission =
  "Allow Ziipa to access the photos and videos you choose to upload for creations, product listings, profile avatar and cover artwork.";
const config: ExpoConfig = {
  name: admobTestAds ? "Ziipa Ads QA" : production ? "Ziipa" : "Ziipa Preview",
  slug: "ziipa",
  version: "1.0.25",
  platforms: playInternal
    ? ["android"]
    : limitedTestflight || signedDeviceQa || fullTestFlight || manualReview
    ? ["ios"]
    : portal
      ? ["web"]
      : production
        ? ["ios", "android"]
        : ["ios", "android", "web"],
  web: {
    bundler: "metro",
    name: portal ? "Ziipa Studio" : "Ziipa mobile preview",
    favicon: "./assets/brand/ziipa-favicon.png",
  },
  ...(portal ? { experiments: { baseUrl: "/studio" } } : {}),
  owner: process.env.EXPO_OWNER || undefined,
  scheme: admobTestAds ? "ziipa-ad-test" : production ? "ziipa" : "ziipa-preview",
  orientation: "portrait",
  userInterfaceStyle: "automatic",
  icon: "./assets/brand/ziipa-favicon.png",
  ios: {
    ...(limitedTestflight || signedDeviceQa || fullTestFlight || manualReview ? { appleTeamId: "L6WH6BD2N5" } : {}),
    bundleIdentifier: production ? identifier : `${identifier}.preview`,
    buildNumber: "1",
    supportsTablet: false,
    infoPlist: {
      // Let iPhone windows resize and rotate while Android keeps its portrait lock.
      UISupportedInterfaceOrientations: [
        "UIInterfaceOrientationPortrait",
        "UIInterfaceOrientationPortraitUpsideDown",
        "UIInterfaceOrientationLandscapeLeft",
        "UIInterfaceOrientationLandscapeRight",
      ],
      ...(!limitedTestflight && encryptionReviewed
        ? encryptionDeclaration === "true" && exportCode
          ? { ITSAppUsesNonExemptEncryption: true, ITSEncryptionExportComplianceCode: exportCode }
          : encryptionDeclaration === "false"
            ? { ITSAppUsesNonExemptEncryption: false }
            : {}
        : {}),
      NSCameraUsageDescription: cameraPermission,
      NSMicrophoneUsageDescription: microphonePermission,
      NSPhotoLibraryUsageDescription: photoLibraryPermission,
      ...(production
        ? {}
        : { NSAppTransportSecurity: { NSAllowsLocalNetworking: true } }),
    },
  },
  android: {
    softwareKeyboardLayoutMode: "resize",
    allowBackup: false,
    package: production ? identifier : `${identifier}.preview`,
    ...(googleServicesFile ? { googleServicesFile } : {}),
    versionCode: 29,
    adaptiveIcon: {
      foregroundImage: "./assets/brand/ziipa-favicon.png",
      backgroundColor: "#110D1C",
    },
    blockedPermissions: [
      "android.permission.READ_CONTACTS",
      "android.permission.ACCESS_FINE_LOCATION",
      "android.permission.ACCESS_COARSE_LOCATION",
      "android.permission.READ_MEDIA_IMAGES",
      "android.permission.READ_MEDIA_VIDEO",
      "android.permission.READ_EXTERNAL_STORAGE",
      "android.permission.WRITE_EXTERNAL_STORAGE",
      "android.permission.SYSTEM_ALERT_WINDOW",
      "com.google.android.gms.permission.AD_ID",
      ...(admobReleaseAds
        ? [
            "android.permission.ACCESS_ADSERVICES_AD_ID",
            "android.permission.ACCESS_ADSERVICES_TOPICS",
            "android.permission.ACCESS_ADSERVICES_ATTRIBUTION",
          ]
        : []),
    ],
  },
  plugins: [
    ...(admobTestAds || admobReleaseAds
      ? [
          [
            "react-native-google-mobile-ads",
            {
              androidAppId: admobTestAds
                ? "ca-app-pub-3940256099942544~3347511713"
                : "ca-app-pub-4702540477449660~7843954044",
              iosAppId: admobTestAds
                ? "ca-app-pub-3940256099942544~1458002511"
                : "ca-app-pub-4702540477449660~2970571742",
              delayAppMeasurementInit: true,
            },
          ] as [string, Record<string, unknown>],
        ]
      : []),
    [
      "expo-calendar",
      {
        calendarPermission:
          "Ziipa reads the calendar you select and saves its event titles, notes and times to your private Ziipa account when you choose Sync. Reviewed Ziipa events can be added to your calendar.",
        remindersPermission: false,
        writeOnlyAccess: false,
      },
    ],
    ...(limitedTestflight ? ["./scripts/with-internal-testflight.cjs"] : []),
    [
      "expo-notifications",
      {
        defaultChannel: "ziipa-private-updates",
        color: "#5420ab",
        enableBackgroundRemoteNotifications: false,
      },
    ],
    ["expo-secure-store", { configureAndroidBackup: true }],
    [
      "expo-camera",
      {
        cameraPermission,
        microphonePermission,
        recordAudioAndroid: true,
        barcodeScannerEnabled: false,
      },
    ],
    [
      "expo-splash-screen",
      {
        backgroundColor: "#110D1C",
        image: "./assets/brand/ziipa-logo.png",
        imageWidth: 180,
      },
    ],
    [
      "expo-image-picker",
      {
        photosPermission: photoLibraryPermission,
        cameraPermission,
        microphonePermission,
      },
    ],
    [
      "expo-audio",
      {
        microphonePermission,
        enableBackgroundPlayback: false,
        enableBackgroundRecording: false,
      },
    ],
    [
      "expo-speech-recognition",
      {
        microphonePermission,
        speechRecognitionPermission:
          "Allow Ziipa to turn your spoken requests into editable text.",
      },
    ],
    [
      "@config-plugins/react-native-webrtc",
      {
        cameraPermission,
        microphonePermission,
      },
    ],
    [
      "expo-video",
      { supportsBackgroundPlayback: false, supportsPictureInPicture: false },
    ],
    [
      "expo-build-properties",
      {
        android: { usesCleartextTraffic: !production },
        ios: { enableSceneSupport: true },
      },
    ],
    "expo-asset",
    "expo-font",
    "expo-image",
    "./plugins/with-commerce.cjs",
  ],
  extra: {
    ...(projectId ? { eas: { projectId } } : {}),
    variant: production ? "production" : "preview",
    ...(admobTestAds ? { admobTestAds: true } : {}),
    ...(admobReleaseAds ? { admobReleaseAds: true } : {}),
    ...(manualReview
      ? { buildScope: manualReviewScope, releaseMode: "manual", walletAccess: "view-only", checkout: false }
      : {}),
    ...(fullTestFlight
      ? { buildScope: fullTestFlightScope, publicReleaseAllowed: false, externalDistributionAllowed: false, deviceQA: "pending" }
      : {}),
    ...(signedDeviceQa
      ? { buildScope: signedDeviceQaScope, publicReleaseAllowed: false }
      : {}),
    ...(playInternal
      ? { buildScope: playInternalScope, publicReleaseAllowed: false, deviceQA: "pending" }
      : {}),
    ...(storeKitSandboxTestflight
      ? {
          buildScope: storeKitSandboxScope,
          storeKitSandboxApiOrigin: process.env.EXPO_PUBLIC_STOREKIT_SANDBOX_API_ORIGIN,
          publicReleaseAllowed: false,
          externalDistributionAllowed: false,
          deviceQA: "pending",
          exportCompliance: "pending-owner-final-binary-review",
        }
      : {}),
    ...(internalTestflight
      ? {
          buildScope: "ios-internal-testflight",
          publicReleaseAllowed: false,
          deviceQA: "pending",
          exportCompliance: "pending-owner-final-binary-review",
        }
      : {}),
    ...(externalTestflight
      ? {
          buildScope: "ios-external-testflight",
          publicReleaseAllowed: false,
          externalDistributionAllowed: false,
          deviceQA: "pending",
          exportCompliance: "pending-owner-final-binary-review",
          policyPublication: "pending-owner-review-and-publication",
          reviewerAccount: "pending-owner-setup",
          appleBetaReview: "pending",
        }
      : {}),
  },
};
export default config;
