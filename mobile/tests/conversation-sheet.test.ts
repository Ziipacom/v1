import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as helpers from "../src/lib/comment-conversation.ts";
import type { Comment, Item } from "../src/lib/types.ts";

type Node = { type: unknown; props: Record<string, unknown> };
const rootId = "11111111-1111-4111-8111-111111111111";
const childId = "22222222-2222-4222-8222-222222222222";
const root: Comment = {
  id: rootId,
  creator: "Ada",
  creator_id: 3,
  body: "A real comment",
  created_at: "2026-12-10T12:00:00Z",
  parent_id: null,
  liked: false,
  likes_count: 0,
  replies_count: 1,
};
const child: Comment = {
  id: childId,
  creator: "Ben",
  creator_id: 4,
  body: "First reply",
  parent_id: rootId,
  liked: false,
  likes_count: 0,
};
const source = readFileSync(
  new URL("../src/components/conversation-sheet.tsx", import.meta.url),
  "utf8",
);
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function walk(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(walk);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const node = value as Node;
  return [node, ...walk(node.props.children), ...walk(node.props.footer)];
}
function same(current: readonly unknown[], old?: readonly unknown[]) {
  return (
    old?.length === current.length &&
    current.every((v, i) => Object.is(v, old[i]))
  );
}
function harness(sample = false) {
  const slots: unknown[] = [];
  const memo = new Map<number, { value: unknown; deps: readonly unknown[] }>();
  const effects = new Map<number, readonly unknown[]>();
  const queued: (() => unknown)[] = [];
  const requests: { path: string; body?: unknown; method?: string }[] = [];
  const profiles: number[] = [];
  let rows = [root, child].map((r) => ({ ...r }));
  let samples: Comment[] = [];
  let cursor = 0,
    closed = 0,
    refreshed = 0;
  const session = sample
    ? null
    : { access_token: "synthetic-token", user: { id: 1 } };
  const api = async (path: string, body?: unknown) => {
    requests.push({ path, body });
    if (path.endsWith("/comments")) {
      if (!body) return rows;
      const data = body as { body: string; parent_id?: string };
      const saved = {
        ...child,
        id: "33333333-3333-4333-8333-333333333333",
        creator: "You",
        creator_id: 1,
        body: data.body,
        parent_id: data.parent_id || null,
      };
      rows = helpers.mergeComment(rows, saved);
      return saved;
    }
    if (path === "/api/safety/reports" || path === "/api/safety/block")
      return { ok: true };
    assert.fail(`Unexpected request ${path}`);
  };
  const context = {
    guest: sample,
    session,
    api,
    refresh: async () => {
      refreshed++;
    },
  };
  const jsx = (type: unknown, props: Record<string, unknown>) =>
    typeof type === "function" ? type(props) : { type, props };
  const modules: Record<string, unknown> = {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    react: {
      useState(initial: unknown) {
        const i = cursor++;
        if (!(i in slots)) slots[i] = initial;
        return [
          slots[i],
          (v: unknown) => {
            slots[i] = typeof v === "function" ? v(slots[i]) : v;
          },
        ];
      },
      useRef(initial: unknown) {
        const i = cursor++;
        return (slots[i] ??= { current: initial });
      },
      useMemo(fn: () => unknown, deps: readonly unknown[]) {
        const i = cursor++,
          prior = memo.get(i);
        if (prior && same(deps, prior.deps)) return prior.value;
        const value = fn();
        memo.set(i, { value, deps });
        return value;
      },
      useCallback(fn: unknown, deps: readonly unknown[]) {
        const i = cursor++,
          prior = memo.get(i);
        if (prior && same(deps, prior.deps)) return prior.value;
        memo.set(i, { value: fn, deps });
        return fn;
      },
      useEffect(fn: () => unknown, deps: readonly unknown[]) {
        const i = cursor++;
        if (same(deps, effects.get(i))) return;
        effects.set(i, deps);
        queued.push(fn);
      },
    },
    "react-native": Object.fromEntries(
      [
        "ActivityIndicator",
        "Image",
        "Pressable",
        "Text",
        "TextInput",
        "View",
      ].map((name) => [name, name]),
    ),
    "lucide-react-native": Object.fromEntries(
      ["ArrowLeft", "Heart", "MoreHorizontal", "Send", "Smile", "X"].map(
        (name) => [name, name],
      ),
    ),
    "./floating": { Sheet: "Sheet" },
    "./ui": {
      Action: "Action",
      Field: "Field",
      Notice: "Notice",
      Pill: "Pill",
    },
    "../lib/creator-request": {
      creatorRequest: async (
        path: string,
        token: string,
        method: string,
        body: { liked: boolean },
      ) => {
        assert.equal(token, "synthetic-token");
        requests.push({ path, method, body });
        const id = path.split("/").at(-2),
          found = rows.find((r) => r.id === id)!;
        const saved = {
          ...found,
          liked: body.liked,
          likes_count: body.liked ? 42 : 41,
        };
        rows = helpers.mergeComment(rows, saved);
        return saved;
      },
    },
    "../lib/comment-conversation": helpers,
    "../lib/profile-image-source": { useProfileImageSource: () => null },
    "../provider": { useZiipa: () => context },
    "../theme": {
      color: {},
      font: {},
      styles: {},
      themedStyles: (fn: () => unknown) => fn(),
      useTheme: () => {},
    },
  };
  const exports = {} as { ConversationSheet: (props: unknown) => unknown };
  new Function("exports", "require", compiled)(exports, (name: string) => {
    assert.ok(name in modules, name);
    return modules[name];
  });
  function render() {
    cursor = 0;
    const result = walk(
      exports.ConversationSheet({
        item: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } as Item,
        visible: true,
        onClose: () => {
          closed++;
        },
        onCreator: (id: number) => profiles.push(id),
        onSignIn: () => {},
        allowSample: sample,
        sampleComments: samples,
        onSampleChange: (next: Comment[]) => {
          samples = next;
        },
      }),
    );
    while (queued.length) queued.shift()!();
    return result;
  }
  function action(label: string) {
    return render().find(
      (node) =>
        node.props.accessibilityLabel === label ||
        (node.type === "Action" && node.props.title === label),
    );
  }
  function press(label: string) {
    const node = action(label);
    assert.ok(node, label);
    assert.equal(!!node.props.disabled, false, label);
    (node.props.onPress as () => void)();
  }
  function type(value: string) {
    const node = render().find((row) => row.type === "TextInput")!;
    (node.props.onChangeText as (text: string) => void)(value);
    (node.props.onSelectionChange as (event: unknown) => void)({
      nativeEvent: { selection: { start: value.length, end: value.length } },
    });
  }
  return {
    render,
    action,
    press,
    type,
    requests,
    profiles,
    samples: () => samples,
    closed: () => closed,
    refreshed: () => refreshed,
    text: () =>
      render()
        .filter((n) => n.type === "Text")
        .flatMap((n) => n.props.children)
        .filter((v) => typeof v === "string" || typeof v === "number")
        .join(" "),
  };
}

