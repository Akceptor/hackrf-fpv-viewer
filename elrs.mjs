// ExpressLRS LoRa CSS demodulator and OTA sync packet parser. Receive only.

// syncIndex is freq_count / 2, as in the firmware's FHSSrandomiseFHSSsequence.
export const ELRS_DOMAINS = {
  ISM2G4: { name: '2.4 GHz (ISM2G4)', minMhz: 2400.4, maxMhz: 2479.4, channels: 80, syncMhz: 2440.4, syncIndex: 40 },
  EU868: { name: '868 MHz (EU868)', minMhz: 863.275, maxMhz: 869.575, channels: 13, syncMhz: 866.425, syncIndex: 6 },
  FCC915: { name: '915 MHz (FCC915)', minMhz: 903.5, maxMhz: 926.9, channels: 40, syncMhz: 915.5, syncIndex: 20 },
  AU915: { name: '915 MHz (AU915)', minMhz: 915.5, maxMhz: 926.9, channels: 20, syncMhz: 921.5, syncIndex: 10 },
};

const OVERSAMPLE = 4;
export const ELRS_SAMPLE_RATE = 500_000 * OVERSAMPLE;

// 8-byte (4-channel) LoRa rates only. cr is the number of parity bits per nibble.
// rfRateEnum values are expresslrs_RFrates_e (include/common.h); 10 is D50,
// which shares the 200 Hz modulation.
const SUB_GHZ_RATES = [
  { hz: 250, sf: 5, cr: 4, preamble: 8, rfRateEnum: [7] },
  { hz: 200, sf: 6, cr: 3, preamble: 8, rfRateEnum: [5, 10] },
  { hz: 100, sf: 7, cr: 3, preamble: 8, rfRateEnum: [2] },
  { hz: 50, sf: 8, cr: 3, preamble: 10, rfRateEnum: [1] },
  { hz: 25, sf: 9, cr: 3, preamble: 10, rfRateEnum: [0] },
];
const ISM_RATES = [
  { hz: 500, sf: 5, cr: 2, preamble: 12, rfRateEnum: [29] },
  { hz: 250, sf: 6, cr: 4, preamble: 14, rfRateEnum: [27] },
  { hz: 150, sf: 7, cr: 4, preamble: 12, rfRateEnum: [24] },
  { hz: 50, sf: 8, cr: 4, preamble: 12, rfRateEnum: [21] },
];

export const ELRS_RATES = Object.fromEntries([
  ...ISM_RATES.map(r => [`2g4-${r.hz}`, {
    ...r, label: `2.4 GHz · ${r.hz} Hz (SF${r.sf} BW812.5, framing only)`, domain: 'ISM2G4', bw: 812500, li: true,
  }]),
  ...[['eu868', 'EU868', '868 MHz'], ['fcc915', 'FCC915', '915 MHz FCC'], ['au915', 'AU915', '915 MHz AU']]
    .flatMap(([prefix, domain, name]) => SUB_GHZ_RATES.map(r => [`${prefix}-${r.hz}`, {
      ...r, label: `${name} · ${r.hz} Hz (SF${r.sf} BW500)`, domain, bw: 500000, li: false,
    }])),
].map(([key, rate]) => [key, { ...rate, sampleRate: rate.bw * OVERSAMPLE, basebandHz: 1_750_000 }]));

export const ELRS_TEMPLATES = {
  ISM2G4: { label: '2.4 GHz', defaultRate: '2g4-150' },
  EU868: { label: '868 MHz EU', defaultRate: 'eu868-100' },
  FCC915: { label: '915 MHz FCC', defaultRate: 'fcc915-100' },
  AU915: { label: '915 MHz AU', defaultRate: 'au915-100' },
};

const PACKET_TYPE_SYNC = 0b10;
const ELRS_CRC14_POLY = 0x2E57;
const OTA_VERSIONS = [4, 3];
const PACKET_BYTES = 8;

export function domainChannelMhz(domainKey, channelIndex) {
  const d = ELRS_DOMAINS[domainKey];
  if (!d) throw new Error(`Unknown domain: ${domainKey}`);
  const spread = (d.maxMhz - d.minMhz) / (d.channels - 1);
  return +(d.minMhz + channelIndex * spread).toFixed(3);
}

