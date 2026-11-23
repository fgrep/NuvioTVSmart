import { MPEG_TS_CLOCK, MpegTsDemuxer, MpegTsTransmuxer } from "./mpegTsTransmux.js";

// Plays a progressive MPEG-TS (HEVC + AAC) through Media Source Extensions instead of handing the file to
// the TV's native MPEG-TS pipeline. See mpegTsTransmux.js for the reason.
//
// The file is read with open-ended Range requests and cancelled as soon as enough is buffered. Seeking
// and switching the audio track restart the read near the target and begin at the keyframe before it.

const PROBE_HEAD_BYTES = 3 * 1024 * 1024;
const PROBE_TAIL_BYTES = 1024 * 1024;
const BUFFER_AHEAD_SECONDS = 30;
const BUFFER_BEHIND_SECONDS = 20;
const SEEK_LEAD_SECONDS = 8;
const SEEK_TOLERANCE_SECONDS = 14;
const SEEK_MAX_REFINEMENTS = 4;
const FIRST_FRAGMENT_SECONDS = 0.5;
const READ_RETRY_LIMIT = 2;
const READ_RETRY_DELAY_MS = 1500;
const SOURCE_OPEN_TIMEOUT_MS = 5000;
const VIDEO_MIME_PREFIX = "video/mp4";
const AUDIO_MIME_PREFIX = "audio/mp4";

