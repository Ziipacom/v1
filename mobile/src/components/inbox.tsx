import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  AppState,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { useIsFocused } from "@react-navigation/native";
import { randomUUID } from "expo-crypto";
import {
  Bell,
  Flag,
  Inbox,
  MessageCircle,
  MessageSquarePlus,
  RefreshCw,
  Reply,
  Search,
  Send,
  Smile,
  ShieldOff,
  X,
  type LucideIcon,
} from "lucide-react-native";
import { ApiError } from "../lib/api";
import { useOperationScope } from "../lib/use-operation-scope";
import { useZiipa } from "../provider";
import { color, font, styles, useTheme } from "../theme";
import { useDesktopLayout } from "./desktop-layout";
import { workspace, WorkspaceHeading } from "./desktop-workspace";
import { Sheet } from "./floating";
import { Action, Field, IconButton, Notice } from "./ui";

type Person = { id: number; name: string };
type Message = {
  id: number;
  sender_id: number;
  body: string;
  created_at: string;
  read_at?: string | null;
  reply_to_id?: number | null;
  reply?: { id: number; sender_id: number; body: string } | null;
};
type ConversationSummary = { person: Person; last_message: Message; unread_count?: number };
type Conversation = {
  person: Person;
  messages: Message[];
  next_before: number | null;
};
type FeedbackKind = "comment" | "bug" | "suggestion";
type FeedbackReceipt = {
  id: string;
  kind: FeedbackKind | "message_report";
  body: string;
  status: "open" | "reviewing" | "resolved" | "dismissed";
  created_at: string;
  staff_reply?: string | null;
};
type Panel = { kind: "people" | "feedback" } | { kind: "conversation"; peerId: number };
type Draft = {
  body: string;
  kind?: FeedbackKind;
  busy?: boolean;
  error?: string;
  reply?: { id: number; sender_id: number; body: string };
};
type InboxApi = ReturnType<typeof useZiipa>["api"];

const root = "/api/inbox";
const conversationsPath = root + "/conversations";
const feedbackPath = root + "/feedback";
const blockPath = "/api/safety/block";
const maxBody = 2000;
const emptyDraft: Draft = { body: "" };
const feedbackKinds = [
  { value: "comment", label: "Comment" },
  { value: "bug", label: "Bug" },
  { value: "suggestion", label: "Suggestion" },
] as const;
const feedbackStatus = {
  open: "Received",
  reviewing: "In review",
  resolved: "Resolved",
  dismissed: "Closed",
};
const dateLabel = (value: string) => new Date(value).toLocaleString();
const emojiChoices = ["😀", "😊", "❤️", "👍", "👏", "🎉", "🔥", "🙏"];

