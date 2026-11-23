// MPEG-TS (HEVC + AAC/ADTS) to fragmented MP4 transmuxer.
//
// webOS plays a progressive `.ts` through its native pipeline, which can leave audio and subtitles
// late against the picture. Re-packaging the same elementary streams as fMP4 and feeding them to a
// MediaSource removes the native MPEG-TS clock from the equation. Video and audio are written as two
// separate fMP4 tracks (one SourceBuffer each) so that switching the audio track never touches video.
//
//   const transmuxer = new MpegTsTransmuxer({ audioPid, origin });
//   transmuxer.onInit = (kind, bytes, info) => {};        // kind: "video" | "audio"
//   transmuxer.onFragment = (kind, bytes, start, end) => {}; // seconds
//   transmuxer.feed(uint8Array); ... transmuxer.end();

export const MPEG_TS_CLOCK = 90000;

const TS_PACKET_SIZE = 188;
const STREAM_TYPE_AAC_ADTS = 0x0f;
const STREAM_TYPE_HEVC = 0x24;
const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350
];
const AAC_FRAME_SAMPLES = 1024;

const HEVC_NAL_RASL_N = 8;
const HEVC_NAL_RASL_R = 9;
const HEVC_NAL_BLA_W_RADL = 17;
const HEVC_NAL_CRA = 21;
const HEVC_NAL_VPS = 32;
const HEVC_NAL_SPS = 33;
const HEVC_NAL_PPS = 34;

const SAMPLE_FLAGS_SYNC = 0x02000000;
const SAMPLE_FLAGS_NON_SYNC = 0x01010000;

function concatBytes(list, total) {
  if (list.length === 1) {
    return list[0];
  }
  let size = total;
  if (size == null) {
    size = 0;
    for (const part of list) {
      size += part.length;
    }
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of list) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function sameBytes(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// HEVC sequence parameter set
// ---------------------------------------------------------------------------------------------

class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.position = 0;
  }

  bit() {
    const index = this.position >> 3;
    if (index >= this.bytes.length) {
      throw new Error("Truncated SPS");
    }
    const value = (this.bytes[index] >> (7 - (this.position & 7))) & 1;
    this.position += 1;
    return value;
  }

  read(count) {
    let value = 0;
    for (let i = 0; i < count; i += 1) {
      value = value * 2 + this.bit();
    }
    return value;
  }

  skip(count) {
    this.position += count;
  }

  ue() {
    let zeros = 0;
    while (this.bit() === 0 && zeros < 32) {
      zeros += 1;
    }
    return zeros ? 2 ** zeros - 1 + this.read(zeros) : 0;
  }
}

function removeEmulationPrevention(bytes) {
  const out = new Uint8Array(bytes.length);
  let length = 0;
  let zeros = 0;
  for (const value of bytes) {
    if (zeros >= 2 && value === 3) {
      zeros = 0;
      continue;
    }
    out[length] = value;
    length += 1;
    zeros = value === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, length);
}

function reverseBits32(value) {
  let result = 0;
  for (let i = 0; i < 32; i += 1) {
    result = result * 2 + (value % 2);
    value = Math.floor(value / 2);
  }
  return result;
}

