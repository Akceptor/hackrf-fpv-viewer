import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import {
  ELRS_DOMAINS, ELRS_RATES, ELRS_TEMPLATES, ElrsUidSolver, LoraDemodulator, buildSyncPacketBytes,
  domainChannelMhz, encodeLoraSymbols, liSymbolCount, parseSyncPacket, synthesizeLoraIQ,
} from './elrs.mjs';

// Frames from gr-lora_sdr, independent of this repo's synthesizer.
const FIXTURES = [
  ['sf5cr4', 5, 4, 8, '9e005a070a567800', 0x56, 0x78, 7],
  ['sf6cr3', 6, 3, 8, 'd6285a050a9ce23e', 0x9c, 0xe2, 5],
  ['sf7cr3', 7, 3, 8, '0e505a020a567890', 0x56, 0x78, 2],
  ['sf7cr3-modelmatch', 7, 3, 8, '92505a020a564372', 0x56, 0x79, 2],
  ['sf8cr3', 8, 3, 10, '4a005a010af104a2', 0xf1, 0x04, 1],
  ['sf9cr3', 9, 3, 10, '5a785a000a03aa92', 0x03, 0xaa, 0],
].map(([name, sf, cr, preamble, hex, uid4, uid5, rfRateEnum]) => ({
  name, sf, cr, preamble, hex, uid4, uid5,
  ctx: { domain: 'FCC915', rfRateEnum },
  iq: new Int8Array(gunzipSync(readFileSync(new URL(`./fixtures/${name}.cs8.gz`, import.meta.url)))),
}));

