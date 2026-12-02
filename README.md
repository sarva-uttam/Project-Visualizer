<h1 align="center">Project Visualizer</h1>

<p align="center"><strong>Give your audio a screen.</strong></p>

<p align="center">
  Turn a podcast excerpt, interview, or voice note into a branded vertical video.<br>
  Drop in an MP3, make it yours, and export a 1080 × 1920 MP4.
</p>

<h3 align="center"><a href="https://sarva-uttam.github.io/Project-Visualizer/">▶ Open Project Visualizer</a></h3>

<p align="center"><sub>Runs in your browser · No account required · Your files stay on your device</sub></p>

![Project Visualizer editor showing the portrait preview, speaker turns, and scene controls](docs/media/editor.png)

## Made for recordings worth sharing

A good answer from an interview, a sharp moment in a podcast, or an update recorded on your phone can stand on its own. Project Visualizer gives that recording a vertical frame, a waveform that follows the speech, and room for your branding. The finished MP4 is ready to bring into your publishing workflow.

| If you make… | Try it for… |
| --- | --- |
| **Podcasts** | A standout exchange you want listeners to hear before they open the full episode. |
| **Interviews and reporting** | A quote or short exchange with a title and your publication’s logo. |
| **Voice-led updates** | A spoken announcement, commentary clip, or voice note with a consistent visual identity. |

## From MP3 to portrait video

1. **Drop in an MP3.** Play it back and optionally mark when each speaker talks.
2. **Set the look.** Choose Black, Chrome Green, or your own artwork. Add a title and a logo, then tune its opacity.
3. **Preview and export.** Watch the waveform scroll with your recording, then download a **9:16 MP4 at 1080 × 1920, 30 fps** with the original audio.

<table>
<tr>
<td width="38%" align="center"><img src="docs/media/portrait-frame.png" width="250" alt="Exported portrait frame with a white waveform, a title, a green vignette, and a small logo"></td>
<td>

### A waveform that follows the recording

Peaks travel across the frame as people speak. Pauses leave flat stretches, and the preview follows playback when you seek or pause.

### A frame you can make your own

Use a plain background or frame your own artwork. Add a top-left title, a bottom-right trademark, and a bottom vignette. For a uniform green screen, set the vignette to zero.

### Your recording stays on your device

The web app processes your MP3 and artwork inside the browser. Browser MP4 export requires H.264 and AAC encoding support. The local FFmpeg build is available if your browser cannot export.

</td>
</tr>
</table>

<sub>Images captured from the app using a synthetic conversation and demo branding.</sub>

<details>
<summary><strong>Editor controls and scene options</strong></summary>

## Workflow

**Import MP3 → mark speaker turns → style the portrait → preview → export**

1. **Import.** Drop an MP3 on the page or choose one. You'll see its filename, its duration and an overview of the audio on the timeline.
2. **Mark speaker turns.** There is one Host, and you can add as many named Guests as you need. You can mark turns in several ways:
   - Drag across the timeline. The turn goes to the speaker chosen under "Mark as".
   - Press **M** at the start of a turn and again at its end while the audio plays.
   - Drag a turn's edge, or type exact start and end times.
   - Use **Split at playhead (S)** or **Delete (Del)**.
   - Change a turn's speaker from its dropdown.
   - Tick **Overlap** where people talk at once.

   Speaker markers organise the timeline: each speaker has a name and a colour, and each card shows how many turns are assigned. They do not change the audio. Playback and export always use the original recording.
3. **Style the portrait.** These are the scene options; the next section describes each one.
4. **Preview.** Press **Play**, or Space. The 9:16 preview follows the audio exactly: pausing freezes it, seeking jumps straight to the new moment, and it stops at the end. Drag the preview to reposition the artwork.
5. **Export.** **Export MP4** shows its progress, can be cancelled, and gives you a download link when it is done. The MP4 is 1080 × 1920, 30 fps, H.264 video with AAC audio. It is drawn with the same code as the preview, so what you see is what you get.

## The portrait

- **Scrolling waveform.** It works like a recording-app timeline:
  - One thin baseline runs the full width of the video, one third up from the bottom.
  - Thin bars, mirrored above and below the line, show the real peak level of the recording, 40 bars per second.
  - New audio enters at the right and older audio scrolls left; about 4 seconds is visible.
  - Loud sounds give tall peaks and quiet sounds small ones. Pauses show as flat gaps.
  - A short straight piece of baseline stays at each edge, and the bars fade into it.
  - You can change the active width, the height from the bottom, the colour, the thickness and the swing.
