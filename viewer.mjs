import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createPipe } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Decoder, MIN_SYNC_LINES, SAMPLE_RATE } from './decoder.mjs';
import { makeDemoField } from './demo.mjs';

const bands = {
  A: [5865, 5845, 5825, 5805, 5785, 5765, 5745, 5725],
  B: [5733, 5752, 5771, 5790, 5809, 5828, 5847, 5866],
  E: [5705, 5685, 5665, 5645, 5885, 5905, 5925, 5945],
  F: [5740, 5760, 5780, 5800, 5820, 5840, 5860, 5880],
  R: [5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917],
  L: [5362, 5399, 5436, 5473, 5510, 5547, 5584, 5621],
};
const bandNames = Object.keys(bands);
const radiocondaTool = join(homedir(), 'radioconda', 'Library', 'bin', 'hackrf_transfer.exe');
const tool = process.env.HACKRF_TRANSFER
  || (process.platform === 'win32' && existsSync(radiocondaTool) ? radiocondaTool : 'hackrf_transfer');
const port = Number(process.env.PORT || 8765);
const host = '127.0.0.1';
const origin = `http://${host}:${port}`;
const state = { phase: 'idle', scanBands: null, frequency: null, standard: '', sequence: 0, message: '', readings: {} };
const RF_MARGIN_DB = 6;
const FIELD_LOCK_TIMEOUT_MS = 4000;
let frame = null;
let session = null;
const log = [];

function record(event, details = {}) {
  log.push({ time: new Date().toISOString(), event, ...details });
  if (log.length > 200) log.shift();
}

function updateReading(mhz, metrics, video) {
  state.readings[mhz] = { ...metrics, video };
  // Use the quieter part of the current scan as a relative baseline.
  const readings = Object.values(state.readings);
  const levels = readings.map(reading => reading.power).sort((a, b) => a - b);
  const noiseFloor = levels.length >= 4 ? levels[Math.floor(levels.length / 4)] : null;
  for (const reading of readings) {
    reading.aboveNoise = noiseFloor === null ? null : reading.power - noiseFloor;
    reading.detection = reading.video ? 'video' : reading.syncLines >= MIN_SYNC_LINES ? 'sync'
      : reading.aboveNoise >= RF_MARGIN_DB ? 'rf' : '';
  }
}

function receive(settings) {
  if (session) throw new Error('Stop the current session before starting another.');
  const { mode, scanBands, frequency, lna, vga } = settings;
  if (mode === 'scan' && (!Array.isArray(scanBands) || !scanBands.length
      || scanBands.some(band => !bandNames.includes(band)))) {
    throw new Error('Select at least one band.');
  }
  if (!['scan', 'tune', 'demo'].includes(mode)
      || (mode === 'tune' && (!Number.isInteger(frequency) || frequency < 5300 || frequency > 5999))
      || !Number.isInteger(lna) || lna < 0 || lna > 40 || lna % 8
      || !Number.isInteger(vga) || vga < 0 || vga > 62 || vga % 2) {
    throw new Error('Enter a frequency from 5300 to 5999 MHz and valid gain steps.');
  }
  const active = { stopped: false, closeStream: null };
  session = active;
  Object.assign(state, {
    phase: 'starting', scanBands: mode === 'scan' ? bandNames.filter(band => scanBands.includes(band)) : null, frequency: null,
    standard: '', message: '', readings: {},
  });
  log.length = 0;
  record('Session started', { mode, scanBands: state.scanBands, frequency, lna, vga, sampleRate: SAMPLE_RATE });
  frame = null;
  run(active, { ...settings, scanBands: state.scanBands }).catch(error => {
    if (!active.stopped) {
      record('Receiver error', { message: error.message });
      Object.assign(state, { phase: 'error', message: error.message, standard: '' });
    }
  }).finally(() => {
    session = null;
    if (active.stopped) Object.assign(state, { phase: 'idle', scanBands: null, frequency: null, standard: '', message: '' });
    frame = null;
  });
}