export function crc14(bytes, len, init) {
  let crc = init & 0x3FFF;
  for (let i = 0; i < len; i++) {
    crc ^= bytes[i] << 6;
    for (let b = 0; b < 8; b++) {
      if (crc & 0x2000) crc = ((crc << 1) ^ ELRS_CRC14_POLY) & 0x3FFF;
      else crc = (crc << 1) & 0x3FFF;
    }
  }
  return crc;
}

// The one init value for which crc14(bytes, len, init) === crc. The polynomial
// is odd, so every shift step can be undone.
function crc14Init(bytes, len, crc) {
  for (let i = len - 1; i >= 0; i--) {
    for (let b = 0; b < 8; b++) {
      crc = crc & 1 ? ((crc ^ ELRS_CRC14_POLY) >> 1) | 0x2000 : crc >> 1;
    }
    crc ^= bytes[i] << 6;
  }
  return crc;
}

// ctx: { domain, rfRateEnum (number or list), inverted }, all optional.
// The CRC is seeded from the true UID, so there is no independent check of a
// packet: every constraint below is needed to keep noise from becoming a UID.
export function parseSyncPacket(bytes, ctx = {}) {
  if (bytes.length < PACKET_BYTES) return null;
  if ((bytes[0] & 0x03) !== PACKET_TYPE_SYNC || bytes[4] & 0x80) return null;
  const [, fhssIndex, nonce, rfRateEnum, flags, uid4, uid5Packet] = bytes;
  if (ctx.rfRateEnum !== undefined && ![ctx.rfRateEnum].flat().includes(rfRateEnum)) return null;
  if (ctx.domain !== undefined) {
    const { channels } = ELRS_DOMAINS[ctx.domain];
    if (fhssIndex % channels || fhssIndex >= Math.floor(256 / channels) * channels) return null;
  }

  const masked = Uint8Array.from(bytes.subarray(0, 7));
  masked[0] = PACKET_TYPE_SYNC;
  const init = crc14Init(masked, 7, ((bytes[0] >> 2) << 8) | bytes[7]);
  for (const otaVersion of OTA_VERSIONS) {
    const uid = (init ^ (otaVersion << 8)) & 0x3FFF;
    const uid5 = uid & 0xFF;
    const modelMatchMask = uid5 ^ uid5Packet;
    if (uid >> 8 !== (uid4 & 0x3F) || modelMatchMask & 0xC0) continue;
    // Only the 2.4 GHz drivers honour InvertIQ: SX127x never sets it and the
    // LR1121 forces standard IQ below 1 GHz, whatever UID[5] is.
    if (ctx.inverted !== undefined && (ctx.domain ?? 'ISM2G4') === 'ISM2G4' && ctx.inverted !== !!(uid5 & 1)) return null;
    return {
      otaVersion,
      fhssIndex,
      nonce,
      rfRateEnum,
      switchEncMode: flags & 0x01,
      tlmRatio: (flags >> 1) & 0x07,
      geminiMode: (flags >> 4) & 0x01,
      otaProtocol: (flags >> 5) & 0x03,
      uid4,
      uid5,
      uid5Packet,
      modelMatchMask,
      modelId: modelMatchMask ? ~modelMatchMask & 0x3F : null,
    };
  }
  return null;
}

export function buildSyncPacketBytes({ uid4, uid5, fhssIndex, nonce, rfRateEnum = 2, otaVersion = 4, modelId = null }) {
  const bytes = new Uint8Array(PACKET_BYTES);
  bytes[0] = PACKET_TYPE_SYNC;
  bytes[1] = fhssIndex;
  bytes[2] = nonce;
  bytes[3] = rfRateEnum;
  bytes[5] = uid4;
  bytes[6] = uid5 ^ (modelId === null ? 0 : ~modelId & 0x3F);
  const crc = crc14(bytes, 7, ((uid4 << 8) | uid5) ^ (otaVersion << 8));
  bytes[0] |= (crc >> 8) << 2;
  bytes[7] = crc;
  return bytes;
}

// --- LoRa coding ---

const WHITENING = (() => {
  const out = new Uint8Array(64);
  for (let i = 0, s = 0xff; i < out.length; i++) {
    out[i] = s;
    s = ((s << 1) | (((s >> 7) ^ (s >> 5) ^ (s >> 4) ^ (s >> 3)) & 1)) & 0xff;
  }
  return out;
})();