function useInboxActive() {
  const focused = useIsFocused();
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  const [visible, setVisible] = useState(
    typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  useEffect(() => {
    const listener = AppState.addEventListener("change", (state) =>
      setForeground(state === "active"),
    );
    const changed = () => setVisible(document.visibilityState !== "hidden");
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", changed);
    return () => {
      listener.remove();
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", changed);
    };
  }, []);
  return focused && foreground && visible;
}

function inboxError(cause: unknown, fallback: string) {
  if (cause instanceof ApiError) {
    if (cause.status === 429) return "Too many requests. Try again shortly.";
    if (cause.status === 403 || cause.status === 404)
      return fallback + " Check your access and try again.";
  }
  return fallback;
}

function useInboxRead<T>(
  api: InboxApi,
  path: string | null,
  failure: string,
  revision = 0,
  poll = false,
) {
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{
    path: string | null;
    data?: T;
    loading: boolean;
    error?: string;
  }>({
    path: null,
    loading: false,
  });
  useEffect(() => {
    if (!path) {
      setState({ path: null, loading: false });
      return;
    }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load(initial: boolean) {
      if (initial)
        setState((old) => ({
          path,
          data: old.path === path ? old.data : undefined,
          loading: true,
        }));
      try {
        const data = await api<T>(path!);
        if (active) setState({ path, data, loading: false });
      } catch (cause) {
        if (active) setState({ path, loading: false, error: inboxError(cause, failure) });
        return; // Explicit retry after an error; no repeated failed requests.
      }
      if (active && poll) timer = setTimeout(() => void load(false), 15000);
    }
    void load(true);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [api, path, failure, revision, retry, poll]);
  return {
    ...(state.path === path ? state : { data: undefined, loading: !!path, error: "" }),
    reload: () => setRetry((value) => value + 1),
  };
}

function useInboxDrafts(api: InboxApi) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const pending = useRef(new Set<string>());
  const attempts = useRef(new Map<string, { signature: string; id: string }>());

  function update(path: string, patch: Partial<Draft>) {
    setDrafts((old) => ({
      ...old,
      [path]: { ...emptyDraft, ...old[path], ...patch },
    }));
  }

  async function submit<T>(
    path: string,
    options: {
      failure: string;
      fields?: { user_id: number; blocked: true };
      idempotent?: boolean;
    },
  ) {
    const draft = drafts[path] ?? emptyDraft;
    const body = draft.body.trim();
    if (pending.current.has(path) || (!options.fields && (!body || body.length > maxBody))) return;
    pending.current.add(path);
    update(path, { busy: true, error: "" });
    try {
      const fields =
        options.fields ??
        (path === feedbackPath
          ? { body, kind: draft.kind ?? "comment" }
          : { body, ...(draft.reply ? { reply_to_id: draft.reply.id } : {}) });
      const signature = JSON.stringify(fields);
      let payload: typeof fields | (typeof fields & { request_id: string }) = fields;
      if (options.idempotent !== false) {
        const previous = attempts.current.get(path);
        const id = previous?.signature === signature ? previous.id : randomUUID();
        attempts.current.set(path, { signature, id });
        payload = { ...fields, request_id: id };
      }
      const result = await api<T>(path, payload);
      attempts.current.delete(path);
      update(path, { body: "", reply: undefined });
      return result;
    } catch (cause) {
      update(path, { error: inboxError(cause, options.failure) });
    } finally {
      pending.current.delete(path);
      update(path, { busy: false });
    }
  }
  return { get: (path: string) => drafts[path] ?? emptyDraft, update, submit };
}
type InboxDrafts = ReturnType<typeof useInboxDrafts>;

export function CreatorInbox({
  recipientId,
  onRecipientOpened,
  openFeedback,
  onFeedbackOpened,
  onNotifications,
  onSignIn,
}: {
  recipientId?: number;
  onRecipientOpened?: () => void;
  openFeedback?: boolean;
  onFeedbackOpened?: () => void;
  onNotifications: () => void;
  onSignIn: () => void;
}) {
  useTheme();
  const { session, guest } = useZiipa();
  if (!session || guest) {
    return (
      <InboxPage>
        <EmptyInbox message="Sign in to send messages and feedback." />
        <Action title="Sign in" onPress={onSignIn} />
      </InboxPage>
    );
  }
  return (
    <SignedInInbox
      key={session.access_token}
      ownId={session.user.id}
      recipientId={recipientId}
      onRecipientOpened={onRecipientOpened}
      openFeedback={openFeedback}
      onFeedbackOpened={onFeedbackOpened}
      onNotifications={onNotifications}
    />
  );
}

function InboxPage({ children }: { children: ReactNode }) {
  const { desktop } = useDesktopLayout();
  return (
    <ScrollView
      style={styles.screen}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={desktop ? [workspace.page, workspace.narrow] : styles.page}
    >
      {desktop ? (
        <WorkspaceHeading title="Inbox" />
      ) : (
        <Text accessibilityRole="header" style={styles.title}>
          Inbox
        </Text>
      )}
      {children}
    </ScrollView>
  );
}

function InboxAction({
  title,
  icon: Icon,
  onPress,
}: {
  title: string;
  icon: LucideIcon;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        flexDirection: "row",
        gap: 7,
        alignItems: "center",
        paddingHorizontal: 11,
        paddingVertical: 6,
        borderRadius: 11,
        borderWidth: 1,
        borderColor: color.border,
        backgroundColor: color.panel,
        opacity: pressed ? 0.7 : 1,
      })}
    >
      <Icon size={16} color={color.text} />
      <Text style={{ color: color.text, fontFamily: font.medium, fontSize: 13 }}>{title}</Text>
    </Pressable>
  );
}

