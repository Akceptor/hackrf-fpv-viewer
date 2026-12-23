#!/usr/bin/env node
// Runs a hackrf_transfer -r capture through the ELRS demodulators. Receive only.
import { closeSync, createReadStream, openSync, writeSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { ELRS_DOMAINS, ELRS_RATES, ElrsUidSolver, LoraDemodulator, domainChannelMhz } from '../elrs.mjs';

const USAGE = `Usage: node tools/elrs-replay.mjs <capture.cs8> (--rate <rate> | --domain <domain>) [--dump symbols.jsonl]
       node tools/elrs-replay.mjs (--rate <rate> | --domain <domain>) --show-capture-command
Rates: ${Object.keys(ELRS_RATES).join(' ')}
Domains: ${Object.keys(ELRS_DOMAINS).join(' ')}
The capture must be centred on the domain's sync channel, at the sample rate that --show-capture-command prints.`;

function fail(message) {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}

let args;
try {
  args = parseArgs({
    allowPositionals: true,
    options: {
      rate: { type: 'string' }, domain: { type: 'string' }, dump: { type: 'string' },
      'show-capture-command': { type: 'boolean' },
    },
  });
} catch (error) {
  fail(error.message);
}
const { values, positionals: [file] } = args;
if (!values.rate === !values.domain) fail('Give exactly one of --rate or --domain.');
if (values.rate && !ELRS_RATES[values.rate]) fail(`Unknown rate: ${values.rate}`);
const domainKey = values.domain ?? ELRS_RATES[values.rate].domain;
const domain = ELRS_DOMAINS[domainKey];
if (!domain) fail(`Unknown domain: ${domainKey}`);
const keys = values.rate ? [values.rate] : Object.keys(ELRS_RATES).filter(key => ELRS_RATES[key].domain === domainKey);
const { sampleRate, basebandHz } = ELRS_RATES[keys[0]];

if (values['show-capture-command']) {
  const centerHz = Math.round(domainChannelMhz(domainKey, domain.syncIndex) * 1e6);
  console.log(`hackrf_transfer -r elrs.cs8 -f ${centerHz} -s ${sampleRate} -b ${basebandHz} -l 16 -g 24 -a 0 -p 0 -n ${sampleRate * 60}`);
  console.log(`# 60 s on sync channel ${domain.syncIndex} of ${domainKey}, ${sampleRate * 120 / 1e6} MB`);
  process.exit(0);
}
if (!file) fail('Give a capture file.');

const dump = values.dump ? openSync(values.dump, 'w') : null;
const solver = new ElrsUidSolver(domainKey);
const totals = Object.fromEntries(keys.map(key => [key, { normal: 0, inverted: 0, cfo: 0 }]));
const demods = keys.map(key => {
  const rate = ELRS_RATES[key];
  return new LoraDemodulator({
    ...rate,
    ctx: { domain: rate.domain, rfRateEnum: rate.rfRateEnum },
    onFrame: ({ inverted, cfoHz, sample, bins, bytes, sync }) => {
      totals[key][inverted ? 'inverted' : 'normal']++;
      totals[key].cfo += cfoHz;
      const at = `${(sample / rate.sampleRate).toFixed(4)}s ${key} ${inverted ? 'inverted' : 'normal'} CFO ${cfoHz} Hz`;
      if (rate.li) {
        solver.addLiFrame({ inverted });
        console.log(`${at} frame (not decoded)`);
      } else {
        const hex = Buffer.from(bytes).toString('hex');
        console.log(sync
          ? `${at} SYNC ${hex} uid4=${sync.uid4} uid5=${sync.uid5} OTA v${sync.otaVersion}`
            + (sync.modelId === null ? '' : ` ModelMatch id ${sync.modelId}`)
          : `${at} rejected ${hex}`);
      }
      if (dump !== null) writeSync(dump, `${JSON.stringify({ rate: key, sample, inverted, cfoHz, bins })}\n`);
    },
    onPacket: (sync, bytes, info) => solver.addSyncPacket(sync, info),
  });
});

try {
  for await (const chunk of createReadStream(file, { highWaterMark: 1 << 18 })) {
    for (const demod of demods) demod.push(chunk);
  }
  for (const demod of demods) demod.flush();
} catch (error) {
  fail(error.message);
}
if (dump !== null) closeSync(dump);

console.log('\nSummary');
keys.forEach((key, i) => {
  const { frames, packets, crcOk, syncMismatch, lastSyncSymbols } = demods[i].metrics;
  const { normal, inverted, cfo } = totals[key];
  console.log(`  ${key}: ${frames} frames, ${packets} decode attempts, ${crcOk} CRC ok, ${normal} normal / ${inverted} inverted`
    + (frames ? `, mean CFO ${Math.round(cfo / frames)} Hz` : '')
    + (syncMismatch ? `, ${syncMismatch} preambles without ELRS sync word (last ${JSON.stringify(lastSyncSymbols)}, want [8,16])` : ''));
});
const result = solver.summary();
if (result.uidDec) {
  console.log(`\nBinding UID: ${result.uidDec}  (${result.uidHex})  `
    + (result.confirmed ? `${result.count} agreeing packets` : '1 packet, unconfirmed'));
} else if (result.liFrames) {
  console.log('\n2.4 GHz frames detected; payload decoding not supported (long interleaver undocumented).'
    + (result.uid5Parity ? ` UID[5] is ${result.uid5Parity}.` : ''));
} else console.log('\nNo ELRS sync packet decoded.');
