import { notificationCategories, notificationRoot, type PushDelivery } from "./notification-types.ts";
import type { Category } from "./types.ts";

const commentPath = notificationRoot + "/comment-activity";
const activityPath = notificationRoot + "/activity";
const activityTitles = {
  comment: "New comment on your creation",
  reply: "New reply to your comment",
  like: "Someone liked your comment",
} as const;
export type CommentActivity = {
  id: string;
  kind: keyof typeof activityTitles;
  item_id: string;
  category: Category;
  created_at: string;
  opened_at: string | null;
};
export const commentActivityTitle = (row: CommentActivity) => activityTitles[row.kind];

const notificationTitles = {
  message: "New message",
  calendar: "Calendar reminder",
  recordings: "Recording update",
  campaigns: "Campaign update",
  feedback: "New feedback to review",
  feedback_reply: "Reply to your feedback",
} as const;
export type NotificationActivity = {
  id: string;
  kind: keyof typeof notificationTitles;
  created_at: string;
  opened_at: string | null;
  peer_id?: number;
};
export const notificationActivityTitle = (row: NotificationActivity) => notificationTitles[row.kind];
export function notificationActivityDestination(row: NotificationActivity) {
  switch (row.kind) {
    case "message": return { screen: "Inbox", params: { recipientId: row.peer_id } } as const;
    case "calendar": return { screen: "Calendar" } as const;
    case "recordings": return { screen: "Recordings" } as const;
    case "campaigns": return { screen: "Campaigns" } as const;
    case "feedback": return { screen: "Administration", params: { tab: "feedback" } } as const;
    case "feedback_reply": return { screen: "Inbox", params: { tab: "feedback" } } as const;
  }
}
function notificationActivityRow(value: unknown): NotificationActivity {
  const row = value as Record<string, unknown> | null;
  if (!row || Array.isArray(row) || typeof row.id !== "string" || !uuid.test(row.id) ||
      typeof row.kind !== "string" || !Object.hasOwn(notificationTitles, row.kind) ||
      !timestamp(row.created_at) || (row.opened_at !== null && !timestamp(row.opened_at)) ||
      (row.kind === "message" && (!Number.isSafeInteger(row.peer_id) || Number(row.peer_id) <= 0)))
    throw new Error("Notifications could not be loaded. Please refresh.");
  return { id: row.id, kind: row.kind as NotificationActivity["kind"], created_at: row.created_at,
    opened_at: row.opened_at, ...(row.kind === "message" ? { peer_id: row.peer_id as number } : {}) };
}
export function notificationActivity(value: unknown): NotificationActivity[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error("Notifications could not be loaded. Please refresh.");
  const rows = value.map(notificationActivityRow);
  if (new Set(rows.map((row) => row.id)).size !== rows.length) throw new Error("Notifications could not be loaded. Please refresh.");
  return rows;
}

export type MessagesApi = (path: string, body?: unknown) => Promise<unknown>;
async function readActivity(api: MessagesApi): Promise<NotificationActivity[]> {
  const value = await Promise.resolve().then(() => api(activityPath)).catch((cause: unknown) => {
    // During rolling deployment an older API may not expose this feed yet.
    if ((cause as { status?: number } | null)?.status === 404) return [];
    throw cause;
  });
  return notificationActivity(value);
}

export type MessagesSnapshot = {
  activity: readonly NotificationActivity[] | null;
  commentActivity: readonly CommentActivity[];
  loading: boolean;
  markingId: string | null;
  error: string;
};
export const emptyMessagesSnapshot: MessagesSnapshot = {
  activity: null, commentActivity: [], loading: false, markingId: null, error: "",
};
const accepted = new Set(["provider_accepted", "accepted", "sent"]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const timestamp = (value: unknown): value is string => typeof value === "string" &&
  value.length <= 50 && Number.isFinite(Date.parse(value));

/** A queue entry or an unverified provider ticket is never a new message. */
export function isUnreadNotification(row: PushDelivery) {
  return row.category !== "comments" && accepted.has(row.status) && timestamp(row.provider_accepted_at) && row.opened_at === null;
}
export function unreadNotificationCount(rows: readonly PushDelivery[]) {
  return rows.filter(isUnreadNotification).length;
}
export function unreadNotificationsForSnapshot(state: MessagesSnapshot): number | null {
  return state.activity === null || !!state.error || state.loading
    ? null : state.activity.filter((row) => !row.opened_at).length + state.commentActivity.filter((row) => !row.opened_at).length;
}
export function notificationMessageTitle(row: PushDelivery) {
  return { calendar: "Calendar reminder", recordings: "Recording update", campaigns: "Campaign update", comments: "Comment update", messages: "New message" }[row.category];
}
function activityRow(value: unknown): CommentActivity {
  const row = value as Record<string, unknown> | null;
  if (!row || typeof row.id !== "string" || !uuid.test(row.id) ||
      typeof row.item_id !== "string" || !uuid.test(row.item_id) ||
      (row.kind !== "comment" && row.kind !== "reply" && row.kind !== "like") ||
      !["video", "music", "games", "live", "nft", "store"].includes(String(row.category)) ||
      !timestamp(row.created_at) || (row.opened_at !== null && !timestamp(row.opened_at)))
    throw new Error("Comment activity could not be loaded.");
  return {
    id: row.id, kind: row.kind, item_id: row.item_id, category: row.category as Category,
    created_at: row.created_at, opened_at: row.opened_at,
  };
}

async function readCommentActivity(api: MessagesApi): Promise<CommentActivity[]> {
  const value = await Promise.resolve().then(() => api(commentPath)).catch((cause: unknown) => {
    // Older APIs may not have comment activity; never manufacture an event.
    if ((cause as { status?: number } | null)?.status === 404) return [];
    throw cause;
  });
  if (!Array.isArray(value) || value.length > 100)
    throw new Error("Comment activity could not be loaded.");
  const rows = value.map(activityRow);
  if (new Set(rows.map((row) => row.id)).size !== rows.length)
    throw new Error("Comment activity could not be loaded.");
  return rows;
}

function receipt(value: unknown): PushDelivery {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The notification receipt could not be read.");
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || !uuid.test(row.id) ||
      !notificationCategories.includes(row.category as PushDelivery["category"]) ||
      !["web", "expo"].includes(row.provider as string) ||
      typeof row.status !== "string" || !row.status || row.status.length > 64 ||
      (row.detail != null && (typeof row.detail !== "string" || row.detail.length > 1000)) ||
      !timestamp(row.created_at) ||
      (row.provider_accepted_at !== null && !timestamp(row.provider_accepted_at)) ||
      (row.opened_at !== null && !timestamp(row.opened_at)))
    throw new Error("The notification receipt could not be read.");
  return {
    id: row.id, category: row.category as PushDelivery["category"],
    provider: row.provider as PushDelivery["provider"], status: row.status,
    detail: (row.detail as string | undefined) || "",
    created_at: row.created_at, provider_accepted_at: row.provider_accepted_at,
    opened_at: row.opened_at,
  };
}
export function notificationReceipts(value: unknown): PushDelivery[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error("Notification history is unavailable. Please refresh.");
  const rows = value.map(receipt);
  if (new Set(rows.map((row) => row.id)).size !== rows.length)
    throw new Error("Notification history is unavailable. Please refresh.");
  return rows;
}

