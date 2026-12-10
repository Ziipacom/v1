import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

type Element = { type: any; props: Record<string, any>; key?: string };
type Hooks = { index: number; slots: any[] };

function compile(path: string) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  return new Function("exports", "require", "setTimeout", "clearTimeout", code);
}

const loadInbox = compile("../src/components/inbox.tsx");
const loadScope = compile("../src/lib/use-operation-scope.ts");
const conversationPath = "/api/inbox/conversations/2";
const feedbackPath = "/api/inbox/feedback";
const person = { id: 2, name: "Prudence" };
const stamp = "2026-12-07T14:00:00Z";
const message = (id: number, body: string, sender_id = 2) => ({
  id,
  body,
  sender_id,
  created_at: stamp,
});
const feedback = (body: string) => ({
  id: "00000000-0000-4000-8000-00000000000f",
  kind: "bug",
  body,
  status: "open",
  created_at: stamp,
});

function ui(respond: (path: string, body?: any) => unknown = () => [], initialAccount = 1) {
  const exports: Record<string, any> = {},
    scope: Record<string, any> = {};
  const calls: Array<{ path: string; body: any }> = [],
    destinations: string[] = [];
  const mounted = new Map<string, Hooks>();
  const appListeners = new Set<(state: string) => void>();
  const timers = new Map<number, () => void>();
  let feedbackRequested = false;
  let timerId = 0,
    focused = true;
  const appState = {
    currentState: "active",
    addEventListener: (_event: string, fn: (state: string) => void) => {
      appListeners.add(fn);
      return { remove: () => appListeners.delete(fn) };
    },
  };
  const native = new Proxy({}, { get: (_, name) => (name === "AppState" ? appState : name) });
  let current: Hooks,
    live: Set<string>,
    effects: Array<() => void> = [],
    account = initialAccount,
    nextId = 0;
  const react = {
    useRef(value: unknown) {
      const slot = current.index++;
      return (current.slots[slot] ??= { current: value });
    },
    useState(value: unknown) {
      const slots = current.slots,
        slot = current.index++;
      if (!(slot in slots)) slots[slot] = typeof value === "function" ? value() : value;
      return [
        slots[slot],
        (next: any) => {
          slots[slot] = typeof next === "function" ? next(slots[slot]) : next;
        },
      ];
    },
    useEffect(run: () => void | (() => void), deps: unknown[]) {
      const slots = current.slots,
        slot = current.index++,
        previous = slots[slot];
      if (previous && !deps.some((value, index) => value !== previous.deps[index])) return;
      const effect = { deps, clean: undefined as void | (() => void) };
      slots[slot] = effect;
      effects.push(() => {
        previous?.clean?.();
        effect.clean = run();
      });
    },
    useCallback(run: unknown) {
      return run;
    },
  };
  const jsx = (type: any, props: Element["props"], key?: string): Element => ({
    type,
    props,
    key,
  });
  const action = (props: Element["props"]) =>
    jsx("Pressable", {
      ...props,
      accessibilityLabel: props.label ?? props.title,
    });
  const api = async (path: string, body?: any) => {
    calls.push({ path, body });
    return respond(path, body);
  };
  class ApiError extends Error {
    status = 503;
  }

  loadScope(scope, () => react);
  loadInbox(
    exports,
    (name: string) => {
      if (name === "react") return react;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
      if (name === "react-native" || name === "lucide-react-native") return native;
      if (name === "@react-navigation/native") return { useIsFocused: () => focused };
      if (name === "expo-crypto")
        return {
          randomUUID: () => "00000000-0000-4000-8000-" + String(++nextId).padStart(12, "0"),
        };
      if (name === "../lib/api") return { ApiError };
      if (name === "../lib/use-operation-scope") return scope;
      if (name === "../provider")
        return {
          useZiipa: () => ({
            api,
            session: account
              ? {
                  access_token: "local-account-" + account,
                  user: { id: account },
                }
              : null,
            guest: !account,
          }),
        };
      if (name === "../theme") return { color: {}, font: {}, styles: {}, useTheme() {} };
      if (name === "./desktop-layout") return { useDesktopLayout: () => ({ desktop: false }) };
      if (name === "./desktop-workspace") return { workspace: {} };
      if (name === "./floating")
        return {
          Sheet: ({ title, onClose, children, footer }: Element["props"]) =>
            jsx("Sheet", {
              title,
              children: [action({ label: "Close panel", onPress: onClose }), children, footer],
            }),
        };
      if (name === "./ui")
        return {
          Action: action,
          IconButton: action,
          Field: ({ label, ...props }: Element["props"]) =>
            jsx("TextInput", { ...props, accessibilityLabel: label }),
          Notice: ({ text }: Element["props"]) => jsx("Notice", { children: text }),
        };
      throw new Error("Unexpected Inbox dependency " + name);
    },
    (fn: () => void) => {
      const id = ++timerId;
      timers.set(id, fn);
      return id;
    },
    (id: number) => timers.delete(id),
  );

  const notifications = () => destinations.push("notifications"),
    signIn = () => destinations.push("sign-in");
  let recipient: number | undefined;
  const recipientOpened = () => {
    recipient = undefined;
  };
  function walk(node: any, path: string): any[] {
    if (Array.isArray(node))
      return node.flatMap((child, index) => walk(child, path + "." + (child?.key ?? index)));
    if (!node || typeof node !== "object" || !("props" in node))
      return typeof node === "string" ? [node] : [];
    if (typeof node.type !== "function") return [node, ...walk(node.props.children, path + "h")];
    const id = path + ":" + node.type.name + ":" + (node.key ?? "");
    live.add(id);
    let hooks = mounted.get(id);
    if (!hooks) mounted.set(id, (hooks = { index: 0, slots: [] }));
    hooks.index = 0;
    current = hooks;
    return walk(node.type(node.props), id + "c");
  }
  function render() {
    live = new Set();
    const list = walk(
      jsx(exports.CreatorInbox, {
        recipientId: recipient,
        openFeedback: feedbackRequested,
        onFeedbackOpened: () => { feedbackRequested = false; },
        onNotifications: notifications,
        onSignIn: signIn,
        onRecipientOpened: recipientOpened,
      }),
      "root",
    );
    for (const [id, hooks] of mounted) {
      if (live.has(id)) continue;
      mounted.delete(id);
      for (const slot of hooks.slots) slot?.clean?.();
    }
    const queued = effects;
    effects = [];
    queued.forEach((effect) => effect());
    return list;
  }
  async function settle() {
    for (let pass = 0; pass < 7; pass++) {
      render();
      await Promise.resolve();
    }
    return render();
  }
  function byLabel(label: string) {
    const node = render().find((item) => item?.props?.accessibilityLabel === label);
    assert.ok(node, label + " should be in the rendered Inbox");
    return node.props;
  }
  function press(label: string) {
    const button = byLabel(label);
    assert.equal(!!(button.disabled || button.busy), false);
    button.onPress();
  }
  function edit(label: string, text: string) {
    byLabel(label).onChangeText(text);
  }
  function texts() {
    return render().filter((node) => typeof node === "string");
  }
  return {
    calls,
    destinations,
    byLabel,
    press,
    edit,
    settle,
    texts,
    setActive(value: boolean) {
      appState.currentState = value ? "active" : "background";
      appListeners.forEach((listener) => listener(appState.currentState));
    },
    setFocused(value: boolean) {
      focused = value;
    },
    poll() {
      const work = [...timers.values()];
      timers.clear();
      work.forEach((fn) => fn());
    },
    setAccount(value: number) {
      account = value;
    },
    openFeedback() { feedbackRequested = true; },
    openRecipient(value: number) {
      recipient = value;
    },
    pressText(label: string) {
      const control = render().find(
        (item) => item?.type === "Pressable" && item.props.children?.props?.children === label,
      );
      assert.ok(control, label + " choice should be rendered");
      control.props.onPress();
    },
  };
}

