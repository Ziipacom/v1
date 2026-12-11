import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Linking,
  Platform,
  Pressable,
  Text,
} from "react-native";
import { ArrowLeft, X } from "lucide-react-native";
import {
  NavigationContainer,
  DarkTheme,
  CommonActions,
  useNavigationContainerRef,
  type LinkingOptions,
} from "@react-navigation/native";
import { createNativeStackNavigator } from "@react-navigation/native-stack";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { SafeAreaView } from "react-native-safe-area-context";
import { useZiipa } from "./provider";
import { color, headerTitleStyle, styles, useTheme } from "./theme";
import { portalMode } from "./lib/config";
import { Action, Logo, Notice } from "./components/ui";
import type { RootStack } from "./lib/types";
import { WelcomeScreen, LoginScreen } from "./screens/auth";
import { DiscoverScreen } from "./screens/discovery";
import { PrivateStudioScreen } from "./screens/private-studio";
import { requiresPrivateWorkspace } from "./lib/age-eligibility";
import { StudioScreen } from "./screens/studio";
import { ProfileScreen } from "./screens/profile";
import { CreatorGalleryScreen } from "./screens/creator-gallery";
import { StoreScreen } from "./screens/store";
import { MediaOSScreen } from "./screens/media-os";
import { WatchScreen } from "./screens/watch";
import { UtilityScreen } from "./screens/utility";
import { FeedsScreen } from "./screens/feeds";
import { ComposerScreen } from "./screens/editor";
import { ConnectionsScreen } from "./screens/connections";
import { PublishingScreen } from "./screens/publishing";
import { ExportsScreen } from "./screens/exports";
import { CampaignsScreen } from "./screens/campaigns";
import { CalendarScreen } from "./screens/calendar";
import { LiveScreen } from "./screens/live";
import { RecordingsScreen } from "./screens/recordings";
import { NotificationsScreen } from "./screens/notifications";
import {
  InboxScreen,
  NotificationMessagesScreen,
} from "./screens/account-messages";
import { AdministrationScreen } from "./screens/admin";
import { NotificationBridge } from "./components/notification-bridge";
import { PostScreen } from "./screens/post";
import { DashboardScreen } from "./screens/dashboard";
import {
  DesktopLayoutProvider,
  useDesktopLayout,
} from "./components/desktop-layout";
import { DesktopShell, type DesktopRoute } from "./components/desktop-shell";
import { CreatorStudioScreen } from "./screens/desktop-creator";
import {
  compactStudioEntry,
  destinationFromSearch,
  destinationSearch,
  portalSignInPath,
} from "./lib/desktop-navigation";
import { composerRouteId } from "./lib/composer-navigation";
import { isDeviceCalendarAppLink } from "./lib/calendar-connections";
import {
  LegalScreen,
  ModerationScreen,
  SettingsScreen,
} from "./screens/settings";

const Stack = createNativeStackNavigator<RootStack>();
export function Navigation() {
  return (
    <DesktopLayoutProvider>
      <NavigationContent />
    </DesktopLayoutProvider>
  );
}

function StudioRoute(props: NativeStackScreenProps<RootStack, "Studio">) {
  const { desktop } = useDesktopLayout();
  if (!desktop) return <StudioScreen {...props} />;
  return (
    <CreatorStudioScreen
      navigation={
        props.navigation as NativeStackScreenProps<
          RootStack,
          "CreatorStudio"
        >["navigation"]
      }
      route={{
        ...props.route,
        name: "CreatorStudio",
        params: {
          tab: props.route.params?.edit ? "library" : "overview",
          category: props.route.params?.category,
        },
      }}
    />
  );
}

