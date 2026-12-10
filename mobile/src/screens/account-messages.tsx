import { useCallback, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import type { NativeStackNavigationProp, NativeStackScreenProps } from "@react-navigation/native-stack";
import { ArrowUpRight, Bell, Check, Heart, MessageCircle, RefreshCw, Settings, type LucideIcon } from "lucide-react-native";
import { Action, Notice } from "../components/ui";
import { useDesktopLayout } from "../components/desktop-layout";
import { workspace, WorkspaceHeading } from "../components/desktop-workspace";
import { CreatorInbox } from "../components/inbox";
import { useZiipa } from "../provider";
import { commentActivityTitle, isUnreadNotification, notificationMessageTitle } from "../lib/account-messages";
import { notificationStatus } from "../lib/notification-types";
import { useNotificationMessages } from "../lib/use-account-messages";
import type { RootStack } from "../lib/types";
import { color, font, styles } from "../theme";

type Navigation = Pick<NativeStackNavigationProp<RootStack>, "navigate">;
const dateLabel = (value: string) => new Date(value).toLocaleString();

export function InboxScreen({ navigation, route }: NativeStackScreenProps<RootStack, "Inbox">) {
  const clearRecipient = useCallback(() => navigation.setParams({ recipientId: undefined }), [navigation]);
  return <InboxContent navigation={navigation} recipientId={route.params?.recipientId} onRecipientOpened={clearRecipient} />;
}

/** Keeps the older Utility/inbox route available. */
export function InboxContent({ navigation, recipientId, onRecipientOpened }: {
  navigation: Navigation;
  recipientId?: number;
  onRecipientOpened?: () => void;
}) {
  return <CreatorInbox recipientId={recipientId} onRecipientOpened={onRecipientOpened}
    onNotifications={() => navigation.navigate("NotificationMessages")}
    onSignIn={() => navigation.navigate("Login")} />;
}

export function NotificationMessagesScreen({ navigation }: NativeStackScreenProps<RootStack, "NotificationMessages">) {
  const { session } = useZiipa();
  return <NotificationMessagesContent key={session?.access_token || "guest"} navigation={navigation} />;
}

function NotificationShortcut({ title, label, icon: Icon, onPress, disabled, busy }: {
  title: string;
  label: string;
  icon: LucideIcon;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!(disabled || busy), busy }}
      disabled={disabled || busy}
      onPress={onPress}
      style={({ pressed }) => ({
        minWidth: 66,
        minHeight: 52,
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: color.border,
        backgroundColor: color.panel,
        opacity: disabled || busy || pressed ? 0.6 : 1,
      })}
    >
      {busy ? <ActivityIndicator size="small" color={color.text} /> : <Icon size={19} color={color.text} />}
      <Text style={{ color: color.text, fontFamily: font.medium, fontSize: 11 }}>{title}</Text>
    </Pressable>
  );
}

