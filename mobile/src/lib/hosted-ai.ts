import { Alert, Platform } from "react-native";

const title = "Use Cloudflare Workers AI?";
const disclosure =
  "For this reply, share your message and enabled workspace details with Cloudflare. These may include preferences, projects, goals, media titles and tags, IDs and reward points. Media files stay in Ziipa.";

export function requestHostedAI(): Promise<boolean> {
  if (Platform.OS === "web") {
    return Promise.resolve(
      typeof window !== "undefined" && window.confirm(title + "\n\n" + disclosure),
    );
  }
  return new Promise((resolve) => {
    Alert.alert(
      title,
      disclosure,
      [
        { text: "Cancel", style: "cancel", onPress: () => resolve(false) },
        { text: "Allow once", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}
