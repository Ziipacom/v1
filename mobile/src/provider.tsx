import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { AppState, Platform } from "react-native";
import {
  ApiError,
  clearSession,
  readSession,
  request,
  writeSession,
} from "./lib/api";
import { demoEnabled, limitedStoreBeta, portalMode } from "./lib/config";
import {
  canEditPrivateCreation,
  requiresPrivateWorkspace,
  type AgeDeclaration,
} from "./lib/age-eligibility";
import { clearDraftMedia } from "./lib/local-media";
import {
  webGalleryStillCache,
  type GalleryStillCacheLease,
} from "./lib/gallery-still-cache";
import {
  emptyPreferences,
  type Bootstrap,
  type Item,
  type FeedInput,
  type Preferences,
  type ProfileImages,
  type Session,
  type User,
} from "./lib/types";
import demo from "./lib/demo.json";
import { disconnectWallet } from "./lib/wallet-connector";
import { emptyNetworkHub, type NetworkHub } from "./lib/network-hub";
import { applyConfirmedEditorItem } from "./lib/editor-save";
import { recoverLegacyCreationDrafts } from "./lib/editor-source";
import { creatorRequest } from "./lib/creator-request";
import { createProfileImageSync } from "./lib/profile-sync";
import { useTheme } from "./theme";

const empty: Bootstrap = {
  items: [],
  drafts: [],
  preferences: emptyPreferences,
  feeds: [],
  community_feeds: [],
  connections: [],
  distributions: [],
};
const privateWorkspaceDenial =
  "This feature is unavailable for this account. You can still use private Studio and account tools.";
