import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Pressable,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  ArrowLeft,
  Heart,
  MoreHorizontal,
  Send,
  Smile,
  X,
} from "lucide-react-native";
import { Sheet } from "./floating";
import { Action, Field, Notice, Pill } from "./ui";
import { creatorRequest } from "../lib/creator-request";
import {
  commentThreads,
  commentTime,
  insertCommentEmoji,
  mergeComment,
  quickCommentEmoji,
  sampleCommentLike,
} from "../lib/comment-conversation";
import { useProfileImageSource } from "../lib/profile-image-source";
import type { Comment, Item } from "../lib/types";
import { useZiipa } from "../provider";
import { color, font, styles, themedStyles, useTheme } from "../theme";

const reportReasons = [
  ["harassment", "Harassment"],
  ["sexual_content", "Sexual content"],
  ["violence", "Violence"],
  ["hate", "Hate"],
  ["spam", "Spam"],
  ["copyright", "Copyright"],
  ["child_safety", "Child safety"],
  ["other", "Other"],
];
type Props = {
  item: Item;
  visible: boolean;
  onClose: () => void;
  onCreator: (id: number) => void;
  onSignIn: () => void;
  allowSample?: boolean;
  sampleComments?: Comment[];
  onSampleChange?: (rows: Comment[]) => void;
};

export function ConversationSheet(props: Props) {
  const { session } = useZiipa();
  return (
    <ScopedConversation
      key={`${session?.access_token || "guest"}:${props.item.id}`}
      {...props}
    />
  );
}