test("one-level replies are addressed to the root author without a misleading nested reply action", async () => {
  const ui = harness();
  ui.render();
  await flush();
  ui.press("View replies to Ada");
  assert.equal(ui.action("Reply to Ben"), undefined);
  ui.press("Reply to Ada");
  ui.type("A thoughtful reply");
  ui.press("Send reply");
  await flush();
  assert.deepEqual(ui.requests.at(-1), {
    path: "/api/creator/items/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/comments",
    body: { body: "A thoughtful reply", parent_id: rootId },
  });
  assert.match(ui.text(), /A thoughtful reply/);
});
test("comment likes send desired state once and display the authoritative count", async () => {
  const ui = harness();
  ui.render();
  await flush();
  const button = ui.action("Like comment by Ada")!;
  (button.props.onPress as () => void)();
  (button.props.onPress as () => void)();
  await flush();
  assert.equal(ui.requests.filter((r) => r.method === "PUT").length, 1);
  assert.deepEqual(ui.requests.at(-1)?.body, { liked: true });
  assert.ok(ui.action("Unlike comment by Ada"));
  assert.match(ui.text(), /42/);
});
test("quick emoji and guest sample comments never call a server or external provider", async () => {
  const ui = harness(true);
  ui.render();
  await flush();
  ui.type("Hello ");
  ui.press("Quick emoji");
  ui.press("Insert 🔥");
  assert.equal(
    ui.render().find((n) => n.type === "TextInput")?.props.value,
    "Hello 🔥",
  );
  ui.press("Send sample comment");
  await flush();
  assert.equal(ui.samples().length, 1);
  assert.equal(ui.samples()[0].body, "Hello 🔥");
  assert.deepEqual(ui.requests, []);
});
test("comment report is submitted only after its explicit send action", async () => {
  const ui = harness();
  ui.render();
  await flush();
  ui.press("Comment actions for Ada");
  ui.press("Report comment");
  assert.equal(
    ui.requests.filter((r) => r.path === "/api/safety/reports").length,
    0,
  );
  ui.press("Send report");
  await flush();
  assert.deepEqual(ui.requests.at(-1)?.body, {
    item_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    comment_id: rootId,
    reason: "harassment",
    details: "",
  });
});
test("blocking a comment author requires a separate confirmation and refreshes account visibility", async () => {
  const ui = harness();
  ui.render();
  await flush();
  ui.press("Comment actions for Ada");
  ui.press("Block creator");
  assert.equal(
    ui.requests.filter((r) => r.path === "/api/safety/block").length,
    0,
  );
  ui.press("Block creator");
  await flush();
  assert.deepEqual(ui.requests.at(-1)?.body, { user_id: 3, blocked: true });
  assert.equal(ui.refreshed(), 1);
  assert.equal(ui.closed(), 1);
});
test("comment profile links preserve creator identity and the composer stays in the keyboard-safe footer", async () => {
  const ui = harness();
  ui.render();
  await flush();
  ui.press("Open Ada profile");
  assert.deepEqual(ui.profiles, [3]);
  const nodes = ui.render();
  const sheet = nodes.find((n) => n.type === "Sheet")!;
  const input = walk(sheet.props.footer).find((n) => n.type === "TextInput")!;
  assert.equal(input.props.multiline, true);
  assert.equal(input.props.maxLength, 1000);
});
