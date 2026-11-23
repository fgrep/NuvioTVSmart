import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { MPEG_TS_CLOCK, MpegTsDemuxer, MpegTsTransmuxer, parseHevcSps } from "./mpegTsTransmux.js";

// 128x72, 24 fps, 2.3 s. HEVC with B-frames and open GOPs (IDR at 0, CRA with RASL pictures at
// frames 21 and 45 in decode order) plus two mono AAC streams (por at 440 Hz, eng at 880 Hz).
const fixture = new Uint8Array(
  await readFile(new URL("./fixtures/hevc-aac-two-audio.mpegts", import.meta.url))
);

function readBoxes(bytes, start = 0, end = bytes.length) {
  const boxes = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  for (let at = start; at + 8 <= end;) {
    const size = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    boxes.push({ type, start: at, bodyStart: at + 8, end: at + size });
    at += size;
  }
  return boxes;
}

// Walks the length-prefixed NAL units of a sample and returns the type of its first slice segment.
function firstSliceType(sample) {
  const view = new DataView(sample.buffer, sample.byteOffset, sample.length);
  for (let at = 0; at + 4 < sample.length; at += 4 + view.getUint32(at)) {
    const type = (sample[at + 4] >> 1) & 0x3f;
    if (type < 32) {
      return type;
    }
  }
  return -1;
}

// Returns [type, bytes] for each length-prefixed NAL unit of a sample.
function nalUnits(sample) {
  const view = new DataView(sample.buffer, sample.byteOffset, sample.length);
  const units = [];
  for (let at = 0; at + 4 < sample.length;) {
    const length = view.getUint32(at);
    units.push([(sample[at + 4] >> 1) & 0x3f, sample.subarray(at + 4, at + 4 + length)]);
    at += 4 + length;
  }
  return units;
}

function parseFragment(bytes, isVideo) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const [moof, mdat] = readBoxes(bytes);
  assert.equal(moof.type, "moof");
  assert.equal(mdat.type, "mdat");
  const traf = readBoxes(bytes, moof.bodyStart, moof.end).find((entry) => entry.type === "traf");
  const children = readBoxes(bytes, traf.bodyStart, traf.end);
  const tfdt = children.find((entry) => entry.type === "tfdt");
  const trun = children.find((entry) => entry.type === "trun");
  const baseDecodeTime =
    view.getUint32(tfdt.bodyStart + 4) * 4294967296 + view.getUint32(tfdt.bodyStart + 8);
  const count = view.getUint32(trun.bodyStart + 4);
  const dataOffset = view.getUint32(trun.bodyStart + 8);
  assert.equal(
    dataOffset,
    moof.end - moof.start + 8,
    "data_offset must point at the first sample in mdat"
  );
  const samples = [];
  let at = trun.bodyStart + 12;
  let position = mdat.bodyStart;
  for (let i = 0; i < count; i += 1) {
    const sample = { duration: view.getUint32(at), size: view.getUint32(at + 4) };
    at += 8;
    if (isVideo) {
      sample.flags = view.getUint32(at);
      sample.compositionOffset = view.getInt32(at + 4);
      at += 8;
      sample.nalType = firstSliceType(bytes.subarray(position, position + sample.size));
    }
    sample.data = bytes.subarray(position, position + sample.size);
    position += sample.size;
    samples.push(sample);
  }
  assert.equal(position, mdat.end, "mdat must contain exactly the samples listed in trun");
  return { baseDecodeTime, samples };
}

function transmux(bytes, options = {}, chunkSize = 4096) {
  const result = { init: {}, fragments: { video: [], audio: [] }, startSeconds: null };
  const transmuxer = new MpegTsTransmuxer(options);
  transmuxer.onInit = (kind, data, info) => {
    result.init[kind] = { data, info };
  };
  transmuxer.onFragment = (kind, data) => {
    result.fragments[kind].push(parseFragment(data, kind === "video"));
  };
  transmuxer.onStart = (seconds) => {
    result.startSeconds = seconds;
  };
  for (let at = 0; at < bytes.length; at += chunkSize) {
    transmuxer.feed(bytes.subarray(at, at + chunkSize));
  }
  transmuxer.end();
  result.transmuxer = transmuxer;
  return result;
}

function sourceVideoUnits() {
  const units = [];
  const demuxer = new MpegTsDemuxer({
    onVideo: (unit) => units.push(unit),
    onStreams: (streams) => {
      demuxer.videoPid = streams.find((stream) => stream.type === 0x24).pid;
    }
  });
  demuxer.feed(fixture);
  demuxer.flush();
  return units;
}