// Deterministic noise, so that a marginal failure reproduces.
function random(seed) {
  return () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function demodulate(chunks, options) {
  const frames = [];
  const synced = [];
  const demod = new LoraDemodulator({
    ...options, onFrame: f => frames.push(f), onPacket: (sync, bytes, info) => synced.push({ sync, bytes, info }),
  });
  for (const chunk of chunks) demod.push(chunk);
  demod.flush();
  return { demod, frames, synced };
}

const hexOf = bytes => Buffer.from(bytes).toString('hex');

function expectFixture(result, fx, inverted = false) {
  assert.equal(result.synced.length, 1, `${fx.name}: ${result.frames.map(f => hexOf(f.bytes))}`);
  const [{ sync, bytes, info }] = result.synced;
  assert.equal(hexOf(bytes), fx.hex);
  assert.equal(sync.uid4, fx.uid4);
  assert.equal(sync.uid5, fx.uid5);
  assert.equal(info.inverted, inverted);
}

// Windowed-sinc resampling: sample i of the result is the input at offset + i * ratio.
function resample(iq, offset, ratio = 1) {
  const pairs = iq.length / 2;
  const out = new Float64Array(iq.length);
  for (let i = 0; i < pairs; i++) {
    const t = offset + i * ratio;
    for (let k = Math.floor(t) - 7; k <= Math.floor(t) + 8; k++) {
      if (k < 0 || k >= pairs) continue;
      const x = Math.PI * (t - k);
      const w = x ? (Math.sin(x) / x) * (0.5 + 0.5 * Math.cos(x / 8)) : 1;
      out[2 * i] += w * iq[2 * k];
      out[2 * i + 1] += w * iq[2 * k + 1];
    }
  }
  return out;
}

function impair(iq, { cfoHz = 0, shift = 0, snrDb = null, dc = 0, lead = 0, scale = 0.5, ppm = 0, seed = 1 }) {
  const rng = random(seed);
  const source = shift || ppm ? resample(iq, shift, 1 + ppm * 1e-6) : iq;
  const out = new Int8Array(2 * lead + iq.length);
  const sigma = snrDb === null ? 0 : (100 * scale) / Math.sqrt(2 * 10 ** (snrDb / 10));
  const clamp = v => Math.max(-127, Math.min(127, Math.round(v)));
  for (let i = 0; i < out.length / 2; i++) {
    const at = i - lead;
    const re = at >= 0 ? source[2 * at] * scale : 0;
    const im = at >= 0 ? source[2 * at + 1] * scale : 0;
    const angle = (2 * Math.PI * cfoHz * i) / 2e6;
    const radius = sigma * Math.sqrt(-2 * Math.log(1 - rng()));
    const theta = 2 * Math.PI * rng();
    out[2 * i] = clamp(re * Math.cos(angle) - im * Math.sin(angle) + radius * Math.cos(theta) + dc);
    out[2 * i + 1] = clamp(re * Math.sin(angle) + im * Math.cos(angle) + radius * Math.sin(theta) + dc);
  }
  return out;
}

function conjugate(iq) {
  return iq.map((v, i) => (i & 1 ? Math.min(127, -v) : v));
}

function chunked(iq, seed) {
  const bytes = new Uint8Array(iq.buffer, iq.byteOffset, iq.byteLength);
  const rng = random(seed);
  const chunks = [];
  for (let at = 0; at < bytes.length;) {
    const size = 1 + 2 * Math.floor(rng() * (rng() < 0.2 ? 4 : 3000));
    chunks.push(bytes.slice(at, at + size));
    at += size;
  }
  return chunks;
}

for (const fx of FIXTURES) {
  const options = { sf: fx.sf, cr: fx.cr, ctx: fx.ctx };

  test(`${fx.name}: exact payload and true UID`, () => {
    expectFixture(demodulate([fx.iq], options), fx);
  });

  test(`${fx.name}: conjugated stream decodes and reports inverted`, () => {
    expectFixture(demodulate([conjugate(fx.iq)], options), fx, true);
  });

  test(`${fx.name}: encoder produces the reference symbols`, () => {
    const { frames } = demodulate([fx.iq], options);
    const payload = Uint8Array.from(Buffer.from(fx.hex, 'hex'));
    assert.deepEqual(frames[0].bins, encodeLoraSymbols(payload, { sf: fx.sf, cr: fx.cr }));
  });

  test(`${fx.name}: CFO of +-30 kHz`, () => {
    for (const cfoHz of [-30000, -17300, 9100, 30000]) {
      const result = demodulate([impair(fx.iq, { cfoHz, lead: 1234 })], options);
      expectFixture(result, fx);
      const tolerance = Math.max(1200, (500_000 >> fx.sf) / 6);
      assert.ok(Math.abs(result.synced[0].info.cfoHz - cfoHz) < tolerance, `${result.synced[0].info.cfoHz} vs ${cfoHz}`);
    }
  });

  test(`${fx.name}: arbitrary start and fractional timing`, () => {
    for (const [lead, shift] of [[1, 0.5], [77, 0.25], [500, 0.73], [3001, 0.11], [9999, 0.9]]) {
      expectFixture(demodulate([impair(fx.iq, { lead, shift })], options), fx);
    }
  });

  test(`${fx.name}: AWGN`, () => {
    const snrDb = fx.sf === 5 ? 8 : 5;
    let decoded = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const result = demodulate([impair(fx.iq, { snrDb, lead: 100 + seed * 317, seed })], options);
      if (result.synced.length === 1 && hexOf(result.synced[0].bytes) === fx.hex) decoded++;
    }
    assert.equal(decoded, 20);
  });

  test(`${fx.name}: DC offset`, () => {
    expectFixture(demodulate([impair(fx.iq, { dc: 40, lead: 800, scale: 0.5 })], options), fx);
  });

  test(`${fx.name}: random chunk sizes, including odd byte counts`, () => {
    for (let seed = 1; seed <= 4; seed++) expectFixture(demodulate(chunked(fx.iq, seed), options), fx);
  });

  test(`${fx.name}: all impairments at once`, () => {
    const iq = impair(fx.iq, { cfoHz: -23456, shift: 0.37, snrDb: 9, dc: 15, lead: 4321, ppm: 30 });
    expectFixture(demodulate(chunked(iq, 9), options), fx);
  });

  test(`${fx.name}: 20 back-to-back frames`, () => {
    // Drop the generator's 4 symbols of trailing silence.
    const frame = fx.iq.subarray(0, fx.iq.length - 2 * 4 * (4 << fx.sf));
    const stream = new Int8Array(frame.length * 20);
    for (let i = 0; i < 20; i++) stream.set(frame, i * frame.length);
    const { synced, demod } = demodulate(chunked(stream, 3), options);
    assert.equal(synced.length, 20);
    for (const s of synced) assert.equal(hexOf(s.bytes), fx.hex);
    assert.equal(demod.metrics.packets, 20);
  });
}

