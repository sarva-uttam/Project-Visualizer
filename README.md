<h1 align="center">Project Visualizer</h1>

<p align="center"><strong>Give your audio a screen.</strong></p>

<p align="center">
  Turn a podcast excerpt, interview, or voice note into a branded vertical video.<br>
  Drop in an MP3 or M4A, cut it to the good part, and export a 1080 × 1920 MP4.
</p>

<h3 align="center"><a href="https://sarva-uttam.github.io/Project-Visualizer/">▶ Open Project Visualizer</a></h3>

<p align="center"><sub>Runs in your browser · No account required · Your files stay on your device</sub></p>

![Project Visualizer editor showing the portrait preview, the audio timeline, and the settings panel](docs/media/editor.png)

## Made for recordings worth sharing

A good answer from an interview, a sharp moment in a podcast, or an update recorded on your phone can stand on its own. Project Visualizer gives that recording a vertical frame, radio waves that follow the voice, and room for your branding. The finished MP4 is ready to bring into your publishing workflow.

| If you make… | Try it for… |
| --- | --- |
| **Podcasts** | A standout exchange you want listeners to hear before they open the full episode. |
| **Interviews and reporting** | A quote or short exchange with a title and your publication’s logo. |
| **Voice-led updates** | A spoken announcement, commentary clip, or voice note with a consistent visual identity. |

## From recording to portrait video

1. **Drop in an MP3 or M4A.** Split it, cut out what you don't need, and trim the ends.
2. **Set the look and sound.** Choose Black, Green Screen, or your own photo or looping video. Add a title and a logo. Speed the recording up or slow it down, and switch on the Radio Effect for a clear FM broadcast voice.
3. **Preview and export.** Download a **9:16 MP4 at 1080 × 1920, 30 fps** with exactly what you saw and heard.

<table>
<tr>
<td width="38%" align="center"><img src="docs/media/portrait-frame.png" width="250" alt="Exported portrait frame with white radio waves, a title, a green vignette, and a small logo"></td>
<td>

### Waves that follow the voice

Thin layered curves rise with loudness, tighten with a higher voice, and ripple on S and T sounds. In a pause they settle into a flat line.

### A frame you can make your own

Use a plain background or frame your own photo or video. Add a top-left title, a bottom-right trademark, and a bottom vignette. For an even green screen, switch the vignette off.

### Your recording stays on your device

The web app processes your recording and artwork inside the browser. Browser MP4 export requires H.264 and AAC encoding support. The local FFmpeg build is available if your browser cannot export.

</td>
</tr>
</table>

<sub>Images captured from the app using a synthetic conversation and demo branding.</sub>

<details>
<summary><strong>Editor controls</strong></summary>

## Editing the audio

The timeline at the bottom shows the edited recording. Your file is never changed, and every edit can be undone.

| To… | Do this |
| --- | --- |
| Move the playhead | Click the waveform, drag the time ruler, or use the arrow keys |
| Divide a clip in two | **Split at playhead** (S) |
| Remove a part | Drag across the waveform, then **Cut selection** (Delete). The gap closes |
| Select a whole clip | Double-click it |
| Trim a clip | Drag either end. Drag back out to restore what you trimmed |
| Undo / redo | Ctrl+Z / Ctrl+Shift+Z |

Each cut is joined with a 10 ms crossfade so it does not click. Splitting alone changes nothing you hear.

## Speed

0.5× to 2×, for the whole edited recording. With **Preserve pitch** on (the default) the voice keeps its natural pitch. Switch it off and faster sounds higher, slower sounds lower. Your cuts stay on the same words, the playhead stays on the same moment, and all times show the new length.

## Radio Effect

Makes a spoken recording sound like a presenter on a clear FM station: speech EQ up to 15 kHz, a leveller, four-band compression and peak limiting. Words, timing and pitch stay the same, and loudness is matched to the original so you can judge the tone. Switch it on and off or move the slider while playing. 1 is subtle, 100 is the full effect.

## The picture

