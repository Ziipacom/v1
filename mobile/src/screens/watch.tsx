import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FlatList,
  Image,
  Pressable,
  ScrollView,
  Share,
  Text,
  View,
} from "react-native";
import type { ReactNode } from "react";
import { useFocusEffect } from "@react-navigation/native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { LinearGradient } from "expo-linear-gradient";
import type { NativeStackScreenProps } from "@react-navigation/native-stack";
import {
  ArrowLeft,
  Bookmark,
  ChevronDown,
  ChevronUp,
  Heart,
  Menu,
  MessageCircle,
  MoreHorizontal,
  Music2,
  Pause,
  Play,
  Plus,
  Scissors,
  Share2,
  UserRound,
  Volume2,
  VolumeX,
} from "lucide-react-native";
import { CategoryDock, FloatButton, Sheet } from "../components/floating";
import { Action, Cover, Field, Notice } from "../components/ui";
import { useDesktopLayout } from "../components/desktop-layout";
import { ReelMedia } from "../components/reel-media";
import { PhotoSteps } from "../components/photo-steps";
import { RemixAttribution, RemixPanel } from "../components/remix-panel";
import { useDevicePreferences } from "../components/device-preferences";
import { inCreativeWorld, pageAtOffset } from "../lib/domain";
import { creatorGalleryItems } from "../lib/gallery";
import { creatorProfileParams } from "../lib/profile-collections";
import { useProfileImageSource } from "../lib/profile-image-source";
import { useProfileCollections } from "../lib/use-profile-collections";
import { useZiipa } from "../provider";
import type { Category, Comment, Item, RootStack } from "../lib/types";
import { color, font, styles, themedStyles } from "../theme";