/** In-memory, one-account state. Neither credentials nor receipts use device storage. */
export class NotificationMessagesSession {
  private identity: string | null = null;
  private api: MessagesApi | null = null;
  private epoch = 0;
  private state = emptyMessagesSnapshot;
  private pending: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private readonly changed?: () => void;
  constructor(changed?: () => void) { this.changed = changed; }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = (identity: string | null) => identity && this.identity === identity ? this.state : emptyMessagesSnapshot;
  matches = (identity: string | null) => !!identity && this.identity === identity;
  private put(state: MessagesSnapshot) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
  select(identity: string | null, api: MessagesApi | null) {
    if (identity !== this.identity) {
      this.epoch++;
      this.pending = null;
      this.identity = identity;
      this.put(emptyMessagesSnapshot);
    }
    this.api = identity ? api : null;
  }
  clear() { this.select(null, null); }
  refresh = (): Promise<void> => {
    if (!this.identity || !this.api || this.state.markingId) return Promise.resolve();
    if (this.pending) return this.pending;
    const identity = this.identity, api = this.api, epoch = ++this.epoch;
    this.put({ ...this.state, loading: true, error: "" });
    const valid = () => this.identity === identity && this.epoch === epoch;
    const request = Promise.resolve().then(async () => {
      if (!valid()) return;
      try {
        const [activity, commentActivity] = await Promise.all([
          readActivity(api),
          readCommentActivity(api),
        ]);
        if (valid()) this.put({ activity, commentActivity, loading: false, markingId: null, error: "" });
      } catch (cause) {
        if (valid()) this.put({ ...this.state, loading: false,
          error: cause instanceof Error ? cause.message : "Notifications could not be loaded. Please refresh." });
      } finally {
        if (this.pending === request) this.pending = null;
      }
    });
    this.pending = request;
    return request;
  };
  async markOpened(id: string, source: "activity" | "comment" = "activity"): Promise<boolean> {
    const row = source === "comment"
      ? this.state.commentActivity.find((entry) => entry.id === id)
      : this.state.activity?.find((entry) => entry.id === id);
    if (!this.identity || !this.api || this.state.markingId || !row || row.opened_at !== null) return false;
    const identity = this.identity, api = this.api, epoch = ++this.epoch;
    this.pending = null;
    this.put({ ...this.state, loading: false, markingId: id, error: "" });
    const valid = () => this.identity === identity && this.epoch === epoch;
    try {
      const path = source === "comment" ? commentPath : activityPath;
      const result = await api(`${path}/${id}/opened`, {});
      const opened = source === "comment" ? activityRow(result) : notificationActivityRow(result);
      if (opened.id !== id || opened.kind !== row.kind || !opened.opened_at ||
          ("peer_id" in opened && opened.peer_id !== (row as NotificationActivity).peer_id) ||
          ("item_id" in opened && opened.item_id !== (row as CommentActivity).item_id))
        throw new Error("The read status was not confirmed. Please try again.");
      if (!valid()) return false;
      if (source === "comment") {
        this.put({ ...this.state, commentActivity: this.state.commentActivity.map((value) => value.id === id ? opened as CommentActivity : value), markingId: null });
      } else {
        this.put({ ...this.state, activity: this.state.activity!.map((value) => value.id === id ? opened as NotificationActivity : value), markingId: null });
      }
      this.changed?.();
      return true;
    } catch (cause) {
      if (valid()) this.put({ ...this.state, markingId: null,
        error: cause instanceof Error ? cause.message : "Read status could not be saved. Please try again." });
      return false;
    }
  }
}
