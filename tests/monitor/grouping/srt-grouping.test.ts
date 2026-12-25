import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  combinedNullTick,
  combinedTick1,
  pathTest,
  srtNullTick,
  srtTick1,
  srtTick2,
  srtTick3,
} from "../../../mocks/srt";
import { SrtGrouping } from "../../../src/monitor/grouping/srt-grouping";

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

  test("should parse inbound and outbound connections from MediaMTX SRT state", async () => {
    const monitor = new SrtGrouping({
      useMockData: true,
      mockTicks: [srtTick1],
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

  test("should degrade health when loss, drops and buffering increase across ticks", async () => {
    const monitor = new SrtGrouping({
      useMockData: true,
      mockTicks: [srtTick1, srtTick2, srtTick3, srtNullTick],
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

  test("should iterate through mock ticks in order in local dev mode", async () => {
    const monitor = new SrtGrouping({
      useMockData: true,
      mockTicks: [srtTick1, srtTick2, srtTick3],
    });

    const seenInboundBytes: number[] = [];

    for (let index = 0; index < 3; index += 1) {
      const snapshot = await monitor.collectOnce();
      const inbound = snapshot.data.find((item) => item.target === "INBOUND");
      seenInboundBytes.push(inbound?.bytes_received ?? -1);
    }

    expect(seenInboundBytes).toEqual([
      srtTick1.srtConns![0]!.bytesReceived!,
      srtTick2.srtConns![0]!.bytesReceived!,
      srtTick3.srtConns![0]!.bytesReceived!,
    ]);
  });

  test("exposes the active forward destination remoteAddr -> path via getForwardMap", async () => {
    const monitor = new SrtGrouping({
      useMockData: true,
      mockTicks: [combinedTick1],
    });

    await monitor.collectOnce();

    expect(monitor.getForwardMap().get("45.136.22.81:1935")).toBe("test");
  });

  test("exposes active RTMP publishers remoteAddr -> path via getPublishMap", async () => {
    const monitor = new SrtGrouping({
      useMockData: true,
      mockTicks: [
        {
          rtmpConns: [
            { id: "pub-1", path: "cloudru", remoteAddr: "109.63.131.27:58938", state: "publish" },
            { id: "read-1", path: "cloudru", remoteAddr: "213.171.28.227:44785", state: "read" },
            { id: "relay-1", path: "vk", remoteAddr: "127.0.0.1:42392", state: "publish" },
          ],
        },
      ],
    });

    await monitor.collectOnce();

    expect(monitor.getPublishMap().size).toBe(1);
    expect(monitor.getPublishMap().get("109.63.131.27:58938")).toBe("cloudru");
  });

  test("flags an inbound SRT connection as SRTLA iff its path belongs to an SRTLA group", async () => {
    const plain = new SrtGrouping({
      useMockData: true,
      mockTicks: [srtTick1],
    });
    const plainSnapshot = await plain.collectOnce();
    expect(plainSnapshot.data.find((item) => item.target === "INBOUND")?.protocol).toBe("SRT");

    const srtla = new SrtGrouping({
      useMockData: true,
      mockTicks: [combinedTick1],
    });
    const srtlaSnapshot = await srtla.collectOnce();
    const inbound = srtlaSnapshot.data.find((item) => item.target === "INBOUND");
    expect(inbound?.protocol).toBe("SRTLA");
    expect(inbound?.stream_id).toBe("test");
    expect(inbound?.peer_ip).toBe("127.0.0.1:50699");
    expect(srtlaSnapshot.streams).toHaveLength(1);
    expect(srtlaSnapshot.streams[0]?.id).toBe("test");
  });

  test("never marks outbound SRT connections as SRTLA, even under an SRTLA path", async () => {
    const monitor = new SrtGrouping({
      useMockData: true,
      mockTicks: [
        {
          srtConns: [
            { id: "pub", path: "test", remoteAddr: "[::1]:5000", state: "publish", msRTT: 5 },
            { id: "rd", path: "test", remoteAddr: "[::1]:5001", state: "read", msRTT: 5 },
          ],
          srtlaPaths: ["test"],
        },
      ],
    });
    const snapshot = await monitor.collectOnce();

    expect(snapshot.data.find((item) => item.target === "INBOUND")?.protocol).toBe("SRTLA");
    expect(snapshot.data.find((item) => item.target === "OUTBOUND")?.protocol).toBe("SRT");
  });

  test("keeps the forward map empty when the only forward destination is idle", async () => {
    const monitor = new SrtGrouping({
      useMockData: true,
      mockTicks: [combinedNullTick],
    });

    await monitor.collectOnce();

    expect(monitor.getForwardMap().size).toBe(0);
    expect(monitor.getSnapshot().data).toHaveLength(0);
  });

  test("takes stream start from the mediamtx availableTime, not first-sight time", async () => {
    const monitor = new SrtGrouping({
      useMockData: true,
      mockTicks: [combinedTick1],
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.streams).toHaveLength(1);
    expect(snapshot.streams[0]?.startedAt).toBe(Date.parse("2026-09-06T07:59:32.4044976+03:00"));
  });

  test("falls back to first-sight time when path details are unavailable", async () => {
    const monitor = new SrtGrouping({
      useMockData: true,
      mockTicks: [{ srtConns: combinedTick1.srtConns, srtlaPaths: ["test"] }],
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.streams).toHaveLength(1);
    expect(snapshot.streams[0]?.startedAt).toBeLessThan(10_000_000);
  });

  test("follows a republish to its fresh availableTime", async () => {
    const tick2 = {
      ...combinedTick1,
      paths: [{ ...pathTest, availableTime: "2026-09-06T08:05:00.0000000+03:00" }],
      srtConns: [{ ...combinedTick1.srtConns![0]!, id: "aaaaaaaa-1111-2222-3333-444444444444" }],
    };

    const monitor = new SrtGrouping({
      useMockData: true,
      mockTicks: [combinedTick1, tick2],
    });

    const first = await monitor.collectOnce();
    expect(first.streams[0]?.startedAt).toBe(Date.parse("2026-09-06T07:59:32.4044976+03:00"));

    const second = await monitor.collectOnce();
    expect(second.streams[0]?.startedAt).toBe(Date.parse("2026-09-06T08:05:00.0000000+03:00"));
  });

  test("default fetcher queries only /v3/paths/list when idle", async () => {
    const realFetch = globalThis.fetch;
    const requestedUrls: string[] = [];

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const monitor = new SrtGrouping();
      await monitor.collectOnce();
      expect(requestedUrls).toEqual(["http://localhost:9997/v3/paths/list?itemsPerPage=1000"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
