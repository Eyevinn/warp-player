import { locmafTrackVersion } from "./locmaf";

describe("locmafTrackVersion", () => {
  it("reads the version key of packagingMetadata", () => {
    expect(
      locmafTrackVersion({ name: "v", packagingMetadata: "version=0.4" }),
    ).toBe("0.4");
    expect(
      locmafTrackVersion({ name: "v", packagingMetadata: "x=1;version=0.3" }),
    ).toBe("0.3");
  });

  it("prefers packagingMetadata over locmafVersion", () => {
    expect(
      locmafTrackVersion({
        name: "v",
        packagingMetadata: "version=0.4",
        locmafVersion: "0.3",
      }),
    ).toBe("0.4");
  });

  it("falls back to locmafVersion, and to 0.3 without either", () => {
    expect(locmafTrackVersion({ name: "v", locmafVersion: "0.3" })).toBe("0.3");
    expect(locmafTrackVersion({ name: "v" })).toBe("0.3");
  });

  it("rejects packagingMetadata without a version key", () => {
    expect(() =>
      locmafTrackVersion({ name: "v", packagingMetadata: "x=1" }),
    ).toThrow(/no LOCMAF version key/);
  });

  it("rejects an unsupported version", () => {
    expect(() =>
      locmafTrackVersion({ name: "v", packagingMetadata: "version=0.5" }),
    ).toThrow(/unsupported LOCMAF version "0.5"/);
    expect(() =>
      locmafTrackVersion({ name: "v", locmafVersion: "0.2" }),
    ).toThrow(/unsupported LOCMAF version "0.2"/);
  });
});
