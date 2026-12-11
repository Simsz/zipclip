## ZippyClip v0.3.0

### New Features
- **Timed Overlay Visibility**: Set `Start` and `End` times (`Show Here`, `Hide Here`, `Jump`, `Full Clip`, or drag directly on timeline timing bars) on HUD zoom overlays, images/watermarks, and text overlays—reflected accurately in both live WebGL/Canvas preview and FFmpeg exports (including across middle cuts and transitions).
- **Animated GIF Overlays**: Drop animated GIFs (explosions, reactions, stingers) onto clips with `ImageDecoder` frame-accurate scrubbing and playback in preview, `Loop GIF` vs `Play Once` mode, one-click `Fit GIF`, and native transparent timed FFmpeg compositing on export.

### Bug Fixes
- Fixed the green completion banner (`Copy File` / `Show in Folder`) failing to stay visible on the very first export when saving to a newly chosen output folder.

---

## ZippyClip v0.2.0

### Export Engine & Performance
- **Smart Hybrid Frame-Accurate Rendering**: Stream-copies untouched segments between keyframes and only GPU/matched-encoder re-encodes the short transition windows around middle cuts (up to 10x-30x faster on large MP4 and MKV clips).
- **Accelerated GPU Pipeline**: Added `-hwaccel auto` hardware decode on full re-encodes (with automatic CPU decode fallback), tiered NVENC/AMF/QSV presets, and streamlined 4K filtergraphs.
- **Fast MKV Opening & Preview Proxy**: Stream-copy container remux for MKV/incompatible containers with 720p proxy fallback, live progress readout, and a `Cancel` button.
- **Resource & Process Hygiene**: Throttled, cancellable background timeline thumbnailing (`BELOW_NORMAL_PRIORITY_CLASS`) and guaranteed cleanup of child `ffmpeg`/`ffprobe` processes on app close.
- **Diagnostic Log**: Added a rotating `zippyclip-debug.log` accessible from the `Log` button in the top bar.

### Editor Features & UX
- **Overlay Shapes, Feathering & Watermarks**: Added custom image watermarks with opacity, `circle` / `square` / `triangle` / `star` overlay shapes, edge feathering, and independent `Shape Angle` rotation controls.
- **Redesigned Layer Inventory**: Drag-and-drop layer reordering with lift-out ghost placeholder, green `FRONT` / red `BACK` bars, hover border indicators, and independent aspect-ratio lock controls.
- **Undo / Redo & Context Menu**: Added history support (`Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`) plus editor-specific right-click actions, replacing leftover browser context options.
- **Timeline & Canvas Ergonomics**: Added timeline zoom minimap bar with scroll-wheel zoom, collapsible cut cards (click on timeline to scroll & expand, click away to collapse), canvas viewport zoom controls, auto-hiding canvas badge, and dark-grey workspace/stage contrast (`#282C34` / `#202020`).
- **Export Workflow & Guardrails**: Separate persistent Explorer folders for Open, Export, and Watermark dialogs; custom output filename option; `Show in Folder` file selection and one-click `Copy File` to clipboard; clear auto-detected Fast Copy / Smart Hybrid status indicator; unsaved-edits confirmation on close/open; and a transparent animated goose loader.

### Bug Fixes
- Fixed Smart Hybrid MP4 bitstream mismatches by writing in-band parameter set tags (`hev1` / `avc3`), zero-B-frame aligned bridges, and matched source color/chroma metadata (`chroma_sample_loc_type`).
- Eliminated GPU decode surface reallocation flashes (`coded_height` mismatch) at cut splices and clip ends on HEVC sources.
- Filtered Open-GOP `CRA+RASL` keyframes during Smart Hybrid keyframe scanning so copied spans never reference frames from trimmed GOPs.
- Fixed 10-bit `checkerboard` (`maskedmerge`) transitions stripping chroma to grayscale (`gbrp10le`) and locked checkerboard matte frame rate to source `r_frame_rate`.
- Stripped inherited source chapters (`-map_chapters -1`) so edited clips report their true trimmed duration rather than the original file length.
- Fixed scientific-notation speed readouts (`1.01e+02x` -> `101x`) and replaced `0 fps • 0x` jumps with phase-aware progress weights and status labels for both remux and export.
- Fixed WebGL preview going black after closing the HUD crop picker or switching windows, and added full-file Windows Media Foundation + FFmpeg decode tests to the test suite.
