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
