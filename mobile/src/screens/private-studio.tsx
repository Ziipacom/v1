import { useState } from "react";
import { Alert, Linking, ScrollView, Text, View } from "react-native";
import { Film, LockKeyhole, MessageCircle, Plus, RefreshCw, Settings } from "lucide-react-native";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import { FeedbackToZiipa } from "../components/inbox";
import { Action, IconButton, Notice } from "../components/ui";
import { limitedStoreBeta } from "../lib/config";
import { canEditPrivateCreation } from "../lib/age-eligibility";
import type { RootStack } from "../lib/types";
import { useZiipa } from "../provider";
import { styles, useTheme } from "../theme";

export function PrivateStudioScreen({ navigation }: NativeStackScreenProps<RootStack, "Studio">) {
  useTheme();
  const { session, data, error, refreshing, refresh } = useZiipa();
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const creations = data.drafts.filter(
    (item) => canEditPrivateCreation(item, session?.user.id),
  );

  return <ScrollView style={styles.screen} contentContainerStyle={styles.page}>
    <View style={styles.between}>
      <Text accessibilityRole="header" style={styles.title}>Your studio</Text>
      <View style={styles.row}>
        <IconButton icon={MessageCircle} label="Feedback to Ziipa" onPress={() => setFeedbackOpen(true)} />
        <IconButton icon={Settings} label="Account settings" onPress={() => navigation.navigate("Settings")} />
      </View>
    </View>
    <Action icon={Plus} title="New creation" onPress={() => navigation.navigate("Composer")} />
    {session?.user.age_band === "unknown" &&
      <Action
        secondary
        icon={LockKeyhole}
        title="Confirm your age"
        onPress={() => {
          if (!limitedStoreBeta) {
            navigation.navigate("Settings");
            return;
          }
          void Linking.openURL("https://ziipa.com/portal").catch(() =>
            Alert.alert("Couldn't open Ziipa", "Visit ziipa.com/portal to confirm your age."),
          );
        }}
      />}
    <View style={styles.between}>
      <Text accessibilityRole="header" style={styles.heading}>Private creations</Text>
      <IconButton
        icon={RefreshCw}
        label="Refresh private creations"
        disabled={refreshing}
        onPress={() => void refresh()}
      />
    </View>
    {!!error && <Notice error text={error} />}
    {!creations.length && !refreshing && <Text style={styles.small}>No private creations yet.</Text>}
    {creations.map((item) => <Action
      key={item.id}
      icon={Film}
      secondary
      title={item.title}
      onPress={() => navigation.navigate("Composer", { item })}
    />)}
    {feedbackOpen && <FeedbackToZiipa onClose={() => setFeedbackOpen(false)} />}
  </ScrollView>;
}
