export const SAMPLE_RATE = 12_000_000;
export const WIDTH = 480;
export const HEIGHT = 240;
export const MIN_SYNC_LINES = 16;

class Composite {
  constructor(polarity, onFrame) {
    this.polarity = polarity;
    this.onFrame = onFrame;
    const scale = SAMPLE_RATE / 20_000_000;
    this.timing = Object.fromEntries([
      ['broadMin', 350], ['broadMax', 650], ['broadGap', 5000], ['palField', 400000],
      ['ntscField', 333667], ['fieldTolerance', 4500], ['missingSamples', 41000], ['shortMin', 65], ['shortMax', 130],
      ['ignoreGap', 1150], ['lineMin', 1235], ['lineMax', 1310], ['blanking', 13000],
      ['palLine', 1280], ['ntscLine', 1271.11], ['black', 167], ['tip', 28],
      ['activeOffset', 211], ['activeWidth', 1030], ['average', 20],
    ].map(([name, value]) => [name, Math.round(value * scale)]));
    this.samples = new Float32Array(4096);
    this.position = 0;
    this.mean = 0;
    this.floor = 0;
    this.filtered = 0;
    this.pulse = -1;
    this.lastLine = -1;
    this.lastBroad = -100000;
    this.lastField = -1000000;
    this.line = 0;
    this.firstActiveLine = -1;
    this.validLines = 0;
    this.run = 0;
    this.bestRun = 0;
    this.broadPulses = 0;
    this.fieldCandidates = 0;
    this.fieldInterval = null;
    this.previousValidLines = 0;
    this.decodedFields = 0;
    this.lastSync = -Infinity;
    this.standard = '';
    this.pixels = new Uint8Array(WIDTH * HEIGHT);
  }

  at(position) {
    return this.samples[position & 4095];
  }

  push(sample) {
    const position = this.position++;
    const value = sample * this.polarity;
    this.samples[position & 4095] = value;
    this.filtered += 0.30 * (value - this.filtered);
    this.mean += 0.00006 * (this.filtered - this.mean);
    this.floor += (this.filtered < this.floor ? 0.04 : 0.000025) * (this.filtered - this.floor);
    const span = this.mean - this.floor;
    const threshold = this.floor + span * (this.pulse < 0 ? 0.30 : 0.42);
    if (span < 0.035 || this.filtered > threshold) {
      if (this.pulse >= 0) {
        this.endPulse(this.pulse, position - this.pulse);
        this.pulse = -1;
      }
    } else if (this.pulse < 0) {
      this.pulse = position;
    }
  }

  endPulse(start, length) {
    const t = this.timing;
    if (length >= t.broadMin && length <= t.broadMax) {
      this.broadPulses++;
      if (start - this.lastBroad > t.broadGap) {
        const period = start - this.lastField;
        if (this.fieldCandidates) this.fieldInterval = period;
        this.fieldCandidates++;
        this.previousValidLines = this.validLines;
        // USB overruns can shorten an observed field without changing its line timing.
        const standard = period >= t.palField - t.missingSamples && period <= t.palField + t.fieldTolerance
          ? 'PAL' : period >= t.ntscField - t.missingSamples && period <= t.ntscField + t.fieldTolerance
            ? 'NTSC' : '';
        if (standard && this.validLines >= 175) {
          this.standard = standard;
          this.decodedFields++;
          this.onFrame(this.pixels, standard, this.polarity);
        }
        this.lastField = start;
        this.line = 0;
        this.firstActiveLine = -1;
        this.validLines = 0;
        this.pixels.fill(0);
      }
      this.lastBroad = start;
      return;
    }
    if (length < t.shortMin || length > t.shortMax) return;
    const previous = this.lastLine;
    const interval = start - previous;
    // Ignore half-line pulses around vertical sync and short impulses within a line.
    if (interval < t.ignoreGap) return;
    this.lastLine = start;
    if (interval < t.lineMin || interval > t.lineMax) {
      this.run = 0;
      return;
    }
    this.bestRun = Math.max(this.bestRun, ++this.run);
    if (this.run >= MIN_SYNC_LINES) this.lastSync = start;
    if (previous - this.lastBroad < t.blanking || previous - this.lastField > t.palField) return;
    if (this.firstActiveLine < 0) this.firstActiveLine = previous;
    const nominalLength = this.standard === 'NTSC' ? t.ntscLine : t.palLine;
    const row = Math.max(this.line, Math.round((previous - this.firstActiveLine) / nominalLength));
    if (row >= HEIGHT) return;
    this.validLines++;
    this.line = row + 1;
    let black = 0;
    let tip = 0;
    for (let offset = 0; offset < t.average; offset++) {
      black += this.at(previous + t.black + offset);
      tip += this.at(previous + t.tip + offset);
    }
    black /= t.average;
    const scale = 255 / Math.max(0.06, (black - tip / t.average) * 2.45);
    for (let x = 0; x < WIDTH; x++) {
      const sample = previous + t.activeOffset + Math.floor(x * t.activeWidth / WIDTH);
      const luma = (this.at(sample) + this.at(sample + 1)) * 0.5;
      this.pixels[row * WIDTH + x] = Math.max(0, Math.min(255, (luma - black) * scale));
    }
  }
}

export class Decoder {
  constructor(onFrame) {
    this.parsers = [-1, 1].map(polarity => new Composite(polarity, onFrame));
    this.previousI = 0;
    this.previousQ = 0;
    this.pendingI = null;
    this.power = 0;
  }

  push(bytes) {
    let offset = 0;
    if (this.pendingI !== null && bytes.length) {
      this.pushPair(this.pendingI, bytes.readInt8(offset++));
      this.pendingI = null;
    }
    for (; offset + 1 < bytes.length; offset += 2) {
      this.pushPair(bytes.readInt8(offset), bytes.readInt8(offset + 1));
    }
    if (offset < bytes.length) this.pendingI = bytes.readInt8(offset);
  }

  pushPair(i, q) {
    const real = i * this.previousI + q * this.previousQ;
    const imaginary = q * this.previousI - i * this.previousQ;
    this.previousI = i;
    this.previousQ = q;
    this.power += 0.0001 * (i * i + q * q - this.power);
    // Polynomial atan2 approximation for the phase difference between adjacent IQ pairs.
    const y = Math.abs(imaginary);
    const ratio = (real >= 0 ? real - y : real + y) / (Math.abs(real) + y || 1);
    const phase = (real >= 0 ? Math.PI / 4 : 3 * Math.PI / 4)
      + (0.1963 * ratio * ratio - 0.9817) * ratio;
    const sample = imaginary < 0 ? -phase : phase;
    for (const parser of this.parsers) parser.push(sample);
  }

  get metrics() {
    return {
      syncLines: Math.max(...this.parsers.map(parser => parser.bestRun)),
      hasRecentSync: this.parsers.some(parser => parser.position - parser.lastSync < SAMPLE_RATE / 10),
      power: Math.round(10 * Math.log10(Math.max(0.000001, this.power / (128 * 128)))),
    };
  }

  get diagnostics() {
    return this.parsers.map(parser => ({
      polarity: parser.polarity,
      horizontalRun: parser.bestRun,
      broadPulses: parser.broadPulses,
      fieldCandidates: parser.fieldCandidates,
      fieldIntervalMs: parser.fieldInterval === null ? null : +(parser.fieldInterval * 1000 / SAMPLE_RATE).toFixed(2),
      validLines: parser.previousValidLines,
      decodedFields: parser.decodedFields,
    }));
  }
}
