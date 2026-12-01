import {
  CTA608_ACCESSIBILITY_SCHEME,
  CatalogDelta,
  MSF_SUPPORTED_VERSIONS,
  WarpCatalog,
  WarpCatalogManager,
  isValidCatalogNamespace,
  packagingMetadataValue,
  trackHasCta608,
} from "./warpcatalog";

describe("WarpCatalogManager versions and init data", () => {
  const catalog: WarpCatalog = {
    version: "draft-02",
    tracks: [
      {
        name: "video",
        namespace: "cmsf/clear",
        packaging: "cmaf",
        role: "video",
        initRef: "init-video",
      },
      {
        name: "video_locmaf",
        namespace: "cmsf/clear",
        packaging: "locmaf",
        packagingMetadata: "version=0.4",
        role: "video",
        initRef: "init-video",
      },
      {
        name: "loc-only",
        namespace: "msf/clear",
        packaging: "loc",
        role: "video",
      },
    ],
    initDataList: [{ id: "init-video", type: "inline", data: "QUJD" }],
  };

  it("parses the version as a string this player supports", () => {
    expect(typeof catalog.version).toBe("string");
    expect(MSF_SUPPORTED_VERSIONS).toContain(catalog.version);
  });

  it("accepts draft-02 and both spellings of draft-01", () => {
    // draft-ietf-moq-msf-01 shows "1" in all its JSON examples but its
    // Section 5.1.1 prose recommends the draft-XX convention. Both forms are
    // in the wild, so both must parse, as must draft-02.
    expect(MSF_SUPPORTED_VERSIONS).toEqual(["draft-02", "draft-01", "1"]);

    for (const version of ["draft-02", "draft-01", "1"]) {
      const mgr = new WarpCatalogManager();
      mgr.handleCatalogData({ ...catalog, version });
      expect(mgr.getCatalog()).not.toBeNull();
    }
  });

  it("accepts a draft-02 catalog", () => {
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData(catalog);
    expect(mgr.getCatalog()).not.toBeNull();
  });

  it("rejects a catalog with an unsupported version", () => {
    // "1" used to stand in for "unsupported" here; it is supported now, so
    // the rejection case needs a version this player really cannot read.
    for (const version of ["2", "draft-00", "draft-03", "", undefined]) {
      const mgr = new WarpCatalogManager();
      mgr.handleCatalogData({ ...catalog, version } as WarpCatalog);
      expect(mgr.getCatalog()).toBeNull();
    }
  });

  it("resolves a track initRef to the shared init data entry", () => {
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData(catalog);

    const cmaf = catalog.tracks[0];
    const locmaf = catalog.tracks[1];

    // The CMAF and LOCMAF variants share one initDataList entry.
    expect(cmaf.initRef).toBe(locmaf.initRef);
    expect(mgr.getInitData(cmaf)).toBe("QUJD");
    expect(mgr.getInitData(locmaf)).toBe("QUJD");
  });

  it("returns undefined for a track without initRef", () => {
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData(catalog);
    expect(mgr.getInitData(catalog.tracks[2])).toBeUndefined();
  });

  it("returns undefined for an unresolved initRef", () => {
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData(catalog);
    expect(mgr.getInitData({ name: "x", initRef: "missing" })).toBeUndefined();
  });

  it("reads only inline init data", () => {
    // draft-02 adds "track-property" and "object-property" entries, whose
    // data names a MOQT property instead of holding Base64 init data.
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData({
      ...catalog,
      initDataList: [
        { id: "init-video", type: "track-property", data: "0x3e" },
      ],
    });
    expect(mgr.getInitData(catalog.tracks[0])).toBeUndefined();
  });
});