test("Inbox offers sign in to guests without calling private endpoints", async () => {
  const page = ui(undefined, 0);
  await page.settle();
  assert.ok(page.texts().includes("Sign in to send messages and feedback."));
  page.press("Sign in");
  assert.deepEqual(page.destinations, ["sign-in"]);
  assert.deepEqual(page.calls, []);
  page.setAccount(1);
  await page.settle();
  assert.ok(page.texts().includes("No messages yet"));
  page.press("Notifications");
  assert.equal(page.destinations.at(-1), "notifications");
});

test("emoji and quoted replies preserve request identity and expose recipient read state", async () => {
  const incoming = message(5, "Can you help?");
  let attempts = 0;
  const page = ui((path, body) => {
    if (path === conversationPath + "/read") return { through_id: 5, updated: 1 };
    if (path === conversationPath && body) {
      if (++attempts === 1) throw new Error("uncertain");
      return { ...message(6, body.body, 1), reply_to_id: 5, reply: incoming, read_at: stamp };
    }
    if (path === conversationPath) return { person, messages: [incoming], next_before: null };
    return [{ person, last_message: incoming, unread_count: 1 }];
  });
  await page.settle();
  assert.ok(page.byLabel("1 unread messages"));
  page.openRecipient(2);
  await page.settle();
  assert.deepEqual(page.calls.find((call) => call.path.endsWith("/read"))?.body, { through_id: 5 });
  page.press("Reply to message 5");
  page.press("Choose emoji");
  page.press("Add 👍");
  assert.equal(page.byLabel("Message").value, "👍");
  page.press("Send message");
  await page.settle();
  assert.ok(page.byLabel("Cancel reply"));
  page.press("Send message");
  await page.settle();
  const sends = page.calls.filter((call) => call.path === conversationPath && call.body);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0].body, sends[1].body);
  assert.equal(sends[0].body.reply_to_id, 5);
  assert.ok(page.texts().includes(" · Read"));
  assert.throws(() => page.byLabel("Cancel reply"), /rendered Inbox/);
});