function ScopedConversation({
  item,
  visible,
  onClose,
  onCreator,
  onSignIn,
  allowSample = false,
  sampleComments = [],
  onSampleChange,
}: Props) {
  useTheme();
  const { api, session, guest, refresh } = useZiipa();
  const [rows, setRows] = useState<Comment[]>([]);
  const [body, setBody] = useState("");
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [reply, setReply] = useState<{ id: string; name: string } | null>(null);
  const [expanded, setExpanded] = useState<string[]>([]);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [safety, setSafety] = useState<Comment | null>(null);
  const [reporting, setReporting] = useState<Comment | null>(null);
  const [blocking, setBlocking] = useState<Comment | null>(null);
  const [reason, setReason] = useState("harassment");
  const [details, setDetails] = useState("");
  const [failedAvatars, setFailedAvatars] = useState<string[]>([]);
  const mounted = useRef(true);
  const operation = useRef(false);
  const loadEpoch = useRef(0);
  const input = useRef<TextInput>(null);
  const identity = useMemo(() => ({}), [item.id, session?.access_token, guest]);
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  const current = () => mounted.current && currentIdentity.current === identity;
  const comments = guest ? sampleComments : rows;
  const threads = commentThreads(comments);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      loadEpoch.current++;
    };
  }, []);
  const load = useCallback(async () => {
    if (guest || !session || operation.current) return;
    const epoch = ++loadEpoch.current;
    setLoading(true);
    setError("");
    try {
      const result = await api<Comment[]>(
        `/api/creator/items/${encodeURIComponent(item.id)}/comments`,
      );
      if (
        mounted.current &&
        currentIdentity.current === identity &&
        epoch === loadEpoch.current
      )
        setRows(result);
    } catch (cause) {
      if (
        mounted.current &&
        currentIdentity.current === identity &&
        epoch === loadEpoch.current
      )
        setError(
          cause instanceof Error ? cause.message : "Comments couldn’t load.",
        );
    } finally {
      if (
        mounted.current &&
        currentIdentity.current === identity &&
        epoch === loadEpoch.current
      )
        setLoading(false);
    }
  }, [api, guest, identity, item.id, session]);
  useEffect(() => {
    if (visible) void load();
  }, [load, visible]);

  async function run(label: string, work: () => Promise<void>) {
    if (operation.current || loading || !current()) return;
    operation.current = true;
    loadEpoch.current++;
    setBusy(label);
    setError("");
    setMessage("");
    try {
      await work();
    } catch (cause) {
      if (current())
        setError(
          cause instanceof Error
            ? cause.message
            : "The action couldn’t finish. Refresh and try again.",
        );
    } finally {
      operation.current = false;
      if (current()) setBusy("");
    }
  }
  function update(next: Comment[]) {
    if (guest) onSampleChange?.(next);
    else setRows(next);
  }
  function openProfile(row: Comment) {
    if (!Number.isSafeInteger(row.creator_id) || row.creator_id < 1) return;
    onClose();
    onCreator(row.creator_id);
  }
  function startReply(row: Comment) {
    if ((guest && !allowSample) || (!guest && !session)) {
      onSignIn();
      return;
    }
    setReply({ id: row.parent_id || row.id, name: row.creator });
    setSafety(null);
    setReporting(null);
    setEmojiOpen(false);
    input.current?.focus();
  }
  async function send() {
    const text = body.trim();
    if (!text || text.length > 1000) return;
    if ((guest && !allowSample) || (!guest && !session)) {
      onSignIn();
      return;
    }
    await run("send", async () => {
      const entry: Comment = guest
        ? {
            id: `sample-${Date.now()}-${comments.length}`,
            creator: "You · preview",
            creator_id: 0,
            body: text,
            parent_id: reply?.id || null,
            created_at: new Date().toISOString(),
            liked: false,
            likes_count: 0,
            replies_count: 0,
          }
        : await api<Comment>(
            `/api/creator/items/${encodeURIComponent(item.id)}/comments`,
            { body: text, ...(reply ? { parent_id: reply.id } : {}) },
          );
      if (!current()) return;
      update(mergeComment(comments, entry));
      if (entry.parent_id)
        setExpanded((values) =>
          Array.from(new Set([...values, entry.parent_id!])),
        );
      setBody("");
      setSelection({ start: 0, end: 0 });
      setReply(null);
      setEmojiOpen(false);
    });
  }
  async function like(row: Comment) {
    if ((guest && !allowSample) || (!guest && !session)) {
      onSignIn();
      return;
    }
    await run(`like:${row.id}`, async () => {
      const saved = guest
        ? sampleCommentLike(row, !row.liked)
        : await creatorRequest<Comment>(
            `/api/creator/items/${encodeURIComponent(item.id)}/comments/${encodeURIComponent(row.id)}/like`,
            session!.access_token,
            "PUT",
            { liked: !row.liked },
          );
      if (current()) update(mergeComment(comments, saved));
    });
  }
  function close() {
    if (reporting || blocking || safety) {
      setReporting(null);
      setBlocking(null);
      setSafety(null);
      setError("");
    } else onClose();
  }
  async function report() {
    if (!reporting || guest) return;
    await run("report", async () => {
      await api("/api/safety/reports", {
        item_id: item.id,
        comment_id: reporting.id,
        reason,
        details: details.trim(),
      });
      if (current()) {
        setReporting(null);
        setSafety(null);
        setDetails("");
        setMessage("Report sent to Ziipa moderation.");
      }
    });
  }
  async function block() {
    if (!blocking || guest || blocking.creator_id === session?.user.id) return;
    await run("block", async () => {
      await api("/api/safety/block", {
        user_id: blocking.creator_id,
        blocked: true,
      });
      await refresh();
      if (current()) {
        setBlocking(null);
        setSafety(null);
        onClose();
      }
    });
  }

  if (!visible) return null;
  const readOnly = (guest && !allowSample) || (!guest && !session);
  const disabled = !!busy || loading;
  function row(comment: Comment, nested = false) {
    return (
      <View
        key={comment.id}
        style={[conversation.row, nested && conversation.reply]}
      >
        <CommentAvatar
          row={comment}
          token={session?.access_token}
          failed={failedAvatars.includes(comment.creator_avatar_url || "")}
          onError={() =>
            setFailedAvatars((old) => [
              ...old,
              comment.creator_avatar_url || "",
            ])
          }
          onPress={() => openProfile(comment)}
        />
        <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
          <View style={[styles.between, { gap: 8 }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Open ${comment.creator} profile`}
              disabled={comment.creator_id < 1}
              onPress={() => openProfile(comment)}
              style={{ flexShrink: 1 }}
            >
              <Text style={conversation.author}>{comment.creator}</Text>
            </Pressable>
            <Text style={styles.small}>{commentTime(comment.created_at)}</Text>
          </View>
          <Text style={styles.body}>{comment.body}</Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${comment.liked ? "Unlike" : "Like"} comment by ${comment.creator}`}
              accessibilityState={{ selected: !!comment.liked, disabled }}
              disabled={disabled}
              onPress={() => void like(comment)}
              style={conversation.smallAction}
            >
              <Heart
                size={16}
                color={comment.liked ? "#ED5B87" : color.muted}
                fill={comment.liked ? "#ED5B87" : "transparent"}
              />
              <Text style={styles.small}>{comment.likes_count || 0}</Text>
            </Pressable>
            {!nested && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Reply to ${comment.creator}`}
                disabled={disabled}
                onPress={() => startReply(comment)}
                style={conversation.smallAction}
              >
                <Text style={styles.small}>Reply</Text>
              </Pressable>
            )}
            {!guest && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Comment actions for ${comment.creator}`}
                disabled={disabled}
                onPress={() => {
                  setSafety(comment);
                  setEmojiOpen(false);
                }}
                style={[conversation.smallAction, { marginLeft: "auto" }]}
              >
                <MoreHorizontal size={19} color={color.muted} />
              </Pressable>
            )}
          </View>
        </View>
      </View>
    );
  }
  const footer = reporting ? (
    <Action
      title="Send report"
      busy={busy === "report"}
      disabled={disabled}
      onPress={() => void report()}
    />
  ) : blocking ? (
    <Action
      title="Block creator"
      busy={busy === "block"}
      disabled={disabled}
      onPress={() => void block()}
    />
  ) : safety ? undefined : readOnly ? (
    <Action title="Sign in to join in" onPress={onSignIn} />
  ) : (
    <View style={{ gap: 8 }}>
      {!!error && <Notice error text={error} />}
      {!!message && <Notice text={message} />}
      {reply && (
        <View style={styles.between}>
          <Text style={[styles.small, { flexShrink: 1 }]}>
            Replying to {reply.name}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel reply"
            onPress={() => setReply(null)}
            disabled={disabled}
            style={conversation.smallAction}
          >
            <X size={17} color={color.muted} />
          </Pressable>
        </View>
      )}
      {emojiOpen && (
        <View
          accessibilityLabel="Quick emoji"
          style={{ flexDirection: "row", flexWrap: "wrap", gap: 3 }}
        >
          {quickCommentEmoji.map((emoji) => (
            <Pressable
              key={emoji}
              accessibilityRole="button"
              accessibilityLabel={`Insert ${emoji}`}
              disabled={disabled}
              onPress={() => {
                const inserted = insertCommentEmoji(body, selection, emoji);
                setBody(inserted.body);
                setSelection(inserted.selection);
                input.current?.focus();
              }}
              style={conversation.emoji}
            >
              <Text style={{ fontSize: 23 }}>{emoji}</Text>
            </Pressable>
          ))}
        </View>
      )}
      <View style={conversation.composer}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Quick emoji"
          accessibilityState={{ expanded: emojiOpen }}
          disabled={disabled}
          onPress={() => setEmojiOpen(!emojiOpen)}
          style={conversation.emoji}
        >
          <Smile size={22} color={emojiOpen ? color.lime : color.muted} />
        </Pressable>
        <TextInput
          ref={input}
          accessibilityLabel={reply ? "Write a reply" : "Write a comment"}
          placeholder={reply ? "Write your reply…" : "Add a comment…"}
          placeholderTextColor={color.faint}
          value={body}
          onChangeText={setBody}
          selection={selection}
          onSelectionChange={(event) =>
            setSelection(event.nativeEvent.selection)
          }
          multiline
          maxLength={1000}
          editable={!disabled}
          style={conversation.input}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={
            reply
              ? "Send reply"
              : guest
                ? "Send sample comment"
                : "Send comment"
          }
          accessibilityState={{ disabled: disabled || !body.trim() }}
          disabled={disabled || !body.trim()}
          onPress={() => void send()}
          style={[
            conversation.send,
            (!body.trim() || disabled) && { opacity: 0.45 },
          ]}
        >
          {busy === "send" ? (
            <ActivityIndicator color={color.onAccent} size="small" />
          ) : (
            <Send size={19} color={color.onAccent} />
          )}
        </Pressable>
      </View>
      {guest && (
        <Text style={[styles.small, { fontSize: 11 }]}>
          Sample comments stay in this preview. Nothing is posted publicly.
        </Text>
      )}
    </View>
  );

  return (
    <Sheet
      title={
        reporting
          ? "Report comment"
          : blocking
            ? "Block creator?"
            : safety
              ? "Comment options"
              : "The conversation"
      }
      maxWidth={640}
      onClose={close}
      footer={footer}
    >
      {(safety || reporting || blocking) && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Back to comments"
          onPress={() => {
            setSafety(null);
            setReporting(null);
            setBlocking(null);
          }}
          disabled={disabled}
          style={[conversation.smallAction, { alignSelf: "flex-start" }]}
        >
          <ArrowLeft size={16} color={color.muted} />
          <Text style={styles.small}>Comments</Text>
        </Pressable>
      )}
      {(reporting || blocking) && !!error && <Notice error text={error} />}
      {reporting ? (
        <View style={{ gap: 12 }}>
          <Text style={styles.body}>
            Reports are shared only with Ziipa moderation.
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7 }}>
            {reportReasons.map(([id, title]) => (
              <Pill
                key={id}
                title={title}
                active={reason === id}
                onPress={() => {
                  if (!disabled) setReason(id);
                }}
              />
            ))}
          </View>
          <Field
            label="More context (optional)"
            value={details}
            onChangeText={setDetails}
            multiline
            maxLength={2000}
            editable={!disabled}
          />
        </View>
      ) : blocking ? (
        <Text style={styles.body}>
          Block {blocking.creator}? Their posts, media and comments will be
          hidden from your experience. You can manage blocked accounts in
          Settings.
        </Text>
      ) : safety ? (
        <View style={{ gap: 10 }}>
          <Action
            title="Report comment"
            secondary
            onPress={() => setReporting(safety)}
          />
          {safety.creator_id > 0 && safety.creator_id !== session?.user.id && (
            <Action
              title="Block creator"
              secondary
              onPress={() => setBlocking(safety)}
            />
          )}
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {readOnly && (
            <Text style={styles.small}>
              Sign in to comment, reply or like a comment.
            </Text>
          )}
          {loading && <Text style={styles.small}>Loading comments…</Text>}
          {!guest && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Refresh comments"
              disabled={disabled}
              onPress={() => void load()}
              style={[conversation.smallAction, { alignSelf: "flex-start" }]}
            >
              <Text style={styles.small}>Refresh</Text>
            </Pressable>
          )}
          {!threads.length && !loading && (
            <Text style={styles.body}>Start the conversation.</Text>
          )}
          {threads.map(({ root, replies }) => (
            <View key={root.id} style={{ gap: 2 }}>
              {row(root)}
              {(replies.length > 0 || (root.replies_count || 0) > 0) && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    expanded.includes(root.id)
                      ? `Hide replies to ${root.creator}`
                      : `View replies to ${root.creator}`
                  }
                  accessibilityState={{ expanded: expanded.includes(root.id) }}
                  onPress={() =>
                    setExpanded((old) =>
                      old.includes(root.id)
                        ? old.filter((id) => id !== root.id)
                        : [...old, root.id],
                    )
                  }
                  style={[
                    conversation.smallAction,
                    { marginLeft: 44, alignSelf: "flex-start" },
                  ]}
                >
                  <Text style={[styles.small, { color: color.lime }]}>
                    {expanded.includes(root.id)
                      ? "Hide replies"
                      : `View replies (${replies.length || root.replies_count || 0})`}
                  </Text>
                </Pressable>
              )}
              {expanded.includes(root.id) &&
                (replies.length ? (
                  replies.map((child) => row(child, true))
                ) : (
                  <Text style={[styles.small, { marginLeft: 44 }]}>
                    No visible replies loaded. Refresh to check the latest.
                  </Text>
                ))}
            </View>
          ))}
        </View>
      )}
    </Sheet>
  );
}

