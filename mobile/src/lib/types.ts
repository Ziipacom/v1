import type { AgeBand } from "./age-eligibility";

export type Category = "video" | "music" | "games" | "live" | "nft" | "store";
export type Caption = { start: number; end: number; text: string };
export type TimelineClip = {
  id: string;
  start: number;
  end: number;
  speed?: 0.5 | 1 | 1.5 | 2;
};
export type EditTimeline = { version: 1; clips: TimelineClip[] };
export type VisualEffect =
  "none" | "vivid" | "mono" | "warm" | "cool" | "fade" | "cinema";
export type Overlay = {
  id: string;
  text: string;
  position: "top" | "center" | "bottom";
  theme: "light" | "dark" | "purple" | "lime";
  /** Optional box-center coordinates in the contained media, not its letterbox. */
  x?: number | null;
  y?: number | null;
  scale?: number | null;
  /** Half-open interval in seconds on the edited output, not the source. */
  start?: number | null;
  end?: number | null;
};
export type Soundtrack = {
  media_id: string | null;
  name: string;
  volume: number;
  start: number;
  /** Only locally registered sample-draft audio. Never sent in ItemInput. */
  local_uri?: string;
};
export type SocialProvider =
  "bluesky" | "facebook" | "instagram" | "tiktok" | "twitch" | "youtube";
export type SocialConnection = {
  provider: SocialProvider;
  revision?: string | null;
  snapshot_expires_at?: string | null;
  selected_import_target_id?: string | null;
  name: string;
  capability: string;
  status: "connected" | "linked" | "disconnected" | "action_required";
  handle: string;
  configured: boolean;
  can_publish?: boolean;
};
export type Distribution = {
  id: string;
  item_id: string;
  provider: SocialProvider;
  status:
    | "connection_required"
    | "provider_setup_required"
    | "unsupported_media"
    | "queued"
    | "published"
    | "failed";
  detail: string;
  external_url: string;
  updated_at: string;
};
export type Item = {
  id: string;
  title: string;
  description: string;
  category: Category;
  creator: string;
  creator_id?: number;
  tags: string[];
  city: string;
  cover: string;
  media_url: string | null;
  media_id?: string | null;
  /** Additional photos in display order. The first photo is the main media. */
  photo_ids?: string[];
  /** Device-only attachments for guest preview drafts. */
  local_photo_uris?: string[];
  content_type?: string | null;
  demo: boolean;
  label: string;
  visibility?: "draft" | "published" | "hidden";
  trim_start?: number;
  trim_end?: number | null;
  captions?: Caption[];
  /** Private source cues returned only to the owner for re-editing. */
  caption_source_cues?: Caption[] | null;
  timeline?: EditTimeline | null;
  visual_effect?: VisualEffect;
  price_cents?: number | null;
  remix_of?: string | null;
  overlays?: Overlay[];
  soundtrack?: Soundtrack | null;
  distribution_targets?: SocialProvider[];
  distribution?: Distribution[];
  created_at?: string;
};
export type ItemInput = Pick<
  Item,
  "title" | "description" | "category" | "tags" | "city"
> & {
  visibility: "draft" | "published";
  media_id: string | null;
  photo_ids?: string[];
  trim_start: number;
  trim_end: number | null;
  captions: Caption[];
  caption_source_cues?: Caption[] | null;
  timeline?: EditTimeline | null;
  visual_effect?: VisualEffect;
  price_cents: number | null;
  remix_of: string | null;
  overlays: Overlay[];
  soundtrack: Soundtrack | null;
  distribution_targets: SocialProvider[];
};
export type Preferences = {
  saved: string[];
  liked: string[];
  muted_words: string[];
  blocked_creators: string[];
  blocked_user_ids: number[];
  show_demos: boolean;
};
export type FeedInput = {
  name: string;
  category: Category | "all";
  tag: string;
  city: string;
  creator: string;
  shared: boolean;
};
export type Feed = FeedInput & { id: string; owner_name?: string };
export type Bootstrap = {
  profile?: ProfileImages;
  items: Item[];
  drafts: Item[];
  preferences: Preferences;
  feeds: Feed[];
  community_feeds: Feed[];
  connections: SocialConnection[];
  distributions: Distribution[];
};
export type ProfileImages = {
  avatar_media_id: string | null;
  avatar_url: string | null;
  cover_media_id: string | null;
  cover_url: string | null;
  cover_sample: string | null;
};
export type User = {
  id: number;
  name: string;
  email: string;
  joined?: string;
  is_moderator?: boolean;
  role?: "member" | "moderator" | "admin" | "owner";
  is_admin?: boolean;
  account_status?: "active" | "suspended";
  age_band?: AgeBand;
  teen_restricted?: boolean;
};
export type Session = { access_token: string; expires_at: string; user: User };
export type Comment = {
  id: string;
  body: string;
  creator: string;
  creator_id: number;
  creator_avatar_url?: string | null;
  created_at?: string;
  parent_id?: string | null;
  likes_count?: number;
  liked?: boolean;
  replies_count?: number;
};
export type RootStack = {
  Welcome: undefined;
  Login: { register?: boolean } | undefined;
  Main:
    { category?: Category; query?: string; collection?: "saved" } | undefined;
  Watch: { itemId?: string; category?: Category; creatorId?: number; openComments?: boolean } | undefined;
  Studio: { category?: Category; edit?: boolean } | undefined;
  CreatorStudio:
    | { tab?: "overview" | "library"; query?: string; category?: Category }
    | undefined;
  Profile: { creatorId?: number } | undefined;
  CreatorGallery: { creatorId?: number } | undefined;
  Dashboard: undefined;
  Store:
    { tab?: "browse" | "sell" | "services"; sellerId?: number } | undefined;
  Inbox: { recipientId?: number; tab?: "feedback" } | undefined;
  NotificationMessages: undefined;
  Feeds: undefined;
  MediaOS:
    | {
        prompt?: string;
        tab?:
          | "Overview"
          | "Library"
          | "Memory"
          | "Assistant"
          | "Agent"
          | "Workflows"
          | "Insights";
      }
    | undefined;
  Utility: { kind: "wallet" | "promote" | "inbox"; item?: Item };
  Post: { item: Item };
  Composer:
    | {
        item?: Item;
        remix?: Item;
        category?: Category;
        upload?: { id: string; content_type: string };
      }
    | undefined;
  Connections: { tab?: "accounts" | "feed" | "people" | "outbox" } | undefined;
  Publishing: { itemId?: string; renderId?: string; tab?: "connections" } | undefined;
  Exports: { itemId: string };
  Campaigns: { itemId?: string; campaignId?: string } | undefined;
  Calendar:
    | {
        eventId?: string;
        streamId?: string;
        campaignId?: string;
        kind?: "reminder" | "stream" | "campaign";
        deviceConnectRequest?: number;
      }
    | undefined;
  Live:
    | { tab?: "watch" | "broadcast"; streamId?: string; watchId?: string }
    | undefined;
  Recordings: { streamId?: string } | undefined;
  Notifications:
    | {
        deliveryId?: string;
        tab?: "Activity" | "Preferences" | "Devices" | "App";
      }
    | undefined;
  Settings: undefined;
  Administration: { tab?: "feedback" } | undefined;
  Legal: { kind: "privacy" | "terms" | "community" };
  Moderation: undefined;
};

export const emptyPreferences: Preferences = {
  saved: [],
  liked: [],
  muted_words: [],
  blocked_creators: [],
  blocked_user_ids: [],
  show_demos: true,
};