test("transmuxes the whole stream into one video sample per source picture", () => {
  const source = sourceVideoUnits();
  const result = transmux(fixture);
  assert.equal(result.init.video.info.width, 128);
  assert.equal(result.init.video.info.height, 72);
  assert.match(result.init.video.info.codec, /^hvc1\.1\.[0-9a-f]+\.L\d+/);
  const samples = result.fragments.video.flatMap((fragment) => fragment.samples);
  assert.equal(samples.length, source.length);
  assert.equal(samples.filter((sample) => sample.flags === 0x02000000).length, 3);

  // Presentation times (decode time + composition offset) must equal the source PTS, relative to origin.
  const origin = source[0].dts;
  let decode = result.fragments.video[0].baseDecodeTime;
  const presentation = samples.map((sample) => {
    const pts = decode + sample.compositionOffset;
    decode += sample.duration;
    return pts;
  });
  assert.deepEqual(
    [...presentation].sort((a, b) => a - b),
    source.map((unit) => unit.pts - origin).sort((a, b) => a - b)
  );
  assert.ok(samples.every((sample) => sample.compositionOffset >= 0));
});

test("fragments of a track are contiguous on the decode timeline", () => {
  const { fragments } = transmux(fixture, { firstFragmentSeconds: 0.25, fragmentSeconds: 0.5 });
  for (const kind of ["video", "audio"]) {
    assert.ok(fragments[kind].length > 2, `${kind} should be split into several fragments`);
    for (let i = 1; i < fragments[kind].length; i += 1) {
      const previous = fragments[kind][i - 1];
      const ticks = previous.samples.reduce((sum, sample) => sum + sample.duration, 0);
      assert.equal(
        fragments[kind][i].baseDecodeTime,
        previous.baseDecodeTime + ticks,
        `${kind} fragment ${i}`
      );
    }
  }
});

test("selects the requested AAC stream and reports its configuration", () => {
  const first = transmux(fixture, { audioIndex: 0 });
  const second = transmux(fixture, { audioIndex: 1 });
  assert.deepEqual(
    first.transmuxer.streams.map((stream) => stream.language),
    ["", "por", "eng"]
  );
  assert.equal(first.init.audio.info.codec, "mp4a.40.2");
  assert.equal(first.init.audio.info.sampleRate, 48000);
  assert.equal(first.init.audio.info.channels, 1);
  const frames = (result) => result.fragments.audio.flatMap((fragment) => fragment.samples);
  assert.equal(frames(first).length, frames(second).length);
  assert.notDeepEqual(frames(first)[10].data, frames(second)[10].data);
  assert.ok(frames(first).every((frame) => frame.duration === 1024));
});

test("an explicit audio PID overrides the audio index", () => {
  const byIndex = transmux(fixture, { audioIndex: 1 });
  const byPid = transmux(fixture, { audioPid: byIndex.transmuxer.demuxer.audioPid });
  assert.deepEqual(
    byPid.fragments.audio.map((fragment) => fragment.baseDecodeTime),
    byIndex.fragments.audio.map((fragment) => fragment.baseDecodeTime)
  );
});

test("starting on a CRA drops its RASL pictures without leaving a DTS gap", () => {
  const source = sourceVideoUnits();
  const origin = source[0].dts;
  // Find a TS offset where the first keyframe seen is a CRA.
  let result = null;
  for (let offset = 188 * 20; offset < fixture.length && !result; offset += 188 * 5) {
    const candidate = transmux(fixture.subarray(offset), { origin });
    if (
      candidate.fragments.video.length &&
      candidate.fragments.video[0].samples[0].nalType === 17
    ) {
      result = candidate;
    }
  }
  assert.ok(result, "a CRA start should have been found");

  const samples = result.fragments.video.flatMap((fragment) => fragment.samples);
  assert.equal(samples[0].flags, 0x02000000);
  assert.equal(samples[0].nalType, 17, "the CRA must be rewritten as BLA_W_RADL");
  // RASL pictures belong to the stream-start CRA only: none may appear before the next keyframe.
  const nextKey = samples.findIndex((sample, index) => index > 0 && sample.flags === 0x02000000);
  const leading = samples.slice(1, nextKey < 0 ? samples.length : nextKey);
  assert.ok(leading.length > 0);
  assert.ok(
    leading.every((sample) => sample.nalType !== 8 && sample.nalType !== 9),
    "no RASL may follow the start CRA"
  );

  // No hole: durations are one frame (3750 ticks) everywhere, so the next DTS always follows the last.
  assert.ok(samples.every((sample) => sample.duration === 3750));

  // Presentation times of what is kept still match the source PTS.
  const sourcePts = new Set(source.map((unit) => unit.pts - origin));
  let decode = result.fragments.video[0].baseDecodeTime;
  for (const sample of samples) {
    assert.ok(sample.compositionOffset >= 0);
    assert.ok(
      sourcePts.has(decode + sample.compositionOffset),
      "presentation time must be preserved"
    );
    decode += sample.duration;
  }
  const firstKeyPts = result.fragments.video[0].baseDecodeTime + samples[0].compositionOffset;
  assert.ok(result.startSeconds > 0);
  assert.equal(firstKeyPts / MPEG_TS_CLOCK, result.startSeconds);
});