function parityBits(d) {
  const d0 = d & 1;
  const d1 = (d >> 1) & 1;
  const d2 = (d >> 2) & 1;
  const d3 = (d >> 3) & 1;
  return [d0 ^ d1 ^ d2, d1 ^ d2 ^ d3, d0 ^ d1 ^ d3, d0 ^ d2 ^ d3];
}

// Codeword bit i is the i-th bit on air: d0..d3, then parity.
function hammingEncode(data, cr) {
  const p = parityBits(data);
  if (cr === 1) return data | (((data ^ (data >> 1) ^ (data >> 2) ^ (data >> 3)) & 1) << 4);
  return data | (p.slice(0, cr).reduce((acc, bit, i) => acc | (bit << i), 0) << 4);
}

function hammingDecode(word, cr) {
  let data = word & 0x0F;
  if (cr < 3) return data;
  const p = parityBits(data);
  const syndrome = (((word >> 4) & 1) ^ p[0]) | ((((word >> 5) & 1) ^ p[1]) << 1) | ((((word >> 6) & 1) ^ p[2]) << 2);
  data ^= { 5: 1, 7: 2, 3: 4, 6: 8 }[syndrome] ?? 0;
  return data;
}

// The first block is 8 symbols at CR 4/8 and usually carries SF-2 codewords;
// SX126x-style SF5/SF6 radios may use SF (fullFirst).
function payloadSymbolCount(sf, cr, bytes, fullFirst = false) {
  const first = fullFirst ? sf : sf - 2;
  return 8 + Math.ceil(Math.max(0, bytes * 2 - first) / sf) * (cr + 4);
}

export function liSymbolCount(sf, cr, bytes = PACKET_BYTES) {
  const coded = bytes * 2 * (cr + 4);
  return sf >= 7 ? 8 + Math.ceil((coded - 8 * (sf - 2)) / sf) : Math.ceil(coded / sf);
}

// Payload symbol values (cyclic shift of the upchirp, 0..2^sf-1).
export function encodeLoraSymbols(payload, { sf, cr = 3, fullFirst = false }) {
  const n = 1 << sf;
  const nibbles = [];
  payload.forEach((byte, i) => {
    const white = byte ^ WHITENING[i];
    nibbles.push(white & 0x0F, white >> 4);
  });
  const symbols = [];
  for (let at = 0, first = true; first || at < nibbles.length; first = false) {
    const sfApp = first && !fullFirst ? sf - 2 : sf;
    const blockCr = first ? 4 : cr;
    const words = Array.from({ length: sfApp }, (_, i) => hammingEncode(nibbles[at + i] ?? 0, blockCr));
    at += sfApp;
    for (let i = 0; i < blockCr + 4; i++) {
      let value = 0;
      let parity = 0;
      for (let j = 0; j < sfApp; j++) {
        const bit = (words[(((i - j - 1) % sfApp) + sfApp) % sfApp] >> i) & 1;
        value = (value << 1) | bit;
        parity ^= bit;
      }
      if (sfApp < sf) value = ((value << 1) | parity) << 1;
      for (let shift = 1; shift < sf; shift <<= 1) value ^= value >> shift;
      symbols.push((value + 1) % n);
    }
  }
  return symbols;
}

// bins: fractional dechirp peak per payload symbol. residual: timing/CFO error
// left after correction, tracked to follow sample clock drift.
function decodeSymbols(bins, { sf, cr, fullFirst, residual }) {
  const n = 1 << sf;
  const total = payloadSymbolCount(sf, cr, PACKET_BYTES, fullFirst);
  const nibbles = [];
  for (let at = 0, first = true; at < total; first = false) {
    const sfApp = first && !fullFirst ? sf - 2 : sf;
    const blockCr = first ? 4 : cr;
    const step = 1 << (sf - sfApp);
    const words = new Array(sfApp).fill(0);
    for (let i = 0; i < blockCr + 4; i++, at++) {
      const shifted = bins[at] - residual - 1;
      let value = Math.round(shifted / step);
      let error = shifted - value * step;
      error -= n * Math.round(error / n);
      if (Math.abs(error) < 1) residual += 0.25 * error;
      value = ((value % (n / step)) + n / step) % (n / step);
      const gray = value ^ (value >> 1);
      for (let j = 0; j < sfApp; j++) {
        const bit = (gray >> (sfApp - 1 - j)) & 1;
        words[(((i - j - 1) % sfApp) + sfApp) % sfApp] |= bit << i;
      }
    }
    for (const word of words) nibbles.push(hammingDecode(word, blockCr));
  }
  return Uint8Array.from({ length: PACKET_BYTES }, (_, i) => (nibbles[2 * i] | (nibbles[2 * i + 1] << 4)) ^ WHITENING[i]);
}