function EmptyInbox({ message }: { message: string }) {
  return (
    <View style={[styles.panel, { alignItems: "center", gap: 10, paddingVertical: 25 }]}>
      <Inbox size={26} color={color.muted} />
      <Text style={[styles.body, { textAlign: "center" }]}>{message}</Text>
    </View>
  );
}

function SignedInInbox({
  ownId,
  recipientId,
  onRecipientOpened,
  openFeedback,
  onFeedbackOpened,
  onNotifications,
}: {
  ownId: number;
  recipientId?: number;
  onRecipientOpened?: () => void;
  openFeedback?: boolean;
  onFeedbackOpened?: () => void;
  onNotifications: () => void;
}) {
  const { api } = useZiipa();
  const active = useInboxActive();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [revision, setRevision] = useState(0);
  const drafts = useInboxDrafts(api);
  const list = useInboxRead<ConversationSummary[]>(
    api,
    active ? conversationsPath : null,
    "Couldn’t load conversations.",
    revision,
    true,
  );
  const refresh = () => setRevision((value) => value + 1);
  const open = (peerId: number) => setPanel({ kind: "conversation", peerId });
  const close = () => setPanel(null);
  useEffect(() => {
    if (
      !Number.isSafeInteger(recipientId) ||
      !recipientId ||
      recipientId <= 0 ||
      recipientId === ownId
    )
      return;
    setPanel({ kind: "conversation", peerId: recipientId });
    onRecipientOpened?.();
  }, [onRecipientOpened, ownId, recipientId]);
  useEffect(() => {
    if (!active || !openFeedback) return;
    setPanel({ kind: "feedback" });
    onFeedbackOpened?.();
  }, [active, openFeedback, onFeedbackOpened]);

  return (
    <InboxPage>
      <View
        accessibilityRole="toolbar"
        accessibilityLabel="Inbox tools"
        style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}
      >
        <InboxAction
          title="New message"
          icon={MessageSquarePlus}
          onPress={() => setPanel({ kind: "people" })}
        />
        <InboxAction
          title="Feedback"
          icon={MessageCircle}
          onPress={() => setPanel({ kind: "feedback" })}
        />
        <InboxAction title="Notifications" icon={Bell} onPress={onNotifications} />
      </View>
      <View style={styles.between}>
        <Text accessibilityRole="header" style={styles.heading}>
          Conversations
        </Text>
        <IconButton
          icon={RefreshCw}
          label="Refresh conversations"
          disabled={list.loading}
          onPress={list.reload}
        />
      </View>
      {list.loading && !list.data && (
        <ActivityIndicator accessibilityLabel="Loading conversations" color={color.text} />
      )}
      {!!list.error && <Notice text={list.error} error />}
      {list.data?.length === 0 && <EmptyInbox message="No messages yet" />}
      {list.data?.map(({ person, last_message, unread_count = 0 }) => (
        <Pressable
          key={person.id}
          accessibilityRole="button"
          accessibilityLabel={"Conversation with " + person.name}
          onPress={() => open(person.id)}
          style={({ pressed }) => [
            styles.panel,
            {
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              opacity: pressed ? 0.7 : 1,
            },
          ]}
        >
          <MessageCircle size={20} color={color.muted} />
          <View style={{ flex: 1, gap: 4 }}>
            <Text
              style={{
                color: color.text,
                fontFamily: font.semibold,
                fontSize: 16,
              }}
              numberOfLines={1}
            >
              {person.name}
            </Text>
            <Text style={styles.small} numberOfLines={1}>
              {last_message.sender_id === ownId ? "You: " : ""}
              {last_message.body}
            </Text>
          </View>
          {unread_count > 0 && (
            <Text accessibilityLabel={`${unread_count} unread messages`} style={styles.label}>
              {unread_count > 99 ? "99+" : unread_count}
            </Text>
          )}
        </Pressable>
      ))}
      {panel?.kind === "people" && <PeoplePicker api={api} onSelect={open} onClose={close} />}
      {panel?.kind === "conversation" && (
        <ConversationPanel
          key={panel.peerId}
          api={api}
          drafts={drafts}
          ownId={ownId}
          peerId={panel.peerId}
          revision={revision}
          active={active}
          onChanged={refresh}
          onClose={close}
        />
      )}
      {panel?.kind === "feedback" && <FeedbackPanel api={api} drafts={drafts} onClose={close} />}
    </InboxPage>
  );
}

