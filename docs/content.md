# Content projects

The app's own video editor. A project you switch to the **Content** type stops being a code workspace and becomes a talking-clip editor: you add media to a pool, the bundled `video-editing` skill writes a timeline and speaks over it, and you arrange, cut, caption and export the result on the timeline in the same window as the chat - no FilmCraft, no computer of the agent's own.

## Making one

Open **Settings > Projects**, find the project card and pick **Content** in the `Type of project <name>` select (a project starts as **Code**). The tab warns while either prerequisite is missing:

- **Text to speech** enabled - live under Settings > [Voice samples](voice.md).
- **A vision model** under Settings > General - the agent uses it to describe what each frame of your recording shows (the CLI's `ImageDecode` tool).

Saving the switch installs what the skill needs on this computer, into `~/.infer`: the bundled `video-editing` skill and `ffmpeg` in `~/.infer/bin/tools`. The agent transcribes recordings with the `Transcribe` tool, which the gateway serves. Nothing is downloaded again on the next project.

**Gyroflow** is optional and only needed to stabilise camera footage. The app does not install it, so install it once yourself: `brew install --cask gyroflow` on macOS, or, on Linux and Windows, the build from [gyroflow.xyz](https://gyroflow.xyz) with its `gyroflow` command on your `PATH`. A content project's card in Settings > Projects says whether it is found. Stabilising needs a GPU.

## Stabilising camera footage

Ask the agent to stabilise a clip ("stabilise the GoPro clip"). It renders a stabilised copy with Gyroflow, `media/<name>_stabilized.mp4`, and points the clip at it, so the export plays the steady footage and nothing else on the timeline moves. The settings stay on the clip in the timeline file as a Gyroflow preset (`stabilize.preset` - field of view, smoothing, zoom limit, horizon lock): edit the numbers there and press **Redo stabilisation**.

Gyroflow reads the motion the camera recorded in the file, so footage from cameras it reads without syncing works straight away - GoPro 8 and later, DJI, Insta360, Sony and Blackmagic. Another camera goes through the Gyroflow app once: open the clip there, sync it, and save the project next to the clip in `media/` - the agent renders from that project from then on. A file without gyro data, such as a screen recording, is refused.

## The timeline

The editor renders a `<stem>.timeline.json` file in the project directory - `demo.mov` gets `demo.timeline.json`, an agent's first timeline for an untitled project is `main.timeline.json`. One timeline per video. When the project holds several, a select next to the title switches between them. The timeline file is the contract: the agent reads it before every change and writes it back after each step, and your own edits save to the same file a moment after you let go.

- **Media pool** - every video, audio, image and `.cube` LUT file in the project's `media/` folder. **Add recording** picks a file and copies it in. Dropping files from Finder imports them too. Drag a pool file onto a lane to place it, or add a voice clip or caption straight at the playhead with the lane's + button. A LUT stays in the pool and is picked in the grade controls.
- **Tracks** - a lane each for `video`, `audio`, `overlay` and `captions`. Spoken clips on an audio track hold their text and voice, drafts are amber until they have audio, overlays are cards, captions are burned-in text. An audio track's **Voice** dropdown and a captions lane's style menu live on the lane.
- **Preview** - the playhead scrubs, Space plays, and the selected video clip can be dragged and zoomed to frame it, with keyframes for moves. The playhead and play/pause (Space) sit above the lanes.

**Colour grade** - the controls under the preview grade the video clip under the playhead: **Brightness**, **Contrast** and **Saturation** (100% leaves the picture alone), **Hue** in degrees, a **LUT** picked from the pool's `.cube` files with its **LUT intensity**, and **Reset**. **Timeline** switches them to the grade every video clip starts from, and a clip's own values merge over it key by key. The adjustments apply first, then the LUT. The preview and the export draw the same grade, and overlays and captions stay ungraded. Only 3D LUTs load - a 1D or missing `.cube` is flagged under the controls and the clip plays without it. The agent writes the same `grade` objects when you ask it for a look:

```json
{
  "grade": { "lut": "media/teal-orange.cube", "intensity": 0.8, "saturation": 0.9 },
  "tracks": [
    {
      "kind": "video",
      "clips": [
        {
          "id": "v1",
          "src": "media/demo.mov",
          "start": 0,
          "end": 42.3,
          "grade": { "brightness": 1.1, "contrast": 1.2, "saturation": 1, "hue": 0, "lut": "media/warm.cube", "intensity": 1 }
        }
      ]
    }
  ]
}
```

## The timeline's controls

- **Split** - the scissors, or `S` / `Ctrl+B`, cuts every clip under the playhead in two.
- **Undo** / **Redo** - the timeline keeps a checkpoint for every saved edit, yours and the agent's alike. `Ctrl/Cmd+Z` steps back and `Ctrl/Cmd+Shift+Z` forward. Undo stops at a commit made outside the app, so a project that was a git repository before it became a content project keeps its history.
- **Add voice** / **Redo drafts** - the sparkles asks the agent to voice the video (or re-speak the clips you edited, and render the draft stabilised clips again), see [Voice](voice.md).
- **Redo stabilisation** - in the inspector of a stabilised clip (labelled `(stabilised)` on its lane), marks it draft and asks the agent to render it again with its preset as it is now. Both halves of a split clip share one stabilised file, so redoing one half changes the other.
- **Add captions** - asks the agent to write a captions track from the spoken clips or the recording's transcript.
- **Export** - renders the frame size set on the toolbar (`1920x1080`, `1080x1920` for vertical, `1350x1350` for square) with ffmpeg to `export/<output>` in the project, with progress and a **Cancel** button. It needs a full ffmpeg with H.264 encoding. The bundled one has it.

Overlay cards are HTML compositions rendered with HyperFrames. [Avatars](avatars.md) covers talking-avatar clips, and [examples/voiceover](../examples/voiceover) walks a recording through to an exported MP4, token-free in mock mode.