export function WatchScreen({
  route,
  navigation,
}: NativeStackScreenProps<RootStack, "Watch">) {
  const { data, guest, session, api, toggle } = useZiipa();
  const {
    preferences: devicePreferences,
    ready: deviceReady,
    reducedMotion,
  } = useDevicePreferences();
  const autoplay = deviceReady && devicePreferences.autoplay && !reducedMotion;
  const { desktop } = useDesktopLayout();
  const insets = useSafeAreaInsets();
  const creatorId = route.params?.creatorId;
  const fromCreator = creatorId !== undefined;
  const category = route.params?.category ?? (fromCreator ? "all" : "music");
  const profile = useProfileCollections(creatorId, fromCreator);
  const requestedIdentity = useMemo(
    () => ({}),
    [route.params?.itemId, session?.access_token, creatorId],
  );
  const [remotePost, setRemotePost] = useState<{
    identity: object;
    item: Item;
  } | null>(null);
  const [postLoadError, setPostLoadError] = useState<{
    identity: object;
    text: string;
  } | null>(null);
  const localPost = fromCreator
    ? undefined
    : [...data.items, ...data.drafts].find((post) => post.id === route.params?.itemId);
  useEffect(() => {
    let active = true;
    const id = route.params?.itemId;
    if (id && !fromCreator && !localPost && !guest && session) {
      void api<Item>(`/api/creator/items/${encodeURIComponent(id)}`)
        .then((item) => {
          if (item.category === "nft") throw new Error("Creation unavailable");
          if (active) setRemotePost({ identity: requestedIdentity, item });
        })
        .catch(() => {
          if (active)
            setPostLoadError({
              identity: requestedIdentity,
              text: "This creation is no longer available to your account.",
            });
        });
    }
    return () => {
      active = false;
    };
  }, [api, requestedIdentity, fromCreator, !!localPost, guest]);
  const requestedPost =
    localPost ||
    (remotePost?.identity === requestedIdentity ? remotePost.item : null);
  const items = useMemo(() => {
    const requestedId = route.params?.itemId;
    if (fromCreator) {
      const collection = profile.value;
      const gallery = creatorGalleryItems(collection, creatorId, category);
      if (!requestedId || gallery.some((post) => post.id === requestedId)) return gallery;

      // The profile collection is capped. An older published item can still open from its owner's profile.
      if (session?.user.id === creatorId && collection?.creator.id === creatorId) {
        const requested = creatorGalleryItems(
          { ...collection, items: data.drafts.filter((post) => post.id === requestedId) },
          creatorId,
          category,
        );
        if (requested.length) return [...requested, ...gallery];
      }
      return [];
    }
    if (requestedId && !requestedPost) return [];
    const all = category === "all"
      ? data.items
      : data.items.filter((item) => inCreativeWorld(item, category));
    return requestedPost && !all.some((item) => item.id === requestedPost.id)
      ? [requestedPost, ...all]
      : all;
  }, [
    fromCreator, profile.value, creatorId, category, route.params?.itemId,
    data.items, data.drafts, requestedPost, session?.user.id,
  ]);
  const start = Math.max(
    0,
    items.findIndex((i) => i.id === route.params?.itemId),
  );
  const [index, setIndex] = useState(start);
  const [photoSelection, setPhotoSelection] = useState({
    postId: "",
    index: 0,
  });
  const [height, setHeight] = useState(0);
  const list = useRef<FlatList<Item>>(null);
  const [paused, setPaused] = useState(!autoplay);
  const [muted, setMuted] = useState(devicePreferences.startMuted);
  useEffect(() => setPaused(!autoplay), [autoplay]);
  useEffect(
    () => setMuted(devicePreferences.startMuted),
    [devicePreferences.startMuted],
  );
  const [panel, setPanel] = useState<"comments" | "more" | "remix" | null>(
    null,
  );
  const [body, setBody] = useState("");
  const [comments, setComments] = useState<Comment[]>([]);
  const [sampleComments, setSampleComments] = useState<
    Record<string, Comment[]>
  >({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const item = items[index];
  const photoIndex =
    photoSelection.postId === item?.id &&
    photoSelection.index <= (item?.photo_ids?.length || 0)
      ? photoSelection.index
      : 0;
  const selectedPhotoId = item?.photo_ids?.[photoIndex - 1];
  const openCreator = (post: Item) => {
    const params = creatorProfileParams(post);
    if (params) navigation.navigate("Profile", params);
    else setError("This sample has no public Ziipa creator profile.");
  };
  useEffect(() => {
    setIndex(start);
    setPaused(!autoplay);
    setMuted(devicePreferences.startMuted);
    if (height)
      list.current?.scrollToOffset({ offset: start * height, animated: false });
  }, [
    height,
    category,
    creatorId,
    route.params?.itemId,
    start,
    autoplay,
    devicePreferences.startMuted,
  ]);
  useEffect(() => {
    if (panel !== "comments" || !item) return;
    setError("");
    setBody("");
    if (guest) {
      setComments(sampleComments[item.id] || []);
      return;
    }
    let live = true;
    api<Comment[]>(`/api/creator/items/${item.id}/comments`)
      .then((result) => {
        if (live) setComments(result);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, [panel, item?.id, guest, api, sampleComments]);
  async function react(key: "liked" | "saved") {
    if (!item || busy) return;
    setBusy(true);
    try {
      await toggle(key, item.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function comment() {
    if (!body.trim() || !item || busy) return;
    setBusy(true);
    setError("");
    try {
      if (guest) {
        const entry: Comment = {
          id: `sample-${Date.now()}`,
          creator: "You · preview",
          creator_id: 0,
          body: body.trim(),
        };
        setSampleComments((old) => ({
          ...old,
          [item.id]: [entry, ...(old[item.id] || [])],
        }));
      } else {
        const entry = await api<Comment>(
          `/api/creator/items/${item.id}/comments`,
          {
            body: body.trim(),
          },
        );
        setComments((old) => [entry, ...old]);
      }
      setBody("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function page(direction: number) {
    if (!height) return;
    const next = Math.max(0, Math.min(items.length - 1, index + direction));
    list.current?.scrollToOffset({ offset: next * height, animated: true });
  }
  const viewer = (
    <View
      style={[styles.screen, { backgroundColor: "#000000" }]}
      onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
    >
      {height > 0 && items.length > 0 && (
        <FlatList
          ref={list}
          data={items}
          keyExtractor={(i) => i.id}
          pagingEnabled
          snapToInterval={height}
          snapToAlignment="start"
          disableIntervalMomentum
          decelerationRate="fast"
          showsVerticalScrollIndicator={false}
          initialScrollIndex={start}
          getItemLayout={(_, i) => ({
            length: height,
            offset: i * height,
            index: i,
          })}
          initialNumToRender={2}
          windowSize={3}
          maxToRenderPerBatch={2}
          scrollEventThrottle={50}
          onScroll={(e) => {
            const next = pageAtOffset(
              e.nativeEvent.contentOffset.y,
              height,
              items.length,
            );
            if (next !== index) {
              setIndex(next);
              setPaused(!autoplay);
              setMuted(devicePreferences.startMuted);
              setError("");
            }
          }}
          renderItem={({ item: post, index: i }) => (
            <View
              style={{ height, overflow: "hidden" }}
              accessibilityElementsHidden={i !== index}
              importantForAccessibility={
                i === index ? "auto" : "no-hide-descendants"
              }
              aria-hidden={i !== index}
            >
              <ReelMedia
                item={
                  i === index && selectedPhotoId
                    ? {
                        ...post,
                        cover: `/api/creator/media/${selectedPhotoId}`,
                      }
                    : post
                }
                active={i === index}
                paused={paused || !!panel}
                muted={muted}
              />
              <LinearGradient
                pointerEvents="none"
                colors={["#100A2488", "#0000", "#0000", "#10091AED"]}
                locations={[0, 0.25, 0.45, 1]}
                style={{ position: "absolute", inset: 0 }}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  post.media_url
                    ? paused
                      ? "Play media"
                      : "Pause media"
                    : "View collection details"
                }
                onPress={() =>
                  post.media_url ? setPaused(!paused) : setPanel("more")
                }
                style={{
                  position: "absolute",
                  top: 92,
                  bottom: (desktop ? 160 : 240) + insets.bottom,
                  left: 0,
                  right: 72,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {post.media_url && paused && (
                  <Play
                    size={56}
                    color="white"
                    fill="#FFFFFF55"
                    strokeWidth={1}
                  />
                )}
              </Pressable>
              <View
                pointerEvents="box-none"
                style={{
                  position: "absolute",
                  left: 22,
                  right: 82,
                  bottom: (desktop ? 28 : 117) + insets.bottom,
                  gap: 9,
                }}
              >
                {i === index && (
                  <PhotoSteps
                    index={photoIndex}
                    count={(post.photo_ids?.length || 0) + 1}
                    onChange={(next) =>
                      setPhotoSelection({ postId: post.id, index: next })
                    }
                  />
                )}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Open creator profile for ${post.creator}`}
                  onPress={() => openCreator(post)}
                >
                  <Text
                    style={{
                      color: "#D0C2E3",
                      fontSize: 10,
                      letterSpacing: 1.3,
                      fontFamily: font.medium,
                    }}
                  >
                    {post.demo
                      ? post.media_url
                        ? "SAMPLE FILM"
                        : post.label.toUpperCase()
                      : "CREATOR POST"}
                  </Text>
                  <Text
                    style={{
                      color: "white",
                      fontFamily: font.semibold,
                      fontSize: 17,
                    }}
                  >
                    @{post.creator.toLowerCase().replace(/\s+/g, ".")}
                  </Text>
                </Pressable>
                <Text
                  numberOfLines={2}
                  style={{
                    color: "white",
                    fontFamily: font.medium,
                    fontSize: 23,
                    lineHeight: 27,
                  }}
                >
                  {post.title}
                </Text>
                <Text
                  numberOfLines={1}
                  style={{
                    color: "#E7DCF5",
                    fontFamily: font.regular,
                    fontSize: 12,
                  }}
                >
                  {post.tags.map((t) => `#${t}`).join("  ")}
                </Text>
                {i === index && (
                  <RemixAttribution
                    item={post}
                    onDark
                    onViewItem={(id) =>
                      navigation.navigate("Watch", { itemId: id })
                    }
                  />
                )}
                <View
                  style={{ flexDirection: "row", alignItems: "center", gap: 7 }}
                >
                  <Music2 size={13} color="#DDD" />
                  <Text
                    style={{
                      color: "#DBD1E6",
                      fontFamily: font.regular,
                      fontSize: 11,
                    }}
                  >
                    {post.media_url
                      ? "Original film audio · tap sound to unmute"
                      : "Photo collection · no audio"}
                  </Text>
                </View>
              </View>
            </View>
          )}
        />
      )}
      <View
        style={{
          position: "absolute",
          top: insets.top + 12,
          left: 10,
          right: 12,
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <FloatButton
          media
          label="Back to discovery"
          icon={ArrowLeft}
          plain
          onPress={() => navigation.goBack()}
        />
        <View style={{ alignItems: "center", gap: 4 }}>
          <Text
            style={{ color: "white", fontFamily: font.semibold, fontSize: 16 }}
          >
            For you
          </Text>
          <View style={{ width: 25, height: 2, backgroundColor: "white" }} />
        </View>
        <FloatButton
          media
          label="Open Studio"
          icon={Menu}
          plain
          onPress={() => navigation.navigate("Studio", { category: category === "all" ? undefined : category })}
        />
      </View>
      {!!item && (
        <View
          style={{
            position: "absolute",
            right: 12,
            bottom: (desktop ? 48 : 133) + insets.bottom,
            alignItems: "center",
            gap: 14,
          }}
        >
          <FloatButton
            media
            label={`Open creator profile for ${item.creator}`}
            onPress={() => openCreator(item)}
          >
            <CreatorPostAvatar item={item} />
          </FloatButton>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              data.preferences.liked.includes(item.id)
                ? "Unlike creation"
                : "Like creation"
            }
            accessibilityState={{
              selected: data.preferences.liked.includes(item.id),
              disabled: busy,
            }}
            disabled={busy}
            onPress={() => void react("liked")}
            style={w.rail}
          >
            <Heart
              size={30}
              strokeWidth={1.6}
              fill={
                data.preferences.liked.includes(item.id)
                  ? "#FF5A87"
                  : "#FFFFFF16"
              }
              color={
                data.preferences.liked.includes(item.id) ? "#FF5A87" : "white"
              }
            />
            <Text style={w.label}>
              {data.preferences.liked.includes(item.id) ? "Liked" : "Like"}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Comments"
            onPress={() => setPanel("comments")}
            style={w.rail}
          >
            <MessageCircle size={29} color="white" strokeWidth={1.6} />
            <Text style={w.label}>Chat</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              data.preferences.saved.includes(item.id)
                ? "Unsave creation"
                : "Save creation"
            }
            accessibilityState={{
              selected: data.preferences.saved.includes(item.id),
              disabled: busy,
            }}
            disabled={busy}
            onPress={() => void react("saved")}
            style={w.rail}
          >
            <Bookmark
              size={27}
              color="white"
              fill={data.preferences.saved.includes(item.id) ? "white" : "none"}
              strokeWidth={1.6}
            />
            <Text style={w.label}>
              {data.preferences.saved.includes(item.id) ? "Saved" : "Save"}
            </Text>
          </Pressable>
          <FloatButton
            media
            label="More actions"
            icon={MoreHorizontal}
            plain
            onPress={() => setPanel("more")}
          />
          <FloatButton
            media
            label="Create a remix"
            icon={Plus}
            active
            onPress={() => setPanel("remix")}
          />
        </View>
      )}
      <View
        style={{
          position: "absolute",
          right: 12,
          top: insets.top + 70,
          gap: 4,
        }}
      >
        {item?.media_url && (
          <>
            <FloatButton
              media
              label={muted ? "Unmute video" : "Mute video"}
              icon={muted ? VolumeX : Volume2}
              plain
              onPress={() => setMuted(!muted)}
            />
            <FloatButton
              media
              label={paused ? "Play video" : "Pause video"}
              icon={paused ? Play : Pause}
              plain
              onPress={() => setPaused(!paused)}
            />
          </>
        )}
        {index > 0 && (
          <FloatButton
            media
            label="Previous video"
            icon={ChevronUp}
            plain
            onPress={() => page(-1)}
          />
        )}
        {index < items.length - 1 && (
          <FloatButton
            media
            label="Next video"
            icon={ChevronDown}
            plain
            onPress={() => page(1)}
          />
        )}
      </View>
      {!items.length && (
        <View
          style={{
            position: "absolute",
            inset: 0,
            alignItems: "center",
            justifyContent: "center",
            padding: 30,
          }}
        >
          <Text style={styles.heading}>
            {fromCreator
              ? profile.loading
                ? "Loading creator Gallery…"
                : profile.error || "No creations available in this Gallery"
              : route.params?.itemId
              ? postLoadError?.identity === requestedIdentity
                ? postLoadError.text
                : "Loading creation…"
              : "No creations yet"}
          </Text>
          <Text style={styles.body}>Choose another creative world below.</Text>
        </View>
      )}
      {!!error && !panel && (
        <View
          style={{
            position: "absolute",
            top: insets.top + 65,
            left: 20,
            right: 67,
          }}
        >
          <Notice text={error} error />
        </View>
      )}
      <CategoryDock
        selected={category}
        onSelect={(id) => {
          if (id === "store") {
            navigation.navigate("Store", creatorId ? { sellerId: creatorId } : undefined);
            return;
          }
          navigation.setParams({ itemId: undefined, category: id });
          setIndex(0);
        }}
        onInbox={() => navigation.navigate("Utility", { kind: "inbox" })}
      />
      {panel && panel !== "remix" && item && (
        <Sheet
          title={panel === "comments" ? "The conversation" : "Make it your own"}
          onClose={() => setPanel(null)}
          footer={
            panel === "comments" ? (
              <View style={{ gap: 8 }}>
                {!!error && <Notice text={error} error />}
                <Field
                  label="Add a comment"
                  value={body}
                  onChangeText={setBody}
                  maxLength={1000}
                  multiline
                  placeholder="Share a little good energy…"
                  style={{ minHeight: 48, maxHeight: 66, paddingVertical: 9 }}
                />
                <Action
                  title={guest ? "Add sample comment" : "Post comment"}
                  onPress={() => void comment()}
                  disabled={!body.trim()}
                  busy={busy}
                />
              </View>
            ) : undefined
          }
        >
          {panel === "comments" ? (
            <>
              {guest && (
                <Text style={styles.small}>
                  Sample comments stay in this preview. Nothing is posted
                  publicly.
                </Text>
              )}
              {comments.length ? (
                comments.map((c) => (
                  <View key={c.id} style={{ gap: 5, paddingVertical: 8 }}>
                    <Text style={{ color: "white", fontFamily: font.semibold }}>
                      {c.creator}
                    </Text>
                    <Text style={styles.body}>{c.body}</Text>
                  </View>
                ))
              ) : (
                <Text style={styles.body}>Start the conversation.</Text>
              )}
            </>
          ) : (
            <>
              <Text style={styles.body}>{item.description}</Text>
              <Action
                title="Remix this idea"
                icon={Scissors}
                onPress={() => {
                  setPanel("remix");
                }}
              />
              <Action
                title="Share title"
                icon={Share2}
                secondary
                onPress={() => {
                  void Share.share({
                    message: `${item.title} — ${item.creator} on Ziipa. https://ziipa.com`,
                  }).catch((e) => setError(e.message));
                }}
              />
              <Action
                title="Details, reporting & safety"
                secondary
                onPress={() => {
                  setPanel(null);
                  navigation.navigate("Post", { item });
                }}
              />
              <Action
                title="Your feed rules"
                secondary
                onPress={() => {
                  setPanel(null);
                  navigation.navigate("Feeds");
                }}
              />
              {session?.user.id === item.creator_id && (
                <Action
                  title="Edit this creation"
                  secondary
                  onPress={() => {
                    setPanel(null);
                    navigation.navigate("Composer", { item });
                  }}
                />
              )}
            </>
          )}
          {panel !== "comments" && !!error && <Notice text={error} error />}
        </Sheet>
      )}
      {panel === "remix" && item && (
        <RemixPanel
          item={item}
          onClose={() => setPanel(null)}
          onSignIn={() => {
            setPanel(null);
            navigation.navigate("Login");
          }}
          onOpenDraft={(draft) => {
            setPanel(null);
            navigation.navigate("Composer", { item: draft });
          }}
          onViewItem={(id) => {
            setPanel(null);
            navigation.navigate("Watch", { itemId: id });
          }}
        />
      )}
    </View>
  );
  return desktop ? (
    <DesktopWatchLayout
      item={item}
      navigation={navigation}
      onCreator={openCreator}
      creatorScope={fromCreator ? { id: creatorId, category: route.params?.category, items } : undefined}
    >
      {viewer}
    </DesktopWatchLayout>
  ) : (
    viewer
  );
}

function CreatorPostAvatar({ item }: { item: Item }) {
  const { api, data, guest, session } = useZiipa();
  const creatorId = creatorProfileParams(item)?.creatorId;
  const token = session?.access_token;
  const own = !!creatorId && creatorId === session?.user.id;
  const identity = useMemo(() => ({}), [creatorId, token]);
  const [remote, setRemote] = useState<{
    identity: object;
    path: string | null;
  } | null>(null);
  const [failed, setFailed] = useState<object | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (guest || own || !creatorId || !token) return;
      let active = true;
      void api<{ avatar_url: string | null }>(
        `/api/creator/profiles/${creatorId}/avatar`,
      )
        .then(({ avatar_url }) => {
          if (active) setRemote({ identity, path: avatar_url });
        })
        .catch(() => {
          if (active) setRemote({ identity, path: null });
        });
      return () => {
        active = false;
      };
    }, [api, creatorId, guest, identity, own, token]),
  );
  const avatarPath = own
    ? data.profile?.avatar_url
    : remote?.identity === identity
      ? remote.path
      : null;
  const source = useProfileImageSource(avatarPath, token);
  const imageIdentity = useMemo(() => ({}), [identity, remote, source]);
  const currentImage = useRef(imageIdentity);
  currentImage.current = imageIdentity;
  return source && imageIdentity !== failed ? (
    <Image
      source={source}
      onError={() => {
        if (currentImage.current === imageIdentity) setFailed(imageIdentity);
      }}
      resizeMode="cover"
      style={{ width: 40, height: 40, borderRadius: 20 }}
    />
  ) : (
    <UserRound size={24} color="white" strokeWidth={1.65} />
  );
}

function DesktopWatchLayout({
  item,
  navigation,
  onCreator,
  creatorScope,
  children,
}: {
  item?: Item;
  onCreator: (item: Item) => void;
  navigation: NativeStackScreenProps<RootStack, "Watch">["navigation"];
  creatorScope?: { id: number; category?: Category; items: Item[] };
  children: ReactNode;
}) {
  const { contentWidth } = useDesktopLayout();
  const { data } = useZiipa();
  const [area, setArea] = useState({ width: contentWidth, height: 660 });
  const width = area.width || contentWidth;
  const contextWidth = width >= 1100 ? 360 : 280;
  const stageWidth = Math.min(
    430,
    Math.max(292, ((area.height - 48) * 9) / 16),
    Math.max(292, width - contextWidth - 76),
  );
  const related = item
    ? (creatorScope?.items ?? data.items)
        .filter(
          (post) =>
            post.id !== item.id &&
            !post.demo &&
            post.visibility === "published" &&
            post.category === item.category,
        )
        .slice(0, 3)
    : [];
  return (
    <View
      style={styles.screen}
      onLayout={(event) => setArea(event.nativeEvent.layout)}
    >
      <ScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1 }}
        contentContainerStyle={desktopWatch.page}
        showsVerticalScrollIndicator={false}
      >
        <View style={desktopWatch.row}>
          <View
            style={[
              desktopWatch.stage,
              { width: stageWidth, height: (stageWidth * 16) / 9 },
            ]}
          >
            {children}
          </View>
          <View style={[desktopWatch.context, { width: contextWidth }]}>
            <View style={{ gap: 12 }}>
              <Text style={styles.eyebrow}>
                {item?.visibility === "draft"
                  ? "YOUR PRIVATE DRAFT"
                  : item?.demo
                    ? "SAMPLE PREVIEW"
                    : "NOW PLAYING"}
              </Text>
              <Text accessibilityRole="header" style={desktopWatch.title}>
                {item?.title || "Your next inspiration"}
              </Text>
              {item && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Open creator profile for ${item.creator}`}
                  onPress={() => onCreator(item)}
                >
                  <Text style={desktopWatch.creator}>{item.creator}</Text>
                </Pressable>
              )}
              {!!item?.description && (
                <Text style={styles.body}>{item.description}</Text>
              )}
              {!!item?.tags.length && (
                <View style={desktopWatch.tags}>
                  {item.tags.map((tag) => (
                    <Pressable
                      key={tag}
                      accessibilityRole="button"
                      accessibilityLabel={`Explore ${tag}`}
                      onPress={() =>
                        navigation.navigate("Main", { query: tag })
                      }
                      style={desktopWatch.tag}
                    >
                      <Text style={styles.small}>#{tag}</Text>
                    </Pressable>
                  ))}
                </View>
              )}
            </View>
            <Action
              title="Back to Explore"
              secondary
              onPress={() => navigation.navigate("Main")}
            />
            {item && (
              <Action
                title="Details, reporting & safety"
                secondary
                onPress={() => navigation.navigate("Post", { item })}
              />
            )}
            {!!related.length && (
              <View style={{ gap: 14, marginTop: 8 }}>
                <Text style={desktopWatch.helpTitle}>More to explore</Text>
                {related.map((post) => (
                  <Pressable
                    key={post.id}
                    accessibilityRole="button"
                    accessibilityLabel={`Watch ${post.title}`}
                    onPress={() =>
                      navigation.navigate("Watch", {
                        itemId: post.id,
                        category: creatorScope ? creatorScope.category : post.category,
                        ...(creatorScope && { creatorId: creatorScope.id }),
                      })
                    }
                    style={desktopWatch.related}
                  >
                    <Cover
                      item={post}
                      style={{ width: 62, height: 76, borderRadius: 10 }}
                    />
                    <View style={{ flex: 1, gap: 6 }}>
                      <Text numberOfLines={2} style={desktopWatch.relatedTitle}>
                        {post.title}
                      </Text>
                      <Text numberOfLines={1} style={styles.small}>
                        {post.creator}
                      </Text>
                    </View>
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}
const desktopWatch = themedStyles(() => ({
  page: { flexGrow: 1, alignItems: "center", padding: 24 },
  row: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "center",
    gap: 28,
    width: "100%",
    maxWidth: 1120,
  },
  stage: {
    overflow: "hidden",
    borderRadius: 22,
    borderWidth: 1,
    borderColor: color.border,
    backgroundColor: "#090610",
    flexShrink: 0,
  },
  context: { gap: 20, paddingVertical: 10, flexShrink: 0 },
  title: {
    color: color.text,
    fontFamily: font.semibold,
    fontSize: 27,
    lineHeight: 33,
    letterSpacing: -0.5,
  },
  creator: { color: color.lime, fontFamily: font.medium, fontSize: 16 },
  tags: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  tag: {
    borderRadius: 20,
    borderWidth: 1,
    borderColor: color.border,
    paddingVertical: 7,
    paddingHorizontal: 12,
  },
  helpTitle: { color: color.text, fontFamily: font.semibold, fontSize: 16 },
  related: { flexDirection: "row", alignItems: "center", gap: 12 },
  relatedTitle: {
    color: color.text,
    fontFamily: font.medium,
    fontSize: 15,
    lineHeight: 20,
  },
}));
const w = {
  rail: {
    alignItems: "center" as const,
    justifyContent: "center" as const,
    minWidth: 44,
    minHeight: 49,
    gap: 3,
  },
  label: { color: "white", fontFamily: font.medium, fontSize: 10 },
};