describe("CTA-608 accessibility descriptor", () => {
  const cc608 = { scheme: CTA608_ACCESSIBILITY_SCHEME, value: "CC1=eng" };

  const captioned: WarpCatalog = {
    version: "draft-02",
    tracks: [
      {
        name: "video",
        packaging: "cmaf",
        role: "video",
        codec: "avc1.640028",
        accessibility: [cc608],
      },
      { name: "audio", packaging: "cmaf", role: "audio" },
    ],
  };

  it("keeps the descriptor through handleCatalogData", () => {
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData(captioned);
    const track = mgr.getCatalog()?.tracks[0];
    expect(track?.accessibility).toEqual([cc608]);
    expect(trackHasCta608(track)).toBe(true);
  });

  it("keeps the descriptor when the namespace is inherited", () => {
    // The inherit pass mutates tracks in place; it must not disturb the
    // descriptor of a track that omits `namespace`.
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData(structuredClone(captioned), "cmsf/clear");
    const track = mgr.getCatalog()?.tracks[0];
    expect(track?.namespace).toBe("cmsf/clear");
    expect(trackHasCta608(track)).toBe(true);
  });

  it("keeps the descriptor on a track added by a delta update", () => {
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData(structuredClone(captioned), "cmsf/clear");
    mgr.handleCatalogData(
      {
        deltaUpdate: [
          {
            op: "add",
            tracks: [{ name: "video2", role: "video", accessibility: [cc608] }],
          },
        ],
      },
      "cmsf/clear",
    );
    const added = mgr.getCatalog()?.tracks.find((t) => t.name === "video2");
    expect(added?.namespace).toBe("cmsf/clear");
    expect(trackHasCta608(added)).toBe(true);
  });

  describe("trackHasCta608", () => {
    it("is false for a track with no accessibility field", () => {
      expect(trackHasCta608(captioned.tracks[1])).toBe(false);
    });

    it("is false for null and undefined tracks", () => {
      expect(trackHasCta608(null)).toBe(false);
      expect(trackHasCta608(undefined)).toBe(false);
    });

    it("is false for an empty accessibility array", () => {
      expect(trackHasCta608({ name: "v", accessibility: [] })).toBe(false);
    });

    it("is false for a different accessibility scheme", () => {
      expect(
        trackHasCta608({
          name: "v",
          accessibility: [{ scheme: "urn:scte:dash:cc:cea-708:2015" }],
        }),
      ).toBe(false);
    });

    it("finds the descriptor alongside unrelated ones", () => {
      expect(
        trackHasCta608({
          name: "v",
          accessibility: [{ scheme: "urn:example:other" }, cc608],
        }),
      ).toBe(true);
    });

    it("tolerates malformed entries", () => {
      expect(
        trackHasCta608({
          name: "v",
          accessibility: [null, undefined, {}, cc608] as never,
        }),
      ).toBe(true);
    });

    it("does not match on value alone", () => {
      expect(
        trackHasCta608({
          name: "v",
          accessibility: [{ scheme: "", value: "CC1=eng" }],
        }),
      ).toBe(false);
    });
  });
});

describe("track namespaces and names (draft-02 Sections 5.2.2-5.2.3)", () => {
  const withTrack = (track: object): WarpCatalog =>
    ({ version: "draft-02", tracks: [track] }) as WarpCatalog;

  it("accepts 1 to 32 non-empty fields joined by '/'", () => {
    expect(isValidCatalogNamespace("a")).toBe(true);
    expect(isValidCatalogNamespace("example.com/live/channel1")).toBe(true);
    expect(isValidCatalogNamespace(Array(32).fill("f").join("/"))).toBe(true);
  });

  it("rejects empty fields, more than 32 fields and non-strings", () => {
    for (const ns of [
      "",
      "/a",
      "a/",
      "a//b",
      "/",
      Array(33).fill("f").join("/"),
    ]) {
      expect(isValidCatalogNamespace(ns)).toBe(false);
    }
    expect(isValidCatalogNamespace(["a", "b"])).toBe(false);
    expect(isValidCatalogNamespace(42)).toBe(false);
  });

  it("makes a catalog with a malformed namespace invalid", () => {
    for (const namespace of ["", "a//b", "mlm/"]) {
      const mgr = new WarpCatalogManager();
      mgr.handleCatalogData(withTrack({ name: "video", namespace }));
      expect(mgr.getCatalog()).toBeNull();
    }
  });

  it("makes a catalog with an empty or missing track name invalid", () => {
    for (const track of [{ name: "" }, { role: "video" }, { name: 7 }]) {
      const mgr = new WarpCatalogManager();
      mgr.handleCatalogData(withTrack(track));
      expect(mgr.getCatalog()).toBeNull();
    }
  });

  it("inherits the catalog track's namespace, and a declared one replaces it", () => {
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData(
      {
        version: "draft-02",
        tracks: [{ name: "a" }, { name: "b", namespace: "other/ns" }],
      },
      "mlm/cmsf/clear",
    );
    expect(mgr.getCatalog()?.tracks.map((t) => t.namespace)).toEqual([
      "mlm/cmsf/clear",
      "other/ns",
    ]);
  });
});