export function parseHevcSps(nal) {
  const reader = new BitReader(removeEmulationPrevention(nal.subarray(2)));
  reader.read(4);
  const maxSubLayersMinus1 = reader.read(3);
  reader.read(1);
  const profile = {
    space: reader.read(2),
    tier: reader.read(1),
    idc: reader.read(5),
    compatibility: reader.read(32),
    constraints: []
  };
  for (let i = 0; i < 6; i += 1) {
    profile.constraints.push(reader.read(8));
  }
  profile.level = reader.read(8);
  const subLayerProfilePresent = [];
  const subLayerLevelPresent = [];
  for (let i = 0; i < maxSubLayersMinus1; i += 1) {
    subLayerProfilePresent.push(reader.read(1));
    subLayerLevelPresent.push(reader.read(1));
  }
  if (maxSubLayersMinus1 > 0) {
    for (let i = maxSubLayersMinus1; i < 8; i += 1) {
      reader.read(2);
    }
  }
  for (let i = 0; i < maxSubLayersMinus1; i += 1) {
    if (subLayerProfilePresent[i]) {
      reader.skip(88);
    }
    if (subLayerLevelPresent[i]) {
      reader.read(8);
    }
  }
  reader.ue();
  const chromaFormat = reader.ue();
  if (chromaFormat === 3) {
    reader.read(1);
  }
  const codedWidth = reader.ue();
  const codedHeight = reader.ue();
  let cropLeft = 0;
  let cropRight = 0;
  let cropTop = 0;
  let cropBottom = 0;
  if (reader.read(1)) {
    cropLeft = reader.ue();
    cropRight = reader.ue();
    cropTop = reader.ue();
    cropBottom = reader.ue();
  }
  const bitDepthLuma = reader.ue() + 8;
  const bitDepthChroma = reader.ue() + 8;
  const unitWidth = chromaFormat === 1 || chromaFormat === 2 ? 2 : 1;
  const unitHeight = chromaFormat === 1 ? 2 : 1;
  const constraints = profile.constraints.slice();
  while (constraints.length && constraints[constraints.length - 1] === 0) {
    constraints.pop();
  }
  const codec =
    `hvc1.${["", "A", "B", "C"][profile.space]}${profile.idc}.${reverseBits32(profile.compatibility).toString(16)}` +
    `.${profile.tier ? "H" : "L"}${profile.level}${constraints.map((value) => `.${value.toString(16).toUpperCase()}`).join("")}`;
  return {
    profile,
    chromaFormat,
    bitDepthLuma,
    bitDepthChroma,
    maxSubLayers: maxSubLayersMinus1 + 1,
    width: codedWidth - unitWidth * (cropLeft + cropRight),
    height: codedHeight - unitHeight * (cropTop + cropBottom),
    codec
  };
}

// ---------------------------------------------------------------------------------------------
// ISO BMFF writer
// ---------------------------------------------------------------------------------------------

const textBytes = (text) => Uint8Array.from(text, (char) => char.charCodeAt(0));

function uint(value, length) {
  const out = new Uint8Array(length);
  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = value % 256;
    value = Math.floor(value / 256);
  }
  return out;
}

const zeros = (length) => new Uint8Array(length);

