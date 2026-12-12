import { useState } from "react";
import { FlatList, Pressable, Text, View, useWindowDimensions, type ViewToken } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MessageCircle, Plus, RefreshCw, Settings } from "lucide-react-native";
import { GalleryStillPreview } from "../components/gallery-still-preview";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { FeedbackToZiipa } from "../components/inbox";
import { Action, IconButton, Notice } from "../components/ui";
import { canEditPrivateCreation } from "../lib/age-eligibility";
import type { Item, RootStack } from "../lib/types";
import { useZiipa } from "../provider";
import { color, font, styles, useTheme } from "../theme";

export function PrivateStudioScreen({ navigation }: NativeStackScreenProps<RootStack, "Studio">) {
  useTheme();
  const insets = useSafeAreaInsets();
  const { width, fontScale } = useWindowDimensions();
  const columns = Math.max(1, Math.min(5, Math.floor((width - 26) / (150 * Math.min(fontScale, 1.5)))));
  const [visible, setVisible] = useState<Set<string>>(new Set());
  const [trackVisible] = useState(() => ({ viewableItems }: { viewableItems: ViewToken<Item>[] }) =>
    setVisible(new Set(viewableItems.map(entry => entry.item.id))));
  const { session, data, error, refreshing, refresh } = useZiipa();
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const creations = data.drafts.filter(
    (item) => canEditPrivateCreation(item, session?.user.id),
  );

  return <View style={[styles.screen, { paddingTop: insets.top }]}>
    <FlatList
      key={columns}
      numColumns={columns}
      data={creations}
      keyExtractor={item => item.id}
      onViewableItemsChanged={trackVisible}
      extraData={visible}
      contentContainerStyle={{ padding: 14, paddingBottom: insets.bottom + 20, maxWidth: 1120, width: "100%", alignSelf: "center" }}
      ListHeaderComponent={<View style={{ gap: 16, padding: 6 }}>
        <View style={styles.between}>
          <Text accessibilityRole="header" style={[styles.title, { flex: 1, fontSize: 30 }]}>Your studio</Text>
          <View style={styles.row}>
            <IconButton icon={MessageCircle} label="Feedback to Ziipa" onPress={() => setFeedbackOpen(true)} />
            <IconButton icon={Settings} label="Account settings" onPress={() => navigation.navigate("Settings")} />
          </View>
        </View>
        <Action icon={Plus} title="New creation" onPress={() => navigation.navigate("Composer")} />
        <View style={styles.between}>
          <Text accessibilityRole="header" style={[styles.heading, { flex: 1 }]}>Private creations</Text>
          <IconButton
            icon={RefreshCw}
            label="Refresh private creations"
            disabled={refreshing}
            onPress={() => void refresh()}
          />
        </View>
        {!!error && <Notice error text={error} />}
        {!creations.length && !refreshing && <Text style={styles.small}>No private creations yet.</Text>}
      </View>}
      renderItem={({ item }) => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={'Edit ' + item.title}
          onPress={() => navigation.navigate("Composer", { item })}
          style={({ pressed }) => ({ width: (100 / columns + "%") as `${number}%`, padding: 6, opacity: pressed ? 0.72 : 1 })}
        >
          <View style={{ overflow: "hidden", borderRadius: 14, backgroundColor: color.panel, borderWidth: 1, borderColor: color.border }}>
            <View style={{ width: "100%", aspectRatio: 1.2, overflow: "hidden", backgroundColor: color.raised }}>
              <GalleryStillPreview item={item} enabled={visible.has(item.id)} />
            </View>
            <Text numberOfLines={2} style={{ fontSize: 14, lineHeight: 18, color: color.text, fontFamily: font.medium, padding: 11, minHeight: 58 }}>
              {item.title}
            </Text>
          </View>
        </Pressable>
      )}
    />
    {feedbackOpen && <FeedbackToZiipa onClose={() => setFeedbackOpen(false)} />}
  </View>;
}
