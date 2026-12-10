import assert from "node:assert/strict";
import test from "node:test";
import { NotificationMessagesSession, type MessagesApi, type NotificationActivity, emptyMessagesSnapshot, notificationActivity, notificationActivityDestination, notificationActivityTitle, notificationReceipts, unreadNotificationsForSnapshot } from "../src/lib/account-messages.ts";

const endpoint = "/api/notifications/activity";
const commentsPath = "/api/notifications/comment-activity";
const openedAt = "2026-12-10T15:01:00Z";
const event = (patch: Partial<NotificationActivity> = {}): NotificationActivity => ({
  id: "7b107e2a-7e16-4dd1-9f5d-3127691f8fd2", kind: "message", peer_id: 42,
  created_at: "2026-12-10T15:00:00Z", opened_at: null, ...patch,
});
function activityApi(api: MessagesApi): MessagesApi {
  return async (path, ...args) => path === commentsPath ? [] : api(path, ...args);
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

test("in-app badges use durable events without push registration, delivery or provider acceptance", async () => {
  const state = new NotificationMessagesSession(), calls: string[] = [];
  state.select("mine", activityApi(async (path) => { calls.push(path); return [event()]; }));
  await state.refresh();
  assert.deepEqual(calls, [endpoint]);
  assert.equal(unreadNotificationsForSnapshot(state.snapshot("mine")), 1);
  assert.equal(unreadNotificationsForSnapshot(emptyMessagesSnapshot), null);
  assert.equal(unreadNotificationsForSnapshot({ ...emptyMessagesSnapshot, activity: [] }), 0);
  assert.equal(unreadNotificationsForSnapshot({ ...emptyMessagesSnapshot, activity: [event()], error: "Offline" }), null);
});

test("refresh is GET-only and deduplicated; explicit read waits for authoritative acknowledgement", async () => {
  const response = deferred<unknown>(), calls: unknown[][] = [];
  const state = new NotificationMessagesSession();
  state.select("mine", activityApi(async (...args) => { calls.push(args); return response.promise; }));
  const first = state.refresh(), second = state.refresh();
  assert.equal(first, second);
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(calls, [[endpoint]]);
  response.resolve([event()]); await first;
  assert.equal(state.snapshot("mine").activity?.[0].opened_at, null);
  const opened = deferred<unknown>();
  state.select("mine", activityApi(async (path, body) => { (calls as unknown[][]).push([path, body]); return opened.promise; }));
  const marking = state.markOpened(event().id);
  assert.equal(state.snapshot("mine").activity?.[0].opened_at, null);
  assert.equal(await state.markOpened(event().id), false);
  opened.resolve(event({ opened_at: openedAt }));
  assert.equal(await marking, true);
  assert.deepEqual(calls[1], [`${endpoint}/${event().id}/opened`, {}]);
  assert.equal(unreadNotificationsForSnapshot(state.snapshot("mine")), 0);
});

test("account change hides old rows immediately and late old reads cannot restore them", async () => {
  const old = deferred<unknown>();
  const state = new NotificationMessagesSession();
  state.select("old", activityApi(() => old.promise));
  const pending = state.refresh(); await Promise.resolve();
  assert.equal(state.snapshot("new"), emptyMessagesSnapshot);
  state.select("new", activityApi(async () => [])); await state.refresh();
  old.resolve([event()]); await pending;
  assert.deepEqual(state.snapshot("new").activity, []);
  assert.equal(state.snapshot("old"), emptyMessagesSnapshot);
});

test("sign-out before refresh starts makes no previous-account request", async () => {
  let calls = 0;
  const state = new NotificationMessagesSession();
  state.select("mine", activityApi(async () => { calls++; return [event()]; }));
  const pending = state.refresh(); state.clear(); await pending;
  assert.equal(calls, 0); assert.equal(state.snapshot("mine"), emptyMessagesSnapshot);
});

test("stale list results cannot resurrect a row opened during refresh", async () => {
  const old = deferred<unknown>(); let reads = 0;
  const state = new NotificationMessagesSession();
  state.select("mine", activityApi(async (_, body) => body === undefined
    ? (++reads === 1 ? [event()] : old.promise) : event({ opened_at: openedAt })));
  await state.refresh();
  const stale = state.refresh(); await Promise.resolve();
  assert.equal(await state.markOpened(event().id), true);
  old.resolve([event()]); await stale;
  assert.equal(unreadNotificationsForSnapshot(state.snapshot("mine")), 0);
});

test("failed and cross-account read acknowledgements never clear another account or navigate", async () => {
  const post = deferred<unknown>(); let changed = 0;
  const state = new NotificationMessagesSession(() => { changed++; });
  state.select("mine", activityApi(async (_, body) => body === undefined ? [event()] : post.promise));
  await state.refresh(); const pending = state.markOpened(event().id);
  state.select("other", activityApi(async () => [])); await state.refresh();
  post.resolve(event({ opened_at: openedAt }));
  assert.equal(await pending, false); assert.equal(changed, 0);
  state.select("mine", activityApi(async () => [event()])); await state.refresh();
  state.select("mine", activityApi(async () => { throw new Error("Read unavailable"); }));
  assert.equal(await state.markOpened(event().id), false);
  assert.equal(state.snapshot("mine").activity?.[0].opened_at, null);
});

test("opened acknowledgement must preserve the current event kind and DM peer", async () => {
  const state = new NotificationMessagesSession();
  state.select("mine", activityApi(async (_, body) => body === undefined ? [event()] : event({ peer_id: 99, opened_at: openedAt })));
  await state.refresh(); assert.equal(await state.markOpened(event().id), false);
  assert.equal(state.snapshot("mine").activity?.[0].opened_at, null);
  assert.equal(await state.markOpened("../../other"), false);
});

test("comment activity retains its distinct source endpoint even when IDs collide with other events", async () => {
  const comment = { ...event(), kind: "reply", item_id: "d3d010bd-ab2f-476d-a220-3c6d253596a9", category: "music" };
  const calls: string[] = [];
  const state = new NotificationMessagesSession();
  state.select("mine", async (path, body) => {
    calls.push(path);
    return path.startsWith(commentsPath) ? (body ? { ...comment, opened_at: openedAt } : [comment]) : [event()];
  });
  await state.refresh();
  assert.equal(unreadNotificationsForSnapshot(state.snapshot("mine")), 2);
  assert.equal(await state.markOpened(comment.id, "comment"), true);
  assert.equal(calls.at(-1), `${commentsPath}/${comment.id}/opened`);
  assert.equal(state.snapshot("mine").activity?.[0].opened_at, null);
  assert.equal(unreadNotificationsForSnapshot(state.snapshot("mine")), 1);
});

test("unavailable activity never becomes a false zero badge or synthesized delivery notification", async () => {
  const state = new NotificationMessagesSession();
  state.select("mine", activityApi(async () => { throw new Error("Offline"); }));
  await assert.doesNotReject(state.refresh());
  assert.equal(unreadNotificationsForSnapshot(state.snapshot("mine")), null);
  assert.equal(state.snapshot("mine").error, "Offline");
});

test("bounded activity parsing rejects malformed IDs, peers, dates, kinds and duplicate rows", () => {
  for (const row of [event({ id: "../../private" }), event({ peer_id: undefined }), event({ peer_id: 0 }),
    event({ peer_id: 1.5 }), event({ created_at: "bad" }), { ...event(), kind: "__proto__" }, { ...event(), kind: "Live" }])
    assert.throws(() => notificationActivity([row]));
  assert.throws(() => notificationActivity([event(), event()]));
  assert.throws(() => notificationActivity(Array.from({length: 101}, () => event())));
  assert.deepEqual(notificationActivity([{ ...event(), token: "not-retained", url: "https://evil.example" }]), [event()]);
  assert.deepEqual(notificationActivity([{ ...event({ kind: "feedback" }), peer_id: 99 }]), [{ ...event({ kind: "feedback" }), peer_id: undefined }].map(({ peer_id, ...row }) => row));
});

test("all activity destinations are fixed app routes; peer IDs only come from authenticated DM rows", () => {
  assert.deepEqual(notificationActivityDestination(event()), { screen: "Inbox", params: { recipientId: 42 } });
  assert.deepEqual(notificationActivityDestination(event({ kind: "feedback" })), { screen: "Administration", params: { tab: "feedback" } });
  assert.deepEqual(notificationActivityDestination(event({ kind: "feedback_reply" })), { screen: "Inbox", params: { tab: "feedback" } });
  for (const [kind, screen] of [["calendar", "Calendar"], ["recordings", "Recordings"], ["campaigns", "Campaigns"]] as const)
    assert.deepEqual(notificationActivityDestination(event({ kind })), { screen });
  assert.equal(notificationActivityTitle(event()), "New message");
});

test("technical receipt parser remains bounded but does not supply ordinary activity badges", () => {
  const receipt = { id: event().id, category: "messages", provider: "expo", status: "provider_accepted", detail: "Provider accepted", created_at: event().created_at, provider_accepted_at: openedAt, opened_at: null };
  assert.equal(notificationReceipts([receipt]).length, 1);
  assert.throws(() => notificationReceipts([{ ...receipt, id: "../../private" }]));
  assert.throws(() => notificationReceipts([receipt, receipt]));
});


test("rolling deployment 404 preserves real comment activity while authentication errors stay visible", async () => {
  const comment = { id: event().id, kind: "reply", item_id: "d3d010bd-ab2f-476d-a220-3c6d253596a9", category: "music", created_at: event().created_at, opened_at: null };
  const state = new NotificationMessagesSession();
  state.select("mine", async (path) => {
    if (path === endpoint) throw Object.assign(new Error("Not found"), {status: 404});
    return [comment];
  });
  await state.refresh();
  assert.deepEqual(state.snapshot("mine").activity, []);
  assert.equal(state.snapshot("mine").commentActivity.length, 1);
  assert.equal(unreadNotificationsForSnapshot(state.snapshot("mine")), 1);
  for (const status of [401, 403, 500]) {
    state.select("mine", async (path) => {
      if (path === endpoint) throw Object.assign(new Error("Refresh your access"), {status});
      return [comment];
    });
    await state.refresh();
    assert.equal(state.snapshot("mine").error, "Refresh your access");
    assert.equal(unreadNotificationsForSnapshot(state.snapshot("mine")), null);
  }
});
