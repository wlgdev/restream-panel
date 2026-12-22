import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { forwardGetTest, metrics1, metricsNull, pathGetTest, srt1, srt2, srt3, srtNull } from "../../../mocks/srt";

// Per-path/per-forward fixtures for payloads with active forwards: without an injected
// fetcher the collector would attempt the real localhost control API.
const v3Stubs = {
  pathFetcher: async () => ({ ok: true as const, text: pathGetTest }),
  forwardFetcher: async () => ({ ok: true as const, text: forwardGetTest }),
};
import { SrtGrouping } from "../../../src/monitor/grouping/srt-grouping";

const extractMetric = (sample: string, metric: string, state: "publish" | "read"): number => {
  const match = sample.match(new RegExp(`${metric}\\{[^}]*state="${state}"[^}]*\\}\\s+([0-9.\\-e+]+)`));
  return match?.[1] ? parseFloat(match[1]) : 0;
};

describe("SrtGrouping", () => {
  const realDateNow = Date.now;

  beforeEach(() => {
    let now = 1_000_000;
    let calls = 0;

    Date.now = () => {
      calls += 1;
      if (calls % 2 === 1) {
        now += 5000;
      }
      return now;
    };
  });

  afterEach(() => {
    Date.now = realDateNow;
  });

  test("should parse inbound and outbound connections from MediaMTX SRT metrics", async () => {
    const monitor = new SrtGrouping({
      metricsFetcher: async () => ({
        success: true,
        stdout: srt1,
        stderr: "",
      }),
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.data).toHaveLength(2);
    expect(snapshot.streams).toHaveLength(1);

    const inbound = snapshot.data.find((item) => item.target === "INBOUND");
    const outbound = snapshot.data.find((item) => item.target === "OUTBOUND");

    expect(inbound).toBeDefined();
    expect(inbound?.protocol).toBe("SRT");
    expect(inbound?.stream_id).toBe("irl");
    expect(inbound?.peer_ip).toBe("109.63.168.164:62573");
    expect(inbound?.rx_bps).toBe(566629);
    expect(inbound?.rtt_jitter).toBe(0);
    expect(inbound?.recv_buffer_ms).toBe(3009);
    expect(inbound?.health).toBe(100);

    expect(outbound).toBeDefined();
    expect(outbound?.stream_id).toBe("irl");
    expect(outbound?.peer_ip).toBe("109.63.168.164:60484");
    expect(outbound?.tx_bps).toBe(370056);
    expect(outbound?.rtt_jitter).toBe(0);
    expect(outbound?.send_buffer_ms).toBe(0);
    expect(outbound?.health).toBe(100);
  });

  test("parse ignores mediamtx internal rtmp_conns loopback readers", () => {
    const monitor = new SrtGrouping();
    const raw = monitor.parse(`# RTMP connections
rtmp_conns{id="4562d0e5-bc3e-4f08-ad0e-35ec9421fa3f",path="vk",remoteAddr="127.0.0.1:42392",state="read"} 1
rtmp_conns_inbound_bytes{id="4562d0e5-bc3e-4f08-ad0e-35ec9421fa3f",path="vk",remoteAddr="127.0.0.1:42392",state="read"} 3429
rtmp_conns_outbound_bytes{id="4562d0e5-bc3e-4f08-ad0e-35ec9421fa3f",path="vk",remoteAddr="127.0.0.1:42392",state="read"} 2703122828
# RTMP connections (deprecated)
rtmp_conns_bytes_received{id="4562d0e5-bc3e-4f08-ad0e-35ec9421fa3f",path="vk",remoteAddr="127.0.0.1:42392",state="read"} 3429
# SRT connections
srt_conns{id="a9b0be6b-2fd4-4db3-8883-57fce50c14c4",path="vk",remoteAddr="93.187.97.206:62823",state="publish"} 1
srt_conns_ms_rtt{id="a9b0be6b-2fd4-4db3-8883-57fce50c14c4",path="vk",remoteAddr="93.187.97.206:62823",state="publish"} 1.717739087178275
`);

    expect(raw).toHaveLength(1);
    expect(raw[0]?.id).toBe("a9b0be6b-2fd4-4db3-8883-57fce50c14c4");
    expect(raw[0]?.remoteAddr).toBe("93.187.97.206:62823");
    expect(raw.find((item) => item.remoteAddr === "127.0.0.1:42392")).toBeUndefined();
  });

  test("should degrade health when loss, drops and buffering increase across ticks", async () => {
    const mockOutputs = [srt1, srt2, srt3, srtNull];
    let idx = 0;

    const monitor = new SrtGrouping({
      metricsFetcher: async () => ({
        success: true,
        stdout: mockOutputs[idx++]!,
        stderr: "",
      }),
    });

    const tick1 = await monitor.collectOnce();
    const tick1Inbound = tick1.data.find((item) => item.target === "INBOUND");
    const tick1Outbound = tick1.data.find((item) => item.target === "OUTBOUND");
    expect(tick1Inbound?.health).toBe(100);
    expect(tick1Outbound?.health).toBe(100);

    const tick2 = await monitor.collectOnce();
    const tick2Inbound = tick2.data.find((item) => item.target === "INBOUND");
    const tick2Outbound = tick2.data.find((item) => item.target === "OUTBOUND");
    expect(tick2Inbound?.drop_percent).toBe(0);
    expect(tick2Inbound?.rx_bps).toBeGreaterThan(0);
    expect(tick2Outbound?.tx_bps).toBeGreaterThan(0);
    expect(tick2Inbound?.rtt_jitter).toBeGreaterThanOrEqual(0);
    expect(tick2Outbound?.rtt_jitter).toBeGreaterThanOrEqual(0);
    expect(tick2Inbound?.health).toBeGreaterThanOrEqual(98);
    expect(tick2Outbound?.health).toBeGreaterThanOrEqual(98);

    const tick3 = await monitor.collectOnce();
    const tick3Inbound = tick3.data.find((item) => item.target === "INBOUND");
    const tick3Outbound = tick3.data.find((item) => item.target === "OUTBOUND");
    expect(tick3Inbound).toBeDefined();
    expect(tick3Outbound).toBeDefined();
    expect(tick3Inbound!.rtt_jitter).toBeGreaterThanOrEqual(tick2Inbound!.rtt_jitter ?? 0);
    expect(tick3Inbound!.health).toBeLessThan(tick2Inbound!.health);
    expect(tick3Outbound!.health).toBeLessThanOrEqual(tick2Outbound!.health);
    expect(tick3Inbound!.retrans_total).toBeGreaterThanOrEqual(tick2Inbound!.retrans_total);

    const tick4 = await monitor.collectOnce();
    expect(tick4.success).toBe(true);
    expect(tick4.data).toHaveLength(0);
    expect(tick4.streams).toHaveLength(0);
  });

  test("should iterate through mock outputs in order in local dev mode", async () => {
    const monitor = new SrtGrouping({
      useMockData: true,
      mockOutputs: [srt1, srt2, srt3],
    });

    const seenInboundBytes: number[] = [];

    for (let index = 0; index < 3; index += 1) {
      const snapshot = await monitor.collectOnce();
      const inbound = snapshot.data.find((item) => item.target === "INBOUND");
      seenInboundBytes.push(inbound?.bytes_received ?? -1);
    }

    expect(seenInboundBytes).toEqual([
      extractMetric(srt1, "srt_conns_bytes_received", "publish"),
      extractMetric(srt2, "srt_conns_bytes_received", "publish"),
      extractMetric(srt3, "srt_conns_bytes_received", "publish"),
    ]);
  });

  test("exposes the active forward destination remoteAddr -> path via getForwardMap", async () => {
    const monitor = new SrtGrouping({
      metricsFetcher: async () => ({
        success: true,
        stdout: metrics1,
        stderr: "",
      }),
      pathInfo: v3Stubs,
    });

    await monitor.collectOnce();

    // New mediamtx omits remoteAddr from forward_dests in /metrics (even while
    // forwarding); the peer arrives via forward-dests/get instead.
    expect(monitor.getForwardMap().get("45.136.22.81:1935")).toBe("test");
  });

  test("exposes active RTMP publishers remoteAddr -> path via getPublishMap", async () => {
    const stdout = `# RTMP connections
rtmp_conns{id="pub-1",path="cloudru",remoteAddr="109.63.131.27:58938",state="publish"} 1
rtmp_conns_inbound_bytes{id="pub-1",path="cloudru",remoteAddr="109.63.131.27:58938",state="publish"} 26864133
rtmp_conns{id="read-1",path="cloudru",remoteAddr="213.171.28.227:44785",state="read"} 1
rtmp_conns{id="relay-1",path="vk",remoteAddr="127.0.0.1:42392",state="publish"} 1

# SRT connections
srt_conns 0
`;

    const monitor = new SrtGrouping({
      metricsFetcher: async () => ({ success: true, stdout, stderr: "" }),
    });

    await monitor.collectOnce();

    // Only the live publisher correlates: read conns describe consumers and loopback remotes
    // are internal relays (e.g. nginx fronting mediamtx), while derivative metric lines must
    // not create phantom conns.
    expect(monitor.getPublishMap().size).toBe(1);
    expect(monitor.getPublishMap().get("109.63.131.27:58938")).toBe("cloudru");
  });

  test("parses SRT inbound from the combined metrics payload without losing forward section", async () => {
    const monitor = new SrtGrouping({
      metricsFetcher: async () => ({
        success: true,
        stdout: metrics1,
        stderr: "",
      }),
      pathInfo: v3Stubs,
    });

    const snapshot = await monitor.collectOnce();

    // The paths/rtmp/forward sections must not break srt_conns parsing.
    const inbound = snapshot.data.find((item) => item.target === "INBOUND");
    expect(inbound).toBeDefined();
    expect(inbound?.stream_id).toBe("test");
    expect(inbound?.peer_ip).toBe("127.0.0.1:50699");

    // The path matches an SRTLA group, so the inbound SRT connection is flagged SRTLA (an
    // inbound-only SRT variant) rather than plain SRT. Forward data does not leak in.
    expect(inbound?.protocol).toBe("SRTLA");
    expect(snapshot.data.every((item) => item.protocol === "SRT" || item.protocol === "SRTLA")).toBe(true);
    expect(snapshot.streams).toHaveLength(1);
    expect(snapshot.streams[0]?.id).toBe("test");
  });

  test("flags an inbound SRT connection as SRTLA iff its path belongs to an SRTLA group", async () => {
    const plain = new SrtGrouping({
      metricsFetcher: async () => ({ success: true, stdout: srt1, stderr: "" }),
    });
    const plainSnapshot = await plain.collectOnce();
    expect(plainSnapshot.data.find((item) => item.target === "INBOUND")?.protocol).toBe("SRT");

    const srtla = new SrtGrouping({
      metricsFetcher: async () => ({ success: true, stdout: metrics1, stderr: "" }),
      pathInfo: v3Stubs,
    });
    const srtlaSnapshot = await srtla.collectOnce();
    expect(srtlaSnapshot.data.find((item) => item.target === "INBOUND")?.protocol).toBe("SRTLA");
  });

  test("never marks outbound SRT connections as SRTLA, even under an SRTLA path", async () => {
    // SRTLA is inbound-only: a read (outbound) connection on the same path as an SRTLA group
    // must stay plain SRT.
    const stdout = `# SRT connections
srt_conns{id="pub",path="test",remoteAddr="[::1]:5000",state="publish"} 1
srt_conns_ms_rtt{id="pub",path="test",remoteAddr="[::1]:5000",state="publish"} 5
srt_conns{id="rd",path="test",remoteAddr="[::1]:5001",state="read"} 1
srt_conns_ms_rtt{id="rd",path="test",remoteAddr="[::1]:5001",state="read"} 5

# SRTLA groups
srtla_groups{id="grp",path="test"} 1
`;

    const monitor = new SrtGrouping({
      metricsFetcher: async () => ({ success: true, stdout, stderr: "" }),
    });
    const snapshot = await monitor.collectOnce();

    expect(snapshot.data.find((item) => item.target === "INBOUND")?.protocol).toBe("SRTLA");
    expect(snapshot.data.find((item) => item.target === "OUTBOUND")?.protocol).toBe("SRT");
  });

  test("keeps the forward map empty when the only forward destination is idle", async () => {
    let forwardCalls = 0;
    const monitor = new SrtGrouping({
      metricsFetcher: async () => ({
        success: true,
        stdout: metricsNull,
        stderr: "",
      }),
      pathInfo: {
        forwardFetcher: async () => {
          forwardCalls += 1;
          return { ok: true as const, text: forwardGetTest };
        },
      },
    });

    await monitor.collectOnce();

    // state="idle" must not correlate to anything — and must not even fetch details.
    expect(monitor.getForwardMap().size).toBe(0);
    expect(forwardCalls).toBe(0);
    expect(monitor.getSnapshot().data).toHaveLength(0);
  });

  test("takes stream start from the mediamtx availableTime, not first-sight time", async () => {
    const monitor = new SrtGrouping({
      metricsFetcher: async () => ({
        success: true,
        stdout: metrics1,
        stderr: "",
      }),
      pathInfo: v3Stubs,
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.streams).toHaveLength(1);
    expect(snapshot.streams[0]?.startedAt).toBe(Date.parse("2026-09-06T07:59:32.4044976+03:00"));
  });

  test("falls back to first-sight time when path details are unavailable", async () => {
    const monitor = new SrtGrouping({
      metricsFetcher: async () => ({
        success: true,
        stdout: metrics1,
        stderr: "",
      }),
    });

    const snapshot = await monitor.collectOnce();

    // No pathInfo: the localhost control-API fetch fails, so the mocked clock
    // (starting at 1_000_000) is the only source — never the 2026 fixture epoch.
    expect(snapshot.streams).toHaveLength(1);
    expect(snapshot.streams[0]?.startedAt).toBeLessThan(10_000_000);
  });

  test("follows a republish to its fresh availableTime", async () => {
    const republished = metrics1.replaceAll(
      "33706734-a2b0-490c-85a9-22c727e29a25",
      "aaaaaaaa-1111-2222-3333-444444444444",
    );
    let current = metrics1;
    const bodies = [
      pathGetTest,
      pathGetTest.replaceAll("2026-09-06T07:59:32.4044976+03:00", "2026-09-06T08:05:00.0000000+03:00"),
    ];
    let i = 0;
    const monitor = new SrtGrouping({
      metricsFetcher: async () => ({ success: true, stdout: current, stderr: "" }),
      pathInfo: {
        pathFetcher: async () => ({ ok: true as const, text: bodies[Math.min(i++, bodies.length - 1)]! }),
        forwardFetcher: async () => ({ ok: true as const, text: forwardGetTest }),
      },
    });

    const tick1 = await monitor.collectOnce();
    expect(tick1.streams[0]?.startedAt).toBe(Date.parse("2026-09-06T07:59:32.4044976+03:00"));

    // Same path, fresh publish connection, fresh availableTime — no metrics gap.
    current = republished;
    const tick2 = await monitor.collectOnce();
    expect(tick2.streams[0]?.startedAt).toBe(Date.parse("2026-09-06T08:05:00.0000000+03:00"));
  });

  test("default metrics fetcher targets /metrics with no query string", async () => {
    const realFetch = globalThis.fetch;
    let requestedUrl = "";

    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrl = typeof input === "string" ? input : input.toString();
      return new Response("# srt_conns 0", { status: 200 });
    }) as typeof fetch;

    try {
      const monitor = new SrtGrouping();
      await monitor.collectOnce();
      expect(requestedUrl).toBe("http://localhost:9998/metrics");
      expect(requestedUrl).not.toContain("?");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