test("automatic refresh stops offscreen and in background and resumes only while active", async () => {
  const page = ui();
  await page.settle();
  const initial = page.calls.length;
  page.poll();
  await page.settle();
  assert.equal(page.calls.length, initial + 1);
  page.setActive(false);
  await page.settle();
  const background = page.calls.length;
  page.poll();
  await page.settle();
  assert.equal(page.calls.length, background);
  page.setActive(true);
  await page.settle();
  assert.equal(page.calls.length, background + 1);
  page.setFocused(false);
  await page.settle();
  const hidden = page.calls.length;
  page.poll();
  await page.settle();
  assert.equal(page.calls.length, hidden);
  page.setAccount(0);
  await page.settle();
  page.poll();
  await page.settle();
  assert.equal(page.calls.length, hidden);
});

test("explicit name search, older-message pagination, and idempotent reply retry", async () => {
  let postAttempts = 0;
  let rejectFirst: (error: Error) => void = () => {};
  const incoming = message(5, "Can you review this?");
  const page = ui((path, body) => {
    if (path === "/api/inbox/people?q=Prudence%20%26") return [person];
    if (path === conversationPath + "?before=5")
      return {
        person,
        messages: [message(3, "Earlier discussion")],
        next_before: null,
      };
    if (path === conversationPath && body) {
      if (++postAttempts === 1)
        return new Promise((_, reject) => {
          rejectFirst = reject;
        });
      return message(6, body.body, 1);
    }
    if (path === conversationPath) return { person, messages: [incoming], next_before: 5 };
    return [];
  });
  await page.settle();
  page.press("New message");
  page.edit("Search people by name", "Prudence &");
  assert.equal(page.calls.filter((call) => call.path.includes("/people")).length, 0);
  page.press("Search people");
  await page.settle();
  page.press("Prudence");
  await page.settle();
  page.press("Older messages");
  await page.settle();
  assert.ok(page.texts().includes("Earlier discussion"));
  assert.ok(page.texts().includes(incoming.body));
  assert.throws(() => page.byLabel("Older messages"), /rendered Inbox/);
  page.edit("Message", "  <b>Thanks</b>  ");
  const send = page.byLabel("Send message").onPress;
  send();
  send();
  assert.equal(postAttempts, 1);
  rejectFirst(new Error("private test diagnostic"));
  await page.settle();
  assert.ok(page.texts().includes("Couldn’t send your message."));
  assert.ok(!page.texts().includes("private test diagnostic"));
  assert.equal(page.byLabel("Message").value, "  <b>Thanks</b>  ");
  page.press("Close panel");
  page.openRecipient(2);
  await page.settle();
  assert.equal(page.byLabel("Message").value, "  <b>Thanks</b>  ");
  page.press("Send message");
  await page.settle();
  assert.ok(page.texts().includes("<b>Thanks</b>"));
  assert.ok(page.texts().includes("Message sent"));
  assert.equal(page.byLabel("Message").value, "");
  const sent = page.calls
    .filter((call) => call.path === conversationPath && call.body)
    .map((call) => call.body);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body, "<b>Thanks</b>");
  assert.deepEqual(sent[0], sent[1]);
});

