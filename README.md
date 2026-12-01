# Conversation Visualizer

Turn a conversation MP3 into a **1080 × 1920 (9:16) MP4** with a speech-reactive
waveform, your own background artwork, and optional per-speaker voice processing.
Everything runs on your computer: no account, API key, or hosted service.

## Run it

Requirements: Node.js 22.18+ (tested on 24.20). FFmpeg is bundled through npm.

```bash
npm install          # first time only; downloads the bundled FFmpeg binary
npm start            # builds the UI and serves it at http://localhost:5173
```

Open http://localhost:5173 and drop in an MP3.

> npm 11+/12 blocks install scripts by default. This project allow-lists only
> `ffmpeg-static` (in `package.json` → `allowScripts`). If the FFmpeg download is
> skipped, run `npm rebuild ffmpeg-static`. To use your own FFmpeg instead, set
> `FFMPEG_PATH=/path/to/ffmpeg` (and optionally `FFPROBE_PATH`).

Development mode with hot reload: `npm run dev`. It runs the UI on :5173 and the
API on :5174.

Stop the server with `Ctrl+C`. Projects are stored in `data/projects/`, and you
can delete that folder at any time.

## Using it

1. **Import.** Drop or choose an MP3. You'll see its filename and duration, and a timeline.
2. **Speakers.** There is one Host plus any number of named Guests.
   - Host: optional **Broadcast** preset (gentle EQ, 2.5:1 compression, de-essing).
   - Guests: **Man / Woman / Child** preset with an **Intensity** slider.
   - **Bypass** keeps any speaker's original voice.
   - **▶ Hear** plays that speaker's first turn, processed.
3. **Turns.** Mark turns in any of these ways:
   - Drag across the timeline (it uses the "Mark as" speaker).
   - Press **M** at a turn's start and again at its end.
   - Drag a turn's edge, or type exact times, to adjust it.
   - Use **Split at playhead (S)** or **Delete (Del)**.
   - Change a turn's speaker from its dropdown.
   - Audio that isn't marked stays in the original voice.
   - Tick **Overlap: keep original** where people talk over each other.
4. **Compare.** Switch **Processed / Original** (or press **A**) while playing. Playback continues from the same moment.
5. **Canvas.**
   - Background: **Black** or **Chrome Green** (#00B140, a chroma-key green).
   - Artwork: upload JPG, PNG, or WebP, or replace it at any time. Zoom it, and drag the preview to reposition it.
   - Vignette strength, and waveform width, height from the bottom, colour, thickness, and swing.
6. **Export.** **Export MP4** shows progress, can be cancelled, and gives a download link when done. Errors show FFmpeg's message.

## How it works

| Part | Where |
| --- | --- |
| Voice processing (FFmpeg `rubberband`, `acompressor`, `deesser`, EQ), per turn, level-matched, peak-limited, 30 ms crossfades | `server/audio/` |
| Waveform data (gated loudness + 6-band balance), stored once per processed render | `src/shared/visual.ts` |
| One drawing function used by **both** the browser preview and the export | `src/shared/draw.ts` |
| Export: frames drawn with Skia (`@napi-rs/canvas`) and piped into FFmpeg (libx264 + AAC) | `server/video/export.ts` |
| Local HTTP server (binds to 127.0.0.1, rejects other sites' requests) | `server/main.ts` |
| Browser UI (Vite + TypeScript, no framework) | `src/client/` |

The waveform for frame *n* is computed from the processed audio at time *n/30*,
so the animation stays in sync after edits and seeks, and the preview matches
the export.

Guest presets move the voice from its **detected** pitch toward a typical pitch
for the preset. The change is capped (Man ±4, Woman ±5, Child ±4.5 semitones),
and formants move only about half as far. A voice already close to the target
barely changes, which avoids squeaky or cartoon results.

## Checks

```bash
npm run typecheck    # TypeScript
npm test             # 85 unit + integration tests (includes a real MP4 export)
npm run test:e2e     # Playwright: full UI workflow + export inspection
npm run fixture      # regenerate fixtures/conversation.mp3 (synthetic test conversation)
npm run verify:export -- path/to/file.mp4   # inspect an export made from the fixture
```

`verify:export` checks:
- 1080×1920, H.264 yuv420p, AAC, 30 fps
- video and audio durations, and that both streams start at 0
- that the waveform is perfectly flat during the fixture's pause
- A/V sync: the first frame where the waveform moves must line up with the moment sound starts in the exported audio, within 2 frames

## Limitations

- **Mixed recordings only.** Labels say *who* is talking, but they cannot separate two voices in one track. Overlapping speech can only be left unprocessed.
- **Voice presets are disguise-level, not voice cloning.** A deep adult voice won't become a convincing child; the change is kept small on purpose. Very noisy or music-backed speech may give a less reliable pitch estimate and a less natural shift.
- **Tested with synthetic speech.** The automatic tests use a generated conversation with known pitches, so results can be measured. Please listen with your own recordings before publishing, and adjust Intensity if needed.
- **Memory and length.** Audio is processed in memory. Recordings over 30 minutes are refused with a message asking you to trim them. Measured on a 10-minute stereo recording with 156 turns (16-core machine, 7 GB RAM):

  | | |
  | --- | --- |
  | Peak server memory | 1.3 GB |
  | First processing | 20 s |
  | Re-processing after an edit | 8 s |
  | Export | 4 min 22 s (≈2.3× faster than real time) |

  The 23-second test clip re-processes in well under a second and exports in about 12 seconds.
- **Every edit re-processes the whole recording.** Unchanged turns are cached, but the full file is re-assembled each time. On long recordings, wait for "Processed audio up to date" before listening to a change.
- **Uploads** are limited to 500 MB (MP3) and 40 MB (artwork).
- **No saved sessions, no automatic clean-up.** Reloading the page starts a new project, and turns and settings are not restored. Exported MP4s stay in `data/projects/*/exports/` until you delete them.
- **Chrome Green and the vignette.** The vignette darkens the green, so set Vignette to 0 if you plan to chroma-key the video.
- **Licensing.** The bundled FFmpeg binary (`ffmpeg-static`) is GPL-licensed because it includes x264. That's fine for personal use. If you plan to sell or distribute this app, review FFmpeg's licensing or use your own FFmpeg build via `FFMPEG_PATH`.
