import type { Comment } from "./types";

export const quickCommentEmoji = [
  "❤️",
  "🔥",
  "👏",
  "✨",
  "😂",
  "🙌",
  "💜",
  "🎉",
];

/** Only roots and their visible one-level replies belong in the conversation. */
export function commentThreads(rows: Comment[]) {
  const unique = Array.from(new Map(rows.map((row) => [row.id, row])).values());
  return unique
    .filter((row) => !row.parent_id)
    .map((root) => ({
      root,
      replies: unique
        .filter((row) => row.parent_id === root.id)
        .sort(
          (a, b) =>
            (Date.parse(a.created_at || "") || 0) -
            (Date.parse(b.created_at || "") || 0),
        ),
    }));
}

export function mergeComment(rows: Comment[], entry: Comment) {
  if (rows.some((row) => row.id === entry.id))
    return rows.map((row) => (row.id === entry.id ? entry : row));
  const result = entry.parent_id ? [...rows, entry] : [entry, ...rows];
  return entry.parent_id
    ? result.map((row) =>
        row.id === entry.parent_id
          ? {
              ...row,
              replies_count: Math.max(
                row.replies_count || 0,
                result.filter((value) => value.parent_id === row.id).length,
              ),
            }
          : row,
      )
    : result;
}

export function sampleCommentLike(row: Comment, liked: boolean): Comment {
  const delta = Number(liked) - Number(!!row.liked);
  return {
    ...row,
    liked,
    likes_count: Math.max(0, (row.likes_count || 0) + delta),
  };
}

export function insertCommentEmoji(
  body: string,
  selection: { start: number; end: number },
  emoji: string,
) {
  const start = Math.max(0, Math.min(body.length, selection.start));
  const end = Math.max(start, Math.min(body.length, selection.end));
  const value = body.slice(0, start) + emoji + body.slice(end);
  if (value.length > 1000) return { body, selection: { start, end } };
  const cursor = start + emoji.length;
  return { body: value, selection: { start: cursor, end: cursor } };
}

export function commentTime(iso?: string, now = Date.now()) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return "";
  const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000));
  if (minutes < 1) return "Now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 10080) return `${Math.floor(minutes / 1440)}d`;
  return new Date(iso).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}