function NotificationMessagesContent({ navigation }: { navigation: Navigation }) {
  const { desktop } = useDesktopLayout();
  const { session, guest } = useZiipa();
  const { deliveries, commentActivity, loading, markingId, error, unreadNotifications, refresh, markOpened } = useNotificationMessages();
  const [expanded, setExpanded] = useState<string | null>(null);
  const receipts = deliveries?.filter((delivery) => delivery.category !== "comments");
  const activityRows = [
    ...commentActivity.map((activity) => ({ activity, createdAt: activity.created_at })),
    ...(receipts ?? []).map((delivery) => ({ delivery, createdAt: delivery.created_at })),
  ].sort((first, second) => Date.parse(second.createdAt) - Date.parse(first.createdAt));
  return <ScrollView style={styles.screen} showsVerticalScrollIndicator={false}
    contentContainerStyle={desktop ? [workspace.page, workspace.narrow] : styles.page}>
    {desktop ? <WorkspaceHeading title="Notifications" description="" />
      : <Text accessibilityRole="header" style={styles.title}>Notifications</Text>}
    <View accessibilityRole="toolbar" accessibilityLabel="Notification tools" style={{ flexDirection: "row", gap: 8 }}>
      <NotificationShortcut title="Refresh" label="Refresh notifications" icon={RefreshCw} busy={loading} disabled={!!markingId || !session || guest} onPress={() => void refresh()} />
      <NotificationShortcut title="Settings" label="Notification settings" icon={Settings} onPress={() => navigation.navigate("Notifications", {tab: "Preferences"})} />
    </View>
    {!session || guest ? <Notice text="Sign in to see your notifications." /> : <>
      {!!error && <Notice text={error} error />}
      {unreadNotifications !== null && unreadNotifications > 0 && <Text style={styles.small}>{unreadNotifications} new</Text>}
      {!loading && !error && deliveries && !activityRows.length && <View style={[styles.panel, { alignItems: "center", paddingVertical: 30, gap: 12 }]}>
        <Bell color={color.muted} size={28} /><Text style={styles.heading}>No notifications yet</Text>
      </View>}
      {activityRows.map((entry) => {
        if ("activity" in entry) {
          const { activity } = entry;
          const title = commentActivityTitle(activity);
          const Icon = activity.kind === "like" ? Heart : MessageCircle;
          const unread = !activity.opened_at;
          return <Pressable key={activity.id} accessibilityRole="button"
            accessibilityLabel={`${title}${unread ? ", new" : ""}. Open comments`}
            disabled={!!markingId}
            onPress={async () => {
              if (unread && !(await markOpened(activity.id))) return;
              navigation.navigate("Watch", { itemId: activity.item_id, category: activity.category, openComments: true });
            }}
            style={[styles.panel, { flexDirection: "row", alignItems: "center", gap: 12, padding: 14 }]}>
            <Icon color={unread ? color.lime : color.muted} size={20} />
            <View style={{ flex: 1, gap: 4 }}>
              <Text style={{ color: color.text, fontFamily: font.semibold }}>{title}</Text>
              <Text style={styles.small}>{dateLabel(activity.created_at)}</Text>
            </View>
            <ArrowUpRight color={color.muted} size={18} />
          </Pressable>;
        }
        const { delivery } = entry;
        const unread = isUnreadNotification(delivery), open = expanded === delivery.id;
        return <View key={delivery.id} style={[styles.panel, { padding: 0, overflow: "hidden", borderColor: unread ? color.lime : color.border }]}>
          <Pressable accessibilityRole="button" accessibilityLabel={`${notificationMessageTitle(delivery)}${unread ? ", new" : ""}. ${open ? "Close" : "Open"} details`}
            accessibilityState={{ expanded: open, disabled: !!markingId }} disabled={!!markingId}
            onPress={() => {
              setExpanded(open ? null : delivery.id);
              if (!open && unread) void markOpened(delivery.id);
            }} style={{ padding: 18, gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <Bell color={unread ? color.lime : color.muted} size={20} />
              <Text style={{ flex: 1, color: color.text, fontFamily: font.semibold, fontSize: 16 }}>{notificationMessageTitle(delivery)}</Text>
              {unread && <Text style={{ color: color.lime, fontFamily: font.semibold, fontSize: 12 }}>New</Text>}
            </View>
            <Text style={styles.small}>{notificationStatus(delivery.status)} · {dateLabel(delivery.created_at)}</Text>
          </Pressable>
          {open && <View style={{ padding: 18, paddingTop: 0, gap: 10 }}>
            {!!delivery.detail && <Text style={styles.body}>{delivery.detail}</Text>}
            <Text style={styles.small}>{delivery.provider === "expo" ? "Android / native push" : "Browser push"}{delivery.provider_accepted_at ? ` · provider accepted ${dateLabel(delivery.provider_accepted_at)}` : " · provider acceptance not confirmed"}</Text>
            {!!delivery.opened_at && <Text style={styles.small}>Opened in Ziipa · {dateLabel(delivery.opened_at)}</Text>}
            <Action title={delivery.category === "calendar" ? "View calendar" : delivery.category === "recordings" ? "View recordings" : "View campaigns"} secondary
              disabled={!!markingId} onPress={() => navigation.navigate(delivery.category === "calendar" ? "Calendar" : delivery.category === "recordings" ? "Recordings" : "Campaigns")} />
          </View>}
          {unread && <View style={{ paddingHorizontal: 18, paddingBottom: 16 }}><Action secondary title="Mark as read" icon={Check} busy={markingId === delivery.id}
            disabled={!!markingId && markingId !== delivery.id} onPress={() => void markOpened(delivery.id)} /></View>}
        </View>;
      })}
    </>}
  </ScrollView>;
}
