import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as discovery from "../src/lib/discovery-feed.ts";
import * as domain from "../src/lib/domain.ts";
import {
  emptyNetworkHub,
  type NetworkHub,
  type NetworkMedia,
} from "../src/lib/network-hub.ts";
import { emptyPreferences, type Item } from "../src/lib/types.ts";

type Node = { type: unknown; props: Record<string, any> };
function hooks() {
  const slots: any[] = [];
  let cursor = 0,
    changed = false;
  let effects: (() => void)[] = [];
  const react: any = {
    useState(initial: any) {
      const id = cursor++;
      slots[id] ||= {
        value: typeof initial === "function" ? initial() : initial,
      };
      return [
        slots[id].value,
        (next: any) => {
          const value =
            typeof next === "function" ? next(slots[id].value) : next;
          changed ||= !Object.is(value, slots[id].value);
          slots[id].value = value;
        },
      ];
    },
    useRef(initial: unknown) {
      const id = cursor++;
      return (slots[id] ||= { current: initial });
    },
    useMemo(fn: () => any, deps: unknown[]) {
      const id = cursor++,
        old = slots[id];
      if (!old || deps.some((value, n) => !Object.is(value, old.deps[n])))
        slots[id] = { deps, value: fn() };
      return slots[id].value;
    },
    useCallback(fn: unknown, deps: unknown[]) {
      return react.useMemo(() => fn, deps);
    },
    useEffect(fn: () => any, deps: unknown[] = []) {
      const id = cursor++,
        old = slots[id];
      if (!old || deps.some((value, n) => !Object.is(value, old.deps[n])))
        effects.push(() => {
          old?.cleanup?.();
          slots[id] = { deps, cleanup: fn() };
        });
    },
    useSyncExternalStore(_subscribe: unknown, getSnapshot: () => unknown) {
      return getSnapshot();
    },
  };
  return {
    react,
    render<T>(fn: () => T, flush = true) {
      let result!: T;
      for (let n = 0; n < 10; n++) {
        cursor = 0;
        changed = false;
        effects = [];
        result = fn();
        if (!flush) return result;
        effects.forEach((effect) => effect());
        if (!changed) return result;
      }
      throw new Error("Discovery did not settle");
    },
    unmount: () => slots.forEach((slot) => slot?.cleanup?.()),
  };
}
function compile(path: string, require: (name: string) => unknown) {
  const code = ts.transpileModule(
    readFileSync(new URL(path, import.meta.url), "utf8"),
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  const exported: Record<string, any> = {};
  new Function("exports", "require", code)(exported, require);
  return exported;
}
const creation = (id: string): Item => ({
  id,
  title: id,
  description: "Public",
  creator: "Creator",
  creator_id: 1,
  category: "video",
  visibility: "published",
  demo: false,
  label: "Post",
  tags: [],
  city: "",
  cover: "",
  media_url: `/api/creator/media/${id}`,
  content_type: "video/mp4",
});
const media: NetworkMedia = {
  id: "at://did:plc:abcdefghijklmnopqrstuvwx/app.bsky.feed.post/one",
  provider: "bluesky",
  title: "Network post",
  text: "Public snapshot",
  kind: "image",
  author: "Network author",
  handle: "author.bsky.social",
  url: "https://bsky.app/profile/did:plc:abcdefghijklmnopqrstuvwx/post/one",
};
function importedHub() {
  const result = emptyNetworkHub();
  Object.assign(result.providers[0], {
    status: "linked",
    auth_type: "public_profile",
    can_sync: true,
    revision: "link-a",
    handle: "author.bsky.social",
    profile_url: "https://bsky.app/profile/author.bsky.social",
  });
  result.media = [media];
  return result;
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function feedHook() {
  const runtime = hooks();
  const requests: {
    owner: string;
    path: string;
    result: ReturnType<typeof deferred<NetworkHub>>;
  }[] = [];
  const opened: string[] = [];
  let refreshes = 0;
  const context = {
    guest: false,
    session: { access_token: "account-a", user: { id: 1 } },
    data: {
      items: [creation("public")],
      preferences: emptyPreferences,
      connections: importedHub().providers,
    },
    refreshing: false,
    refresh: async () => {
      refreshes++;
    },
    api: async (path: string) => {
      const result = deferred<NetworkHub>();
      requests.push({ owner: context.session.access_token, path, result });
      return result.promise;
    },
  };
  const exported = compile("../src/lib/use-discovery-feed.ts", (name) => {
    if (name === "react") return runtime.react;
    if (name === "@react-navigation/native")
      return {
        useFocusEffect: (fn: () => any) => runtime.react.useEffect(fn, [fn]),
      };
    if (name === "react-native")
      return {
        Linking: {
          openURL: async (url: string) => {
            opened.push(url);
          },
        },
      };
    if (name === "../provider") return { useZiipa: () => context };
    if (name === "./discovery-feed") return discovery;
    if (name === "./use-network-snapshot-expiry")
      return compile(
        "../src/lib/use-network-snapshot-expiry.ts",
        (dependency) => {
          if (dependency === "react") return runtime.react;
          if (dependency === "./discovery-feed") return discovery;
          throw new Error(dependency);
        },
      );
    throw new Error(name);
  });
  const render = (flush = true) =>
    runtime.render(() => exported.useDiscoveryFeed(), flush) as ReturnType<
      typeof import("../src/lib/use-discovery-feed").useDiscoveryFeed
    >;
  return {
    context,
    requests,
    opened,
    render,
    unmount: runtime.unmount,
    refreshes: () => refreshes,
  };
}

test("Discover reads Ziipa creators without loading connected accounts", async () => {
  const ui = feedHook();
  const first = ui.render();
  assert.ok(first.entries.length > 0);
  assert.ok(first.entries.every((entry) => entry.source === "ziipa"));
  assert.equal(ui.requests.length, 0);
  await first.refreshFeed();
  assert.equal(ui.refreshes(), 1);
  assert.notEqual(ui.render().seed, first.seed);
  assert.equal(ui.requests.length, 0);
  ui.unmount();
});

test("Discover replaces the previous member’s feed immediately on account change", () => {
  const ui = feedHook();
  ui.render();
  ui.context.session = { access_token: "account-b", user: { id: 2 } };
  ui.context.data.items = [creation("new-post"), creation("another-post")];
  assert.deepEqual(ui.render(false).entries.map((e) => e.source === "ziipa" && e.item.id).sort(),
    ["another-post", "new-post"]);
  assert.equal(ui.requests.length, 0);
  ui.unmount();
});

function flatten(value: any): Node[] {
  if (Array.isArray(value)) return value.flatMap(flatten);
  return !value || typeof value !== "object" || !value.props
    ? []
    : [value, ...flatten(value.props.children)];
}

test("Studio Discover's media surface opens Ziipa's existing feed and attributed network originals separately", () => {
  const runtime = hooks(),
    opened: string[] = [],
    network: string[] = [];
  const ziipa = creation("public");
  const entries: discovery.DiscoveryEntry[] = [
    { id: "ziipa:public", source: "ziipa", item: ziipa },
    { id: "network:one", source: "network", media },
  ];
  const props = {
    items: [ziipa],
    entries,
    editing: false,
    adsEligible: false,
    refreshKey: 1,
    onOpen: (item: Item) => opened.push(item.id),
    onOpenNetwork: (item: NetworkMedia) => network.push(item.url),
  };
  let availableAd: object | null = null;
  const jsx = (type: unknown, values: any) => ({ type, props: values });
  const exported = compile("../src/components/studio-feed.tsx", (name) => {
    if (name === "react") return runtime.react;
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "react-native")
      return {
        FlatList: "FlatList",
        View: "View",
        Text: "Text",
        Pressable: "Pressable",
        StyleSheet: { absoluteFill: {} },
      };
    if (name === "expo-linear-gradient")
      return { LinearGradient: "LinearGradient" };
    if (name === "lucide-react-native")
      return new Proxy({}, { get: (_, key) => String(key) });
    if (name === "./reel-media") return { ReelMedia: "ReelMedia" };
    if (name === "./sponsored-ad")
      return {
        SponsoredAdCard: "SponsoredAdCard",
        useSponsoredAd: (_placement: string, eligible: boolean) =>
          eligible ? availableAd : null,
      };
    if (name === "./discovery-network-card")
      return { DiscoveryNetworkPreview: "NetworkPreview" };
    if (name === "./device-preferences")
      return {
        useDevicePreferences: () => ({
          ready: true,
          reducedMotion: false,
          preferences: { autoplay: true, startMuted: true },
        }),
      };
    if (name === "../lib/domain") return domain;
    if (name === "../lib/discovery-feed") return discovery;
    if (name === "../theme")
      return {
        useTheme() {},
        color: {},
        font: {},
        themedStyles: (fn: () => any) => fn(),
      };
    throw new Error(name);
  });
  const render = () =>
    flatten(runtime.render(() => exported.StudioFeed(props)));
  let nodes = render();
  nodes[0].props.onLayout({ nativeEvent: { layout: { height: 600 } } });
  nodes = render();
  const list = nodes.find((node) => node.type === "FlatList")!;
  const row = (index: number) =>
    flatten(list.props.renderItem({ item: entries[index], index }));
  row(0)
    .find(
      (node) => node.props.accessibilityLabel === "Open public in Gallery feed",
    )!
    .props.onPress();
  assert.deepEqual(opened, ["public"]);
  row(1)
    .find(
      (node) =>
        node.props.accessibilityLabel === "Open Network post on Bluesky",
    )!
    .props.onPress();
  assert.deepEqual(network, [media.url]);
  assert.equal(
    row(1).some((node) => node.type === "ReelMedia"),
    false,
    "an imported post is not an owned Ziipa player or social post",
  );
  props.editing = true;
  nodes = render();
  const pausedList = nodes.find((node) => node.type === "FlatList")!;
  assert.equal(pausedList.props.scrollEnabled, false);
  const pausedRow = flatten(
    pausedList.props.renderItem({ item: entries[0], index: 0 }),
  );
  assert.equal(
    pausedRow.find(
      (node) => node.props.accessibilityLabel === "Open public in Gallery feed",
    )!.props.disabled,
    true,
  );
  props.editing = false;
  props.adsEligible = true;
  props.entries = Array.from({ length: 8 }, (_, index) => ({
    ...entries[0],
    id: `ziipa:${index}`,
  }));
  const feed = () => render().find((node) => node.type === "FlatList")!;
  assert.equal(feed().props.data.length, 8, "no fill leaves all posts contiguous");
  availableAd = {};
  const sponsoredFeed = feed();
  assert.equal(sponsoredFeed.props.data[6].source, "sponsored");
  assert.equal(sponsoredFeed.props.data[7].id, "ziipa:6");
  sponsoredFeed.props.onScroll({ nativeEvent: { contentOffset: { y: 3600 } } });
  const activeFeed = feed();
  assert.ok(flatten(activeFeed.props.renderItem({
    item: activeFeed.props.data[6],
    index: 6,
  })).some((node) => node.type === "SponsoredAdCard"));
  assert.equal(render().some((node) => node.props.accessibilityLabel === "Open public"), false);
  runtime.unmount();
});