// --- Synthesizer (test and demo input only; nothing here reaches a radio) ---

export function synthesizeLoraIQ(payload, {
  sf, bw, cr = 3, preamble = 8, sampleRate = bw * OVERSAMPLE, snrDb = 30, amplitude = 80,
  inverted = false, cfoHz = 0, extras = false, fullFirst = false, symbols = null, tail = 4,
}) {
  const n = 1 << sf;
  const symbolSamples = Math.round((n * sampleRate) / bw);
  const body = symbols ?? encodeLoraSymbols(payload, { sf, cr, fullFirst });
  const chirps = [
    ...Array(preamble).fill([0]), [8], [16],
    [0, true], [0, true], [0, true, 0.25],
    ...Array(extras ? 2 : 0).fill([0]),
    ...body.map(value => [value]),
  ];
  const length = chirps.reduce((sum, c) => sum + Math.round((c[2] ?? 1) * symbolSamples), 0) + tail * symbolSamples;
  const iq = new Int8Array(length * 2);
  // Per-component sigma for the requested SNR over the whole sample bandwidth.
  const sigma = amplitude / Math.sqrt(2 * 10 ** (snrDb / 10));
  const clamp = v => Math.max(-127, Math.min(127, Math.round(v)));
  let at = 0;
  const write = (re, im) => {
    const cfo = (2 * Math.PI * cfoHz * at) / sampleRate;
    if (inverted) im = -im;
    const radius = sigma * Math.sqrt(-2 * Math.log(1 - Math.random()));
    const angle = 2 * Math.PI * Math.random();
    iq[2 * at] = clamp(re * Math.cos(cfo) - im * Math.sin(cfo) + radius * Math.cos(angle));
    iq[2 * at + 1] = clamp(re * Math.sin(cfo) + im * Math.cos(cfo) + radius * Math.sin(angle));
    at++;
  };
  for (const [value, down = false, part = 1] of chirps) {
    for (let k = 0, count = Math.round(part * symbolSamples); k < count; k++) {
      const t = (k * n) / symbolSamples;
      let phase = t * t / 2 + (value - n / 2) * t;
      if (t >= n - value) phase -= n * (t - (n - value));
      phase *= (down ? -2 : 2) * Math.PI / n;
      write(amplitude * Math.cos(phase), amplitude * Math.sin(phase));
    }
  }
  while (at < length) write(0, 0);
  return iq;
}

// --- Demodulator ---

const fftTables = new Map();

// Radix-2; twiddles are stored per stage so the inner loop walks memory in order.
function fft(re, im) {
  const n = re.length;
  let table = fftTables.get(n);
  if (!table) {
    const reverse = new Uint32Array(n);
    for (let i = 1; i < n; i++) reverse[i] = (reverse[i >> 1] >> 1) | (i & 1 ? n >> 1 : 0);
    const cos = new Float64Array(n);
    const sin = new Float64Array(n);
    for (let half = 1; half < n; half <<= 1) {
      for (let j = 0; j < half; j++) {
        cos[half + j] = Math.cos((Math.PI * j) / half);
        sin[half + j] = -Math.sin((Math.PI * j) / half);
      }
    }
    fftTables.set(n, table = { reverse, cos, sin });
  }
  const { reverse, cos, sin } = table;
  for (let i = 1; i < n; i++) {
    const j = reverse[i];
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let a = 0; a < n; a += 4) {
    const r0 = re[a] + re[a + 1];
    const i0 = im[a] + im[a + 1];
    const r1 = re[a] - re[a + 1];
    const i1 = im[a] - im[a + 1];
    const r2 = re[a + 2] + re[a + 3];
    const i2 = im[a + 2] + im[a + 3];
    const r3 = re[a + 2] - re[a + 3];
    const i3 = im[a + 2] - im[a + 3];
    re[a] = r0 + r2; im[a] = i0 + i2;
    re[a + 2] = r0 - r2; im[a + 2] = i0 - i2;
    re[a + 1] = r1 + i3; im[a + 1] = i1 - r3;
    re[a + 3] = r1 - i3; im[a + 3] = i1 + r3;
  }
  for (let half = 4; half < n; half <<= 1) {
    for (let base = 0; base < n; base += 2 * half) {
      for (let j = 0; j < half; j++) {
        const a = base + j;
        const b = a + half;
        const wr = cos[half + j];
        const wi = sin[half + j];
        const vr = re[b] * wr - im[b] * wi;
        const vi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - vr;
        im[b] = im[a] - vi;
        re[a] += vr;
        im[a] += vi;
      }
    }
  }
}

