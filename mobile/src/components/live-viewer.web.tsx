import { createElement, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import Hls from "hls.js";
import {
  checkedLivePlayback,
  checkedLivePlaybackHost,
} from "../lib/live-types";
import { styles } from "../theme";

import { joinViewer, preferViewerCodec } from "../lib/live-receiver";
import { Action } from "./ui";

export function LiveViewer({
  url,
  whep,
}: {
  url: string;
  whep?: string | null;
}) {
  return whep ? (
    <RemoteViewer playlist={url} url={whep} />
  ) : (
    <PlaylistViewer url={url} />
  );
}

function RemoteViewer({ playlist, url }: { playlist: string; url: string }) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    setError(false);
    if (typeof RTCPeerConnection === "undefined") {
      setError(true);
      return;
    }
    const peer = new RTCPeerConnection({ iceServers: [] });
    const remote = new MediaStream();
    element.muted = true;
    peer.ontrack = ({ track }) => {
      remote.addTrack(track);
      element.srcObject = remote;
      void element.play().catch(() => {});
    };
    try {
      for (const kind of ["audio", "video"] as const) {
        const tx = peer.addTransceiver(kind, { direction: "recvonly" });
        const codecs = RTCRtpReceiver.getCapabilities?.(kind)?.codecs || [];
        if (codecs.length)
          tx.setCodecPreferences?.(preferViewerCodec(codecs, kind));
      }
    } catch {
      peer.close();
      setError(true);
      return;
    }
    const timer = setTimeout(() => session.fail(), 30000);
    const clear = () => {
      clearTimeout(timer);
      peer.ontrack = null;
      peer.onconnectionstatechange = null;
      remote.getTracks().forEach((t) => t.stop());
      element.pause();
      element.srcObject = null;
    };
    const session = joinViewer(
      peer,
      playlist,
      url,
      fetch,
      () => {},
      () => {
        clear();
        setError(true);
      },
    );
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === "connected") clearTimeout(timer);
      if (peer.connectionState === "failed") session.fail();
    };
    return () => {
      clear();
      session.stop();
    };
  }, [playlist, url, retry]);
  return (
    <View style={{ gap: 10 }}>
      {createElement("video", {
        ref: video,
        controls: true,
        muted: true,
        autoPlay: true,
        playsInline: true,
        "aria-label": "Ziipa public live broadcast",
        style: {
          display: error ? "none" : "block",
          width: "100%",
          aspectRatio: "9 / 12",
          borderRadius: 18,
          backgroundColor: "black",
          objectFit: "contain",
        },
      })}
      {error && (
        <Action
          title="Reconnect to broadcast"
          secondary
          onPress={() => setRetry((n) => n + 1)}
        />
      )}
    </View>
  );
}

function PlaylistViewer({ url }: { url: string }) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const element = video.current;
    if (!element || !checkedLivePlayback(url)) {
      setError("This stream has no approved playback source.");
      return;
    }
    let player: Hls | undefined;
    let active = true;
    setError("");
    const fail = () => {
      if (active)
        setError(
          "Live playback is unavailable. Refresh the stream or try another broadcast.",
        );
    };
    element.addEventListener("error", fail);
    if (element.canPlayType("application/vnd.apple.mpegurl")) {
      element.src = url;
      void element.play().catch(() => {});
    } else if (Hls.isSupported()) {
      player = new Hls({
        maxBufferLength: 15,
        maxMaxBufferLength: 30,
        backBufferLength: 0,
        xhrSetup(xhr, requestUrl) {
          const parsed = new URL(requestUrl);
          if (
            !checkedLivePlaybackHost(parsed.hostname) ||
            parsed.protocol !== "https:" ||
            parsed.username ||
            parsed.password ||
            parsed.port
          )
            throw new Error("Unapproved media source.");
          xhr.withCredentials = false;
        },
      });
      player.on(Hls.Events.MANIFEST_PARSED, () => {
        if (active) void element.play().catch(() => {});
      });
      player.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) {
          fail();
          player?.destroy();
        }
      });
      player.loadSource(url);
      player.attachMedia(element);
    } else
      setError(
        "This browser does not support live HLS video. Try an updated Chrome or Safari browser.",
      );
    return () => {
      active = false;
      player?.destroy();
      element.removeEventListener("error", fail);
      element.pause();
      element.removeAttribute("src");
      element.load();
    };
  }, [url]);
  return (
    <View style={{ gap: 10 }}>
      {createElement("video", {
        ref: video,
        controls: true,
        muted: true,
        autoPlay: true,
        playsInline: true,
        crossOrigin: "anonymous",
        "aria-label": "Ziipa public live broadcast",
        style: {
          display: "block",
          width: "100%",
          aspectRatio: "9 / 12",
          background: "black",
          borderRadius: 18,
          objectFit: "contain",
        },
      })}
      {!!error && (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      )}
    </View>
  );
}
