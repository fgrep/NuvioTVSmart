import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";

const storage = new Map();
const originalLocalStorage = globalThis.localStorage;

globalThis.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key)
};

const { Platform } = await import("../../platform/index.js");
const { PlayerController } = await import("./playerController.js");
const { WebOsPlaybackProxy } = await import("../../platform/webos/webosPlaybackProxy.js");
const { mpegTsMseEngine } = await import("./engines/mpegTsMseEngine.js");

const originals = {
  isTizen: Platform.isTizen,
  isWebOS: Platform.isWebOS,
  requiresProxy: WebOsPlaybackProxy.requiresProxy,
  resolve: WebOsPlaybackProxy.resolve,
  isSupported: mpegTsMseEngine.isSupported,
  create: mpegTsMseEngine.create
};

const REMOTE_TS_URL = "https://media.example/video/movie.ts";

function useWebOs({ mseSupported = true } = {}) {
  Platform.isTizen = () => false;
  Platform.isWebOS = () => true;
  mpegTsMseEngine.isSupported = () => mseSupported;
}

afterEach(() => {
  Platform.isTizen = originals.isTizen;
  Platform.isWebOS = originals.isWebOS;
  WebOsPlaybackProxy.requiresProxy = originals.requiresProxy;
  WebOsPlaybackProxy.resolve = originals.resolve;
  mpegTsMseEngine.isSupported = originals.isSupported;
  mpegTsMseEngine.create = originals.create;
});

after(() => {
  globalThis.localStorage = originalLocalStorage;
});

function createController(overrides = {}) {
  const controller = Object.create(PlayerController);
  Object.assign(controller, {
    video: {
      canPlayType: () => "probably",
      pause() {},
      removeAttribute() {},
      load() {},
      querySelectorAll: () => [],
      addEventListener() {},
      dispatchEvent() {}
    },
    currentItemType: "movie",
    playRequestToken: 1,
    currentPlaybackUrl: REMOTE_TS_URL,
    emitVideoEvent() {},
    ...overrides
  });
  return controller;
}

test("webOS offers the MSE engine first for a remote MPEG-TS VOD and keeps native playback as the fallback", () => {
  useWebOs();
  const controller = createController();
  assert.deepEqual(controller.getPlaybackEngineCandidates(REMOTE_TS_URL, "video/mp2t", "movie"), [
    "mpegts-mse",
    "native-file"
  ]);
  assert.equal(
    controller.choosePlaybackEngine(REMOTE_TS_URL, "video/MP2T; charset=binary", "movie"),
    "mpegts-mse"
  );
});

test("the MSE engine is not offered when it would change an unrelated playback path", () => {
  const controller = createController();
  const candidates = (url, type, itemType = "movie") =>
    controller.getPlaybackEngineCandidates(url, type, itemType);

  useWebOs({ mseSupported: false });
  assert.deepEqual(
    candidates(REMOTE_TS_URL, "video/mp2t"),
    ["native-file"],
    "MediaSource cannot play HEVC + AAC"
  );

  useWebOs();
  assert.deepEqual(candidates(REMOTE_TS_URL, "video/mp2t", "series"), [
    "mpegts-mse",
    "native-file"
  ]);
  assert.deepEqual(
    candidates(REMOTE_TS_URL, "video/mp2t", "live"),
    ["native-file"],
    "live TV stays native"
  );
  assert.deepEqual(
    candidates(REMOTE_TS_URL, "video/mp2t", "channel"),
    ["native-file"],
    "live TV stays native"
  );
  assert.deepEqual(candidates("https://media.example/video/movie.mkv", "video/x-matroska"), [
    "native-file"
  ]);
  assert.deepEqual(candidates("https://media.example/video/movie.mp4", "video/mp4"), [
    "native-file"
  ]);
  assert.deepEqual(
    candidates("http://127.0.0.1:2710/proxy/movie.ts", "video/mp2t"),
    ["native-file"],
    "local sources stay native"
  );
  assert.deepEqual(
    candidates("http://192.168.1.2:11470/0123456789abcdef0123456789abcdef01234567/0", "video/mp2t"),
    ["native-file"],
    "EngineFS keeps its staged native startup"
  );

  Platform.isWebOS = () => false;
  assert.deepEqual(
    candidates(REMOTE_TS_URL, "video/mp2t"),
    ["native-file"],
    "other platforms are untouched"
  );
});