test("feedback is submitted to Ziipa with its category and shows staff replies", async () => {
  const receipts: Array<ReturnType<typeof feedback> & { staff_reply: string }> = [];
  const page = ui((path, body) => {
    if (path !== feedbackPath) return [];
    if (!body) return { items: receipts };
    const saved = feedback(body.body);
    receipts.push({
      ...saved,
      status: "reviewing",
      staff_reply: "We’re reviewing this.",
    });
    return saved;
  });
  await page.settle();
  page.press("Feedback");
  await page.settle();
  page.pressText("Bug");
  page.edit("Your feedback", "An uploader issue");
  page.press("Send feedback");
  await page.settle();
  const submission = page.calls.find((call) => call.path === feedbackPath && call.body);
  assert.equal(submission?.body?.kind, "bug");
  assert.equal(submission?.body?.body, "An uploader issue");
  assert.ok(submission?.body?.request_id);
  assert.ok(page.texts().includes("Feedback sent"));
  assert.ok(page.texts().includes("Ziipa replied"));
  assert.ok(page.texts().includes("We’re reviewing this."));
});

test("only received messages expose report and blocking requires confirmation", async () => {
  const page = ui((path) => {
    if (path === conversationPath)
      return {
        person,
        messages: [message(1, "Hi"), message(2, "Hello", 1)],
        next_before: null,
      };
    if (path.endsWith("/report")) return { id: "receipt" };
    if (path === "/api/safety/block") return {};
    return [];
  });
  await page.settle();
  page.openRecipient(2);
  const initial = await page.settle();
  assert.equal(
    initial.filter((node) => node?.props?.accessibilityLabel === "Report message").length,
    1,
  );
  page.press("Report message");
  page.edit("Reason", "Unwanted message");
  page.press("Send report");
  await page.settle();
  assert.deepEqual(
    page.calls.find((call) => call.path.endsWith("/report")),
    {
      path: "/api/inbox/messages/1/report",
      body: { body: "Unwanted message" },
    },
  );
  assert.ok(page.texts().includes("Message reported"));
  page.press("Block this person");
  page.press("Cancel");
  assert.ok(!page.calls.some((call) => call.path === "/api/safety/block"));
  page.press("Block this person");
  page.press("Block");
  await page.settle();
  assert.deepEqual(page.calls.find((call) => call.path === "/api/safety/block")?.body, {
    user_id: 2,
    blocked: true,
  });
});

test("account switches ignore late private history", async () => {
  let resolveOld: (value: unknown) => void = () => {};
  const page = ui((path) => {
    if (path === conversationPath)
      return new Promise((resolve) => {
        resolveOld = resolve;
      });
    return [];
  });
  await page.settle();
  page.openRecipient(2);
  await page.settle();
  page.setAccount(7);
  resolveOld({
    person,
    messages: [message(5, "Private history of the first account")],
    next_before: null,
  });
  await page.settle();
  assert.ok(page.texts().includes("No messages yet"));
  assert.ok(!page.texts().includes("Private history of the first account"));
  assert.throws(() => page.byLabel("Message"), /rendered Inbox/);
});

test("a different signed-in account never inherits an unsent draft", async () => {
  const page = ui((path) =>
    path === conversationPath ? { person, messages: [], next_before: null } : [],
  );
  await page.settle();
  page.openRecipient(2);
  await page.settle();
  page.edit("Message", "First account’s unfinished message");
  page.setAccount(7);
  await page.settle();
  page.openRecipient(2);
  await page.settle();
  assert.equal(page.byLabel("Message").value, "");
});


test("feedback notification opens the existing private feedback panel and consumes its route request", async () => {
  const page = ui((path) => path === feedbackPath ? { items: [feedback("A saved submission")] } : []);
  await page.settle();
  page.openFeedback(); await page.settle();
  assert.ok(page.texts().includes("A saved submission"));
  assert.ok(page.byLabel("Your feedback"));
  assert.ok(page.calls.some((call) => call.path === feedbackPath));
  assert.equal(page.calls.some((call) => call.body !== undefined), false);
});
