import {
  isWidevineSupported,
  isPlayreadySupported,
  isFairplaySupported,
} from "@eyevinn/is-drm-supported";
import { renderHTML } from "imsc/html.js";

import { MediaBuffer, MediaSegmentBuffer, MediaTrackInfo } from "./buffer";
import { extractCta608FromFragment } from "./buffer/cta608Fragment";
import {
  BufferProfiles,
  DEFAULT_BUFFER_PROFILES,
  resolveBufferProfile,
} from "./bufferProfile";
import { resolveCaptionGate } from "./cc608/gate";
import { Cc608Source } from "./cc608/source";
import type { Cc608Sink, Cc608Snapshot } from "./cc608/types";
import { codecCanCarryCta608 } from "./loc/cta608";
import {
  LocmafTrackState,
  decompressMoofWithTrackInfo,
  initializeLocmafTrack,
  isLocmafTrack,
} from "./locmaf/locmaf";
import { ILogger, LoggerFactory } from "./logger";
import { CueChannel, StateChannel } from "./overlay";
import { DomOverlayLayer } from "./overlay/overlayLayer";
import { Cta608Renderer } from "./overlay/renderers/cta608";
import { SubtitleRenderer } from "./overlay/renderers/subtitles";
import { EngineChoice, IPlaybackPipeline, resolveEngine } from "./pipeline";
import { MsePipeline } from "./pipeline/msePipeline";
import { WebCodecsLocPipeline } from "./pipeline/webcodecsLocPipeline";
import { SubtitleController, subtitleTrackKey } from "./subtitles/controller";
import { renderSubtitleStats } from "./subtitles/statsView";
import {
  TEXT_CC1,
  TEXT_OFF,
  carryTextSelection,
  ccButtonState,
  ccToggleTarget,
  isShowable,
  type TextChoices,
} from "./subtitles/textSelection";
import type { SubtitleCue } from "./subtitles/types";
import { Client, DraftVersion } from "./transport/client";
import { MOQObject } from "./transport/tracks";
import { Version, draftName } from "./transport/version";
import {
  absoluteRangeFilter,
  nextObjectFilter,
  relativeStartFilter,
} from "./transport/wire18";
import {
  WarpCatalog,
  WarpTrack,
  WarpCatalogManager,
  ContentProtection,
  DRMSystem,
  trackHasCta608,
} from "./warpcatalog";

/** The Subtitles / CC selector's name for the in-band captions. */
const CC1_LABEL = "CC1 (in-band CTA-608)";

/**
 * How long a draft-22 catalog join waits for its fill before fetching the
 * catalog instead. Some relays open no fill stream at all, and a fill stream
 * reset before its header cannot be matched to its subscription, so the wait
 * has to be bounded here.
 */
const CATALOG_FILL_WAIT_MS = 3000;

/**
 * The SUBSCRIBER_PRIORITY of a catalog subscription: the highest, ahead of
 * the media tracks at the default of 128, as draft-ietf-moq-msf-02
 * Section 5 recommends, so a catalog update is not queued behind media.
 */
const CATALOG_SUBSCRIBER_PRIORITY = 0;

/** Why CC1 cannot be shown, by caption availability. */
const CC1_UNAVAILABLE = {
  "no-track": "no video track selected",
  "no-descriptor": "this video track does not advertise CTA-608 captions",
  "unsupported-codec":
    "the player cannot read CTA-608 from this codec (AV1 carries it in a " +
    "metadata OBU, not an SEI NAL unit)",
} as const;

/**
 * Player class for handling MOQ transport connections, MSF/CMSF track subscriptions, and UI updates.
 * Conforms to draft-ietf-moq-msf-02 and CMSF (draft-ietf-moq-cmsf).
 */
export class Player {
  private client: Client | null = null;
  private connection: any = null;
  private serverUrl: string;
  private fingerprintUrl?: string;
  /** Prefixes to ask the peer for; empty asks for every namespace it has. */
  private namespacePrefixes: string[][] = [];
  private catalogManager: WarpCatalogManager;
  private unregisterCatalogCallback: (() => void) | null = null;
  private unregisterPublishNamespaceCallback: (() => void) | null = null;
  private publishedNamespaces: string[][] = [];
  private selectedNamespace: string[] | null = null;
  private clearKeySupported: boolean | null = null;
  private tracksContainerEl: HTMLElement;
  private statusEl: HTMLElement;
  private publishedNamespacesEl: HTMLElement | null = null;
  private logger: ILogger;
  private trackSubscriptions: Map<string, bigint> = new Map(); // Track name -> trackAlias
  private isDisconnecting: boolean = false; // Flag to prevent recursive disconnect calls
  private onConnectionStateChange: ((connected: boolean) => void) | null = null;
  private draftVersion: DraftVersion = "auto";

  // MSE state lives on MsePipeline; the getters/setters below keep
  // existing call-sites in this file unchanged while the source of truth
  // moves out. Future phases will replace direct delegate access with
  // explicit MsePipeline method calls (attachToVideoElement, etc.).
  private msePipeline!: MsePipeline;

  private get sharedMediaSource(): MediaSource | ManagedMediaSource | null {
    return this.msePipeline.sharedMediaSource;
  }
  private set sharedMediaSource(v: MediaSource | ManagedMediaSource | null) {
    this.msePipeline.sharedMediaSource = v;
  }
  private get usingManagedMediaSource(): boolean {
    return this.msePipeline.usingManagedMediaSource;
  }
  private set usingManagedMediaSource(v: boolean) {
    this.msePipeline.usingManagedMediaSource = v;
  }
  private get videoSourceBuffer(): SourceBuffer | null {
    return this.msePipeline.videoSourceBuffer;
  }
  private set videoSourceBuffer(v: SourceBuffer | null) {
    this.msePipeline.videoSourceBuffer = v;
  }
  private get audioSourceBuffer(): SourceBuffer | null {
    return this.msePipeline.audioSourceBuffer;
  }
  private set audioSourceBuffer(v: SourceBuffer | null) {
    this.msePipeline.audioSourceBuffer = v;
  }
  private get videoMediaSegmentBuffer(): MediaSegmentBuffer | null {
    return this.msePipeline.videoMediaSegmentBuffer;
  }
  private set videoMediaSegmentBuffer(v: MediaSegmentBuffer | null) {
    this.msePipeline.videoMediaSegmentBuffer = v;
  }
  private get audioMediaSegmentBuffer(): MediaSegmentBuffer | null {
    return this.msePipeline.audioMediaSegmentBuffer;
  }
  private set audioMediaSegmentBuffer(v: MediaSegmentBuffer | null) {
    this.msePipeline.audioMediaSegmentBuffer = v;
  }
  private get videoMediaBuffer(): MediaBuffer | null {
    return this.msePipeline.videoMediaBuffer;
  }
  private set videoMediaBuffer(v: MediaBuffer | null) {
    this.msePipeline.videoMediaBuffer = v;
  }
  private get audioMediaBuffer(): MediaBuffer | null {
    return this.msePipeline.audioMediaBuffer;
  }
  private set audioMediaBuffer(v: MediaBuffer | null) {
    this.msePipeline.audioMediaBuffer = v;
  }

  private videoTrack: WarpTrack | null = null;
  private audioTrack: WarpTrack | null = null;
  private videoLocmafState: LocmafTrackState | null = null;
  private audioLocmafState: LocmafTrackState | null = null;

  /**
   * CTA-608 extraction on the MSE path.
   *
   * The gate is deliberately two-part: `cc608Sink` is installed by whoever
   * renders the captions (the overlay layer), and `cc608Enabled` is the
   * user-facing on/off switch. Extraction is a strict no-op unless both are
   * in place and the video codec is one the SEI walker understands, so the
   * feature costs nothing until it is wired up and turned on.
   *
   * Both are driven by `applyCaptionState()`; nothing else should set them.
   */
  private cc608Sink: Cc608Sink | null = null;
  private cc608Enabled = false;
  private cc608Source: Cc608Source | null = null;

  /** Active WebCodecs pipeline when LOC playback is engaged. */
  private webcodecsPipeline: WebCodecsLocPipeline | null = null;
  /**
   * Display label for the DRM system negotiated for the current playback.
   * One of "Widevine" | "PlayReady" | "FairPlay" | "ClearKey", or null when
   * the session is clear. Surfaced in the engine-legend overlay.
   */
  private activeDrmLabel: string | null = null;
  /** Timer feeding the metric panels while the WebCodecs pipeline is active. */
  private webcodecsMetricsTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Pipeline currently driving the metric panels — points at msePipeline for
   * MSE/CMAF sessions and webcodecsPipeline for LOC sessions. Both implement
   * IPlaybackPipeline.getLatencySnapshot()/getPlaybackRate(), so the UI is
   * engine-agnostic.
   */
  private currentPipeline: IPlaybackPipeline | null = null;

