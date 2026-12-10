import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import {
  emptyWorkspace,
  goalStepsFromText,
  isoInstant,
  readableStatus,
} from "../src/lib/media-os-types.ts";
import type { Workspace } from "../src/lib/media-os-types.ts";

type Node = { type: string; props: Record<string, unknown> };
const source = readFileSync(
  new URL("../src/screens/media-os.tsx", import.meta.url),
  "utf8",
);
const fragment = source.slice(
  source.indexOf("function Overview({"),
  source.indexOf("function LibraryPanel({"),
);
const compiled = ts.transpileModule(fragment + "\nexport { Overview };", {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;
function walk(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(walk);
  if (!value || typeof value !== "object" || !("props" in value)) return [];
  const node = value as Node;
  return [
    node,
    ...walk(node.props.children),
    ...walk(node.props.main),
    ...walk(node.props.aside),
  ];
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
function form(desktop: boolean, workspace: Workspace = emptyWorkspace()) {
  const slots: unknown[] = [];
  let cursor = 0,
    busy = false,
    succeeds = true;
  const requests: { path: string; method: string; body: unknown }[] = [];
  const useState = (initial: unknown) => {
    const i = cursor++;
    if (!(i in slots)) slots[i] = initial;
    return [
      slots[i],
      (next: unknown) => {
        slots[i] = typeof next === "function" ? next(slots[i]) : next;
      },
    ];
  };
  const jsx = (type: string, props: Node["props"]) => ({ type, props });
  const exports = {} as { Overview: (props: unknown) => unknown };
  const leaves = [
    "Block",
    "Field",
    "Choices",
    "Action",
    "Notice",
    "ProjectPicker",
    "DateField",
    "Remove",
    "Toggle",
    "WorkspaceColumns",
    "FolderOpen",
    "Plus",
  ];
  new Function(
    "exports",
    "require",
    "useState",
    "useDesktopLayout",
    "color",
    "font",
    "styles",
    "Pressable",
    "Text",
    "View",
    ...leaves,
    "goalStepsFromText",
    "isoInstant",
    "readableStatus",
    compiled,
  )(
    exports,
    (name: string) => {
      assert.equal(name, "react/jsx-runtime");
      return { jsx, jsxs: jsx, Fragment: "Fragment" };
    },
    useState,
    () => ({ desktop }),
    {},
    {},
    {},
    "Pressable",
    "Text",
    "View",
    ...leaves,
    goalStepsFromText,
    isoInstant,
    readableStatus,
  );
  const mutate = async (path: string, method: string, body: unknown) => {
    requests.push({ path, method, body });
    return succeeds;
  };
  function render() {
    cursor = 0;
    return walk(exports.Overview({ workspace, busy, mutate }));
  }
  function node(type: string, label: string) {
    const value = render().find(
      (n) =>
        n.type === type &&
        (n.props.label === label ||
          n.props.title === label ||
          n.props.accessibilityLabel === label),
    );
    assert.ok(value, `${type}: ${label}`);
    return value;
  }
  function press(title: string) {
    const value = render().find(
      (n) =>
        n.props.accessibilityLabel === title ||
        (n.type === "Action" && n.props.title === title),
    );
    assert.ok(value, title);
    (value.props.onPress as () => void)();
  }
  function write(label: string, value: string) {
    (node("Field", label).props.onChangeText as (v: string) => void)(value);
  }
  return {
    render,
    node,
    press,
    write,
    requests,
    setBusy: (v: boolean) => {
      busy = v;
    },
    setSuccess: (v: boolean) => {
      succeeds = v;
    },
  };
}

test("mobile and desktop show only the selected creation form while both drafts survive switching", () => {
  for (const desktop of [false, true]) {
    const ui = form(desktop);
    assert.equal(
      ui
        .render()
        .filter((n) => n.type === "Field" && n.props.label === "Project name")
        .length,
      1,
    );
    assert.equal(
      ui.render().some((n) => n.props.label === "Goal title"),
      false,
    );
    ui.write("Project name", "Travel film");
    ui.write("Description", "Project draft");
    ui.press("Set Goal");
    assert.equal(
      ui.render().some((n) => n.props.label === "Project name"),
      false,
    );
    ui.write("Goal title", "Publish two episodes");
    ui.write("What does success look like?", "Goal draft");
    ui.write("Steps (one per line)", "Record\nPublish");
    ui.press("Start Project");
    assert.equal(ui.node("Field", "Project name").props.value, "Travel film");
    assert.equal(ui.node("Field", "Description").props.value, "Project draft");
    ui.press("Set Goal");
    assert.equal(
      ui.node("Field", "Goal title").props.value,
      "Publish two episodes",
    );
    assert.equal(
      ui.node("Field", "What does success look like?").props.value,
      "Goal draft",
    );
    assert.equal(
      ui.node("Field", "Steps (one per line)").props.value,
      "Record\nPublish",
    );
    assert.deepEqual(ui.requests, []);
  }
});

test("saving the project keeps the other goal draft and preserves existing mutation semantics", async () => {
  const ui = form(false);
  ui.press("Set Goal");
  ui.write("Goal title", "Keep this goal draft");
  ui.press("Start Project");
  ui.write("Project name", "My project");
  ui.write("Description", "A private workspace project");
  ui.setSuccess(false);
  ui.press("Create project");
  await flush();
  assert.equal(ui.node("Field", "Project name").props.value, "My project");
  ui.setSuccess(true);
  ui.press("Create project");
  await flush();
  assert.deepEqual(ui.requests.at(-1), {
    path: "/api/os/projects",
    method: "POST",
    body: {
      name: "My project",
      description: "A private workspace project",
      status: "active",
      asset_ids: [],
    },
  });
  assert.equal(ui.node("Field", "Project name").props.value, "");
  ui.press("Set Goal");
  assert.equal(
    ui.node("Field", "Goal title").props.value,
    "Keep this goal draft",
  );
});

test("editing a saved goal selects its form and preserves revision and completed step identities", async () => {
  const workspace = emptyWorkspace();
  workspace.goals = [
    {
      id: "goal-id",
      title: "An existing goal",
      description: "Goal details",
      project_id: null,
      due_at: null,
      status: "active",
      revision: 7,
      steps: [{ id: "step-id", title: "Record", completed: true }],
    },
  ];
  const ui = form(true, workspace);
  ui.write("Project name", "Unsaved project");
  ui.press("Edit goal");
  assert.equal(ui.node("Field", "Goal title").props.value, "An existing goal");
  assert.equal(
    (
      ui.node("Pressable", "Set Goal").props.accessibilityState as {
        selected: boolean;
      }
    ).selected,
    true,
  );
  ui.press("Save goal changes");
  await flush();
  assert.deepEqual(ui.requests[0], {
    path: "/api/os/goals/goal-id",
    method: "PATCH",
    body: {
      title: "An existing goal",
      description: "Goal details",
      project_id: null,
      due_at: null,
      status: "active",
      revision: 7,
      steps: [{ id: "step-id", title: "Record", completed: true }],
    },
  });
  ui.press("Start Project");
  assert.equal(ui.node("Field", "Project name").props.value, "Unsaved project");
});

test("busy segmented controls expose selected/disabled state without silently switching or saving", () => {
  const ui = form(false);
  ui.setBusy(true);
  const goal = ui.node("Pressable", "Set Goal");
  assert.equal(goal.props.disabled, true);
  ui.press("Set Goal");
  assert.equal(
    ui.render().some((n) => n.props.label === "Goal title"),
    false,
  );
  assert.deepEqual(ui.requests, []);
});
