import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { compactStudioEntry, destinationFromSearch } from "../src/lib/desktop-navigation.ts";
import {
  ageDeclaration,
  canEditPrivateCreation,
  registrationRequirements,
  requiresPrivateWorkspace,
} from "../src/lib/age-eligibility.ts";

const contract = {
  contract: "eligibility-v2",
  policy_version: "2026-12-11",
  minimum_age: 13,
} as const;
const now = new Date("2026-12-11T23:59:59Z");

test("registration discovery refuses unknown or malformed contracts", () => {
  assert.deepEqual(registrationRequirements(contract), contract);
  assert.equal(registrationRequirements(null), null);
  assert.equal(registrationRequirements({ ...contract, contract: "adult-v1" }), null);
  assert.equal(registrationRequirements({ ...contract, minimum_age: 12 }), null);
  assert.equal(registrationRequirements({ ...contract, policy_version: "unknown" }), null);
});

test("the client validates the UTC birthday boundary and only sends an explicit v2 declaration", () => {
  const declaration = ageDeclaration(contract, "2013-12-11", true, now);
  assert.deepEqual(declaration, {
    eligibility_contract: "eligibility-v2",
    date_of_birth: "2013-12-11",
    accepted_policies: true,
    policy_version: "2026-12-11",
  });
  assert.throws(() => ageDeclaration(contract, "2013-12-12", true, now), /age requirement/);
  assert.throws(() => ageDeclaration(contract, "2012-02-30", true, now), /valid date/);
  assert.throws(() => ageDeclaration(contract, "2011-05-05", false, now), /Accept the terms/);
  assert.throws(() => ageDeclaration({ ...contract, minimum_age: 18 }, "2008-12-12", true, now), /age requirement/);
  assert.doesNotThrow(() => ageDeclaration({ ...contract, minimum_age: 18 }, "2008-12-11", true, now));
});

test("the workspace follows authoritative age restrictions and fails closed on incomplete identity", () => {
  assert.equal(requiresPrivateWorkspace(null), false);
  assert.equal(requiresPrivateWorkspace({}), true);
  assert.equal(requiresPrivateWorkspace({ age_band: "18+" }), true);
  assert.equal(requiresPrivateWorkspace({ age_band: "18+", teen_restricted: false }), false);
  assert.equal(requiresPrivateWorkspace({ age_band: "unknown", teen_restricted: false }), false);
  assert.equal(requiresPrivateWorkspace({ age_band: "unknown", teen_restricted: true }), true);
  assert.equal(requiresPrivateWorkspace({ age_band: "13-15", teen_restricted: false }), true);
  assert.equal(requiresPrivateWorkspace({ age_band: "16-17", teen_restricted: true }), true);
});

test("private editing accepts only this account's real drafts", () => {
  const draft = { creator_id: 7, visibility: "draft", demo: false };
  assert.equal(canEditPrivateCreation(draft, 7), true);
  assert.equal(canEditPrivateCreation(draft, 12), false);
  assert.equal(canEditPrivateCreation({ ...draft, demo: true }, 7), false);
  assert.equal(canEditPrivateCreation({ ...draft, visibility: "hidden" }, 7), false);
  assert.equal(canEditPrivateCreation({ ...draft, visibility: "published" }, 7), false);
  assert.equal(canEditPrivateCreation(draft, undefined), false);
});

test("all signed-in members get the same Discover navigation and deep links", () => {
  const source = readFileSync(new URL("../src/navigation.tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exported: Record<string, any> = {};
  let user = { id: 1, age_band: "16-17", teen_restricted: true };
  const jsx = (type: any, props: any, key?: string) => ({ type, props, key });
  const fakeWindow = { location: { search: "?view=wallet", pathname: "/studio/index.html" } };
  new Function("exports", "require", "window", compiled + "\nexports.testEntry=NavigationContent;")(
    exported,
    (name: string) => {
      if (name === "react") return {
        useEffect() {},
        useMemo: (compute: any) => compute(),
        useRef: (current: any) => ({ current }),
        useState: (initial: any) => [initial, () => {}],
      };
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
      if (name === "react-native") return { Platform: { OS: "web" } };
      if (name === "@react-navigation/native") return {
        NavigationContainer: "Navigation",
        useNavigationContainerRef: () => ({ isReady: () => false }),
        DarkTheme: { colors: {} },
      };
      if (name === "@react-navigation/native-stack") return {
        createNativeStackNavigator: () => ({ Navigator: "Stack", Screen: "Screen" }),
      };
      if (name === "./provider") return {
        useZiipa: () => ({ session: { user }, data: { drafts: [] }, loading: false, guest: false }),
      };
      if (name === "./theme") return { useTheme: () => ({ resolvedMode: "dark" }), color: {} };
      if (name === "./lib/config") return { portalMode: true };
      if (name === "./lib/age-eligibility") return { requiresPrivateWorkspace };
      if (name === "./lib/desktop-navigation") return { compactStudioEntry, destinationFromSearch };
      if (name === "./components/desktop-layout") return { useDesktopLayout: () => ({ desktop: true }) };
      return new Proxy({}, { get: (_, key) => String(key) });
    },
    fakeWindow,
  );
  const nodes = (value: any): any[] => Array.isArray(value) ? value.flatMap(nodes) :
    value?.props ? [value, ...nodes(value.props.children)] : [];
  const screens = (value: any) => nodes(value).filter((node) => node.type === "Screen").map((node) => node.props.name);

  const restricted = exported.testEntry();
  user = { id: 2, age_band: "18+", teen_restricted: false };
  const adult = exported.testEntry();
  assert.notEqual(adult.key, restricted.key);
  for (const age_band of ["13-15", "16-17", "unknown"]) {
    user = { id: 3, age_band, teen_restricted: true };
    const member = exported.testEntry();
    assert.deepEqual(screens(member), screens(adult));
    assert.ok(screens(member).includes("Main") && screens(member).includes("Studio"));
    assert.ok(nodes(member).some((node) => node.type === "NotificationBridge"));
    assert.equal(member.props.linking.getStateFromPath(fakeWindow.location.search).routes[0].name, "Utility");
  }
  assert.equal(adult.props.linking.getStateFromPath(fakeWindow.location.search).routes[0].name, "Utility");
  assert.ok(screens(adult).includes("Store"));
  assert.ok(screens(adult).includes("Inbox"));
});
