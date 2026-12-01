/**
 * MSF/CMSF catalog interface definitions and helper functions.
 * Based on draft-ietf-moq-msf-02 (MOQT Streaming Format) and CMSF
 * (draft-ietf-moq-cmsf, CMAF MOQT Streaming Format) as in its editor's copy,
 * which also registers the "locmaf" packaging of draft-einarsson-moq-locmaf.
 */
import { ILogger, LoggerFactory } from "./logger";

// Types of callbacks used with catalogs
type CatalogCallback = (catalog: WarpCatalog) => void;

/**
 * MSF catalog versions this player understands.
 *
 * Section 5.1.1 requires a subscriber not to parse a catalog version it does
 * not understand, so anything outside this set is rejected.
 *
 * `"draft-02"` is draft-ietf-moq-msf-02. `"draft-01"` and `"1"` both name
 * draft-ietf-moq-msf-01, whose Section 5.1.1 prose recommends the `draft-XX`
 * convention while every one of its fifteen JSON examples shows `"1"`, so
 * both forms are in the wild. What draft-02 changed for a subscriber is
 * additions and stricter validity rules, so one parser reads all three.
 */
export const MSF_SUPPORTED_VERSIONS: readonly string[] = [
  "draft-02",
  "draft-01",
  "1",
];

/** The version this player names first when it has to name one. */
export const MSF_SUPPORTED_VERSION = MSF_SUPPORTED_VERSIONS[0];

/** The most Track Namespace Fields a namespace may have (MOQT Section 2.4.1). */
const MAX_NAMESPACE_FIELDS = 32;

/**
 * An independent MSF catalog (draft-ietf-moq-msf-02 Section 5.1), as
 * received, or as left after applying delta updates to one.
 */
export interface WarpCatalog {
  /** MSF version. Required. A JSON string; see MSF_SUPPORTED_VERSIONS. */
  version: string;
  /** Wallclock time at which this catalog was generated, in ms since Unix epoch. */
  generatedAt?: number;
  /** Signals that a previously live broadcast is complete. */
  isComplete?: boolean;
  /** Array of track objects. */
  tracks: WarpTrack[];
  /** Initialization data referenced by tracks via initRef (Section 5.1.7). */
  initDataList?: InitDataEntry[];
  /**DRM information that tracks reference */
  contentProtections?: ContentProtection[];
}

/**
 * A delta update (draft-ietf-moq-msf-02 Sections 5.1.6 and 5.3): operations
 * on the previous catalog. It carries no version and no tracks array.
 */
export interface CatalogDelta {
  generatedAt?: number;
  deltaUpdate: DeltaOperation[];
}

/** The delta-update operations of draft-ietf-moq-msf-02 Section 5.1.6. */
const DELTA_OPERATIONS: readonly string[] = [
  "add",
  "remove",
  "clone",
  "update",
];

/** A single delta-update operation (draft-ietf-moq-msf-02 Section 5.1.6). */
export interface DeltaOperation {
  /** Operation type. */
  op: "add" | "remove" | "clone" | "update";
  /** Tracks the operation applies to. */
  tracks: WarpTrack[];
}

/** An entry in the catalog-level initDataList (draft-ietf-moq-msf-02 Section 5.1.7). */
export interface InitDataEntry {
  /** Reference id, unique within the catalog. */
  id: string;
  /**
   * Reference type: "inline", or from draft-02 "track-property" or
   * "object-property". Only "inline" is supported.
   */
  type: string;
  /** Init payload as defined by type. For "inline": Base64-encoded init data. */
  data: string;
}

/**
 * MSF/CMSF track interface definition.
 * Conforms to draft-ietf-moq-msf-02 and CMSF.
 */