function box(type, ...parts) {
  let size = 8;
  for (const part of parts) {
    size += part.length;
  }
  const out = new Uint8Array(size);
  out.set(uint(size, 4), 0);
  out.set(textBytes(type), 4);
  let offset = 8;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function fullBox(type, version, flags, ...parts) {
  return box(
    type,
    Uint8Array.of(version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255),
    ...parts
  );
}

const UNITY_MATRIX = concatBytes(
  [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].map((value) => uint(value, 4))
);

function trackBox({ timescale, handler, mediaHeader, sampleEntry, width, height, volume }) {
  const tkhd = fullBox(
    "tkhd",
    0,
    7,
    uint(0, 4),
    uint(0, 4),
    uint(1, 4),
    zeros(4),
    uint(0, 4),
    zeros(8),
    uint(0, 2),
    uint(0, 2),
    uint(volume, 2),
    zeros(2),
    UNITY_MATRIX,
    uint(width * 65536, 4),
    uint(height * 65536, 4)
  );
  const mdhd = fullBox(
    "mdhd",
    0,
    0,
    uint(0, 4),
    uint(0, 4),
    uint(timescale, 4),
    uint(0, 4),
    uint(0x55c4, 2),
    uint(0, 2)
  );
  const hdlr = fullBox(
    "hdlr",
    0,
    0,
    zeros(4),
    textBytes(handler),
    zeros(12),
    textBytes("Handler\0")
  );
  const dinf = box("dinf", fullBox("dref", 0, 0, uint(1, 4), fullBox("url ", 0, 1)));
  const stbl = box(
    "stbl",
    fullBox("stsd", 0, 0, uint(1, 4), sampleEntry),
    fullBox("stts", 0, 0, uint(0, 4)),
    fullBox("stsc", 0, 0, uint(0, 4)),
    fullBox("stsz", 0, 0, uint(0, 4), uint(0, 4)),
    fullBox("stco", 0, 0, uint(0, 4))
  );
  return box("trak", tkhd, box("mdia", mdhd, hdlr, box("minf", mediaHeader, dinf, stbl)));
}

function initSegment(track) {
  const mvhd = fullBox(
    "mvhd",
    0,
    0,
    uint(0, 4),
    uint(0, 4),
    uint(1000, 4),
    uint(0, 4),
    uint(0x10000, 4),
    uint(0x100, 2),
    zeros(10),
    UNITY_MATRIX,
    zeros(24),
    uint(2, 4)
  );
  const trex = fullBox("trex", 0, 0, uint(1, 4), uint(1, 4), uint(0, 4), uint(0, 4), uint(0, 4));
  return concatBytes([
    box(
      "ftyp",
      textBytes("isom"),
      uint(512, 4),
      textBytes("isom"),
      textBytes("iso6"),
      textBytes("mp41")
    ),
    box("moov", mvhd, track, box("mvex", trex))
  ]);
}

function hevcDecoderConfig(sps, parameterSets) {
  const { profile } = sps;
  const header = Uint8Array.of(1, (profile.space << 6) | (profile.tier << 5) | profile.idc);
  const tail = Uint8Array.of(
    profile.level,
    0xf0,
    0x00,
    0xfc,
    0xfc | sps.chromaFormat,
    0xf8 | (sps.bitDepthLuma - 8),
    0xf8 | (sps.bitDepthChroma - 8),
    0,
    0,
    (sps.maxSubLayers << 3) | 3
  );
  const array = (type, list) => {
    const parts = [Uint8Array.of(0x80 | type), uint(list.length, 2)];
    for (const nal of list) {
      parts.push(uint(nal.length, 2), nal);
    }
    return concatBytes(parts);
  };
  return box(
    "hvcC",
    header,
    uint(profile.compatibility, 4),
    Uint8Array.from(profile.constraints),
    tail,
    Uint8Array.of(3),
    array(HEVC_NAL_VPS, parameterSets.vps),
    array(HEVC_NAL_SPS, parameterSets.sps),
    array(HEVC_NAL_PPS, parameterSets.pps)
  );
}

function buildVideoInit(sps, parameterSets) {
  const entry = box(
    "hvc1",
    zeros(6),
    uint(1, 2),
    zeros(16),
    uint(sps.width, 2),
    uint(sps.height, 2),
    uint(0x480000, 4),
    uint(0x480000, 4),
    zeros(4),
    uint(1, 2),
    zeros(32),
    uint(0x18, 2),
    uint(0xffff, 2),
    hevcDecoderConfig(sps, parameterSets)
  );
  return initSegment(
    trackBox({
      timescale: MPEG_TS_CLOCK,
      handler: "vide",
      mediaHeader: fullBox("vmhd", 0, 1, zeros(8)),
      sampleEntry: entry,
      width: sps.width,
      height: sps.height,
      volume: 0
    })
  );
}

function buildAudioInit(config) {
  const specific =
    (config.objectType << 11) | (config.sampleRateIndex << 7) | (config.channels << 3);
  const decoderConfig = [
    0x04,
    17,
    0x40,
    0x15,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0x05,
    2,
    (specific >> 8) & 255,
    specific & 255
  ];
  const descriptor = [0x03, 3 + decoderConfig.length + 3, 0, 0, 0, ...decoderConfig, 0x06, 1, 2];
  const entry = box(
    "mp4a",
    zeros(6),
    uint(1, 2),
    zeros(8),
    uint(config.channels || 2, 2),
    uint(16, 2),
    uint(0, 2),
    uint(0, 2),
    uint(config.sampleRate * 65536, 4),
    fullBox("esds", 0, 0, Uint8Array.from(descriptor))
  );
  return initSegment(
    trackBox({
      timescale: config.sampleRate,
      handler: "soun",
      mediaHeader: fullBox("smhd", 0, 0, zeros(4)),
      sampleEntry: entry,
      width: 0,
      height: 0,
      volume: 0x100
    })
  );
}

function buildFragment(sequence, baseDecodeTime, samples, isVideo) {
  const perSample = isVideo ? 16 : 8;
  const build = (dataOffset) => {
    const run = new Uint8Array(8 + samples.length * perSample);
    const view = new DataView(run.buffer);
    view.setUint32(0, samples.length);
    view.setUint32(4, dataOffset);
    samples.forEach((sample, index) => {
      const at = 8 + index * perSample;
      view.setUint32(at, sample.duration);
      view.setUint32(at + 4, sample.data.length);
      if (isVideo) {
        view.setUint32(at + 8, sample.key ? SAMPLE_FLAGS_SYNC : SAMPLE_FLAGS_NON_SYNC);
        view.setInt32(at + 12, sample.compositionOffset);
      }
    });
    return box(
      "moof",
      fullBox("mfhd", 0, 0, uint(sequence, 4)),
      box(
        "traf",
        fullBox("tfhd", 0, 0x20000, uint(1, 4)),
        fullBox(
          "tfdt",
          1,
          0,
          uint(Math.floor(baseDecodeTime / 4294967296), 4),
          uint(baseDecodeTime % 4294967296, 4)
        ),
        fullBox("trun", 1, isVideo ? 0xf01 : 0x301, run)
      )
    );
  };
  const sized = build(0);
  const moof = build(sized.length + 8);
  return concatBytes([moof, box("mdat", concatBytes(samples.map((sample) => sample.data)))]);
}

// ---------------------------------------------------------------------------------------------
// MPEG-TS demuxer
// ---------------------------------------------------------------------------------------------

function readTimestamp(bytes, offset) {
  return (
    ((bytes[offset] >> 1) & 7) * 1073741824 +
    bytes[offset + 1] * 4194304 +
    (bytes[offset + 2] >> 1) * 32768 +
    bytes[offset + 3] * 128 +
    (bytes[offset + 4] >> 1)
  );
}

function parsePes(bytes) {
  if (bytes.length < 9 || bytes[0] !== 0 || bytes[1] !== 0 || bytes[2] !== 1) {
    return null;
  }
  const flags = bytes[7] >> 6;
  let pts = -1;
  let dts = -1;
  if (flags & 2) {
    pts = readTimestamp(bytes, 9);
    dts = pts;
  }
  if (flags === 3) {
    dts = readTimestamp(bytes, 14);
  }
  return { pts, dts, payload: bytes.subarray(9 + bytes[8]) };
}

function splitAnnexB(bytes) {
  const nals = [];
  const trimEnd = (start, end) => {
    while (end > start && bytes[end - 1] === 0) {
      end -= 1;
    }
    return end;
  };
  let start = -1;
  let i = 0;
  while (i + 2 < bytes.length) {
    if (bytes[i + 2] > 1) {
      i += 3;
    } else if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
      if (start >= 0) {
        nals.push([start, trimEnd(start, i)]);
      }
      start = i + 3;
      i += 3;
    } else {
      i += 1;
    }
  }
  if (start >= 0) {
    nals.push([start, trimEnd(start, bytes.length)]);
  }
  return nals;
}