describe("delta updates (draft-02 Sections 5.1.6 and 5.3)", () => {
  const NS = "example.com/custom";

  /** The base catalog of the draft's examples 5.6.4 and 5.6.5. */
  const base = (): WarpCatalog => ({
    version: "draft-02",
    generatedAt: 1746104600000,
    tracks: [
      {
        name: "video-1080",
        packaging: "loc",
        isLive: true,
        role: "video",
        codec: "av01.0.08M.10.0.110.09",
        width: 1920,
        height: 1080,
        bitrate: 1500000,
        renderGroup: 1,
      },
      { name: "video", packaging: "loc", isLive: true, role: "video" },
      { name: "audio", packaging: "loc", isLive: true, role: "audio" },
    ],
  });

  const managerWithBase = () => {
    const mgr = new WarpCatalogManager();
    const seen: WarpCatalog[] = [];
    mgr.setCatalogCallback((c) => seen.push(c));
    mgr.handleCatalogData(base(), NS);
    return { mgr, seen };
  };

  it("applies update, add and clone in order (example 5.6.4)", () => {
    const { mgr, seen } = managerWithBase();
    const delta: CatalogDelta = {
      generatedAt: 1746104606044,
      deltaUpdate: [
        {
          op: "update",
          tracks: [{ parentName: "video-1080", bitrate: 4000000 } as never],
        },
        {
          op: "add",
          tracks: [
            {
              name: "slides",
              packaging: "loc",
              isLive: true,
              role: "video",
              framerate: 15,
            },
          ],
        },
        {
          op: "clone",
          tracks: [
            {
              parentName: "video-1080",
              parentNamespace: NS,
              name: "video-720",
              width: 1280,
              height: 720,
              bitrate: 600000,
            },
          ],
        },
      ],
    };
    mgr.handleCatalogData(delta, NS);

    const catalog = mgr.getCatalog()!;
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(catalog);
    expect(catalog.version).toBe("draft-02");
    expect(catalog.generatedAt).toBe(1746104606044);
    expect(catalog.tracks.map((t) => t.name)).toEqual([
      "video-1080",
      "video",
      "audio",
      "slides",
      "video-720",
    ]);
    const byName = (n: string) => catalog.tracks.find((t) => t.name === n)!;
    expect(byName("video-1080").bitrate).toBe(4000000);
    expect(byName("slides").namespace).toBe(NS);
    // The clone takes its parent's fields as updated by the operation before
    // it, overridden by its own, and no parentName.
    const clone = byName("video-720");
    expect(clone).toMatchObject({
      codec: "av01.0.08M.10.0.110.09",
      width: 1280,
      height: 720,
      bitrate: 600000,
      namespace: NS,
    });
    expect(clone.parentName).toBeUndefined();
    expect(clone.parentNamespace).toBeUndefined();
    // The previous catalog is left as it was.
    expect(seen[0].tracks).toHaveLength(3);
    expect(seen[0].tracks[0].bitrate).toBe(1500000);
  });

  it("removes tracks (example 5.6.5)", () => {
    const { mgr } = managerWithBase();
    mgr.handleCatalogData(
      {
        generatedAt: 1746104606044,
        deltaUpdate: [
          { op: "remove", tracks: [{ name: "video" }, { name: "audio" }] },
        ],
      },
      NS,
    );
    expect(mgr.getCatalog()?.tracks.map((t) => t.name)).toEqual(["video-1080"]);
  });

  it("rejects an illogical operation and keeps the catalog", () => {
    const illogical: CatalogDelta["deltaUpdate"][] = [
      [{ op: "add", tracks: [{ name: "video" }] }], // exists
      [{ op: "remove", tracks: [{ name: "slides" }] }], // unknown
      [
        {
          op: "update",
          tracks: [{ parentName: "slides", bitrate: 1 } as never],
        },
      ], // unknown
      [{ op: "clone", tracks: [{ parentName: "video" } as never] }], // name not new
      [
        {
          op: "clone",
          tracks: [{ parentName: "video", name: "audio" } as never],
        },
      ], // name not new
      [{ op: "remove", tracks: [{ name: "video", namespace: "elsewhere" }] }], // unknown in that namespace
      [{ op: "rename" as never, tracks: [] }], // unknown operation
      [], // no operations
      // Valid until its last operation: nothing of it applies.
      [
        { op: "remove", tracks: [{ name: "audio" }] },
        { op: "remove", tracks: [{ name: "audio" }] },
      ],
    ];
    for (const deltaUpdate of illogical) {
      const { mgr, seen } = managerWithBase();
      const before = mgr.getCatalog();
      mgr.handleCatalogData({ deltaUpdate }, NS);
      expect(mgr.getCatalog()).toBe(before);
      expect(seen).toHaveLength(1);
    }
  });

  it("ignores a delta update that comes before any catalog", () => {
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData({
      deltaUpdate: [{ op: "add", tracks: [{ name: "x" }] }],
    });
    expect(mgr.getCatalog()).toBeNull();
  });

  it("applies a delta update only to the catalog of its own group", () => {
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData(base(), NS, 10n);
    const add = (name: string): CatalogDelta => ({
      deltaUpdate: [{ op: "add", tracks: [{ name }] }],
    });
    mgr.handleCatalogData(add("in-group"), NS, 10n);
    mgr.handleCatalogData(add("next-group"), NS, 11n); // its object 0 is missing
    mgr.handleCatalogData(add("old-group"), NS, 9n);
    expect(mgr.getCatalog()?.tracks.map((t) => t.name)).toEqual([
      "video-1080",
      "video",
      "audio",
      "in-group",
    ]);
  });

  it("ignores catalog objects of an older group than the current catalog", () => {
    // Groups arrive on separate streams, so the end of group 10 can come
    // after the start of group 11.
    const mgr = new WarpCatalogManager();
    mgr.handleCatalogData(base(), NS, 11n);
    const current = mgr.getCatalog();
    mgr.handleCatalogData({ ...base(), tracks: [] }, NS, 10n);
    mgr.handleCatalogData(
      { deltaUpdate: [{ op: "remove", tracks: [{ name: "video" }] }] },
      NS,
      10n,
    );
    expect(mgr.getCatalog()).toBe(current);
    // A newer group's catalog replaces it, and clearing forgets the group.
    mgr.handleCatalogData({ ...base(), tracks: [{ name: "new" }] }, NS, 12n);
    expect(mgr.getCatalog()?.tracks.map((t) => t.name)).toEqual(["new"]);
    mgr.clearCatalog();
    mgr.handleCatalogData(base(), NS, 1n);
    expect(mgr.getCatalog()?.tracks).toHaveLength(3);
  });
});

describe("packagingMetadataValue", () => {
  it("finds a key in the semicolon-separated key=value list", () => {
    expect(packagingMetadataValue("version=0.4", "version")).toBe("0.4");
    expect(packagingMetadataValue("a=1;version=0.4;b=2", "version")).toBe(
      "0.4",
    );
  });

  it("uses the first occurrence of a key", () => {
    expect(packagingMetadataValue("version=0.4;version=0.3", "version")).toBe(
      "0.4",
    );
  });

  it("matches keys exactly and case-sensitively", () => {
    expect(packagingMetadataValue("Version=0.4", "version")).toBeUndefined();
    expect(packagingMetadataValue("versions=0.4", "version")).toBeUndefined();
    expect(packagingMetadataValue("", "version")).toBeUndefined();
  });
});