const RING = 1 << 18;
const PIECE = 1 << 13;
// Peak-to-mean power of a dechirped window that counts as a chirp.
const MIN_QUALITY = 6;
const PREAMBLE_RUN = 5;
const MAX_PREAMBLE_SCAN = 24;

export class LoraDemodulator {
  // ctx is passed to parseSyncPacket. li rates report frames and never decode.
  // onPacket(sync, bytes, info) fires for accepted sync packets only;
  // onFrame(info) fires for every frame found.
  constructor({ bw = 500000, sf = 7, cr = 3, sampleRate = bw * OVERSAMPLE, li = false, ctx = {}, onPacket, onFrame }) {
    if (sampleRate !== bw * OVERSAMPLE) throw new Error(`Sample rate must be ${bw * OVERSAMPLE} for BW ${bw}.`);
    Object.assign(this, { bw, sf, cr, sampleRate, li, ctx, onPacket, onFrame });
    this.n = 1 << sf;
    this.m = this.n * OVERSAMPLE;
    this.ringRe = new Float32Array(RING);
    this.ringIm = new Float32Array(RING);
    this.count = 0;
    this.carry = null;
    // Base upchirp; dechirping multiplies by its conjugate (or by itself to
    // find downchirps).
    this.chirpRe = new Float64Array(this.m);
    this.chirpIm = new Float64Array(this.m);
    for (let k = 0; k < this.m; k++) {
      const t = k / OVERSAMPLE;
      const phase = (2 * Math.PI * (t * t / 2 - (this.n / 2) * t)) / this.n;
      this.chirpRe[k] = Math.cos(phase);
      this.chirpIm[k] = Math.sin(phase);
    }
    this.re = new Float64Array(this.m);
    this.im = new Float64Array(this.m);
    this.folded = new Float64Array(this.n);
    this.spectrum = new Array(64).fill(-90);
    this.metrics = {
      power: -100, packets: 0, crcOk: 0, chirps: 0, frames: 0, inverted: 0,
      syncMismatch: 0, lastSyncSymbols: null, spectrum: this.spectrum,
    };
    this.detectors = [false, true].map(inverted => {
      const run = this.detect(inverted);
      return { run, need: run.next().value };
    });
  }

  push(iqBytes) {
    let bytes = new Int8Array(iqBytes.buffer, iqBytes.byteOffset, iqBytes.byteLength);
    if (this.carry !== null && bytes.length) {
      const joined = new Int8Array(bytes.length + 1);
      joined[0] = this.carry;
      joined.set(bytes, 1);
      bytes = joined;
      this.carry = null;
    }
    if (bytes.length & 1) this.carry = bytes[bytes.length - 1];
    const pairs = bytes.length >> 1;
    let power = 0;
    for (let from = 0; from < pairs; from += PIECE) {
      for (let i = from, end = Math.min(pairs, from + PIECE); i < end; i++) {
        const re = bytes[2 * i] / 128;
        const im = bytes[2 * i + 1] / 128;
        this.ringRe[this.count & (RING - 1)] = re;
        this.ringIm[this.count & (RING - 1)] = im;
        this.count++;
        power += re * re + im * im;
      }
      for (const detector of this.detectors) {
        while (detector.need <= this.count) detector.need = detector.run.next().value;
      }
    }
    if (pairs) {
      this.metrics.power = +(10 * Math.log10(Math.max(power / pairs, 1e-10))).toFixed(1);
      this.updateSpectrum(bytes, pairs);
    }
  }

  // Feeds enough silence to finish a frame that ends at the end of a recording.
  flush() {
    this.push(new Int8Array(2 * 48 * this.m));
  }