const HEVC_STREAM_TYPE = 0x24;
const AAC_STREAM_TYPE = 0x0f;
// MPEG-1/2 audio, AAC LATM, and the AC-3 / DTS / E-AC-3 family when signalled with their own stream types.
const NON_AAC_AUDIO_STREAM_TYPES = new Set([
  0x03, 0x04, 0x11, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x8a
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAbortError(error) {
  return error?.name === "AbortError";
}

function totalSizeFromResponse(response, offset) {
  const contentRange = response.headers.get("Content-Range");
  const total = Number(/\/(\d+)\s*$/.exec(contentRange || "")?.[1]);
  if (Number.isFinite(total) && total > 0) {
    return total;
  }
  const length = Number(response.headers.get("Content-Length"));
  return Number.isFinite(length) && length > 0 ? offset + length : 0;
}

class MpegTsMsePlayer {
  constructor(video, url, { onFatalError = null } = {}) {
    this.video = video;
    this.url = url;
    this.onFatalError = onFatalError;
    this.generation = 0;
    this.abortController = null;
    this.scans = new Set();
    this.operations = Promise.resolve();
    this.mediaSource = null;
    this.objectUrl = "";
    this.buffers = {};
    this.size = 0;
    this.duration = 0;
    this.origin = 0;
    this.videoPid = -1;
    this.audioStreams = [];
    this.audioTracks = [];
    this.audioIndex = 0;
    this.videoInfo = null;
    this.target = null;
    this.targetReady = true;
    this.started = false;
    this.destroyed = false;
    this.handleSeeking = this.handleSeeking.bind(this);
  }

  // Resolves to false when the stream is not something this engine can play (the caller then uses the
  // native pipeline). Rejects only on network or MediaSource failures.
  async open() {
    if (!(await this.probe())) {
      return false;
    }
    const videoType = `${VIDEO_MIME_PREFIX}; codecs="${this.videoInfo.codec}"`;
    const audioType = `${AUDIO_MIME_PREFIX}; codecs="${this.audioTracks[0].codec}"`;
    if (!MediaSource.isTypeSupported(videoType) || !MediaSource.isTypeSupported(audioType)) {
      return false;
    }
    const mediaSource = new MediaSource();
    this.mediaSource = mediaSource;
    this.objectUrl = URL.createObjectURL(mediaSource);
    this.video.src = this.objectUrl;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("MediaSource did not open")),
        SOURCE_OPEN_TIMEOUT_MS
      );
      mediaSource.addEventListener(
        "sourceopen",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
    });
    if (this.destroyed) {
      return false;
    }
    this.buffers.video = mediaSource.addSourceBuffer(videoType);
    this.buffers.audio = mediaSource.addSourceBuffer(audioType);
    mediaSource.duration = this.duration;
    this.video.addEventListener("seeking", this.handleSeeking);
    this.start(0);
    return true;
  }

  destroy() {
    this.destroyed = true;
    this.generation += 1;
    this.abortController?.abort();
    this.scans.forEach((scan) => scan.abort());
    this.video.removeEventListener("seeking", this.handleSeeking);
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = "";
    }
  }

  getAudioTracks() {
    return this.audioTracks.map((track, index) => ({
      ...track,
      enabled: index === this.audioIndex
    }));
  }

  getSelectedAudioTrackIndex() {
    return this.audioIndex;
  }

  setAudioTrack(index) {
    if (!Number.isInteger(index) || index < 0 || index >= this.audioTracks.length) {
      return false;
    }
    if (index !== this.audioIndex) {
      this.audioIndex = index;
      this.start(this.video.currentTime);
    }
    return true;
  }

  async request(offset, signal) {
    const response = await fetch(this.url, {
      headers: { Range: `bytes=${offset}-` },
      signal
    });
    const ranged = response.status === 206 || (response.status === 200 && offset === 0);
    if (!ranged) {
      response.body?.cancel?.().catch(() => {});
      const error = new Error(`Unexpected HTTP status ${response.status}`);
      error.status = response.status;
      throw error;
    }
    this.size = totalSizeFromResponse(response, offset) || this.size;
    return response;
  }

  // Streams [offset, offset + maxBytes) to onChunk and stops early when it returns false.
  async scan(offset, maxBytes, onChunk) {
    const controller = new AbortController();
    this.scans.add(controller);
    try {
      const response = await this.request(offset, controller.signal);
      if (offset > 0 && response.status !== 206) {
        throw new Error("Range requests are not supported");
      }
      const reader = response.body.getReader();
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        received += value.length;
        if (onChunk(value) === false || received >= maxBytes) {
          break;
        }
      }
    } finally {
      controller.abort();
      this.scans.delete(controller);
    }
  }

  async probe() {
    const chunks = [];
    const probes = [];
    let streams = null;
    let aacCount = 0;
    // One transmuxer per AAC stream, only to read each stream's codec parameters from the head of the file.
    const addProbe = (audioIndex) => {
      const entry = { transmuxer: new MpegTsTransmuxer({ audioIndex }), video: null, audio: null };
      entry.transmuxer.onInit = (kind, _bytes, info) => {
        entry[kind] = info;
      };
      chunks.forEach((chunk) => entry.transmuxer.feed(chunk));
      probes.push(entry);
    };
    addProbe(0);
    await this.scan(0, PROBE_HEAD_BYTES, (chunk) => {
      chunks.push(chunk);
      probes.forEach((entry) => entry.transmuxer.feed(chunk));
      if (!streams && probes[0].transmuxer.streams) {
        streams = probes[0].transmuxer.streams;
        aacCount = streams.filter((stream) => stream.type === AAC_STREAM_TYPE).length;
        for (let index = 1; index < aacCount; index += 1) {
          addProbe(index);
        }
      }
      return !(
        streams &&
        probes.length === aacCount &&
        probes[0].video &&
        probes.every((entry) => entry.audio)
      );
    });

    // Only HEVC video with AAC audio qualifies. Anything else (H.264, AC-3, DTS, ...) keeps using the
    // native pipeline, which also exposes those tracks.
    const hasHevc = streams?.some((stream) => stream.type === HEVC_STREAM_TYPE);
    const hasOtherAudio = streams?.some((stream) => NON_AAC_AUDIO_STREAM_TYPES.has(stream.type));
    if (
      !hasHevc ||
      !aacCount ||
      hasOtherAudio ||
      !probes[0].video ||
      !probes.every((entry) => entry.audio) ||
      !this.size
    ) {
      return false;
    }
    this.origin = probes[0].transmuxer.origin;
    this.videoInfo = probes[0].video;
    this.videoPid = streams.find((stream) => stream.type === HEVC_STREAM_TYPE).pid;
    this.audioStreams = streams.filter((stream) => stream.type === AAC_STREAM_TYPE);
    this.audioTracks = this.audioStreams.map((stream, index) => ({
      id: `mpegts-audio-${stream.pid}`,
      index,
      language: stream.language,
      lang: stream.language,
      codec: probes[index].audio.codec,
      channelCount: probes[index].audio.channels,
      sampleRate: probes[index].audio.sampleRate,
      default: index === 0
    }));

    let lastPts = -1;
    const demuxer = new MpegTsDemuxer({
      videoPid: this.videoPid,
      onVideo: (unit) => {
        lastPts = Math.max(lastPts, unit.pts);
      }
    });
    await this.scan(Math.max(0, this.size - PROBE_TAIL_BYTES), PROBE_TAIL_BYTES, (chunk) =>
      demuxer.feed(chunk)
    );
    demuxer.flush();
    if (lastPts <= this.origin) {
      return false;
    }
    this.duration = (lastPts - this.origin) / MPEG_TS_CLOCK + 0.05;
    return true;
  }

  handleSeeking() {
    const time = this.video.currentTime;
    if (this.isBuffered(time)) {
      return;
    }
    if (this.target != null && Math.abs(time - this.target) < 0.01 && !this.targetReady) {
      return; // this very seek is already being served
    }
    this.start(time);
  }

  isBuffered(time) {
    const { buffered } = this.video;
    for (let i = 0; i < buffered.length; i += 1) {
      if (time >= buffered.start(i) - 0.05 && time <= buffered.end(i) - 0.1) {
        return true;
      }
    }
    return false;
  }

  bufferedAhead() {
    const { buffered, currentTime } = this.video;
    for (let i = 0; i < buffered.length; i += 1) {
      if (currentTime >= buffered.start(i) - 0.05 && currentTime <= buffered.end(i)) {
        return buffered.end(i) - currentTime;
      }
    }
    return 0;
  }

  // Estimates the byte offset that lands about SEEK_LEAD_SECONDS before `target`. After the first read the
  // observed (offset, keyframe time) pairs give the local bitrate, which varies a lot in VBR files.
  estimateOffset(target, history) {
    const average = this.size / this.duration;
    const wanted = target - SEEK_LEAD_SECONDS;
    if (wanted <= 0) {
      return 0;
    }
    let offset = wanted * average;
    if (history.length) {
      const last = history[history.length - 1];
      let slope = average;
      if (history.length > 1) {
        const previous = history[history.length - 2];
        const measured = (last.offset - previous.offset) / (last.time - previous.time);
        if (Number.isFinite(measured) && measured > average * 0.2 && measured < average * 5) {
          slope = measured;
        }
      }
      offset = last.offset + (wanted - last.time) * slope;
    }
    return Math.max(0, Math.min(this.size - 188 * 1000, Math.floor(offset / 188) * 188));
  }

  async start(target, attempt = 0, history = [], retries = 0) {
    const generation = (this.generation += 1);
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    this.target = target;
    this.targetReady = false;
    const restarted = this.started === true;
    this.started = true;
    try {
      await this.clearBuffers();
      if (generation !== this.generation) {
        return;
      }
      if (restarted) {
        // A real seek makes the pipeline drop the decoder state of the previous stream; without it,
        // new data that begins mid-GOP can reach a decoder that still holds the old references.
        this.video.currentTime = target;
      }
      const offset = this.estimateOffset(target, history);
      const transmuxer = new MpegTsTransmuxer({
        videoPid: this.videoPid,
        audioPid: this.audioStreams[this.audioIndex].pid,
        origin: this.origin,
        firstFragmentSeconds: FIRST_FRAGMENT_SECONDS
      });
      const queue = [];
      let refine = null;
      transmuxer.onStart = (seconds) => {
        const missed = seconds > target + 0.2 || seconds < target - SEEK_TOLERANCE_SECONDS;
        if (missed && offset > 0 && attempt < SEEK_MAX_REFINEMENTS) {
          refine = { offset, time: seconds };
        }
      };
      transmuxer.onInit = (kind, bytes) => queue.push([kind, bytes]);
      transmuxer.onFragment = (kind, bytes) => queue.push([kind, bytes]);

      const response = await this.request(offset, controller.signal);
      if (offset > 0 && response.status !== 206) {
        throw new Error("Range requests are not supported");
      }
      const reader = response.body.getReader();
      let ended = false;
      let settled = false;
      while (!ended) {
        while (this.bufferedAhead() > BUFFER_AHEAD_SECONDS) {
          await sleep(400);
          if (generation !== this.generation) {
            return;
          }
        }
        const { done, value } = await reader.read();
        if (generation !== this.generation) {
          return;
        }
        if (done) {
          transmuxer.end();
          ended = true;
        } else {
          transmuxer.feed(value);
        }
        if (refine) {
          controller.abort();
          this.start(target, attempt + 1, [...history, refine]);
          return;
        }
        while (queue.length) {
          const [kind, bytes] = queue.shift();
          await this.append(kind, bytes);
          if (generation !== this.generation) {
            return;
          }
        }
        if (!settled && this.video.buffered.length) {
          settled = true;
          this.targetReady = true;
          const bufferStart = this.video.buffered.start(0);
          if (this.video.currentTime < bufferStart) {
            this.video.currentTime = bufferStart;
          }
        }
        if (!ended) {
          await this.trim(BUFFER_BEHIND_SECONDS);
        }
      }
      if (generation === this.generation && this.mediaSource.readyState === "open") {
        await Promise.all([this.whenIdle(this.buffers.video), this.whenIdle(this.buffers.audio)]);
        try {
          this.mediaSource.endOfStream();
        } catch (_) {
          // The element may already have failed; its own error event reports that.
        }
      }
    } catch (error) {
      if (generation !== this.generation || isAbortError(error)) {
        return;
      }
      if (retries < READ_RETRY_LIMIT && this.isRecoverable(error)) {
        await sleep(READ_RETRY_DELAY_MS);
        if (generation === this.generation) {
          this.start(this.video.currentTime, 0, [], retries + 1);
        }
        return;
      }
      this.onFatalError?.(error);
    }
  }

  isRecoverable(error) {
    return !error?.status || error.status >= 500 || error.status === 408 || error.status === 429;
  }

  whenIdle(buffer) {
    if (!buffer.updating) {
      return Promise.resolve();
    }
    return new Promise((resolve) => buffer.addEventListener("updateend", resolve, { once: true }));
  }

  // SourceBuffer operations from successive generations must never overlap, so they run through one queue.
  operate(buffer, action) {
    const run = async () => {
      await this.whenIdle(buffer);
      await new Promise((resolve, reject) => {
        const onEnd = () => {
          buffer.removeEventListener("error", onError);
          resolve();
        };
        const onError = () => {
          buffer.removeEventListener("updateend", onEnd);
          reject(new Error("SourceBuffer operation failed"));
        };
        buffer.addEventListener("updateend", onEnd, { once: true });
        buffer.addEventListener("error", onError, { once: true });
        try {
          action();
        } catch (error) {
          buffer.removeEventListener("updateend", onEnd);
          buffer.removeEventListener("error", onError);
          reject(error);
        }
      });
    };
    const result = this.operations.then(run, run);
    this.operations = result.catch(() => {});
    return result;
  }

  async append(kind, bytes) {
    const buffer = this.buffers[kind];
    try {
      await this.operate(buffer, () => buffer.appendBuffer(bytes));
    } catch (error) {
      if (error?.name !== "QuotaExceededError") {
        throw error;
      }
      await this.trim(5);
      await this.operate(buffer, () => buffer.appendBuffer(bytes));
    }
  }

  async trim(keepSeconds) {
    const end = this.video.currentTime - keepSeconds;
    for (const buffer of Object.values(this.buffers)) {
      const { buffered } = buffer;
      if (buffered.length && end > buffered.start(0) + 1) {
        const start = buffered.start(0);
        await this.operate(buffer, () => buffer.remove(start, end));
      }
    }
  }

  async clearBuffers() {
    for (const buffer of Object.values(this.buffers)) {
      await this.whenIdle(buffer);
      if (this.mediaSource.readyState === "open") {
        try {
          buffer.abort();
        } catch (_) {
          // Nothing is being appended; abort() only resets the parser.
        }
      }
      if (buffer.buffered.length) {
        await this.operate(buffer, () => buffer.remove(0, this.duration + 1));
      }
    }
  }
}

export const mpegTsMseEngine = {
  name: "mpegts-mse",

  isSupported() {
    try {
      return (
        typeof MediaSource === "function" &&
        typeof fetch === "function" &&
        typeof AbortController === "function" &&
        MediaSource.isTypeSupported(`${VIDEO_MIME_PREFIX}; codecs="hvc1.1.6.L93.B0"`) &&
        MediaSource.isTypeSupported(`${AUDIO_MIME_PREFIX}; codecs="mp4a.40.2"`)
      );
    } catch (_) {
      return false;
    }
  },

  create(video, url, options) {
    return new MpegTsMsePlayer(video, url, options);
  }
};