function PeoplePicker({
  api,
  onSelect,
  onClose,
}: {
  api: InboxApi;
  onSelect: (id: number) => void;
  onClose: () => void;
}) {
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const people = useInboxRead<Person[]>(
    api,
    query ? root + "/people?q=" + encodeURIComponent(query) : null,
    "Couldn’t find people.",
  );
  const search = () => {
    const value = input.trim();
    if (value.length < 2 || people.loading) return;
    if (value === query) people.reload();
    else setQuery(value);
  };

  return (
    <Sheet title="New message" onClose={onClose} maxWidth={560}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <TextInput
          accessibilityLabel="Search people by name"
          placeholder="Search by name"
          placeholderTextColor={color.faint}
          style={[styles.input, { flex: 1 }]}
          value={input}
          autoCapitalize="none"
          maxLength={80}
          returnKeyType="search"
          onChangeText={setInput}
          onSubmitEditing={search}
        />
        <IconButton
          icon={Search}
          label="Search people"
          active
          disabled={input.trim().length < 2 || people.loading}
          onPress={search}
        />
      </View>
      {people.loading && (
        <ActivityIndicator accessibilityLabel="Searching people" color={color.text} />
      )}
      {!!people.error && <Notice text={people.error} error />}
      {people.data?.length === 0 && <Text style={styles.small}>No matching people</Text>}
      {people.data?.map((person) => (
        <InboxAction
          key={person.id}
          title={person.name}
          icon={MessageCircle}
          onPress={() => onSelect(person.id)}
        />
      ))}
    </Sheet>
  );
}