  /**
   * Timed-text / graphics overlay for the session (see src/overlay). One
   * layer, reset on every engine / namespace / track switch. Null when the
   * page has no overlay container.
   */
  private overlay: DomOverlayLayer | null = null;
  /** CTA-608 channel on the overlay. Caption sources push snapshots here. */
  private cc608Channel: StateChannel<Cc608Snapshot> | null = null;
  /** Text subtitle channel on the overlay, fed by the displayed subtitle track. */
  private subtitleChannel: CueChannel<SubtitleCue> | null = null;
  /** Whether the caption gate is open (captions decoded and painted). */
  private captionsActive = false;
  /**
   * Subtitle subscriptions: the displayed track, plus every subtitle track
   * of the catalog when "measure all" is on (see src/subtitles).
   */
  private subtitles: SubtitleController;
  /** Refreshes the subtitle comparison table while subtitle tracks are received. */
  private subtitleStatsTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * The text the user chose in the Subtitles / CC selector: TEXT_OFF,
   * TEXT_CC1 for the in-band CTA-608 captions, or a subtitle track key. One
   * at a time. Off by default (#165) and, for CC1, deliberately independent of
   * availability, so it survives a switch through an uncaptioned video track
   * and is restored on the way back. See src/subtitles/textSelection.ts.
   */
  private textSelection: string = TEXT_OFF;
  /** What the CC button turns back on: the last non-off selection. */
  private lastTextSelection: string = TEXT_CC1;
  /** Notified whenever caption availability changes, so the CC button can follow. */
  private captionAvailabilityListener: ((available: boolean) => void) | null =
    null;

  /**
   * Re-render the Mute/Unmute button label from currentPipeline.getMuted().
   * Assigned by wireMuteButton(); call after every currentPipeline change so
   * the label reflects the active engine, not the previous one. Null until
   * the button has been wired (the user can change currentPipeline before
   * the tracks UI is built, e.g. on disconnect, so callers must guard).
   */
  private refreshMuteLabel: (() => void) | null = null;

  // Synchronization state
  private videoBufferReady = false;
  private audioBufferReady = false;
  private playbackStarted = false;
  private videoObjectsReceived = 0;
  private audioObjectsReceived = 0;
  private minimalBufferMs = 200; // Minimal buffer threshold in milliseconds
  private targetLatencyMs = 300; // Target latency in milliseconds
  // Per-(engine × browser) buffer defaults, resolved at playback start once the
  // render engine is known. Supplied from config.json; falls back to built-in.
  private bufferProfiles: BufferProfiles = DEFAULT_BUFFER_PROFILES;
  // Set once the user edits the buffer inputs — suppresses the auto profile so a
  // manual value is never clobbered at the next Start.
  private bufferParamsUserOverride = false;
  // Notifies the UI when an engine profile changes the effective buffer values,
  // so the input fields can reflect what is actually in use.
  private bufferParamsCallback:
    ((minimalBufferMs: number, targetLatencyMs: number) => void) | null = null;
  private minBufferLevel: number = Infinity; // Track minimum buffer level between segments
  private lastSegmentAppendTime: number = 0; // Track when we last appended a segment
  // Latency catch-up authority. Chrome's media clock tracks wall-clock tightly,
  // so a gentle 1.02x is enough. Safari's MSE clock runs ~1.5-2% slow, so it
  // needs more authority to hold target latency (set in the constructor).
  private maxCatchupRate = 1.02; // ceiling for the latency catch-up playback rate
  private catchupBaseGain = 0.03; // proportional gain for latency catch-up
  // WebCodecs latency-controller state. Unlike <video>.currentTime, the
  // WebCodecs picture clock (lastPresentedMs) only advances when a frame is
  // actually painted, so the raw latency reading is a sawtooth one frame
  // interval (40 ms at 25 fps) deep. Fed straight into the rate branches it
  // makes the rate flap on every tick, and each flap re-anchors the audio
  // schedule — an audible click twice a second. Smooth the reading and hold
  // 1.0x inside a deadband around the target instead.
  private webcodecsLatencyEmaMs: number | null = null;
  private webcodecsRateEngaged = false;
  private readonly webcodecsLatencyEmaAlpha = 0.25; // ~1.7 s at the 500 ms cadence
  private readonly webcodecsRateDeadbandMs = 60; // engage outside +/- this
  // Drives checkBufferHealth on a fixed cadence (MSE only). timeupdate fires
  // too sparsely on Safari (~1/s) to control latency responsively.
  private mseControlTimer: ReturnType<typeof setInterval> | null = null;

  // Error handling and recovery
  private recoveryInProgress = false;
  private videoErrorCount = 0;
  private audioErrorCount = 0;
  private maxErrorsBeforeFallback = 5;
  private bufferLowThreshold = 0.3; // 300ms buffer threshold for warning
  private bufferCriticalThreshold = 0.1; // 100ms buffer threshold for recovery action
  private playbackStalled = false;
  private recoveryAttempts = 0;
  private maxRecoveryAttempts = 3;
  private lastErrorTime = 0;

  //DRM information
  private widevine = "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed";
  private playready = "9a04f079-9840-4286-ab92-e65be0885f95";
  private fairplay = "94ce86fb-07ff-4f43-adb8-93d2fa968ca2";
  // ClearKey is signaled with the DASH-IF Clear Key system ID (DASH-IF IOP
  // Part 6, clause 8). Catalogs that follow the earlier CMSF text use the W3C
  // Common SystemID instead, so both are accepted, as in dash.js.
  private clearkey = "e2719d58-a985-b3c9-781a-b030af78d30e";
  private clearkeyCommon = "1077efec-c0b2-4d02-ace3-3c1e52e2fb4b";
  private drmSystems: Record<string, string> = {
    [this.widevine]: "widevine",
    [this.playready]: "playready",
    [this.fairplay]: "fairplay",
    [this.clearkey]: "clearkey",
    [this.clearkeyCommon]: "clearkey",
  };
  private keySystems: Record<string, string> = {
    [this.widevine]: "com.widevine.alpha",
    [this.playready]: "com.microsoft.playready",
    [this.fairplay]: "com.apple.fps",
    [this.clearkey]: "org.w3.clearkey",
    [this.clearkeyCommon]: "org.w3.clearkey",
  };

  /**
   * Create a new Player instance
   * @param serverUrl The URL of the MOQ server
   * @param tracksContainerEl The HTML element to display tracks in
   * @param statusEl The HTML element to display connection status
   * @param uiLogger Optional function to log messages to the UI
   * @param fingerprintUrl Optional URL to fetch certificate fingerprint for self-signed certificates
   * @param namespacePrefixes Slash-joined prefixes to ask the peer for; empty asks for all
   */
  constructor(
    serverUrl: string,
    tracksContainerEl: HTMLElement,
    statusEl: HTMLElement,
    _uiLogger?: (
      message: string,
      type?: "info" | "success" | "error" | "warn",
    ) => void,
    fingerprintUrl?: string,
    draftVersion?: DraftVersion,
    namespacePrefixes?: string[],
  ) {
    this.serverUrl = serverUrl;
    this.fingerprintUrl = fingerprintUrl;
    this.namespacePrefixes = (namespacePrefixes ?? [])
      .map((p) => p.split("/").filter((f) => f.length > 0))
      .filter((p) => p.length > 0);
    this.draftVersion = draftVersion || "auto";
    this.tracksContainerEl = tracksContainerEl;
    this.statusEl = statusEl;
    // Get logger for Player component
    this.logger = LoggerFactory.getInstance().getLogger("Player");

    // MSE state owner. Created up front so getter delegates always have a
    // target; dispose() returns it to a clean state on disconnect.
    this.msePipeline = new MsePipeline(this.logger);

    // Safari's MSE playback clock runs slow and holds a deeper decode pipeline,
    // so the default 1.02x catch-up cannot pull latency back to target. Give the
    // controller more authority on Safari (see CHANGELOG). Chrome is unchanged.
    if (this.isSafari()) {
      this.maxCatchupRate = 1.12;
      this.catchupBaseGain = 0.1;
    }

    // Log initialization
    this.logger.info("Player initialized");

    // Initialize the catalog manager with its own logger
    this.catalogManager = new WarpCatalogManager();

    // Set up catalog callback to process tracks when catalog is received
    this.catalogManager.setCatalogCallback((catalog) =>
      this.processWarpCatalog(catalog),
    );

    this.subtitles = new SubtitleController({
      subscribe: (track, onObject) => {
        if (!this.client) {
          return Promise.reject(new Error("not connected"));
        }
        return this.client.subscribeTrack(
          track.namespace || "",
          track.name,
          onObject,
        );
      },
      unsubscribe: async (alias) => {
        if (this.client && !this.isDisconnecting) {
          await this.client.unsubscribeTrack(alias);
        }
      },
      initSegment: (track) => {
        const initData = this.catalogManager.getInitData(track);
        return initData
          ? new Uint8Array(this.base64ToArrayBuffer(initData))
          : null;
      },
      warn: (msg) => this.logger.warn(msg),
    });

    // Timed-text overlay. Created up front and kept for the session; the
    // surface and clock are (re)bound whenever a pipeline starts.
    this.setupOverlay();

    // Create published namespaces section
    this.createPublishedNamespacesSection();

    // When the user changes the render-engine choice, re-render the
    // namespace picker so incompatible namespaces dim out.
    const engineSelect = document.getElementById(
      "engineChoice",
    ) as HTMLSelectElement | null;
    if (engineSelect) {
      engineSelect.addEventListener("change", () => {
        this.renderNamespaceSelector();
        this.ensureSelectableNamespace();
      });
    }
  }

  /* --- Overlay (src/overlay) -------------------------------------------- */

  /**
   * Build the session's overlay layer and attach the CTA-608 renderer.
   * The renderer is attached once and lives for the session; reset() clears
   * its timeline on every discontinuity.
   */
  private setupOverlay(): void {
    const container = document.getElementById("captionOverlay");
    if (!container) {
      this.logger.warn("No #captionOverlay element; overlay disabled");
      return;
    }
    this.overlay = new DomOverlayLayer(container);
    // Subtitles first, so that CTA-608 captions paint above them.
    this.subtitleChannel = this.overlay.attach<SubtitleCue>(
      "subtitles",
      new SubtitleRenderer((isd, element, height, width) => {
        renderHTML(isd, element, null, height, width, false, null);
      }),
      "cues",
    );
    this.subtitles.setChannel(this.subtitleChannel);
    this.cc608Channel = this.overlay.attach<Cc608Snapshot>(
      "cc608",
      new Cta608Renderer(),
      "state",
    );
  }

  /**
   * Bind the overlay to the surface the given pipeline draws into and to its
   * picture clock, then clear any state left over from the previous session.
   *
   * The clock is read through this.currentPipeline rather than being closed
   * over, so an engine switch that replaces the pipeline cannot leave the
   * overlay reading a disposed one.
   */
  private bindOverlay(surface: HTMLVideoElement | HTMLCanvasElement): void {
    const overlay = this.overlay;
    if (!overlay) {
      return;
    }
    overlay.reset();
    overlay.setSurface(surface);
    overlay.setClock(
      () => this.currentPipeline?.getPresentationTimeMs() ?? null,
    );

    // Connect the active engine's extractor to the overlay. Both callers set
    // currentPipeline and videoTrack before getting here, so this is the one
    // place that knows which engine is live and what it is playing.
    this.applyCaptionState();
  }

  /** Detach the overlay from the media and drop all caption state. */
  private releaseOverlay(): void {
    // Tear the extractors down first: they must never outlive the sink they
    // push into. This runs even without an overlay, so a page with no
    // #captionOverlay still stops extraction on teardown.
    this.setCc608Sink(null);
    this.webcodecsPipeline?.setCc608Sink(null);

    if (!this.overlay) {
      return;
    }
    this.overlay.reset();
    this.overlay.setSurface(null);
    this.overlay.setClock(null);
  }

  /**
   * Where a CTA-608 source pushes decoded screens. Snapshots are plain data
   * — the overlay never holds a live cml object. Null when the page has no
   * overlay container.
   */
  public getCc608Sink(): Cc608Sink | null {
    const channel = this.cc608Channel;
    if (!channel) {
      return null;
    }
    return {
      push: (timeMs: number, screen: Cc608Snapshot | null) =>
        channel.push(timeMs, screen),
    };
  }

  /**
   * True when the selected video track advertises in-band CTA-608 captions.
   *
   * The catalog descriptor is the only signal available: the captions live
   * inside the coded video, so a track that carries them but omits the
   * descriptor is indistinguishable from one that has none.
   */
  public areCaptionsAvailable(): boolean {
    return this.getCaptionAvailability() === "available";
  }

  /**
   * Why captions are (un)available on the selected video track.
   *
   * Two conditions must both hold, and they fail for different reasons worth
   * telling the user apart. mlmpub advertises the accessibility descriptor on
   * its AV1 renditions too, but AV1 carries CTA-608 in a metadata OBU rather
   * than an SEI NAL unit and neither extractor reads it. Gating on the
   * descriptor alone enabled a CC button that could never show anything —
   * found in browser verification (#166): the media played, captions never
   * appeared, and nothing said why.
   */
  public getCaptionAvailability():
    "available" | "no-track" | "no-descriptor" | "unsupported-codec" {
    const track = this.captionVideoTrack();
    if (!track) {
      return "no-track";
    }
    if (!trackHasCta608(track)) {
      return "no-descriptor";
    }
    if (!codecCanCarryCta608(track.codec)) {
      return "unsupported-codec";
    }
    return "available";
  }

  /**
   * The video track captions are judged by: the one playing, or before
   * playback the one selected, so the Subtitles / CC selector can say
   * whether CC1 will show before Start is pressed.
   */
  private captionVideoTrack(): WarpTrack | null {
    if (this.videoTrack) {
      return this.videoTrack;
    }
    const select = document.getElementById(
      "video-tracks-select",
    ) as HTMLSelectElement | null;
    const option = select?.options[select.selectedIndex];
    if (!option) {
      return null;
    }
    return (
      this.getTrackFromCatalog(
        option.dataset.namespace || "",
        option.dataset.trackName || "",
        "video",
      ) ?? null
    );
  }

  /**
   * Register a listener for caption availability. Fires whenever the selected
   * video track changes in a way that changes the answer, so the CC button can
   * enable and disable itself. Called immediately with the current value.
   */
  public onCaptionAvailabilityChange(
    listener: (available: boolean) => void,
  ): void {
    this.captionAvailabilityListener = listener;
    listener(this.areCaptionsAvailable());
  }

  /**
   * Choose CC1 (true), or turn it off (false) if it is what is chosen.
   * Remembered across track and namespace switches, so returning to a
   * captioned track restores the user's choice rather than silently dropping
   * it. The Subtitles / CC selector is the general form: selectText().
   */
  public setCaptionsEnabled(enabled: boolean): void {
    if (enabled) {
      this.selectText(TEXT_CC1);
    } else if (this.textSelection === TEXT_CC1) {
      this.selectText(TEXT_OFF);
    }
  }

  /** Whether CC1 is chosen (not whether captions are available). */
  public getCaptionsEnabled(): boolean {
    return this.textSelection === TEXT_CC1;
  }

  /**
   * Show `selection` — TEXT_OFF, TEXT_CC1 or a subtitle track key — and
   * nothing else. Applies at once while playing, and at Start otherwise.
   */
  private selectText(selection: string): void {
    this.textSelection = selection;
    if (selection !== TEXT_OFF) {
      this.lastTextSelection = selection;
    }
    this.applyCaptionState();
    void this.applySubtitleSelection();
  }

  /** What the Subtitles / CC selector can show now. */
  private textChoices(): TextChoices {
    return {
      cc1Available: this.areCaptionsAvailable(),
      subtitleKeys: this.catalogSubtitleTracks().map(subtitleTrackKey),
    };
  }

  private catalogSubtitleTracks(): WarpTrack[] {
    return (this.catalogManager.getCatalog()?.tracks ?? []).filter(
      (track) => track.role === "subtitle",
    );
  }

  /**
   * Point the active engine's CTA-608 extractor at the overlay channel and
   * bring the overlay in line with the user's intent.
   *
   * **The toggle gates extraction as well as rendering.** Rendering-only
   * gating would keep paying the per-sample SEI scan and the 608 parse for
   * captions nobody is looking at; both extractors were built with an
   * `enabled` flag precisely so the work can be switched off. The visible
   * consequence is that switching captions on mid-stream starts from a blank
   * overlay until the next caption flip (up to ~1 s against mlmpub), because
   * the decoder is rebuilt with no screen state. That is the intended
   * trade-off: a brief gap on enable, versus continuous cost while off.
   *
   * Idempotent, and safe to call before a pipeline exists.
   */
  private applyCaptionState(): void {
    const available = this.areCaptionsAvailable();
    const gate = resolveCaptionGate({
      enabled: this.textSelection === TEXT_CC1,
      available,
      engine: this.currentPipeline?.engine ?? null,
    });
    const sink = gate.active ? this.getCc608Sink() : null;

    // The overlay also carries subtitles, so it can be showing while captions
    // are off. A closed gate stops caption extraction, so drop the caption
    // timeline too: otherwise its last screen would stay up under subtitles.
    this.captionsActive = gate.active;
    if (!gate.active) {
      this.cc608Channel?.clear();
    }
    this.updateOverlayEnabled();

    // Each extractor is fed only by its own engine's path, so the sink goes to
    // the one that is playing and is cleared everywhere else. A null sink is
    // what actually stops the extraction work.
    this.setCc608Sink(gate.mseSink ? sink : null);
    this.setCc608Enabled(gate.active);

    this.webcodecsPipeline?.setCc608Sink(gate.webcodecsSink ? sink : null);
    this.webcodecsPipeline?.setCc608Enabled(gate.active);

    this.captionAvailabilityListener?.(available);
    this.refreshTextControls();
  }

  /**
   * Show the overlay while captions or subtitles are on. The overlay keeps
   * its timelines while hidden; setEnabled only stops resolution and painting.
   */
  private updateOverlayEnabled(): void {
    this.overlay?.setEnabled(
      this.captionsActive || this.subtitles.isDisplaying(),
    );
  }

  /**
   * After an engine-choice change, if the currently selected namespace is
   * no longer selectable, switch to the first one that is. Keeps the
   * current selection when it remains compatible.
   */
  private ensureSelectableNamespace(): void {
    const choice = this.currentEngineChoice();
    if (
      this.selectedNamespace &&
      this.isNamespaceSelectable(this.selectedNamespace, choice)
    ) {
      return;
    }
    const next = this.publishedNamespaces.find((ns) =>
      this.isNamespaceSelectable(ns, choice),
    );
    if (next) {
      this.selectNamespace(next);
    }
  }

  /**
   * True when a namespace is a media namespace, the user's render-engine
   * choice can play it, and (if it's a ClearKey/ECCP namespace) the
   * browser actually supports ClearKey. Used by both the namespace
   * selector renderer and the auto-select-on-engine-change logic.
   */
  private isNamespaceSelectable(
    namespace: string[],
    engineChoice: EngineChoice,
  ): boolean {
    if (this.isNonMediaNamespace(namespace)) {
      return false;
    }
    const joined = namespace.join("/");
    if (joined.includes("/eccp-") && !this.clearKeySupported) {
      return false;
    }
    return this.namespaceMatchesEngineChoice(namespace, engineChoice);
  }

  /**
   * Set the buffer control parameters
   * @param minimalBufferMs Minimal buffer level in milliseconds
   * @param targetLatencyMs Target latency in milliseconds
   * @param userInitiated When true (default), marks the values as a manual
   *   override so the per-engine auto profile no longer clobbers them at Start.
   */
  public setBufferParameters(
    minimalBufferMs: number,
    targetLatencyMs: number,
    userInitiated = true,
  ): void {
    if (targetLatencyMs <= minimalBufferMs) {
      this.logger.warn(
        `Target latency (${targetLatencyMs}ms) must be greater than minimal buffer (${minimalBufferMs}ms). Ignoring.`,
      );
      return;
    }

    if (userInitiated) {
      this.bufferParamsUserOverride = true;
    }

    const oldMinBuffer = this.minimalBufferMs;
    const oldTargetLatency = this.targetLatencyMs;

    this.minimalBufferMs = minimalBufferMs;
    this.targetLatencyMs = targetLatencyMs;

    this.logger.info(
      `Buffer parameters changed - Minimal buffer: ${oldMinBuffer}ms → ${minimalBufferMs}ms, Target latency: ${oldTargetLatency}ms → ${targetLatencyMs}ms`,
    );
  }

  /**
   * Supply the per-(engine × browser) buffer profile table (from config.json).
   * Passing null/undefined keeps the built-in default.
   */
  public setBufferProfiles(profiles: BufferProfiles | null | undefined): void {
    if (profiles && profiles.base) {
      this.bufferProfiles = profiles;
    }
  }

  /**
   * Set a callback invoked when an engine profile changes the effective buffer
   * values, so the UI can reflect what is actually in use.
   */
  public setBufferParamsCallback(
    callback: (minimalBufferMs: number, targetLatencyMs: number) => void,
  ): void {
    this.bufferParamsCallback = callback;
  }

  /**
   * Apply the buffer profile for the resolved render engine, unless the user has
   * manually overridden the values. Called at Start once the engine is known.
   */
  private applyEngineBufferProfile(engine: "mse" | "webcodecs"): void {
    if (this.bufferParamsUserOverride) {
      return;
    }
    const browser = this.isSafari() ? "safari" : "other";
    const { minimalBuffer, targetLatency } = resolveBufferProfile(
      engine,
      browser,
      this.bufferProfiles,
    );
    this.minimalBufferMs = minimalBuffer;
    this.targetLatencyMs = targetLatency;
    this.logger.info(
      `[BufferProfile] engine=${engine} browser=${browser} -> minimal ${minimalBuffer}ms / target ${targetLatency}ms`,
    );
    this.bufferParamsCallback?.(minimalBuffer, targetLatency);
  }

  /**
   * Set a callback to be notified when connection state changes
   * @param callback Function called with true when connected, false when disconnected
   */
  public setConnectionStateCallback(
    callback: (connected: boolean) => void,
  ): void {
    this.onConnectionStateChange = callback;
  }

  /**
   * Connect to the MOQ server
   */
  async connect(): Promise<void> {
    if (!this.serverUrl) {
      this.logger.error("Please enter a server URL");
      return;
    }

    try {
      // Reset the disconnecting flag
      this.isDisconnecting = false;

      // Create and connect the client
      this.client = new Client({
        url: this.serverUrl,
        fingerprint: this.fingerprintUrl,
        draftVersion: this.draftVersion,
      });

      this.connection = await this.client.connect();

      // Update status with negotiated version
      const versionStr = draftName(this.client.negotiatedVersion);
      this.statusEl.className = "status connected";
      this.statusEl.innerHTML = `<span>●</span> Connected (${versionStr})`;

      this.logger.info("Connected to MOQ server successfully!");

      // Notify connection state change
      if (this.onConnectionStateChange) {
        this.onConnectionStateChange(true);
      }

      // ClearKey is not supported in Safari
      this.clearKeySupported = !this.isSafari();
      this.logger.info(`ClearKey supported: ${this.clearKeySupported}`);

      // Create the published namespaces section
      this.createPublishedNamespacesSection();

      // Listen for published namespaces - catalog subscription will happen after namespace is received
      this.listenForPublishedNamespaces();

      // Then ask. A publisher volunteers its namespaces, but a relay only owes
      // them to a subscriber that sent SUBSCRIBE_NAMESPACE, so without this the
      // player waits forever behind one. The listener above is registered first
      // so nothing is missed between the request and its answer.
      this.discoverNamespaces();

      // Handle connection closure
      this.connection
        .closed()
        .then((error: Error) => {
          this.logger.info(`Connection closed: ${error.message}`);
          this.disconnect();
        })
        .catch((error: Error) => {
          this.logger.error(`Connection error: ${error.message}`);
          this.disconnect();
        });
    } catch (error) {
      this.logger.error(
        `Error: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.disconnect();
    }
  }

  /**
   * Disconnect from the MOQ server
   */
  disconnect(): void {
    // Prevent recursive calls
    if (this.isDisconnecting) {
      this.logger.debug("Already disconnecting, skipping duplicate call");
      return;
    }

    // Set the flag immediately to prevent any callbacks from trying to use the connection
    this.isDisconnecting = true;
    this.logger.info("Starting disconnect process...");

    // Unregister catalog callback if registered
    if (this.unregisterCatalogCallback) {
      this.unregisterCatalogCallback();
      this.unregisterCatalogCallback = null;
    }

    // Unregister publish namespace callback if registered
    if (this.unregisterPublishNamespaceCallback) {
      this.unregisterPublishNamespaceCallback();
      this.unregisterPublishNamespaceCallback = null;
    }

    // The connection is going; forget the subtitle subscriptions with it.
    void this.subtitles.stop();
    this.stopSubtitleStats();

    // Unsubscribe from all tracks
    this.trackSubscriptions.forEach((trackAlias, trackName) => {
      if (this.client) {
        this.logger.info(`Unsubscribing from track: ${trackName}`);
        // No explicit unsubscribe needed as the connection will be closed
      }
    });
    this.trackSubscriptions.clear();

    if (this.connection) {
      this.logger.info("Disconnecting from server...");

      // Store references before clearing
      const connection = this.connection;

      // Clear references first to prevent re-entry
      this.connection = null;
      this.client = null;

      // Try to close the connection if it's not already closed
      try {
        connection.close();
      } catch (error) {
        // If there's an error closing, it's likely already closed
        this.logger.debug(
          "Connection already closed or error during close:",
          error,
        );
      }

      // Clear catalog data
      this.catalogManager.clearCatalog();

      // Update status
      this.statusEl.className = "status disconnected";
      this.statusEl.innerHTML = "<span>●</span> Disconnected";

      // Clear tracks display
      this.tracksContainerEl.innerHTML = "";

      // Hide and clear catalog view
      const catalogSection = document.getElementById("catalog-section");
      if (catalogSection) {
        catalogSection.style.display = "none";
      }
      const catalogJson = document.getElementById("catalogJson");
      if (catalogJson) {
        catalogJson.textContent = "";
      }

      // Remove the published namespaces section completely
      this.removePublishedNamespacesSection();
    }

    // Clear published namespaces
    this.publishedNamespaces = [];
    this.selectedNamespace = null;

    // Unbind the overlay from the media and drop caption state. The layer
    // itself survives so a reconnect can rebind it.
    this.releaseOverlay();

    // Notify connection state change
    if (this.onConnectionStateChange) {
      this.onConnectionStateChange(false);
    }

    // Reset the flag
    this.isDisconnecting = false;
  }

  /**
   * Session teardown: disconnect and drop everything owned for the page,
   * including the overlay DOM and its resolution loop. The Player is not
   * reusable afterwards.
   */
  dispose(): void {
    this.disconnect();
    this.overlay?.dispose();
    this.overlay = null;
    this.cc608Channel = null;
  }

  /**
   * Listen for published namespaces from the server
   */
  private async listenForPublishedNamespaces(): Promise<void> {
    if (!this.client) {
      this.logger.error(
        "Cannot listen for published namespaces: Not connected",
      );
      return;
    }

    try {
      this.logger.info("Listening for published namespaces...");

      // Make sure the published namespaces section exists
      if (!this.publishedNamespacesEl) {
        this.createPublishedNamespacesSection();
      }

      // Subscribe to published namespaces
      const unregister = this.client.registerPublishNamespaceCallback(
        (namespace: string[]) => {
          // Log that we received a published namespace for debugging
          this.logger.info(
            `Received publish namespace callback with namespace: ${namespace.join(
              "/",
            )}`,
          );

          // Check if we've already seen this namespace
          const namespaceStr = namespace.join("/");
          if (
            this.publishedNamespaces.some((ns) => ns.join("/") === namespaceStr)
          ) {
            this.logger.info(`Already processed namespace: ${namespaceStr}`);
            return;
          }

          // Store the namespace
          this.publishedNamespaces.push(namespace);

          // Re-render the namespace selector with all known namespaces
          this.renderNamespaceSelector();

          // Auto-select the first media namespace if none is selected yet
          // Skip non-media namespaces (e.g. moq-test/interop)
          if (
            this.selectedNamespace === null &&
            !this.isNonMediaNamespace(namespace)
          ) {
            this.selectNamespace(namespace);
          }
        },
      );

      // Save the unregister function
      this.unregisterPublishNamespaceCallback = unregister;

      // Log that we've registered the callback
      this.logger.info("Publish namespace listener registered successfully");
    } catch (error) {
      this.logger.error(
        `Error listening for published namespaces: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** How long to wait for a namespace before saying so in the UI. */
  private static readonly NAMESPACE_DISCOVERY_TIMEOUT_MS = 5000;

  /**
   * Ask the peer for its namespaces, and say something if none turn up.
   *
   * A peer with no namespace subscription to offer (mlmpub answers
   * NOT_SUPPORTED) is fine -- it volunteers PUBLISH_NAMESPACE anyway. What is
   * not fine is showing an idle page: before this, a relay that had nothing to
   * announce left the player looking connected and busy forever.
   */
  private discoverNamespaces(): void {
    this.logger.info("Waiting for published namespaces...");

    const client = this.client;
    if (!client) {
      return;
    }

    // One request per configured prefix, or a single empty one for "all".
    // Section 10.18 rejects a prefix overlapping an established subscription
    // with PREFIX_OVERLAP, so these must be disjoint -- and an empty prefix
    // overlaps everything, which is why it cannot be one of several.
    const prefixes =
      this.namespacePrefixes.length > 0 ? this.namespacePrefixes : [[]];
    for (const prefix of prefixes) {
      const label = prefix.length ? prefix.join("/") : "(all)";
      client
        .subscribeNamespace(prefix)
        .then((subscribed) => {
          if (!subscribed) {
            this.logger.info(
              `Peer does not support SUBSCRIBE_NAMESPACE; relying on announcements it sends unprompted`,
            );
          }
        })
        .catch((error) => {
          this.logger.warn(
            `Namespace discovery for ${label} failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    }

    window.setTimeout(() => {
      if (this.publishedNamespaces.length > 0 || !this.connection) {
        return;
      }
      this.logger.warn(
        "No namespaces after 5s. The peer announced none and answered no namespace subscription -- if it is a relay, it may have no publisher upstream.",
      );
      this.showNoNamespacesNotice();
    }, Player.NAMESPACE_DISCOVERY_TIMEOUT_MS);
  }

  /** Put the empty-discovery message where the namespace buttons would go. */
  private showNoNamespacesNotice(): void {
    if (!this.publishedNamespacesEl) {
      this.createPublishedNamespacesSection();
    }
    if (!this.publishedNamespacesEl || this.publishedNamespaces.length > 0) {
      return;
    }
    this.publishedNamespacesEl.innerHTML = "";
    const notice = document.createElement("div");
    notice.className = "namespace-empty-notice";
    notice.textContent =
      "No namespaces available from this server. If it is a relay, check that a publisher is connected to it.";
    this.publishedNamespacesEl.appendChild(notice);
  }

  /**
   * Known non-media namespace prefixes. These are surfaced in the namespace
   * picker as inert labels rather than selectable buttons because warp-player
   * has no playback path for them today: `moq-test` is the interop test
   * namespace, `moq-mi/*` carries moq-mi packaging which doesn't have a
   * pipeline implementation yet.
   */
  private static readonly NON_MEDIA_PREFIXES = ["moq-test", "moq-mi"];

  /** Read the current value of the render-engine dropdown, default "auto". */
  private currentEngineChoice(): EngineChoice {
    const sel = document.getElementById(
      "engineChoice",
    ) as HTMLSelectElement | null;
    const v = sel?.value ?? "auto";
    return v === "mse" || v === "webcodecs" ? v : "auto";
  }

  /**
   * Decide whether a published namespace is compatible with the user's
   * render-engine choice. mlmpub's namespace prefix encodes the packaging:
   *   cmsf/* -> CMAF (MSE)
   *   msf/*  -> LOC (WebCodecs)
   * For Auto we accept everything; for unknown prefixes we accept too,
   * since the wire doesn't otherwise tell us packaging until we subscribe
   * to the catalog.
   */
  private namespaceMatchesEngineChoice(
    namespace: string[],
    engineChoice: EngineChoice,
  ): boolean {
    if (engineChoice === "auto") {
      return true;
    }
    // The packaging marker is a field of the namespace, not necessarily the
    // first one: mlmpub puts a publisher field in front (mlm/cmsf/clear), and
    // a relay may carry namespaces nested deeper still. This is only a guess
    // to dim the picker before a catalog arrives -- the catalog's `packaging`
    // is what actually decides, once it is fetched.
    if (namespace.includes("cmsf")) {
      return engineChoice === "mse";
    }
    if (namespace.includes("msf")) {
      return engineChoice === "webcodecs";
    }
    return true;
  }

  private isNonMediaNamespace(namespace: string[]): boolean {
    // Match on any field rather than the leading one, for the same reason
    // namespaceMatchesEngineChoice does: a publisher prefix may sit in front
    // of the marker. A peer that still sends one field carrying the slashes
    // is recognised too, by splitting it back apart.
    const fields = namespace.flatMap((f) => f.split("/"));
    return Player.NON_MEDIA_PREFIXES.some((marker) => fields.includes(marker));
  }

  /**
   * Select a namespace: unsubscribe from previous catalog, clear tracks,
   * subscribe to the new namespace's catalog.
   */
  private selectNamespace(namespace: string[]): void {
    const namespaceStr = namespace.join("/");
    this.logger.info(`Selecting namespace: ${namespaceStr}`);

    // Unsubscribe from previous catalog if any
    if (this.unregisterCatalogCallback) {
      this.logger.info("Unsubscribing from previous catalog");
      this.unregisterCatalogCallback();
      this.unregisterCatalogCallback = null;
    }

    // Clear previous catalog and tracks display
    this.catalogManager.clearCatalog();
    this.tracksContainerEl.innerHTML = "";

    // Captions from the previous namespace must not survive the switch — a
    // stale screen showing an old timestamp is worse than no caption at all.
    // Nor may its subtitle subscriptions.
    void this.subtitles.stop().then(() => this.updateOverlayEnabled());
    this.stopSubtitleStats();
    this.overlay?.reset();

    // Hide start/stop buttons until new tracks are loaded
    const startBtn = document.getElementById("startBtn") as HTMLButtonElement;
    if (startBtn) {
      startBtn.disabled = true;
    }

    this.selectedNamespace = namespace;

    // Update the visual selection state
    this.renderNamespaceSelector();

    // Catalog retrieval mode: "joining" (SUBSCRIBE plus a relative joining
    // FETCH, or a fill in draft-22: the MSF draft-02 §5 way, default),
    // "subscribe", or "fetch"
    const catalogMode =
      (document.getElementById("catalogMode") as HTMLSelectElement)?.value ??
      "joining";

    if (catalogMode === "fetch") {
      this.fetchCatalog(namespace).catch((error) => {
        this.logger.error(
          `Error fetching catalog: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    } else if (catalogMode === "subscribe") {
      this.subscribeToCatalog(namespace).catch((error) => {
        this.logger.error(
          `Error subscribing to catalog: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    } else {
      this.joiningFetchCatalog(namespace).catch((error) => {
        this.logger.error(
          `Error retrieving catalog via joining fetch: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }
  }

  /**
   * Subscribe to the catalog in the given namespace
   * @param namespace The namespace to subscribe to
   */
  private async subscribeToCatalog(namespace: string[]): Promise<void> {
    if (!this.client) {
      this.logger.error("Cannot subscribe to catalog: Not connected");
      return;
    }

    try {
      const namespaceStr = namespace.join("/");
      this.logger.info(`Subscribing to catalog in namespace: ${namespaceStr}`);

      // Subscribe to the "catalog" track in the given namespace
      const { trackAlias } = await this.client.subscribeTrackWithInfo(
        namespaceStr,
        "catalog",
        (obj: MOQObject) => {
          try {
            const text = new TextDecoder().decode(obj.data);
            const catalog = JSON.parse(text); // If using CBOR, replace this with CBOR decoding
            // Use the catalog manager to handle the catalog data
            this.catalogManager.handleCatalogData(
              catalog,
              namespaceStr,
              obj.location.group,
            );
          } catch (e) {
            this.logger.error(
              `Failed to decode catalog data: ${
                e instanceof Error ? e.message : String(e)
              }`,
            );
          }
        },
        { subscriberPriority: CATALOG_SUBSCRIBER_PRIORITY },
      );

      // Store the track alias and create an unregister function
      if (trackAlias !== undefined) {
        // Create an unregister function that uses the track alias
        const unregisterFunc = () => {
          // Don't try to unsubscribe if we're already disconnecting
          if (this.isDisconnecting) {
            this.logger.debug("Skipping catalog unsubscribe during disconnect");
            return;
          }
          this.logger.info(
            `Unsubscribing from catalog track with alias ${trackAlias}`,
          );
          this.client?.unsubscribeTrack(trackAlias).catch((err) => {
            this.logger.error(`Failed to unsubscribe from catalog: ${err}`);
          });
        };

        if (this.unregisterCatalogCallback) {
          this.logger.info("Unregistering previous catalog callback");
          this.unregisterCatalogCallback();
        }
        this.unregisterCatalogCallback = unregisterFunc;
        this.logger.info(
          `Successfully subscribed to catalog in namespace: ${namespaceStr} with track alias: ${trackAlias}`,
        );
      } else {
        this.logger.error(
          `Failed to subscribe to catalog in namespace: ${namespaceStr} - no track alias returned`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Error subscribing to catalog: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Retrieve the catalog the MSF draft-02 §5 way: join the catalog track at
   * its current Group, so the latest complete catalog (object 0 of that Group)
   * and any deltas up to the live edge arrive first, and the subscription
   * carries later updates.
   *
   * Draft-18 does this with SUBSCRIBE (Filter Type Largest Object) plus a
   * relative Joining FETCH of offset 0. Draft-22 has no Joining FETCH: the
   * SUBSCRIBE starts at the Next Object and asks for a fill of the current
   * Group (Section 3.5). Either way, objects at or before the subscription's
   * largest location are covered by the FETCH or the fill and skipped on the
   * subscription.
   */
  private async joiningFetchCatalog(namespace: string[]): Promise<void> {
    if (!this.client) {
      this.logger.error("Cannot retrieve catalog: Not connected");
      return;
    }
    const client = this.client;
    const draft22 = client.negotiatedVersion === Version.DRAFT_22;

    const namespaceStr = namespace.join("/");
    this.logger.info(
      `Retrieving catalog via ${draft22 ? "fill" : "joining FETCH"} in ` +
        `namespace: ${namespaceStr}`,
    );

    const applyCatalogObject = (obj: MOQObject, source: string) => {
      try {
        const text = new TextDecoder().decode(obj.data);
        const catalog = JSON.parse(text);
        this.catalogManager.handleCatalogData(
          catalog,
          namespaceStr,
          obj.location.group,
        );
      } catch (e) {
        this.logger.error(
          `Failed to decode catalog data from ${source}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
    };

    // Subscribe first: in draft-18 the joining FETCH is resolved by the
    // publisher from this subscription, so it must be established before the
    // FETCH is sent. In draft-22 the fill rides on the SUBSCRIBE itself.
    let filled = 0;
    const sub = await client.subscribeTrackWithInfo(
      namespaceStr,
      "catalog",
      (obj: MOQObject) => applyCatalogObject(obj, "catalog subscription"),
      {
        filter: nextObjectFilter(),
        skipObjectsUpToLargest: true,
        subscriberPriority: CATALOG_SUBSCRIBER_PRIORITY,
        ...(draft22 && {
          fill: {
            // One Group back from the Next Group: the current Group.
            filter: relativeStartFilter(1n),
            callback: (obj: MOQObject) => {
              filled += 1;
              applyCatalogObject(obj, "fill");
            },
          },
        }),
      },
    );

    if (this.unregisterCatalogCallback) {
      this.logger.info("Unregistering previous catalog callback");
      this.unregisterCatalogCallback();
    }
    this.unregisterCatalogCallback = () => {
      if (this.isDisconnecting) {
        this.logger.debug("Skipping catalog unsubscribe during disconnect");
        return;
      }
      this.logger.info(
        `Unsubscribing from catalog track with alias ${sub.trackAlias}`,
      );
      this.client?.unsubscribeTrack(sub.trackAlias).catch((err) => {
        this.logger.error(`Failed to unsubscribe from catalog: ${err}`);
      });
    };

    const largest = sub.largest;
    if (!largest) {
      // Without a largest location there is nothing to join: a joining FETCH
      // would be rejected with INVALID_RANGE, and a fill opens no stream. A
      // legacy publisher replays the catalog on the subscription instead, so
      // keep the subscription and rely on that.
      sub.fill?.cancel();
      this.logger.warn(
        "SUBSCRIBE_OK carried no largest location; relying on the catalog " +
          "subscription",
      );
      return;
    }

    if (sub.fill) {
      let failure: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          sub.fill.done,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`none within ${CATALOG_FILL_WAIT_MS} ms`)),
              CATALOG_FILL_WAIT_MS,
            );
          }),
        ]);
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
      } finally {
        clearTimeout(timer);
      }
      if (failure === undefined && filled > 0) {
        this.logger.info(
          `Retrieved catalog via fill in namespace: ${namespaceStr}`,
        );
        return;
      }

      // A refused fill, one that never came, and one from a relay with
      // nothing cached all leave the catalog unknown. A standalone FETCH of
      // the current Group is what the fill would have delivered.
      sub.fill.cancel();
      this.logger.warn(
        `Catalog fill ${failure ? `failed (${failure})` : "delivered nothing"}; ` +
          `fetching group ${largest.group} instead`,
      );
      await client.fetchTrack(
        namespaceStr,
        "catalog",
        (obj: MOQObject) => applyCatalogObject(obj, "fetch"),
        absoluteRangeFilter({ group: largest.group, object: 0n }, largest),
      );
      return;
    }

    this.logger.info(
      `Catalog subscription established (requestId=${sub.requestId}, ` +
        `largest group=${largest.group}, object=${largest.object}); ` +
        `sending relative joining FETCH (offset 0)`,
    );

    await client.fetchJoiningRelative(sub.requestId, 0n, (obj: MOQObject) =>
      applyCatalogObject(obj, "joining fetch"),
    );

    this.logger.info(
      `Successfully retrieved catalog via joining FETCH in namespace: ${namespaceStr}`,
    );
  }

  /**
   * Fetch the catalog using FETCH (one-shot) instead of SUBSCRIBE
   */
  private async fetchCatalog(namespace: string[]): Promise<void> {
    if (!this.client) {
      this.logger.error("Cannot fetch catalog: Not connected");
      return;
    }

    const namespaceStr = namespace.join("/");
    this.logger.info(`Fetching catalog in namespace: ${namespaceStr}`);

    try {
      await this.client.fetchTrack(
        namespaceStr,
        "catalog",
        (obj: MOQObject) => {
          try {
            const text = new TextDecoder().decode(obj.data);
            const catalog = JSON.parse(text);
            this.catalogManager.handleCatalogData(
              catalog,
              namespaceStr,
              obj.location.group,
            );
          } catch (e) {
            this.logger.error(
              `Failed to decode fetched catalog data: ${
                e instanceof Error ? e.message : String(e)
              }`,
            );
          }
        },
      );

      this.logger.info(
        `Successfully fetched catalog in namespace: ${namespaceStr}`,
      );
    } catch (error) {
      this.logger.error(
        `Error fetching catalog: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Process the MSF/CMSF catalog and display track information
   * @param catalog The MSF/CMSF catalog to process
   */
  private processWarpCatalog(catalog: WarpCatalog): void {
    // Clear previous tracks display
    this.tracksContainerEl.innerHTML = "";

    this.logger.info(`Processing MSF/CMSF catalog version ${catalog.version}`);
    this.logger.info(`Found ${catalog.tracks.length} tracks in catalog`);

    // Get video and audio tracks using the catalog manager
    const videoTracks = this.catalogManager.getTracksByType(catalog, "video");
    const audioTracks = this.catalogManager.getTracksByType(catalog, "audio");

    // Log found tracks
    videoTracks.forEach((track) => {
      this.logger.info(`Found video track: ${track.name}`);
    });

    audioTracks.forEach((track) => {
      this.logger.info(`Found audio track: ${track.name}`);
    });

    // Log summary of found tracks
    this.logger.info(
      `Found ${videoTracks.length} video tracks and ${audioTracks.length} audio tracks`,
    );

    // Determine DRM label from catalog contentProtections
    const drmLabel = this.getDrmLabel();

    // Display tracks in the UI
    this.displayTracks("video-tracks", `Video Tracks${drmLabel}`, videoTracks);
    this.displayTracks("audio-tracks", `Audio Tracks${drmLabel}`, audioTracks);
    // Carry the text choice over to the new catalog: CC1 as it is, a subtitle
    // track by key or else by name, and off when it is gone.
    const subtitleTracks = catalog.tracks.filter(
      (track) => track.role === "subtitle",
    );
    const keyed = subtitleTracks.map((track) => ({
      key: subtitleTrackKey(track),
      name: track.name,
    }));
    this.textSelection = carryTextSelection(this.textSelection, keyed);
    this.lastTextSelection =
      carryTextSelection(this.lastTextSelection, keyed) || TEXT_CC1;
    this.displayTextTracks(subtitleTracks, videoTracks);

    // Update catalog JSON view
    const catalogSection = document.getElementById("catalog-section");
    const catalogJson = document.getElementById("catalogJson");
    if (catalogJson) {
      // Shorten the shared initDataList payloads for readability.
      const displayCatalog = {
        ...catalog,
        initDataList: catalog.initDataList?.map((entry) =>
          entry.data && entry.data.length > 40
            ? { ...entry, data: entry.data.substring(0, 40) + "..." }
            : entry,
        ),
      };
      catalogJson.textContent = JSON.stringify(displayCatalog, null, 2);
    }

    // Add catalog toggle button if not already present
    if (
      this.tracksContainerEl &&
      !document.getElementById("catalogToggleBtn")
    ) {
      const btn = document.createElement("a");
      btn.id = "catalogToggleBtn";
      btn.href = "#";
      btn.textContent = "Show catalog";
      btn.style.cssText =
        "font-size: 0.75rem; color: var(--text-secondary); cursor: pointer; display: inline-block; margin-top: 0.5rem;";
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        if (catalogSection) {
          const visible = catalogSection.style.display !== "none";
          catalogSection.style.display = visible ? "none" : "";
          btn.textContent = visible ? "Show catalog" : "Hide catalog";
        }
      });
      this.tracksContainerEl.appendChild(btn);
    }
  }

  /**
   * Get a DRM label string from the current catalog's contentProtections.
   * Returns e.g. " 🔒 Widevine" or " 🔒 ClearKey" or "" if no DRM.
   */
  private getDrmLabel(): string {
    const catalog = this.catalogManager.getCatalog();
    if (
      !catalog?.contentProtections ||
      catalog.contentProtections.length === 0
    ) {
      return "";
    }
    const systemNames: string[] = [];
    for (const cp of catalog.contentProtections) {
      const sysId = cp.drmSystem?.systemID;
      if (sysId) {
        const name = this.drmSystems[sysId];
        if (name && !systemNames.includes(name)) {
          systemNames.push(name);
        }
      }
    }
    if (systemNames.length === 0) {
      return "";
    }
    return ` 🔒 ${systemNames.join(", ")}`;
  }

  /**
   * Create the published namespaces section in the DOM
   */
  private createPublishedNamespacesSection(): void {
    // Check if published namespaces section already exists
    if (document.getElementById("published-namespaces")) {
      this.publishedNamespacesEl = document.getElementById(
        "published-namespaces",
      );
      return;
    }

    // Find the tracks container element - this is our insertion point reference
    if (!this.tracksContainerEl) {
      this.logger.error("Tracks container element is not initialized");
      return;
    }

    // Get the parent container
    const container = this.tracksContainerEl.parentElement;
    if (!container) {
      this.logger.error("Could not find parent container for tracks");
      return;
    }

    // Create published namespaces container before the tracks container
    this.publishedNamespacesEl = document.createElement("div");
    this.publishedNamespacesEl.id = "published-namespaces";
    this.publishedNamespacesEl.className = "published-namespaces-container";

    container.insertBefore(this.publishedNamespacesEl, this.tracksContainerEl);
  }

  /**
   * Remove the published namespaces section from the DOM
   */
  private removePublishedNamespacesSection(): void {
    // Remove the published namespaces container
    if (this.publishedNamespacesEl && this.publishedNamespacesEl.parentNode) {
      this.publishedNamespacesEl.parentNode.removeChild(
        this.publishedNamespacesEl,
      );
      this.publishedNamespacesEl = null;
    }
  }

  /**
   * Render the namespace selector showing all known namespaces as buttons.
   * The currently selected namespace is highlighted.
   */
  private renderNamespaceSelector(): void {
    if (!this.publishedNamespacesEl) {
      this.createPublishedNamespacesSection();
      if (!this.publishedNamespacesEl) {
        this.logger.error("Failed to create published namespaces element");
        return;
      }
    }

    this.publishedNamespacesEl.innerHTML = "";
    this.publishedNamespacesEl.style.cssText =
      "display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap;";

    const selectedStr = this.selectedNamespace?.join("/") ?? "";

    const mediaNs = this.publishedNamespaces.filter(
      (ns) => !this.isNonMediaNamespace(ns),
    );
    const otherNs = this.publishedNamespaces.filter((ns) =>
      this.isNonMediaNamespace(ns),
    );

    const engineChoice = this.currentEngineChoice();

    // Media namespace buttons on the left
    const mediaGroup = document.createElement("div");
    mediaGroup.style.cssText = "display: flex; gap: 0.5rem; flex-wrap: wrap;";

    for (const ns of mediaNs) {
      const nsStr = ns.join("/");
      const isEccp = nsStr.includes("/eccp-");
      const engineCompatible = this.namespaceMatchesEngineChoice(
        ns,
        engineChoice,
      );
      const disabled = (isEccp && !this.clearKeySupported) || !engineCompatible;

      const btn = document.createElement("button");
      btn.className =
        "namespace-btn" +
        (nsStr === selectedStr ? " selected" : "") +
        (disabled ? " disabled" : "");
      btn.textContent = nsStr;
      if (!engineCompatible) {
        btn.title = `${engineChoice === "mse" ? "MSE" : "WebCodecs"} engine cannot play this namespace`;
      } else if (disabled) {
        btn.title = "ClearKey not supported in this browser";
      }

      if (!disabled) {
        btn.addEventListener("click", () => {
          if (nsStr !== selectedStr) {
            this.selectNamespace(ns);
          }
        });
      }
      mediaGroup.appendChild(btn);
    }
    this.publishedNamespacesEl.appendChild(mediaGroup);

    // Non-media namespaces as a small list on the right
    if (otherNs.length > 0) {
      const otherGroup = document.createElement("div");
      otherGroup.style.cssText =
        "max-height: 3rem; overflow-y: auto; text-align: right;";

      for (const ns of otherNs) {
        const nsStr = ns.join("/");
        const item = document.createElement("div");
        item.style.cssText =
          "font-size: 0.7rem; color: var(--text-secondary); white-space: nowrap; text-decoration: line-through; opacity: 0.5;";
        item.textContent = nsStr;
        item.title = "Non-content namespace";
        otherGroup.appendChild(item);
      }
      this.publishedNamespacesEl.appendChild(otherGroup);
    }
  }

  /**
   * Display tracks in the UI
   * @param id Stable ID base for the select element (e.g. "video-tracks")
   * @param title Display title for the section heading
   * @param tracks The tracks to display
   */
  private displayTracks(id: string, title: string, tracks: WarpTrack[]): void {
    if (!this.tracksContainerEl || tracks.length === 0) {
      return;
    }

    // Create section
    const section = document.createElement("div");
    section.className = "tracks-section";

    // Add title
    const titleEl = document.createElement("h3");
    titleEl.textContent = title;
    section.appendChild(titleEl);

    // Create selector container with dropdown and details side by side
    const selectorContainer = document.createElement("div");
    selectorContainer.className = "selector-container";

    const selectId = `${id}-select`;

    // Create dropdown select element
    const select = document.createElement("select");
    select.id = selectId;
    select.name = title.toLowerCase().replace(/\s+/g, "-");
    select.className = "track-select";

    // Add tracks to dropdown
    tracks.forEach((track, index) => {
      const option = document.createElement("option");
      option.value = track.name;
      option.dataset.trackName = track.name;
      option.dataset.namespace = track.namespace || "";
      option.textContent = track.name;

      // Select first track by default
      if (index === 0) {
        option.selected = true;
      }

      // Build tooltip containing track details
      const tooltip = [];

      if (track.codec) {
        tooltip.push(`Codec: ${track.codec}`);
      }
      if (track.bitrate) {
        tooltip.push(`Bitrate: ${this.formatBitrate(track.bitrate)}`);
      }

      // Add video-specific details
      if (track.width && track.height) {
        tooltip.push(`Resolution: ${track.width}×${track.height}`);
      }
      if (track.framerate) {
        tooltip.push(`Framerate: ${track.framerate} fps`);
      }

      // Add audio-specific details
      if (track.samplerate) {
        tooltip.push(`Sample Rate: ${track.samplerate} Hz`);
      }
      if (track.channelConfig) {
        tooltip.push(`Channels: ${track.channelConfig}`);
      }

      // Set tooltip as title attribute
      if (tooltip.length > 0) {
        option.title = tooltip.join(" | ");
      }

      select.appendChild(option);
    });

    // Add details container that will show the selected track's details
    const detailsContainer = document.createElement("div");
    detailsContainer.className = "track-details-container";
    detailsContainer.id = `${selectId}-details`;

    // Event listener to update details when selection changes
    select.addEventListener("change", (_e) => {
      const selectedOption = select.options[select.selectedIndex];
      if (selectedOption.title) {
        detailsContainer.textContent = selectedOption.title;
      } else {
        detailsContainer.textContent = "No additional details available";
      }
    });

    // Trigger change event to populate initial details
    setTimeout(() => {
      select.dispatchEvent(new Event("change"));
    }, 0);

    selectorContainer.appendChild(select);
    selectorContainer.appendChild(detailsContainer);
    section.appendChild(selectorContainer);

    this.tracksContainerEl.appendChild(section);

    // Add Start button after all track sections are added
    this.addStartButton();
    this.addStopButton();
  }

  /**
   * The Subtitles / CC selector: one choice of Off, the in-band CTA-608 CC1
   * captions (listed when a video track advertises them), or a subtitle
   * track, since captions and subtitles share the picture. Below it, a
   * "measure all" switch that also receives every subtitle track for its
   * counts, and the comparison table those counts fill. Changes apply at once
   * while playing, and at the next Start otherwise.
   */
  private displayTextTracks(
    subtitleTracks: WarpTrack[],
    videoTracks: WarpTrack[],
  ): void {
    const hasCc1 = videoTracks.some((track) => trackHasCta608(track));
    if (!this.tracksContainerEl || (subtitleTracks.length === 0 && !hasCc1)) {
      this.refreshTextControls();
      return;
    }
    const section = document.createElement("div");
    section.className = "tracks-section";
    const titleEl = document.createElement("h3");
    titleEl.textContent = "Subtitles / CC";
    section.appendChild(titleEl);

    const selectorContainer = document.createElement("div");
    selectorContainer.className = "selector-container";
    const select = document.createElement("select");
    select.id = "text-tracks-select";
    select.className = "track-select";
    const off = document.createElement("option");
    off.value = TEXT_OFF;
    off.textContent = "Off";
    select.appendChild(off);
    if (hasCc1) {
      const cc1 = document.createElement("option");
      cc1.value = TEXT_CC1;
      cc1.textContent = CC1_LABEL;
      select.appendChild(cc1);
    }
    for (const track of subtitleTracks) {
      const option = document.createElement("option");
      option.value = subtitleTrackKey(track);
      option.textContent = `${track.name} (${track.codec ?? "?"}, ${track.packaging ?? "cmaf"})`;
      const details = [`Codec: ${track.codec ?? "?"}`];
      if (track.language) {
        details.push(`Language: ${track.language}`);
      }
      if (track.bitrate) {
        details.push(`Bitrate: ${this.formatBitrate(track.bitrate)}`);
      }
      option.title = details.join(" | ");
      select.appendChild(option);
    }
    select.addEventListener("change", () => this.selectText(select.value));
    selectorContainer.appendChild(select);

    if (subtitleTracks.length > 0) {
      const measureLabel = document.createElement("label");
      measureLabel.className = "subtitle-measure";
      const measure = document.createElement("input");
      measure.type = "checkbox";
      measure.id = "subtitle-measure-all";
      measure.addEventListener(
        "change",
        () => void this.applySubtitleSelection(),
      );
      measureLabel.appendChild(measure);
      measureLabel.appendChild(
        document.createTextNode(" Measure all subtitle tracks side by side"),
      );
      selectorContainer.appendChild(measureLabel);
    }
    section.appendChild(selectorContainer);

    const stats = document.createElement("div");
    stats.id = "subtitle-stats";
    stats.className = "subtitle-stats-container";
    section.appendChild(stats);

    this.tracksContainerEl.appendChild(section);

    // Before playback, whether CC1 can show depends on the selected video track.
    document
      .getElementById("video-tracks-select")
      ?.addEventListener("change", () => this.refreshTextControls());
    this.refreshTextControls();
  }

  /** The subtitle track to display and the ones to measure. */
  private selectedSubtitleTracks(): {
    displayed: WarpTrack | null;
    measured: WarpTrack[];
  } {
    const measureAll =
      (
        document.getElementById(
          "subtitle-measure-all",
        ) as HTMLInputElement | null
      )?.checked ?? false;
    const all = this.catalogSubtitleTracks();
    const displayed =
      all.find((track) => subtitleTrackKey(track) === this.textSelection) ??
      null;
    return { displayed, measured: measureAll ? all : [] };
  }

  /**
   * Bring the subtitle subscriptions in line with the UI. Does nothing
   * before playback has started: Start applies the selection itself.
   */
  private async applySubtitleSelection(): Promise<void> {
    if (!this.currentPipeline) {
      return;
    }
    const { displayed, measured } = this.selectedSubtitleTracks();
    if (displayed) {
      this.logger.info(
        `Displaying subtitle track ${subtitleTrackKey(displayed)}` +
          (measured.length ? ` and measuring ${measured.length} tracks` : ""),
      );
    }
    await this.subtitles.update(displayed, measured);
    this.updateOverlayEnabled();
    if (displayed || measured.length > 0) {
      this.startSubtitleStats();
    } else {
      this.stopSubtitleStats();
    }
    this.refreshSubtitleStats();
  }

  private startSubtitleStats(): void {
    if (this.subtitleStatsTimer === null) {
      this.subtitleStatsTimer = setInterval(
        () => this.refreshSubtitleStats(),
        1000,
      );
    }
  }

  private stopSubtitleStats(): void {
    if (this.subtitleStatsTimer !== null) {
      clearInterval(this.subtitleStatsTimer);
      this.subtitleStatsTimer = null;
    }
  }

  private refreshSubtitleStats(): void {
    const container = document.getElementById("subtitle-stats");
    const rows = this.subtitles.getRows();
    if (container && rows.length > 0) {
      renderSubtitleStats(container, rows);
    }
  }

  /**
   * Add a Stop button to the tracks container
   */
  private addStopButton(): void {
    // Use static Stop button from index.html
    const stopBtn = document.getElementById(
      "stopBtn",
    ) as HTMLButtonElement | null;
    if (stopBtn) {
      stopBtn.disabled = false;
      stopBtn.onclick = async () => {
        // Disable the button while stopping to prevent multiple clicks
        stopBtn.disabled = true;
        this.logger.info("Stopping playback and unsubscribing from tracks...");

        try {
          await this.stopPlayback();
        } catch (error) {
          this.logger.info(
            `Error stopping playback: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        } finally {
          // Re-enable the button in case there was an error
          stopBtn.disabled = false;
        }
      };
      stopBtn.style.display = "";
    }

    this.wireMuteButton();
    this.wireCaptionButton();
  }

  /**
   * Activate and wire up the Mute / Unmute toggle. Routed through the
   * active pipeline so it works regardless of engine: MsePipeline forwards
   * to videoElement.muted, WebCodecsLocPipeline drives a GainNode between
   * each AudioBufferSourceNode and the AudioContext destination. We need
   * a custom button because (a) Safari's native video controls don't
   * expose a mute toggle the same way Chrome's do, and (b) the WebCodecs
   * path hides the <video> entirely.
   */
  /**
   * Wire the CC button: a shortcut for the Subtitles / CC selector. On, it
   * turns the text off; off, it brings back the last choice (or CC1, or the
   * first subtitle track). Its look follows the selector through
   * refreshTextControls().
   */
  private wireCaptionButton(): void {
    const ccBtn = document.getElementById("ccBtn") as HTMLButtonElement | null;
    if (!ccBtn) {
      return;
    }
    ccBtn.onclick = () => {
      if (ccBtn.disabled) {
        return;
      }
      const choices = this.textChoices();
      this.selectText(
        isShowable(this.textSelection, choices)
          ? TEXT_OFF
          : ccToggleTarget(this.lastTextSelection, choices),
      );
    };
    this.refreshTextControls();
  }

  /**
   * Bring the Subtitles / CC selector and the CC button in line with the
   * selection and with what can be shown. Called on every selection change,
   * caption-availability change and video track change.
   *
   * The button reflects *effective* state (selection AND availability) while
   * the selection stores intent alone — so choosing CC1 and then a video
   * track without captions shows "CC Off", with CC1 greyed out in the
   * selector, and captions come back when a captioned track is chosen again.
   */
  private refreshTextControls(): void {
    const choices = this.textChoices();
    const availability = this.getCaptionAvailability();
    // A disabled control must say *why*, or an unsupported combination looks
    // identical to a broken player (#166).
    const reason =
      CC1_UNAVAILABLE[availability as keyof typeof CC1_UNAVAILABLE];

    const select = document.getElementById(
      "text-tracks-select",
    ) as HTMLSelectElement | null;
    if (select) {
      const cc1 = Array.from(select.options).find((o) => o.value === TEXT_CC1);
      if (cc1) {
        cc1.disabled = !choices.cc1Available;
        cc1.textContent = choices.cc1Available
          ? CC1_LABEL
          : `${CC1_LABEL} — ${reason ?? "unavailable"}`;
        cc1.title = choices.cc1Available ? "" : (reason ?? "");
      }
      // A choice this catalog cannot offer at all shows as Off; the intent is
      // kept for the next catalog.
      const listed = Array.from(select.options).some(
        (o) => o.value === this.textSelection,
      );
      select.value = listed ? this.textSelection : TEXT_OFF;
    }

    const ccBtn = document.getElementById("ccBtn") as HTMLButtonElement | null;
    if (!ccBtn) {
      return;
    }
    const state = ccButtonState(this.textSelection, choices);
    ccBtn.disabled = state.disabled;
    ccBtn.setAttribute("aria-pressed", String(state.on));
    if (state.disabled) {
      ccBtn.title =
        availability === "no-track"
          ? "No captions or subtitles to show"
          : `No subtitle tracks, and ${reason ?? "no CTA-608 captions"}`;
    } else if (state.on) {
      ccBtn.title = `Turn ${this.textLabel(this.textSelection)} off`;
    } else {
      ccBtn.title = `Show ${this.textLabel(
        ccToggleTarget(this.lastTextSelection, choices),
      )}`;
    }
    // Dimming alone is too quiet: a greyed CC button is the normal state on
    // most tracks, so it reads as "nothing here" rather than "this track
    // cannot be captioned" — the confusion AV1 renditions caused, where
    // playback works and only captions are impossible. Strike the button
    // through so the state is legible without hovering for the reason.
    ccBtn.classList.toggle(
      "btn-unavailable",
      state.disabled && availability !== "no-track",
    );
    const icon = document.createElement("span");
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "💬";
    ccBtn.replaceChildren(
      icon,
      document.createTextNode(state.on ? " CC On" : " CC Off"),
    );
  }

  /** A selection as the CC button's tooltip names it. */
  private textLabel(selection: string): string {
    if (selection === TEXT_CC1) {
      return "CC1 captions";
    }
    const track = this.catalogSubtitleTracks().find(
      (t) => subtitleTrackKey(t) === selection,
    );
    return track ? `subtitles ${track.name}` : "subtitles";
  }

  private wireMuteButton(): void {
    const muteBtn = document.getElementById(
      "muteBtn",
    ) as HTMLButtonElement | null;
    if (!muteBtn) {
      return;
    }
    this.refreshMuteLabel = () => {
      const muted = this.currentPipeline?.getMuted() ?? true;
      // 🔇 = speaker with cancellation stroke (muted state, click to unmute)
      // 🔊 = speaker with three sound waves (audible state, click to mute)
      const icon = document.createElement("span");
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = muted ? "🔇" : "🔊";
      muteBtn.replaceChildren(
        icon,
        document.createTextNode(muted ? " Unmute" : " Mute"),
      );
    };
    muteBtn.disabled = false;
    this.refreshMuteLabel();
    muteBtn.onclick = () => {
      const pipeline = this.currentPipeline;
      if (!pipeline) {
        return;
      }
      const next = !pipeline.getMuted();
      pipeline.setMuted(next);
      this.refreshMuteLabel?.();
    };
  }

  // Track subscriptions are managed through the trackSubscriptions map

  /**
   * Stop playback and unsubscribe from tracks
   */
  private async stopPlayback(): Promise<void> {
    this.logger.info("stopPlayback called");

    // Log the current state of trackSubscriptions
    this.logger.info(
      `Current trackSubscriptions size: ${this.trackSubscriptions.size}`,
    );
    if (this.trackSubscriptions.size > 0) {
      this.logger.info("Current track subscriptions:");
      this.trackSubscriptions.forEach((alias, key) => {
        this.logger.info(`  - ${key}: ${alias}`);
      });
    } else {
      this.logger.warn("No active track subscriptions found!");
    }

    // Stop synchronized playback first
    this.stopSynchronizedPlayback();

    // Subtitles: leave the last figures in the table, then unsubscribe.
    this.refreshSubtitleStats();
    this.stopSubtitleStats();
    await this.subtitles.stop();
    this.updateOverlayEnabled();

    // Unsubscribe from all active track subscriptions
    if (this.client && this.trackSubscriptions.size > 0) {
      this.logger.info(
        `Unsubscribing from ${this.trackSubscriptions.size} active track(s)`,
      );

      // Create an array of promises for each unsubscribe operation
      const unsubscribePromises = [];

      for (const [trackName, trackAlias] of this.trackSubscriptions.entries()) {
        this.logger.info(
          `Sending unsubscribe message for track: ${trackName} (alias: ${trackAlias})`,
        );
        try {
          // Add the unsubscribe promise to our array
          unsubscribePromises.push(this.client.unsubscribeTrack(trackAlias));
        } catch (error) {
          this.logger.info(
            `Error unsubscribing from track ${trackName}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

      // Wait for all unsubscribe operations to complete
      try {
        await Promise.all(unsubscribePromises);
        this.logger.info("Successfully unsubscribed from all tracks");
      } catch (error) {
        this.logger.info(
          `Error during track unsubscription: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }

      // Clear the track subscriptions map
      this.trackSubscriptions.clear();
      this.logger.info("Cleared track subscriptions map");
    } else {
      if (!this.client) {
        this.logger.warn(
          "Client is not initialized, cannot unsubscribe from tracks",
        );
      } else {
        this.logger.warn("No active track subscriptions to unsubscribe from");
      }
    }

    // Tear down the WebCodecs pipeline if active.
    if (this.webcodecsMetricsTimer !== null) {
      clearInterval(this.webcodecsMetricsTimer);
      this.webcodecsMetricsTimer = null;
    }
    if (this.webcodecsPipeline) {
      try {
        await this.webcodecsPipeline.dispose();
      } catch (e) {
        this.logger.warn(
          `Error disposing WebCodecsLoc pipeline: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      this.webcodecsPipeline = null;
    }

    // Reset video element
    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (videoEl) {
      videoEl.pause();
      videoEl.removeAttribute("src");
      videoEl.load();
    }

    // Reset state
    this.resetPlaybackState();
    this.refreshTextControls();

    this.logger.info("Playback stopped");
  }

  /**
   * Stop synchronized playback and clean up event listeners
   */
  private stopSynchronizedPlayback(): void {
    this.stopMseControlLoop();
    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (videoEl) {
      // Stop playback
      videoEl.pause();

      // Remove synchronization event listener
      videoEl.removeEventListener("timeupdate", this.monitorSync.bind(this));

      // Reset playback rate to normal
      videoEl.playbackRate = 1.0;

      this.logger.info(
        "[Sync] Synchronized playback stopped and event listeners removed",
      );
    }
  }

  /**
   * Reset all playback-related state variables
   */
  private resetPlaybackState(): void {
    // Reset track references
    this.videoTrack = null;
    this.audioTrack = null;
    this.videoLocmafState = null;
    this.audioLocmafState = null;

    // Drops the 608 decoder; videoTrack is already null so nothing is rebuilt.
    this.resetCc608Source();

    // Reset buffer flags
    this.videoBufferReady = false;
    this.audioBufferReady = false;
    this.playbackStarted = false;
    this.resetWebCodecsRateController();

    // Reset counters
    this.videoObjectsReceived = 0;
    this.audioObjectsReceived = 0;

    // Reset buffer variables. dispose() returns a promise but we don't need
    // to await it here — the legacy MSE flow tears down synchronously.
    void this.msePipeline.dispose();
    this.currentPipeline = null;
    this.refreshMuteLabel?.();
    this.activeDrmLabel = null;
    this.updateEngineLegend();

    // The surface is gone with the pipeline; drop caption state with it.
    this.releaseOverlay();

    // Reset error handling state
    this.recoveryInProgress = false;
    this.videoErrorCount = 0;
    this.audioErrorCount = 0;
    this.playbackStalled = false;
    this.recoveryAttempts = 0;
    this.lastErrorTime = 0;

    this.logger.info("Playback state reset");
  }

  /**
   * Handle errors on the video element
   * @param event The error event
   */
  private handleVideoElementError(_event: Event): void {
    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (!videoEl) {
      this.logger.error(
        "[ErrorHandler] Video element not found when handling error",
      );
      return;
    }

    const error = videoEl.error;
    if (!error) {
      this.logger.error("[ErrorHandler] No error information available");
      return;
    }

    // Log the error details
    this.logger.error(
      `[ErrorHandler] Video element error: ${error.message || "Unknown error"}`,
    );
    this.logger.error(
      `[ErrorHandler] Error code: ${error.code}, Message: ${error.message}`,
    );

    // Handle different error types
    switch (error.code) {
      case MediaError.MEDIA_ERR_ABORTED:
        this.logger.error("[ErrorHandler] Playback aborted by the user");
        break;

      case MediaError.MEDIA_ERR_NETWORK:
        this.logger.error(
          "[ErrorHandler] Network error occurred during playback",
        );
        this.attemptNetworkRecovery();
        break;

      case MediaError.MEDIA_ERR_DECODE:
        this.logger.error(
          "[ErrorHandler] Decoding error occurred during playback",
        );
        this.attemptDecodeRecovery();
        break;

      case MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED:
        this.logger.error("[ErrorHandler] Format or codec not supported");
        this.handleUnsupportedFormat();
        break;

      default:
        this.logger.error("[ErrorHandler] Unknown error occurred");
        this.attemptGenericRecovery();
        break;
    }
  }

  /**
   * Attempt to recover from network errors
   */
  private attemptNetworkRecovery(): void {
    if (this.recoveryInProgress) {
      return;
    }

    this.recoveryInProgress = true;
    this.recoveryAttempts++;

    // Don't try to recover too many times
    if (this.recoveryAttempts > this.maxRecoveryAttempts) {
      this.logger.error("Maximum recovery attempts reached, giving up");
      this.recoveryInProgress = false;
      return;
    }

    this.logger.info(
      `[ErrorHandler] Attempting network recovery (attempt ${this.recoveryAttempts}/${this.maxRecoveryAttempts})`,
    );

    // Attempt to find a stable playback position
    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (videoEl && videoEl.buffered.length > 0) {
      // Find a stable position in the buffer (not at the edge)
      for (let i = 0; i < videoEl.buffered.length; i++) {
        const start = videoEl.buffered.start(i);
        const end = videoEl.buffered.end(i);

        // If we have more than 1 second of buffer, seek to 200ms after the start
        if (end - start > 1.0) {
          const safePosition = start + 0.2; // 200ms into the buffer
          this.logger.info(
            `[ErrorHandler] Found stable buffer range [${start.toFixed(
              2,
            )}-${end.toFixed(2)}], seeking to ${safePosition.toFixed(2)}`,
          );

          // Seek to the safe position and try to resume playback
          videoEl.currentTime = safePosition;
          videoEl
            .play()
            .then(() => {
              this.logger.info("Network recovery successful, playback resumed");
              this.recoveryInProgress = false;
            })
            .catch((e) => {
              this.logger.error(
                `Failed to resume playback after network recovery: ${e}`,
              );
              this.recoveryInProgress = false;
            });

          return;
        }
      }
    }

    // If we couldn't find a stable position, wait a bit and try again
    setTimeout(() => {
      this.logger.info("No stable buffer position found, trying again later");
      this.recoveryInProgress = false;
      this.attemptNetworkRecovery();
    }, 2000); // Wait 2 seconds before trying again
  }

  /**
   * Attempt to recover from decode errors
   */
  private attemptDecodeRecovery(): void {
    if (this.recoveryInProgress) {
      return;
    }

    this.recoveryInProgress = true;
    this.recoveryAttempts++;

    // Don't try to recover too many times
    if (this.recoveryAttempts > this.maxRecoveryAttempts) {
      this.logger.error("Maximum recovery attempts reached, giving up");
      this.recoveryInProgress = false;
      return;
    }

    this.logger.info(
      `[ErrorHandler] Attempting decode recovery (attempt ${this.recoveryAttempts}/${this.maxRecoveryAttempts})`,
    );

    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;

    // For decode errors, we'll try to skip ahead slightly
    if (videoEl && videoEl.buffered.length > 0) {
      const currentTime = videoEl.currentTime;

      // Skip ahead slightly to try to get past the problematic frame
      const skipAhead = 0.5; // Skip ahead 500ms
      const newPosition = currentTime + skipAhead;

      // Check if we can skip ahead
      let canSkip = false;
      for (let i = 0; i < videoEl.buffered.length; i++) {
        if (
          newPosition >= videoEl.buffered.start(i) &&
          newPosition < videoEl.buffered.end(i)
        ) {
          canSkip = true;
          break;
        }
      }

      if (canSkip) {
        this.logger.info(
          `[ErrorHandler] Skipping ahead from ${currentTime.toFixed(
            2,
          )} to ${newPosition.toFixed(2)} to bypass decode error`,
        );

        // Seek ahead and try to resume playback
        videoEl.currentTime = newPosition;
        videoEl
          .play()
          .then(() => {
            this.logger.error("Decode recovery successful, playback resumed");
            this.recoveryInProgress = false;
          })
          .catch((e) => {
            this.logger.error(
              `[ErrorHandler] Failed to resume playback after decode recovery: ${e}`,
            );
            this.recoveryInProgress = false;
          });

        return;
      }
    }

    // If we can't skip ahead, try general recovery
    this.logger.error("Could not skip ahead, attempting generic recovery");
    this.recoveryInProgress = false;
    this.attemptGenericRecovery();
  }

  /**
   * Handle unsupported format errors by falling back to available tracks
   */
  private handleUnsupportedFormat(): void {
    this.logger.warn(
      "Format or codec not supported, checking for fallback options",
    );

    if (this.audioSourceBuffer && this.videoSourceBuffer) {
      // Both audio and video are present
      if (this.audioErrorCount > this.videoErrorCount) {
        // Audio seems to be the problem, try to fall back to video only
        this.logger.warn(
          "Audio codec seems problematic, attempting to fall back to video only",
        );
        this.fallbackToVideoOnly();
      } else if (this.videoErrorCount > this.audioErrorCount) {
        // Video seems to be the problem, try to fall back to audio only
        this.logger.warn(
          "Video codec seems problematic, attempting to fall back to audio only",
        );
        this.fallbackToAudioOnly();
      } else {
        // Both seem problematic
        this.logger.error(
          "Both audio and video codecs seem problematic, cannot continue",
        );
      }
    } else if (this.videoSourceBuffer) {
      // Only video is present
      this.logger.error(
        "Video codec not supported and no audio fallback available",
      );
    } else if (this.audioSourceBuffer) {
      // Only audio is present
      this.logger.error(
        "Audio codec not supported and no video fallback available",
      );
    } else {
      this.logger.error("No supported tracks available");
    }
  }

  /**
   * Attempt a generic recovery strategy
   */
  private attemptGenericRecovery(): void {
    if (this.recoveryInProgress) {
      return;
    }

    this.recoveryInProgress = true;
    this.recoveryAttempts++;

    // Don't try to recover too many times
    if (this.recoveryAttempts > this.maxRecoveryAttempts) {
      this.logger.error("Maximum recovery attempts reached, giving up");
      this.recoveryInProgress = false;
      return;
    }

    this.logger.info(
      `[ErrorHandler] Attempting generic recovery (attempt ${this.recoveryAttempts}/${this.maxRecoveryAttempts})`,
    );

    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (!videoEl) {
      this.logger.error("Video element not found during recovery");
      this.recoveryInProgress = false;
      return;
    }

    // Pause first
    videoEl.pause();

    // Check if we have any buffered data
    if (videoEl.buffered.length > 0) {
      // Find the current buffered range
      let rangeIndex = -1;
      for (let i = 0; i < videoEl.buffered.length; i++) {
        if (
          videoEl.currentTime >= videoEl.buffered.start(i) &&
          videoEl.currentTime <= videoEl.buffered.end(i)
        ) {
          rangeIndex = i;
          break;
        }
      }

      if (rangeIndex >= 0) {
        // We found the current range, seek to the middle of it
        const start = videoEl.buffered.start(rangeIndex);
        const end = videoEl.buffered.end(rangeIndex);
        const middle = start + (end - start) / 2;

        this.logger.info(
          `[ErrorHandler] Seeking to middle of buffer range [${start.toFixed(
            2,
          )}-${end.toFixed(2)}] at ${middle.toFixed(2)}`,
        );

        // Seek to the middle and try to resume playback
        videoEl.currentTime = middle;

        // Wait a bit then try to play
        setTimeout(() => {
          videoEl
            .play()
            .then(() => {
              this.logger.error(
                "Generic recovery successful, playback resumed",
              );
              this.recoveryInProgress = false;
            })
            .catch((e) => {
              this.logger.error(
                `[ErrorHandler] Failed to resume playback after generic recovery: ${e}`,
              );
              this.recoveryInProgress = false;
            });
        }, 500);
      } else {
        // No suitable range found, try to start from the beginning of any range
        if (videoEl.buffered.length > 0) {
          const start = videoEl.buffered.start(0);
          this.logger.info(
            `[ErrorHandler] No suitable buffer range found, seeking to start of first range at ${start.toFixed(
              2,
            )}`,
          );
          videoEl.currentTime = start;

          // Wait a bit then try to play
          setTimeout(() => {
            videoEl
              .play()
              .then(() => {
                this.logger.info(
                  "Generic recovery successful, playback resumed from start",
                );
                this.recoveryInProgress = false;
              })
              .catch((e) => {
                this.logger.error(
                  `[ErrorHandler] Failed to resume playback from start: ${e}`,
                );
                this.recoveryInProgress = false;
              });
          }, 500);
        } else {
          this.logger.error("No buffered data available for recovery");
          this.recoveryInProgress = false;
        }
      }
    } else {
      this.logger.error("No buffered data available for recovery");
      this.recoveryInProgress = false;
    }
  }

  /**
   * Fall back to video-only playback when audio is problematic
   */
  private fallbackToVideoOnly(): void {
    if (!this.videoSourceBuffer || !this.videoTrack) {
      this.logger.error(
        "Cannot fall back to video-only, no video track available",
      );
      return;
    }

    this.logger.error("Falling back to video-only playback");

    // Clear audio state
    this.msePipeline.clearAudio();
    this.audioTrack = null;
    this.audioLocmafState = null;
    this.audioBufferReady = false;
    this.audioObjectsReceived = 0;

    // If we're already playing, continue with video only
    // Otherwise, start playback with video only
    if (!this.playbackStarted && this.videoBufferReady) {
      const videoEl = document.getElementById(
        "videoPlayer",
      ) as HTMLVideoElement;
      if (videoEl) {
        this.startVideoOnlyPlayback(videoEl);
      }
    }
  }

  /**
   * Fall back to audio-only playback when video is problematic
   */
  private fallbackToAudioOnly(): void {
    if (!this.audioSourceBuffer || !this.audioTrack) {
      this.logger.error(
        "Cannot fall back to audio-only, no audio track available",
      );
      return;
    }

    this.logger.error("Falling back to audio-only playback");

    // Clear video state
    this.msePipeline.clearVideo();
    this.videoTrack = null;
    this.videoLocmafState = null;
    this.videoBufferReady = false;
    this.videoObjectsReceived = 0;
    this.resetCc608Source();

    // If we're already playing, continue with audio only
    // Otherwise, start playback with audio only
    if (!this.playbackStarted && this.audioBufferReady) {
      const videoEl = document.getElementById(
        "videoPlayer",
      ) as HTMLVideoElement;
      if (videoEl) {
        this.startAudioOnlyPlayback(videoEl);
      }
    }
  }

  /**
   * Track the minimum buffer level before appending new segments
   */
  private trackMinimumBufferLevel(): void {
    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (!videoEl || !this.playbackStarted) {
      return;
    }

    const currentTime = videoEl.currentTime;
    const now = Date.now();

    // Reset minimum buffer tracking every 2 seconds to avoid getting stuck
    if (now - this.lastSegmentAppendTime > 2000) {
      this.minBufferLevel = Infinity;
      this.logger.debug(`[BufferTracking] Reset minimum buffer tracking`);
    }

    // Calculate current buffer levels
    if (this.videoSourceBuffer && !this.videoSourceBuffer.updating) {
      const videoRanges = this.videoSourceBuffer.buffered;
      if (videoRanges.length > 0) {
        for (let i = 0; i < videoRanges.length; i++) {
          if (
            currentTime >= videoRanges.start(i) &&
            currentTime <= videoRanges.end(i)
          ) {
            const videoBufferAhead = videoRanges.end(i) - currentTime;
            this.minBufferLevel = Math.min(
              this.minBufferLevel,
              videoBufferAhead * 1000,
            );
            break;
          }
        }
      }
    }

    if (this.audioSourceBuffer && !this.audioSourceBuffer.updating) {
      const audioRanges = this.audioSourceBuffer.buffered;
      if (audioRanges.length > 0) {
        for (let i = 0; i < audioRanges.length; i++) {
          if (
            currentTime >= audioRanges.start(i) &&
            currentTime <= audioRanges.end(i)
          ) {
            const audioBufferAhead = audioRanges.end(i) - currentTime;
            this.minBufferLevel = Math.min(
              this.minBufferLevel,
              audioBufferAhead * 1000,
            );
            break;
          }
        }
      }
    }

    this.lastSegmentAppendTime = now;

    // Log occasionally
    if (Math.random() < 0.05) {
      this.logger.debug(
        `[BufferTracking] Minimum buffer level: ${this.minBufferLevel.toFixed(
          0,
        )}ms`,
      );
    }
  }

  /**
   * Get the average segment duration in seconds for a given buffer
   */
  private getAverageSegmentDuration(buffer: MediaSegmentBuffer): number {
    const segments = buffer.getAllSegments();
    if (segments.length === 0) {
      return 0;
    }

    let totalDuration = 0;
    let segmentCount = 0;

    // Look at recent segments (last 10 or so)
    const recentSegments = segments.slice(-10);

    for (const segment of recentSegments) {
      if (
        segment.trackInfo &&
        segment.trackInfo.duration &&
        segment.trackInfo.timescale
      ) {
        const durationInSeconds =
          segment.trackInfo.duration / segment.trackInfo.timescale;
        totalDuration += durationInSeconds;
        segmentCount++;
      }
    }

    return segmentCount > 0 ? totalDuration / segmentCount : 0;
  }

  /**
   * Update just the playback rate display
   */
  private updatePlaybackRateDisplay(): void {
    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    const playbackRateEl = document.getElementById("playbackRate");

    if (playbackRateEl && videoEl && this.playbackStarted) {
      const rate = videoEl.playbackRate;
      playbackRateEl.textContent = `${rate.toFixed(3)}x`; // Show 3 decimal places

      // Color coding based on playback rate
      if (Math.abs(rate - 1.0) < 0.005) {
        playbackRateEl.style.color = "#10b981"; // Green for very close to normal
      } else if (Math.abs(rate - 1.0) < 0.02) {
        playbackRateEl.style.color = "#f59e0b"; // Orange for minor adjustment
      } else {
        playbackRateEl.style.color = "#ef4444"; // Red for significant adjustment
      }
    }
  }

  /**
   * Start the fixed-cadence MSE latency-control loop. Driven by a timer rather
   * than the media element's timeupdate event, which fires too sparsely and
   * irregularly on Safari (~1/s) to control latency responsively.
   */
  private startMseControlLoop(): void {
    if (this.mseControlTimer) {
      clearInterval(this.mseControlTimer);
    }
    this.mseControlTimer = setInterval(() => {
      if (!this.playbackStarted) {
        return;
      }
      const videoEl = document.getElementById(
        "videoPlayer",
      ) as HTMLVideoElement | null;
      if (!videoEl) {
        return;
      }
      const { video, audio } = this.computeBufferAhead(videoEl);
      this.checkBufferHealth(video, audio);
    }, 250);
  }

  /** Stop the MSE latency-control loop. */
  private stopMseControlLoop(): void {
    if (this.mseControlTimer) {
      clearInterval(this.mseControlTimer);
      this.mseControlTimer = null;
    }
  }

  /** Buffered seconds ahead of the playhead for each active SourceBuffer. */
  private computeBufferAhead(videoEl: HTMLVideoElement): {
    video: number;
    audio: number;
  } {
    const t = videoEl.currentTime;
    const ahead = (sb: SourceBuffer | null): number => {
      if (!sb) {
        return 0;
      }
      for (let i = 0; i < sb.buffered.length; i++) {
        if (t >= sb.buffered.start(i) && t < sb.buffered.end(i)) {
          return sb.buffered.end(i) - t;
        }
      }
      return 0;
    };
    return {
      video: ahead(this.videoSourceBuffer),
      audio: ahead(this.audioSourceBuffer),
    };
  }

  /**
   * Check buffer health and control playback rate based on minimal buffer and target latency
   * This is called on a fixed cadence by the MSE control loop
   */
  private checkBufferHealth(
    videoBufferAhead: number,
    audioBufferAhead: number,
  ): void {
    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (!videoEl) {
      return;
    }

    // Convert parameters to seconds for comparison
    const minimalBufferSec = this.minimalBufferMs / 1000;
    const targetLatencySec = this.targetLatencyMs / 1000;

    // Calculate actual latency assuming media timestamps are NTP-synchronized
    // Latency = current wall clock time - media presentation time
    // This requires both player and media producer to have synchronized clocks
    let currentLatencyMs = Date.now() - videoEl.currentTime * 1000;

    // Sanity check - if latency is negative or unreasonably large, fall back to buffer-based estimate
    if (currentLatencyMs < 0 || currentLatencyMs > 30000) {
      this.logger.warn(
        `[BufferHealth] Unusual latency value: ${currentLatencyMs}ms, falling back to buffer-based estimate`,
      );
      const avgBufferAhead = (videoBufferAhead + audioBufferAhead) / 2;
      currentLatencyMs = avgBufferAhead * 1000;
    }

    const currentLatencySec = currentLatencyMs / 1000;

    // For buffer control, use the current buffer levels, not the historical minimum
    // The minBufferLevel tracking is for monitoring purposes only
    const effectiveMinBuffer = Math.min(videoBufferAhead, audioBufferAhead);

    // Steady-state resync: if we have fallen far behind the target (e.g. Safari's
    // slow media clock accumulating a large offset), a <=1.12x nudge would take
    // many seconds to recover. Seek toward the live edge instead. Guarded so it
    // only fires on egregious excursions and only when there is enough buffer
    // ahead to land safely, so healthy Chrome playback never triggers it.
    const resyncMarginSec = 1.0;
    if (
      !this.playbackStalled &&
      !this.recoveryInProgress &&
      currentLatencySec > targetLatencySec + resyncMarginSec &&
      effectiveMinBuffer > targetLatencySec + 0.2
    ) {
      const seekTarget =
        videoEl.currentTime + effectiveMinBuffer - targetLatencySec;
      this.logger.info(
        `[BufferHealth] Latency ${currentLatencyMs.toFixed(0)}ms >> target ${
          this.targetLatencyMs
        }ms; resyncing playhead ${videoEl.currentTime.toFixed(
          2,
        )} -> ${seekTarget.toFixed(2)} (live edge - target)`,
      );
      videoEl.currentTime = seekTarget;
      videoEl.playbackRate = 1.0;
      this.updatePlaybackRateDisplay();
      return;
    }

    // Check if either buffer is critically low
    const videoCritical =
      this.videoSourceBuffer && videoBufferAhead < this.bufferCriticalThreshold;
    const audioCritical =
      this.audioSourceBuffer && audioBufferAhead < this.bufferCriticalThreshold;

    // Stage 1: Check if minimum buffer constraint is violated
    const belowMinimalBuffer = effectiveMinBuffer < minimalBufferSec;

    // Stage 2: Check if we're above or below target latency
    const aboveTargetLatency = currentLatencySec > targetLatencySec;
    const belowTargetLatency = currentLatencySec < targetLatencySec;

    // Debug logging - log every 10th call to see the effect
    if (Math.random() < 0.1) {
      const trackedMin =
        this.minBufferLevel !== Infinity ? this.minBufferLevel : -1;
      this.logger.info(
        `[BufferHealth] Current buffer: ${(effectiveMinBuffer * 1000).toFixed(
          0,
        )}ms (threshold: ${
          this.minimalBufferMs
        }ms), Tracked min: ${trackedMin.toFixed(
          0,
        )}ms, Latency: ${currentLatencyMs.toFixed(0)}ms (target: ${
          this.targetLatencyMs
        }ms), Rate: ${videoEl.playbackRate.toFixed(
          2,
        )}x, Conditions: belowMin=${belowMinimalBuffer}, aboveLat=${aboveTargetLatency}, belowLat=${belowTargetLatency}`,
      );
    }

    if (
      (videoCritical || audioCritical) &&
      !this.playbackStalled &&
      !this.recoveryInProgress
    ) {
      this.logger.info(
        `[BufferHealth] Buffer critically low - Video: ${videoBufferAhead.toFixed(
          2,
        )}s, Audio: ${audioBufferAhead.toFixed(2)}s`,
      );

      // Check if we're stalled or about to stall
      if (videoEl.paused || videoEl.readyState < 3) {
        this.playbackStalled = true;
        this.logger.warn(
          "[BufferHealth] Playback stalled due to buffer underrun",
        );

        // Attempt to recover
        this.recoverFromBufferUnderrun();
      } else {
        // Not stalled yet, but buffer is critically low
        // Adjust playback rate to give buffer time to build up
        if (videoEl.playbackRate > 0.7) {
          // Reduce playback rate to 70% to allow buffer to build up faster
          const originalRate = videoEl.playbackRate;
          videoEl.playbackRate = 0.7;
          this.logger.info(
            `[BufferHealth] Reduced playback rate from ${originalRate.toFixed(
              2,
            )}x to ${videoEl.playbackRate.toFixed(2)}x to prevent stall`,
          );
          this.updatePlaybackRateDisplay();
        }
      }
    } else if (this.playbackStalled && effectiveMinBuffer > minimalBufferSec) {
      // We have recovered from stalled state and have enough buffer
      this.playbackStalled = false;
      this.logger.info(
        `[BufferHealth] Playback recovered from stall, buffer above minimal threshold`,
      );

      // Reset playback rate to normal
      videoEl.playbackRate = 1.0;
      this.updatePlaybackRateDisplay();
    } else if (belowMinimalBuffer && !this.playbackStalled) {
      // Priority 1: Minimal buffer constraint violated - slow down to build buffer
      const newRate = 0.97;
      if (Math.abs(videoEl.playbackRate - newRate) >= 0.01) {
        videoEl.playbackRate = newRate;
        this.logger.info(
          `[BufferHealth] Below minimal buffer (${(
            effectiveMinBuffer * 1000
          ).toFixed(0)}ms < ${
            this.minimalBufferMs
          }ms), reducing rate to ${newRate.toFixed(2)}x`,
        );
        this.updatePlaybackRateDisplay();
      }
    } else if (
      !belowMinimalBuffer &&
      aboveTargetLatency &&
      !this.playbackStalled
    ) {
      // Priority 2: Above target latency - speed up to reduce latency
      const latencyError =
        (currentLatencyMs - this.targetLatencyMs) / this.targetLatencyMs;

      // Non-linear gain: full gain for large errors, reduces as we approach target
      const baseGain = this.catchupBaseGain;
      const gainReduction = Math.exp(-Math.abs(latencyError) * 10); // Exponential reduction
      const effectiveGain = baseGain * (1 - gainReduction * 0.8); // Reduce gain by up to 80% as we approach target

      const newRate = Math.min(
        this.maxCatchupRate,
        1.0 + latencyError * effectiveGain,
      );

      if (Math.abs(videoEl.playbackRate - newRate) >= 0.001) {
        // Lower threshold for small adjustments
        videoEl.playbackRate = newRate;
        this.logger.info(
          `[BufferHealth] Above target latency (${currentLatencyMs.toFixed(
            0,
          )}ms > ${
            this.targetLatencyMs
          }ms), increasing rate to ${newRate.toFixed(3)}x (gain: ${(
            effectiveGain * 100
          ).toFixed(1)}%)`,
        );
        this.updatePlaybackRateDisplay();
      }
    } else if (
      !belowMinimalBuffer &&
      belowTargetLatency &&
      !this.playbackStalled
    ) {
      // Below target latency - slow down to increase latency (avoid getting too close to live edge)
      const latencyError =
        (this.targetLatencyMs - currentLatencyMs) / this.targetLatencyMs;

      // Non-linear gain: more aggressive reduction for latency overshoot
      // Use higher base gain but stronger reduction near target
      const baseGain = 0.05;
      const gainReduction = Math.exp(-Math.abs(latencyError) * 15); // Stronger exponential reduction
      const effectiveGain = baseGain * (1 - gainReduction * 0.9); // Reduce gain by up to 90% as we approach target

      const newRate = Math.max(0.95, 1.0 - latencyError * effectiveGain);

      if (Math.abs(videoEl.playbackRate - newRate) >= 0.001) {
        // Lower threshold for small adjustments
        videoEl.playbackRate = newRate;
        this.logger.info(
          `[BufferHealth] Below target latency (${currentLatencyMs.toFixed(
            0,
          )}ms < ${this.targetLatencyMs}ms), reducing rate to ${newRate.toFixed(
            3,
          )}x to increase latency (gain: ${(effectiveGain * 100).toFixed(1)}%)`,
        );
        this.updatePlaybackRateDisplay();
      }
    } else {
      // Log why we're not adjusting
      if (Math.random() < 0.05) {
        this.logger.debug(
          `[BufferHealth] No adjustment needed - belowMin: ${belowMinimalBuffer}, aboveLat: ${aboveTargetLatency}, belowLat: ${belowTargetLatency}, stalled: ${
            this.playbackStalled
          }, rate: ${videoEl.playbackRate.toFixed(2)}x`,
        );
      }

      // Only reset to 1.0 if we're actually within target range (with some tolerance)
      const withinTargetRange =
        !belowMinimalBuffer &&
        Math.abs(currentLatencyMs - this.targetLatencyMs) <
          this.targetLatencyMs * 0.1;

      if (
        !this.playbackStalled &&
        Math.abs(videoEl.playbackRate - 1.0) >= 0.01 &&
        withinTargetRange
      ) {
        videoEl.playbackRate = 1.0;
        this.logger.info(
          `[BufferHealth] Within 10% of target latency, restoring normal playback rate`,
        );
        this.updatePlaybackRateDisplay();
      }
    }
  }

  /**
   * Attempt to recover from a buffer underrun
   */
  private recoverFromBufferUnderrun(): void {
    if (this.recoveryInProgress) {
      return;
    }

    const minimalBufferSec = this.minimalBufferMs / 1000;

    this.recoveryInProgress = true;
    this.recoveryAttempts++;

    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (!videoEl) {
      this.logger.error(
        "[BufferHealth] Video element not found during buffer recovery",
      );
      this.recoveryInProgress = false;
      return;
    }

    this.logger.info(
      `[BufferHealth] Attempting to recover from buffer underrun (attempt ${this.recoveryAttempts}/${this.maxRecoveryAttempts})`,
    );

    // If we have any buffered data ahead, skip to it
    if (videoEl.buffered.length > 0) {
      const currentTime = videoEl.currentTime;
      let furthestBufferStart = -1;

      // Find the furthest buffered range that is ahead of current time
      for (let i = 0; i < videoEl.buffered.length; i++) {
        const rangeStart = videoEl.buffered.start(i);
        if (
          rangeStart > currentTime &&
          (furthestBufferStart === -1 || rangeStart > furthestBufferStart)
        ) {
          furthestBufferStart = rangeStart;
        }
      }

      if (furthestBufferStart !== -1) {
        // We found a range ahead, seek to it
        const newPosition = furthestBufferStart + minimalBufferSec; // Start minimal buffer from buffered end
        this.logger.info(
          `[BufferHealth] Found buffered range starting at ${furthestBufferStart.toFixed(
            2,
          )}, seeking to ${newPosition.toFixed(2)}`,
        );

        videoEl.currentTime = newPosition;

        // Try to resume playback
        setTimeout(() => {
          videoEl
            .play()
            .then(() => {
              this.logger.info(
                "[BufferHealth] Buffer recovery successful, playback resumed",
              );
              this.recoveryInProgress = false;
            })
            .catch((e) => {
              this.logger.error(
                `[BufferHealth] Failed to resume playback after buffer recovery: ${e}`,
              );
              this.recoveryInProgress = false;
            });
        }, 500);
      } else {
        // No range ahead, wait for buffer to build up
        this.logger.info(
          "No buffered data ahead, waiting for buffer to build up",
        );

        // Check again in 1 second
        setTimeout(() => {
          // Try to resume playback if we have enough buffer now
          if (videoEl.buffered.length > 0) {
            const currentTime = videoEl.currentTime;
            let hasBufferAhead = false;

            for (let i = 0; i < videoEl.buffered.length; i++) {
              if (
                currentTime >= videoEl.buffered.start(i) &&
                currentTime < videoEl.buffered.end(i) &&
                videoEl.buffered.end(i) - currentTime > 0.5
              ) {
                hasBufferAhead = true;
                break;
              }
            }

            // Calculate buffer ahead and compare to minimal buffer
            const minimalBufferSec = this.minimalBufferMs / 1000;
            let bufferAheadSec = 0;

            for (let i = 0; i < videoEl.buffered.length; i++) {
              if (
                currentTime >= videoEl.buffered.start(i) &&
                currentTime < videoEl.buffered.end(i)
              ) {
                bufferAheadSec = videoEl.buffered.end(i) - currentTime;
                break;
              }
            }

            const bufferPercent = (bufferAheadSec / minimalBufferSec) * 100;

            if (hasBufferAhead) {
              videoEl
                .play()
                .then(() => {
                  this.logger.info(
                    `[BufferHealth] Buffer recovery successful after wait, playback resumed with ${bufferAheadSec.toFixed(
                      2,
                    )}s ahead (${bufferPercent.toFixed(0)}% of target)`,
                  );
                  this.recoveryInProgress = false;
                })
                .catch((e) => {
                  this.logger.error(
                    `[BufferHealth] Failed to resume playback after wait: ${e}`,
                  );
                  this.recoveryInProgress = false;
                });
            } else {
              this.logger.warn(
                `[BufferHealth] Still insufficient buffer after wait (${bufferAheadSec.toFixed(
                  2,
                )}s, minimal: ${minimalBufferSec.toFixed(2)}s)`,
              );
              this.recoveryInProgress = false;
            }
          } else {
            this.logger.debug("No buffered data available after wait");
            this.recoveryInProgress = false;
          }
        }, 1000);
      }
    } else {
      // No buffered data at all, nothing we can do but wait
      this.logger.debug("No buffered data available, waiting for data");

      // Check again in 2 seconds
      setTimeout(() => {
        this.recoveryInProgress = false;
        if (this.playbackStalled) {
          this.recoverFromBufferUnderrun();
        }
      }, 2000);
    }
  }

  /**
   * Add a Start button to the tracks container
   */
  private addStartButton(): void {
    // Use static Start button from index.html
    const startBtn = document.getElementById(
      "startBtn",
    ) as HTMLButtonElement | null;
    if (startBtn) {
      startBtn.disabled = false;
      startBtn.onclick = () => this.startPlayback();
      startBtn.style.display = "";
    }
  }

  /**
   * Start playback of selected tracks
   */
  private async startPlayback(): Promise<void> {
    // Get selected video track from dropdown
    const videoSelect = document.getElementById(
      "video-tracks-select",
    ) as HTMLSelectElement;
    // Get selected audio track from dropdown
    const audioSelect = document.getElementById(
      "audio-tracks-select",
    ) as HTMLSelectElement;

    const hasVideoTrack = videoSelect && videoSelect.options.length > 0;
    const hasAudioTrack = audioSelect && audioSelect.options.length > 0;

    if (!hasVideoTrack && !hasAudioTrack) {
      this.logger.error("No tracks available to play");
      return;
    }

    let videoTrack: WarpTrack | undefined;
    let audioTrack: WarpTrack | undefined;

    // --- VIDEO PLAYBACK LOGIC ---
    if (hasVideoTrack) {
      const selectedOption = videoSelect.options[videoSelect.selectedIndex];
      const videoTrackName = selectedOption.dataset.trackName || "";
      const videoNamespace = selectedOption.dataset.namespace || "";

      this.logger.info(
        `Selected video track: ${videoNamespace}/${videoTrackName}`,
      );

      // Find the video track object from the catalog
      videoTrack = this.getTrackFromCatalog(
        videoNamespace,
        videoTrackName,
        "video",
      );
      if (!videoTrack) {
        this.logger.error("Could not find selected video track in catalog");
        return;
      }
      this.logger.info("Video track found in catalog, preparing for setup");
    }

    // --- AUDIO PLAYBACK LOGIC ---
    if (hasAudioTrack) {
      const selectedOption = audioSelect.options[audioSelect.selectedIndex];
      const audioTrackName = selectedOption.dataset.trackName || "";
      const audioNamespace = selectedOption.dataset.namespace || "";

      this.logger.info(
        `Selected audio track: ${audioNamespace}/${audioTrackName}`,
      );

      // Find the audio track object from the catalog
      audioTrack = this.getTrackFromCatalog(
        audioNamespace,
        audioTrackName,
        "audio",
      );
      if (!audioTrack) {
        this.logger.error("Could not find selected audio track in catalog");
        return;
      }

      this.logger.info("Audio track found in catalog, preparing for setup");
    }
    // Warn if HEVC + Widevine — not fully compatible in Chrome
    if (
      videoTrack?.codec?.startsWith("hvc") &&
      videoTrack?.contentProtectionRefIDs
    ) {
      const catalog = this.catalogManager.getCatalog();
      const isWidevine = catalog?.contentProtections?.some(
        (cp: ContentProtection) => cp.drmSystem?.systemID === this.widevine,
      );
      if (isWidevine) {
        this.logger.warn(
          "HEVC with Widevine (CENC) is not fully supported in Chrome. Consider selecting an AVC track instead.",
        );
      }
    }

    const tracks = [videoTrack, audioTrack].filter(
      (track) => track?.contentProtectionRefIDs !== undefined,
    ) as WarpTrack[];
    if (
      this.catalogManager.getCatalog()?.contentProtections &&
      tracks.length > 0
    ) {
      const drmSucess = await this.setupDRM(tracks);
      if (!drmSucess) {
        return;
      }
    } else {
      this.logger.info("DRM information not found, skipping DRM setup");
    }

    // Pick the render engine. The dropdown lets the user force MSE or
    // WebCodecs; "auto" falls back to packaging-based selection.
    const engineSelect = document.getElementById(
      "engineChoice",
    ) as HTMLSelectElement | null;
    const engineChoice = (engineSelect?.value ?? "auto") as EngineChoice;
    let engine: "mse" | "webcodecs";
    try {
      engine = resolveEngine(
        engineChoice,
        videoTrack ?? null,
        audioTrack ?? null,
      );
    } catch (e) {
      this.logger.error(
        `Engine choice "${engineChoice}" cannot play the selected tracks: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }

    // Now the render engine is known, apply its buffer/latency profile (e.g.
    // Safari + MSE wants 500/800ms, WebCodecs wants 200/300ms). Skipped if the
    // user has manually set the buffer inputs.
    this.applyEngineBufferProfile(engine);

    if (engine === "webcodecs") {
      if (!videoTrack) {
        this.logger.error(
          "WebCodecs engine requires a video track; aborting Start",
        );
        return;
      }
      const locAudio =
        audioTrack && audioTrack.packaging === "loc" ? audioTrack : null;
      await this.setupLocPlayback(videoTrack, locAudio);
      await this.applySubtitleSelection();
      return;
    }

    // Setup MediaSource and SourceBuffer for audio and video
    if (audioTrack) {
      this.setupAudioPlayback(audioTrack);
    }
    if (videoTrack) {
      this.setupVideoPlayback(videoTrack);
    }
    await this.applySubtitleSelection();
  }

  /**
   * WebCodecs LOC playback entry point. Subscribes to the LOC video and (if
   * present) LOC audio track and routes objects into the pipeline.
   */
  private async setupLocPlayback(
    videoTrack: WarpTrack,
    audioTrack: WarpTrack | null,
  ): Promise<void> {
    this.logger.info(
      `[WebCodecsLoc] Setting up LOC playback for ${videoTrack.namespace}/${videoTrack.name}` +
        (audioTrack ? ` + ${audioTrack.namespace}/${audioTrack.name}` : ""),
    );
    this.videoTrack = videoTrack;
    if (audioTrack) {
      this.audioTrack = audioTrack;
    }

    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (!videoEl) {
      this.logger.error("Video element not found");
      return;
    }
    // Stop and detach the legacy MSE element so its decoder doesn't fight
    // with the canvas overlay.
    videoEl.pause();
    videoEl.removeAttribute("src");
    videoEl.srcObject = null;
    videoEl.load();

    const pipeline = new WebCodecsLocPipeline();
    try {
      await pipeline.setup({
        videoTrack,
        audioTrack,
        targets: { videoElement: videoEl },
        buffer: {
          minimalBufferMs: this.minimalBufferMs,
          targetLatencyMs: this.targetLatencyMs,
        },
        logger: this.logger,
      });
    } catch (e) {
      this.logger.error(
        `[WebCodecsLoc] setup failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return;
    }

    this.webcodecsPipeline = pipeline;
    this.currentPipeline = pipeline;
    this.refreshMuteLabel?.();
    this.resetWebCodecsRateController();
    this.playbackStarted = true;
    this.updateEngineLegend();

    // WebCodecs paints into its own canvas, overlaid on the <video>.
    this.bindOverlay(pipeline.getCanvas() ?? videoEl);

    // The hidden <video> element doesn't fire timeupdate while WebCodecs is
    // active, so drive the metric-panel refresh ourselves.
    this.webcodecsMetricsTimer = setInterval(() => {
      this.updateBufferLevelUI();
    }, 250);

    await this.subscribeToVideoTrack(videoTrack, (obj) => {
      pipeline.routeObject("video", obj as unknown as MOQObject);
    });
    if (audioTrack) {
      await this.subscribeLocAudioTrack(audioTrack, (obj) => {
        pipeline.routeObject("audio", obj);
      });
    }
  }

  /**
   * Subscribe to a LOC audio track and route MOQObjects into the pipeline.
   * The legacy MSE-aware subscribeToAudioTrack assumes a SourceBuffer pipeline
   * and pre-existing MediaSegmentBuffer state, neither of which apply to
   * WebCodecs LOC.
   */
  private async subscribeLocAudioTrack(
    track: WarpTrack,
    onObject: (obj: MOQObject) => void,
  ): Promise<void> {
    if (!this.client) {
      this.logger.error("Client not initialized");
      return;
    }
    const namespace = track.namespace || "";
    const trackKey = `${namespace}/${track.name}`;
    this.logger.info(`Subscribing to LOC audio track: ${trackKey}`);
    try {
      const trackAlias = await this.client.subscribeTrack(
        namespace,
        track.name,
        onObject,
      );
      this.trackSubscriptions.set(trackKey, trackAlias);
    } catch (error) {
      this.logger.error(
        `Error subscribing to LOC audio track ${trackKey}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Find a track from the catalog by namespace, name, and type
   */
  private getTrackFromCatalog(
    namespace: string,
    name: string,
    kind: string,
  ): WarpTrack | undefined {
    return this.catalogManager.getTrackFromCatalog(namespace, name, kind);
  }

  /**
   * @param tracks A list containing at most a video and audio warp track. The tracks are required to be protected.
   * @returns
   */
  private async setupDRM(tracks: WarpTrack[]): Promise<boolean> {
    try {
      let candidates: ContentProtection[] = [];
      let videoMimeType: string | undefined;
      let audioMimeType: string | undefined;
      for (const track of tracks) {
        const refIDs = track.contentProtectionRefIDs;
        if (!refIDs) {
          continue;
        }
        if (track.role === "video") {
          videoMimeType = this.msePipeline.generateVideoMimeType(track.codec);
        } else if (track.role === "audio") {
          audioMimeType = this.msePipeline.generateAudioMimeType(track.codec);
        }

        candidates = this.selectContentProtections(refIDs); //If several protected tracks exist, the last's DRM systems are chosen
        this.logger.info("candidates", candidates);
        this.logger.info(
          `DRM track: role=${track.role}, codec=${track.codec}, videoMimeType=${videoMimeType}, audioMimeType=${audioMimeType}`,
        );
        if (candidates.length === 0) {
          this.logger.error("No drm system found");
          return false;
        }
      }
      // Log all DRM systems available in this browser
      const availableSystems: string[] = [];
      if (await isWidevineSupported()) {
        availableSystems.push("widevine");
      }
      if (await isPlayreadySupported()) {
        availableSystems.push("playready");
      }
      if (await isFairplaySupported()) {
        availableSystems.push("fairplay");
      }
      this.logger.info(
        `Available DRM systems in browser: ${availableSystems.length > 0 ? availableSystems.join(", ") : "none"}`,
      );

      let selectedSystemID: string | null = null;
      let selectedDrmSystem: DRMSystem | null = null;
      let selectedInitDataType: string | null = null;
      let access: MediaKeySystemAccess | null = null;

      for (const candidate of candidates) {
        if (!candidate.drmSystem.systemID) {
          this.logger.error("DRM system SystemID is undefined, trying next");
          continue;
        }
        let drmSystemSupported = false;
        switch (candidate.drmSystem.systemID) {
          case this.widevine:
            drmSystemSupported = await isWidevineSupported();
            break;
          case this.playready:
            drmSystemSupported = await isPlayreadySupported();
            break;
          case this.fairplay:
            drmSystemSupported = await isFairplaySupported();
            break;
          case this.clearkey:
          case this.clearkeyCommon:
            try {
              await navigator.requestMediaKeySystemAccess("org.w3.clearkey", [
                {
                  initDataTypes: ["cenc"],
                  videoCapabilities: [
                    { contentType: 'video/mp4; codecs="avc1.4D401F"' },
                  ],
                },
              ]);
              drmSystemSupported = true;
            } catch {
              drmSystemSupported = false; // Safari does not support ClearKey
            }
            break;
        }
        if (!drmSystemSupported) {
          this.logger.info(
            `DRM system ${this.drmSystems[candidate.drmSystem.systemID]} not supported, trying next.`,
          );
          continue;
        }

        const isFairplay = candidate.drmSystem.systemID === this.fairplay;

        // Build capability config for requestMediaKeySystemAccess.
        // FairPlay is special: it does not use PSSH from the catalog.
        // Instead, init data arrives via the "encrypted" event on the
        // video element once encrypted segments are appended. However,
        // the capability check still needs valid codecs and initDataTypes.
        const buildConfig = (
          initDataTypes: string[],
          encryptionScheme?: string,
        ): MediaKeySystemConfiguration => ({
          initDataTypes,
          ...(videoMimeType && {
            videoCapabilities: [
              {
                contentType: videoMimeType,
                ...(encryptionScheme && { encryptionScheme }),
              },
            ],
          }),
          ...(audioMimeType && {
            audioCapabilities: [
              {
                contentType: audioMimeType,
                ...(encryptionScheme && { encryptionScheme }),
              },
            ],
          }),
        });

        // For FairPlay, try multiple configurations and key system strings.
        // Safari may accept different combos depending on version.
        const configsToTry: {
          keySystem: string;
          initDataType: string;
          config: MediaKeySystemConfiguration[];
        }[] = [];

        if (isFairplay) {
          configsToTry.push({
            keySystem: "com.apple.fps",
            initDataType: "sinf",
            config: [buildConfig(["sinf"], "cbcs")],
          });
        } else {
          configsToTry.push({
            keySystem: this.keySystems[candidate.drmSystem.systemID],
            initDataType: "cenc",
            config: [buildConfig(["cenc"])],
          });
        }

        for (const attempt of configsToTry) {
          try {
            this.logger.info(
              `Trying ${attempt.keySystem} with config: ${JSON.stringify(attempt.config)}`,
            );
            access = await navigator.requestMediaKeySystemAccess(
              attempt.keySystem,
              attempt.config,
            );
            selectedSystemID = candidate.drmSystem.systemID;
            selectedDrmSystem = candidate.drmSystem;
            selectedInitDataType = attempt.initDataType;
            this.activeDrmLabel = this.drmDisplayLabel(selectedSystemID);
            const resolvedConfig = access.getConfiguration();
            this.logger.info(
              `DRM accepted: keySystem=${attempt.keySystem}, initDataType=${attempt.initDataType}, resolvedConfig=${JSON.stringify(resolvedConfig)}`,
            );
            break;
          } catch (e) {
            this.logger.info(
              `Config rejected for ${attempt.keySystem}: ${e instanceof Error ? e.message : e}`,
            );
          }
        }

        if (access) {
          break;
        }
        this.logger.error(
          `Unable to setup DRM system ${this.drmSystems[candidate.drmSystem.systemID] ?? candidate.drmSystem.systemID}`,
        );
      }

      if (
        !access ||
        !selectedSystemID ||
        !selectedDrmSystem ||
        !selectedInitDataType
      ) {
        this.logger.error("No supported DRM system found");
        return false;
      }

      const keys = await access.createMediaKeys();
      const videoElement = document.getElementById(
        "videoPlayer",
      ) as HTMLVideoElement;

      // FairPlay requires a server certificate before key sessions can work
      if (
        selectedSystemID === this.fairplay &&
        selectedDrmSystem.certURL?.url
      ) {
        this.logger.info(
          `Fetching FairPlay server certificate from ${selectedDrmSystem.certURL.url}`,
        );
        const certResponse = await fetch(selectedDrmSystem.certURL.url);
        if (!certResponse.ok) {
          this.logger.error(
            `Failed to fetch FairPlay certificate: ${certResponse.statusText}`,
          );
          return false;
        }
        const certData = await certResponse.arrayBuffer();
        await keys.setServerCertificate(new Uint8Array(certData));
        this.logger.info("FairPlay server certificate set successfully");
      }

      await videoElement.setMediaKeys(keys);

      // FairPlay does not have PSSH data in the catalog/manifest.
      // Instead, init data arrives via the "encrypted" event on the video
      // element when encrypted media segments are appended to the MSE
      // SourceBuffer. We set up an event-driven flow here.
      if (selectedSystemID === this.fairplay) {
        this.logger.info(
          "FairPlay: waiting for encrypted event on video element",
        );
        const drmSystem = selectedDrmSystem;
        const systemID = selectedSystemID;
        videoElement.addEventListener("encrypted", async (event) => {
          this.logger.info(
            `FairPlay encrypted event: initDataType=${event.initDataType}, initData length=${event.initData?.byteLength}`,
          );
          if (!event.initData) {
            this.logger.error("FairPlay encrypted event has no initData");
            return;
          }
          const session = videoElement.mediaKeys?.createSession();
          if (!session) {
            this.logger.error(
              "Failed to create MediaKeySession from encrypted event",
            );
            return;
          }
          session.addEventListener("message", (msg) =>
            this.handleMessage(
              msg as MediaKeyMessageEvent,
              session,
              drmSystem,
              systemID,
            ),
          );
          try {
            await session.generateRequest("sinf", event.initData);
            this.logger.info("FairPlay generateRequest succeeded");
          } catch (e) {
            this.logger.error(`FairPlay generateRequest failed: ${e}`);
          }
        });
        return true;
      }

      // Widevine / PlayReady / ClearKey: proactive flow using PSSH from catalog
      const session = videoElement.mediaKeys?.createSession();
      if (!session) {
        this.logger.error("Failed to create MediaKeySession");
        return false;
      }

      session.addEventListener("message", (msg) =>
        this.handleMessage(
          msg as MediaKeyMessageEvent,
          session,
          selectedDrmSystem,
          selectedSystemID,
        ),
      );

      if (!selectedDrmSystem.pssh) {
        this.logger.error(
          `Failed to find PSSH for DRM system ${this.drmSystems[selectedSystemID]}`,
        );
        return false;
      }
      const initData = this.base64ToArrayBuffer(selectedDrmSystem.pssh);
      this.logger.info("initData", this.arrayBufferToBase64(initData));
      await session.generateRequest(selectedInitDataType, initData);
      return true;
    } catch (e) {
      this.logger.error(`EME Initialization failed: ${e}`);
      return false;
    }
  }

  /**
   * Match contentProtectionRefIDs from the track, to the corresponding contenProtections refIDs
   */
  private selectContentProtections(refIDs: string[]): Array<ContentProtection> {
    const protections: Array<ContentProtection> = [];
    for (const refID of refIDs) {
      const cps = this.catalogManager.getCatalog()?.contentProtections;
      if (cps) {
        for (const cp of cps) {
          if (refID === cp.refID) {
            protections.push(cp);
          }
        }
      }
    }
    return protections;
  }

  /**
   * Handles EME session message calls. Makes a request to the DRM license server and passes that response to EME
   */
  private async handleMessage(
    event: MediaKeyMessageEvent,
    session: MediaKeySession,
    drmSystem: DRMSystem,
    systemID: string,
  ): Promise<void> {
    const licenseURL = drmSystem.laURL?.url;
    if (!licenseURL) {
      this.logger.error(
        "License URL not configured, cannot request license server",
      );
      return;
    }
    let license: BufferSource | undefined;
    try {
      if (systemID === this.widevine) {
        license = await this.makeWidevineRequest(event, licenseURL);
      } else if (this.drmSystems[systemID] === "clearkey") {
        license = await this.makeClearkeyRequest(event, licenseURL);
      } else if (systemID === this.playready) {
        license = await this.makePlayreadyRequest(event, licenseURL);
      } else if (systemID === this.fairplay) {
        license = await this.makeFairplayRequest(event, licenseURL);
      }
    } catch (error) {
      this.logger.error(
        `License request failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }
    if (!license) {
      this.logger.error("No license found.");
      return;
    }
    try {
      await session.update(license);
      this.logger.info("Successfully updated MediaKeySession with license");
    } catch (e) {
      this.logger.error(`Failed to update MediaKeySession: ${e}`);
    }
  }

  private async makeClearkeyRequest(
    event: MediaKeyMessageEvent,
    licenseUrl: string,
  ): Promise<BufferSource | undefined> {
    const request = JSON.parse(new TextDecoder().decode(event.message)) as {
      kids: string[];
    };
    let response: Response;
    try {
      response = await fetch(licenseUrl, {
        method: "POST",
        // Avoid forcing a CORS preflight for ClearKey JSON requests.
        body: JSON.stringify(request),
      });
    } catch (error) {
      throw new Error(
        `ClearKey fetch failed for ${licenseUrl}: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }

    if (!response.ok) {
      throw new Error(`ClearKey request failed: ${response.statusText}`);
    }

    interface clearkeyResponse {
      kty: string;
      k: string;
      kid: string;
    }

    const { keys } = (await response.json()) as { keys: clearkeyResponse[] };

    if (keys.length === 0) {
      throw new Error("No matching ClearKey keys found for requested kids");
    }
    return new TextEncoder().encode(JSON.stringify({ keys }));
  }

  private async makeWidevineRequest(
    event: MediaKeyMessageEvent,
    licenseUrl: string,
  ): Promise<BufferSource | undefined> {
    const licenseResponse = await fetch(licenseUrl, {
      method: "POST",
      body: event.message,
    });
    return await licenseResponse.arrayBuffer();
  }

  private async makePlayreadyRequest(
    event: MediaKeyMessageEvent,
    licenseUrl: string,
  ): Promise<BufferSource | undefined> {
    const xml = new TextDecoder("utf-16").decode(event.message);
    const dom = new DOMParser().parseFromString(xml, "application/xml");

    // Extract custom HTTP headers from XML
    const headers = new Headers();
    for (const header of Array.from(dom.getElementsByTagName("HttpHeader"))) {
      headers.set(
        header.getElementsByTagName("name")[0].textContent,
        header.getElementsByTagName("value")[0].textContent,
      );
    }

    // Extract and decode the base64 challenge
    const challenge = dom.getElementsByTagName("Challenge")[0].textContent;
    const licenseResponse = await fetch(licenseUrl, {
      method: "POST",
      headers,
      body: this.base64ToArrayBuffer(challenge),
    });
    return await licenseResponse.arrayBuffer();
  }

  private async makeFairplayRequest(
    event: MediaKeyMessageEvent,
    licenseUrl: string,
  ): Promise<BufferSource | undefined> {
    const licenseResponse = await fetch(licenseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: event.message,
    });
    return await this.parseCkcResponse(licenseResponse);
  }

  /**
   * Parse a FairPlay CKC (Content Key Context) response.
   * License servers return CKC in various formats: raw binary, base64 text,
   * XML-wrapped (<ckc>base64</ckc>), or JSON-wrapped ({ckc/CkcMessage/License: base64}).
   */
  private async parseCkcResponse(
    response: Response,
  ): Promise<ArrayBuffer | undefined> {
    const contentType = response.headers.get("content-type") || "";

    // Binary response — return as-is
    if (contentType.includes("application/octet-stream")) {
      return await response.arrayBuffer();
    }

    const text = await response.text();

    // JSON-wrapped CKC
    if (
      contentType.includes("application/json") ||
      text.trimStart()[0] === "{"
    ) {
      try {
        const json = JSON.parse(text) as Record<string, string>;
        const b64 = json["ckc"] ?? json["CkcMessage"] ?? json["License"];
        if (b64) {
          return this.base64ToArrayBuffer(b64);
        }
      } catch {
        this.logger.error("Failed to parse FairPlay JSON CKC response");
        return undefined;
      }
    }

    // XML-wrapped CKC: <ckc>base64</ckc>
    if (contentType.includes("xml") || text.trimStart()[0] === "<") {
      const match = text.match(/<ckc>([\s\S]*?)<\/ckc>/);
      if (match?.[1]) {
        return this.base64ToArrayBuffer(match[1].trim());
      }
    }

    // Plain base64 text
    try {
      return this.base64ToArrayBuffer(text.trim());
    } catch {
      this.logger.error("Failed to decode FairPlay CKC response as base64");
      return undefined;
    }
  }

  private asExactArrayBuffer(
    data: Uint8Array | ArrayBuffer,
    logPrefix: string,
  ): ArrayBuffer {
    if (data instanceof ArrayBuffer) {
      if (data.byteLength === 0) {
        throw new Error(`${logPrefix} Received empty ArrayBuffer (zero bytes)`);
      }
      return data;
    }

    if (data.byteLength === 0) {
      throw new Error(`${logPrefix} Received empty Uint8Array (zero bytes)`);
    }

    if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
      return data.buffer as ArrayBuffer;
    }

    return data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength,
    ) as ArrayBuffer;
  }

  private groupIdToSequenceNumber(groupId: bigint, logPrefix: string): number {
    if (groupId < 0n || groupId > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(
        `${logPrefix} Group ${groupId} exceeds JavaScript safe integer range`,
      );
    }
    return Number(groupId);
  }

  private decodeTrackInitSegment(
    track: WarpTrack,
    kind: "video" | "audio",
  ): ArrayBuffer {
    const type = kind === "video" ? "Video" : "Audio";

    const initData = this.catalogManager.getInitData(track);
    if (!initData) {
      throw new Error(
        `[${type}InitSegment] No init data found for ${kind} track (initRef=${track.initRef})`,
      );
    }

    const encodedInit = this.base64ToArrayBuffer(initData);
    this.logger.info(
      `[${type}InitSegment] Decoded init segment: ${encodedInit.byteLength} bytes`,
    );

    if (!isLocmafTrack(track)) {
      if (kind === "video") {
        this.videoLocmafState = null;
      } else {
        this.audioLocmafState = null;
      }
      return encodedInit;
    }

    const initializedTrack = initializeLocmafTrack(track, encodedInit);
    if (kind === "video") {
      this.videoLocmafState = initializedTrack.state;
    } else {
      this.audioLocmafState = initializedTrack.state;
    }

    if (!initializedTrack.initWasReconstructed) {
      this.logger.info(
        `[${type}InitSegment] Using advertised CMAF init segment for locmaf track`,
      );
      return this.asExactArrayBuffer(encodedInit, `[${type}InitSegment]`);
    }

    this.logger.info(
      `[${type}InitSegment] Reconstructed locmaf init segment: ${initializedTrack.state.initSegment.byteLength} bytes`,
    );

    return this.asExactArrayBuffer(
      initializedTrack.state.initSegment,
      `[${type}InitSegment]`,
    );
  }

  private decodeTrackMediaObject(
    track: WarpTrack,
    kind: "video" | "audio",
    obj: MOQObject,
  ): { data: ArrayBuffer; trackInfo?: MediaTrackInfo } | undefined {
    const type = kind === "video" ? "Video" : "Audio";
    const logPrefix = `[${type}MediaBuffer]`;

    if (!isLocmafTrack(track)) {
      return { data: this.asExactArrayBuffer(obj.data, logPrefix) };
    }

    const locmafState =
      kind === "video" ? this.videoLocmafState : this.audioLocmafState;
    if (!locmafState) {
      throw new Error(`${logPrefix} Missing locmaf state`);
    }

    const sequenceNumber = this.groupIdToSequenceNumber(
      obj.location.group,
      logPrefix,
    );
    const fragment = decompressMoofWithTrackInfo(
      obj.data,
      sequenceNumber,
      locmafState,
    );
    if (!fragment) {
      return undefined;
    }

    return {
      data: this.asExactArrayBuffer(fragment.bytes, logPrefix),
      trackInfo: fragment.trackInfo,
    };
  }

  /**
   * Install (or remove) the destination for CTA-608 caption snapshots.
   * Called by whatever renders captions; extraction stays off until a sink
   * is present.
   */
  public setCc608Sink(sink: Cc608Sink | null): void {
    this.cc608Sink = sink;
    this.resetCc608Source();
  }

  /** User-facing captions on/off switch. */
  public setCc608Enabled(enabled: boolean): void {
    if (this.cc608Enabled === enabled) {
      return;
    }
    this.cc608Enabled = enabled;
    this.resetCc608Source();
  }

  public isCc608Enabled(): boolean {
    return this.cc608Enabled;
  }

  /**
   * Throw away all CTA-608 decoder state and rebuild the source if the
   * current track still qualifies.
   *
   * A 608 decoder that keeps state across a discontinuity can flip up a
   * caption whose pop-on build belongs to the *previous* stream — a wrong
   * caption rather than a missing one. So this runs on every init-segment
   * change, track switch, namespace switch and teardown.
   */
  private resetCc608Source(): void {
    this.cc608Source = null;

    if (!this.cc608Enabled || !this.cc608Sink || !this.videoTrack) {
      return;
    }

    // The SEI walker handles AVC (1-byte NAL header) and HEVC (2-byte); AV1
    // carries captions in a metadata OBU instead and is out of scope. This is
    // an allow-list, not an `av01` deny-list: an unrecognised codec must not
    // silently reach the SEI walker.
    if (!codecCanCarryCta608(this.videoTrack.codec)) {
      this.logger.info(
        `[CC608] Skipping CTA-608 extraction for unsupported codec ` +
          `"${this.videoTrack.codec ?? "(none)"}"`,
      );
      return;
    }

    this.cc608Source = new Cc608Source(this.cc608Sink, this.logger);
  }

  /**
   * Feed a decoded video fragment's samples to the CTA-608 extractor.
   *
   * Called after the segment has been queued for append, so caption work can
   * never delay playback, and wrapped so a caption failure can never break
   * it either. `fragment` is plain CMAF for both `packaging: "cmaf"` and
   * `packaging: "locmaf"` — LOCMAF objects are reconstructed to canonical
   * `moof`+`mdat` by `decodeTrackMediaObject` before they get here — so this
   * single call site covers both packagings.
   */
  private extractCc608FromVideoFragment(
    fragment: ArrayBuffer,
    trackInfo: MediaTrackInfo,
  ): void {
    const source = this.cc608Source;
    if (!source) {
      return;
    }
    try {
      extractCta608FromFragment(
        fragment,
        trackInfo.timescale,
        source,
        this.logger,
      );
    } catch (e) {
      this.logger.warn(
        `[CC608] CTA-608 extraction failed: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }

  /**
   * Setup MediaSource and SourceBuffer for video playback
   * This will initialize shared resources for both audio and video
   */
  private setupVideoPlayback(track: WarpTrack): void {
    this.logger.info("setupVideoPlayback called");

    // Store the video track reference
    this.videoTrack = track;

    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (!videoEl) {
      this.logger.error("Video element not found");
      return;
    }

    // The MsePipeline now drives the metric panels through getLatencySnapshot();
    // hand it the <video> element so it can read currentTime / playbackRate.
    this.msePipeline.attachVideoElement(videoEl);
    this.currentPipeline = this.msePipeline;
    this.refreshMuteLabel?.();
    this.updateEngineLegend();

    // MSE paints into the <video> element itself.
    this.bindOverlay(videoEl);

    // Reset previous source if any
    videoEl.pause();
    videoEl.removeAttribute("src");
    videoEl.srcObject = null;
    videoEl.load();

    // Create the appropriate MediaSource implementation.
    // iOS Safari does not support MediaSource but provides ManagedMediaSource
    // (Safari 17+). ManagedMediaSource must be attached via srcObject.
    if (
      typeof ManagedMediaSource !== "undefined" &&
      typeof MediaSource === "undefined"
    ) {
      this.sharedMediaSource = new ManagedMediaSource();
      this.usingManagedMediaSource = true;
      videoEl.disableRemotePlayback = true;
      // ManagedMediaSource is a valid MediaProvider in Safari, but our type
      // declaration doesn't extend MediaSource (the APIs differ), so we cast.
      videoEl.srcObject = this.sharedMediaSource as unknown as MediaSource;
      this.logger.info(
        "[SharedMediaSource] Using ManagedMediaSource (iOS/Safari)",
      );
    } else {
      this.sharedMediaSource = new MediaSource();
      this.usingManagedMediaSource = false;
      videoEl.src = URL.createObjectURL(this.sharedMediaSource);
      this.logger.info("[SharedMediaSource] Using standard MediaSource");
    }

    // Create and store media segment buffers for video
    this.videoMediaSegmentBuffer = new MediaSegmentBuffer({
      onSegmentReady: (segment) => {
        this.logger.debug(
          `[VideoMediaSegmentBuffer] Segment ready with baseMediaDecodeTime: ${segment.trackInfo.baseMediaDecodeTime}, timescale: ${segment.trackInfo.timescale}`,
        );
      },
    });

    // Create and store media buffer for video
    this.videoMediaBuffer = new MediaBuffer();

    // Setup MediaSource open event
    this.sharedMediaSource.addEventListener("sourceopen", () => {
      this.logger.info(
        `[SharedMediaSource] sourceopen - readyState: ${this.sharedMediaSource?.readyState}`,
      );

      try {
        if (!this.sharedMediaSource) {
          this.logger.error("SharedMediaSource is null");
          return;
        }

        // Create video source buffer
        const videoMimeType = this.msePipeline.generateVideoMimeType(
          track.codec,
        );
        this.logger.debug(
          `[SharedMediaSource] Using video mimeType: ${videoMimeType}`,
        );

        this.videoSourceBuffer =
          this.sharedMediaSource.addSourceBuffer(videoMimeType);
        this.logger.info("[VideoSourceBuffer] Created successfully");
      } catch (e) {
        this.logger.error("Could not add VideoSourceBuffer: " + e);
        return;
      }

      // Setup video source buffer event listeners
      this.videoSourceBuffer?.addEventListener("error", (e) => {
        this.logger.error(`[VideoSourceBuffer] ERROR: ${e}`);
      });

      this.videoSourceBuffer?.addEventListener("abort", () => {
        this.logger.error("[VideoSourceBuffer] ABORT event");
      });

      this.videoSourceBuffer?.addEventListener("update", () => {
        // Update event handler - intentionally empty as we only need to track updateend
      });

      this.videoSourceBuffer?.addEventListener("updateend", () => {
        try {
          const ranges = [];
          for (
            let i = 0;
            i < (this.videoSourceBuffer?.buffered.length || 0);
            i++
          ) {
            ranges.push(
              `[${
                this.videoSourceBuffer?.buffered.start(i).toFixed(2) || "?"
              } - ${this.videoSourceBuffer?.buffered.end(i).toFixed(2) || "?"}]`,
            );
          }
          this.logger.debug(
            `[VideoSourceBuffer] Buffered ranges: ${ranges.join(", ")}`,
          );
        } catch (e) {
          this.logger.error(
            `[VideoSourceBuffer] Error reading buffered ranges: ${e}`,
          );
        }
      });

      // Initialize counter for tracking received video objects
      let videoObjectsReceived = 0;

      try {
        if (
          !this.videoMediaBuffer ||
          !this.videoMediaSegmentBuffer ||
          !this.videoSourceBuffer
        ) {
          this.logger.error(
            `[Video] Initialization failed. Missing: ${[
              !this.videoMediaBuffer && "MediaBuffer",
              !this.videoMediaSegmentBuffer && "SegmentBuffer",
              !this.videoSourceBuffer && "SourceBuffer",
            ]
              .filter(Boolean)
              .join(", ")}`,
          );
          return;
        }

        const videoInitSegment = this.decodeTrackInitSegment(track, "video");

        this.msePipeline.processInitSegment(
          videoInitSegment,
          this.videoMediaBuffer,
          this.videoMediaSegmentBuffer,
          this.videoSourceBuffer,
          "Video",
        );

        // New init segment / new video track: 608 state from the previous
        // one must not survive into this one.
        this.resetCc608Source();
      } catch (e) {
        this.logger.error(
          `[VideoInitSegment] Failed to process video CMAF init segment: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
        return;
      }

      // Any previous subscriptions will be managed through the trackSubscriptions map

      // Log the current state of trackSubscriptions before subscribing
      this.logger.info(
        `Current track subscriptions before subscribing: ${this.trackSubscriptions.size}`,
      );

      // Subscribe to the video track and store the subscription
      this.subscribeToVideoTrack(
        track,
        (obj: {
          data: Uint8Array | ArrayBuffer;
          timing?: { baseMediaDecodeTime?: number; timescale?: number };
        }) => {
          try {
            const decoded = this.decodeTrackMediaObject(
              track,
              "video",
              obj as MOQObject,
            );
            if (!decoded) {
              return;
            }
            obj.data = decoded.data;

            if (!this.videoMediaBuffer || !this.videoMediaSegmentBuffer) {
              this.logger.error(
                "[VideoMediaBuffer] Video buffers not initialized",
              );
              return;
            }

            // Parse the media segment to extract timing information
            const trackInfo =
              decoded.trackInfo ??
              this.videoMediaBuffer.parseMediaSegment(obj.data);

            // Add timing information to the object
            obj.timing = {
              baseMediaDecodeTime: trackInfo.baseMediaDecodeTime,
              timescale: trackInfo.timescale,
            };

            // Add the media segment to the media segment buffer and get the segment object
            const mediaSegment = this.videoMediaSegmentBuffer.addMediaSegment(
              obj.data,
              trackInfo,
            );

            // Track buffer level before appending (this is the minimum point)
            this.trackMinimumBufferLevel();

            // Append the segment to the source buffer via mediaSegmentBuffer only
            this.videoMediaSegmentBuffer.appendToSourceBuffer(mediaSegment);

            // In-band CTA-608. Runs after the append is queued so it can
            // never delay playback; `decoded.data` is CMAF for both the
            // "cmaf" and "locmaf" packagings.
            this.extractCc608FromVideoFragment(decoded.data, trackInfo);

            // Track received video objects
            videoObjectsReceived++;

            // Only log every 10th segment to reduce logging overhead
            if (videoObjectsReceived % 10 === 0) {
              this.logger.debug(
                `[VideoMediaSegmentBuffer] Queued segment with baseMediaDecodeTime: ${trackInfo.baseMediaDecodeTime}`,
              );
            }

            // Only log detailed information every 10 segments to reduce overhead
            if (videoObjectsReceived % 10 === 0 || videoObjectsReceived <= 5) {
              const pendingCount = this.videoMediaSegmentBuffer[
                "pendingSegments"
              ]
                ? this.videoMediaSegmentBuffer["pendingSegments"].length
                : 0;
              this.logger.info(
                `[VideoSegment] Received segment #${videoObjectsReceived} - ${
                  obj.data.byteLength
                } bytes. Segments: ${this.videoMediaSegmentBuffer.getSegmentCount()}, Pending: ${pendingCount}`,
              );

              if (obj.timing) {
                this.logger.debug(
                  `[VideoSegment] Timing info - baseMediaDecodeTime: ${obj.timing.baseMediaDecodeTime}, timescale: ${obj.timing.timescale}`,
                );
              }
            }

            // Track the number of objects received
            this.videoObjectsReceived = videoObjectsReceived;

            // Check if we have enough buffer duration to mark the buffer as ready
            if (!this.videoBufferReady && this.videoMediaSegmentBuffer) {
              const bufferDurationSec =
                this.videoMediaSegmentBuffer.getBufferDuration();
              const bufferDurationMs = bufferDurationSec * 1000;

              // Start once we have the minimal buffer, not the full target
              // latency: the control loop steers latency to the target after
              // playback begins. Gating on target could exceed what a
              // small-object track's buffer can hold and deadlock the start.
              if (bufferDurationMs >= this.minimalBufferMs) {
                this.videoBufferReady = true;
                this.logger.info(
                  `[Video] Buffer ready with ${bufferDurationMs.toFixed(
                    0,
                  )}ms duration (${
                    this.videoObjectsReceived
                  } objects), minimal buffer: ${this.minimalBufferMs}ms`,
                );

                // Check if we can start playback (depends on audio buffer state too)
                this.checkBuffersAndStartPlayback();
              }
            }

            // Log video element state (only every 30 segments to avoid excessive logging)
            if (videoObjectsReceived % 30 === 0) {
              this.logger.debug(
                `[Video] readyState: ${
                  videoEl.readyState
                }, currentTime: ${videoEl.currentTime.toFixed(2)}, paused: ${
                  videoEl.paused
                }`,
              );
            }
          } catch (e) {
            this.logger.error(
              `[VideoMediaBuffer] Error parsing media segment: ${e}`,
            );
          }
        },
      );

      // MediaSource event listeners
      this.sharedMediaSource?.addEventListener("sourceended", () => {
        this.logger.debug(
          `[SharedMediaSource] sourceended - readyState: ${this.sharedMediaSource?.readyState}`,
        );
      });

      this.sharedMediaSource?.addEventListener("sourceclose", () => {
        this.logger.info(
          `[SharedMediaSource] sourceclose - readyState: ${this.sharedMediaSource?.readyState}`,
        );
      });

      // Now check if we also need to set up an audio SourceBuffer
      if (this.audioTrack) {
        this.logger.info(
          "[SharedMediaSource] Video setup complete, now setting up audio source buffer",
        );
        this.setupAudioSourceBuffer();
      } else {
        this.logger.info(
          "[SharedMediaSource] Video setup complete, no audio track available",
        );
      }
    });
  }

  /**
   * Subscribe to the selected video track and feed objects to the SourceBuffer
   */
  private async subscribeToVideoTrack(
    track: WarpTrack,
    onObject: (obj: {
      data: Uint8Array | ArrayBuffer;
      timing?: { baseMediaDecodeTime?: number; timescale?: number };
    }) => void,
  ): Promise<void> {
    if (!this.client) {
      this.logger.error("Client not initialized");
      return;
    }

    const namespace = track.namespace || "";
    const trackName = track.name;
    const trackKey = `${namespace}/${trackName}`;

    this.logger.info(`Subscribing to video track: ${trackKey}`);
    this.logger.debug(
      `Current trackSubscriptions size before subscribing: ${this.trackSubscriptions.size}`,
    );

    try {
      // Subscribe to the track and get the track alias
      this.logger.debug("Calling client.subscribeTrack...");
      const trackAlias = await this.client.subscribeTrack(
        namespace,
        trackName,
        (obj: MOQObject) => {
          onObject(obj);
        },
      );
      this.logger.debug(
        `Received track alias: ${trackAlias} from client.subscribeTrack`,
      );

      // Store the track subscription in the trackSubscriptions map
      this.trackSubscriptions.set(trackKey, trackAlias);
      this.logger.debug(
        `Added track to trackSubscriptions map with key: ${trackKey}`,
      );
      this.logger.debug(
        `trackSubscriptions size after adding: ${this.trackSubscriptions.size}`,
      );
      this.logger.debug(
        `Successfully subscribed to video track ${trackKey} with alias ${trackAlias}`,
      );

      // Log all current track subscriptions
      if (this.trackSubscriptions.size > 0) {
        this.logger.info("Current track subscriptions:");
        this.trackSubscriptions.forEach((alias, key) => {
          this.logger.info(`  - ${key}: ${alias}`);
        });
      }

      // Track subscriptions are managed through the trackSubscriptions map
      // Unsubscribing will be handled in the stopPlayback method
    } catch (error) {
      this.logger.error(
        `Error subscribing to video track ${trackKey}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    }
  }

  /**
   * Decode base64 to ArrayBuffer
   */
  private isSafari(): boolean {
    const ua = navigator.userAgent;
    return (
      ua.includes("Safari") &&
      !ua.includes("Chrome") &&
      !ua.includes("Chromium")
    );
  }

  private base64ToArrayBuffer(base64: string): ArrayBuffer {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }

  private base64URLToArrayBuffer(base64url: string): ArrayBuffer {
    let base64 = base64url.replace(/-/g, "+").replace(/_/g, "/");
    while (base64.length % 4 !== 0) {
      base64 += "=";
    }
    return this.base64ToArrayBuffer(base64);
  }

  private arrayBufferToBase64Url(buffer: BufferSource): string {
    const bytes =
      buffer instanceof ArrayBuffer
        ? new Uint8Array(buffer)
        : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  }

  private arrayBufferToBase64(buffer: BufferSource): string {
    const bytes =
      buffer instanceof ArrayBuffer
        ? new Uint8Array(buffer)
        : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary).replace(/=+$/, "");
  }

  /**
   * Subscribe to a track
   * @param track The track to subscribe to
   */
  private async subscribeToTrack(track: WarpTrack): Promise<void> {
    if (!this.client || !this.connection) {
      this.logger.error("Cannot subscribe to track: Not connected");
      return;
    }

    try {
      const namespace = track.namespace || "";
      const trackName = track.name;

      this.logger.info(`Subscribing to track: ${namespace}/${trackName}`);

      // Subscribe to the track
      // The client.subscribeTrack method will internally call getNextRequestId()
      // to ensure a unique request ID is used for this subscription
      const trackAlias = await this.client.subscribeTrack(
        namespace,
        trackName,
        (obj: MOQObject) => {
          this.logger.debug(
            `Received object for track ${trackName} with size ${obj.data.byteLength} bytes`,
          );
          // Here you would handle the track data, e.g., decode and play video/audio
        },
      );

      // Store the subscription
      this.trackSubscriptions.set(`${namespace}/${trackName}`, trackAlias);
      this.logger.info(
        `Subscribed to track ${namespace}/${trackName} with alias ${trackAlias}`,
      );
    } catch (error) {
      this.logger.error(
        `Error subscribing to track: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Setup MediaSource and SourceBuffer for audio playback
   * This will share the video element and MediaSource with the video track
   */
  private setupAudioPlayback(track: WarpTrack): void {
    this.logger.debug("setupAudioPlayback called");

    // Store the audio track reference
    this.audioTrack = track;

    // Log audio track information
    this.logger.info(`Setting up audio playback for track: ${track.name}`);
    this.logger.info(`Audio codec: ${track.codec || "mp4a.40.2"}`);
    this.logger.info(`Audio MIME type: ${track.mimeType || "audio/mp4"}`);

    if (track.samplerate) {
      this.logger.info(`Audio sample rate: ${track.samplerate} Hz`);
    }

    if (track.channelConfig) {
      this.logger.info(`Audio channels: ${track.channelConfig}`);
    }

    // Create media buffer and segment buffer for audio
    this.audioMediaBuffer = new MediaBuffer();
    this.audioMediaSegmentBuffer = new MediaSegmentBuffer({
      onSegmentReady: (segment) => {
        this.logger.debug(
          `[AudioMediaSegmentBuffer] Segment ready with baseMediaDecodeTime: ${segment.trackInfo.baseMediaDecodeTime}, timescale: ${segment.trackInfo.timescale}`,
        );
      },
    });

    // Get the video element (we'll use the same element for both audio and video)
    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (!videoEl) {
      this.logger.error("Video element not found, cannot setup audio");
      return;
    }

    // Check if MediaSource is already set up (from video setup).
    // Standard MediaSource uses a blob: URL, ManagedMediaSource uses srcObject.
    const mediaSourceAttached = this.usingManagedMediaSource
      ? videoEl.srcObject !== null
      : videoEl.src && videoEl.src.startsWith("blob:");
    if (!mediaSourceAttached) {
      this.logger.info(
        "MediaSource not set up yet. Audio setup should happen after video setup.",
      );
      return;
    }

    // Check if the MediaSource is open and ready for adding source buffers
    if (this.sharedMediaSource?.readyState === "open") {
      this.logger.info(
        "[SharedMediaSource] MediaSource is open, setting up audio source buffer",
      );
      this.setupAudioSourceBuffer();
    } else {
      this.logger.warn(
        "[SharedMediaSource] MediaSource not open yet, audio source buffer will be set up when MediaSource opens",
      );
      // The video sourceopen handler will call setupAudioSourceBuffer
    }
  }

  /**
   * Set up the audio source buffer in the shared MediaSource
   * This is called from either setupAudioPlayback or the video MediaSource sourceopen handler
   */
  private setupAudioSourceBuffer(): void {
    if (!this.audioTrack) {
      this.logger.error(
        "[AudioSourceBuffer] No audio track available for setup",
      );
      return;
    }

    if (!this.sharedMediaSource) {
      this.logger.error(
        "[AudioSourceBuffer] Shared MediaSource not initialized",
      );
      return;
    }

    if (this.sharedMediaSource.readyState !== "open") {
      this.logger.error(
        `[AudioSourceBuffer] Cannot add audio source buffer - MediaSource is in state: ${this.sharedMediaSource.readyState}`,
      );
      return;
    }

    if (this.audioSourceBuffer) {
      this.logger.warn(
        "[AudioSourceBuffer] Audio source buffer already initialized",
      );
      return;
    }

    try {
      // Create audio source buffer
      const audioMimeType = this.msePipeline.generateAudioMimeType(
        this.audioTrack.codec,
      );
      this.logger.info(
        `[AudioSourceBuffer] Using audio mimeType: ${audioMimeType}`,
      );

      this.audioSourceBuffer =
        this.sharedMediaSource.addSourceBuffer(audioMimeType);
      this.logger.info("[AudioSourceBuffer] Created successfully");
    } catch (e) {
      this.logger.error(
        `[AudioSourceBuffer] Could not add audio source buffer: ${e}`,
      );
      return;
    }

    // Set up event listeners for audio source buffer
    this.audioSourceBuffer.addEventListener("error", (e) => {
      this.logger.error(`[AudioSourceBuffer] ERROR: ${e}`);
    });

    this.audioSourceBuffer.addEventListener("abort", () => {
      this.logger.error("[AudioSourceBuffer] ABORT event");
    });

    this.audioSourceBuffer.addEventListener("update", () => {
      // Update event handler - intentionally empty as we only need to track updateend
    });

    this.audioSourceBuffer.addEventListener("updateend", () => {
      try {
        const ranges = [];
        for (
          let i = 0;
          i < (this.audioSourceBuffer?.buffered.length || 0);
          i++
        ) {
          ranges.push(
            `[${
              this.audioSourceBuffer?.buffered.start(i).toFixed(2) || "?"
            } - ${this.audioSourceBuffer?.buffered.end(i).toFixed(2) || "?"}]`,
          );
        }
        this.logger.debug(
          `[AudioSourceBuffer] Buffered ranges: ${ranges.join(", ")}`,
        );
      } catch (e) {
        this.logger.error(
          `[AudioSourceBuffer] Error reading buffered ranges: ${e}`,
        );
      }
    });

    // Set the audio source buffer in the media segment buffer
    if (!this.audioMediaSegmentBuffer) {
      this.logger.error(
        "[AudioSourceBuffer] Audio media segment buffer not initialized",
      );
      return;
    }

    this.audioMediaSegmentBuffer.setSourceBuffer(this.audioSourceBuffer);

    try {
      if (
        !this.audioMediaBuffer ||
        !this.audioMediaSegmentBuffer ||
        !this.audioSourceBuffer
      ) {
        this.logger.info(
          `[Audio] Initialization failed. Missing: ${[
            !this.audioMediaBuffer && "MediaBuffer",
            !this.audioMediaSegmentBuffer && "SegmentBuffer",
            !this.audioSourceBuffer && "SourceBuffer",
          ]
            .filter(Boolean)
            .join(", ")}`,
        );
        return;
      }

      const audioInitSegment = this.decodeTrackInitSegment(
        this.audioTrack,
        "audio",
      );

      this.msePipeline.processInitSegment(
        audioInitSegment,
        this.audioMediaBuffer,
        this.audioMediaSegmentBuffer,
        this.audioSourceBuffer,
        "Audio",
      );

      // Subscribe to the audio track now that we're ready to receive data
      this.subscribeToAudioTrack();
    } catch (e) {
      this.logger.error(
        `[AudioInitSegment] Failed to process audio CMAF init segment: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }

  /**
   * Subscribe to the audio track
   * This is called once the audio source buffer is set up and ready
   */
  private subscribeToAudioTrack(): void {
    if (!this.audioTrack) {
      this.logger.error(
        "[AudioTrackSubscription] No audio track to subscribe to",
      );
      return;
    }

    const namespace = this.audioTrack.namespace || "";
    const trackName = this.audioTrack.name;
    const trackKey = `${namespace}/${trackName}`;
    const audioTrack = this.audioTrack;

    this.logger.info(
      `[AudioTrackSubscription] Subscribing to audio track: ${trackKey}`,
    );

    if (!this.client) {
      this.logger.error("[AudioTrackSubscription] Client not initialized");
      return;
    }

    // Define callback function for handling audio objects
    const onAudioObject = (obj: {
      data: Uint8Array | ArrayBuffer;
      timing?: { baseMediaDecodeTime?: number; timescale?: number };
    }) => {
      try {
        const decoded = this.decodeTrackMediaObject(
          audioTrack,
          "audio",
          obj as MOQObject,
        );
        if (!decoded) {
          return;
        }
        obj.data = decoded.data;

        // Make sure audio buffers are initialized
        if (!this.audioMediaBuffer || !this.audioMediaSegmentBuffer) {
          this.logger.error("[AudioMediaBuffer] Audio buffers not initialized");
          return;
        }

        // Parse the media segment to extract timing information
        const trackInfo =
          decoded.trackInfo ??
          this.audioMediaBuffer.parseMediaSegment(obj.data);

        // Add timing information to the object
        obj.timing = {
          baseMediaDecodeTime: trackInfo.baseMediaDecodeTime,
          timescale: trackInfo.timescale,
        };

        // Add the media segment to the media segment buffer and get the segment object
        const mediaSegment = this.audioMediaSegmentBuffer.addMediaSegment(
          obj.data,
          trackInfo,
        );

        // Track buffer level before appending (this is the minimum point)
        this.trackMinimumBufferLevel();

        // Append the segment to the source buffer via mediaSegmentBuffer
        this.audioMediaSegmentBuffer.appendToSourceBuffer(mediaSegment);

        // Track the number of audio objects received
        this.audioObjectsReceived++;

        // Log timing information periodically (not for every segment to avoid too much logging)
        if (Math.random() < 0.1) {
          // Log approximately 10% of segments
          this.logger.debug(
            `[AudioMediaBuffer] Processed segment with baseMediaDecodeTime: ${trackInfo.baseMediaDecodeTime}, timescale: ${trackInfo.timescale}`,
          );

          // If we have both audio and video buffers, log their states
          if (this.videoMediaSegmentBuffer && this.audioMediaSegmentBuffer) {
            const videoDuration =
              this.videoMediaSegmentBuffer.getBufferDuration();
            const audioDuration =
              this.audioMediaSegmentBuffer.getBufferDuration();
            this.logger.debug(
              `[Buffer] Video duration: ${videoDuration.toFixed(
                2,
              )}s, Audio duration: ${audioDuration.toFixed(
                2,
              )}s, Objects - Video: ${this.videoObjectsReceived}, Audio: ${
                this.audioObjectsReceived
              }`,
            );
          }
        }

        // Check if we have enough buffer duration to mark the buffer as ready
        if (!this.audioBufferReady && this.audioMediaSegmentBuffer) {
          const bufferDurationSec =
            this.audioMediaSegmentBuffer.getBufferDuration();
          const bufferDurationMs = bufferDurationSec * 1000;

          // Start on the minimal buffer, not the full target latency (see the
          // video path above) — otherwise a small-object audio track can never
          // reach a high target and playback never starts.
          if (bufferDurationMs >= this.minimalBufferMs) {
            this.audioBufferReady = true;
            this.logger.debug(
              `[Audio] Buffer ready with ${bufferDurationMs.toFixed(
                0,
              )}ms duration (${
                this.audioObjectsReceived
              } objects), minimal buffer: ${this.minimalBufferMs}ms`,
            );

            // Check if we can start playback (depends on video buffer state too)
            this.checkBuffersAndStartPlayback();
          }
        }
      } catch (e) {
        this.logger.error(
          `[AudioMediaBuffer] Error processing audio segment: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
    };

    // Subscribe to the track and store the subscription
    this.client
      .subscribeTrack(namespace, trackName, onAudioObject)
      .then((trackAlias) => {
        this.trackSubscriptions.set(trackKey, trackAlias);
        this.logger.info(
          `[AudioTrackSubscription] Successfully subscribed to audio track ${trackKey} with alias ${trackAlias}`,
        );
      })
      .catch((error) => {
        this.logger.error(
          `[AudioTrackSubscription] Error subscribing to audio track ${trackKey}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
  }

  /**
   * Check if buffers are ready and start synchronized playback if they are
   * This is called from both audio and video segment processing
   */
  private checkBuffersAndStartPlayback(): void {
    // If playback has already started, we don't need to do anything
    if (this.playbackStarted) {
      return;
    }

    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (!videoEl) {
      this.logger.error("[Sync] Video element not found");
      return;
    }

    // Check for case where only video track is available (no audio)
    if (!this.audioTrack && this.videoBufferReady) {
      this.logger.info("[Sync] Only video track available, starting playback");
      this.startVideoOnlyPlayback(videoEl);
      return;
    }

    // Check for case where only audio track is available (no video)
    if (!this.videoTrack && this.audioBufferReady) {
      this.logger.info("[Sync] Only audio track available, starting playback");
      this.startAudioOnlyPlayback(videoEl);
      return;
    }

    // If both tracks are available, we need both buffers to be ready
    if (this.videoBufferReady && this.audioBufferReady) {
      this.logger.info(
        "[Sync] Both audio and video buffers are ready, starting synchronized playback",
      );
      this.startSynchronizedPlayback(videoEl);
    } else {
      // Log the buffer status
      this.logger.warn(
        `[Sync] Buffers not ready yet - Video: ${
          this.videoBufferReady ? "Ready" : "Not ready"
        }, Audio: ${this.audioBufferReady ? "Ready" : "Not ready"}`,
      );

      if (this.videoMediaSegmentBuffer && this.audioMediaSegmentBuffer) {
        const videoDuration = this.videoMediaSegmentBuffer.getBufferDuration();
        const audioDuration = this.audioMediaSegmentBuffer.getBufferDuration();
        const videoMs = videoDuration * 1000;
        const audioMs = audioDuration * 1000;
        this.logger.info(
          `[Sync] Buffer duration - Video: ${videoDuration.toFixed(
            2,
          )}s (${videoMs.toFixed(0)}ms), Audio: ${audioDuration.toFixed(
            2,
          )}s (${audioMs.toFixed(0)}ms), Target latency: ${
            this.targetLatencyMs
          }ms`,
        );
      }
    }
  }

  /**
   * Start playback with only a video track
   */
  private startVideoOnlyPlayback(videoEl: HTMLVideoElement): void {
    if (!this.videoSourceBuffer) {
      this.logger.error("[Sync] Video source buffer not initialized");
      return;
    }

    if (this.videoSourceBuffer.buffered.length === 0) {
      this.logger.error("[Sync] Video buffer is empty, cannot start playback");
      return;
    }

    // Set the current time to the start of the buffer
    videoEl.currentTime = this.videoSourceBuffer.buffered.start(0);

    // Start playback
    videoEl
      .play()
      .then(() => {
        this.playbackStarted = true;
        this.logger.info("[Sync] Video-only playback started successfully");
      })
      .catch((e) => {
        this.logger.error(`[Sync] Error starting video-only playback: ${e}`);
      });
  }

  /**
   * Start playback with only an audio track
   */
  private startAudioOnlyPlayback(videoEl: HTMLVideoElement): void {
    if (!this.audioSourceBuffer) {
      this.logger.error("[Sync] Audio source buffer not initialized");
      return;
    }

    if (this.audioSourceBuffer.buffered.length === 0) {
      this.logger.error("[Sync] Audio buffer is empty, cannot start playback");
      return;
    }

    // Set the current time to the start of the buffer
    videoEl.currentTime = this.audioSourceBuffer.buffered.start(0);

    // Start playback
    videoEl
      .play()
      .then(() => {
        this.playbackStarted = true;
        this.logger.info("[Sync] Audio-only playback started successfully");
      })
      .catch((e) => {
        this.logger.error(`[Sync] Error starting audio-only playback: ${e}`);
      });
  }

  /**
   * Start synchronized playback of audio and video
   */
  private startSynchronizedPlayback(videoEl: HTMLVideoElement): void {
    if (!this.videoSourceBuffer || !this.audioSourceBuffer) {
      this.logger.error("[Sync] Source buffers not initialized");
      return;
    }

    if (
      this.videoSourceBuffer.buffered.length === 0 ||
      this.audioSourceBuffer.buffered.length === 0
    ) {
      this.logger.error(
        "[Sync] One or both buffers are empty, cannot start playback",
      );
      return;
    }

    try {
      // Find common buffered range
      const videoStart = this.videoSourceBuffer.buffered.start(0);
      const videoEnd = this.videoSourceBuffer.buffered.end(
        this.videoSourceBuffer.buffered.length - 1,
      );
      const audioStart = this.audioSourceBuffer.buffered.start(0);
      const audioEnd = this.audioSourceBuffer.buffered.end(
        this.audioSourceBuffer.buffered.length - 1,
      );

      // Get the latest start time and earliest end time
      const commonStart = Math.max(videoStart, audioStart);
      const commonEnd = Math.min(videoEnd, audioEnd);

      if (commonStart >= commonEnd) {
        this.logger.error(
          `[Sync] No common buffered range - Video: [${videoStart.toFixed(
            2,
          )}-${videoEnd.toFixed(2)}], Audio: [${audioStart.toFixed(
            2,
          )}-${audioEnd.toFixed(2)}]`,
        );
        return;
      }

      this.logger.info(
        `[Sync] Common buffered range: [${commonStart.toFixed(
          2,
        )}-${commonEnd.toFixed(2)}]`,
      );

      // Set the current time to the common start plus a small offset
      // This ensures we have some buffer ahead and avoids potential timing issues
      const startOffset = 0.1; // 100ms offset from the start
      const playbackStartTime = commonStart + startOffset;

      // Make sure we don't exceed the common end
      if (playbackStartTime >= commonEnd) {
        this.logger.error(
          `[Sync] Start position (${playbackStartTime.toFixed(
            2,
          )}) exceeds common range end (${commonEnd.toFixed(2)})`,
        );
        return;
      }

      // Set up error handling
      videoEl.addEventListener(
        "error",
        this.handleVideoElementError.bind(this),
      );

      // Add event listener for stalled events
      videoEl.addEventListener("stalled", () => {
        this.logger.warn("[Playback] Stalled event detected");
        this.playbackStalled = true;
        this.recoverFromBufferUnderrun();
      });

      // Add event listener for waiting events
      videoEl.addEventListener("waiting", () => {
        this.logger.warn("[Playback] Waiting for data");
        // No immediate recovery action for waiting, just log
      });

      // Add event listener for monitoring synchronization
      videoEl.addEventListener("timeupdate", this.monitorSync.bind(this));

      // Set the current time and start playback
      videoEl.currentTime = playbackStartTime;

      // Start playback
      videoEl
        .play()
        .then(() => {
          this.playbackStarted = true;
          this.startMseControlLoop();
          this.logger.info(
            `[Sync] Synchronized playback started at ${playbackStartTime.toFixed(
              2,
            )}s`,
          );
        })
        .catch((e) => {
          this.logger.error(
            `[Sync] Error starting synchronized playback: ${e}`,
          );
          // Attempt generic recovery since play() failed
          this.attemptGenericRecovery();
        });
    } catch (e) {
      this.logger.error(`[Sync] Error setting up synchronized playback: ${e}`);
    }
  }

  /**
   * Monitor and maintain audio-video synchronization
   */
  private monitorSync(): void {
    // Always update the UI indicators every time this function is called
    this.updateBufferLevelUI();

    // For the sync logic, don't execute too frequently to avoid excessive processing
    if (Math.random() > 0.05) {
      // Only execute about 5% of the time
      return;
    }

    const videoEl = document.getElementById("videoPlayer") as HTMLVideoElement;
    if (!videoEl) {
      return;
    }

    try {
      // Check if we have buffered data for both tracks at the current position
      const currentTime = videoEl.currentTime;
      let videoBufferAhead = 0;
      let audioBufferAhead = 0;

      // Find how much buffer we have ahead of the current position
      if (this.videoSourceBuffer) {
        for (let i = 0; i < this.videoSourceBuffer.buffered.length; i++) {
          if (
            currentTime >= this.videoSourceBuffer.buffered.start(i) &&
            currentTime < this.videoSourceBuffer.buffered.end(i)
          ) {
            videoBufferAhead =
              this.videoSourceBuffer.buffered.end(i) - currentTime;
            break;
          }
        }
      }

      if (this.audioSourceBuffer) {
        for (let i = 0; i < this.audioSourceBuffer.buffered.length; i++) {
          if (
            currentTime >= this.audioSourceBuffer.buffered.start(i) &&
            currentTime < this.audioSourceBuffer.buffered.end(i)
          ) {
            audioBufferAhead =
              this.audioSourceBuffer.buffered.end(i) - currentTime;
            break;
          }
        }
      }

      // Store buffer levels for UI updating
      this.lastVideoBufferAhead = videoBufferAhead;
      this.lastAudioBufferAhead = audioBufferAhead;

      // Log buffer ahead information (but not too frequently)
      if (Math.random() < 0.2) {
        // Only log about 20% of the time within that 5% sample
        this.logger.info(
          `[Sync] Buffer ahead - Video: ${videoBufferAhead.toFixed(
            2,
          )}s, Audio: ${audioBufferAhead.toFixed(2)}s`,
        );
      }

      // Buffer-health / latency control now runs on a fixed-cadence timer
      // (startMseControlLoop) rather than the sparse, browser-dependent
      // timeupdate cadence. monitorSync keeps the UI + A/V-sync duties.

      // Only perform sync adjustment if both audio and video are active
      // AND if the buffer health check didn't already adjust the playback rate
      if (this.videoSourceBuffer && this.audioSourceBuffer) {
        // Simple playback rate adjustment based on buffer difference
        // This helps compensate for the slightly fluctuating audio segment durations
        const bufferDifference = Math.abs(videoBufferAhead - audioBufferAhead);

        if (bufferDifference > 0.5) {
          // If buffers are more than 500ms apart
          // Only adjust for sync if we're not already adjusting for buffer health
          const currentRate = videoEl.playbackRate;

          if (videoBufferAhead > audioBufferAhead) {
            // Video is ahead, slow down slightly - but respect buffer health decisions
            const syncRate = 0.9;
            if (currentRate > syncRate && currentRate <= 1.0) {
              videoEl.playbackRate = syncRate;
              this.logger.info(
                `[Sync] Slowing down playback to ${syncRate.toFixed(
                  2,
                )}x to help sync`,
              );
              this.updatePlaybackRateDisplay();
            }
          } else {
            // Audio is ahead, speed up slightly - but respect buffer health decisions
            const syncRate = 1.1;
            if (currentRate < syncRate && currentRate >= 1.0) {
              videoEl.playbackRate = syncRate;
              this.logger.info(
                `[Sync] Speeding up playback to ${syncRate.toFixed(
                  2,
                )}x to help sync`,
              );
              this.updatePlaybackRateDisplay();
            }
          }
        }
        // Remove the else block that was resetting to normal rate - let buffer health control this
      }
    } catch (e) {
      this.logger.error(`[Sync] Error monitoring synchronization: ${e}`);
    }
  }

  // Track buffer levels for UI display
  private lastVideoBufferAhead: number = 0;
  private lastAudioBufferAhead: number = 0;
  private lastUpdateTime: number = 0;

  /**
   * Paint the Playback-Information cards (Video Buffer, Audio Buffer,
   * Latency, Playback Rate) from a pipeline-supplied snapshot. Used by the
   * WebCodecs LOC path; the MSE path still reads from <video>/SourceBuffer
   * directly further below.
   */
  private renderMetricPanelsFromSnapshot(
    snapshot: {
      currentLatencyMs: number | null;
      videoBufferedAheadS: number;
      audioBufferedAheadS: number;
    },
    playbackRate: number,
  ): void {
    const minimalBufferMs = this.minimalBufferMs;
    const paintBuffer = (
      el: HTMLElement | null,
      ms: number,
      hasTrack: boolean,
    ) => {
      if (!el) {
        return;
      }
      el.textContent = hasTrack ? `${Math.round(ms)} ms` : "N/A";
      if (!hasTrack) {
        el.style.color = "#6b7280";
        if (el.parentElement) {
          el.parentElement.style.backgroundColor = "";
        }
        return;
      }
      if (ms < minimalBufferMs) {
        el.style.color = "#ef4444";
        if (el.parentElement) {
          el.parentElement.style.backgroundColor = "#fee2e2";
        }
      } else if (ms < minimalBufferMs + 50) {
        el.style.color = "#f59e0b";
        if (el.parentElement) {
          el.parentElement.style.backgroundColor = "#fef3c7";
        }
      } else {
        el.style.color = "";
        if (el.parentElement) {
          el.parentElement.style.backgroundColor = "";
        }
      }
    };

    paintBuffer(
      document.getElementById("videoBufferLevel"),
      snapshot.videoBufferedAheadS * 1000,
      this.videoTrack !== null,
    );
    paintBuffer(
      document.getElementById("audioBufferLevel"),
      snapshot.audioBufferedAheadS * 1000,
      this.audioTrack !== null,
    );

    const latencyEl = document.getElementById("playbackLatency");
    if (latencyEl) {
      if (snapshot.currentLatencyMs === null) {
        latencyEl.textContent = "N/A";
        latencyEl.style.color = "#6b7280";
      } else {
        latencyEl.textContent = `${Math.round(snapshot.currentLatencyMs)} ms`;
        latencyEl.style.color = "";
      }
    }

    const rateEl = document.getElementById("playbackRate");
    if (rateEl) {
      rateEl.textContent = `${playbackRate.toFixed(3)}x`;
      // Tri-state coloring matches the legacy MSE indicator so MSE and
      // WebCodecs sessions render identically.
      const delta = Math.abs(playbackRate - 1.0);
      if (delta < 0.005) {
        rateEl.style.color = "#10b981";
      } else if (delta < 0.02) {
        rateEl.style.color = "#f59e0b";
      } else {
        rateEl.style.color = "#ef4444";
      }
    }
  }

  /** Map a DRM system UUID to a human-readable label for the legend overlay. */
  private drmDisplayLabel(systemId: string): string {
    switch (systemId) {
      case this.widevine:
        return "Widevine";
      case this.playready:
        return "PlayReady";
      case this.fairplay:
        return "FairPlay";
      case this.clearkey:
      case this.clearkeyCommon:
        return "ClearKey";
      default:
        return systemId;
    }
  }

  /**
   * Refresh the top-right overlay listing the active engine, DRM, and the
   * selected video / audio track names. Hidden when no playback is active.
   */
  private updateEngineLegend(): void {
    const el = document.getElementById("engineLegend");
    if (!el) {
      return;
    }
    if (!this.currentPipeline) {
      el.classList.remove("active");
      el.replaceChildren();
      return;
    }

    const engineLabel =
      this.currentPipeline.engine === "webcodecs" ? "WebCodecs" : "MSE";
    const rows: Array<[string, string]> = [];
    if (this.selectedNamespace && this.selectedNamespace.length > 0) {
      rows.push(["Namespace", this.selectedNamespace.join("/")]);
    }
    rows.push(["Engine", engineLabel]);
    rows.push(["DRM", this.activeDrmLabel ?? "None"]);
    if (this.videoTrack?.name) {
      rows.push(["Video", this.videoTrack.name]);
    }
    if (this.audioTrack?.name) {
      rows.push(["Audio", this.audioTrack.name]);
    }

    el.replaceChildren();
    for (const [key, val] of rows) {
      const row = document.createElement("div");
      row.className = "row";
      const k = document.createElement("span");
      k.className = "key";
      k.textContent = `${key}:`;
      const v = document.createElement("span");
      v.className = "val";
      v.textContent = val;
      row.append(k, v);
      el.appendChild(row);
    }
    el.classList.add("active");
  }

  /**
   * Buffer-health rate controller for the WebCodecs pipeline. Mirrors the
   * latency-targeting branches of checkBufferHealth(), but reads/writes
   * through IPlaybackPipeline instead of <video>. No stall-recovery branch:
   * WebCodecs has no native "stalled" state — the decoder just empties.
   */
  private adjustWebCodecsRate(
    pipeline: IPlaybackPipeline,
    snap: {
      currentLatencyMs: number | null;
      videoBufferedAheadS: number;
      audioBufferedAheadS: number;
    },
    currentRate: number,
  ): void {
    if (snap.currentLatencyMs === null) {
      return;
    }

    const minimalBufferSec = this.minimalBufferMs / 1000;
    const targetLatencyMs = this.targetLatencyMs;

    // Smooth the picture-clock sawtooth out of the reading before it reaches
    // the rate branches. Without this the raw value straddles the target on
    // every tick and the rate flaps between roughly 1.003 and 0.994.
    const smoothedLatencyMs = this.smoothWebCodecsLatency(
      snap.currentLatencyMs,
    );

    // Use the lower of the two buffers when audio is present, otherwise just
    // video — matches the legacy controller's effectiveMinBuffer semantics.
    const effectiveMinBuffer = this.audioTrack
      ? Math.min(snap.videoBufferedAheadS, snap.audioBufferedAheadS)
      : snap.videoBufferedAheadS;
    const belowMinimalBuffer = effectiveMinBuffer < minimalBufferSec;

    // Hysteresis around the target: engage the controller only once the
    // smoothed latency is more than a deadband away, and disengage (back to
    // exactly 1.0x) once it has recovered to within half a deadband. This
    // keeps the rate pinned at 1.000 in steady state rather than chattering
    // across the target, which is what the audio scheduler hears.
    const latencyErrorMs = smoothedLatencyMs - targetLatencyMs;
    if (Math.abs(latencyErrorMs) > this.webcodecsRateDeadbandMs) {
      this.webcodecsRateEngaged = true;
    } else if (Math.abs(latencyErrorMs) < this.webcodecsRateDeadbandMs / 2) {
      this.webcodecsRateEngaged = false;
    }

    let newRate: number;
    if (belowMinimalBuffer) {
      // Buffer underrun risk — slow down to let it grow. Bypasses the
      // deadband: this is a starvation guard, not latency trimming.
      newRate = 0.97;
    } else if (!this.webcodecsRateEngaged) {
      // Within the deadband — hold nominal speed.
      newRate = 1.0;
    } else if (latencyErrorMs > 0) {
      // Above target latency — speed up modestly, capped at 1.02.
      const latencyError = latencyErrorMs / targetLatencyMs;
      const baseGain = 0.03;
      const gainReduction = Math.exp(-Math.abs(latencyError) * 10);
      const effectiveGain = baseGain * (1 - gainReduction * 0.8);
      newRate = Math.min(1.02, 1.0 + latencyError * effectiveGain);
    } else {
      // Below target latency — slow down modestly, floored at 0.95.
      const latencyError = -latencyErrorMs / targetLatencyMs;
      const baseGain = 0.05;
      const gainReduction = Math.exp(-Math.abs(latencyError) * 15);
      const effectiveGain = baseGain * (1 - gainReduction * 0.9);
      newRate = Math.max(0.95, 1.0 - latencyError * effectiveGain);
    }

    if (Math.abs(currentRate - newRate) < 0.001) {
      return;
    }
    pipeline.setPlaybackRate(newRate);
    if (Math.random() < 0.1) {
      this.logger.debug(
        `[BufferHealth] WebCodecs rate ${currentRate.toFixed(3)}→${newRate.toFixed(3)}` +
          ` (latency ${smoothedLatencyMs.toFixed(0)}ms smoothed from` +
          ` ${snap.currentLatencyMs.toFixed(0)}ms, target ${targetLatencyMs}ms,` +
          ` minBuf ${(effectiveMinBuffer * 1000).toFixed(0)}ms)`,
      );
    }
  }

  /**
   * Exponentially smooth the WebCodecs latency reading. The reading is
   * `Date.now() - lastPresentedMs`, and lastPresentedMs steps once per painted
   * frame, so consecutive samples carry up to a frame interval of quantization
   * noise that the rate branches would otherwise chase.
   */
  private smoothWebCodecsLatency(currentLatencyMs: number): number {
    const prev = this.webcodecsLatencyEmaMs;
    const next =
      prev === null
        ? currentLatencyMs
        : prev + this.webcodecsLatencyEmaAlpha * (currentLatencyMs - prev);
    this.webcodecsLatencyEmaMs = next;
    return next;
  }

  /** Clear WebCodecs rate-controller state between sessions. */
  private resetWebCodecsRateController(): void {
    this.webcodecsLatencyEmaMs = null;
    this.webcodecsRateEngaged = false;
  }

  /**
   * Update the buffer level and playback latency UI elements through the
   * active pipeline's snapshot. Both MsePipeline and WebCodecsLocPipeline
   * implement IPlaybackPipeline, so the UI is engine-agnostic.
   */
  private updateBufferLevelUI(): void {
    const now = Date.now();

    // Only update the UI about twice per second
    if (now - this.lastUpdateTime < 500) {
      return;
    }

    this.lastUpdateTime = now;

    const pipeline = this.currentPipeline;
    if (pipeline && this.playbackStarted) {
      try {
        const snap = pipeline.getLatencySnapshot();
        const rate = pipeline.getPlaybackRate();
        this.renderMetricPanelsFromSnapshot(snap, rate);
        // The legacy MSE controller in checkBufferHealth() runs from
        // monitorSync (timeupdate-driven) and writes videoEl.playbackRate
        // directly. With WebCodecs the <video> never advances, so route the
        // pipeline through a snapshot-based equivalent.
        if (pipeline.engine === "webcodecs") {
          this.adjustWebCodecsRate(pipeline, snap, rate);
        }
      } catch (e) {
        this.logger.error(`[UI] Error updating buffer level UI: ${e}`);
      }
      return;
    }

    // No active pipeline yet — show inactive placeholders.
    const inactive = (id: string) => {
      const el = document.getElementById(id);
      if (!el) {
        return;
      }
      el.textContent = "N/A";
      el.style.color = "#6b7280";
      if (el.parentElement) {
        el.parentElement.style.backgroundColor = "";
      }
    };
    inactive("videoBufferLevel");
    inactive("audioBufferLevel");
    inactive("playbackLatency");
    inactive("playbackRate");
  }

  /**
   * Format bitrate in a human-readable format
   * @param bitrate The bitrate in bits per second
   * @returns Formatted bitrate string
   */
  private formatBitrate(bitrate: number): string {
    if (bitrate >= 1000000) {
      return `${(bitrate / 1000000).toFixed(2)} Mbps`;
    } else if (bitrate >= 1000) {
      return `${(bitrate / 1000).toFixed(2)} kbps`;
    } else {
      return `${bitrate} bps`;
    }
  }
}