function NavigationContent() {
  const { resolvedMode } = useTheme();
  const { loading, session, guest, error, restore, forgetSession, data } =
    useZiipa();
  const privateWorkspace = requiresPrivateWorkspace(session?.user);
  const { desktop } = useDesktopLayout();
  const navigation = useNavigationContainerRef<RootStack>();
  const studioEntry = portalMode && typeof window !== "undefined"
    ? compactStudioEntry(window.location.search)
    : "Studio";
  const [activeRoute, setActiveRoute] = useState<DesktopRoute>({
    name: "Main",
  });
  const [deviceCalendarRequest, setDeviceCalendarRequest] = useState(0);
  const handledCalendarRequest = useRef(0);
  useEffect(() => {
    if (Platform.OS !== "ios") return;
    let active = true;
    const receive = (url: string | null) => {
      if (active && isDeviceCalendarAppLink(url))
        setDeviceCalendarRequest((request) => request + 1);
    };
    const subscription = Linking.addEventListener("url", ({ url }) =>
      receive(url),
    );
    void Linking.getInitialURL().then(receive).catch(() => {});
    return () => {
      active = false;
      subscription.remove();
    };
  }, []);
  useEffect(() => {
    if (privateWorkspace) {
      handledCalendarRequest.current = deviceCalendarRequest;
      return;
    }
    if (
      !session ||
      guest ||
      !navigation.isReady() ||
      deviceCalendarRequest === handledCalendarRequest.current
    )
      return;
    handledCalendarRequest.current = deviceCalendarRequest;
    navigation.navigate("Calendar", {
      deviceConnectRequest: deviceCalendarRequest,
    });
  }, [activeRoute, deviceCalendarRequest, guest, navigation, privateWorkspace, session]);
  const currentData = useRef(data);
  currentData.current = data;
  // React Navigation owns browser history, including rollback of prevented Back
  // actions. Only explicitly allowed IDs and filters are ever put in a URL.
  const linking = useMemo<LinkingOptions<RootStack> | undefined>(() => {
    if (typeof window === "undefined" || (!desktop && !portalMode)) return undefined;
    const base = portalMode ? "/studio/" : window.location.pathname;
    return {
      prefixes: [],
      getStateFromPath(path) {
        const destination = destinationFromSearch(
          path.includes("?") ? path.slice(path.indexOf("?")) : "",
        ) || { screen: desktop ? "Main" : "Studio", params: undefined };
        let name = destination.screen;
        let params = destination.params ? { ...destination.params } : undefined;
        if (name === "Composer" && typeof params?.draftId === "string") {
          const item = currentData.current.drafts.find(
            (row) => row.id === params?.draftId,
          );
          if (item && item.visibility !== "hidden") params = { item };
          else {
            name = "CreatorStudio";
            params = { tab: "library" };
          }
        }
        const routes = !desktop && name !== "Studio" && name !== "Main"
          ? [{ name: "Studio" }, { name, params }]
          : [{ name, params }];
        return { routes };
      },
      getPathFromState(state) {
        const route = state.routes[state.index ?? state.routes.length - 1];
        if (!desktop && route.name === "Studio" && !route.params) return base;
        return (
          base +
          (destinationSearch(
            route.name,
            route.params as Record<string, unknown> | undefined,
          ) || "?view=studio")
        );
      },
    };
  }, [desktop]);
  const observeRoute = () => {
    const route = navigation.getCurrentRoute();
    if (route)
      setActiveRoute({
        name: route.name,
        params: route.params as Record<string, unknown> | undefined,
      });
  };
  if (loading)
    return (
      <SafeAreaView
        style={[
          styles.screen,
          { alignItems: "center", justifyContent: "center", gap: 25 },
        ]}
      >
        <Logo width={150} />
        <ActivityIndicator color={color.purple} />
      </SafeAreaView>
    );
  if (!session && !guest && error)
    return (
      <SafeAreaView
        style={[styles.screen, styles.page, { justifyContent: "center" }]}
      >
        <Logo width={145} />
        <Text style={styles.title}>Let’s reconnect.</Text>
        <Notice text={error} error />
        <Action title="Try again" onPress={() => void restore()} />
        <Action
          secondary
          title="Forget this device’s session"
          onPress={() => void forgetSession()}
        />
      </SafeAreaView>
    );
  if (portalMode && !session)
    return (
      <SafeAreaView
        style={[
          styles.screen,
          styles.page,
          { justifyContent: "center", gap: 20 },
        ]}
      >
        <Logo width={145} />
        <Text style={styles.title}>Sign in to your Studio</Text>
        <Text style={styles.small}>
          Your website session has ended. Sign in again to continue.
        </Text>
        <Action
          title="Return to portal sign in"
          onPress={() => {
            window.parent.postMessage(
              { source: "ziipa-studio", type: "signed-out" },
              window.location.origin,
            );
            if (window.parent === window)
              window.location.assign(portalSignInPath(window.location.search));
          }}
        />
      </SafeAreaView>
    );
  const navigationTheme = {
    ...DarkTheme,
    dark: resolvedMode === "dark",
    colors: {
      ...DarkTheme.colors,
      primary: color.purple,
      background: color.bg,
      card: color.bg,
      text: color.text,
      border: color.border,
      notification: color.lime,
    },
  };
  if (session && privateWorkspace) {
    return <NavigationContainer key={'private-' + session.user.id} theme={navigationTheme}>
      <Stack.Navigator
        initialRouteName="Studio"
        screenOptions={{
          headerStyle: { backgroundColor: color.bg },
          headerTintColor: color.text,
          headerTitleStyle,
          headerShadowVisible: false,
          contentStyle: { backgroundColor: color.bg },
        }}
      >
        <Stack.Screen name="Studio" component={PrivateStudioScreen} options={{ headerShown: false }} />
        <Stack.Screen name="Composer" component={ComposerScreen} getId={composerRouteId}
          options={{ title: "Creator Studio" }} />
        <Stack.Screen name="Settings" component={SettingsScreen} options={{ title: "Your account" }} />
        <Stack.Screen name="Legal" component={LegalScreen} options={{ title: "Trust & community" }} />
      </Stack.Navigator>
    </NavigationContainer>;
  }
  return (
    <NavigationContainer
      ref={navigation}
      linking={linking}
      onReady={observeRoute}
      onStateChange={observeRoute}
      key={
        session ? `member-${session.user.id}` : guest ? "guest" : "signed-out"
      }
      theme={navigationTheme}
    >
      {session && <NotificationBridge />}
      <DesktopShell
        route={activeRoute}
        enabled={!!(session || guest)}
        navigate={(name, params) => {
          if (navigation.isReady())
            navigation.dispatch(CommonActions.navigate({ name, params }));
        }}
      >
        <Stack.Navigator
          initialRouteName={
            desktop
              ? "Main"
              : portalMode
                ? studioEntry
                : undefined
          }
          screenOptions={{
            headerShown: !desktop,
            headerStyle: { backgroundColor: color.bg },
            headerTintColor: color.text,
            headerTitleStyle,
            headerBackTitle: "Back",
            headerBackTitleStyle: headerTitleStyle,
            contentStyle: { backgroundColor: color.bg },
            headerShadowVisible: false,
            animation: desktop ? "none" : "slide_from_right",
          }}
        >
          {session || guest ? (
            <>
              <Stack.Screen
                name="Main"
                component={DiscoverScreen}
                options={{
                  headerShown: false,
                  ...(desktop ? { title: "Explore · Ziipa" } : {}),
                }}
              />
              <Stack.Screen
                name="Watch"
                component={WatchScreen}
                options={{ headerShown: false }}
              />
              <Stack.Screen
                name="Studio"
                component={StudioRoute}
                options={{ headerShown: false }}
              />
              <Stack.Screen
                name="CreatorStudio"
                component={CreatorStudioScreen}
                options={{
                  headerShown: false,
                  title: "Creator Studio · Ziipa",
                }}
              />
              <Stack.Screen
                name="Store"
                component={StoreScreen}
                options={{ title: "Ziipa Store" }}
              />
              <Stack.Screen
                name="Profile"
                component={ProfileScreen}
                options={{ headerShown: false }}
              />
              <Stack.Screen
                name="Dashboard"
                component={DashboardScreen}
                options={{ headerShown: false }}
              />
              <Stack.Screen
                name="CreatorGallery"
                component={CreatorGalleryScreen}
                options={{
                  headerShown: false,
                  title: "Creator Gallery · Ziipa",
                }}
              />
              <Stack.Screen
                name="MediaOS"
                component={MediaOSScreen}
                options={{ title: "Your Media OS" }}
              />
              <Stack.Screen
                name="Feeds"
                component={FeedsScreen}
                options={{ title: "Your feed rules" }}
              />
              <Stack.Screen
                name="Utility"
                component={UtilityScreen}
                options={({ route, navigation: utilityNavigation }) =>
                  route.params.kind === "wallet"
                    ? { title: "Wallet", headerShown: false }
                    : route.params.kind === "promote"
                    ? {
                        title: "Promote",
                        headerTitle: () => null,
                        headerBackVisible: false,
                        headerLeft: () => (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel="Back"
                            onPress={() =>
                              utilityNavigation.canGoBack()
                                ? utilityNavigation.goBack()
                                : utilityNavigation.navigate("Studio")
                            }
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 8,
                              minHeight: 44,
                            }}
                          >
                            <ArrowLeft size={24} color={color.text} />
                            <Text style={[headerTitleStyle, { color: color.text }]}>
                              Back
                            </Text>
                          </Pressable>
                        ),
                      }
                    : { title: "Messages" }
                }
              />
              <Stack.Screen
                name="Composer"
                component={ComposerScreen}
                getId={composerRouteId}
                options={({ navigation: composerNavigation }) => ({
                  title: "Creator Studio",
                  headerShown: true,
                  presentation: desktop ? "card" : "modal",
                  headerRight: () => (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Close Creator Studio"
                      hitSlop={8}
                      onPress={() =>
                        composerNavigation.canGoBack()
                          ? composerNavigation.goBack()
                          : composerNavigation.navigate("Studio")
                      }
                      style={{
                        width: 44,
                        height: 44,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <X size={18} color={color.text} strokeWidth={1.7} />
                    </Pressable>
                  ),
                })}
              />
              <Stack.Screen
                name="Connections"
                component={ConnectionsScreen}
                options={{ title: "Your networks" }}
              />
              <Stack.Screen
                name="Exports"
                component={ExportsScreen}
                options={{ title: "Rendered exports" }}
              />
              <Stack.Screen
                name="Campaigns"
                component={CampaignsScreen}
                options={{ title: "Creator campaigns" }}
              />
              <Stack.Screen
                name="Calendar"
                component={CalendarScreen}
                options={{ title: "Creator calendar" }}
              />
              <Stack.Screen
                name="Publishing"
                component={PublishingScreen}
                options={({route}) => ({ title: route.params?.tab === "connections" ? "Connect networks" : "Publish to your networks" })}
              />
              <Stack.Screen
                name="Live"
                component={LiveScreen}
                options={{ title: "Live broadcasts" }}
              />
              <Stack.Screen
                name="Recordings"
                component={RecordingsScreen}
                options={{ title: "Live & recordings" }}
              />
              <Stack.Screen
                name="Notifications"
                component={NotificationsScreen}
                options={{ title: "Notifications & devices" }}
              />
              <Stack.Screen
                name="Inbox"
                component={InboxScreen}
                options={{ title: "Messages" }}
              />
              <Stack.Screen
                name="NotificationMessages"
                component={NotificationMessagesScreen}
                options={{ title: "Notifications" }}
              />
            </>
          ) : (
            <Stack.Screen
              name="Welcome"
              component={WelcomeScreen}
              options={{ headerShown: false }}
            />
          )}
          {!session && (
            <Stack.Screen
              name="Login"
              component={LoginScreen}
              options={{ title: "Your Ziipa account" }}
            />
          )}
          <Stack.Screen
            name="Post"
            component={PostScreen}
            options={{ title: "Creation details" }}
          />
          {session && (
            <>
              <Stack.Screen
                name="Settings"
                component={SettingsScreen}
                options={{ title: "Your account" }}
              />
              <Stack.Screen
                name="Moderation"
                component={ModerationScreen}
                options={{ title: "Safety operations" }}
              />
              <Stack.Screen
                name="Administration"
                component={AdministrationScreen}
                options={{ title: "Ziipa administration" }}
              />
            </>
          )}
          <Stack.Screen
            name="Legal"
            component={LegalScreen}
            options={{ title: "Trust & community" }}
          />
        </Stack.Navigator>
      </DesktopShell>
    </NavigationContainer>
  );
}