function ConversationPanel({
  api,
  drafts,
  ownId,
  peerId,
  revision,
  active,
  onClose,
  onChanged,
}: {
  api: InboxApi;
  drafts: InboxDrafts;
  ownId: number;
  peerId: number;
  revision: number;
  active: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const path = conversationsPath + "/" + peerId;
  const conversation = useInboxRead<Conversation>(
    api,
    active ? path : null,
    "Couldn’t load this conversation.",
    revision,
    true,
  );
  const scope = useOperationScope(path, active);
  const [older, setOlder] = useState<{
    messages: Message[];
    before: number | null;
  }>();
  const [olderBusy, setOlderBusy] = useState(false);
  const olderPending = useRef(false);
  const [pagingError, setPagingError] = useState("");
  const [sent, setSent] = useState<Message[]>([]);
  const [status, setStatus] = useState("");
  const [safety, setSafety] = useState<"block" | number | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const readThrough = useRef(0);
  const scroll = useRef<ScrollView>(null);
  const newestVisible = useRef<number | undefined>(undefined);
  const reportPath = typeof safety === "number" ? root + "/messages/" + safety + "/report" : "";
  const draft = drafts.get(path);
  const before = older ? older.before : conversation.data?.next_before;
  const messages = Array.from(
    new Map(
      [...(older?.messages ?? []), ...sent, ...(conversation.data?.messages ?? [])].map(
        (message) => [message.id, message],
      ),
    ).values(),
  ).sort((a, b) => a.id - b.id);
  const incoming =
    conversation.data?.messages.filter((message) => message.sender_id !== ownId).at(-1)?.id ?? 0;
  useEffect(() => {
    if (!active || safety !== null || !incoming || incoming <= readThrough.current) return;
    let current = true;
    void api<{ updated: number }>(path + "/read", { through_id: incoming }).then(
      () => {
        if (current) {
          readThrough.current = incoming;
          onChanged();
        }
      },
      () => {}, // Reading is best effort; a later refresh can retry safely.
    );
    return () => {
      current = false;
    };
  }, [api, path, active, safety, incoming, conversation.data]);

  function revealLatest() {
    const newest = messages.at(-1)?.id;
    if (newest && newest !== newestVisible.current && scroll.current) {
      scroll.current.scrollToEnd({ animated: !!newestVisible.current });
      newestVisible.current = newest;
    }
  }

  function showSafety(choice: "block" | number) {
    newestVisible.current = undefined;
    setSafety(choice);
  }

  async function loadOlder() {
    if (!before || olderPending.current) return;
    olderPending.current = true;
    setOlderBusy(true);
    setPagingError("");
    const current = scope();
    try {
      const page = await api<Conversation>(path + "?before=" + before);
      if (current())
        setOlder((old) => ({
          messages: [...page.messages, ...(old?.messages ?? [])],
          before: page.next_before,
        }));
    } catch (cause) {
      if (current()) setPagingError(inboxError(cause, "Couldn’t load older messages."));
    } finally {
      olderPending.current = false;
      if (current()) setOlderBusy(false);
    }
  }

  async function send() {
    if (!conversation.data) return;
    const current = scope();
    const message = await drafts.submit<Message>(path, {
      failure: "Couldn’t send your message.",
    });
    if (!message) return;
    if (current()) {
      setSent((old) => [...old, message]);
      setStatus("Message sent");
    }
    onChanged();
  }

  async function report() {
    const current = scope();
    const target = safety;
    const receipt = await drafts.submit<{ id: string }>(reportPath, {
      failure: "Couldn’t report this message.",
      idempotent: false,
    });
    if (receipt && current()) {
      setSafety((selected) => (selected === target ? null : selected));
      setStatus("Message reported");
    }
  }

  async function block() {
    const current = scope();
    const result = await drafts.submit<object>(blockPath, {
      fields: { user_id: peerId, blocked: true },
      failure: "Couldn’t block this person.",
      idempotent: false,
    });
    if (result) {
      if (current()) onClose();
      onChanged();
    }
  }

  if (safety === "block") {
    const blockDraft = drafts.get(blockPath);
    return (
      <Sheet
        title={"Block " + (conversation.data?.person.name ?? "this person") + "?"}
        onClose={() => setSafety(null)}
        maxWidth={560}
      >
        <Text style={styles.body}>They won’t be able to send you messages.</Text>
        {!!blockDraft.error && <Notice text={blockDraft.error} error />}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Action title="Cancel" secondary onPress={() => setSafety(null)} />
          <Action
            title="Block"
            icon={ShieldOff}
            danger
            busy={blockDraft.busy}
            onPress={() => void block()}
          />
        </View>
      </Sheet>
    );
  }

  if (reportPath) {
    const reportDraft = drafts.get(reportPath);
    return (
      <Sheet title="Report message" onClose={() => setSafety(null)} maxWidth={560}>
        <Field
          label="Reason"
          value={reportDraft.body}
          multiline
          maxLength={maxBody}
          editable={!reportDraft.busy}
          onChangeText={(body) => drafts.update(reportPath, { body, error: "" })}
        />
        {!!reportDraft.error && <Notice text={reportDraft.error} error />}
        <Action
          title="Send report"
          icon={Flag}
          busy={reportDraft.busy}
          disabled={!reportDraft.body.trim()}
          onPress={() => void report()}
        />
      </Sheet>
    );
  }

  return (
    <Sheet
      title={conversation.data?.person.name ?? "Conversation"}
      onClose={onClose}
      maxWidth={640}
      scrollRef={scroll}
      onContentSizeChange={revealLatest}
      footer={
        conversation.data && (
          <View style={{ gap: 8 }}>
            {!!draft.error && <Notice text={draft.error} error />}
            {draft.reply && (
              <View style={[styles.between, { gap: 8 }]}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.small}>
                    Reply to{" "}
                    {draft.reply.sender_id === ownId ? "yourself" : conversation.data.person.name}
                  </Text>
                  <Text numberOfLines={2} style={styles.body}>
                    {draft.reply.body}
                  </Text>
                </View>
                <IconButton
                  icon={X}
                  label="Cancel reply"
                  disabled={draft.busy}
                  onPress={() => drafts.update(path, { reply: undefined })}
                />
              </View>
            )}
            {emojiOpen && (
              <View
                accessibilityLabel="Emoji picker"
                style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}
              >
                {emojiChoices.map((emoji) => (
                  <Pressable
                    key={emoji}
                    accessibilityRole="button"
                    accessibilityLabel={`Add ${emoji}`}
                    disabled={draft.busy || draft.body.length + emoji.length > maxBody}
                    onPress={() => {
                      drafts.update(path, { body: draft.body + emoji, error: "" });
                      setEmojiOpen(false);
                    }}
                    style={{ padding: 10 }}
                  >
                    <Text style={{ fontSize: 24 }}>{emoji}</Text>
                  </Pressable>
                ))}
              </View>
            )}
            <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8 }}>
              <IconButton
                icon={Smile}
                label="Choose emoji"
                disabled={draft.busy}
                onPress={() => setEmojiOpen((value) => !value)}
              />
              <TextInput
                accessibilityLabel="Message"
                placeholder="Write a message"
                placeholderTextColor={color.faint}
                value={draft.body}
                multiline
                maxLength={maxBody}
                editable={!draft.busy}
                onChangeText={(body) => {
                  setStatus("");
                  drafts.update(path, { body, error: "" });
                }}
                style={[styles.input, { flex: 1, maxHeight: 100, marginBottom: 0 }]}
              />
              <IconButton
                icon={Send}
                label="Send message"
                active
                disabled={draft.busy || !draft.body.trim()}
                onPress={() => void send()}
              />
            </View>
            {!!status && (
              <Text accessibilityLiveRegion="polite" style={styles.small}>
                {status}
              </Text>
            )}
          </View>
        )
      }
    >
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
        <IconButton
          icon={RefreshCw}
          label="Refresh messages"
          disabled={conversation.loading || draft.busy}
          onPress={conversation.reload}
        />
        {!!conversation.data && (
          <IconButton
            icon={ShieldOff}
            label="Block this person"
            disabled={draft.busy}
            onPress={() => {
              drafts.update(blockPath, { error: "" });
              showSafety("block");
            }}
          />
        )}
      </View>
      {conversation.loading && !conversation.data && (
        <ActivityIndicator accessibilityLabel="Loading messages" color={color.text} />
      )}
      {!!conversation.error && <Notice text={conversation.error} error />}
      {!!before && (
        <Action
          title="Older messages"
          secondary
          busy={olderBusy}
          onPress={() => void loadOlder()}
        />
      )}
      {!!pagingError && <Notice text={pagingError} error />}
      {conversation.data && messages.length === 0 && (
        <Text style={styles.small}>Start the conversation.</Text>
      )}
      {conversation.data &&
        messages.map((message) => {
          const own = message.sender_id === ownId;
          return (
            <View
              key={message.id}
              style={{
                alignSelf: own ? "flex-end" : "flex-start",
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                maxWidth: "96%",
              }}
            >
              <View
                style={{
                  flexShrink: 1,
                  gap: 5,
                  paddingHorizontal: 12,
                  paddingVertical: 9,
                  borderRadius: 12,
                  backgroundColor: own ? color.purple : color.panel,
                }}
              >
                {message.reply && (
                  <View
                    style={{
                      borderLeftWidth: 2,
                      borderLeftColor: own ? color.onAccent : color.muted,
                      paddingLeft: 7,
                    }}
                  >
                    <Text
                      numberOfLines={2}
                      style={[styles.small, own && { color: color.onAccent }]}
                    >
                      {message.reply.body}
                    </Text>
                  </View>
                )}
                <Text
                  selectable
                  style={[styles.body, { color: own ? color.onAccent : color.text }]}
                >
                  {message.body}
                </Text>
                <Text style={[styles.small, own && { color: color.onAccent }]}>
                  {dateLabel(message.created_at)}
                  {own ? (message.read_at ? " · Read" : " · Sent") : ""}
                </Text>
              </View>
              <IconButton
                icon={Reply}
                label={`Reply to message ${message.id}`}
                disabled={draft.busy}
                onPress={() => {
                  drafts.update(path, {
                    reply: {
                      id: message.id,
                      sender_id: message.sender_id,
                      body: message.body.slice(0, 240),
                    },
                  });
                  setEmojiOpen(false);
                }}
              />
              {!own && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Report message"
                  onPress={() => showSafety(message.id)}
                  style={{
                    width: 44,
                    height: 44,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Flag size={14} color={color.muted} />
                </Pressable>
              )}
            </View>
          );
        })}
    </Sheet>
  );
}

