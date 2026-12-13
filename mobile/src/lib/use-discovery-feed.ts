import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useZiipa } from "../provider";
import { discoveryEntries } from "./discovery-feed";

// A non-security ordering seed shared by mounted Discover/Gallery surfaces.
// It holds no media, account identifier, token, or persisted profile preference.
let sessionSeed = Math.floor(Math.random() * 0x100000000) >>> 0;
const listeners = new Set<() => void>();
const snapshot = () => sessionSeed;
const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};
function reshuffle() {
  sessionSeed = (sessionSeed + 0x9e3779b9) >>> 0;
  for (const notify of listeners) notify();
}

// Discover belongs to the whole Ziipa community. Imported snapshots stay
// in Networks, so an expired external connection cannot break the feed.
export function useDiscoveryFeed() {
  const { data, guest, refresh, refreshing } = useZiipa();
  const seed = useSyncExternalStore(subscribe, snapshot, snapshot);
  const entries = useMemo(
    () => discoveryEntries(data.items, null, data.preferences, seed, guest),
    [data.items, data.preferences, seed, guest],
  );
  const refreshFeed = useCallback(async () => {
    reshuffle();
    await refresh();
  }, [refresh]);
  return { entries, seed, refreshing, refreshFeed };
}