test('10 s of noise yields no packets at any spreading factor', () => {
  const rng = random(7);
  const block = new Int8Array(2_000_000);
  const demods = [5, 6, 7, 8, 9].map(sf => new LoraDemodulator({ sf, cr: 3 }));
  for (let i = 0; i < 20; i++) {
    for (let k = 0; k < block.length; k += 2) {
      const radius = 30 * Math.sqrt(-2 * Math.log(1 - rng()));
      const theta = 2 * Math.PI * rng();
      block[k] = Math.max(-127, Math.min(127, Math.round(radius * Math.cos(theta))));
      block[k + 1] = Math.max(-127, Math.min(127, Math.round(radius * Math.sin(theta))));
    }
    for (const demod of demods) demod.push(block);
  }
  for (const demod of demods) assert.deepEqual([demod.metrics.packets, demod.metrics.frames], [0, 0]);
});

test('random bytes practically never parse', () => {
  const ctx = { domain: 'FCC915', rfRateEnum: 2 };
  const bytes = new Uint8Array(8);
  const words = new Uint32Array(bytes.buffer);
  let s = 0x12345678;
  const next = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
  let accepted = 0;
  for (let i = 0; i < 5_000_000; i++) {
    words[0] = next();
    words[1] = next();
    if (parseSyncPacket(bytes, ctx)) accepted++;
  }
  assert.ok(accepted <= 1, `${accepted} false accepts`);
});

const BASE = { uid4: 0x56, uid5: 0x79, fhssIndex: 40, nonce: 3, rfRateEnum: 2 };
const CTX = { domain: 'FCC915', rfRateEnum: 2 };

test('ModelMatch: the true UID[5] and model id are recovered', () => {
  for (let modelId = 0; modelId < 63; modelId++) {
    const bytes = buildSyncPacketBytes({ ...BASE, modelId });
    const sync = parseSyncPacket(bytes, CTX);
    assert.equal(sync.uid5, 0x79);
    assert.equal(sync.uid5Packet, bytes[6]);
    assert.equal(sync.modelId, modelId);
  }
  for (const modelId of [null, 63]) {
    const sync = parseSyncPacket(buildSyncPacketBytes({ ...BASE, modelId }), CTX);
    assert.deepEqual([sync.uid5, sync.modelMatchMask, sync.modelId], [0x79, 0, null]);
  }
  assert.equal(parseSyncPacket(buildSyncPacketBytes({ ...BASE, otaVersion: 3 }), CTX).otaVersion, 3);
});

test('parser context constraints', () => {
  const good = buildSyncPacketBytes(BASE);
  assert.ok(parseSyncPacket(good));
  assert.equal(parseSyncPacket(good, { rfRateEnum: 5 }), null);
  assert.ok(parseSyncPacket(good, { rfRateEnum: [5, 2] }));
  assert.equal(parseSyncPacket(buildSyncPacketBytes({ ...BASE, fhssIndex: 7 }), CTX), null);
  assert.equal(parseSyncPacket(buildSyncPacketBytes({ ...BASE, fhssIndex: 240 }), CTX), null);
  assert.equal(parseSyncPacket(buildSyncPacketBytes({ ...BASE, otaVersion: 2 })), null);
  assert.equal(parseSyncPacket(good, { domain: 'ISM2G4', inverted: false }), null);
  assert.equal(parseSyncPacket(good, { inverted: false }), null);
  assert.ok(parseSyncPacket(good, { inverted: true }));
  // Sub-GHz radios transmit standard IQ even for an odd UID[5].
  assert.ok(parseSyncPacket(good, { ...CTX, inverted: false }));
});

