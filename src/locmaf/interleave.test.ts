/**
 * Each MoQ group arrives on its own stream, so the objects of two groups can
 * interleave. The media path must decode every object against the state of
 * its own group. The objects are real mlmpub LOCMAF output (two 1 s groups of
 * 25 objects each, see test/media-files/subtitles/README.md); the media path
 * decodes any track the same way.
 */
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import { jest } from "@jest/globals";

import {
  LOCMAF_OPEN_GROUPS,
  createLocmafTrackState,
  decompressMoofWithTrackInfo,
} from "./locmaf";

const dir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../test/media-files/subtitles",
);

const FIRST_GROUP = 1_000_000;

interface Obj {
  group: number;
  object: number;
  data: Uint8Array;
}

/** Objects framed as group(u32) object(u32) length(u32) payload. */
function readObjects(format: string): Obj[] {
  const buf = new Uint8Array(
    fs.readFileSync(path.join(dir, `${format}_locmaf.objs`)),
  );
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const objects: Obj[] = [];
  for (let pos = 0; pos < buf.length;) {
    const len = view.getUint32(pos + 8);
    objects.push({
      group: view.getUint32(pos),
      object: view.getUint32(pos + 4),
      data: buf.subarray(pos + 12, pos + 12 + len),
    });
    pos += 12 + len;
  }
  return objects;
}

/** The reconstructed CMAF chunk of each object, by group/object. */
function decode(format: string, objects: Obj[]): Map<string, Uint8Array> {
  const init = fs.readFileSync(path.join(dir, `${format}_init.mp4`));
  const state = createLocmafTrackState({ name: format }, init);
  const out = new Map<string, Uint8Array>();
  for (const o of objects) {
    const chunk = decompressMoofWithTrackInfo(o.data, o.group, state);
    if (chunk) {
      out.set(`${o.group}/${o.object}`, chunk.bytes);
    }
  }
  return out;
}

const firstOf = (objs: Obj[]) => objs.filter((o) => o.group === FIRST_GROUP);
const restOf = (objs: Obj[]) => objs.filter((o) => o.group !== FIRST_GROUP);

describe("LOCMAF media objects of interleaved groups", () => {
  for (const format of ["stpc", "wvtt", "wvtc"]) {
    it(`decode as in order when two groups interleave (${format})`, () => {
      const objects = readObjects(format);
      const [first, second] = [firstOf(objects), restOf(objects)];
      const interleaved = first.flatMap((o, i) => [
        o,
        ...second.slice(i, i + 1),
      ]);
      const inOrder = decode(format, objects);
      expect(inOrder.size).toBe(objects.length);
      expect(decode(format, interleaved)).toEqual(inOrder);
    });
  }

  it(`keeps the state of the latest ${LOCMAF_OPEN_GROUPS} groups`, () => {
    const warn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    try {
      // The first group stops after object 9 while `others` other groups go
      // by, each a copy of the second group, and then resumes.
      const objects = readObjects("wvtt");
      const lateAfter = (others: number): Obj[] => {
        const first = firstOf(objects);
        const copies = Array.from({ length: others }, (_, k) =>
          restOf(objects).map((o) => ({ ...o, group: FIRST_GROUP + 1 + k })),
        );
        return [...first.slice(0, 10), ...copies.flat(), ...first.slice(10)];
      };
      const resumed = (decoded: Map<string, Uint8Array>) =>
        [...decoded.keys()].filter((k) => k.startsWith(`${FIRST_GROUP}/`));
      expect(
        resumed(decode("wvtt", lateAfter(LOCMAF_OPEN_GROUPS - 1))),
      ).toHaveLength(25);
      // One group more evicts the first: its late deltas have nothing to apply to.
      expect(
        resumed(decode("wvtt", lateAfter(LOCMAF_OPEN_GROUPS))),
      ).toHaveLength(10);
      expect(String(warn.mock.calls[0]?.[1])).toMatch(
        /delta header before any full header/,
      );
    } finally {
      warn.mockRestore();
    }
  });
});