export class MpegTsDemuxer {
  constructor({ videoPid = -1, audioPid = -1, onVideo, onAudio, onStreams } = {}) {
    this.videoPid = videoPid;
    this.audioPid = audioPid;
    this.onVideo = onVideo;
    this.onAudio = onAudio;
    this.onStreams = onStreams;
    this.pmtPid = -1;
    this.synced = false;
    this.remainder = null;
    this.pending = new Map();
    this.streams = null;
    this.streamsKey = "";
  }

  feed(chunk) {
    let data = chunk;
    if (this.remainder) {
      data = new Uint8Array(this.remainder.length + chunk.length);
      data.set(this.remainder);
      data.set(chunk, this.remainder.length);
      this.remainder = null;
    }
    let offset = 0;
    if (!this.synced) {
      const needed = 2 * TS_PACKET_SIZE;
      while (
        offset + needed < data.length &&
        !(
          data[offset] === 0x47 &&
          data[offset + TS_PACKET_SIZE] === 0x47 &&
          data[offset + needed] === 0x47
        )
      ) {
        offset += 1;
      }
      if (offset + needed >= data.length) {
        this.remainder = data.subarray(offset);
        return;
      }
      this.synced = true;
    }
    for (; offset + TS_PACKET_SIZE <= data.length; offset += TS_PACKET_SIZE) {
      if (data[offset] !== 0x47) {
        this.synced = false;
        this.remainder = data.subarray(offset + 1);
        this.feed(new Uint8Array(0));
        return;
      }
      this.handlePacket(data, offset);
    }
    if (offset < data.length) {
      this.remainder = data.subarray(offset);
    }
  }

