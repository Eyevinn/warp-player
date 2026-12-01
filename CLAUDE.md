# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

### Development

```bash
# Install dependencies
npm install

# Start development server (HTTPS on port 8080)
npm start
# or
npm run dev

# Build for production
npm run build

# Run tests
npm test

# Run a specific test
npx jest src/buffer/mediaBuffer.test.ts

# Lint code
npm run lint

# Fix linting issues
npm run lint:fix

# Check code styling
npm run pretty

# Fix code formatting issues
npx prettier --write <files>
# or for all files:
npx prettier --write --ignore-unknown .

# Type checking
npm run typecheck
```

### Git Hooks

The project has pre-push hooks that automatically run before pushing:

- TypeScript type checking
- ESLint
- Jest tests

These ensure code quality before changes are pushed to the repository.

## Project Overview

WARP Player is a browser-based TypeScript implementation of a media player,
using the MOQ Transport protocol via WebTransport. It supports MOQ Transport
draft-22 and draft-18 (negotiated through WebTransport ALPN) and uses the
MSF/CMSF catalog format
(draft-ietf-moq-msf-02 / the CMSF editor's copy) to discover media tracks.

Playback runs through one of two interchangeable render pipelines selected
per session:

- **MSE / CMAF** for `packaging: "cmaf"` and `packaging: "locmaf"` tracks,
  with optional EME for encrypted content (Widevine, PlayReady, FairPlay,
  ClearKey). LOCMAF objects are expanded into standard CMAF chunks (the
  draft's canonical reconstruction) before being appended to the
  `SourceBuffer`.
- **WebCodecs / LOC** for `packaging: "loc"` tracks (draft-ietf-moq-loc-04),
  clear content only, supporting AVC, HEVC, and AV1 video plus AAC and Opus
  audio.

Both pipelines implement a common `IPlaybackPipeline` interface so the
buffer-control loop, latency reporting, mute toggle, and namespace selector
work uniformly regardless of which engine is active.

### Project Structure

The project follows the Eyevinn TypeScript project template structure:

```
warp-player/
├── src/
│   ├── transport/        # MOQ protocol implementation (draft-22, draft-18)
│   │   ├── client.ts     # WebTransport client, session establishment
│   │   ├── session18.ts  # Control stream pair, request streams, stream router
│   │   ├── messages18.ts # Control messages and their framing, per draft
│   │   ├── wire18.ts     # KVPs, Message Parameters, location filters
│   │   ├── vi64.ts       # MOQT variable-length integers (draft-18 §1.4.1)
│   │   ├── fetchstream.ts # FETCH response stream reader
│   │   ├── tracks.ts     # Track subscription and data streams
│   │   └── version.ts    # Draft version constants and ALPN strings
│   ├── buffer/           # CMAF segment buffering for the MSE pipeline
│   │   ├── mediaBuffer.ts         # CMAF segment parsing
│   │   └── mediaSegmentBuffer.ts  # Buffer management for MSE
│   ├── loc/              # LOC payload helpers for the WebCodecs pipeline
│   │   ├── avc.ts        # AVC NALU walker, AVCDecoderConfigurationRecord
│   │   ├── hevc.ts       # HEVC NALU walker, HEVCDecoderConfigurationRecord
│   │   ├── av1.ts        # AV1 OBU walker, sequence-header / keyframe detection
│   │   ├── aac.ts        # AAC AudioSpecificConfig from catalog metadata
│   │   ├── opus.ts       # Opus ID-header (OpusHead) builder
│   │   └── extensions.ts # LOC extension-header parsing (capture timestamps)
│   ├── locmaf/           # LOCMAF (compact CMAF packaging) for MSE pipeline
│   │   ├── locmaf.ts     # Version-gating wrapper used by player.ts
│   │   ├── vi64.ts       # Re-export of transport/vi64 (the canonical codec)
│   │   └── v03/          # 0.3 and 0.4 codec: decoder, canonical reconstruction
│   ├── overlay/          # Timed-text overlay seam and its renderers
│   ├── subtitles/        # Text subtitle tracks: CMAF/LOCMAF samples, TTML
│   │                     #   (imscJS), WebVTT, paint-model receiver, stats
│   ├── pipeline/         # Pluggable render pipelines
│   │   ├── index.ts                # IPlaybackPipeline + capability matrix
│   │   ├── msePipeline.ts          # MSE/CMAF pipeline (with optional EME)
│   │   └── webcodecsLocPipeline.ts # WebCodecs/LOC pipeline (clear only)
│   ├── warpcatalog.ts    # MSF/CMSF catalog types and parsing
│   ├── player.ts         # Core player: catalog → tracks → pipeline
│   ├── browser.ts        # Browser entry point and UI handling
│   └── index.html        # HTML template and UI components
├── FINGERPRINT.md        # Documentation for fingerprint feature
├── tsconfig.json         # TypeScript configuration
├── tsconfig.base.json    # Base TypeScript configuration
├── webpack.config.js     # Webpack configuration
├── jest.config.js        # Jest test configuration
├── package.json          # Project dependencies and scripts
└── .github/              # GitHub Actions workflows
    └── workflows/
        ├── ci.yml              # Main CI workflow (lint, test, build)
        ├── commitlint.yml      # Commit message linting
        └── dependency-review.yml # Security checks for dependencies
```

### Core Architecture

The transport is MOQ Transport draft-22 or draft-18, selected by the
WebTransport ALPN string `moqt-22` or `moqt-18`. From draft-17 the ALPN _is_
the version negotiation -- SETUP carries no version field -- so the player
offers both (or the one picked in the UI or with `?draft=`) and speaks
whichever the server chose for the whole session. The `*18.ts` modules hold
the codec for both drafts; where draft-22 differs (the parameter registry,
LOCATION_FILTER's encoding, FETCH's range, GOAWAY, PUBLISH_STATE_NOTIFY) they
take the session's `Version`.

For the catalog, the specification used is MSF (draft-ietf-moq-msf-02)
with CMSF for CMAF and LOCMAF packaging, as in the CMSF editor's copy
(https://moq-wg.github.io/cmsf/draft-ietf-moq-cmsf.html; the last published
revision is draft-ietf-moq-cmsf-01, and CMSF is slow to publish). LOC
packaging follows draft-ietf-moq-loc-04.

The codebase is organized into several key modules:

1. **Transport Layer**:
   - Located in `src/transport/`
   - Handles WebTransport connection and MOQ protocol implementation
   - Manages bidirectional control streams and unidirectional data streams
   - Implements client-server setup messaging, track subscription, and data reception

2. **Catalog Layer**:
   - Located in `src/warpcatalog.ts`
   - Parses MSF/CMSF catalogs, including delta updates, content protection,
     and namespace inheritance for tracks that omit an explicit namespace

3. **Buffer Layer (MSE)**:
   - Located in `src/buffer/`
   - Processes incoming media segments (CMAF format)
   - Parses segments and extracts timing information
   - Manages buffering of media segments for the MSE `SourceBuffer`

4. **LOC Layer (WebCodecs)**:
   - Located in `src/loc/`
   - Walks length-prefixed NALUs for AVC/HEVC and synthesizes
     `VideoDecoderConfig.description` (avcC / hvcC) on parameter-set changes;
     walks raw AV1 OBUs (self-delimiting, LEB128 sizes) and detects keyframes
     via the in-band sequence-header OBU (AV1 needs no `description`)
   - Synthesizes `AudioDecoderConfig.description` for AAC (AudioSpecificConfig)
     and Opus (OpusHead) from catalog metadata
   - Parses MoQ Object extension headers to extract LOC capture timestamps

5. **Pipeline Layer**:
   - Located in `src/pipeline/`
   - Defines `IPlaybackPipeline` (`engine`, `setup`, `routeObject`,
     `getLatencySnapshot`, `setBufferConfig`, `setPlaybackRate`,
     `setMuted`, `dispose`) — the common surface used by `player.ts`
   - `MsePipeline` owns the `MediaSource`, `SourceBuffer`s, and (eventually)
     `MediaKeys` / EME state for CMAF tracks
   - `WebCodecsLocPipeline` owns the `VideoDecoder` / `AudioDecoder`,
     a canvas overlay on the `<video>` element, and a wallclock-anchored
     `requestAnimationFrame` render loop synchronized with a single
     `AudioContext` schedule
   - `engineSupports` / `defaultEngineForTracks` / `resolveEngine` encode
     the (engine × packaging × encryption) capability matrix

6. **Player Integration**:
   - Located in `src/player.ts` and `src/browser.ts`
   - Selects the pipeline based on the user's "Render engine" choice
     (`auto` / `mse` / `webcodecs`) and the selected tracks' packaging
   - Filters the namespace selector so namespaces incompatible with the
     active engine (or with ClearKey when unsupported) dim out
   - Drives a buffer-control loop that adjusts playback rate via
     `IPlaybackPipeline.setPlaybackRate` for either engine
   - Renders the engine legend overlay (namespace, engine, DRM, video/audio
     track names)

### Key Components

1. **Client** (`src/transport/client.ts`):
   - Main entry point for establishing WebTransport connections
   - Handles connection setup, track subscription, and message routing
   - Negotiates draft-22 (`moqt-22`) or draft-18 (`moqt-18`) via ALPN

2. **TrackAliasRegistry** (`src/transport/trackaliasregistry.ts`):
   - Manages mappings between track namespaces, names, and aliases
   - Tracks registration of callbacks for data objects

3. **TracksManager** (`src/transport/tracks.ts`):
   - Opens a request stream per subscription and reads its responses
   - Handles incoming unidirectional data streams routed to it by
     `UniStreamRouter` (subgroup headers, FETCH_HEADER, PADDING)
   - Processes and routes incoming data objects to registered callbacks
   - Surfaces MoQ Object extension headers (used by LOC for capture
     timestamps) on `MOQObject.extensions`

4. **WarpCatalogManager** (`src/warpcatalog.ts`):
   - Parses MSF/CMSF catalogs (full and delta) and applies catalog-level
     namespace inheritance
   - Looks up tracks by namespace + name + role for subscription

5. **IPlaybackPipeline** (`src/pipeline/index.ts`):
   - Common interface for both render engines
   - Capability matrix functions (`engineSupports`, `engineCanPlayTracks`,
     `defaultEngineForTracks`, `resolveEngine`) determine which engine
     plays a given (packaging, encrypted) combination

6. **MsePipeline** (`src/pipeline/msePipeline.ts`):
   - Owns the `MediaSource` / `ManagedMediaSource`, `SourceBuffer`s, and
     the segment + box parsers that feed them
   - Targeted to also own `MediaKeys` / EME state in upcoming phases

7. **WebCodecsLocPipeline** (`src/pipeline/webcodecsLocPipeline.ts`):
   - Owns `VideoDecoder` / `AudioDecoder`, the overlay canvas, the
     `AudioContext`, and the wallclock-anchored render loop
   - Re-configures decoders on parameter-set changes (SPS/PPS for AVC;
     VPS/SPS/PPS for HEVC); audio decoders are configured once from
     catalog metadata
   - Mute is implemented through a `GainNode` between every
     `AudioBufferSourceNode` and the destination

8. **MediaBuffer** (`src/buffer/mediaBuffer.ts`):
   - Parses CMAF initialization and media segments
   - Extracts timing information for media synchronization

9. **MediaSegmentBuffer** (`src/buffer/mediaSegmentBuffer.ts`):
   - Manages the queue of media segments with timing information
   - Provides interfaces for appending to `SourceBuffer` for playback

10. **LOC helpers** (`src/loc/`):
    - `avc.ts` / `hevc.ts` — walk length-prefixed NALUs, extract parameter
      sets, build `VideoDecoderConfig.description` (avcC / hvcC), and
      detect IDR / IRAP keyframes
    - `av1.ts` — walk raw self-delimiting OBUs, detect keyframes via the
      in-band sequence-header OBU, and extract the sequence header for
      decoder (re)configuration; AV1 feeds the whole temporal unit to the
      decoder with no `description`
    - `aac.ts` — build AudioSpecificConfig from catalog `samplerate`,
      `channels`, and `mp4a.OO.A` codec strings
    - `opus.ts` — build the `OpusHead` ID Header from catalog metadata
    - `extensions.ts` — parse Object Properties (draft-16's extension
      headers): a KVP list with vi64 varints and _delta-encoded_ types,
      reading LOC property `0x10` (capture timestamp in microseconds since
      the Unix epoch). The codepoint has moved twice: off `0x06`, which
      MOQT's Properties registry gives to SUBGROUP_DELIVERY_TIMEOUT (Track
      scope only), to `0x0A` in draft-ietf-moq-loc-03, then to `0x10` in
      draft-04 as the registry table settled

11. **LOCMAF helpers** (`src/locmaf/locmaf.ts`, `src/locmaf/v03/`):
    - LOCMAF packaging versions **0.3** and **0.4** are supported;
      `LOCMAF_SUPPORTED_VERSIONS` is `{"0.3", "0.4"}`. `locmaf.ts` is a
      thin version-gating wrapper over `v03/`: `locmafTrackVersion` reads
      the `version` key of the track's `packagingMetadata`, or else the
      `locmafVersion` field that 0.3 used, and refuses a
      `packagingMetadata` without a `version` key.
    - One codec handles both versions, which differ in two places only:
      0.4 carries the mfhd sequence number (field IDs 18 and 20, which a
      0.3 track skips as unknown), and gives a video track without an
      edit list `trun` version 1 in every chunk (0.3: only a chunk with a
      negative composition-time offset). `InitContext.version` selects
      the behavior.
    - **Codec** (`v03/decoder.ts`, `v03/reconstruct.ts`, `v03/types.ts`):
      the normative spec is the IETF draft
      [draft-einarsson-moq-locmaf](https://datatracker.ietf.org/doc/draft-einarsson-moq-locmaf/);
      the Go module github.com/Eyevinn/locmaf is the reference
      implementation these files mirror. Init data is raw CMAF. An
      Object payload is an element sequence (genBox 1 / full header 2 /
      delta header 3 / rawBoxes 4) using MOQT vi64 varints
      (`src/locmaf/vi64.ts` — NOT the RFC 9000 varint), the even-scalar /
      odd-length-prefixed parity rule, full 32-bit sample*flags, and a
      derived-only delta BMDT. The decoder yields \_effective values*;
      `reconstruct.ts` hand-writes the draft's canonical CMAF chunk
      (mfhd/tfhd/tfdt/trun + regenerated `saiz`/`saio`/`senc` for
      protected tracks). `mfhd.sequence_number` is the decoded value in
      0.4; in 0.3 it is the MoQ group id during playback (0 in
      golden-vector comparison).
    - Conformance: `v03/vectors.test.ts` runs the golden-vector ladder
      against the sibling `../locmaf/testdata/vectors` corpus (decode →
      effective JSON → byte-exact canonical chunk), at the packaging
      version each case's manifest names; it skips when the corpus is
      absent. `LOCMAF_VECTORS_DIR` points it at another corpus, e.g. the
      0.3 one of locmaf v0.2.1 in the Go module cache.

## Technical Notes

1. The implementation supports MOQ Transport draft-22 and draft-18, with the MSF/CMSF catalog format (draft-ietf-moq-msf-02 / the CMSF editor's copy) and LOC packaging (draft-ietf-moq-loc-04).
2. WebTransport is available in Chrome 87+, Edge 87+, Firefox, and Safari 26.4+. The WebCodecs render engine additionally requires WebCodecs (Chrome 94+, Edge 94+, Safari 16.4+, Firefox 130+).
3. The client uses MSB (Most Significant Byte) 16-bit length fields for control messages.
4. Media data is delivered either as CMAF (ISO BMFF) — including the LOCMAF packaging, which is expanded back into CMAF chunks before MSE append — for the MSE pipeline, or as raw codec payloads (length-prefixed AVC/HEVC NALUs, raw AV1 OBU temporal units, raw AAC access units, raw Opus packets) for the WebCodecs pipeline.
5. Control messages travel on a _pair_ of unidirectional streams (one per direction); each request -- SUBSCRIBE, FETCH, PUBLISH_NAMESPACE -- owns a bidirectional stream, and ending it is what ends the request: a FIN in draft-18, a reset (RESET_STREAM plus STOP_SENDING) in draft-22, where a FIN is not a cancellation. There is no UNSUBSCRIBE or UNANNOUNCE message in either draft.
6. Draft-22 has no Joining FETCH. The catalog join subscribes from the Next Object and asks for a fill of the current group in FILL_PARAMETERS; the fill arrives on a FETCH_HEADER stream carrying the SUBSCRIBE's Request ID. A fill that is refused, empty, or missing after three seconds is replaced by a standalone FETCH of that group.
7. The player should work fine towards https://github.com/Eyevinn/moqlivemock/cmd/mlmpub as a source.
8. Encrypted content always flows through the MSE engine; production browsers do not expose Encrypted WebCodecs.
9. The project follows the Eyevinn code quality standards with:
   - Conventional commits using commitlint
   - Prettier for code formatting
   - ESLint for code linting
   - TypeScript strict type checking

## Recent Features

### MSF/CMSF Catalog Format

- Catalog parsing follows draft-ietf-moq-msf-02 with CMSF as in its
  editor's copy, for CMAF and LOCMAF packaging
- Tracks identify their payload format via the `packaging` field
  (`"cmaf"`, `"locmaf"`, `"loc"`, ...). LOCMAF tracks additionally
  advertise their packaging version, as `packagingMetadata: "version=0.4"`
  (draft-ietf-moq-msf-02) or, for 0.3, `locmafVersion`, which the receiver
  gates on.
- Initialization data lives in a catalog-level `initDataList`; each track
  points at an entry by `initRef` (draft-ietf-moq-msf-02). A CMAF track and
  its LOCMAF counterpart share one entry. Resolve via
  `WarpCatalogManager.getInitData(track)`, which reads only `inline`
  entries (not draft-02's `track-property` / `object-property` types).
- The catalog `version` is a JSON string: `"draft-02"`, or for an MSF
  draft-01 publisher `"draft-01"` or `"1"` (draft-ietf-moq-msf-01's
  examples use `"1"` while its Section 5.1.1 prose recommends `draft-XX`);
  see `MSF_SUPPORTED_VERSIONS` in `src/warpcatalog.ts`. Section 5.1.1
  forbids parsing a version the subscriber does not understand, so anything
  else is rejected.
- Track namespaces are '/'-joined strings of 1-32 non-empty fields, and
  track names are non-empty; a malformed one makes the catalog invalid.
  Tracks that omit `namespace` inherit the catalog track's namespace, and a
  declared one replaces it (draft-02 Section 5.2.2).
- A delta update has a `deltaUpdate` array of `{op, tracks}` operations
  (`add`, `remove`, `clone`, `update`) and no `version` or `tracks`;
  `WarpCatalogManager` applies it to a copy of the current catalog, and an
  illogical operation rejects the whole delta. Given the catalog object's
  MoQ group, a delta applies only within the group of its independent
  catalog, and objects of an older group are ignored (draft-02 Section 5),
  since groups arrive on separate streams.
- The catalog subscription is sent with SUBSCRIBER_PRIORITY 0, ahead of the
  media tracks at the default 128 (draft-02 Section 5).
- Not supported from draft-02: the `object` stream mapping of LOC tracks
  (the pipeline does not reorder objects), MSF_COMPRESSION, catalogs that
  reference other catalogs, and init data in MOQT properties.
- Content protection is signaled through the `contentProtections` array
  at the catalog root and referenced by `contentProtectionRefIDs` on
  individual tracks (CMSF ContentProtection signaling)

### LOCMAF Packaging

LOCMAF is a compact CMAF packaging used by mlmpub to cut bytes on the
wire while staying compatible with the MSE pipeline. Packaging versions
**0.3** (draft-01) and **0.4** (draft-02) are supported (`LOCMAF_SUPPORTED_VERSIONS`);
`src/locmaf/locmaf.ts` is a thin version-gating wrapper over
`src/locmaf/v03/`, one codec for both:

- Routed through the MSE engine only (LOCMAF is unsupported on the
  WebCodecs engine — see the capability matrix in `src/pipeline/index.ts`)
- **Codec** (`src/locmaf/v03/`) — specified by the IETF draft
  [draft-einarsson-moq-locmaf](https://datatracker.ietf.org/doc/draft-einarsson-moq-locmaf/),
  mirroring the Go reference module github.com/Eyevinn/locmaf. Init data
  is raw CMAF (handed to MSE unchanged). Objects are element sequences
  (genBox / full header / delta header / rawBoxes) of (field_id, value)
  pairs under the parity rule, encoded with MOQT vi64 varints; sample
  flags travel as full 32-bit values and a delta chunk's BMDT is always
  derived from the in-group state. Version 0.4 adds the mfhd sequence
  number (IDs 18 and 20) and gives a video track without an edit list
  `trun` version 1 in every chunk
- The decoder produces the draft's _effective values_; the canonical
  reconstruction hand-writes `moof+mdat` bytes — including regenerated
  `saiz`/`saio`/`senc` for protected tracks (ClearKey/ECCP) — so the
  existing MSE `MediaBuffer` / `MediaSegmentBuffer` code path is reused
  unchanged, and the same bytes are golden-vector conformant against
  the reference corpus

### WebCodecs LOC Pipeline

The player has a second render engine that decodes LOC-packaged tracks
directly with WebCodecs:

- Selectable from the UI ("Auto" / "MSE (CMAF)" / "WebCodecs (LOC)")
- Capability matrix in `src/pipeline/index.ts` decides which engine can
  play a given (packaging, encryption) combination; Auto picks MSE for
  CMAF / encrypted content and WebCodecs for clear LOC content
- Video codecs supported today: AVC (H.264), HEVC (H.265), and AV1.
  For AVC/HEVC parameter sets are extracted from each access unit and the
  decoder is reconfigured whenever VPS / SPS / PPS bytes change. AV1 objects
  are raw OBU temporal units fed to the decoder unchanged (no `description`);
  keyframes are detected by the in-band sequence-header OBU, which also
  drives reconfiguration when it changes
- Audio codecs supported today: AAC-LC and Opus. AudioSpecificConfig
  (AAC) and OpusHead (Opus) are synthesized from the catalog metadata
  and passed as `AudioDecoderConfig.description`
- Render strategy: a canvas overlays the `<video>` element; a wallclock-
  anchored `requestAnimationFrame` loop draws `VideoFrame`s whose
  presentation time is at or before the playhead
- Audio strategy: one `AudioContext` for the session, decoded
  `AudioData` is converted to an `AudioBuffer` and scheduled on a fresh
  `AudioBufferSourceNode` against the same wallclock anchor used by the
  video render loop; a shared `GainNode` implements mute
- Capture timestamps travel in MoQ Object Properties as LOC property
  `0x10` (microseconds since the Unix epoch); see
  `src/loc/extensions.ts`

### Render Engine Selector and Namespace Filter

- The "Render engine" dropdown lets the user force MSE or WebCodecs (or
  leave it on Auto). Engine choice changes re-render the namespace
  selector so namespaces incompatible with the chosen engine — or with
  ClearKey when the browser does not support it — dim out and become
  unselectable.
- An "Engine legend" overlay on the player surface shows the active
  namespace, render engine, DRM system, and selected video / audio
  track names while playback is active.

### Text Subtitles

- Subtitle tracks (`role: "subtitle"`) never go to MSE. `src/subtitles/`
  reads the samples of each object itself — CMAF chunks directly, LOCMAF
  objects through the LOCMAF decoder's effective values — and feeds cues to a
  "cues" channel of the overlay seam, rendered by
  `src/overlay/renderers/subtitles.ts`.
- TTML goes through imscJS 2 (npm `imsc`, as in dash.js): `fromParser` +
  `generateISD` per document, `renderHTML` to paint. Import its modules one
  by one (`imsc/doc.js`, `isd.js`, `html.js`, `dom_to_parser.js`): `html.js`
  reads `window` when it loads, so only `player.ts` may import it, and the
  tests run in node. `src/types/imsc.d.ts` declares them, since imscJS's own
  generated declarations are stricter than its code. imscJS reads the XML
  through the browser's `DOMParser`; `jest.environment.mjs` lends the tests
  jsdom's.
- The paint-model formats `stpc` and `wvtc`
  (github.com/Eyevinn/paint-model-subtitles) are gated on the `stsd` sample
  entry, never the codecs string. `ttmn`/`vttn` are whole-sample 8-byte
  boxes meaning "no change"; `ttmb` carries a `<body>` to splice into the
  group's first document. Dependent samples never cross a MoQ group.
- One text choice at a time: the Subtitles / CC selector holds Off, CC1 (the
  in-band CTA-608 captions, listed when a video track advertises them) and the
  subtitle tracks, and the CC button is a shortcut for it. The rules (what
  the button turns on, carrying a choice across catalogs) are pure functions
  in `src/subtitles/textSelection.ts`; `Player.textSelection` is the intent,
  and CC1 availability is judged by the playing video track, or before
  playback by the selected one.
- Cue payloads are interned by content, so a cue restated in every 40 ms
  chunk is one object and the overlay paints it once.
- `test/media-files/subtitles/` holds real `mlmpub` output for every format
  and packaging; see its README.

### Mute Toggle

- A "Mute / Unmute" button next to Start / Stop controls audio for both
  pipelines. The MSE pipeline uses the `<video>` element's `muted`
  attribute; the WebCodecs pipeline drives a shared `GainNode`. Both
  start muted to match the legacy `<video muted>` UX.

### Draft-22 and Draft-18

- The transport speaks MOQ Transport draft-22 (`moqt-22`) and draft-18
  (`moqt-18`), the two drafts the IETF 127 hackathon targets, and nothing
  else. Drafts 14 and 16 were dropped for the same reason `moqtransport`
  dropped them: the wire below the ALPN changed enough -- a different
  variable-length integer encoding (vi64), a control stream _pair_ in place
  of one bidirectional stream, and a bidirectional stream per request --
  that carrying them would mean maintaining a second codec rather than
  branching a few fields. Draft-18 to draft-22 is the branching kind.

### Fingerprint Support for Self-Signed Certificates

The player supports connecting to servers with self-signed certificates by providing a fingerprint URL:

- The `Player` constructor accepts an optional `fingerprintUrl` parameter
- The fingerprint is fetched from the URL and used for WebTransport connection
- This feature is useful for development environments
- See `FINGERPRINT.md` for detailed documentation

Note: The fingerprint feature was added to the Player class but the UI has been simplified to only show the server URL field.

## CI/CD

The project uses GitHub Actions for continuous integration:

1. **CI Workflow** (`ci.yml`):
   - Runs on push to main and pull requests
   - Tests on Node.js 22.x and 24.x
   - Runs ESLint, Prettier checks, TypeScript type checking
   - Builds the project and uploads artifacts
   - Uploads test coverage to Codecov

2. **Commit Linting** (`commitlint.yml`):
   - Validates commit messages follow conventional commit format
   - Runs on pull requests

3. **Dependency Review** (`dependency-review.yml`):
   - Security checks for dependencies
   - Runs on pull requests

# Extra instructions

- Use git add -u instead of git add -A to avoid accidentally adding extra files
- Don't mention Claude in commit messages
- When fixing linting issues in PRs, use `npx prettier --write` for formatting fixes