export function FeedbackToZiipa({ onClose }: { onClose: () => void }) {
  const { api } = useZiipa();
  const drafts = useInboxDrafts(api);
  return <FeedbackPanel api={api} drafts={drafts} onClose={onClose} />;
}

function FeedbackPanel({
  api,
  drafts,
  onClose,
}: {
  api: InboxApi;
  drafts: InboxDrafts;
  onClose: () => void;
}) {
  const history = useInboxRead<{ items: FeedbackReceipt[] }>(
    api,
    feedbackPath,
    "Couldn’t load feedback history.",
  );
  const scope = useOperationScope(feedbackPath);
  const [submitted, setSubmitted] = useState<FeedbackReceipt[]>([]);
  const [sent, setSent] = useState(false);
  const draft = drafts.get(feedbackPath);
  const kind = draft.kind ?? "comment";
  const receipts = [
    ...submitted.filter((item) => !history.data?.items.some((receipt) => receipt.id === item.id)),
    ...(history.data?.items ?? []),
  ];

  async function send() {
    const current = scope();
    const receipt = await drafts.submit<FeedbackReceipt>(feedbackPath, {
      failure: "Couldn’t send your feedback.",
    });
    if (receipt && current()) {
      setSubmitted((old) => [receipt, ...old.filter((item) => item.id !== receipt.id)]);
      setSent(true);
      history.reload();
    }
  }

  return (
    <Sheet title="Feedback to Ziipa" onClose={onClose} maxWidth={560}>
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel="Feedback type"
        style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}
      >
        {feedbackKinds.map(({ value, label }) => (
          <Pressable
            key={value}
            accessibilityRole="radio"
            accessibilityState={{
              checked: kind === value,
              disabled: draft.busy,
            }}
            disabled={draft.busy}
            onPress={() => {
              setSent(false);
              drafts.update(feedbackPath, { kind: value, error: "" });
            }}
            style={{
              minHeight: 44,
              justifyContent: "center",
              paddingHorizontal: 13,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: color.border,
              backgroundColor: kind === value ? color.purple : color.panel,
            }}
          >
            <Text
              style={{
                color: kind === value ? color.onAccent : color.text,
                fontFamily: font.medium,
              }}
            >
              {label}
            </Text>
          </Pressable>
        ))}
      </View>
      <Field
        label="Your feedback"
        value={draft.body}
        multiline
        maxLength={maxBody}
        editable={!draft.busy}
        onChangeText={(body) => {
          setSent(false);
          drafts.update(feedbackPath, { body, error: "" });
        }}
      />
      {!!draft.error && <Notice text={draft.error} error />}
      <Action
        title="Send feedback"
        icon={Send}
        busy={draft.busy}
        disabled={!draft.body.trim()}
        onPress={() => void send()}
      />
      {sent && (
        <Text accessibilityLiveRegion="polite" style={styles.small}>
          Feedback sent
        </Text>
      )}
      <View style={styles.between}>
        <Text accessibilityRole="header" style={styles.heading}>
          Your feedback
        </Text>
        <IconButton
          icon={RefreshCw}
          label="Refresh feedback"
          disabled={history.loading}
          onPress={history.reload}
        />
      </View>
      {history.loading && !history.data && (
        <ActivityIndicator accessibilityLabel="Loading feedback" color={color.text} />
      )}
      {!!history.error && <Notice text={history.error} error />}
      {history.data && receipts.length === 0 && <Text style={styles.small}>No feedback yet</Text>}
      {receipts.map((receipt) => (
        <View key={receipt.id} style={[styles.panel, { gap: 6 }]}>
          <Text style={styles.small}>
            {receipt.kind === "message_report"
              ? "Message report"
              : feedbackKinds.find((option) => option.value === receipt.kind)?.label}
            {" · " + feedbackStatus[receipt.status] + " · " + dateLabel(receipt.created_at)}
          </Text>
          <Text selectable style={styles.body}>
            {receipt.body}
          </Text>
          {!!receipt.staff_reply && (
            <View style={{ paddingTop: 5, gap: 4 }}>
              <Text style={styles.small}>Ziipa replied</Text>
              <Text selectable style={styles.body}>
                {receipt.staff_reply}
              </Text>
            </View>
          )}
        </View>
      ))}
    </Sheet>
  );
}
