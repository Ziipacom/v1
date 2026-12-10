import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as messages from "../src/lib/account-messages.ts";

const id = "7b107e2a-7e16-4dd1-9f5d-3127691f8fd2";
const stamp = "2026-12-10T15:00:00Z";
const event = (kind: messages.NotificationActivity["kind"]): messages.NotificationActivity => ({ id, kind, peer_id: 42, created_at: stamp, opened_at: null });
function ui(options: {desktop?: boolean; guest?: boolean; kind?: messages.NotificationActivity["kind"]; comment?: boolean; mark?: () => Promise<boolean>} = {}) {
  const exports: Record<string, any> = {}, navigated: unknown[][] = [], marked: unknown[][] = [];
  const jsx = (type: any, props: any) => ({type, props});
  const source = ts.transpileModule(readFileSync(new URL("../src/screens/account-messages.tsx", import.meta.url), "utf8"), {
    compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX},
  }).outputText;
  new Function("exports", "require", source)(exports, (name: string): any => {
    if (name === "react") return {useCallback: (fn: any) => fn};
    if (name === "react/jsx-runtime") return {jsx, jsxs: jsx, Fragment: "Fragment"};
    if (name === "react-native") return new Proxy({}, {get: (_, key) => key});
    if (name === "lucide-react-native") return new Proxy({}, {get: (_, key) => key});
    if (name === "../provider") return {useZiipa: () => ({session: options.guest ? null : {access_token: "fixture"}, guest: !!options.guest})};
    if (name === "../lib/account-messages") return messages;
    if (name === "../lib/use-account-messages") return {useNotificationMessages: () => ({
      activity: options.comment ? [] : [event(options.kind ?? "message")],
      commentActivity: options.comment ? [{id, kind: "reply", item_id: "d3d010bd-ab2f-476d-a220-3c6d253596a9", category: "music", created_at: stamp, opened_at: null}] : [],
      loading: false, markingId: null, error: "", unreadNotifications: 1, refresh: async () => {},
      markOpened: async (...args: any[]) => { marked.push(args); return options.mark ? options.mark() : true; },
    })};
    if (name === "../components/desktop-layout") return {useDesktopLayout: () => ({desktop: !!options.desktop})};
    if (name === "../components/desktop-workspace") return {workspace: {}, WorkspaceHeading: "WorkspaceHeading"};
    if (name === "../components/inbox") return {CreatorInbox: "CreatorInbox"};
    if (name === "../components/ui") return {Notice: "Notice"};
    if (name === "../theme") return {color: {}, font: {}, styles: {}};
    throw new Error("Unexpected dependency " + name);
  });
  const navigation = {navigate: (...args: any[]) => navigated.push(args)};
  function walk(node: any): any[] {
    if (Array.isArray(node)) return node.flatMap(walk);
    if (!node || typeof node !== "object" || !("props" in node)) return [node];
    return typeof node.type === "function" ? walk(node.type(node.props)) : [node, ...walk(node.props.children)];
  }
  const nodes = walk(exports.NotificationMessagesScreen({navigation}));
  const button = (label: string) => {
    const node = nodes.find((node) => node?.props?.accessibilityLabel === label);
    assert.ok(node, label); return node.props;
  };
  return {nodes, button, navigated, marked};
}

for (const desktop of [false, true]) test(`${desktop ? "desktop" : "native"} notifications open the authenticated peer only after confirmed read`, async () => {
  let resolve!: (value: boolean) => void;
  const pending = new Promise<boolean>((yes) => {resolve = yes;});
  const page = ui({desktop, mark: () => pending});
  const pressed = page.button("New message, new. Open conversation").onPress();
  assert.deepEqual(page.marked, [[id, "activity"]]);
  assert.deepEqual(page.navigated, []);
  resolve(true); await pressed;
  assert.deepEqual(page.navigated, [["Inbox", {recipientId: 42}]]);
  assert.doesNotMatch(JSON.stringify(page.nodes), /provider_accepted|delivery_id|Provider accepted|expo_token/);
});

test("staff feedback and personal replies use separate existing, server-authorized destinations", async () => {
  const staff = ui({kind: "feedback"});
  await staff.button("New feedback to review, new. Open feedback").onPress();
  assert.deepEqual(staff.navigated, [["Administration", {tab: "feedback"}]]);
  const own = ui({kind: "feedback_reply"});
  await own.button("Reply to your feedback, new. Open feedback").onPress();
  assert.deepEqual(own.navigated, [["Inbox", {tab: "feedback"}]]);
});

test("comment notifications retain the comments route and failed reads do not navigate", async () => {
  const page = ui({comment: true});
  await page.button("New reply to your comment, new. Open comments").onPress();
  assert.deepEqual(page.marked, [[id, "comment"]]);
  assert.deepEqual(page.navigated, [["Watch", {itemId: "d3d010bd-ab2f-476d-a220-3c6d253596a9", category: "music", openComments: true}]]);
  const failed = ui({mark: async () => false});
  await failed.button("New message, new. Open conversation").onPress();
  assert.deepEqual(failed.navigated, []);
});

test("guest center never exposes private rows and settings remains explicit", () => {
  const page = ui({guest: true});
  assert.equal(page.nodes.some((node) => node?.props?.accessibilityLabel?.includes("Open conversation")), false);
  assert.ok(page.nodes.some((node) => node?.type === "Notice" && /Sign in/.test(node.props.text)));
  page.button("Notification settings").onPress();
  assert.deepEqual(page.navigated, [["Notifications", {tab: "Preferences"}]]);
});


test("native notification tap routes only to the center, never a peer or payload route, and detaches on cleanup", async () => {
  const exported: Record<string, any> = {}, navigated: unknown[][] = [];
  let callback!: (data: unknown) => void;
  let cleanup!: () => void;
  let removed = 0;
  const code = ts.transpileModule(readFileSync(new URL("../src/components/notification-bridge.tsx", import.meta.url), "utf8"), {
    compilerOptions: {target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX},
  }).outputText;
  new Function("exports", "require", code)(exported, (name: string): any => {
    if (name === "react") return {useEffect: (fn: () => () => void) => {cleanup = fn();}};
    if (name === "@react-navigation/native") return {useNavigation: () => ({navigate: (...args: any[]) => navigated.push(args)})};
    if (name === "../provider") return {useZiipa: () => ({session: {access_token: "fixture"}})};
    if (name === "../lib/notification-types") return {notificationOpened: (data: any) => data.kind === "ziipa_notification" ? id : null};
    if (name === "../lib/notification-client") return {nativeNotificationListener: async (fn: typeof callback) => {callback = fn; return () => {removed++;};}};
    throw new Error("Unexpected bridge dependency " + name);
  });
  exported.NotificationBridge(); await Promise.resolve();
  callback({kind: "ziipa_notification", category: "messages", peer_id: 999, route: "https://evil.example"});
  assert.deepEqual(navigated, [["NotificationMessages"]]);
  cleanup();
  callback({kind: "ziipa_notification"});
  assert.equal(navigated.length, 1);
  assert.equal(removed, 1);
});
