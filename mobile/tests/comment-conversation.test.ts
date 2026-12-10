import assert from "node:assert/strict";
import test from "node:test";
import {
  commentThreads,
  commentTime,
  insertCommentEmoji,
  mergeComment,
  sampleCommentLike,
} from "../src/lib/comment-conversation.ts";
import type { Comment } from "../src/lib/types.ts";
const row = (id: string, parent_id?: string | null): Comment => ({
  id,
  parent_id,
  creator: id,
  creator_id: 1,
  body: id,
});

test("flat comments become one-level visible threads without orphan replies or duplicate roots", () => {
  const roots = commentThreads([
    row("a"),
    row("reply", "a"),
    row("orphan", "missing"),
    row("nested", "reply"),
    { ...row("a"), body: "fresh" },
  ]);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].root.body, "fresh");
  assert.deepEqual(
    roots[0].replies.map((r) => r.id),
    ["reply"],
  );
});
test("posted replies update their root count while server reactions replace exact rows", () => {
  const rows = mergeComment([row("a")], row("r", "a"));
  assert.equal(rows[0].replies_count, 1);
  const changed = mergeComment(rows, {
    ...row("r", "a"),
    liked: true,
    likes_count: 42,
  });
  assert.equal(changed.length, 2);
  assert.equal(changed[1].likes_count, 42);
});
test("preview desired-state likes are idempotent and cannot become negative", () => {
  const first = sampleCommentLike(row("a"), true);
  assert.equal(first.likes_count, 1);
  assert.equal(sampleCommentLike(first, true).likes_count, 1);
  assert.equal(
    sampleCommentLike(sampleCommentLike(first, false), false).likes_count,
    0,
  );
});
test("emoji insertion respects the current selection and never truncates an emoji at the limit", () => {
  assert.deepEqual(
    insertCommentEmoji("Hello there", { start: 6, end: 11 }, "🔥"),
    { body: "Hello 🔥", selection: { start: 8, end: 8 } },
  );
  assert.equal(
    insertCommentEmoji("x".repeat(999), { start: 999, end: 999 }, "🔥").body
      .length,
    999,
  );
  assert.equal(
    insertCommentEmoji("x".repeat(998), { start: 998, end: 998 }, "🔥").body
      .length,
    1000,
  );
});
test("comment times use actual optional timestamps rather than inventing ages", () => {
  const now = Date.parse("2026-12-10T12:00:00Z");
  assert.equal(commentTime(undefined, now), "");
  assert.equal(commentTime("invalid", now), "");
  assert.equal(commentTime("2026-12-10T11:57:00Z", now), "3m");
  assert.equal(commentTime("2026-12-10T10:00:00Z", now), "2h");
});