- **Backgrounds.** **Black**, or **Chrome Green** (#00B140) for chroma keying in your editing software.
- **Bottom vignette.** A shade rising from the bottom edge. It is dark green on Chrome Green and black on Black. It is strongest at the bottom and fades smoothly to nothing just below the lowest point the waveform can reach, so the line and the title are never darkened. At strength 0% the background is a uniform colour, ready for keying.
- **Artwork framing.** Upload a JPG, PNG or WebP image to fill the frame. Zoom it, and drag the preview or use the sliders to choose which part shows. You can replace or remove it at any time.
- **Optional title.** Text at the top left, with line breaks kept. Long text wraps, shrinks, and is finally cut with "…" so it never leaves the frame. Leave it empty for no title. It uses the bundled DejaVu Sans Bold font (`src/assets/fonts/`, Bitstream Vera licence), so it looks the same everywhere.
- **Trademark with adjustable opacity.** Upload a JPG, PNG or WebP logo. It is drawn small at the bottom right, keeping its proportions and transparency. It starts at **85% opacity**; use **Trademark opacity** to change it, up to 100% for full strength.

**Reset scene options** resets the background, vignette, framing, waveform and trademark opacity. It keeps your title and images.

</details>

## Run it locally

Requirements: Node.js 22.18 or newer (tested on 24.20). FFmpeg comes bundled through npm.

```bash
npm install     # first time only; downloads the bundled FFmpeg binary
npm start       # vite build && node server/main.ts → http://localhost:5173
```

Open http://localhost:5173 and drop in an MP3. Stop the server with `Ctrl+C`. To use another port, run `PORT=5180 npm start`.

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
| Decoding, waveform data, MP4 export | Node.js + bundled FFmpeg (libx264 + AAC) | Inside the browser tab (Web Audio, WebCodecs, Mediabunny) |
| MP4 export | Always available | Needs a browser with a WebCodecs **H.264 and AAC encoder**, such as current Chrome or Edge on Windows or macOS |
| Limits | 30 minutes, 500 MB MP3 | 20 minutes, 200 MB MP3 |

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
npm run verify:overlays                     # title + trademark placement, trademark opacity and Chrome Green vignette in real MP4s
```

`verify:export` checks:
- 1080 × 1920, H.264 yuv420p, AAC, 30 fps;
- the video and audio durations, and that both streams start at 0;
- that the newest part of the timeline is flat during the fixture's pause;
- that the line runs edge to edge;
- A/V sync: new peaks must appear at the right end within 2 frames of the moment sound starts in the exported audio.

The `CI` workflow runs the typecheck, the unit tests and both builds on every pull request.

## How it works

| Part | Where |
| --- | --- |
| Waveform data (mono PCM at 8 kHz plus a gated loudness envelope), built once at import | `src/shared/visual.ts` |
| Portrait layout: canvas, waveform position, vignette, framing | `src/shared/scene.ts` |
| Overlay layout (title wrapping, trademark box) | `src/shared/overlay.ts` |
| One drawing function used by the browser preview **and** both exporters | `src/shared/draw.ts` |
| Local export: frames drawn with Skia (`@napi-rs/canvas`) and piped into FFmpeg (libx264 + AAC) | `server/video/export.ts` |
| Browser export: WebCodecs encoders plus Mediabunny (MP4 container), in a Web Worker | `src/client/engine/` |
| Local HTTP server (binds to 127.0.0.1 and rejects requests from other sites) | `server/main.ts` |
| Browser UI (Vite + TypeScript, no framework) | `src/client/` |

Frame *n* of the video shows the scrolling timeline of peak levels ending at time *n*/30. There is one bar per 25 ms slice of the recording, cached once per file. In the browser, the playhead is the audio element's `currentTime`, and animation frames only redraw it. That is why the preview and the export match.

## Limitations

- **Speaker markers are labels.** They say who is talking, but they cannot separate two voices in one track or change how anyone sounds.
- **No voice changing.** Earlier versions had voice presets. They were removed because they could not change a voice convincingly while keeping its pitch, phrasing and clarity. Older speaker data with those settings still loads; the settings are ignored.
- **Chrome Green and the vignette.** At the default strength the bottom of the green frame is clearly darker, and a keyer tuned to #00B140 will treat that area differently. When you need to key out the whole background, set Vignette to 0%.
- **Tested with synthetic speech.** The automatic tests use a generated conversation so that results can be measured. Check the result with your own recordings before publishing.
- **Memory and length.** Audio is held in memory. The 23-second test clip exports in about 12 seconds locally. A 10-minute recording exported in 4 min 22 s in an earlier measurement, about 2.3 times faster than real time.
- **No saved sessions and no automatic clean-up.** Reloading the page starts a new project. Exported MP4s stay in `data/projects/*/exports/` until you delete them.
- **Licensing.** The bundled FFmpeg binary (`ffmpeg-static`) is GPL-licensed because it includes x264. That's fine for personal use. If you plan to sell or distribute this app, review FFmpeg's licensing or use your own FFmpeg build via `FFMPEG_PATH`.
