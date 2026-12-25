import { describe, expect, test } from "bun:test";

import {
  type ApiForwardDest,
  type ApiPath,
  type ApiRtmpConn,
  type ApiSrtConn,
  MediamtxCollector,
} from "../../../src/monitor/collectors/mediamtx-collector";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const makeFetcher = (routes: {
  paths?: ApiPath[];
  srtConns?: ApiSrtConn[] | 404;
  rtmpConns?: ApiRtmpConn[] | 404;
  forwards?: Record<string, ApiForwardDest[] | 500>;
  srtlaMetrics?: string | 500;
  onRequest?: (url: string) => void;
}) => {
  return async (url: string): Promise<Response> => {
    routes.onRequest?.(url);

    if (url.includes("/v3/paths/list")) {
      return jsonResponse({ items: routes.paths ?? [] });
    }
    if (url.includes("/v3/srt/conns/list")) {
      if (routes.srtConns === 404) return new Response("not found", { status: 404 });
      return jsonResponse({ items: routes.srtConns ?? [] });
    }
    if (url.includes("/v3/rtmp/conns/list")) {
      if (routes.rtmpConns === 404) return new Response("not found", { status: 404 });
      return jsonResponse({ items: routes.rtmpConns ?? [] });
    }
    if (url.includes("/v3/paths/forward-dests/list")) {
      const path = new URL(url).searchParams.get("path") ?? "";
      const entry = routes.forwards?.[path];
      if (entry === 500) return new Response("error", { status: 500 });
      return jsonResponse({ items: entry ?? [] });
    }
    if (url.includes("/metrics?type=srtla_groups")) {
      if (routes.srtlaMetrics === 500) return new Response("error", { status: 500 });
      return new Response(routes.srtlaMetrics ?? "srtla_groups 0\n", { status: 200 });
    }

    return new Response("not found", { status: 404 });
  };
};

