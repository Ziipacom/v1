import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkedWhep,
  joinViewer,
  preferViewerCodec,
} from "../src/lib/live-receiver.ts";

const origin = "https://edge-us-1.media-us-1.frameworks.network/n001/";
const hls = origin + "hls/pub123/index.m3u8";
const viewer = origin + "whep/pub123";
const sdp =
  "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n";
function peer() {
  return {
    iceGatheringState: "complete",
    localDescription: { sdp },
    closed: 0,
    remote: 0,
    async createOffer() {
      return { type: "offer", sdp };
    },
    async setLocalDescription() {},
    async setRemoteDescription() {
      this.remote++;
    },
    close() {
      this.closed++;
    },
  };
}
function response(location: string, body = sdp) {
  return new Response(body, {
    status: 201,
    headers: { "Content-Type": "application/sdp", location },
  });
}
test("FrameWorks viewer binds node, public ID and protocol and excludes query data", () => {
  assert.equal(checkedWhep(hls, viewer), viewer);
  for (const wrong of [
    viewer + "?session=never",
    viewer + "#hash",
    viewer + "-other",
    viewer.replace("whep", "webrtc"),
    viewer.replace("n001", "n002"),
    viewer.replace("edge-us-1", "alternate"),
    viewer.replace("https:", "http:"),
    null,
    15,
  ]) {
    assert.equal(checkedWhep(hls, wrong), null);
  }
  assert.equal(checkedWhep(hls + "?viewer=secret", viewer), null);
  assert.equal(checkedWhep(hls.replace("n001", "../n001"), viewer), null);
});
test("receiver keeps Opus and H264 first, retaining other offered codecs", () => {
  const codecs = ["video/VP8", "video/H264", "audio/PCMA", "audio/opus"].map(
    (mimeType) => ({ mimeType }),
  );
  assert.equal(preferViewerCodec(codecs, "audio")[0].mimeType, "audio/opus");
  assert.equal(preferViewerCodec(codecs, "video")[0].mimeType, "video/H264");
});
test("WHEP negotiates a bounded response and closes exactly its own session", async () => {
  const events: string[] = [];
  const pc = peer();
  const done = Promise.withResolvers<void>();
  const subscription = joinViewer(
    pc,
    hls,
    viewer,
    async (url, options) => {
      events.push(options.method + " " + url);
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      assert.equal(new Headers(options.headers).has("authorization"), false);
      assert.equal(new Headers(options.headers).has("cookie"), false);
      return response(viewer + "/one");
    },
    done.resolve,
    () => done.reject(Error("viewer failed")),
  );
  await done.promise;
  subscription.stop();
  subscription.stop();
  assert.equal(pc.remote, 1);
  assert.equal(pc.closed, 1);
  assert.deepEqual(events, ["POST " + viewer, "DELETE " + viewer + "/one"]);
});
test("failed answers and cross-host deletion locations never escape viewer scope", async () => {
  for (const body of [
    "not SDP",
    sdp.replace("m=audio 9", "m=audio 0"),
    "v=0\r\n" + "a".repeat(262145),
  ]) {
    const pc = peer();
    const done = Promise.withResolvers<void>();
    let calls = 0;
    joinViewer(
      pc,
      hls,
      viewer,
      async () => {
        calls++;
        return response("https://example.org/session", body);
      },
      () => done.reject(Error("wrong success")),
      done.resolve,
    );
    await done.promise;
    assert.equal(pc.closed, 1);
    assert.equal(pc.remote, 0);
    assert.equal(calls, 1);
  }
});
test("leaving the viewer cancels a late session without starting playback", async () => {
  const pc = peer();
  const pending = Promise.withResolvers<Response>();
  const sending = Promise.withResolvers<void>();
  let callbacks = 0;
  let deletes = 0;
  const subscription = joinViewer(
    pc,
    hls,
    viewer,
    async (_, options) => {
      if (options.method === "DELETE") {
        deletes++;
        return new Response(null, { status: 204 });
      }
      sending.resolve();
      return pending.promise;
    },
    () => callbacks++,
    () => callbacks++,
  );
  await sending.promise;
  subscription.stop();
  pending.resolve(response(viewer + "/late"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(callbacks, 0);
  assert.equal(pc.remote, 0);
  assert.equal(pc.closed, 1);
  assert.equal(deletes, 1);
});
