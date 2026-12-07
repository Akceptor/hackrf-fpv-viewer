// ExpressLRS LoRa CSS demodulator, OTA sync packet parser, and UID[2..5] FHSS solver.

export const ELRS_DOMAINS = {
  ISM2G4: { name: '2.4 GHz (ISM2G4)', minMhz: 2400.4, maxMhz: 2479.4, channels: 80, syncMhz: 2440.0, syncIndex: 40 },
  EU868: { name: '868 MHz (EU868)', minMhz: 863.275, maxMhz: 869.575, channels: 13, syncMhz: 868.0, syncIndex: 6 },
  FCC915: { name: '915 MHz (FCC915)', minMhz: 903.5, maxMhz: 926.9, channels: 40, syncMhz: 915.0, syncIndex: 20 },
  AU915: { name: '915 MHz (AU915)', minMhz: 915.5, maxMhz: 926.9, channels: 20, syncMhz: 921.0, syncIndex: 10 },
};

export const ELRS_SAMPLE_RATE = 2_000_000;

export const ELRS_RATES = {
  '2g4-50': { label: '2.4 GHz · 50 Hz (SF7 BW812.5)', domain: 'ISM2G4', bw: 812500, sf: 7, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  '2g4-150': { label: '2.4 GHz · 150 Hz (SF6 BW812.5)', domain: 'ISM2G4', bw: 812500, sf: 6, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  '2g4-250': { label: '2.4 GHz · 250 Hz (SF5 BW812.5)', domain: 'ISM2G4', bw: 812500, sf: 5, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  '2g4-500': { label: '2.4 GHz · 500 Hz (SF5 BW812.5)', domain: 'ISM2G4', bw: 812500, sf: 5, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  'eu868-25': { label: '868 MHz · 25 Hz (SF9 BW250)', domain: 'EU868', bw: 250000, sf: 9, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  'eu868-50': { label: '868 MHz · 50 Hz (SF8 BW500)', domain: 'EU868', bw: 500000, sf: 8, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  'eu868-100': { label: '868 MHz · 100 Hz (SF7 BW500)', domain: 'EU868', bw: 500000, sf: 7, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  'eu868-200': { label: '868 MHz · 200 Hz (SF6 BW500)', domain: 'EU868', bw: 500000, sf: 6, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  'fcc915-25': { label: '915 MHz FCC · 25 Hz (SF9 BW250)', domain: 'FCC915', bw: 250000, sf: 9, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  'fcc915-50': { label: '915 MHz FCC · 50 Hz (SF8 BW500)', domain: 'FCC915', bw: 500000, sf: 8, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  'fcc915-100': { label: '915 MHz FCC · 100 Hz (SF7 BW500)', domain: 'FCC915', bw: 500000, sf: 7, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  'fcc915-200': { label: '915 MHz FCC · 200 Hz (SF6 BW500)', domain: 'FCC915', bw: 500000, sf: 6, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
  'au915-100': { label: '915 MHz AU · 100 Hz (SF7 BW500)', domain: 'AU915', bw: 500000, sf: 7, cr: 1, sampleRate: 2_000_000, basebandHz: 1_750_000 },
};

export const ELRS_TEMPLATES = {
  ISM2G4: { label: '2.4 GHz', defaultRate: '2g4-150' },
  EU868: { label: '868 MHz EU', defaultRate: 'eu868-100' },
  FCC915: { label: '915 MHz FCC', defaultRate: 'fcc915-100' },
  AU915: { label: '915 MHz AU', defaultRate: 'au915-100' },
};
const FHSS_SEQUENCE_LEN = 256;
const PACKET_TYPE_SYNC = 0b10;
const ELRS_CRC14_POLY = 0x2E57;

// Standard LoRa SX127x/SX1280 payload whitening sequence (first 16 bytes)
const WHITENING = new Uint8Array([
  0xff, 0xfe, 0xfc, 0xf8, 0xf0, 0xe1, 0xc2, 0x85,
  0x0b, 0x17, 0x2f, 0x5e, 0xbc, 0x78, 0xf1, 0xe3,
]);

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

export function fhssBuildSequence(seed, freqCount, syncChannel) {
  const seq = new Uint8Array(FHSS_SEQUENCE_LEN);
  let s = seed >>> 0;
  const rng = () => {
    // Matches ElrsDual/src/lib/FHSS/random.cpp: m = 2^31, a = 214013, c = 2531011
    s = Number((BigInt(214013) * BigInt(s) + BigInt(2531011)) % BigInt(2147483648));
    return s >>> 16;
  };
  for (let i = 0; i < FHSS_SEQUENCE_LEN; i++) {
    const mod = i % freqCount;
    if (mod === 0) seq[i] = syncChannel;
    else if (mod === syncChannel) seq[i] = 0;
    else seq[i] = mod;
  }
  for (let i = 0; i < FHSS_SEQUENCE_LEN; i++) {
    if (i % freqCount !== 0) {
      const offset = Math.floor(i / freqCount) * freqCount;
      const r = (rng() % (freqCount - 1)) + 1;
      const tmp = seq[i];
      seq[i] = seq[offset + r];
      seq[offset + r] = tmp;
    }
  }
  return seq;
}

export function parseSyncPacket(bytes) {
  if (bytes.length < 8) return null;
  const type = bytes[0] & 0x03;
  if (type !== PACKET_TYPE_SYNC) return null;

  const inCrc = ((bytes[0] >> 2) << 8) | bytes[7];
  const uid4 = bytes[5];
  const uid5 = bytes[6];
  const masked = Uint8Array.from(bytes.subarray(0, 7));
  masked[0] = type; // crcHigh zeroed before CRC calculation

  let matchedVersion = null;
  for (const otaVersion of [4, 3, 2]) {
    const init = (((uid4 << 8) | uid5) ^ (otaVersion << 8)) & 0x3FFF;
    if (crc14(masked, 7, init) === inCrc) {
      matchedVersion = otaVersion;
      break;
    }
  }
  if (matchedVersion === null) return null;

  const flags = bytes[4];
  return {
    otaVersion: matchedVersion,
    fhssIndex: bytes[1],
    nonce: bytes[2],
    rfRateEnum: bytes[3],
    switchEncMode: flags & 0x01,
    tlmRatio: (flags >> 1) & 0x07,
    geminiMode: (flags >> 4) & 0x01,
    otaProtocol: (flags >> 5) & 0x03,
    uid4,
    uid5,
  };
}

export function buildSyncPacketBytes({ uid2, uid3, uid4, uid5, fhssIndex, nonce, rfRateEnum = 2, otaVersion = 4 }) {
  const bytes = new Uint8Array(8);
  bytes[0] = PACKET_TYPE_SYNC;
  bytes[1] = fhssIndex & 0xFF;
  bytes[2] = nonce & 0xFF;
  bytes[3] = rfRateEnum & 0xFF;
  bytes[4] = 0x00;
  bytes[5] = uid4 & 0xFF;
  bytes[6] = uid5 & 0xFF;
  const init = (((uid4 << 8) | uid5) ^ (otaVersion << 8)) & 0x3FFF;
  const crc = crc14(bytes, 7, init);
  bytes[0] |= ((crc >> 8) & 0x3F) << 2;
  bytes[7] = crc & 0xFF;
  void uid2;
  void uid3;
  return bytes;
}

// --- Minimal Radix-2 FFT ---
function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (sign * 2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
        const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

function makeChirp(n, down = false) {
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  const sign = down ? -1 : 1;
  for (let k = 0; k < n; k++) {
    const phase = sign * Math.PI * ((k * k) / n - k);
    re[k] = Math.cos(phase);
    im[k] = Math.sin(phase);
  }
  return { re, im };
}

function hammingDecode(nibble, rdd) {
  if (rdd === 1) return nibble & 0x0F; // 4/5 parity check only
  if (rdd === 2) return nibble & 0x0F; // 4/6
  // 4/7 and 4/8 single-bit error correction
  const d0 = nibble & 1;
  const d1 = (nibble >> 1) & 1;
  const d2 = (nibble >> 2) & 1;
  const d3 = (nibble >> 3) & 1;
  const p0 = (nibble >> 4) & 1;
  const p1 = (nibble >> 5) & 1;
  const p2 = (nibble >> 6) & 1;
  const s0 = p0 ^ d0 ^ d1 ^ d2;
  const s1 = p1 ^ d1 ^ d2 ^ d3;
  const s2 = p2 ^ d0 ^ d1 ^ d3;
  const syndrome = (s2 << 2) | (s1 << 1) | s0;
  let data = nibble & 0x0F;
  if (syndrome === 5) data ^= 1;
  else if (syndrome === 7) data ^= 2;
  else if (syndrome === 3) data ^= 4;
  else if (syndrome === 6) data ^= 8;
  return data;
}

function hammingEncode(data, rdd) {
  const d0 = data & 1;
  const d1 = (data >> 1) & 1;
  const d2 = (data >> 2) & 1;
  const d3 = (data >> 3) & 1;
  const p0 = d0 ^ d1 ^ d2;
  const p1 = d1 ^ d2 ^ d3;
  const p2 = d0 ^ d1 ^ d3;
  const p3 = d0 ^ d2 ^ d3;
  if (rdd === 1) return (data & 0x0F) | ((d0 ^ d1 ^ d2 ^ d3) << 4);
  if (rdd === 2) return (data & 0x0F) | (p0 << 4) | (p1 << 5);
  if (rdd === 3) return (data & 0x0F) | (p0 << 4) | (p1 << 5) | (p2 << 6);
  return (data & 0x0F) | (p0 << 4) | (p1 << 5) | (p2 << 6) | (p3 << 7);
}

export function encodeLoraSymbols(payload, { sf, cr = 1 }) {
  const n = 1 << sf;
  const rdd = cr;
  const cwLen = rdd + 4;
  const nibbles = [];
  for (let i = 0; i < payload.length; i++) {
    const b = payload[i] ^ WHITENING[i % WHITENING.length];
    nibbles.push(b & 0x0F, (b >> 4) & 0x0F);
  }
  const codewords = nibbles.map(nib => hammingEncode(nib, rdd));
  // Pad to multiple of sf
  while (codewords.length % sf !== 0) codewords.push(0);

  const symbols = [];
  // 8 preamble upchirps + 2 sync + 2.25 downchirps (standard LoRa SFD)
  for (let i = 0; i < 8; i++) symbols.push({ type: 'up', bin: 0 });
  symbols.push({ type: 'up', bin: (0x12 >> 4) * 8 }); // sync 1
  symbols.push({ type: 'up', bin: (0x12 & 0x0F) * 8 }); // sync 2
  symbols.push({ type: 'down', bin: 0 });
  symbols.push({ type: 'down', bin: 0 });
  symbols.push({ type: 'down', bin: 0, len: Math.max(1, n >> 2) });

  for (let blk = 0; blk < codewords.length; blk += sf) {
    const syms = new Array(cwLen).fill(0);
    for (let i = 0; i < cwLen; i++) {
      for (let j = 0; j < sf; j++) {
        const bit = (codewords[blk + j] >> i) & 1;
        syms[i] |= bit << ((j - i + sf) % sf);
      }
    }
    for (const val of syms) {
      // Semtech SX127x TX applies Gray-to-binary so RX decodes with val ^ (val >> 1)
      let bin = val;
      for (let shift = 1; shift < sf; shift <<= 1) bin ^= (bin >> shift);
      symbols.push({ type: 'up', bin: bin & (n - 1) });
    }
  }
  return symbols;
}

export function synthesizeLoraIQ(payload, { sf, bw, sampleRate = ELRS_SAMPLE_RATE, cr = 1, snrDb = 18 }) {
  const n = 1 << sf;
  const up = makeChirp(n, false);
  const down = makeChirp(n, true);
  const symbols = encodeLoraSymbols(payload, { sf, cr });
  const step = bw / sampleRate;
  const totalOut = Math.ceil(symbols.length * n / step) + Math.ceil(n / step);
  const iq = new Int8Array(totalOut * 2);
  const noiseAmp = 80 / Math.pow(10, snrDb / 20);
  const sigAmp = 80;

  let outIdx = 0;
  let frac = 0;
  let symIdx = 0;
  while (symIdx < symbols.length && outIdx < totalOut) {
    const sym = symbols[symIdx];
    const symLen = sym.len || n;
    const base = sym.type === 'down' ? down : up;
    const k = Math.floor(frac);
    const shifted = (k + sym.bin) & (n - 1);
    const n1 = (Math.random() - 0.5) * noiseAmp;
    const n2 = (Math.random() - 0.5) * noiseAmp;
    iq[outIdx * 2] = Math.max(-127, Math.min(127, Math.round(base.re[shifted] * sigAmp + n1)));
    iq[outIdx * 2 + 1] = Math.max(-127, Math.min(127, Math.round(base.im[shifted] * sigAmp + n2)));
    outIdx++;
    frac += step;
    if (frac >= symLen) {
      frac -= symLen;
      symIdx++;
    }
  }
  return iq.subarray(0, outIdx * 2);
}

export class LoraDemodulator {
  constructor({ sampleRate = ELRS_SAMPLE_RATE, bw = 812500, sf = 6, cr = 1, packetBytes = 8, onPacket }) {
    this.sampleRate = sampleRate;
    this.bw = bw;
    this.sf = sf;
    this.cr = cr;
    this.n = 1 << sf;
    this.packetBytes = packetBytes;
    this.onPacket = onPacket;
    this.downChirp = makeChirp(this.n, true);
    this.upChirp = makeChirp(this.n, false);
    this.step = bw / sampleRate;
    this.phaseAcc = 0;
    this.accRe = 0;
    this.accIm = 0;
    this.accCount = 0;
    this.dcRe = 0;
    this.dcIm = 0;

    this.chipCap = 64 * this.n;
    this.chipRe = new Float32Array(this.chipCap);
    this.chipIm = new Float32Array(this.chipCap);
    this.chipLen = 0;
    this.chipPos = 0;

    this.fftRe = new Float32Array(this.n);
    this.fftIm = new Float32Array(this.n);

    this.state = 'PREAMBLE';
    this.preambleHits = 0;
    this.sfdSearchStart = 0;
    this.lastBin = -1;
    this.fracCfo = 0;
    this.payloadBins = [];
    const nibbles = packetBytes * 2;
    this.blocks = Math.ceil(nibbles / sf);
    this.expectedSymbols = this.blocks * (cr + 4);
    this.maxSymbols = this.blocks * 8;
    this.specRe = new Float32Array(64);
    this.specIm = new Float32Array(64);
    this.spectrum = new Array(64).fill(-90);
    this.metrics = { power: -100, packets: 0, crcOk: 0, chirps: 0, spectrum: this.spectrum };
  }

  updateSpectrum(buf, pairs) {
    if (pairs < 64) return;
    for (let k = 0; k < 64; k++) {
      // Hann window across 64 IQ samples for a clean 2 MHz waterfall slice
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * k) / 63));
      this.specRe[k] = (buf[k * 2] / 128 - this.dcRe) * w;
      this.specIm[k] = (buf[k * 2 + 1] / 128 - this.dcIm) * w;
    }
    fft(this.specRe, this.specIm, false);
    for (let k = 0; k < 64; k++) {
      const shifted = (k + 32) & 63; // fftshift so DC is centered
      const mag = Math.sqrt(this.specRe[shifted] * this.specRe[shifted] + this.specIm[shifted] * this.specIm[shifted]) / 32;
      const db = Math.max(-95, Math.min(0, 20 * Math.log10(Math.max(mag, 1e-5))));
      this.spectrum[k] = +(this.spectrum[k] * 0.4 + db * 0.6).toFixed(1);
    }
  }

  pushChip(re, im) {
    if (this.chipLen >= this.chipCap) {
      this.processChips();
    }
    if (this.chipLen >= this.chipCap) {
      const keepFrom = Math.min(this.chipPos, this.sfdSearchStart || this.chipPos);
      const drop = Math.max(0, keepFrom - this.n * 4);
      if (drop > 0) {
        this.chipRe.copyWithin(0, drop, this.chipLen);
        this.chipIm.copyWithin(0, drop, this.chipLen);
        this.chipLen -= drop;
        this.chipPos = Math.max(0, this.chipPos - drop);
        this.sfdSearchStart = Math.max(0, this.sfdSearchStart - drop);
      } else {
        // Buffer full with no progress: reset safely
        this.chipLen = 0;
        this.chipPos = 0;
        this.sfdSearchStart = 0;
        this.state = 'PREAMBLE';
        this.preambleHits = 0;
        this.lastBin = -1;
      }
    }
    this.chipRe[this.chipLen] = re;
    this.chipIm[this.chipLen] = im;
    this.chipLen++;
  }

  push(iqBytes) {
    const buf = iqBytes instanceof Int8Array ? iqBytes : new Int8Array(iqBytes.buffer, iqBytes.byteOffset, iqBytes.byteLength);
    let powerSum = 0;
    const pairs = buf.length >> 1;
    this.updateSpectrum(buf, pairs);
    for (let i = 0; i < pairs; i++) {
      const rawI = buf[i * 2] / 128;
      const rawQ = buf[i * 2 + 1] / 128;
      this.dcRe += (rawI - this.dcRe) * 0.002;
      this.dcIm += (rawQ - this.dcIm) * 0.002;
      const iVal = rawI - this.dcRe;
      const qVal = rawQ - this.dcIm;
      powerSum += iVal * iVal + qVal * qVal;

      this.accRe += iVal;
      this.accIm += qVal;
      this.accCount++;
      this.phaseAcc += this.step;
      if (this.phaseAcc >= 1) {
        this.phaseAcc -= 1;
        this.pushChip(this.accRe / this.accCount, this.accIm / this.accCount);
        this.accRe = 0;
        this.accIm = 0;
        this.accCount = 0;
      }
    }
    this.processChips();
    if (pairs > 0) {
      const rms = Math.sqrt(powerSum / pairs);
      this.metrics.power = +(20 * Math.log10(Math.max(rms, 1e-5))).toFixed(1);
    }
  }

  peakBinAt(start, useUpChirp = false, fracCfo = 0) {
    const chirp = useUpChirp ? this.upChirp : this.downChirp;
    const cfoStep = fracCfo ? (-2 * Math.PI * fracCfo) / this.n : 0;
    for (let k = 0; k < this.n; k++) {
      let sr = this.chipRe[start + k];
      let si = this.chipIm[start + k];
      if (cfoStep) {
        const ang = cfoStep * k;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        const nr = sr * ca - si * sa;
        si = sr * sa + si * ca;
        sr = nr;
      }
      const cr = chirp.re[k];
      const ci = chirp.im[k];
      this.fftRe[k] = sr * cr - si * ci;
      this.fftIm[k] = sr * ci + si * cr;
    }
    fft(this.fftRe, this.fftIm, false);
    let best = 0;
    let bestMag = -1;
    let avgMag = 0;
    for (let k = 0; k < this.n; k++) {
      const mag = this.fftRe[k] * this.fftRe[k] + this.fftIm[k] * this.fftIm[k];
      avgMag += mag;
      if (mag > bestMag) {
        bestMag = mag;
        best = k;
      }
    }
    avgMag /= this.n;
    const magAt = idx => {
      const i = (idx + this.n) & (this.n - 1);
      return Math.sqrt(this.fftRe[i] * this.fftRe[i] + this.fftIm[i] * this.fftIm[i]);
    };
    const a0 = Math.sqrt(bestMag);
    const aL = magAt(best - 1);
    const aR = magAt(best + 1);
    const frac = 0.5 * (aR - aL) / Math.max(1e-9, 2 * a0 - aL - aR);
    return {
      bin: best,
      snr: bestMag / Math.max(avgMag, 1e-9),
      mag: bestMag,
      frac: Math.max(-0.5, Math.min(0.5, frac)),
    };
  }

  processChips() {
    while (true) {
      if (this.state === 'PREAMBLE') {
        if (this.chipLen - this.chipPos < this.n) return;
        const { bin, snr } = this.peakBinAt(this.chipPos, false);
        const diff = this.lastBin < 0 ? 0 : Math.min(
          Math.abs(bin - this.lastBin),
          this.n - Math.abs(bin - this.lastBin)
        );
        if (snr > 4 && (this.lastBin < 0 || diff <= 1)) {
          this.preambleHits++;
          this.metrics.chirps++;
          this.lastBin = bin;
          this.chipPos += this.n;
          continue;
        }
        if (this.preambleHits >= 4) {
          this.state = 'SFD';
          this.sfdSearchStart = Math.max(this.n, this.chipPos - this.n);
          continue;
        }
        this.preambleHits = 0;
        this.lastBin = -1;
        this.chipPos += Math.max(1, this.n >> 1);
        continue;
      }

      if (this.state === 'SFD') {
        const searchEnd = this.sfdSearchStart + 4 * this.n;
        if (this.chipLen < searchEnd + 2 * this.n) return;
        const step = Math.max(1, this.n >> 3);
        let bestT = -1;
        let bestScore = -Infinity;
        for (let t = this.sfdSearchStart; t <= searchEnd; t += step) {
          const d0 = this.peakBinAt(t, true);
          const d1 = this.peakBinAt(t + this.n, true);
          if (d0.snr > 3.5 && d1.snr > 3.5) {
            const dm = this.peakBinAt(t - this.n, true);
            const score = d0.mag + d1.mag - dm.mag;
            if (score > bestScore) {
              bestScore = score;
              bestT = t;
            }
          }
        }
        if (bestT >= 0) {
          this.fracCfo = 0;
          if (bestT >= 3 * this.n) {
            const up = this.peakBinAt(bestT - 3 * this.n, false);
            if (up.snr > 4) {
              this.lastBin = up.bin;
              this.fracCfo = up.frac;
            }
          }
          this.chipPos = bestT + Math.round(2.25 * this.n);
          this.state = 'PAYLOAD';
          this.payloadBins.length = 0;
          continue;
        }
        this.state = 'PREAMBLE';
        this.preambleHits = 0;
        this.lastBin = -1;
        this.chipPos = this.sfdSearchStart + this.n;
        continue;
      }

      if (this.state === 'PAYLOAD') {
        if (this.chipLen - this.chipPos < this.n) return;
        const { bin } = this.peakBinAt(this.chipPos, false, this.fracCfo);
        const norm = ((bin - this.lastBin) % this.n + this.n) % this.n;
        this.payloadBins.push(norm);
        this.chipPos += this.n;
        if (this.payloadBins.length === this.expectedSymbols && this.tryDecodeCr(this.cr)) {
          this.metrics.packets++;
          this.state = 'PREAMBLE';
          this.preambleHits = 0;
          this.lastBin = -1;
          continue;
        }
        if (this.payloadBins.length >= this.maxSymbols) {
          this.decodePayload();
          this.state = 'PREAMBLE';
          this.preambleHits = 0;
          this.lastBin = -1;
          continue;
        }
      }
    }
  }

  tryDecodeCr(cr) {
    const cwLen = cr + 4;
    const needed = this.blocks * cwLen;
    if (this.payloadBins.length < needed) return false;
    const nibbles = [];
    for (let b = 0; b + cwLen <= needed; b += cwLen) {
      const codewords = new Uint8Array(this.sf);
      for (let i = 0; i < cwLen; i++) {
        const bin = this.payloadBins[b + i];
        // Semtech SX127x RX Gray decode: binary-to-Gray
        const val = bin ^ (bin >> 1);
        for (let j = 0; j < this.sf; j++) {
          const bit = (val >> ((j - i + this.sf) % this.sf)) & 1;
          codewords[j] |= bit << i;
        }
      }
      for (let j = 0; j < this.sf; j++) {
        nibbles.push(hammingDecode(codewords[j], cr));
      }
    }
    const bytes = new Uint8Array(this.packetBytes);
    for (let i = 0; i < this.packetBytes; i++) {
      const raw = (nibbles[i * 2] & 0x0F) | ((nibbles[i * 2 + 1] & 0x0F) << 4);
      bytes[i] = raw ^ WHITENING[i % WHITENING.length];
    }
    const sync = parseSyncPacket(bytes);
    if (sync) {
      this.metrics.crcOk++;
      this.onPacket?.(sync, bytes);
      return true;
    }
    return false;
  }

  decodePayload() {
    this.metrics.packets++;
    for (const cr of [1, 2, 3, 4]) {
      if (cr === this.cr) continue;
      if (this.tryDecodeCr(cr)) return;
    }
  }
}

export class ElrsUidSolver {
  constructor(domainKey = 'ISM2G4') {
    this.domainKey = domainKey;
    this.reset();
  }

  reset(domainKey = this.domainKey) {
    this.domainKey = domainKey;
    this.uid4 = null;
    this.uid5 = null;
    this.otaVersion = null;
    this.observations = []; // { fhssIndex, channelIndex, nonce, time }
    this.syncPackets = [];
    this.candidates = [];
    this.solvedUid = null;
  }

  addSyncPacket(sync, channelIndex) {
    this.syncPackets.unshift({ ...sync, channelIndex, time: new Date().toISOString() });
    if (this.syncPackets.length > 25) this.syncPackets.pop();

    const uidChanged = this.uid4 !== sync.uid4 || this.uid5 !== sync.uid5 || this.otaVersion !== sync.otaVersion;
    if (uidChanged) {
      this.uid4 = sync.uid4;
      this.uid5 = sync.uid5;
      this.otaVersion = sync.otaVersion;
      this.observations = [];
      this.candidates = [];
      this.solvedUid = null;
    }

    if (Number.isInteger(channelIndex)) {
      const duplicate = this.observations.some(o => o.fhssIndex === sync.fhssIndex && o.channelIndex === channelIndex);
      if (!duplicate) {
        this.observations.push({ fhssIndex: sync.fhssIndex, channelIndex });
        this.solve();
      }
    }
  }

  solve() {
    if (this.uid4 === null || this.uid5 === null || !this.observations.length) return;
    const domain = ELRS_DOMAINS[this.domainKey];
    const nonSync = this.observations.filter(o => o.fhssIndex % domain.channels !== 0);
    if (!nonSync.length) {
      // Only sync-channel hits so far: UID[4..5] known, UID[2..3] unconstrained.
      this.candidates = [];
      return;
    }

    const matches = [];
    const low16 = ((this.uid4 << 8) | (this.uid5 ^ this.otaVersion)) >>> 0;
    for (let hi = 0; hi <= 0xFFFF; hi++) {
      const seed = ((hi << 16) | low16) >>> 0;
      const seq = fhssBuildSequence(seed, domain.channels, domain.syncIndex);
      let ok = true;
      for (const obs of nonSync) {
        if (seq[obs.fhssIndex % FHSS_SEQUENCE_LEN] !== obs.channelIndex) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matches.push([(hi >> 8) & 0xFF, hi & 0xFF, this.uid4, this.uid5]);
        if (matches.length > 32) break;
      }
    }
    this.candidates = matches;
    this.solvedUid = matches.length === 1 ? matches[0] : null;
  }

  summary() {
    const fmtHex = arr => arr.map(b => b.toString(16).padStart(2, '0')).join(':');
    const fmtDec = arr => arr.join(', ');
    return {
      domain: this.domainKey,
      uid4: this.uid4,
      uid5: this.uid5,
      otaVersion: this.otaVersion,
      observations: this.observations.length,
      candidateCount: this.candidates.length,
      candidates: this.candidates.slice(0, 8).map(fmtHex),
      candidatesDec: this.candidates.slice(0, 8).map(fmtDec),
      solvedUid: this.solvedUid ? `??:??:${fmtHex(this.solvedUid)}` : null,
      solvedUidDec: this.solvedUid ? `?, ?, ${fmtDec(this.solvedUid)}` : null,
      syncPackets: this.syncPackets,
    };
  }
}