- **Background.** Black, Green Screen (#00B140), or your own photo (JPG, PNG, WebP) or video (MP4, WebM, up to 500 MB). Zoom with the slider and drag the preview to reposition it. A video starts with your recording, loops if it is shorter, always runs at its normal speed, and its own sound is never used.
- **Bottom vignette.** A dark fade below the waves. Switch it off for an even green screen.
- **Title.** Top left, blank until you type. Long text wraps, then shrinks.
- **Trademark.** Small, bottom right, 85% opacity unless you change it. Transparency is kept.
- **Advanced.** Vignette strength, and the waves' height, width, position, thickness and colour.

Your title, images and settings stay when you open another recording in the same session.

</details>

## Run it locally

Requirements: Node.js 22.18 or newer (tested on 24.20). FFmpeg comes bundled through npm.

```bash
npm install     # first time only; downloads the bundled FFmpeg binary
npm start       # vite build && node server/main.ts → http://localhost:5173
```

Open http://localhost:5173 and drop in a recording. Stop the server with `Ctrl+C`. To use another port, run `PORT=5180 npm start`.

> npm 11 and later block install scripts by default. This project allow-lists only
> `ffmpeg-static` (in `package.json` under `allowScripts`). If the FFmpeg download is
> skipped, run `npm rebuild ffmpeg-static`. To use your own FFmpeg instead, set
> `FFMPEG_PATH=/path/to/ffmpeg`, and optionally `FFPROBE_PATH`.

Other commands:

```bash
npm run dev            # hot-reload development: UI on :5173, API on :5174
npm run build          # build the UI for the local server into dist/
npm run build:pages    # static GitHub Pages build into dist-pages/ (base path /Project-Visualizer/)
npm run preview:pages  # build and preview the static site at http://127.0.0.1:4173/Project-Visualizer/
```

Projects are stored in `data/projects/`. You can delete that folder at any time.

## Two ways to run: local server or in the browser

| | Local (`npm start`) | Static site (`npm run build:pages`) |
| --- | --- | --- |
| Editing, radio effect, preview | In the page | In the page |
| Decoding and MP4 export | Node.js + bundled FFmpeg (libx264 + AAC) | Inside the browser tab (Web Audio, WebCodecs, Mediabunny) |
| M4A import | AAC, Apple Lossless and others FFmpeg can read | Whatever the browser decodes; AAC is tested in Chrome on Windows |
| Background video | Preview: what the browser decodes. Export: FFmpeg | What the browser decodes (WebCodecs) |
| MP4 export | Always available | Needs a browser with a WebCodecs **H.264 and AAC encoder**, such as current Chrome or Edge on Windows or macOS |
| Limits | 30 minutes, 500 MB | 20 minutes, 200 MB |

Both run entirely on your device and nothing is uploaded. If a browser cannot encode H.264 and AAC, the static site says so and disables Export. Use the local FFmpeg workflow instead.

### GitHub Pages

`.github/workflows/deploy-pages.yml` ("Deploy GitHub Pages") builds the static site for `/Project-Visualizer/` and publishes it. It runs **only when started by hand** (Actions → Deploy GitHub Pages → Run workflow), so merging into `main` never publishes anything. Before the first run, set the repository's Pages source to "GitHub Actions" (Settings → Pages).

## Checks

```bash
npm run typecheck                           # TypeScript
npm test                                    # unit + integration tests, including a real MP4 export
npm run test:e2e                            # Playwright: full editor workflow in Chromium + export inspection
npm run fixture                             # regenerate fixtures/conversation.mp3 (synthetic test conversation)
npm run verify:export -- path/to/file.mp4   # inspect an MP4 exported from the fixture
npm run verify:overlays                     # title + trademark placement, trademark opacity and green-screen vignette in real MP4s
node scripts/verify-pages.mjs out rec.m4a   # static build in an installed Chrome, with real codecs (see the file)
```

`verify:export` checks:
- 1080 × 1920, H.264 yuv420p, AAC, 30 fps;
- the video and audio durations, and that both streams start at 0;
- that the waves are flat during the fixture's pause;
- that the line runs edge to edge;
- A/V sync: the waves must rise within 2 frames of the moment sound starts in the exported audio.

The `CI` workflow runs the typecheck, the unit tests and both builds on every pull request.

## How it works

| Part | Where |
| --- | --- |
| Edit list (split, cut, trim, undo) and click-free joins | `src/shared/edits.ts`, `src/shared/render-edit.ts` |
| Speed and pitch | `src/shared/speed.ts` |
| Radio effect | `src/shared/radio.ts`, `src/shared/dsp/` |
| Background video | `src/shared/background-video.ts`, `src/client/video-playback.ts`, `server/video/background.ts` |
| Audio analysis for the waves (loudness, pitch, bands, onsets) | `src/shared/visual.ts` |
| Wave shapes, and the one drawing function used by the preview and both exporters | `src/shared/waves.ts`, `src/shared/draw.ts` |
| Playback, timeline and settings | `src/client/` |
| Audio worker and browser export (WebCodecs + Mediabunny) | `src/client/engine/` |
| Local export (Skia + FFmpeg) and HTTP server (127.0.0.1 only) | `server/` |

The preview and both exporters run the same steps: edit list → speed → radio effect → analysis → drawing. A frame depends only on the audio and its timestamp, so seeking, replaying and exporting all show the same shape.

## Limitations

- **One voice-style effect.** The Radio Effect changes tone and level. It does not change who is speaking or remove background noise.
- **Green Screen and the vignette.** A keyer tuned to #00B140 treats the dark bottom differently. Switch the vignette off to key the whole background. The waves' soft edges blend with the green.
- **Background video formats.** H.264 MP4 and VP8/VP9 WebM are tested in Chrome on Windows. HEVC and AV1 depend on the browser and device. QuickTime `.mov` files are not accepted. HDR phone videos may look flatter in the local export than in the preview, and transparent WebM areas are not kept there.
- **Extreme speeds.** Close to 0.5× or 2× with Preserve pitch on, S sounds and echoes can sound slightly processed.
- **Memory and length.** Audio is held in memory. After a cut, a two-minute recording is ready to play in a second or two; a 20-minute one needs considerably longer.
- **No saved sessions and no automatic clean-up.** Reloading the page starts a new project. Exported MP4s stay in `data/projects/*/exports/` until you delete them.
- **Licensing.** The bundled FFmpeg binary (`ffmpeg-static`) is GPL-licensed because it includes x264. That's fine for personal use. If you plan to sell or distribute this app, review FFmpeg's licensing or use your own FFmpeg build via `FFMPEG_PATH`.