async function run(active, { mode, scanBands, frequency, lna, vga }) {
  const channels = mode === 'scan' ? [...new Set(scanBands.flatMap(band => bands[band]))]
    : [mode === 'demo' ? 5806 : frequency];
  for (let index = 0; !active.stopped; index = (index + 1) % channels.length) {
    const mhz = channels[index];
    Object.assign(state, {
      frequency: mhz, phase: mode === 'scan' ? 'scanning' : 'receiving', standard: '',
    });
    frame = null;
    let lastFrame = 0;
    let frames = 0;
    let lastPublish = 0;
    let lastFormat;
    const decoder = new Decoder((pixels, standard, polarity) => {
      const now = Date.now();
      const format = standard + polarity;
      if (now - lastFrame > 150 || format !== lastFormat) frames = 0;
      lastFrame = now;
      lastFormat = format;
      if (++frames < 2 || now - lastPublish < 35) return;
      lastPublish = now;
      if (state.phase !== 'locked' && mode !== 'demo') record('Video locked', { mhz, standard, polarity });
      frame = Buffer.from(pixels);
      state.sequence++;
      state.phase = mode === 'demo' ? 'demo' : 'locked';
      state.standard = standard;
    });
    if (mode === 'demo') {
      await new Promise(resolve => {
        let field = 0;
        const timer = setInterval(() => decoder.push(makeDemoField(field++)), 25);
        active.closeStream = () => {
          clearInterval(timer);
          resolve();
        };
      });
      continue;
    }

    record('Tuning', { mhz, centerHz: mhz * 1_000_000 + 350_000 });
    // On Windows the CLI opens a named destination in binary mode. Its stdout
    // otherwise uses the C runtime's default text mode and can corrupt IQ bytes.
    const destination = process.platform === 'win32'
      ? String.raw`\\.\pipe\fpv-viewer-${randomUUID()}` : '-';
    const pipe = destination === '-' ? null : createPipe();
    let iqSocket;
    if (pipe) {
      pipe.listen(destination);
      await once(pipe, 'listening');
      if (active.stopped) { pipe.close(); return; }
    }

    await new Promise((resolve, reject) => {
      const child = spawn(tool, [
        '-r', destination, '-f', String(mhz * 1_000_000 + 350_000), '-s', String(SAMPLE_RATE),
        '-b', '10000000', '-l', String(lna), '-g', String(vga), '-a', '0', '-p', '0',
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let diagnostics = '';
      let closing = false;
      let firstData = 0;
      let lastData = 0;
      let heldSince = 0;
      let lastSync = 0;
      let firstSync = 0;
      let totalBytes = 0;
      let previousBytes = 0;
      let lastReport = Date.now();
      let failure;
      const started = Date.now();
      active.closeStream = () => {
        if (closing) return;
        closing = true;
        child.kill();
      };
      const onIQ = bytes => {
        if (closing) return;
        lastData = Date.now();
        if (!firstData) {
          record('IQ stream opened', { mhz, startupMs: lastData - started });
          lastReport = lastData;
        }
        firstData ||= lastData;
        totalBytes += bytes.length;
        decoder.push(bytes);
      };
      const report = (event, now) => {
        record(event, {
          mhz, iqMBps: +((totalBytes - previousBytes) / Math.max(1, now - lastReport) / 1000).toFixed(1),
          iqBytes: totalBytes, powerDbfs: decoder.metrics.power, aboveNoiseDb: state.readings[mhz]?.aboveNoise,
          sync: decoder.diagnostics,
        });
        previousBytes = totalBytes;
        lastReport = now;
      };
      if (pipe) {
        child.stdout.resume();
        pipe.on('connection', socket => {
          if (iqSocket || closing) { socket.destroy(); return; }
          iqSocket = socket;
          socket.on('data', onIQ);
          socket.on('error', error => {
            if (closing) return;
            failure = error.message;
            active.closeStream();
          });
        });
      } else child.stdout.on('data', onIQ);
      child.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-2000); });
      child.on('error', error => {
        failure = error.code === 'ENOENT'
          ? 'hackrf_transfer was not found. Install HackRF Tools or set HACKRF_TRANSFER to its full path.'
          : error.message;
      });
      const timer = setInterval(() => {
        const now = Date.now();
        const metrics = decoder.metrics;
        if (firstData) updateReading(mhz, metrics, frames >= 2);
        if (firstData && now - lastReport >= 1000) report('IQ and sync', now);
        if (now - (lastData || started) > 4000) {
          failure = 'No IQ arrived from the HackRF. Check the connection and close other SDR applications.';
          active.closeStream();
          return;
        }
        if (metrics.hasRecentSync) {
          firstSync ||= now;
          lastSync = now;
          if (!heldSince && now - firstSync >= 100) {
            heldSince = now;
            record('Acquiring field sync', { mhz });
          }
        } else {
          firstSync = 0;
        }
        if (lastFrame && now - lastFrame > 1000) {
          frame = null;
          state.standard = '';
          frames = 0;
          lastFrame = 0;
        }
        if (frames >= 2) return;
        const syncHeld = heldSince !== 0 && now - lastSync <= 1000;
        const timedOut = syncHeld && now - heldSince >= FIELD_LOCK_TIMEOUT_MS;
        if (!syncHeld) heldSince = 0;
        state.phase = syncHeld ? (timedOut ? 'sync-only' : 'acquiring')
          : mode === 'scan' ? 'scanning' : 'receiving';
        const dwell = state.readings[mhz]?.detection ? 950 : 320;
        if (mode === 'scan' && firstData && (timedOut || (!syncHeld && now - firstData > dwell))) {
          report(timedOut ? 'Field sync timeout' : 'Scan advancing', now);
          active.closeStream();
        }
      }, 50);
      child.on('close', (code, signal) => {
        clearInterval(timer);
        if (active.stopped) report('Capture stopped', Date.now());
        if (!closing || failure) record('HackRF process ended', { mhz, code, signal, stderr: diagnostics.trim() });
        iqSocket?.destroy();
        pipe?.close();
        active.closeStream = null;
        if (active.stopped || (closing && !failure)) resolve();
        else {
          const reason = diagnostics.split(/\r?\n/).filter(line => /failed|error|invalid/i.test(line)).at(-1);
          reject(new Error(failure || reason || diagnostics.trim().split(/\r?\n/).at(-1)
            || `HackRF capture ended (${code ?? signal}).`));
        }
      });
    });
  }
}

