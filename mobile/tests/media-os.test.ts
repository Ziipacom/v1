import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import * as sections from "../src/lib/agent-os-navigation.ts";
import * as mediaOS from "../src/lib/media-os-types.ts";
import {
  economicTotals,
  goalStepsFromText,
  isoInstant,
  parseMinorAmount,
  type RevenueEntry,
} from "../src/lib/media-os-types.ts";

test("scheduled instants require a timezone and reject impossible calendar dates", () => {
  assert.equal(
    isoInstant("2026-10-20T18:00:00-04:00"),
    "2026-10-20T22:00:00.000Z",
  );
  assert.equal(isoInstant(""), null);
  assert.equal(isoInstant("2028-02-29T00:00:00Z"), "2028-02-29T00:00:00.000Z");
  for (const invalid of [
    "2026-10-20T18:00",
    "2026-02-30T00:00:00Z",
    "2026-10-20T24:00:00Z",
    "2026-10-20T10:60:00Z",
  ])
    assert.throws(() => isoInstant(invalid));
  assert.throws(() => isoInstant("", true));
});
test("ledger amounts preserve minor units and reject fractional or unsafe input", () => {
  assert.equal(parseMinorAmount("1250"), 1250);
  for (const invalid of ["12.50", "-100", "0", "1e9", "99999999999999999", ""])
    assert.throws(() => parseMinorAmount(invalid));
});
test("economics keep currencies and expected payments separate from realized income", () => {
  const entry = (
    amount_minor: number,
    currency: string,
    type: RevenueEntry["type"],
    status: RevenueEntry["status"],
  ): RevenueEntry => ({
    id: "id",
    amount_minor,
    currency,
    type,
    status,
    category: "creator",
    note: "",
    occurred_at: "2026-10-20T00:00:00Z",
    item_id: null,
  });
  assert.deepEqual(
    economicTotals([
      entry(1000, "USD", "income", "received"),
      entry(250, "USD", "expense", "received"),
      entry(50000, "USD", "income", "expected"),
      entry(200, "JPY", "expense", "expected"),
    ]),
    {
      USD: {
        received: 1000,
        spent: 250,
        expectedIncome: 50000,
        expectedExpense: 0,
      },
      JPY: { received: 0, spent: 0, expectedIncome: 0, expectedExpense: 200 },
    },
  );
});
test("repeated goal step titles preserve distinct identity and progress", () => {
  assert.deepEqual(
    goalStepsFromText(
      "Record\nRecord\nPublish",
      [
        { id: "first", title: "Record", completed: true },
        { id: "second", title: "Record", completed: false },
      ],
      "new",
    ),
    [
      { id: "first", title: "Record", completed: true },
      { id: "second", title: "Record", completed: false },
      { id: "new-2", title: "Publish", completed: false },
    ],
  );
  assert.throws(() => goalStepsFromText("a".repeat(141)));
});