export interface WarpTrack {
  /** Track name. Required, and not empty. */
  name: string;
  /**
   * Namespace under which the track name is defined: its Track Namespace
   * Fields joined by '/' (draft-ietf-moq-msf-02 Section 5.2.2).
   */
  namespace?: string;
  /** Payload encapsulation type: "cmaf", "loc", "mediatimeline", "eventtimeline". Required. */
  packaging?: string;
  /**
   * Parameters for the packaging value, a semicolon-separated list of
   * key=value pairs (draft-ietf-moq-msf-02). A "locmaf" track carries its
   * LOCMAF packaging version as the version key ("version=0.4").
   */
  packagingMetadata?: string;
  /** LOCMAF packaging version up to 0.3, which predates packagingMetadata. */
  locmafVersion?: string;
  /** Whether new objects will be added to the track. Required. */
  isLive?: boolean;
  /** Role of content: "video", "audio", "subtitle", "caption", "audiodescription", etc. */
  role?: string;
  /** Human-readable label for the track. */
  label?: string;
  /** Group of tracks designed to be rendered together. */
  renderGroup?: number;
  /** Group of tracks that are alternate versions of one another. */
  altGroup?: number;
  /** Reference to an entry in the catalog initDataList (Section 5.2.14). */
  initRef?: string;
  /** Track names this track depends on. */
  depends?: string[];
  /** Temporal layer/sub-layer encoding identifier. */
  temporalId?: number;
  /** Spatial layer encoding identifier. */
  spatialId?: number;
  /** Codec string (e.g. "avc1.42001f", "mp4a.40.2", "Opus"). */
  codec?: string;
  /** MIME type of the track (e.g. "video/mp4", "audio/mp4"). */
  mimeType?: string;
  /** Video framerate in frames per second. */
  framerate?: number;
  /** Number of time units per second. */
  timescale?: number;
  /** Bitrate in bits per second. */
  bitrate?: number;
  /** Encoded video width in pixels. */
  width?: number;
  /** Encoded video height in pixels. */
  height?: number;
  /** Audio sample rate in Hz. */
  samplerate?: number;
  /** Audio channel configuration. */
  channelConfig?: string;
  /** Intended display width in pixels. */
  displayWidth?: number;
  /** Intended display height in pixels. */
  displayHeight?: number;
  /** Dominant language of the track (BCP 47). */
  lang?: string;
  /** Target latency in milliseconds. Only when isLive is true. */
  targetLatency?: number;
  /** Track duration in milliseconds. Only when isLive is false. */
  trackDuration?: number;
  /** Event type, required when packaging is "eventtimeline". */
  eventType?: string;
  /** References to DRM-related information in the contentProtections field in the root-level catalog*/
  contentProtectionRefIDs?: string[];
  /** The track a "clone" or "update" delta operation applies to. */
  parentName?: string;
  /** The namespace of parentName; by default the catalog track's. */
  parentNamespace?: string;
  /**
   * Accessibility features carried by the track, as {scheme, value}
   * descriptors (draft-ietf-moq-msf-02 Section 5.2.44). mlmpub uses this to
   * advertise in-band CTA-608 captions on a video track; see
   * {@link trackHasCta608}.
   */
  accessibility?: Accessibility[];
  [key: string]: any; // For future/custom fields
}

/**
 * A single accessibility descriptor on a track
 * (draft-ietf-moq-msf-02 Section 5.2.44).
 */
export interface Accessibility {
  scheme: string;
  value?: string;
}

/**
 * Scheme identifier for CTA-608 closed captions carried in-band in the video
 * elementary stream. mlmpub emits `{scheme, value: "CC1=eng"}` on captioned
 * video tracks in both the MSF and CMSF catalogs.
 */
export const CTA608_ACCESSIBILITY_SCHEME = "urn:scte:dash:cc:cea-608:2015";

/**
 * True when the track advertises in-band CTA-608 captions.
 *
 * This is the *only* signal the player has: the captions live inside the
 * coded video, so there is no separate track to discover and nothing in the
 * bitstream to check without decoding it. A track that carries captions but
 * omits the descriptor is indistinguishable from one that has none, which is
 * why the CC toggle is gated on this rather than on first-sight detection.
 */
export function trackHasCta608(track: WarpTrack | null | undefined): boolean {
  if (!track?.accessibility) {
    return false;
  }
  return track.accessibility.some(
    (a) => a?.scheme === CTA608_ACCESSIBILITY_SCHEME,
  );
}

/** DRM information for a track. */
export interface ContentProtection {
  refID?: string;
  defaultKIDs?: string[];
  scheme?: string;
  drmSystem: DRMSystem;
}

/** A specific DRM system configuration. */
export interface DRMSystem {
  systemID?: string;
  robustness?: string;
  laURL?: DRMService;
  authzURL?: DRMService;
  certURL?: DRMService;
  pssh?: string;
}

/** A DRM license or authorization service. */
export interface DRMService {
  url?: string;
  type?: string;
}

/**
 * Wrapper class for MSF/CMSF catalog management
 */
export class WarpCatalogManager {
  private catalogData: WarpCatalog | null = null;
  /** The MoQ group of the current catalog's independent object, if known. */
  private catalogGroup: bigint | undefined;
  private logger: ILogger;
  private catalogCallback: CatalogCallback | null = null;

  /**
   * Create a new WarpCatalogManager
   */
  constructor() {
    // Get a logger for the Catalog component
    this.logger = LoggerFactory.getInstance().getLogger("Catalog");
    this.logger.info("WarpCatalogManager initialized");
  }