function stop() {
  if (!session) return;
  session.stopped = true;
  state.phase = 'stopping';
  session.closeStream?.();
}

const htmlFile = new URL('./viewer.html', import.meta.url);
const server = createServer(async (req, res) => {
  if (req.headers.host !== `${host}:${port}`) { res.writeHead(403).end(); return; }
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') {
    if (req.url === '/') {
      try {
        const html = await readFile(htmlFile);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(html);
      } catch {
        res.writeHead(500).end('Could not load viewer.html.');
      }
      return;
    }
    if (req.url === '/status') { res.end(JSON.stringify({ ...state, bands })); return; }
    if (req.url === '/diagnostics') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(log.map(entry => JSON.stringify(entry)).join('\n'));
      return;
    }
    if (req.url === '/frame' && frame) {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Frame', state.sequence);
      res.end(frame);
      return;
    }
  }
  if (req.method === 'POST' && ['/start', '/stop'].includes(req.url)) {
    if (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json') {
      res.writeHead(403).end();
      return;
    }
    try {
      if (req.url === '/stop') stop();
      else {
        let body = '';
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 1024) throw new Error('Settings are too large.');
        }
        receive(JSON.parse(body));
      }
      res.writeHead(204).end();
    } catch (error) {
      res.writeHead(400).end(error.message);
    }
    return;
  }
  res.writeHead(404).end();
});
server.listen(port, host, () => console.log(`FPV Viewer: ${origin}`));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stop();
    server.close();
  });
}