function playableController({ playWithMpegTsMse }) {
  const calls = { native: [], attempt: [], remembered: [] };
  const controller = createController({
    flushCurrentProgress: async () => {},
    stopWebOsDtsAudioTranscode() {},
    applyStartupAudioGateToVideo() {},
    stopWebOsServiceKeepAlive() {},
    stopWebOsPlaybackKeepAlive() {},
    startWebOsPlaybackKeepAlive() {},
    startWebOsServiceKeepAlive() {},
    syncWebOsPlaybackKeepAwake() {},
    clearWebOsTrackSelections() {},
    ensureAdaptiveLibrariesForSource: async () => {},
    canUseAvPlay: () => false,
    rememberPlaybackEngineAttempt: (url, engine) => calls.remembered.push([url, engine]),
    teardownAdaptiveInstances() {},
    teardownAvPlay() {},
    resetNativeMediaState() {},
    startProgressSaving() {},
    applyNativeSource: (url, type, engine) => {
      calls.native.push({ url, type, engine });
      return true;
    },
    attemptVideoPlay: (args) => calls.attempt.push(args),
    waitForNativeMediaId: async () => {},
    playWithMpegTsMse
  });
  return { controller, calls };
}

test("play() starts the MSE engine with the proxied URL and lets attemptVideoPlay begin playback", async () => {
  useWebOs();
  const proxiedUrl = "http://127.0.0.1:2710/proxy/movie.ts";
  WebOsPlaybackProxy.requiresProxy = () => true;
  WebOsPlaybackProxy.resolve = async () => ({
    proxied: true,
    status: "ready",
    baseUrl: "http://127.0.0.1:2710",
    headerNames: [],
    url: proxiedUrl
  });
  let received = null;
  const { controller, calls } = playableController({
    playWithMpegTsMse: async (url) => {
      received = { url };
      return true;
    }
  });

  await controller.play(REMOTE_TS_URL, {
    itemType: "movie",
    mediaSourceType: "video/mp2t",
    requestHeaders: { "X-Token": "1" }
  });

  assert.deepEqual(received, { url: proxiedUrl });
  assert.deepEqual(calls.native, [], "the native source must not be set when MSE started");
  assert.equal(calls.attempt.length, 1);
  assert.equal(controller.isPlaying, true);
});

test("play() falls back to native-file playback when the MSE engine declines the stream", async () => {
  useWebOs();
  WebOsPlaybackProxy.requiresProxy = () => false;
  WebOsPlaybackProxy.resolve = async () => ({
    proxied: false,
    status: "ready",
    url: REMOTE_TS_URL
  });
  const { controller, calls } = playableController({ playWithMpegTsMse: async () => false });

  await controller.play(REMOTE_TS_URL, { itemType: "movie", mediaSourceType: "video/mp2t" });

  assert.deepEqual(calls.native, [
    { url: REMOTE_TS_URL, type: "video/mp2t", engine: "native-file" }
  ]);
  assert.equal(calls.attempt.length, 1);
  assert.deepEqual(calls.remembered.at(-1), [REMOTE_TS_URL, "native-file"]);
});

test("a forced native-file retry never goes back through the MSE engine", async () => {
  useWebOs();
  WebOsPlaybackProxy.requiresProxy = () => false;
  WebOsPlaybackProxy.resolve = async () => ({
    proxied: false,
    status: "ready",
    url: REMOTE_TS_URL
  });
  let mseCalls = 0;
  const { controller, calls } = playableController({
    playWithMpegTsMse: async () => {
      mseCalls += 1;
      return true;
    }
  });

  await controller.play(REMOTE_TS_URL, {
    itemType: "movie",
    mediaSourceType: "video/mp2t",
    forceEngine: "native-file"
  });

  assert.equal(mseCalls, 0);
  assert.equal(calls.native.length, 1);
});

