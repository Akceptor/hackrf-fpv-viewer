# FPV Viewer

A receive-only viewer for HackRF One and 5.8 GHz analog FM video. It runs locally in a browser using Node.js and the native HackRF Tools. The viewer decodes PAL and NTSC luminance into a 480 × 240 preview using one field at a time.

## Run on Windows

1. Connect the HackRF in HackRF mode with its WinUSB driver and attach a suitable 5.8 GHz antenna.
2. Install Node.js 22 or later. Download and run the [Radioconda Windows x64 installer (599 MB)](https://github.com/radioconda/radioconda-installer/releases/download/2025.03.14/radioconda-2025.03.14-Windows-x86_64.exe). It includes `hackrf_transfer.exe`, `hackrf_info.exe`, and their DLLs. [HackRF Tools documentation](https://hackrf.readthedocs.io/en/latest/installing_hackrf_software.html)
3. Open **Radioconda Prompt** from the Start menu and run:

   ```bat
   where hackrf_transfer.exe
   hackrf_info
   ```

   The first command prints the executable's full path, typically `<Radioconda install folder>\Library\bin\hackrf_transfer.exe`. The second should list your HackRF One.
4. Start the viewer from the prompt below. Adjust the folder path if you checked out the project elsewhere. The viewer also works from regular PowerShell when Radioconda is installed under `%USERPROFILE%\radioconda`. It locates the executable there automatically.

   ```bat
   cd /d "%USERPROFILE%\hackrf-video-capture"
   node viewer.mjs
   ```

   Open [127.0.0.1:8765](http://127.0.0.1:8765). If port 8765 is already in use, run `set PORT=8766` before starting the viewer and open [127.0.0.1:8766](http://127.0.0.1:8766). No npm install is needed.
5. Check the bands you want under **Scan bands**, then click **Start scan**. For example, leave only R (RaceBand) and L (Low Band) checked to scan their 16 channels. The viewer holds on a channel while it sees sustained horizontal sync, shows a picture when field sync locks, and resumes scanning when sync is lost. For a known transmitter, enter its frequency and click **Tune**. **Demo** previews a synthetic PAL signal without SDR software or hardware.

If you're launching from PowerShell and the tools are outside PATH, set `HACKRF_TRANSFER` to the path reported by `where`:

```powershell
$env:HACKRF_TRANSFER = 'C:\path\to\hackrf_transfer.exe'
node viewer.mjs
```

Keep the matching DLLs with the executable or in its environment.

## Reading the display

- **dBFS** is relative to the HackRF sample range. You can compare readings taken at the same gains.
- **RF detected** means the channel is at least 6 dB above the estimated scan floor. The estimate appears after four channels have readings. **Sync detected** means the decoder found repeated horizontal sync but has yet to decode stable fields. **Video locked** means there was enough field sync to show a picture. Hover over the detection cell to see the sync count and level relative to the scan floor.
- Use **Stop** before changing gain or switching modes. Start with the default 16 dB LNA and 16 dB VGA. A high level with unstable sync can indicate overload. Try reducing gain in that case.
- The browser remembers the selected bands, manual frequency, and gains. Scan moves on after four seconds of sustained horizontal sync without a picture. Manual tuning stays on the selected frequency.
- The scanner visits one channel at a time. Scan finds the first decodable signal it encounters. Use **Tune** to target a specific frequency when several feeds are active.

The viewer supports analog video only. Preview is grayscale and omits audio and color. It captures at 12 MS/s to reduce USB overruns. Picture detail can be limited when the transmitter's occupied bandwidth exceeds the usable receiver bandwidth.

## Debug a channel

Use **Tune** on the transmitter's frequency and let it run for several seconds. Open **Receiver diagnostics** and click **Copy log**. The log shows tuning and stream startup, measured IQ throughput, signal level, horizontal sync run length, vertical pulse candidates, spacing between candidate fields, usable lines, and decoded fields for both signal polarities. Compare candidate spacing to 20 ms for PAL or about 16.68 ms for NTSC. The viewer keeps the latest 200 entries in memory and clears them when you start a new session.

## ELRS control link

The **Control (ELRS)** tab and `tools/elrs-replay.mjs` listen for ExpressLRS LoRa sync packets and show part of the transmitter's binding UID. Both only receive. The decoder is tested against synthetic frames, including reference frames from the independent gr-lora_sdr implementation. It has not been verified against ELRS radio hardware.

### Rates

| Band | Rates | LoRa settings | Result |
|---|---|---|---|
| EU868, FCC915, AU915 | 250 Hz (LR1121 only), 200 Hz (also D50), 100 Hz, 50 Hz, 25 Hz | BW 500 kHz, SF5 to SF9 | UID[4] and UID[5] |
| 2.4 GHz | 500, 250, 150, 50 Hz | BW 812.5 kHz, long interleaver | Frame detection and UID[5] parity only |

The full-resolution (8+ channel) modes, K1000, FLRC and FSK modes are not decoded.

### What can be known

- A sync packet carries `UID[4]` and `UID[5]`. `UID[0..1]` are never on the air, and `UID[2..3]` are not in sync packets. The viewer shows them as `?`.
- With ModelMatch on, the packet carries a modified `UID[5]`. The true value and the model id are recovered from the CRC.
- A value is marked unconfirmed until two packets agree.
- On 2.4 GHz the long-interleaver bit mapping is undocumented, so payloads are not decoded. The transmitter inverts IQ there when `UID[5]` is odd, so detected frames reveal that one bit.

### Sync channel

Sync packets are sent only on the domain's sync channel (FCC915 channel 20 at 915.5 MHz, EU868 channel 6 at 866.425 MHz, AU915 channel 10 at 921.5 MHz, 2.4 GHz channel 40 at 2440.4 MHz), about once every 5 seconds on a connected link. Allow at least a minute. **Auto-detect rate** stays on that channel and tries every rate of the selected band at once. Keep the receiver a few metres from the transmitter and reduce gain if it overloads.

### Capture and replay

To capture on one computer and decode on another, print the receive command for the band (or for one rate with `--rate fcc915-100`):

```
node tools/elrs-replay.mjs --domain FCC915 --show-capture-command
```

Run the printed `hackrf_transfer -r ...` command on the computer with the HackRF, copy `elrs.cs8` over (240 MB per minute below 1 GHz, 390 MB at 2.4 GHz), then:

```
node tools/elrs-replay.mjs elrs.cs8 --domain FCC915 --dump symbols.jsonl
```

`--dump` writes one line per detected frame with rate, sample offset, IQ polarity, frequency offset and raw payload symbol bins, which also works for the undecoded 2.4 GHz rates.

Run the tests with `node --test elrs.test.mjs`.

