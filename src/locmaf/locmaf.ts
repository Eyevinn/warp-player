/**
 * LOCMAF packaging support for the MSE pipeline.
 *
 * LOCMAF is a compact CMAF packaging specified by the IETF draft
 * draft-einarsson-moq-locmaf. Packaging versions 0.3 and 0.4 are
 * supported; they differ only in the mfhd sequence-number fields and the
 * canonical trun version of video, so one codec in ./v03/ handles both,
 * and this module is a thin version-gating wrapper used by the player.
 */
import type { MediaTrackInfo } from "../buffer/mediaBuffer";
import { packagingMetadataValue, type WarpTrack } from "../warpcatalog";

import {
  LocmafGroupState,
  decodeObject,
  parseInitContext,
} from "./v03/decoder";
import { reconstructCanonical } from "./v03/reconstruct";
import {
  LOCMAF_VERSIONS,
  isLocmafVersion,
  type InitContext,
  type LocmafVersion,
} from "./v03/types";

// LOCMAF packaging versions this decoder understands. A "locmaf" track
// signals its version as the version key of packagingMetadata ("0.4"),
// or in the locmafVersion track field ("0.3").
export const LOCMAF_SUPPORTED_VERSIONS: ReadonlySet<string> = new Set(
  LOCMAF_VERSIONS,
);

/** Per-track LOCMAF state carried across objects within a group. */
export interface LocmafTrackState {
  /** LOCMAF packaging version of the track. */
  version: LocmafVersion;
  /** The (raw CMAF) init segment handed to MSE. */
  initSegment: Uint8Array;
  /** Track context from the CMAF Header (trex/tenc defaults etc). */
  ctx: InitContext;
  /** In-group delta-decoder state; reset by every full header or
   * rawBoxes Object, and poisoned by any malformed object so stale
   * deltas reject until the next re-anchor. */
  group: LocmafGroupState;
}

export interface InitializedLocmafTrack {
  state: LocmafTrackState;
  /** Always false — LOCMAF init data is raw CMAF, never reconstructed. */
  initWasReconstructed: boolean;
}

export function isLocmafTrack(track: Pick<WarpTrack, "packaging">): boolean {
  return track.packaging === "locmaf";
}

function ensureUint8Array(data: Uint8Array | ArrayBuffer): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

/**
 * The LOCMAF packaging version a track signals in the catalog: the
 * version key of packagingMetadata, or else the locmafVersion track field
 * that version 0.3 used. A track that signals neither is taken as 0.3.
 * Throws for a packagingMetadata without a version key, which the draft
 * forbids subscribing to, and for a version this decoder does not support.
 */
export function locmafTrackVersion(
  track: Pick<WarpTrack, "name" | "locmafVersion" | "packagingMetadata">,
): LocmafVersion {
  const name = track.name ?? "<unnamed>";
  let version: string;
  if (track.packagingMetadata !== undefined) {
    const v = packagingMetadataValue(track.packagingMetadata, "version");
    if (v === undefined) {
      throw new Error(
        `track ${name}: packagingMetadata "${track.packagingMetadata}" has no LOCMAF version key`,
      );
    }
    version = v;
  } else {
    version = track.locmafVersion ?? "0.3";
  }
  if (!isLocmafVersion(version)) {
    throw new Error(
      `unsupported LOCMAF version "${version}" on track ${name}; this decoder supports ${LOCMAF_VERSIONS.join(
        " and ",
      )}`,
    );
  }
  return version;
}

export function createLocmafTrackState(
  track: Pick<WarpTrack, "name" | "locmafVersion" | "packagingMetadata">,
  locmafInitSegment: Uint8Array | ArrayBuffer,
): LocmafTrackState {
  const version = locmafTrackVersion(track);
  const initSegment = ensureUint8Array(locmafInitSegment);
  return {
    version,
    initSegment,
    ctx: parseInitContext(initSegment, version),
    group: new LocmafGroupState(),
  };
}

export function initializeLocmafTrack(
  track: WarpTrack,
  initSegment: Uint8Array | ArrayBuffer,
): InitializedLocmafTrack {
  return {
    state: createLocmafTrackState(track, initSegment),
    // LOCMAF init is raw CMAF — handed to MSE unchanged.
    initWasReconstructed: false,
  };
}

/**
 * Decode one LOCMAF Object and rebuild the CMAF chunk for MSE.
 *
 * A moof-carrying Object reconstructs canonically (in version 0.3, which
 * does not carry the mfhd sequence number, with the MoQ group's
 * sequenceNumber in mfhd instead); a
 * rawBoxes Object passes its complete boxes through verbatim. A
 * malformed object is dropped with a warning — the group state is then
 * poisoned, so subsequent delta objects are also dropped until the
 * next full header or rawBoxes Object re-anchors.
 */
export function decompressMoofWithTrackInfo(
  payload: Uint8Array | ArrayBuffer,
  sequenceNumber: number,
  state: LocmafTrackState,
): { bytes: Uint8Array; trackInfo: MediaTrackInfo } | undefined {
  let result;
  try {
    result = decodeObject(ensureUint8Array(payload), state.group, state.ctx);
  } catch (err) {
    console.warn(`locmaf: dropping object (seq ${sequenceNumber}):`, err);
    return undefined;
  }

  if (result.raw !== undefined) {
    return {
      bytes: result.raw,
      trackInfo: { timescale: state.ctx.timescale, sequenceNumber },
    };
  }
  const eff = result.eff;
  if (eff === undefined) {
    return undefined;
  }

  let bytes;
  try {
    bytes = reconstructCanonical(state.ctx, eff, sequenceNumber);
  } catch (err) {
    console.warn(`locmaf: dropping unreconstructable object:`, err);
    return undefined;
  }

  let duration = 0;
  for (const d of eff.durations) {
    duration += d;
  }
  return {
    bytes,
    trackInfo: {
      timescale: state.ctx.timescale,
      baseMediaDecodeTime: Number(eff.bmdt),
      duration,
      sequenceNumber,
    },
  };
}

export function decompressMoof(
  payload: Uint8Array | ArrayBuffer,
  sequenceNumber: number,
  state: LocmafTrackState,
): Uint8Array | undefined {
  return decompressMoofWithTrackInfo(payload, sequenceNumber, state)?.bytes;
}