test("after the MSE engine fails the alternative engine is native-file", () => {
  useWebOs();
  const controller = createController({ playbackEngine: "mpegts-mse" });
  controller.playbackEngineAttempts = new Map([[REMOTE_TS_URL, new Set(["mpegts-mse"])]]);
  assert.equal(
    controller.getAlternativePlaybackEngine(REMOTE_TS_URL, "video/mp2t", "movie"),
    "native-file"
  );
});

function fakePlayer({ opened = true } = {}) {
  const player = {
    destroyed: false,
    open: async () => opened,
    destroy() {
      player.destroyed = true;
    },
    getAudioTracks: () => [
      { id: "a", language: "por", enabled: true },
      { id: "b", language: "eng", enabled: false }
    ],
    getSelectedAudioTrackIndex: () => 0,
    setAudioTrack: (index) => index === 1
  };
  return player;
}

test("playWithMpegTsMse publishes the engine and its tracks, and reports unsupported streams as false", async () => {
  useWebOs();
  const events = [];
  const created = [];
  mpegTsMseEngine.create = (video, url, options) => {
    const player = fakePlayer({ opened: created.length === 0 });
    created.push({ player, url, options });
    return player;
  };
  const controller = createController({
    isPlaybackRequestActive: () => true,
    emitVideoEvent: (type, detail) => events.push([type, detail.playbackEngine])
  });

  assert.equal(await controller.playWithMpegTsMse(REMOTE_TS_URL, 1), true);
  assert.equal(controller.playbackEngine, "mpegts-mse");
  assert.equal(controller.mpegTsPlayer, created[0].player);
  assert.deepEqual(events, [["hlstrackschanged", "mpegts-mse"]]);

  assert.equal(await controller.playWithMpegTsMse(REMOTE_TS_URL, 1), false);
  assert.equal(created[0].player.destroyed, true, "the previous player is torn down");
  assert.equal(controller.mpegTsPlayer, null);
});

test("audio-track accessors expose the MSE tracks through the existing hls.js entry points", () => {
  const events = [];
  const controller = createController({
    emitVideoEvent: (type, detail) => events.push([type, detail.playbackEngine])
  });
  assert.deepEqual(controller.getHlsAudioTracks(), []);

  controller.mpegTsPlayer = fakePlayer();
  assert.deepEqual(
    controller.getHlsAudioTracks().map((track) => track.language),
    ["por", "eng"]
  );
  assert.equal(controller.getSelectedHlsAudioTrackIndex(), 0);
  assert.equal(controller.setHlsAudioTrack(1), true);
  assert.equal(controller.setHlsAudioTrack(5), false);
  assert.deepEqual(events, [["hlstrackschanged", "mpegts-mse"]]);

  controller.teardownAdaptiveInstances();
  assert.equal(controller.mpegTsPlayer, null);
});

test("a fatal MSE error tears the engine down and raises a video error so the player can retry natively", async () => {
  useWebOs();
  const events = [];
  let fatal = null;
  mpegTsMseEngine.create = (video, url, options) => {
    fatal = options.onFatalError;
    return fakePlayer();
  };
  const controller = createController({
    isPlaybackRequestActive: () => true,
    emitVideoEvent: (type, detail) => events.push([type, detail])
  });
  await controller.playWithMpegTsMse(REMOTE_TS_URL, 1);
  events.length = 0;

  fatal(Object.assign(new Error("Unexpected HTTP status 503"), { status: 503 }));
  assert.equal(controller.mpegTsPlayer, null);
  assert.deepEqual(events, [["error", { playbackEngine: "mpegts-mse", mediaErrorCode: 2 }]]);
});