test("audio never starts before the first video keyframe", () => {
  const source = sourceVideoUnits();
  const result = transmux(fixture.subarray(188 * 100), { origin: source[0].dts });
  assert.ok(result.fragments.audio.length > 0);
  const videoStart = result.startSeconds;
  const audioStart = result.fragments.audio[0].baseDecodeTime / result.init.audio.info.sampleRate;
  assert.ok(
    audioStart >= videoStart - 1024 / 48000,
    "audio may only begin within one AAC frame of the keyframe"
  );
});

test("keeps every distinct parameter set so slices can reference any PPS id", () => {
  const transmuxer = new MpegTsTransmuxer();
  const ppsA = Uint8Array.of(0x44, 0x01, 0xc1, 0x24);
  const ppsB = Uint8Array.of(0x44, 0x01, 0x50, 0x49);
  transmuxer.rememberParameterSets({ 34: [ppsA, ppsB] });
  transmuxer.rememberParameterSets({ 34: [Uint8Array.from(ppsA)] });
  assert.equal(transmuxer.parameterSets.pps.length, 2);
});

test("parses coded size and profile from an HEVC SPS", () => {
  const { parameterSets } = (() => {
    let sps = null;
    const demuxer = new MpegTsDemuxer({
      onVideo: (unit) => {
        sps ||= unit.parameterSets[33]?.[0];
      },
      onStreams: (streams) => {
        demuxer.videoPid = streams.find((stream) => stream.type === 0x24).pid;
      }
    });
    demuxer.feed(fixture);
    demuxer.flush();
    return { parameterSets: sps };
  })();
  const parsed = parseHevcSps(parameterSets);
  assert.equal(parsed.width, 128);
  assert.equal(parsed.height, 72);
  assert.equal(parsed.profile.idc, 1);
});

test("parameter sets stay in the keyframe samples so a PPS redefined later reaches the decoder", () => {
  const units = sourceVideoUnits();
  const original = units[0].parameterSets[34][0];
  // Redefine the PPS (same id, new content) in the last keyframe of the stream.
  const patched = Uint8Array.from(fixture);
  const matches = [];
  for (let at = 0; at + original.length + 3 < patched.length; at += 1) {
    if (
      patched[at] === 0 &&
      patched[at + 1] === 0 &&
      patched[at + 2] === 1 &&
      original.every((byte, i) => patched[at + 3 + i] === byte)
    ) {
      matches.push(at + 3);
    }
  }
  assert.ok(matches.length >= 2, "the fixture repeats its PPS on later keyframes");
  const redefined = Uint8Array.from(original);
  redefined[redefined.length - 1] ^= 0x01;
  patched[matches.at(-1) + original.length - 1] ^= 0x01;

  const samples = transmux(patched).fragments.video.flatMap((fragment) => fragment.samples);
  const keyframes = samples.filter((sample) => sample.flags === 0x02000000);
  const ppsOf = (sample) =>
    nalUnits(sample.data)
      .filter(([type]) => type === 34)
      .map(([, bytes]) => bytes);
  assert.ok(keyframes.length >= 2);
  for (const sample of keyframes) {
    assert.deepEqual(
      nalUnits(sample.data)
        .map(([type]) => type)
        .filter((type) => type >= 32 && type <= 34),
      [32, 33, 34],
      "VPS, SPS and PPS precede the slices of a keyframe"
    );
  }
  assert.deepEqual(ppsOf(keyframes[0]), [original]);
  assert.deepEqual(ppsOf(keyframes.at(-1)), [redefined]);
});

test("a stream without video keyframes produces no output", () => {
  const result = transmux(fixture.subarray(0, 188 * 3));
  assert.equal(result.fragments.video.length, 0);
  assert.equal(result.init.video, undefined);
});