  flush() {
    for (const pid of [this.videoPid, this.audioPid]) {
      if (pid >= 0) {
        this.finishPes(pid);
      }
    }
  }

  handlePacket(data, offset) {
    const second = data[offset + 1];
    if (second & 0x80) {
      return;
    }
    const pid = ((second & 0x1f) << 8) | data[offset + 2];
    const payloadStart = (second & 0x40) !== 0;
    const adaptation = (data[offset + 3] >> 4) & 3;
    if (!(adaptation & 1)) {
      return;
    }
    let position = offset + 4;
    if (adaptation & 2) {
      position += 1 + data[offset + 4];
    }
    const end = offset + TS_PACKET_SIZE;
    if (position >= end) {
      return;
    }
    if (pid === 0) {
      if (payloadStart) {
        this.parsePat(data, position, end);
      }
    } else if (pid === this.pmtPid) {
      if (payloadStart) {
        this.parsePmt(data, position, end);
      }
    } else if (pid === this.videoPid || pid === this.audioPid) {
      if (payloadStart) {
        this.finishPes(pid);
        this.pending.set(pid, { chunks: [], length: 0 });
      }
      const state = this.pending.get(pid);
      if (state) {
        const part = data.subarray(position, end);
        state.chunks.push(part);
        state.length += part.length;
      }
    }
  }

  parsePat(data, position, end) {
    position += 1 + data[position];
    if (data[position] !== 0) {
      return;
    }
    const sectionEnd = Math.min(
      position + 3 + (((data[position + 1] & 15) << 8) | data[position + 2]) - 4,
      end
    );
    for (let at = position + 8; at + 4 <= sectionEnd; at += 4) {
      if (((data[at] << 8) | data[at + 1]) !== 0) {
        this.pmtPid = ((data[at + 2] & 0x1f) << 8) | data[at + 3];
        break;
      }
    }
  }

  parsePmt(data, position, end) {
    position += 1 + data[position];
    if (data[position] !== 2) {
      return;
    }
    const sectionEnd = Math.min(
      position + 3 + (((data[position + 1] & 15) << 8) | data[position + 2]) - 4,
      end
    );
    let at = position + 12 + (((data[position + 10] & 15) << 8) | data[position + 11]);
    const streams = [];
    while (at + 5 <= sectionEnd) {
      const type = data[at];
      const pid = ((data[at + 1] & 0x1f) << 8) | data[at + 2];
      const infoLength = ((data[at + 3] & 15) << 8) | data[at + 4];
      let language = "";
      for (let d = at + 5; d + 2 <= at + 5 + infoLength;) {
        const length = data[d + 1];
        if (data[d] === 0x0a && length >= 4) {
          language = String.fromCharCode(data[d + 2], data[d + 3], data[d + 4]);
        }
        d += 2 + length;
      }
      streams.push({ pid, type, language });
      at += 5 + infoLength;
    }
    const key = JSON.stringify(streams);
    this.streams = streams;
    if (key !== this.streamsKey) {
      this.streamsKey = key;
      this.onStreams?.(streams);
    }
  }