  updateSpectrum(bytes, pairs) {
    if (pairs < 64) return;
    const re = new Float64Array(64);
    const im = new Float64Array(64);
    for (let k = 0; k < 64; k++) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * k) / 63));
      re[k] = (bytes[2 * k] / 128) * w;
      im[k] = (bytes[2 * k + 1] / 128) * w;
    }
    fft(re, im);
    for (let k = 0; k < 64; k++) {
      const at = (k + 32) & 63;
      const db = Math.max(-95, Math.min(0, 20 * Math.log10(Math.max(Math.hypot(re[at], im[at]) / 32, 1e-5))));
      this.spectrum[k] = +(this.spectrum[k] * 0.4 + db * 0.6).toFixed(1);
    }
  }

  // Dechirps the window at `start` after removing `cfo` bins of offset.
  // `late` (chips) marks an aligned window and says how far it starts past the
  // symbol boundary. Returns the fractional peak bin (0..n) and the peak-to-mean power ratio.
  measure(start, inverted, cfo = 0, down = false, late = null) {
    const { re, im, folded, m, n, chirpRe, chirpIm, ringRe, ringIm } = this;
    const sign = inverted ? -1 : 1;
    let meanRe = 0;
    let meanIm = 0;
    if (start >= 0 && start + m <= this.count) {
      for (let k = 0; k < m; k++) {
        const at = (start + k) & (RING - 1);
        meanRe += re[k] = ringRe[at];
        meanIm += im[k] = sign * ringIm[at];
      }
    } else {
      for (let k = 0; k < m; k++) {
        const at = start + k;
        const live = at >= 0 && at < this.count;
        meanRe += re[k] = live ? ringRe[at & (RING - 1)] : 0;
        meanIm += im[k] = live ? sign * ringIm[at & (RING - 1)] : 0;
      }
    }
    meanRe /= m;
    meanIm /= m;
    const conj = down ? 1 : -1;
    if (!cfo) {
      for (let k = 0; k < m; k++) {
        const wr = chirpRe[k];
        const wi = conj * chirpIm[k];
        const xr = re[k] - meanRe;
        const xi = im[k] - meanIm;
        re[k] = xr * wr - xi * wi;
        im[k] = xr * wi + xi * wr;
      }
    } else {
      const turn = (-2 * Math.PI * cfo) / m;
      const stepRe = Math.cos(turn);
      const stepIm = Math.sin(turn);
      let rotRe = 1;
      let rotIm = 0;
      for (let k = 0; k < m; k++) {
        const cr = chirpRe[k];
        const ci = conj * chirpIm[k];
        const wr = rotRe * cr - rotIm * ci;
        const wi = rotRe * ci + rotIm * cr;
        const xr = re[k] - meanRe;
        const xi = im[k] - meanIm;
        re[k] = xr * wr - xi * wi;
        im[k] = xr * wi + xi * wr;
        const next = rotRe * stepRe - rotIm * stepIm;
        rotIm = rotRe * stepIm + rotIm * stepRe;
        rotRe = next;
      }
    }
    fft(re, im);
    // With oversampling a cyclically shifted chirp dechirps to two tones, n
    // chip-bins apart: before and after its frequency wraps. In an aligned
    // window they must be added as complex values (their phases differ by
    // 2*pi*late): adding powers widens the peak, which wrecks the fractional
    // bin estimate.
    const cosine = Math.cos(2 * Math.PI * late);
    const sine = Math.sin(2 * Math.PI * late);
    let best = 0;
    let total = 0;
    for (let k = 0; k < n; k++) {
      const alias = m - n + k;
      folded[k] = late !== null
        ? (re[k] + cosine * re[alias] - sine * im[alias]) ** 2 + (im[k] + cosine * im[alias] + sine * re[alias]) ** 2
        : re[k] * re[k] + im[k] * im[k] + re[alias] * re[alias] + im[alias] * im[alias];
      total += folded[k];
      if (folded[k] > folded[best]) best = k;
    }
    const peak = Math.sqrt(folded[best]);
    const left = Math.sqrt(folded[(best + n - 1) % n]);
    const right = Math.sqrt(folded[(best + 1) % n]);
    const fraction = !peak ? 0 : right > left ? right / (peak + right) : -left / (peak + left);
    return { bin: (best + fraction + n) % n, quality: total > 0 ? (folded[best] * n) / total : 0 };
  }

  // Signed circular distance in bins.
  wrap(x) {
    return x - this.n * Math.round(x / this.n);
  }

  // One per IQ polarity. Yields the sample count it needs before resuming.
  *detect(inverted) {
    const { m, n } = this;
    let pos = 0;
    let run = 0;
    let last = 0;
    for (;;) {
      yield pos + m;
      const { bin, quality } = this.measure(pos, inverted);
      const strong = quality >= MIN_QUALITY;
      if (strong) this.metrics.chirps++;
      run = strong ? (run && Math.abs(this.wrap(bin - last)) <= 1.5 ? run + 1 : 1) : 0;
      last = bin;
      pos += m;
      if (run < PREAMBLE_RUN) continue;
      run = 0;
      pos = yield* this.acquire(pos - m, bin, inverted);
    }
  }

  // `at` is a window inside a preamble whose peak is `bin`. Returns where the
  // search resumes, always past `at`.
  *acquire(at, bin, inverted) {
    const { m, n, sf } = this;
    // Shifting by the peak bin leaves a grid that is off by the CFO only.
    const grid = at - Math.round(bin * OVERSAMPLE);
    let found = 0;
    let weak = 0;
    for (let j = 1; j <= MAX_PREAMBLE_SCAN && !found && weak < 3; j++) {
      yield grid + (j + 1) * m;
      const up = this.measure(grid + j * m, inverted);
      const down = this.measure(grid + j * m, inverted, 0, true);
      if (down.quality >= MIN_QUALITY && down.quality > up.quality) found = j;
      weak = Math.max(up.quality, down.quality) < MIN_QUALITY ? weak + 1 : 0;
    }
    if (!found) return at + m;

    yield grid + (found + 2) * m;
    let downAt = grid + found * m;
    let down = this.measure(downAt, inverted, 0, true);
    const later = this.measure(downAt + m, inverted, 0, true);
    if (later.quality > down.quality) {
      down = later;
      downAt += m;
    }
    let sum = 0;
    let used = 0;
    for (let back = 6; back >= 3; back--) {
      const up = this.measure(grid + (found - back) * m, inverted);
      if (up.quality < MIN_QUALITY || Math.abs(this.wrap(up.bin)) > 2) continue;
      sum += this.wrap(up.bin);
      used++;
    }
    const resume = downAt + m;
    if (!used) return resume;
    // Upchirps read timing + CFO, downchirps read CFO - timing.
    const upBin = sum / used;
    const cfo = this.wrap(upBin + down.bin) / 2;
    const boundary = downAt - Math.round((upBin - cfo) * OVERSAMPLE);

    // Upchirp residual and downchirp bin at one position, after the first pass.
    const residualAt = (start, offset, late = 0) => [5, 4, 3]
      .reduce((sum, back) => sum + this.wrap(this.measure(start - back * m, inverted, offset, false, late).bin) / 3, 0);
    let sfd = null;
    let observed = null;
    for (const candidate of [boundary, boundary - m, boundary + m]) {
      yield candidate + m;
      const residual = residualAt(candidate, cfo);
      const first = this.wrap(this.measure(candidate - 2 * m, inverted, cfo, false, 0).bin - residual);
      const second = this.wrap(this.measure(candidate - m, inverted, cfo, false, 0).bin - residual);
      if (candidate === boundary) observed = [Math.round(first), Math.round(second)];
      if (Math.abs(residual) < 1.5 && Math.abs(this.wrap(first - 8)) <= 1.5 && Math.abs(this.wrap(second - 16)) <= 1.5) {
        sfd = { at: candidate, residual };
        break;
      }
    }
    if (!sfd) {
      this.metrics.syncMismatch++;
      this.metrics.lastSyncSymbols = observed;
      return resume;
    }

    // The first estimate can be a few samples out, enough to cost symbols.
    // Separate what is left into timing and CFO and correct both.
    const downBin = this.wrap(this.measure(sfd.at, inverted, cfo, true, 0).bin);
    const lateness = (sfd.residual - downBin) / 2;
    const move = Math.abs(lateness) < 1 ? Math.round(lateness * OVERSAMPLE) : 0;
    const late = Math.abs(lateness) < 1 ? lateness - move / OVERSAMPLE : 0;
    const fine = Math.abs(lateness) < 1 ? cfo + (sfd.residual + downBin) / 2 : cfo;
    const residual = residualAt(sfd.at - move, fine, late);

    // Older radios start the payload after 2.25 downchirps; SX1280/LR1121 add
    // two upchirps first at SF5 and SF6.
    const variants = this.li
      ? [{ skip: sf <= 6 ? 2 : 0, count: liSymbolCount(sf, this.cr) }]
      : (sf <= 6 ? [[0, false], [2, false], [0, true], [2, true]] : [[0, false]])
        .map(([skip, fullFirst]) => ({ skip, fullFirst, count: payloadSymbolCount(sf, this.cr, PACKET_BYTES, fullFirst) }));
    const start = sfd.at - move + Math.round(2.25 * m);
    const bins = [];
    const needed = Math.max(...variants.map(v => v.skip + v.count));
    for (let i = 0; i < needed; i++) {
      yield start + (i + 1) * m;
      bins.push(this.measure(start + i * m, inverted, fine, false, late).bin);
    }

    let chosen = variants[0];
    let bytes = null;
    let sync = null;
    if (!this.li) {
      for (const variant of variants) {
        const decoded = decodeSymbols(bins.slice(variant.skip), {
          sf, cr: this.cr, fullFirst: variant.fullFirst, residual,
        });
        const parsed = parseSyncPacket(decoded, this.ctx);
        bytes ??= decoded;
        if (parsed) {
          [chosen, bytes, sync] = [variant, decoded, parsed];
          break;
        }
      }
    }
    const info = {
      sf,
      inverted,
      cfoHz: Math.round(((inverted ? -fine : fine) * this.bw) / n),
      sample: start + chosen.skip * m,
      bins: bins.slice(chosen.skip, chosen.skip + chosen.count)
        .map(b => ((Math.round(b - residual) % n) + n) % n),
      bytes,
      sync,
    };
    this.metrics.frames++;
    if (inverted) this.metrics.inverted++;
    if (!this.li) this.metrics.packets++;
    this.onFrame?.(info);
    if (sync) {
      this.metrics.crcOk++;
      this.onPacket?.(sync, bytes, info);
    }
    // Without a valid packet the frame length is unknown: assume the shortest.
    const length = sync || this.li ? chosen.skip + chosen.count : Math.min(...variants.map(v => v.skip + v.count));
    return Math.max(resume, start + length * m);
  }
}

