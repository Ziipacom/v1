import { useEffect, useRef, useState } from "react";
import { AppState, NativeModules, Text, View } from "react-native";
import { fetch as nativeFetch } from "expo/fetch";
import type { MediaStream } from "react-native-webrtc";
import { Action } from "./ui";
import { joinViewer, preferViewerCodec } from "../lib/live-receiver";
import { VideoView, useVideoPlayer } from "expo-video";
import { useEvent } from "expo";
import { styles } from "../theme";

const rtc: typeof import("react-native-webrtc") | null =
  NativeModules.WebRTCModule ? require("react-native-webrtc") : null;
const RemoteVideo = rtc?.RTCView;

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
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState(false);
  const [source, setSource] = useState("");
  const [muted, setMuted] = useState(true);
  const [foreground, setForeground] = useState(
    AppState.currentState === "active",
  );
  const stream = useRef<MediaStream | null>(null);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) =>
      setForeground(state === "active"),
    );
    return () => sub.remove();
  }, []);
  useEffect(() => {
    setSource("");
    setError(false);
    setMuted(true);
    if (!foreground) return;
    if (!rtc) {
      setError(true);
      return;
    }
    const lib = rtc;
    const peer = new lib.RTCPeerConnection({ iceServers: [] });
    let ended = false;
    const clear = () => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      peer.onconnectionstatechange = null;
      peer.ontrack = null;
      stream.current?.release(false);
      stream.current = null;
    };
    const timer = setTimeout(() => session.fail(), 30000);
    try {
      for (const kind of ["audio", "video"] as const) {
        const tx = peer.addTransceiver(kind, { direction: "recvonly" });
        const codecs = lib.RTCRtpReceiver.getCapabilities(kind)?.codecs || [];
        if (codecs.length)
          tx.setCodecPreferences(preferViewerCodec(codecs, kind));
      }
    } catch {
      clear();
      peer.close();
      setError(true);
      return;
    }
    // Disable remote audio until the viewer chooses to listen.
    peer.ontrack = () => {
      for (const r of peer.getReceivers())
        if (r.track?.kind === "audio") r.track.enabled = false;
    };
    const session = joinViewer(
      peer,
      playlist,
      url,
      nativeFetch,
      () => {
        if (ended) return;
        const remote = new lib.MediaStream();
        stream.current = remote;
        for (const { track } of peer.getReceivers()) {
          if (!track) continue;
          if (track.kind === "audio") track.enabled = false;
          remote.addTrack(track);
        }
        if (!remote.getVideoTracks().length || !remote.getAudioTracks().length)
          throw Error("Missing tracks.");
        setSource(remote.toURL());
      },
      () => {
        clear();
        setSource("");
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
  }, [playlist, url, retry, foreground]);
  return (
    <View style={{ gap: 10 }}>
      {error ? (
        <Action
          secondary
          title="Reconnect to broadcast"
          onPress={() => setRetry((n) => n + 1)}
        />
      ) : source && RemoteVideo && foreground ? (
        <>
          <RemoteVideo
            streamURL={source}
            objectFit="contain"
            style={{
              width: "100%",
              aspectRatio: 9 / 12,
              backgroundColor: "black",
            }}
          />
          <Action
            secondary
            title={muted ? "Turn sound on" : "Mute"}
            onPress={() => {
              stream.current?.getAudioTracks().forEach((t) => {
                t.enabled = muted;
              });
              setMuted(!muted);
            }}
          />
        </>
      ) : (
        <Text style={styles.body}>Connecting to broadcast…</Text>
      )}
    </View>
  );
}

/** Public HLS only: never attach a Ziipa session header to provider playback. */
function PlaylistViewer({ url }: { url: string }) {
  const player = useVideoPlayer({ uri: url, contentType: "hls" }, (value) => {
    value.muted = true;
  });
  const { status } = useEvent(player, "statusChange", {
    status: player.status,
  });
  useEffect(() => {
    if (status === "readyToPlay") player.play();
  }, [player, status]);
  return (
    <View style={{ gap: 10 }}>
      <VideoView
        player={player}
        nativeControls
        playsInline
        allowsPictureInPicture={false}
        contentFit="contain"
        style={{
          width: "100%",
          aspectRatio: 9 / 12,
          borderRadius: 18,
          backgroundColor: "black",
        }}
      />
      {status === "error" && (
        <Text style={styles.error}>
          Live playback is unavailable. Refresh the stream status or choose
          another broadcast.
        </Text>
      )}
    </View>
  );
}
