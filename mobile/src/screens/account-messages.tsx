import { useCallback } from "react";
import { ActivityIndicator, Pressable, ScrollView, Text, View } from "react-native";
import type { NativeStackNavigationProp, NativeStackScreenProps } from "@react-navigation/native-stack";
import { ArrowUpRight, Bell, CalendarDays, Clapperboard, Heart, MessageCircle, MessageSquare, RefreshCw, Send, Settings, type LucideIcon } from "lucide-react-native";
import { Notice } from "../components/ui";
import { useDesktopLayout } from "../components/desktop-layout";
import { workspace, WorkspaceHeading } from "../components/desktop-workspace";
import { CreatorInbox } from "../components/inbox";
import { useZiipa } from "../provider";
import { commentActivityTitle, notificationActivityDestination, notificationActivityTitle } from "../lib/account-messages";
import { useNotificationMessages } from "../lib/use-account-messages";
import type { RootStack } from "../lib/types";
import { color, font, styles } from "../theme";

type Navigation = Pick<NativeStackNavigationProp<RootStack>, "navigate">;
const dateLabel = (value: string) => new Date(value).toLocaleString();

export function InboxScreen({ navigation, route }: NativeStackScreenProps<RootStack, "Inbox">) {
  const clearRecipient = useCallback(() => navigation.setParams({ recipientId: undefined }), [navigation]);
  const clearFeedback = useCallback(() => navigation.setParams({ tab: undefined }), [navigation]);
  return <InboxContent navigation={navigation} recipientId={route.params?.recipientId} onRecipientOpened={clearRecipient}
    openFeedback={route.params?.tab === "feedback"} onFeedbackOpened={clearFeedback} />;
}

/** Keeps the older Utility/inbox route available. */
export function InboxContent({ navigation, recipientId, onRecipientOpened, openFeedback, onFeedbackOpened }: {
  navigation: Navigation;
  recipientId?: number;
  onRecipientOpened?: () => void;
  openFeedback?: boolean;
  onFeedbackOpened?: () => void;
}) {
  return <CreatorInbox recipientId={recipientId} onRecipientOpened={onRecipientOpened}
    openFeedback={openFeedback} onFeedbackOpened={onFeedbackOpened}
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
  const { activity, commentActivity, loading, markingId, error, unreadNotifications, refresh, markOpened } = useNotificationMessages();
  const rows = [
    ...commentActivity.map((comment) => ({ comment, createdAt: comment.created_at })),
    ...(activity ?? []).map((update) => ({ update, createdAt: update.created_at })),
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
      {!loading && !error && activity && !rows.length && <View style={[styles.panel, { alignItems: "center", paddingVertical: 30, gap: 12 }]}>
        <Bell color={color.muted} size={28} /><Text style={styles.heading}>No notifications yet</Text>
      </View>}
      {rows.map((entry) => {
        const comment = "comment" in entry ? entry.comment : null;
        const update = "update" in entry ? entry.update : null;
        const row = comment ?? update!;
        const title = comment ? commentActivityTitle(comment) : notificationActivityTitle(update!);
        const Icon = comment ? (comment.kind === "like" ? Heart : MessageCircle)
          : update!.kind === "message" ? MessageSquare
          : update!.kind === "calendar" ? CalendarDays
          : update!.kind === "recordings" ? Clapperboard
          : update!.kind === "campaigns" ? Send : MessageCircle;
        const unread = !row.opened_at;
        return <Pressable key={`${comment ? "comment" : "activity"}:${row.id}`} accessibilityRole="button"
          accessibilityLabel={`${title}${unread ? ", new" : ""}. Open ${comment ? "comments" : update!.kind === "message" ? "conversation" : update!.kind.startsWith("feedback") ? "feedback" : "update"}`}
          accessibilityState={{ disabled: !!markingId, busy: markingId === row.id }}
          disabled={!!markingId}
          onPress={async () => {
            if (unread && !(await markOpened(row.id, comment ? "comment" : "activity"))) return;
            if (comment) navigation.navigate("Watch", { itemId: comment.item_id, category: comment.category, openComments: true });
            else {
              const target = notificationActivityDestination(update!);
              if (target.screen === "Inbox") navigation.navigate("Inbox", target.params);
              else if (target.screen === "Administration") navigation.navigate("Administration", target.params);
              else navigation.navigate(target.screen);
            }
          }}
          style={({ pressed }) => [styles.panel, { flexDirection: "row", alignItems: "center", gap: 12, padding: desktop ? 13 : 14,
            borderColor: unread ? color.lime : color.border, opacity: pressed ? 0.7 : 1 }]}>
          {markingId === row.id ? <ActivityIndicator color={color.lime} size="small" /> : <Icon color={unread ? color.lime : color.muted} size={20} />}
          <View style={{ flex: 1, gap: 4 }}>
            <Text style={{ color: color.text, fontFamily: font.semibold }}>{title}</Text>
            <Text style={styles.small}>{dateLabel(row.created_at)}</Text>
          </View>
          {unread && <Text style={{ color: color.lime, fontFamily: font.medium, fontSize: 11 }}>New</Text>}
          <ArrowUpRight color={color.muted} size={18} />
        </Pressable>;
      })}
    </>}
  </ScrollView>;
}