// --- Accumulated result ---

const identity = s => `${s.uid4}:${s.uid5}:${s.otaVersion}`;

export class ElrsUidSolver {
  constructor(domainKey = 'ISM2G4') {
    this.domainKey = domainKey;
    this.reset();
  }

  reset(domainKey = this.domainKey) {
    this.domainKey = domainKey;
    this.current = null;
    this.pending = null;
    this.syncPackets = [];
    this.liFrames = 0;
    this.liInverted = 0;
  }

  // One packet is weak evidence, so a different UID replaces the shown one only
  // after two packets agree on it.
  addSyncPacket(sync, { inverted = false } = {}) {
    this.syncPackets.unshift({ ...sync, inverted, time: new Date().toISOString() });
    if (this.syncPackets.length > 25) this.syncPackets.pop();
    const seen = { ...sync, inverted, count: 1 };
    if (!this.current) this.current = seen;
    else if (identity(this.current) === identity(sync)) {
      this.current = { ...seen, count: this.current.count + 1 };
      this.pending = null;
    } else if (this.pending && identity(this.pending) === identity(sync)) {
      this.current = { ...seen, count: 2 };
      this.pending = null;
    } else this.pending = seen;
  }

  addLiFrame({ inverted }) {
    this.liFrames++;
    if (inverted) this.liInverted++;
  }

  summary() {
    const c = this.current;
    const hex = n => n.toString(16).padStart(2, '0');
    const normal = this.liFrames - this.liInverted;
    return {
      domain: this.domainKey,
      uid4: c?.uid4 ?? null,
      uid5: c?.uid5 ?? null,
      uidDec: c ? `?, ?, ?, ?, ${c.uid4}, ${c.uid5}` : null,
      uidHex: c ? `??:??:??:??:${hex(c.uid4)}:${hex(c.uid5)}` : null,
      otaVersion: c?.otaVersion ?? null,
      modelId: c?.modelId ?? null,
      inverted: c?.inverted ?? null,
      count: c?.count ?? 0,
      confirmed: (c?.count ?? 0) >= 2,
      liFrames: this.liFrames,
      uid5Parity: this.liFrames >= 3 && this.liInverted !== normal ? (this.liInverted > normal ? 'odd' : 'even') : null,
      syncPackets: this.syncPackets,
    };
  }
}