  /**
   * Handle a received catalog object: an independent catalog, which replaces
   * the current one, or a delta update, which is applied to it. A catalog
   * that is invalid is rejected and leaves the current one in place.
   *
   * Given the MoQ group of the object, the catalog follows the rules of
   * draft-ietf-moq-msf-02 Section 5: a group starts with an independent
   * catalog and continues with delta updates of it, and catalog objects of
   * an older group than the current catalog's are ignored. The groups of a
   * track arrive on separate streams, so a late object of an older group can
   * come after the start of a newer one.
   * @param data The catalog data received from the server
   * @param announceNamespace The namespace of the catalog track. Per
   *   draft-ietf-moq-msf-02 Section 5.2.2, a track without a namespace
   *   inherits it, and a declared namespace replaces it.
   * @param group The MoQ group of the catalog object, when known
   */
  public handleCatalogData(
    data: WarpCatalog | CatalogDelta,
    announceNamespace?: string,
    group?: bigint,
  ): void {
    try {
      this.logger.info("Received catalog data");

      let catalog: WarpCatalog;
      const isDelta =
        !!data && typeof data === "object" && "deltaUpdate" in data;
      try {
        if (!data || typeof data !== "object") {
          throw new Error("not a JSON object");
        }
        if (group !== undefined && this.catalogGroup !== undefined) {
          if (group < this.catalogGroup) {
            this.logger.info(
              `Ignoring a catalog object of group ${group}, older than the ` +
                `current catalog's group ${this.catalogGroup}`,
            );
            return;
          }
          if (isDelta && group !== this.catalogGroup) {
            throw new Error(
              `a delta update of group ${group} does not follow the ` +
                `independent catalog of group ${this.catalogGroup}`,
            );
          }
        }
        catalog = isDelta
          ? this.applyDelta(data as CatalogDelta, announceNamespace)
          : independentCatalog(data as WarpCatalog, announceNamespace);
      } catch (error) {
        this.logger.error(
          `Rejected invalid catalog: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return;
      }

      this.catalogData = catalog;
      if (group !== undefined) {
        this.catalogGroup = group;
      }

      // Log the catalog information
      if (isDelta) {
        this.logger.info(
          `Applied a delta update of ${(data as CatalogDelta).deltaUpdate.length} operations`,
        );
      }
      this.logger.info(
        `Processing MSF/CMSF catalog version ${catalog.version}`,
      );
      if (catalog.generatedAt) {
        this.logger.info(
          `Catalog generated at ${new Date(catalog.generatedAt).toISOString()}`,
        );
      }
      this.logger.info(`Found ${catalog.tracks.length} tracks in catalog`);

      // Separate tracks by type
      const videoTracks = this.getTracksByType(catalog, "video");
      const audioTracks = this.getTracksByType(catalog, "audio");

      // Log summary of found tracks
      this.logger.info(
        `Found ${videoTracks.length} video tracks and ${audioTracks.length} audio tracks`,
      );

      // Call the callback if set
      if (this.catalogCallback) {
        this.catalogCallback(catalog);
      }
    } catch (error) {
      this.logger.error(
        `Error handling catalog data: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * The catalog that a delta update makes of the current one
   * (draft-ietf-moq-msf-02 Sections 5.1.6 and 5.3). The operations apply in
   * order to a copy of the current tracks; an illogical one, such as adding
   * a track that exists or removing one that does not, makes the whole delta
   * invalid. Track names compare exactly, within their namespace.
   */
  private applyDelta(
    delta: CatalogDelta,
    announceNamespace: string | undefined,
  ): WarpCatalog {
    const base = this.catalogData;
    if (!base) {
      throw new Error("a delta update came before any independent catalog");
    }
    if (!Array.isArray(delta.deltaUpdate) || delta.deltaUpdate.length === 0) {
      throw new Error("deltaUpdate holds no operations");
    }
    const tracks = structuredClone(base.tracks);
    const indexOf = (namespace: string | undefined, name: string): number =>
      tracks.findIndex(
        (t) =>
          (t.namespace ?? announceNamespace) ===
            (namespace ?? announceNamespace) && t.name === name,
      );
    const label = (t: WarpTrack): string =>
      `"${t.namespace ?? announceNamespace ?? ""}" "${t.name}"`;

    delta.deltaUpdate.forEach((op, i) => {
      const where = `deltaUpdate[${i}] ${op?.op}`;
      if (!op || !DELTA_OPERATIONS.includes(op.op)) {
        throw new Error(`${where}: unknown operation`);
      }
      if (!Array.isArray(op.tracks)) {
        throw new Error(`${where}: no tracks array`);
      }
      for (const entry of op.tracks) {
        switch (op.op) {
          case "add": {
            const track = structuredClone(entry);
            checkTrack(track, where);
            if (indexOf(track.namespace, track.name) >= 0) {
              throw new Error(`${where}: track ${label(track)} exists`);
            }
            if (track.namespace === undefined && announceNamespace) {
              track.namespace = announceNamespace;
            }
            tracks.push(track);
            break;
          }
          case "remove": {
            checkTrack(entry, where);
            const index = indexOf(entry.namespace, entry.name);
            if (index < 0) {
              throw new Error(`${where}: no track ${label(entry)}`);
            }
            tracks.splice(index, 1);
            break;
          }
          case "clone":
          case "update": {
            const { parentName, parentNamespace, ...fields } =
              structuredClone(entry);
            if (typeof parentName !== "string" || parentName === "") {
              throw new Error(`${where}: no parentName`);
            }
            if (
              parentNamespace !== undefined &&
              !isValidCatalogNamespace(parentNamespace)
            ) {
              throw new Error(
                `${where}: invalid parentNamespace ${JSON.stringify(parentNamespace)}`,
              );
            }
            const parent = indexOf(parentNamespace, parentName);
            if (parent < 0) {
              throw new Error(
                `${where}: no parent track ${label({ name: parentName, namespace: parentNamespace })}`,
              );
            }
            // A clone takes every field of its parent, its namespace
            // included, except those it declares; its name must be new.
            const track = { ...structuredClone(tracks[parent]), ...fields };
            checkTrack(track, where);
            const existing = indexOf(track.namespace, track.name);
            if (op.op === "clone") {
              if (existing >= 0) {
                throw new Error(`${where}: track ${label(track)} exists`);
              }
              tracks.push(track);
            } else {
              if (existing >= 0 && existing !== parent) {
                throw new Error(`${where}: track ${label(track)} exists`);
              }
              tracks[parent] = track;
            }
            break;
          }
          default:
            throw new Error(`${where}: unknown operation`);
        }
      }
    });
    return {
      ...base,
      generatedAt: delta.generatedAt ?? base.generatedAt,
      tracks,
    };
  }

  /**
   * Set a callback to be called when catalog data is received
   * @param callback The callback function
   */
  public setCatalogCallback(callback: CatalogCallback): void {
    this.catalogCallback = callback;
  }

  /**
   * Get the current catalog data
   * @returns The catalog data, or null if not yet received
   */
  public getCatalog(): WarpCatalog | null {
    return this.catalogData;
  }

  /**
   * Resolve a track's initRef against the catalog initDataList.
   * @param track The track whose init data to resolve
   * @returns The Base64-encoded init data, or undefined if the track has no
   *   initRef, the referenced entry is missing, or the entry is not of the
   *   "inline" type: the "track-property" and "object-property" types carry
   *   the init data in MOQT properties, which this player does not read.
   */
  public getInitData(track: WarpTrack): string | undefined {
    if (!track.initRef || !this.catalogData?.initDataList) {
      return undefined;
    }
    const entry = this.catalogData.initDataList.find(
      (e) => e.id === track.initRef,
    );
    if (entry && entry.type !== "inline") {
      this.logger.warn(
        `initDataList entry "${entry.id}" has type "${entry.type}"; ` +
          `only "inline" init data is supported`,
      );
      return undefined;
    }
    return entry?.data;
  }

  /**
   * Find a track from the catalog by namespace, name, and type.
   * Uses the MSF 'role' field as primary discriminator, falling back to mimeType.
   * @param namespace The namespace of the track
   * @param name The name of the track
   * @param kind The kind of track (video or audio)
   * @returns The track, or undefined if not found
   */
  public getTrackFromCatalog(
    namespace: string,
    name: string,
    kind: string,
  ): WarpTrack | undefined {
    if (!this.catalogData) {
      return undefined;
    }
    return this.catalogData.tracks.find(
      (t: WarpTrack) =>
        t.namespace === namespace &&
        t.name === name &&
        (t.role === kind ||
          (typeof t.mimeType === "string" && t.mimeType.startsWith(kind))),
    );
  }

  /**
   * Get tracks of a specific type from the catalog.
   * Uses the MSF 'role' field as primary discriminator, falling back to
   * codec and mimeType detection for backward compatibility.
   * @param catalog The catalog to search in, defaults to the current catalog
   * @param trackType The type of tracks to return ('video' or 'audio')
   * @returns Array of tracks matching the type
   */
  public getTracksByType(
    catalog: WarpCatalog | null = null,
    trackType: "video" | "audio",
  ): WarpTrack[] {
    const data = catalog || this.catalogData;
    if (!data) {
      return [];
    }

    return data.tracks.filter((track) => {
      // Primary: use the MSF 'role' field
      if (track.role === trackType) {
        return true;
      }
      // Fallback: codec and mimeType detection
      if (trackType === "video") {
        return (
          (track.codec && this.isVideoCodec(track.codec)) ||
          (track.mimeType && track.mimeType.startsWith("video/"))
        );
      } else {
        return (
          (track.codec && this.isAudioCodec(track.codec)) ||
          (track.mimeType && track.mimeType.startsWith("audio/"))
        );
      }
    });
  }

  /**
   * Check if a codec string represents a video codec
   * @param codec The codec string to check
   * @returns True if the codec is a video codec
   */
  private isVideoCodec(codec: string): boolean {
    const videoCodecPrefixes = ["avc1", "hvc1", "hev1", "av01", "vp8", "vp9"];
    return videoCodecPrefixes.some((prefix) => codec.startsWith(prefix));
  }

  /**
   * Check if a codec string represents an audio codec
   * @param codec The codec string to check
   * @returns True if the codec is an audio codec
   */
  private isAudioCodec(codec: string): boolean {
    const audioCodecs = ["opus", "mp4a", "flac", "vorbis", "ac-3", "ec-3"];
    return audioCodecs.some((ac) => codec.includes(ac));
  }

  /**
   * Clear the catalog data
   */
  public clearCatalog(): void {
    this.catalogData = null;
    this.catalogGroup = undefined;
  }
}

/**
 * Check an independent catalog and give each track without a namespace that
 * of the catalog track. Throws when the catalog is invalid: a version this
 * player does not understand, which Section 5.1.1 forbids parsing, no tracks
 * array, or a track whose name or namespace is malformed.
 */
function independentCatalog(
  data: WarpCatalog,
  announceNamespace: string | undefined,
): WarpCatalog {
  if (!MSF_SUPPORTED_VERSIONS.includes(data.version)) {
    throw new Error(
      `unsupported MSF catalog version ${JSON.stringify(data.version)}; ` +
        `expected one of ${MSF_SUPPORTED_VERSIONS.map((v) => `"${v}"`).join(", ")}`,
    );
  }
  if (!Array.isArray(data.tracks)) {
    throw new Error("no tracks array");
  }
  data.tracks.forEach((track, i) => {
    checkTrack(track, `tracks[${i}]`);
    if (track.namespace === undefined && announceNamespace) {
      track.namespace = announceNamespace;
    }
  });
  return data;
}

/**
 * Check the name and any namespace of a track object. A track name must be a
 * non-empty string (draft-ietf-moq-msf-02 Section 5.2.3), and a malformed
 * namespace makes the catalog invalid (Section 5.2.2).
 */
function checkTrack(track: WarpTrack, where: string): void {
  if (!track || typeof track !== "object") {
    throw new Error(`${where}: not a track object`);
  }
  if (typeof track.name !== "string" || track.name === "") {
    throw new Error(`${where}: the track name must be a non-empty string`);
  }
  if (
    track.namespace !== undefined &&
    !isValidCatalogNamespace(track.namespace)
  ) {
    throw new Error(
      `${where}: invalid track namespace ${JSON.stringify(track.namespace)}`,
    );
  }
}

/**
 * True for a valid catalog namespace (draft-ietf-moq-msf-02 Section 5.2.2): a
 * string of 1 to 32 non-empty Track Namespace Fields separated by '/'. So it
 * is not empty, does not begin or end with '/', and has no "//".
 */
export function isValidCatalogNamespace(namespace: unknown): boolean {
  if (typeof namespace !== "string" || namespace === "") {
    return false;
  }
  const fields = namespace.split("/");
  return fields.length <= MAX_NAMESPACE_FIELDS && fields.every((f) => f !== "");
}

/**
 * The value of key in an MSF packagingMetadata string, a semicolon-separated
 * list of key=value pairs, or undefined when the key is absent. Keys are
 * case-sensitive, and the first occurrence of a key is used.
 */
export function packagingMetadataValue(
  packagingMetadata: string,
  key: string,
): string | undefined {
  for (const pair of packagingMetadata.split(";")) {
    const eq = pair.indexOf("=");
    if (eq > 0 && pair.slice(0, eq) === key) {
      return pair.slice(eq + 1);
    }
  }
  return undefined;
}
