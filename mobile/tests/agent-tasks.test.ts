import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import {
  agentTaskActive,
  type AgentTaskDetail,
} from "../src/lib/agent-types.ts";

type Node = { type: unknown; props: Record<string, any> };
const compiled = ts.transpileModule(
  readFileSync(
    new URL("../src/components/agent-tasks.tsx", import.meta.url),
    "utf8",
  ),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  },
).outputText;
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function walk(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(walk);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const node = value as Node;
  return [node, ...walk(node.props.children)];
}
function same(a: readonly unknown[], b?: readonly unknown[]) {
  return (
    b?.length === a.length &&
    a.every((value, index) => Object.is(value, b[index]))
  );
}
function harness(desktop = false, mode = "local") {
  const slots: any[] = [];
  const memo = new Map<number, { deps: readonly unknown[]; value: unknown }>();
  const effects = new Map<
    number,
    { deps: readonly unknown[]; cleanup?: () => void }
  >();
  const pending: (() => void)[] = [];
  let cursor = 0;
  let session = { access_token: "synthetic-a" };
  let detailRequest: (() => Promise<AgentTaskDetail>) | undefined;
  const changes: boolean[] = [];
  const requests: { path: string; method?: string; body?: any }[] = [];
  let task: AgentTaskDetail = {
    id: "task-one",
    objective: "Organize owned media",
    project_id: null,
    render_item_id: null,
    allowed_tools: ["project.create"],
    max_steps: 5,
    step_count: 0,
    model_calls: 0,
    status: "running",
    detail: "Processing private task",
    revision: 1,
    created_at: "2026-12-10T12:00:00Z",
    updated_at: "2026-12-10T12:00:00Z",
    started_at: null,
    deadline: null,
    steps: [],
  };
  const policy = {
    enabled: true,
    allowed_tools: ["project.create"],
    max_steps: 5,
    daily_task_limit: 5,
    revision: 1,
    updated_at: null,
  };
  const config = {
    enabled: true,
    worker_ready: true,
    can_run: true,
    inference: { mode, available: true, model: "synthetic" },
    tools: [{ id: "project.create", title: "Create private project" }],
    effective_tools: ["project.create"],
    max_steps: 10,
    detail: "Ready",
  };
  const api = async (path: string, method?: string, body?: any) => {
    requests.push({ path, method, body });
    if (path.endsWith("/config")) return config;
    if (path.endsWith("/policy")) return policy;
    if (path === "/api/os/agent/tasks")
      return method === "POST" ? { ...task } : [{ ...task }];
    if (path === "/api/os/agent/tasks/task-one")
      return detailRequest
        ? detailRequest()
        : { ...task, steps: [...task.steps] };
    const action = path.split("/").at(-1);
    if (["pause", "resume", "cancel"].includes(action!)) {
      task = {
        ...task,
        status:
          action === "pause"
            ? "paused"
            : action === "resume"
              ? "running"
              : "cancelled",
        revision: task.revision + 1,
      };
      return { ...task };
    }
    assert.fail(`Unexpected request ${path}`);
  };
  const jsx = (type: unknown, props: Node["props"]) => ({ type, props });
  const mockReact = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots))
        slots[index] = typeof initial === "function" ? initial() : initial;
      return [
        slots[index],
        (next: any) => {
          slots[index] = typeof next === "function" ? next(slots[index]) : next;
        },
      ];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      return (slots[index] ??= { current: initial });
    },
    useCallback(value: unknown, deps: readonly unknown[]) {
      const index = cursor++,
        prior = memo.get(index);
      if (prior && same(deps, prior.deps)) return prior.value;
      memo.set(index, { value, deps });
      return value;
    },
    useEffect(fn: () => unknown, deps: readonly unknown[]) {
      const index = cursor++,
        prior = effects.get(index);
      if (same(deps, prior?.deps)) return;
      pending.push(() => {
        prior?.cleanup?.();
        const cleanup = fn();
        effects.set(index, {
          deps,
          cleanup:
            typeof cleanup === "function" ? (cleanup as () => void) : undefined,
        });
      });
    },
  };
  const modules: Record<string, unknown> = {
    react: mockReact,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": {
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
      Switch: "Switch",
      AppState: {
        currentState: "active",
        addEventListener: () => ({ remove() {} }),
      },
    },
    "lucide-react-native": new Proxy({}, { get: (_, name) => name }),
    "expo-crypto": { randomUUID: () => "synthetic-request-id" },
    "../provider": { useZiipa: () => ({ session }) },
    "./desktop-layout": { useDesktopLayout: () => ({ desktop }) },
    "../theme": { styles: {}, color: {}, font: {} },
    "../lib/agent-types": { agentTaskActive },
    "../lib/media-os-types": { readableStatus: (value: string) => value },
    "./ui": {
      Action: "Action",
      Field: "Field",
      Notice: "Notice",
      Pill: "Pill",
    },
    "./info-tip": { InfoTip: "InfoTip" },
    "./help-label": { HelpLabel: "HelpLabel" },
    "./personal-library": { LibrarySection: "LibrarySection" },
  };
  const out: any = {};
  new Function("exports", "require", "setTimeout", "clearTimeout", compiled)(
    out,
    (name: string) => {
      assert.ok(name in modules, `Unexpected dependency ${name}`);
      return modules[name];
    },
    () => 1,
    () => {},
  );
  const onDetailChange = (open: boolean) => changes.push(open);
  const render = () => {
    cursor = 0;
    const nodes = walk(
      out.AgentTasks({ api, projects: [], permissions() {}, onDetailChange }),
    );
    pending.splice(0).forEach((effect) => effect());
    return nodes;
  };
  const find = (label: string) => {
    const node = render().find(
      (node) =>
        node.props.accessibilityLabel === label ||
        node.props.title === label ||
        node.props.label === label ||
        (typeof node.props.onPress === "function" &&
          walk(node.props.children).some(
            (child) => child.props.children === label,
          )),
    );
    assert.ok(node, `Missing control ${label}`);
    return node;
  };
  return {
    render,
    find,
    requests,
    changes,
    open: async () => {
      find("Activity").props.onPress();
      find("Review Organize owned media").props.onPress();
      await flush();
    },
    ready: async () => {
      render();
      await flush();
      render();
      await flush();
    },
    deferDetail: (request: () => Promise<AgentTaskDetail>) => {
      detailRequest = request;
    },
    current: () => ({ ...task }),
    switchAccount: async () => {
      session = { access_token: "synthetic-b" };
      render();
      await flush();
    },
  };
}