  finishPes(pid) {
    const state = this.pending.get(pid);
    this.pending.delete(pid);
    if (!state || !state.length) {
      return;
    }
    const pes = parsePes(concatBytes(state.chunks, state.length));
    if (!pes || pes.pts < 0) {
      return;
    }
    if (pid === this.videoPid) {
      this.emitVideo(pes);
    } else {
      this.emitAudio(pes);
    }
  }

  emitVideo({ pts, dts, payload }) {
    const nalRanges = [];
    const parameterSets = {};
    let key = false;
    let sliceType = -1;
    let size = 0;
    for (const [start, end] of splitAnnexB(payload)) {
      if (end <= start + 2) {
        continue;
      }
      const type = (payload[start] >> 1) & 0x3f;
      if (type >= HEVC_NAL_VPS && type <= HEVC_NAL_PPS) {
        // Collected for the sample entry, and also left in the sample: a long stream can redefine a PPS
        // (same id, new content) at a later keyframe, and the sample entry is only written once.
        (parameterSets[type] ||= []).push(payload.slice(start, end));
      } else if (type > HEVC_NAL_PPS && type <= 38) {
        continue; // access unit delimiter, end of sequence/bitstream, filler data
      }
      if (type < 32) {
        if (sliceType < 0) {
          sliceType = type;
        }
        key = key || (type >= 16 && type <= 23);
      }
      nalRanges.push(start, end);
      size += 4 + end - start;
    }
    if (sliceType < 0) {
      return;
    }
    const data = new Uint8Array(size);
    const view = new DataView(data.buffer);
    let at = 0;
    for (let i = 0; i < nalRanges.length; i += 2) {
      const length = nalRanges[i + 1] - nalRanges[i];
      view.setUint32(at, length);
      data.set(payload.subarray(nalRanges[i], nalRanges[i + 1]), at + 4);
      at += 4 + length;
    }
    this.onVideo({ pts, dts, data, key, sliceType, parameterSets });
  }

