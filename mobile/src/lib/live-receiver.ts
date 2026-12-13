import { boundedSdp, checkedLivePlayback } from "./live-types.ts";

// A public receive URL is distinct from the private WHIP publishing URL.
// Bind the exact node, route and playback ID to the approved public playlist.
export function checkedWhep(playlist: string, url: unknown) {
  if (!checkedLivePlayback(playlist) || typeof url !== "string") return null;
  const match =
    /^https:\/\/((?:[a-z0-9-]+\.)+frameworks\.network)(\/(?:[a-zA-Z0-9_-]{1,64}\/)?)(?:hls)\/([a-zA-Z0-9_-]{1,128})\/index\.m3u8$/.exec(
      playlist,
    );
  if (!match) return null;
  const [, host, prefix, id] = match;
  return url === `https://${host}${prefix}whep/${id}` ? url : null;
}

type Peer = {
  createOffer(): Promise<{ sdp?: string }>;
  setLocalDescription(description: {
    type: "offer";
    sdp: string;
  }): Promise<void>;
  readonly iceGatheringState: string;
  readonly localDescription: { sdp: string } | null;
  setRemoteDescription(description: {
    type: "answer";
    sdp: string;
  }): Promise<void>;
  close(): void;
};

type Transport = (url: string, options: RequestInit) => Promise<Response>;

export function preferViewerCodec<T extends { mimeType: string }>(
  codecs: T[],
  kind: "audio" | "video",
) {
  const preferred = kind === "video" ? "video/h264" : "audio/opus";
  return [
    ...codecs.filter((c) => c.mimeType.toLowerCase() === preferred),
    ...codecs.filter((c) => c.mimeType.toLowerCase() !== preferred),
  ];
}

// The caller adds recvonly transceivers. No camera, microphone or Ziipa session.
export function joinViewer(
  peer: Peer,
  playlist: string,
  url: string,
  transport: Transport,
  onAnswer: () => void,
  onError: () => void,
) {
  const controller = new AbortController();
  let closed = false;
  let resource: string | undefined;
  const common = {
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
  } as const;
  function remove() {
    if (!resource) return;
    const target = resource;
    resource = undefined;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 4000);
    void transport(target, {
      ...common,
      method: "DELETE",
      signal: abort.signal,
    })
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  }
  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    controller.abort();
    peer.close();
    remove();
  }
  function fail() {
    if (closed) return;
    stop();
    onError();
  }
  const timeout = setTimeout(fail, 25000);
  async function connect() {
    if (!checkedWhep(playlist, url)) throw Error("Invalid public endpoint.");
    const offer = await peer.createOffer();
    if (closed) return;
    if (!offer.sdp) throw Error("No viewer offer.");
    await peer.setLocalDescription({ type: "offer", sdp: offer.sdp });
    for (
      let i = 0;
      i < 50 && !closed && peer.iceGatheringState !== "complete";
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 100));
    if (closed) return;
    const sdp = peer.localDescription?.sdp;
    if (!sdp || sdp.length > 262144) throw Error("Invalid viewer offer.");
    const response = await transport(url, {
      ...common,
      method: "POST",
      headers: { "Content-Type": "application/sdp" },
      body: sdp,
      signal: controller.signal,
    });
    const location = response.headers.get("location");
    if (response.ok && location && location.length <= 2048) {
      const next = new URL(location, url);
      if (
        next.origin === new URL(url).origin &&
        !next.username &&
        !next.password &&
        !next.hash &&
        next.pathname.startsWith(new URL(url).pathname + "/") &&
        /^[-A-Za-z0-9_.]+$/.test(
          next.pathname.slice(new URL(url).pathname.length + 1),
        )
      )
        resource = next.href;
    }
    if (closed) {
      remove();
      return;
    }
    const answer = await boundedSdp(response);
    if (closed) return;
    if (!/^m=video [1-9]/m.test(answer) || !/^m=audio [1-9]/m.test(answer))
      throw Error("Incomplete live tracks.");
    await peer.setRemoteDescription({ type: "answer", sdp: answer });
    if (!closed) {
      clearTimeout(timeout);
      onAnswer();
    }
  }
  void connect().catch(fail);
  return { stop, fail };
}