test("Media OS opens section content from home and closes it without leaving the workspace", () => {
  type UIElement = { type: string | Function; props: Record<string, any> };
  const jsx = (type: UIElement["type"], props: UIElement["props"]) => ({
    type,
    props,
  });
  const walk = (value: any): UIElement[] =>
    Array.isArray(value)
      ? value.flatMap(walk)
      : value && typeof value === "object" && "props" in value
        ? [value, ...walk(value.props.children)]
        : [];
  const hooks: any[] = [];
  const effects: { run: () => unknown; dependencies: unknown[] }[] = [];
  let focused = true;
  let owner = "fixture";
  let dictationEnabled = false;
  let cursor = 0;
  const react = {
    useState(initial: any) {
      const slot = cursor++;
      if (!(slot in hooks))
        hooks[slot] = typeof initial === "function" ? initial() : initial;
      return [
        hooks[slot],
        (next: any) => {
          hooks[slot] = typeof next === "function" ? next(hooks[slot]) : next;
        },
      ];
    },
    useRef(initial: any) {
      return (hooks[cursor++] ||= { current: initial });
    },
    useCallback: (fn: Function) => fn,
    useEffect: (run: () => unknown, dependencies: unknown[]) =>
      effects.push({ run, dependencies }),
  };
  const navigations: string[] = [];
  const mocks: Record<string, any> = {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native-safe-area-context": {
      useSafeAreaInsets: () => ({ bottom: 24 }),
    },
    "@react-navigation/native": { useIsFocused: () => focused },
    "../components/desktop-layout": {
      useDesktopLayout: () => ({ desktop: false, contentWidth: 320 }),
    },
    "../lib/agent-os-navigation": sections,
    "../lib/media-os-types": mediaOS,
    "../lib/automation-chat": { createAutomationChatController: () => ({}) },
    "../lib/automation-dictation": {
      useAutomationDictation: (props: { enabled: boolean }) => {
        dictationEnabled = props.enabled;
        return { cancel() {} };
      },
    },
    "../provider": {
      useZiipa: () => ({ session: owner ? { access_token: owner } : null }),
    },
    "../theme": { color: {}, font: {}, styles: {} },
  };
  const exports: Record<string, Function> = {};
  const source = readFileSync(
    new URL("../src/screens/media-os.tsx", import.meta.url),
    "utf8",
  );
  const translated = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const elements = new Proxy({}, { get: (_, name) => name });
  new Function("exports", "require", translated)(
    exports,
    (name: string) => mocks[name] ?? elements,
  );
  const route: { params: { tab?: string; prompt?: string } } = { params: {} };
  const navigation = {
    navigate: (name: string) => navigations.push(name),
    setParams: (params: typeof route.params) =>
      Object.assign(route.params, params),
  };
  const render = () => {
    cursor = 0;
    effects.length = 0;
    return walk(exports.MediaOSScreen({ route, navigation }));
  };
  const sheet = () => render().find((node) => node.type === "Sheet");
  const named = (nodes: UIElement[], name: string) =>
    nodes.some(
      (node) => typeof node.type === "function" && node.type.name === name,
    );
  const press = (name: string) =>
    render()
      .find((node) => node.props.accessibilityLabel === name)!
      .props.onPress();

  const home = render();
  assert.equal(sheet(), undefined);
  assert.equal(dictationEnabled, true);
  assert.ok(named(home, "WorkspaceSnapshot"));
  assert.equal(named(home, "Overview"), false);
  assert.ok(
    home.some((node) => node.props.testID === "media-os-automate-actions"),
  );
  assert.ok(
    home.some((node) => node.props.testID === "media-os-automation-chat"),
  );
  const tabRow = home.find((node) => node.props.testID === "media-os-tabs")!;
  assert.equal(tabRow.type, "ScrollView");
  assert.equal(tabRow.props.horizontal, true);
  const buttons: UIElement[] = tabRow.props.children;
  assert.deepEqual(
    buttons.map(({ props }) => props.accessibilityLabel),
    ["Overview", "Library", "Work OS", "Insights"],
  );
  assert.ok(
    buttons.every(
      ({ props }) =>
        props.style.flexShrink === 0 && props.style.minHeight >= 44,
    ),
  );

  const screens = {
    Overview: "Overview",
    Library: "LibraryPanel",
    Insights: "InsightsPanel",
  };
  for (const [label, panel] of Object.entries(screens)) {
    press(label);
    const opened = sheet()!;
    assert.equal(opened.props.title, label);
    assert.equal(dictationEnabled, false);
    const body = walk(opened.props.children);
    assert.ok(named(body, panel));
    assert.ok(!body.some((node) => node.props.testID === "media-os-tabs"));
    assert.ok(
      !body.some((node) => node.props.testID === "media-os-automate-actions"),
    );
    opened.props.onClose();
    assert.equal(sheet(), undefined);
  }

  press("Work OS");
  assert.equal(sheet()!.props.title, "Work OS");
  assert.equal(route.params.tab, "Agent");
  const workTabs = render().find(
    (node) => node.props.testID === "work-os-menu",
  )!;
  assert.deepEqual(
    walk(workTabs.props.children)
      .filter((node) => node.props.accessibilityRole === "tab")
      .map((node) => node.props.accessibilityLabel),
    ["Work OS Agent", "Work OS Memory", "Work OS Assist", "Work OS Tasks"],
  );
  press("Work OS Tasks");
  assert.equal(route.params.tab, "Workflows");
  assert.ok(named(walk(sheet()!.props.children), "WorkflowsPanel"));
  effects.find((effect) => effect.dependencies[0] === "Workflows")!.run();
  sheet()!.props.onClose();
  press("Work OS");
  assert.equal(route.params.tab, "Workflows");
  sheet()!.props.onClose();
  assert.deepEqual(navigations, []);

  press("Notifications & devices");
  render()
    .find(
      (node) =>
        typeof node.type === "function" &&
        node.type.name === "WorkspaceSnapshot",
    )!
    .props.onCreations();
  assert.deepEqual(navigations, ["Notifications", "CreatorStudio"]);

  route.params = { tab: "Library" };
  assert.equal(sheet()!.props.title, "Library");
  focused = false;
  assert.equal(sheet(), undefined);
  effects
    .find(
      (effect) =>
        effect.dependencies[0] === false &&
        effect.dependencies[1] === navigation,
    )!
    .run();
  focused = true;
  assert.equal(sheet(), undefined);

  owner = "";
  route.params = { tab: "Assistant", prompt: "Plan a studio session" };
  render();
  effects
    .find((effect) => effect.dependencies[0] === route.params.prompt)!
    .run();
  assert.equal(route.params.prompt, undefined);
  render();
  assert.equal(route.params.tab, "Assistant");
});