function withoutNft<T extends { category: string }>(rows: T[]): T[] {
  return rows.some((row) => row.category === "nft")
    ? rows.filter((row) => row.category !== "nft")
    : rows;
}
function previewData(): Bootstrap {
  const items = demoEnabled ? withoutNft(demo as Item[]) : [];
  const drafts: Item[] = items.map((item) => ({
    ...item,
    id: `preview-${item.id}`,
    creator: "Ziipa Studio",
    visibility: "draft",
  }));
  return {
    ...empty,
    items,
    drafts,
    connections: [
      {
        provider: "bluesky",
        name: "Bluesky / AT Protocol",
        capability: "Posts and portable identity",
        status: "disconnected",
        handle: "",
        configured: false,
      },
      {
        provider: "instagram",
        name: "Instagram",
        capability: "Professional account posts and Reels",
        status: "disconnected",
        handle: "",
        configured: false,
      },
      {
        provider: "tiktok",
        name: "TikTok",
        capability: "Video and photo publishing",
        status: "disconnected",
        handle: "",
        configured: false,
      },
      ...(
        [
          ["facebook", "Facebook", "Pages, video and Reels"],
          ["twitch", "Twitch", "Live broadcasting and channel library"],
          ["youtube", "YouTube", "Videos, Shorts and live streams"],
        ] as const
      ).map(([provider, name, capability]) => ({
        provider,
        name,
        capability,
        status: "disconnected" as const,
        handle: "",
        configured: false,
      })),
    ],
  };
}
type State = {
  session: Session | null;
  stillCacheLease: GalleryStillCacheLease | null;
  guest: boolean;
  loading: boolean;
  error: string;
  data: Bootstrap;
  refreshing: boolean;
  restore: () => Promise<void>;
  enterGuest: () => void;
  authenticate: (
    email: string,
    password: string,
    registration?: { name: string },
  ) => Promise<{ verificationMessage: string } | void>;
  confirmAge: (declaration: AgeDeclaration) => Promise<void>;
  logout: () => Promise<void>;
  forgetSession: () => Promise<void>;
  refresh: (options?: { throwOnError?: boolean }) => Promise<void>;
  recordSavedItem: (item: Item, ownerToken: string) => void;
  deleteCreation: (itemId: string, ownerToken: string) => Promise<void>;
  recordProfileImages: (profile: ProfileImages, ownerToken: string) => void;
  refreshProfileImages: () => Promise<void>;
  api: <T>(path: string, data?: unknown) => Promise<T>;
  preferences: (patch: Partial<Preferences>) => Promise<void>;
  toggle: (key: "liked" | "saved", id: string) => Promise<void>;
  savePreviewDraft: (item: Item) => void;
  savePreviewFeed: (rule: FeedInput) => void;
  previewNetworks: NetworkHub;
  savePreviewNetworks: (hub: NetworkHub) => void;
};
const Context = createContext<State | null>(null);
export function useZiipa() {
  const context = useContext(Context);
  if (!context) throw new Error("ZiipaProvider is missing");
  return context;
}
export function ZiipaProvider({ children }: React.PropsWithChildren) {
  useTheme();
  const [session, setSession] = useState<Session | null>(null);
  const browserPreview = Platform.OS === "web" && demoEnabled && !portalMode;
  const [stillCacheLease, setStillCacheLease] =
    useState<GalleryStillCacheLease | null>(() =>
      browserPreview ? webGalleryStillCache.activate("guest-preview") : null,
    );
  const [guest, setGuest] = useState(browserPreview);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [previewNetworks, setPreviewNetworks] =
    useState<NetworkHub>(emptyNetworkHub);
  const [data, setData] = useState<Bootstrap>(() =>
    browserPreview ? previewData() : empty,
  );
  const dataRef = useRef(data);
  const refreshEpoch = useRef(0);
  const activeToken = useRef<string | null>(null);
  const eligibilityRead = useRef<{ token: string; request: Promise<User> } | null>(null);
  const lastAgeDenial = useRef<{ token: string; at: number } | null>(null);
  const privateBootstrap = useRef<{ token: string; pending: boolean } | null>(null);
  const profileOwnerToken = useRef<string | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const putData = useCallback((value: Bootstrap) => {
    // Hide the retired category on public surfaces, but keep private drafts editable.
    const visible = {
      ...value,
      items: withoutNft(value.items),
      drafts: recoverLegacyCreationDrafts(value.drafts),
      feeds: withoutNft(value.feeds),
      community_feeds: withoutNft(value.community_feeds),
    };
    dataRef.current = visible;
    setData(visible);
  }, []);
  const profileSync = useRef<ReturnType<typeof createProfileImageSync> | null>(
    null,
  );
  if (!profileSync.current)
    profileSync.current = createProfileImageSync({
      currentToken: () => activeToken.current,
      read: (token) => request<ProfileImages>("/api/creator/profile", token),
      apply: (profile) => {
        profileOwnerToken.current = activeToken.current;
        putData({ ...dataRef.current, profile });
      },
    });
  const forgetSession = useCallback(async () => {
    void import("./lib/service-purchases").then(module => module.clearPurchaseIdentity()).catch(() => {});
    webGalleryStillCache.clear();
    setStillCacheLease(null);
    clearDraftMedia();
    void disconnectWallet().catch(() => {});
    activeToken.current = null;
    eligibilityRead.current = null;
    lastAgeDenial.current = null;
    privateBootstrap.current = null;
    profileOwnerToken.current = null;
    profileSync.current?.invalidate();
    queue.current = Promise.resolve();
    try {
      await clearSession();
    } finally {
      setSession(null);
      setGuest(false);
      putData(empty);
      setPreviewNetworks(emptyNetworkHub());
      setError("");
    }
  }, [putData]);
  const readEligibility = useCallback((token: string) => {
    if (eligibilityRead.current?.token === token) return eligibilityRead.current.request;
    const pending = request<User>("/api/me", token).finally(() => {
      if (eligibilityRead.current?.request === pending) eligibilityRead.current = null;
    });
    eligibilityRead.current = { token, request: pending };
    return pending;
  }, []);
  const applyPrivateEligibility = useCallback((owner: Session, user: User) => {
    const token = owner.access_token;
    if (
      activeToken.current !== token || user.id !== owner.user.id ||
      user.teen_restricted !== true || privateBootstrap.current?.token === token
    ) return;
    privateBootstrap.current = { token, pending: true };
    ++refreshEpoch.current;
    setRefreshing(false);
    webGalleryStillCache.clear();
    setStillCacheLease(webGalleryStillCache.activate(JSON.stringify([user.id, token])));
    putData({
      ...empty,
      profile: dataRef.current.profile,
      drafts: dataRef.current.drafts.filter((item) => canEditPrivateCreation(item, user.id)),
    });
    setSession((current) => current?.access_token === token && current.user.id === user.id
      ? { ...current, user }
      : current);
  }, [putData]);
  const api = useCallback(
    async <T,>(path: string, body?: unknown): Promise<T> => {
      if (!session || activeToken.current !== session.access_token)
        throw new Error("Sign in to use this creator tool.");
      try {
        const result = await request<T>(path, session.access_token, body);
        if (activeToken.current !== session.access_token)
          throw new Error("Session changed. Please try again.");
        return result;
      } catch (e) {
        if (e instanceof ApiError && activeToken.current === session.access_token) {
          if (e.status === 401) await forgetSession();
          else if (
            e.status === 403 && e.message === privateWorkspaceDenial &&
            !requiresPrivateWorkspace(session.user) && privateBootstrap.current?.token !== session.access_token
          ) {
            const previous = lastAgeDenial.current;
            const now = Date.now();
            if (previous?.token !== session.access_token || now - previous.at >= 10000) {
              lastAgeDenial.current = { token: session.access_token, at: now };
              void readEligibility(session.access_token)
                .then((user) => applyPrivateEligibility(session, user))
                .catch(() => {});
            }
          }
        }
        throw e;
      }
    },
    [session, forgetSession, readEligibility, applyPrivateEligibility],
  );
  const restore = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const saved = await readSession();
      if (saved) {
        const [user, bootstrap] = await Promise.all([
          request<User>("/api/me", saved.access_token),
          request<Bootstrap>("/api/creator/bootstrap", saved.access_token),
        ]);
        activeToken.current = saved.access_token;
        profileOwnerToken.current = saved.access_token;
        profileSync.current?.invalidate();
        setStillCacheLease(
          webGalleryStillCache.activate(
            JSON.stringify([user.id, saved.access_token]),
          ),
        );
        setSession({ ...saved, user });
        putData(bootstrap);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) await forgetSession();
      else setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [forgetSession, putData]);
  useEffect(() => {
    void restore();
  }, [restore]);
  const refresh = useCallback(
    async (options?: { throwOnError?: boolean }) => {
      if (!session) return;
      const epoch = ++refreshEpoch.current;
      const profileRead = profileSync.current!.beginBootstrap();
      setRefreshing(true);
      setError("");
      try {
        const bootstrap = await api<Bootstrap>("/api/creator/bootstrap");
        if (
          epoch === refreshEpoch.current &&
          activeToken.current === session.access_token
        ) {
          // Keep newer profile images without dropping unrelated refreshed data.
          const profileIsCurrent =
            profileSync.current!.acceptBootstrap(
              profileRead,
              session.access_token,
            ) || profileOwnerToken.current !== session.access_token;
          profileOwnerToken.current = session.access_token;
          putData(
            profileIsCurrent
              ? bootstrap
              : { ...bootstrap, profile: dataRef.current.profile },
          );
        }
      } catch (e) {
        if (
          epoch === refreshEpoch.current &&
          activeToken.current === session.access_token
        )
          setError((e as Error).message);
        if (options?.throwOnError) throw e;
      } finally {
        if (epoch === refreshEpoch.current) setRefreshing(false);
      }
    },
    [session, api, putData],
  );
  const applyAgeReceipt = useCallback(
    async (user: User, cancelled?: () => boolean) => {
      if (
        !session || session.user.id !== user.id ||
        activeToken.current !== session.access_token || cancelled?.() ||
        (session.user.age_band === user.age_band && session.user.teen_restricted === user.teen_restricted)
      ) return;
      const wasPrivate = requiresPrivateWorkspace(session.user);
      if (!wasPrivate && user.teen_restricted === true) {
        applyPrivateEligibility(session, user);
        return;
      }
      if (wasPrivate && !requiresPrivateWorkspace(user)) {
        // A private bootstrap contains no feed. Load the authorized adult
        // workspace before the navigation tree switches to Discover.
        await refresh({ throwOnError: true });
        if (cancelled?.() || activeToken.current !== session.access_token) return;
        privateBootstrap.current = null;
      }
      setSession((current) => {
        if (
          cancelled?.() || activeToken.current !== session.access_token ||
          current?.access_token !== session.access_token || current.user.id !== user.id
        ) return current;
        return { ...current, user };
      });
    },
    [session, refresh, applyPrivateEligibility],
  );
  useEffect(() => {
    const pending = privateBootstrap.current;
    if (!session || !pending?.pending || pending.token !== session.access_token ||
        !requiresPrivateWorkspace(session.user)) return;
    pending.pending = false;
    void refresh();
  }, [session, refresh]);
  useEffect(() => {
    if (!session) return;
    const needsAgeConfirmation =
      limitedStoreBeta && session.user.age_band === "unknown" &&
      session.user.teen_restricted !== false;
    if (!portalMode && !needsAgeConfirmation) return;

    let checking = false;
    let cancelled = false;
    const check = () => {
      if (checking || (portalMode && document.visibilityState !== "visible")) return;
      checking = true;
      void readEligibility(session.access_token)
        .then((user) => applyAgeReceipt(user, () => cancelled))
        .catch(async (error) => {
          if (!cancelled && activeToken.current === session.access_token &&
              error instanceof ApiError && error.status === 401) await forgetSession().catch(() => {});
        })
        .finally(() => {
          checking = false;
        });
    };
    if (!portalMode) {
      // Limited builds send age confirmation to the browser. Recheck the
      // signed-in account when the user comes back to the app.
      let foreground = AppState.currentState === "active";
      const listener = AppState.addEventListener("change", (state) => {
        const active = state === "active";
        if (active && !foreground) check();
        foreground = active;
      });
      return () => {
        cancelled = true;
        listener.remove();
      };
    }
    // A different browser tab may change the HttpOnly account cookie. The
    // expected-user header also makes server-side writes fail closed during
    // the interval before this visibility check runs.
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    const interval = setInterval(check, 60000);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
      clearInterval(interval);
    };
  }, [session, readEligibility, applyAgeReceipt, forgetSession]);
  const recordProfileImages = useCallback(
    (profile: ProfileImages, ownerToken: string) => {
      if (!session || guest || session.access_token !== ownerToken) return;
      profileSync.current?.record(profile, ownerToken);
    },
    [session, guest],
  );
  const refreshProfileImages = useCallback(async () => {
    if (!session || guest || activeToken.current !== session.access_token)
      return;
    try {
      await profileSync.current?.refresh(session.access_token);
    } catch (cause) {
      if (
        cause instanceof ApiError &&
        cause.status === 401 &&
        activeToken.current === session.access_token
      )
        await forgetSession();
      throw cause;
    }
  }, [session, guest, forgetSession]);
  useEffect(() => {
    if (!session || guest) return;
    let foreground = AppState.currentState === "active",
      pending = false;
    const sync = () => {
      if (pending) return;
      pending = true;
      void refreshProfileImages()
        .catch(() => {
          // A failed read retains the last confirmed artwork; never replay a save.
        })
        .finally(() => {
          pending = false;
        });
    };
    const listener = AppState.addEventListener("change", (next) => {
      const active = next === "active";
      if (active && !foreground) sync();
      foreground = active;
    });
    if (Platform.OS !== "web") return () => listener.remove();
    const visible = () => {
      if (document.visibilityState === "visible") sync();
    };
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      listener.remove();
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [session, guest, refreshProfileImages]);
  const recordSavedItem = useCallback(
    (item: Item, ownerToken: string) => {
      if (
        !session ||
        guest ||
        activeToken.current !== ownerToken ||
        session.access_token !== ownerToken
      )
        return;
      const next = applyConfirmedEditorItem(
        dataRef.current,
        item,
        session.user.id,
      );
      if (next === dataRef.current) return;
      // A read started before this acknowledged write cannot replace its receipt.
      refreshEpoch.current++;
      setRefreshing(false);
      putData(next);
    },
    [session, guest, putData],
  );
  const deleteCreation = useCallback(
    async (itemId: string, ownerToken: string) => {
      if (!session || guest || activeToken.current !== ownerToken || session.access_token !== ownerToken)
        throw new Error("Your account changed. Reopen the library before deleting.");
      const result = await creatorRequest<{ id: string; deleted: boolean }>(
        `/api/creator/items/${encodeURIComponent(itemId)}`, ownerToken, "DELETE",
      );
      if (result?.id !== itemId || result.deleted !== true)
        throw new Error("Ziipa could not confirm deletion. Refresh your library to check.");
      if (activeToken.current !== ownerToken)
        throw new Error("Your account changed. Reopen the library to check.");
      const current = dataRef.current;
      refreshEpoch.current++;
      setRefreshing(false);
      putData({
        ...current,
        items: current.items.filter((item) => item.id !== itemId),
        drafts: current.drafts.filter((item) => item.id !== itemId),
      });
    },
    [session, guest, putData],
  );
  async function authenticate(
    email: string,
    password: string,
    registration?: { name: string },
  ) {
    if (registration && limitedStoreBeta) throw new Error("Sign in with an existing Ziipa account.");
    const result = await request<
      Session | { verification_required: true; message: string }
    >(
      registration ? "/api/mobile/auth/register" : "/api/mobile/auth/login",
      undefined,
      {
        email: email.trim(),
        password,
        ...(registration ? {
          name: registration.name.trim(),
          eligibility_contract: "registration-notice-v1",
          policy_version: "2026-12-12",
        } : {}),
      },
    );
    if ("verification_required" in result) return { verificationMessage: result.message };
    await writeSession(result);
    const user = await request<User>("/api/me", result.access_token);
    setStillCacheLease(
      webGalleryStillCache.activate(
        JSON.stringify([user.id, result.access_token]),
      ),
    );
    activeToken.current = result.access_token;
    profileOwnerToken.current = null;
    // Never present a prior account's private artwork during login hydration.
    putData(empty);
    profileSync.current?.invalidate();
    const profileRead = profileSync.current!.beginBootstrap();
    clearDraftMedia();
    setSession({ ...result, user });
    setGuest(false);
    setError("");
    try {
      const bootstrap = await request<Bootstrap>(
        "/api/creator/bootstrap",
        result.access_token,
      );
      if (activeToken.current === result.access_token && privateBootstrap.current?.token !== result.access_token) {
        const profileIsCurrent =
          profileSync.current!.acceptBootstrap(
            profileRead,
            result.access_token,
          ) || profileOwnerToken.current !== result.access_token;
        profileOwnerToken.current = result.access_token;
        putData(
          profileIsCurrent
            ? bootstrap
            : { ...bootstrap, profile: dataRef.current.profile },
        );
      }
    } catch (e) {
      if (activeToken.current === result.access_token && privateBootstrap.current?.token !== result.access_token) {
        putData(
          !profileSync.current!.hasNewerThan(profileRead) ||
            profileOwnerToken.current !== result.access_token
            ? empty
            : { ...empty, profile: dataRef.current.profile },
        );
        setError((e as Error).message);
      }
    }
  }
  async function confirmAge(declaration: AgeDeclaration) {
    if (!session || session.user.age_band !== "unknown" || limitedStoreBeta)
      throw new Error("Age confirmation is unavailable for this account.");
    let conflict: ApiError | undefined;
    try {
      await api("/api/auth/confirm-age", declaration);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      // A previous confirmation can succeed before a subsequent bootstrap
      // request fails. Reconcile that saved receipt without asking again.
      conflict = error;
    }
    const user = await api<User>("/api/me");
    if (user.id !== session.user.id || activeToken.current !== session.access_token)
      throw new Error("Session changed. Please try again.");
    if (conflict && (!user.age_band || user.age_band === "unknown")) throw conflict;
    await applyAgeReceipt(user);
  }
  async function logout() {
    if (session) await api("/api/mobile/auth/logout", {});
    await forgetSession();
  }
  function enterGuest() {
    webGalleryStillCache.clear();
    setStillCacheLease(webGalleryStillCache.activate("guest-preview"));
    clearDraftMedia();
    setGuest(true);
    setError("");
    putData(previewData());
    setPreviewNetworks(emptyNetworkHub());
  }
  function savePreviewNetworks(hub: NetworkHub) {
    if (!guest || !demoEnabled) throw new Error("Sample mode is required.");
    setPreviewNetworks(hub);
  }
  function savePreviewDraft(item: Item) {
    if (!guest || !demoEnabled)
      throw new Error("Preview drafts are only available in sample mode.");
    const draft: Item = {
      ...item,
      demo: true,
      visibility: "draft",
      creator_id: undefined,
      creator: "Ziipa Studio",
    };
    putData({
      ...dataRef.current,
      drafts: [
        draft,
        ...dataRef.current.drafts.filter((i) => i.id !== draft.id),
      ],
    });
  }
  function savePreviewFeed(rule: FeedInput) {
    if (!guest || !demoEnabled) throw new Error("Sample mode is required.");
    putData({
      ...dataRef.current,
      feeds: [
        ...dataRef.current.feeds,
        { ...rule, shared: false, id: `preview-feed-${Date.now()}` },
      ],
    });
  }
  function updatePreferences(
    transform: (current: Preferences) => Preferences,
  ): Promise<void> {
    if (guest && demoEnabled) {
      putData({
        ...dataRef.current,
        preferences: transform(dataRef.current.preferences),
      });
      return Promise.resolve();
    }
    const operation = queue.current
      .catch(() => {})
      .then(async () => {
        const updated = await api<Preferences>(
          "/api/creator/preferences",
          transform(dataRef.current.preferences),
        );
        putData({ ...dataRef.current, preferences: updated });
      });
    queue.current = operation;
    return operation;
  }
  const preferences = (patch: Partial<Preferences>) =>
    updatePreferences((current) => ({ ...current, ...patch }));
  const toggle = (key: "liked" | "saved", id: string) =>
    updatePreferences((current) => ({
      ...current,
      [key]: current[key].includes(id)
        ? current[key].filter((x) => x !== id)
        : [...current[key], id],
    }));
  return (
    <Context.Provider
      value={{
        session,
        stillCacheLease,
        guest,
        loading,
        error,
        data,
        refreshing,
        api,
        restore,
        enterGuest,
        authenticate,
        confirmAge,
        logout,
        forgetSession,
        refresh,
        recordSavedItem,
        deleteCreation,
        recordProfileImages,
        refreshProfileImages,
        preferences,
        toggle,
        savePreviewDraft,
        savePreviewFeed,
        previewNetworks,
        savePreviewNetworks,
      }}
    >
      {children}
    </Context.Provider>
  );
}