test("Agent task progress stays in the existing parent panel and Back returns to task activity", async () => {
  for (const desktop of [false, true]) {
    const ui = harness(desktop);
    await ui.ready();
    await ui.open();
    const nodes = ui.render();
    assert.ok(nodes.some((node) => node.props.testID === "agent-task-detail"));
    assert.equal(
      nodes.some((node) => node.type === "Sheet" || node.type === "Modal"),
      false,
    );
    assert.equal(
      nodes.some((node) => node.props.accessibilityRole === "tab"),
      false,
    );
    assert.ok(ui.find("Pause task"));
    ui.find("Cancel remaining work").props.onPress();
    assert.ok(ui.find("Confirm cancellation"));
    ui.find("Back to tasks").props.onPress();
    assert.equal(
      ui.render().some((node) => node.props.testID === "agent-task-detail"),
      false,
    );
    assert.ok(ui.find("Review Organize owned media"));
    assert.equal(ui.find("Activity").props.accessibilityState.selected, true);
    await ui.open();
    assert.ok(ui.find("Cancel remaining work"));
    assert.equal(
      ui.render().some((node) => node.props.title === "Confirm cancellation"),
      false,
    );
    assert.deepEqual(ui.changes, [true, false, true]);
  }
});

test("inline progress preserves real pause/resume/cancellation controls and does not reopen on refresh", async () => {
  const ui = harness();
  await ui.ready();
  await ui.open();
  ui.find("Pause task").props.onPress();
  await flush();
  assert.ok(ui.find("Resume task"));
  ui.find("Resume task").props.onPress();
  await flush();
  assert.ok(ui.find("Pause task"));
  ui.find("Cancel remaining work").props.onPress();
  ui.find("Confirm cancellation").props.onPress();
  await flush();
  const writes = ui.requests.filter((request) => request.method === "POST");
  assert.deepEqual(
    writes.map((request) => request.path.split("/").at(-1)),
    ["pause", "resume", "cancel"],
  );
  assert.deepEqual(
    writes.map((request) => request.body.revision),
    [1, 2, 3],
  );
  assert.equal(
    ui.render().some((node) => node.props.title === "Cancel remaining work"),
    false,
  );
  assert.deepEqual(ui.changes, [true]);
});

test("task navigation retains an unfinished objective and confirmed creation opens inline progress once", async () => {
  const ui = harness();
  await ui.ready();
  ui.find("What should Ziipa complete?").props.onChangeText(
    "Keep this private objective",
  );
  await ui.open();
  ui.find("Back to tasks").props.onPress();
  ui.find("Tasks").props.onPress();
  assert.equal(
    ui.find("What should Ziipa complete?").props.value,
    "Keep this private objective",
  );
  ui.find("Review task").props.onPress();
  assert.equal(
    ui.requests.filter((request) => request.method === "POST").length,
    0,
  );
  ui.find("Confirm task").props.onPress();
  await flush();
  assert.ok(
    ui.render().some((node) => node.props.testID === "agent-task-detail"),
  );
  const queued = ui.requests.filter(
    (request) =>
      request.path === "/api/os/agent/tasks" && request.method === "POST",
  );
  assert.equal(queued.length, 1);
  assert.equal(queued[0].body.objective, "Keep this private objective");
  assert.deepEqual(ui.changes, [true, false, true]);
});

test("Back invalidates pending progress refresh and account changes clear the inline detail", async () => {
  const ui = harness();
  await ui.ready();
  await ui.open();
  let resolve!: (value: AgentTaskDetail) => void;
  ui.deferDetail(
    () =>
      new Promise((yes) => {
        resolve = yes;
      }),
  );
  ui.find("Refresh agent").props.onPress();
  await flush();
  ui.find("Back to tasks").props.onPress();
  resolve(ui.current());
  await flush();
  assert.equal(
    ui.render().some((node) => node.props.testID === "agent-task-detail"),
    false,
  );
  assert.deepEqual(ui.changes, [true, false]);
  ui.deferDetail(async () => ui.current());
  await ui.open();
  await ui.switchAccount();
  assert.equal(
    ui.render().some((node) => node.props.testID === "agent-task-detail"),
    false,
  );
});

test("hosted tasks require review and send only after Allow", async () => {
  const ui = harness(false, "hosted_ai");
  await ui.ready();
  ui.find("What should Ziipa complete?").props.onChangeText("Prepare my launch");
  ui.find("Review task").props.onPress();
  assert.equal(ui.requests.some((r) => r.method === "POST"), false);
  ui.find("Allow AI & start task").props.onPress();
  await flush();
  assert.equal(ui.requests.find((r) => r.method === "POST")?.body.allow_hosted_ai, true);
});