describe("MediamtxCollector", () => {
  test("makes only 1 request (/v3/paths/list) when no paths are active", async () => {
    const urls: string[] = [];
    const collector = new MediamtxCollector({
      fetcher: makeFetcher({
        paths: [],
        onRequest: (u) => urls.push(u),
      }),
    });

    const result = await collector.collect();
    if (!result.success) throw new Error("collect failed");
    expect(urls).toEqual(["http://localhost:9997/v3/paths/list?itemsPerPage=1000"]);
  });

  test("queries v3 control API and picks up forward peer changes on the next tick", async () => {
    let peer = "10.0.0.1:1935";

    // Dynamic fetcher reflecting a DNS-LB peer switch under a stable forward destination id.
    const dynamicCollector = new MediamtxCollector({
      fetcher: async (url) => {
        if (url.includes("/v3/paths/list")) {
          return jsonResponse({
            items: [{ name: "test", available: true, source: { type: "srtConn" }, forwardDestCount: 1 }],
          });
        }
        if (url.includes("/v3/srt/conns/list")) {
          return jsonResponse({
            items: [{ id: "srt-1", path: "test", remoteAddr: "127.0.0.1:5000", state: "publish", msRTT: 5 }],
          });
        }
        if (url.includes("/v3/paths/forward-dests/list")) {
          return jsonResponse({
            items: [{ id: "fwd-A", state: "forwarding", type: "rtmp", typeSpecific: { remoteAddr: peer } }],
          });
        }
        return new Response("srtla_groups 0\n", { status: 200 });
      },
    });

    const tick1 = await dynamicCollector.collect();
    if (!tick1.success) throw new Error("collect failed");
    expect(tick1.forwardMap.get("10.0.0.1:1935")).toBe("test");

    peer = "10.0.0.2:1935";
    const tick2 = await dynamicCollector.collect();
    if (!tick2.success) throw new Error("collect failed");
    expect(tick2.forwardMap.get("10.0.0.2:1935")).toBe("test");
    expect(tick2.forwardMap.has("10.0.0.1:1935")).toBe(false);
  });

  test("handles connecting forward with no remoteAddr yet and picks it up next tick", async () => {
    let tick = 0;
    const collector = new MediamtxCollector({
      fetcher: async (url) => {
        if (url.includes("/v3/paths/list")) {
          return jsonResponse({ items: [{ name: "test", available: true, forwardDestCount: 1 }] });
        }
        if (url.includes("/v3/srt/conns/list")) return jsonResponse({ items: [] });
        if (url.includes("/v3/rtmp/conns/list")) return jsonResponse({ items: [] });
        if (url.includes("/v3/paths/forward-dests/list")) {
          tick += 1;
          return jsonResponse({
            items: [
              {
                id: "fwd-A",
                state: "forwarding",
                type: "rtmp",
                typeSpecific: tick === 1 ? null : { remoteAddr: "10.0.0.1:1935" },
              },
            ],
          });
        }
        return new Response("", { status: 200 });
      },
    });

    const first = await collector.collect();
    if (!first.success) throw new Error("collect failed");
    expect(first.forwardMap.size).toBe(0);

    const second = await collector.collect();
    if (!second.success) throw new Error("collect failed");
    expect(second.forwardMap.get("10.0.0.1:1935")).toBe("test");
  });

  test("leaves forwardMap empty when forward-dests/list fails without failing collect", async () => {
    const collector = new MediamtxCollector({
      fetcher: makeFetcher({
        paths: [{ name: "test", available: true, source: { type: "srtConn" }, forwardDestCount: 1 }],
        srtConns: [{ id: "srt-1", path: "test", remoteAddr: "127.0.0.1:5000", state: "publish", msRTT: 5 }],
        forwards: { test: 500 },
      }),
    });

    const result = await collector.collect();
    if (!result.success) throw new Error("collect failed");
    expect(result.forwardMap.size).toBe(0);
    expect(result.metrics).toHaveLength(1);
  });

  test("skips forward-dests/list for idle paths and paths with zero configured forwards", async () => {
    const forwardQueries: string[] = [];
    const collector = new MediamtxCollector({
      fetcher: makeFetcher({
        paths: [
          { name: "offline", available: false, forwardDestCount: 2 },
          { name: "no-fwd", available: true, forwardDestCount: 0 },
          { name: "active", available: true, forwardDestCount: 1 },
          // Older mediamtx without forwardDestCount still gets queried when available.
          { name: "legacy", available: true },
        ],
        forwards: {
          active: [{ id: "f1", state: "forwarding", typeSpecific: { remoteAddr: "10.0.0.1:1935" } }],
          legacy: [{ id: "f2", state: "forwarding", typeSpecific: { remoteAddr: "10.0.0.2:1935" } }],
        },
        onRequest: (url) => {
          if (url.includes("/v3/paths/forward-dests/list")) {
            forwardQueries.push(new URL(url).searchParams.get("path") ?? "");
          }
        },
      }),
    });

    const result = await collector.collect();
    if (!result.success) throw new Error("collect failed");
    expect(forwardQueries).toEqual(["active", "legacy"]);
    expect(result.forwardMap.get("10.0.0.1:1935")).toBe("active");
    expect(result.forwardMap.get("10.0.0.2:1935")).toBe("legacy");
  });

  test("treats 404 on disabled SRT/RTMP servers as empty lists and fails when paths/list fails", async () => {
    const disabledServers = new MediamtxCollector({
      fetcher: makeFetcher({
        paths: [
          { name: "s", available: true, source: { type: "srtConn" }, forwardDestCount: 0 },
          { name: "r", available: true, source: { type: "rtmpConn" }, forwardDestCount: 0 },
        ],
        srtConns: 404,
        rtmpConns: 404,
      }),
    });
    const ok = await disabledServers.collect();
    if (!ok.success) throw new Error("expected success");
    expect(ok.metrics).toEqual([]);
    expect(ok.publishMap.size).toBe(0);

    const down = new MediamtxCollector({
      fetcher: async () => new Response("server down", { status: 503 }),
    });
    const fail = await down.collect();
    expect(fail.success).toBe(false);
  });

  test("prefers readerCount over deprecated readers array and falls back for older servers", async () => {
    const collector = new MediamtxCollector({
      fetcher: makeFetcher({
        paths: [
          {
            name: "v123",
            available: true,
            forwardDestCount: 0,
            readerCount: 4,
            readers: [{ id: "stale" }],
            tracks2: [{ codec: "H264", codecProps: { width: 1920, height: 1080 } }],
          },
          {
            name: "v121",
            available: true,
            forwardDestCount: 0,
            readers: [{ id: "r1" }, { id: "r2" }],
            tracks2: [],
          },
          {
            name: "no-readers-field",
            available: true,
            forwardDestCount: 0,
            tracks2: [],
          },
        ],
      }),
    });

    await collector.collect();
    expect(collector.getReaders("v123")).toBe(4);
    expect(collector.getReaders("v121")).toBe(2);
    expect(collector.getReaders("no-readers-field")).toBeUndefined();
    expect(collector.getTracks("v123")?.map((t) => t.codec)).toEqual(["H264"]);
  });

  test("reads availableTime with readyTime fallback and updates live across republish and stop", async () => {
    let paths: ApiPath[] = [
      {
        name: "test",
        available: true,
        forwardDestCount: 0,
        availableTime: "2026-09-06T07:59:32.4044976+03:00",
        readyTime: "2026-09-06T07:59:30.0000000+03:00",
      },
      {
        name: "old-server",
        available: true,
        forwardDestCount: 0,
        readyTime: "2026-09-06T07:59:30.0000000+03:00",
      },
      {
        name: "bad-time",
        available: true,
        forwardDestCount: 0,
        availableTime: "yesterday-ish",
      },
    ];

    const collector = new MediamtxCollector({
      fetcher: async (url) => {
        if (url.includes("/v3/paths/list")) return jsonResponse({ items: paths });
        return jsonResponse({ items: [] });
      },
    });

    await collector.collect();
    expect(collector.getStartedAt("test")).toBe(Date.parse("2026-09-06T07:59:32.4044976+03:00"));
    expect(collector.getStartedAt("old-server")).toBe(Date.parse("2026-09-06T07:59:30.0000000+03:00"));
    expect(collector.getStartedAt("bad-time")).toBeNull();
    expect(collector.getStartedAt("unknown")).toBeNull();

    // Republish updates availableTime immediately without needing a cache eviction.
    paths = [
      { name: "test", available: true, forwardDestCount: 0, availableTime: "2026-09-06T08:05:00.0000000+03:00" },
    ];
    await collector.collect();
    expect(collector.getStartedAt("test")).toBe(Date.parse("2026-09-06T08:05:00.0000000+03:00"));

    // Stream ends: path vanishes from /v3/paths/list.
    paths = [];
    await collector.collect();
    expect(collector.getStartedAt("test")).toBeNull();
  });

  test("fetches srtla_groups metrics only when an SRT publisher is active and degrades if metrics is down", async () => {
    const urls: string[] = [];
    const noPub = new MediamtxCollector({
      fetcher: makeFetcher({
        paths: [{ name: "test", available: true, source: { type: "rtmpConn" }, readerCount: 1, forwardDestCount: 0 }],
        srtConns: [{ id: "rd-1", path: "test", remoteAddr: "1.2.3.4:5000", state: "read" }],
        onRequest: (u) => urls.push(u),
      }),
    });
    const noPubRes = await noPub.collect();
    if (!noPubRes.success) throw new Error("collect failed");
    expect(noPubRes.metrics).toHaveLength(1);
    expect(urls.some((u) => u.includes("/metrics"))).toBe(false);

    const urlsWithPub: string[] = [];
    const metricsDown = new MediamtxCollector({
      fetcher: makeFetcher({
        paths: [{ name: "test", available: true, source: { type: "srtConn" }, forwardDestCount: 0 }],
        srtConns: [{ id: "pub-1", path: "test", remoteAddr: "127.0.0.1:5000", state: "publish" }],
        srtlaMetrics: 500,
        onRequest: (u) => urlsWithPub.push(u),
      }),
    });
    const res = await metricsDown.collect();
    if (!res.success) throw new Error("collect failed");
    expect(urlsWithPub.some((u) => u === "http://localhost:9998/metrics?type=srtla_groups")).toBe(true);
    expect(urlsWithPub.some((u) => u.includes("/v3/rtmp/conns/list"))).toBe(false);
    expect(res.metrics[0]?.protocol).toBe("SRT");
  });

  test("leaves a shared ingest peer unmapped across different paths and keeps same-path duplicates", async () => {
    const sharedAcrossPaths = new MediamtxCollector({
      fetcher: makeFetcher({
        paths: [
          { name: "vk", available: true, forwardDestCount: 1 },
          { name: "live", available: true, forwardDestCount: 1 },
        ],
        forwards: {
          vk: [{ id: "fwd-A", state: "forwarding", typeSpecific: { remoteAddr: "185.226.53.80:1935" } }],
          live: [{ id: "fwd-B", state: "forwarding", typeSpecific: { remoteAddr: "185.226.53.80:1935" } }],
        },
      }),
    });
    const tick1 = await sharedAcrossPaths.collect();
    if (!tick1.success) throw new Error("collect failed");
    expect(tick1.forwardMap.size).toBe(0);

    const samePathDups = new MediamtxCollector({
      fetcher: makeFetcher({
        paths: [{ name: "vk", available: true, forwardDestCount: 2 }],
        forwards: {
          vk: [
            { id: "fwd-A", state: "forwarding", typeSpecific: { remoteAddr: "185.226.53.80:1935" } },
            { id: "fwd-B", state: "forwarding", typeSpecific: { remoteAddr: "185.226.53.80:1935" } },
          ],
        },
      }),
    });
    const tick2 = await samePathDups.collect();
    if (!tick2.success) throw new Error("collect failed");
    expect(tick2.forwardMap.get("185.226.53.80:1935")).toBe("vk");
  });

  test("ignores idle SRT connections and maps only non-loopback RTMP publishers", async () => {
    const collector = new MediamtxCollector({
      fetcher: makeFetcher({
        paths: [
          { name: "cloudru", available: true, source: { type: "srtConn" }, forwardDestCount: 0 },
          { name: "rtmp-pub", available: true, source: { type: "rtmpConn" }, forwardDestCount: 0 },
        ],
        srtConns: [
          { id: "idle-1", path: "", state: "idle" },
          { id: "pub-1", path: "cloudru", state: "publish", msRTT: 5 },
        ],
        rtmpConns: [
          { id: "r1", path: "rtmp-pub", remoteAddr: "9.9.9.9:1000", state: "publish" },
          { id: "r2", path: "rtmp-pub", remoteAddr: "9.9.9.9:2000", state: "read" },
          { id: "r3", path: "rtmp-pub", remoteAddr: "127.0.0.1:3000", state: "publish" },
        ],
      }),
    });

    const res = await collector.collect();
    if (!res.success) throw new Error("collect failed");
    expect(res.metrics).toHaveLength(1);
    expect(res.metrics[0]?.peer_ip).toBeNull();
    expect(res.publishMap.size).toBe(1);
    expect(res.publishMap.get("9.9.9.9:1000")).toBe("rtmp-pub");
  });
});