test('solver: unconfirmed until two agree, and one stray packet does not overwrite', () => {
  const solver = new ElrsUidSolver('FCC915');
  const add = uid => solver.addSyncPacket(parseSyncPacket(buildSyncPacketBytes({ ...BASE, ...uid }), CTX));
  const shown = () => {
    const s = solver.summary();
    return [s.uid4, s.uid5, s.confirmed, s.count];
  };
  assert.equal(solver.summary().uidDec, null);
  add({});
  assert.deepEqual(shown(), [0x56, 0x79, false, 1]);
  add({});
  assert.deepEqual(shown(), [0x56, 0x79, true, 2]);
  add({ uid4: 1 });
  assert.deepEqual(shown(), [0x56, 0x79, true, 2]);
  add({});
  add({ uid4: 1 });
  assert.deepEqual(shown(), [0x56, 0x79, true, 3]);
  add({ uid4: 1 });
  assert.deepEqual(shown(), [1, 0x79, true, 2]);
  assert.equal(solver.summary().uidDec, '?, ?, ?, ?, 1, 121');
  assert.equal(solver.summary().uidHex, '??:??:??:??:01:79');
});

test('rate table', () => {
  for (const template of Object.values(ELRS_TEMPLATES)) assert.ok(ELRS_RATES[template.defaultRate]);
  for (const rate of Object.values(ELRS_RATES)) {
    assert.equal(rate.sampleRate, rate.bw * 4);
    assert.equal(rate.li, rate.domain === 'ISM2G4');
  }
  for (const [key, domain] of Object.entries(ELRS_DOMAINS)) {
    assert.equal(domain.syncIndex, Math.floor(domain.channels / 2));
    assert.equal(domain.syncMhz, domainChannelMhz(key, domain.syncIndex));
  }
});

test('synthesized frames for every sub-GHz rate, including SF5/SF6 radio variants', () => {
  for (const [key, rate] of Object.entries(ELRS_RATES).filter(([, r]) => !r.li)) {
    const ctx = { domain: rate.domain, rfRateEnum: rate.rfRateEnum };
    const payload = buildSyncPacketBytes({ ...BASE, fhssIndex: 0, rfRateEnum: rate.rfRateEnum[0] });
    const variants = rate.sf <= 6 ? [[false, false], [true, false], [false, true], [true, true]] : [[false, false]];
    for (const [extras, fullFirst] of variants) {
      const iq = synthesizeLoraIQ(payload, { ...rate, extras, fullFirst, preamble: extras ? 12 : rate.preamble, cfoHz: 11000 });
      const { synced } = demodulate([iq], { ...rate, ctx });
      assert.equal(synced.length, 1, `${key} extras=${extras} fullFirst=${fullFirst}`);
      assert.equal(hexOf(synced[0].bytes), hexOf(payload));
    }
  }
});

test('2.4 GHz rates: framing, polarity and raw bins, never a UID', () => {
  const symbolCounts = { '2g4-500': 20, '2g4-250': 22, '2g4-150': 21, '2g4-50': 18 };
  const rng = random(11);
  for (const [key, count] of Object.entries(symbolCounts)) {
    const rate = ELRS_RATES[key];
    assert.equal(liSymbolCount(rate.sf, rate.cr), count);
    for (const inverted of [false, true]) {
      const sent = Array.from({ length: 3 }, () => Array.from({ length: count }, () => Math.floor(rng() * (1 << rate.sf))));
      const chunks = sent.map(symbols => synthesizeLoraIQ(null, {
        ...rate, symbols, extras: rate.sf <= 6, inverted, cfoHz: 28000, snrDb: 10,
      }));
      const { demod, frames, synced } = demodulate(chunks, rate);
      assert.deepEqual(frames.map(f => f.bins), sent, `${key} inverted=${inverted}`);
      assert.ok(frames.every(f => f.inverted === inverted && f.bytes === null));
      assert.equal(synced.length, 0);
      assert.deepEqual([demod.metrics.frames, demod.metrics.packets, demod.metrics.inverted], [3, 0, inverted ? 3 : 0]);
      const solver = new ElrsUidSolver('ISM2G4');
      frames.forEach(f => solver.addLiFrame(f));
      assert.equal(solver.summary().uid5Parity, inverted ? 'odd' : 'even');
      assert.equal(solver.summary().uid4, null);
    }
  }
});