  emitAudio({ pts, payload }) {
    const frames = [];
    let config = null;
    let at = 0;
    while (at + 7 <= payload.length) {
      if (payload[at] !== 0xff || (payload[at + 1] & 0xf0) !== 0xf0) {
        at += 1;
        continue;
      }
      const headerLength = payload[at + 1] & 1 ? 7 : 9;
      const frameLength =
        ((payload[at + 3] & 3) << 11) | (payload[at + 4] << 3) | (payload[at + 5] >> 5);
      if (frameLength < headerLength || at + frameLength > payload.length) {
        break;
      }
      if (!config) {
        const sampleRateIndex = (payload[at + 2] >> 2) & 15;
        config = {
          objectType: ((payload[at + 2] >> 6) & 3) + 1,
          sampleRateIndex,
          sampleRate: AAC_SAMPLE_RATES[sampleRateIndex] || 48000,
          channels: ((payload[at + 2] & 1) << 2) | (payload[at + 3] >> 6)
        };
      }
      frames.push(payload.subarray(at + headerLength, at + frameLength));
      at += frameLength;
    }
    if (frames.length) {
      this.onAudio({ pts, frames, config });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Transmuxer
// ---------------------------------------------------------------------------------------------

// A CRA that starts the stream has to be handled as a BLA, otherwise hardware decoders reject the
// pictures that follow it. The RASL pictures tied to it are dropped by the transmuxer.
function convertCraToBla(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  let at = 0;
  while (at + 6 <= data.length) {
    if (((data[at + 4] >> 1) & 0x3f) === HEVC_NAL_CRA) {
      data[at + 4] = (data[at + 4] & 0x81) | (HEVC_NAL_BLA_W_RADL << 1);
    }
    at += 4 + view.getUint32(at);
  }
}

export class MpegTsTransmuxer {
  // origin: 90 kHz timestamp that maps to media time 0 (null = DTS of the first video frame).
  // audioIndex: which AAC stream of the PMT to use when audioPid is not given.
  constructor({
    videoPid,
    audioPid,
    audioIndex = 0,
    origin = null,
    fragmentSeconds = 1.5,
    firstFragmentSeconds = null
  } = {}) {
    this.origin = origin;
    this.audioIndex = audioIndex;
    this.fragmentTicks = fragmentSeconds * MPEG_TS_CLOCK;
    this.nextFragmentTicks = (firstFragmentSeconds || fragmentSeconds) * MPEG_TS_CLOCK;
    this.streams = null;
    this.info = {};
    this.started = false;
    this.startPts = 0;
    this.dropRasl = false;
    this.parameterSets = { vps: [], sps: [], pps: [] };
    this.videoSequence = 1;
    this.audioSequence = 1;
    this.previousVideo = null;
    this.videoSamples = [];
    this.videoSamplesTicks = 0;
    this.lastDuration = 3003;
    this.previousDts = null;
    this.dtsShift = 0;
    this.audioRuns = [];
    this.audioConfig = null;
    this.onInit = null;
    this.onFragment = null;
    this.onStart = null;
    this.demuxer = new MpegTsDemuxer({
      videoPid,
      audioPid,
      onStreams: (streams) => {
        this.streams = streams;
        if (this.demuxer.videoPid < 0) {
          this.demuxer.videoPid =
            streams.find((stream) => stream.type === STREAM_TYPE_HEVC)?.pid ?? -1;
        }
        if (this.demuxer.audioPid < 0) {
          const audio = streams.filter((stream) => stream.type === STREAM_TYPE_AAC_ADTS);
          this.demuxer.audioPid = audio[this.audioIndex]?.pid ?? -1;
        }
      },
      onVideo: (unit) => this.handleVideo(unit),
      onAudio: (unit) => this.handleAudio(unit)
    });
  }

  feed(bytes) {
    this.demuxer.feed(bytes);
  }

  end() {
    this.demuxer.flush();
    if (this.previousVideo) {
      this.previousVideo.duration = this.lastDuration;
      this.videoSamples.push(this.previousVideo);
      this.videoSamplesTicks += this.previousVideo.duration;
      this.previousVideo = null;
    }
    this.flush();
  }

  rememberParameterSets(found) {
    for (const [type, name] of [
      [HEVC_NAL_VPS, "vps"],
      [HEVC_NAL_SPS, "sps"],
      [HEVC_NAL_PPS, "pps"]
    ]) {
      for (const nal of found[type] || []) {
        // A stream may carry several PPS with different ids; every one of them has to reach the decoder.
        if (!this.parameterSets[name].some((known) => sameBytes(known, nal))) {
          this.parameterSets[name].push(nal);
        }
      }
    }
  }

  handleVideo(unit) {
    this.rememberParameterSets(unit.parameterSets);
    if (!this.started) {
      const { vps, sps, pps } = this.parameterSets;
      if (!unit.key || !vps.length || !sps.length || !pps.length) {
        return;
      }
      if (this.origin == null) {
        this.origin = unit.dts;
      }
      const parsed = parseHevcSps(sps[0]);
      this.info.video = { codec: parsed.codec, width: parsed.width, height: parsed.height };
      this.started = true;
      this.dropRasl = true;
      this.startPts = unit.pts;
      if (unit.sliceType === HEVC_NAL_CRA) {
        convertCraToBla(unit.data);
      }
      this.info.startSeconds = (unit.pts - this.origin) / MPEG_TS_CLOCK;
      this.onInit?.("video", buildVideoInit(parsed, this.parameterSets), this.info.video);
      this.onStart?.(this.info.startSeconds);
    } else if (unit.key) {
      this.dropRasl = false;
    }

    const gap = this.previousDts == null ? 0 : unit.dts - this.previousDts;
    this.previousDts = unit.dts;
    if (
      this.dropRasl &&
      (unit.sliceType === HEVC_NAL_RASL_N || unit.sliceType === HEVC_NAL_RASL_R)
    ) {
      // Random-access skipped pictures cannot be decoded after seeking. Closing the DTS gap they leave
      // (the MSE coded-frame processor discards everything up to the next keyframe after a gap larger
      // than two frames) moves the following DTS earlier and the composition offset later by the same
      // amount, so the presentation time of every picture is unchanged.
      this.dtsShift += gap > 0 ? gap : this.lastDuration;
      return;
    }

    const dts = unit.dts - this.dtsShift;
    const sample = {
      dts,
      compositionOffset: unit.pts - dts,
      key: unit.key,
      data: unit.data,
      duration: 0
    };
    if (this.previousVideo) {
      const delta = sample.dts - this.previousVideo.dts;
      this.previousVideo.duration = delta > 0 ? delta : this.lastDuration;
      this.lastDuration = this.previousVideo.duration;
      this.videoSamples.push(this.previousVideo);
      this.videoSamplesTicks += this.previousVideo.duration;
    }
    this.previousVideo = sample;
    if (this.videoSamplesTicks >= this.nextFragmentTicks) {
      this.flush();
    }
  }

  handleAudio({ pts, frames, config }) {
    if (!this.started) {
      return;
    }
    const frameTicks = (AAC_FRAME_SAMPLES * MPEG_TS_CLOCK) / config.sampleRate;
    if (!this.audioConfig) {
      this.audioConfig = config;
      this.info.audio = {
        codec: `mp4a.40.${config.objectType}`,
        sampleRate: config.sampleRate,
        channels: config.channels
      };
      this.onInit?.("audio", buildAudioInit(config), this.info.audio);
    }
    const earliest = Math.max(this.startPts, this.origin);
    frames.forEach((data, index) => {
      const time = pts + index * frameTicks;
      if (time + frameTicks / 2 < earliest) {
        return;
      }
      let run = this.audioRuns[this.audioRuns.length - 1];
      if (!run || Math.abs(time - (run.start + run.frames.length * frameTicks)) > frameTicks) {
        run = { start: time, frames: [] };
        this.audioRuns.push(run);
      }
      run.frames.push({ duration: AAC_FRAME_SAMPLES, data });
    });
  }

  flush() {
    if (this.videoSamples.length) {
      const base = Math.max(0, this.videoSamples[0].dts - this.origin);
      const bytes = buildFragment(this.videoSequence, base, this.videoSamples, true);
      const end = (base + this.videoSamplesTicks) / MPEG_TS_CLOCK;
      this.videoSequence += 1;
      this.videoSamples = [];
      this.videoSamplesTicks = 0;
      this.nextFragmentTicks = this.fragmentTicks;
      this.onFragment?.("video", bytes, base / MPEG_TS_CLOCK, end);
    }
    if (this.audioConfig) {
      const rate = this.audioConfig.sampleRate;
      for (const run of this.audioRuns) {
        const base = Math.max(0, Math.round(((run.start - this.origin) * rate) / MPEG_TS_CLOCK));
        const bytes = buildFragment(this.audioSequence, base, run.frames, false);
        this.audioSequence += 1;
        this.onFragment?.(
          "audio",
          bytes,
          base / rate,
          (base + run.frames.length * AAC_FRAME_SAMPLES) / rate
        );
      }
      this.audioRuns = [];
    }
  }
}