function CommentAvatar({
  row,
  token,
  failed,
  onError,
  onPress,
}: {
  row: Comment;
  token?: string;
  failed: boolean;
  onError: () => void;
  onPress: () => void;
}) {
  const source = useProfileImageSource(row.creator_avatar_url, token);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Open ${row.creator} profile`}
      disabled={row.creator_id < 1}
      onPress={onPress}
      style={conversation.avatar}
    >
      {source && !failed ? (
        <Image
          source={source}
          onError={onError}
          style={{ width: 32, height: 32, borderRadius: 16 }}
        />
      ) : (
        <Text style={{ color: color.onAccent, fontFamily: font.semibold }}>
          {Array.from(row.creator.trim())[0]?.toUpperCase() || "Z"}
        </Text>
      )}
    </Pressable>
  );
}
const conversation = themedStyles(() => ({
  row: { flexDirection: "row", gap: 11, paddingVertical: 8 },
  reply: {
    marginLeft: 44,
    borderLeftWidth: 1,
    borderLeftColor: color.border,
    paddingLeft: 10,
  },
  author: { color: color.text, fontFamily: font.semibold, fontSize: 14 },
  avatar: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: color.purple,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    flexShrink: 0,
  },
  smallAction: {
    minHeight: 36,
    minWidth: 36,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
  },
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    borderWidth: 1,
    borderColor: color.border,
    borderRadius: 24,
    backgroundColor: color.input,
    padding: 4,
    gap: 3,
  },
  emoji: {
    width: 40,
    height: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 40,
    maxHeight: 100,
    paddingVertical: 10,
    paddingHorizontal: 4,
    color: color.text,
    fontFamily: font.regular,
    fontSize: 15,
    lineHeight: 20,
    textAlignVertical: "top",
  },
  send: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: color.purple,
  },
}));
