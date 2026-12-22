import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { forwardGetTest, metrics1 } from "../../../mocks/srt";
import {
  allMockSsOutputs,
  input,
  input2,
  input3,
  input4_good,
  input5_good,
  input6_good,
  test_vk,
  vk_youtube1,
  vk_youtube2,
  vk_youtube3,
} from "../../../mocks/ss";
import { RtmpGrouping } from "../../../src/monitor/grouping/rtmp-grouping";
import { SrtGrouping } from "../../../src/monitor/grouping/srt-grouping";

const extractStdout = (sample: string | { stdout: string; elapsedMs?: number }): string =>
  typeof sample === "string" ? sample : sample.stdout;

// Direct-to-mediamtx deployment: the publisher's accepted socket belongs to the shared
// mediamtx process and its peer is an IPv4-mapped address on an IPv6 listener — the exact
// shape ss emits for an RTMP publish into a monitored inbound port.
const mediamtxPublisherSs = `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   5                     [::ffff:172.104.94.183]:1935                            [::ffff:109.63.131.27]:58938              users:(("mediamtx",pid=73286,fd=12)) timer:(on,300ms,0)
         ts sack ecn ecnseen cubic wscale:5,7 rto:488 rtt:287.889/0.443 ato:40 mss:1448 pmtu:1500 rcvmss:1448 advmss:1448 cwnd:10 bytes_sent:3784 bytes_acked:3779 bytes_received:6251433 segs_out:1924 segs_in:4724 data_segs_out:72 data_segs_in:4701 send 402377bps lastsnd:188 lastrcv:20 lastack:152 pacing_rate 804752bps delivery_rate 200048bps delivered:72 app_limited busy:17732ms unacked:1 rcv_rtt:299 rcv_space:185895 rcv_ssthresh:590832 minrtt:286.582
`;

const extractTwitchBytesSent = (sample: string | { stdout: string; elapsedMs?: number }): number => {
  const ssOutput = extractStdout(sample);
  const lines = ssOutput.split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]?.includes("35.55.17.38:443")) {
      return parseInt(lines[index + 1]?.match(/bytes_sent:(\d+)/)?.[1] ?? "0", 10);
    }
  }

  return 0;
};

describe("RtmpGrouping.parse", () => {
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

  test("should parse inbound and outbound sockets from ss output", () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: input2,
        stderr: "",
      }),
    });

    const metrics = monitor.parse(input2);

    expect(metrics).toHaveLength(2);
    expect(metrics.map((item) => item.target)).toEqual(["TWITCH", "INBOUND"]);

    const twitch = metrics.find((item) => item.target === "TWITCH");
    const inbound = metrics.find((item) => item.target === "INBOUND");

    expect(twitch).toMatchObject({
      peer_ip: "35.55.17.38:443",
      pid: 345112,
      send_q: 677860,
      mss: 1448,
      data_segs_out: 16183,
      notsent: 663380,
      tx_bps: 0,
      tx_kernel_bps: 2596145,
      bytes_sent: 23397755,
      is_first_tick: true,
    });

    expect(inbound).toMatchObject({
      local_ip: "194.5.78.216:1935",
      peer_ip: "109.63.168.164:4400",
      pid: 455527,
      recv_q: 0,
      tx_bps: 0,
      tx_kernel_bps: 18658147,
      bytes_received: 51717013,
      is_first_tick: true,
    });
  });

  test("should treat port 1936 as inbound the same way as 1935", () => {
    const monitor = new RtmpGrouping();
    const metrics =
      monitor.parse(`State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:1936                            109.63.168.164:4400               users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:3482 bytes_acked:3482 bytes_received:11287860 segs_out:3566 segs_in:5036 data_segs_out:8 data_segs_in:5026 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:9 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 rcv_ooopack:12 snd_wnd:65024
`);

    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({
      target: "INBOUND",
      local_ip: "194.5.78.216:1936",
      peer_ip: "109.63.168.164:4400",
      pid: 455527,
    });
  });

  test("should drop loopback<->loopback sockets mediamtx opens to itself (IPv4-mapped IPv6)", () => {
    const monitor = new RtmpGrouping();
    const metrics =
      monitor.parse(`State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                     [::ffff:127.0.0.1]:9998                 [::ffff:127.0.0.1]:32854               users:(("mediamtx",pid=85246,fd=11))
         ts sack cubic wscale:9,9 rto:201 rtt:0.018/0.002 ato:40 mss:50176 pmtu:65535 bytes_sent:6512320 bytes_received:259800 data_segs_out:1732 retrans:0/0
`);

    expect(metrics).toHaveLength(0);
  });

  test("classifies a publish-map-correlated direct-to-mediamtx publisher as INBOUND under its path", async () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({ success: true, stdout: mediamtxPublisherSs, stderr: "" }),
      publishMapProvider: () => new Map([["109.63.131.27:58938", "cloudru"]]),
    });

    // The publish map is mirrored per tick inside collectOnce, so classify through it.
    const snapshot = await monitor.collectOnce();

    expect(snapshot.data).toHaveLength(1);
    expect(snapshot.data[0]).toMatchObject({
      target: "INBOUND",
      stream_id: "cloudru",
      local_ip: "[::ffff:172.104.94.183]:1935",
      peer_ip: "[::ffff:109.63.131.27]:58938",
      pid: 73286,
    });
  });

  test("keeps an uncorrelated direct-to-mediamtx publisher as UNKNOWN without a stream id", () => {
    const monitor = new RtmpGrouping();

    const metrics = monitor.parse(mediamtxPublisherSs);

    expect(metrics).toHaveLength(1);
    expect(metrics[0]?.target).toBe("UNKNOWN");
    expect(metrics[0]?.stream_id).toBeUndefined();
  });

  test("should drop internal mediamtx<->ffmpeg loopback relay sockets (both directions)", () => {
    const monitor = new RtmpGrouping();
    const metrics =
      monitor.parse(`State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                              127.0.0.1:42392                         127.0.0.1:1940        users:(("ffmpeg",pid=654456,fd=3))
         ts sack cubic wscale:9,9 rto:214 rtt:13.197/5.5 ato:40 mss:39936 pmtu:65535 bytes_sent:4424 bytes_received:164646660 data_segs_out:281 retrans:0/9
ESTAB             0                   0                     [::ffff:127.0.0.1]:1940                 [::ffff:127.0.0.1]:42392       users:(("mediamtx",pid=643038,fd=12))
         ts sack cubic wscale:9,9 rto:209 rtt:8.323/4.503 ato:40 mss:65483 pmtu:65535 bytes_sent:164667503 bytes_received:4388 data_segs_out:14906 retrans:0/1
`);

    expect(metrics).toHaveLength(0);
  });

  test("should calculate rates and drop percentage from previous tick", () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: input3,
        stderr: "",
      }),
    });

    monitor.parse(input2);
    const metrics = monitor.parse(input3);

    const twitch = metrics.find((item) => item.target === "TWITCH");
    const inbound = metrics.find((item) => item.target === "INBOUND");

    expect(twitch?.is_first_tick).toBe(false);
    expect(twitch?.drop_percent).toBe(0.99);
    expect(twitch?.tx_bps).toBe(61814541);
    expect(twitch?.rx_bps).toBe(1824);
    expect(twitch?.health).toBe(47);

    expect(inbound?.is_first_tick).toBe(false);
    expect(inbound?.tx_bps).toBe(0);
    expect(inbound?.rx_bps).toBe(142632434);
    expect(inbound?.health).toBe(100);
  });

  test("should penalize sustained outbound backlog even on the first tick", () => {
    const monitor = new RtmpGrouping();
    const twitch = monitor.parse(input).find((item) => item.target === "TWITCH");

    expect(twitch?.tx_bps).toBe(0);
    expect(twitch?.tx_kernel_bps).toBe(5930665);
    expect(twitch?.health).toBe(80);
  });

  test("should keep outbound quality at 100 when there is no queue or retransmission pressure", () => {
    const monitor = new RtmpGrouping();
    const metrics =
      monitor.parse(`State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:34584                              35.55.17.38:443                users:(("stunnel4",pid=345112,fd=13))
         ts sack cubic wscale:7,7 rto:241 rtt:40.158/2.79 ato:50 mss:1448 pmtu:1500 rcvmss:1448 advmss:1448 cwnd:9 ssthresh:6 bytes_sent:23397755 bytes_retrans:289600 bytes_acked:23093676 bytes_received:9047 segs_out:16192 segs_in:5700 data_segs_out:16183 data_segs_in:29 send 2596145bps lastsnd:17 lastrcv:1803 lastack:30 pacing_rate 3115368bps delivery_rate 2392640bps delivered:15975 busy:50858ms rwnd_limited:658ms(1.3%) unacked:10 retrans:0/200 lost:1 sacked:1 rcv_space:14480 rcv_ssthresh:31832 notsent:0 minrtt:38 snd_wnd:813312 tcp-ulp-tls rxconf: none txconf: none
`);

    expect(metrics[0]?.health).toBe(100);
  });

  test("should stay close to TwitchTest quality on stable snapshots", () => {
    let now = 1_000_000;
    const monitor = new RtmpGrouping({ now: () => now });

    const first = monitor.parse(input4_good).find((item) => item.target === "TWITCH");
    now += 5000;
    const second = monitor.parse(input5_good).find((item) => item.target === "TWITCH");
    now += 5000;
    const third = monitor.parse(input6_good).find((item) => item.target === "TWITCH");

    expect(first?.health).toBe(98);
    expect(second?.health).toBe(98);
    expect(third?.health).toBe(97);
  });
});

describe("RtmpGrouping.collectOnce", () => {
  test("should return parsed snapshot from command output", async () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: input2,
        stderr: "",
      }),
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.success).toBe(true);
    expect(snapshot.data).toHaveLength(2);
    expect(typeof snapshot.timestamp).toBe("string");
    expect(monitor.getSnapshot()).toEqual(snapshot);
  });

  test("should surface command failures without throwing", async () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: false,
        stdout: "",
        stderr: "permission denied",
        error: "permission denied",
      }),
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.success).toBe(false);
    expect(snapshot.data).toEqual([]);
    expect(snapshot.error).toContain("permission denied");
  });

  test("should use mock output in local dev mode", async () => {
    const monitor = new RtmpGrouping({
      useMockData: true,
      mockOutputs: allMockSsOutputs,
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.success).toBe(true);
    expect(snapshot.data).toHaveLength(3);
    expect(snapshot.data[0]?.bytes_sent).toBe(extractTwitchBytesSent(allMockSsOutputs[0] ?? ""));
  });

  test("should iterate through mock outputs in order before repeating", async () => {
    const monitor = new RtmpGrouping({
      useMockData: true,
      mockOutputs: allMockSsOutputs,
    });

    const seen: number[] = [];

    for (let index = 0; index < allMockSsOutputs.length; index += 1) {
      const snapshot = await monitor.collectOnce();
      const twitch = snapshot.data.find((item) => item.target === "TWITCH");

      expect(twitch).toBeDefined();
      seen.push(twitch?.bytes_sent ?? -1);
    }

    expect(seen).toEqual(allMockSsOutputs.map((sample) => extractTwitchBytesSent(sample)));
  });

  test("should resolve 1935 RTMP pushes into YouTube and VK targets", async () => {
    const targetByIp: Record<string, "YOUTUBE" | "VK"> = {
      "192.178.183.134": "YOUTUBE",
      "185.226.53.80": "VK",
    };

    let resolverCalls = 0;
    let outputIndex = 0;
    const outputs = [vk_youtube1, vk_youtube2, vk_youtube3];
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: outputs[outputIndex++] ?? outputs[outputs.length - 1]!,
        stderr: "",
      }),
      rtmpTargetResolver: {
        resolveTarget: async (ip) => {
          resolverCalls += 1;
          return targetByIp[ip] ?? "UNKNOWN";
        },
      },
    });

    const first = await monitor.collectOnce();
    const second = await monitor.collectOnce();
    const third = await monitor.collectOnce();

    for (const snapshot of [first, second, third]) {
      expect(snapshot.success).toBe(true);
      expect(snapshot.data.map((item) => item.target)).toEqual(["YOUTUBE", "VK", "INBOUND"]);
      expect(snapshot.streams).toHaveLength(1);
      expect(snapshot.streams[0]?.outbound).toHaveLength(2);
    }

    expect(resolverCalls).toBe(6);
  });

  test("should keep unresolved 1935 pushes as UNKNOWN", async () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: vk_youtube1,
        stderr: "",
      }),
      rtmpTargetResolver: {
        resolveTarget: async () => "UNKNOWN",
      },
    });

    const snapshot = await monitor.collectOnce();
    expect(snapshot.data.map((item) => item.target)).toEqual(["UNKNOWN", "UNKNOWN", "INBOUND"]);
  });

  test("should detect and resolve an external RTMP push made by mediamtx", async () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: test_vk,
        stderr: "",
      }),
      rtmpTargetResolver: {
        resolveTarget: async (ip) => {
          expect(ip).toBe("185.226.53.77");
          return "VK";
        },
      },
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.success).toBe(true);
    expect(snapshot.data).toHaveLength(1);
    expect(snapshot.data[0]).toMatchObject({
      target: "VK",
      pid: 242385,
      local_ip: "85.92.111.45:36714",
      peer_ip: "185.226.53.77:1935",
      bytes_sent: 45781628,
    });
  });

  test("correlates mediamtx outbound RTMP socket to a forward path via the forward map", async () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: test_vk,
        stderr: "",
      }),
      forwardMapProvider: () => new Map([["185.226.53.77:1935", "test"]]),
      rtmpTargetResolver: {
        resolveTarget: async () => "VK",
      },
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.success).toBe(true);
    expect(snapshot.data).toHaveLength(1);
    const mediamtx = snapshot.data[0];
    expect(mediamtx).toMatchObject({
      target: "VK",
      stream_id: "test",
      pid: 242385,
      peer_ip: "185.226.53.77:1935",
    });
    // The pre-labeled mediamtx outbound is grouped into logical stream "test"
    expect(snapshot.streams).toHaveLength(1);
    expect(snapshot.streams[0]?.id).toBe("test");
    expect(snapshot.streams[0]?.outbound).toHaveLength(1);
    expect(snapshot.streams[0]?.outbound[0]?.peer_ip).toBe("185.226.53.77:1935");
  });

  test("does not assign a forward path when the peer address is absent from the map", async () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: test_vk,
        stderr: "",
      }),
      // map covers a different destination, so the mediamtx socket stays unlabeled
      forwardMapProvider: () => new Map([["127.0.0.1:1935", "other"]]),
      rtmpTargetResolver: {
        resolveTarget: async () => "VK",
      },
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.data).toHaveLength(1);
    expect(snapshot.data[0]?.stream_id).toBeUndefined();
  });

  test("correlates mediamtx outbound to SRT-inbound across monitors via the forward map", async () => {
    // Real SrtGrouping driven by the custom mediamtx metrics (paths + forward + srt_conns).
    // The ss fixture below dials 185.226.53.77:1935, so the forward stub reports that peer
    // (the verbatim snapshot remoteAddr is asserted in srt-grouping.test.ts instead).
    const forwardGetVk = forwardGetTest.replace("45.136.22.81:1935", "185.226.53.77:1935");
    const srtMonitor = new SrtGrouping({
      metricsFetcher: async () => ({
        success: true,
        stdout: metrics1,
        stderr: "",
      }),
      pathInfo: {
        forwardFetcher: async () => ({ ok: true as const, text: forwardGetVk }),
      },
    });
    await srtMonitor.collectOnce();

    // The forward details expose the active destination's remoteAddr -> path.
    expect(srtMonitor.getForwardMap().get("185.226.53.77:1935")).toBe("test");
    // SRT-inbound is still parsed off the same payload (path="test").
    expect(srtMonitor.getSnapshot().data.some((m) => m.stream_id === "test" && m.target === "INBOUND")).toBe(true);

    // Real RtmpGrouping driven by ss output, reading the forward map from SrtGrouping.
    const streamMonitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: test_vk,
        stderr: "",
      }),
      forwardMapProvider: () => srtMonitor.getForwardMap(),
      rtmpTargetResolver: {
        resolveTarget: async () => "VK",
      },
    });
    const snapshot = await streamMonitor.collectOnce();

    const mediamtx = snapshot.data.find((m) => m.pid === 242385);
    // Cross-monitor correlation: the mediamtx outbound socket picked up the path.
    expect(mediamtx?.stream_id).toBe("test");
    expect(mediamtx?.target).toBe("VK");
    // ...and landed in the same logical stream the SRT-inbound belongs to.
    expect(snapshot.streams.some((s) => s.id === "test")).toBe(true);
  });

  test("should resolve outbound connections on port 1936 the same as 1935", async () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   1234                             194.5.78.216:40123                              192.178.183.134:1936            users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:3482 bytes_retrans:0 bytes_acked:3482 bytes_received:11287860 segs_out:3566 segs_in:5036 data_segs_out:8 data_segs_in:5026 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:9 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 rcv_ooopack:12 snd_wnd:65024
ESTAB             0                   0                                194.5.78.216:1936                            109.63.168.164:4400               users:(("nginx",pid=455527,fd=5))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:3482 bytes_acked:3482 bytes_received:11287860 segs_out:3566 segs_in:5036 data_segs_out:8 data_segs_in:5026 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:9 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 rcv_ooopack:12 snd_wnd:65024
`,
        stderr: "",
      }),
      rtmpTargetResolver: {
        resolveTarget: async () => "YOUTUBE",
      },
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.success).toBe(true);
    expect(snapshot.data.map((item) => item.target)).toEqual(["YOUTUBE", "INBOUND"]);
    expect(snapshot.streams).toHaveLength(1);
  });

  test("groups a direct mediamtx publisher into a logical stream named after its path", async () => {
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({ success: true, stdout: mediamtxPublisherSs, stderr: "" }),
      publishMapProvider: () => new Map([["109.63.131.27:58938", "cloudru"]]),
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.data).toHaveLength(1);
    expect(snapshot.data[0]).toMatchObject({
      target: "INBOUND",
      stream_id: "cloudru",
      peer_ip: "[::ffff:109.63.131.27]:58938",
      bytes_received: 6251433,
    });
    expect(snapshot.streams).toHaveLength(1);
    expect(snapshot.streams[0]?.id).toBe("cloudru");
    expect(snapshot.streams[0]?.inbound?.peer_ip).toBe("[::ffff:109.63.131.27]:58938");
    // Confirmed on the first tick (enough payload bytes) → stream_start fires under the path id.
    expect(monitor.getEventsSince().map((event) => event.type)).toEqual(["stream_start"]);
    expect(monitor.getEventsSince()[0]?.streamId).toBe("cloudru");
  });

  test("emits stream_end under the path id when the direct mediamtx publisher disconnects", async () => {
    let currentOutput = mediamtxPublisherSs;
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({ success: true, stdout: currentOutput, stderr: "" }),
      publishMapProvider: () => new Map([["109.63.131.27:58938", "cloudru"]]),
    });

    await monitor.collectOnce();
    currentOutput = "";
    await monitor.collectOnce();

    const events = monitor.getEventsSince();
    expect(events.map((event) => event.type)).toEqual(["stream_start", "stream_end"]);
    expect(events.every((event) => event.streamId === "cloudru")).toBe(true);
  });

  test("correlates a direct mediamtx publisher to an SRT consumer of the same path across monitors", async () => {
    // Mirrors the reported scenario: publisher pushes RTMP straight into mediamtx while a
    // third-party client pulls the same path via SRT. SrtGrouping owns the mediamtx metrics
    // payload carrying both rtmp_conns and srt_conns sections.
    const metricsPayload = `# RTMP connections
rtmp_conns{id="pub",path="cloudru",remoteAddr="109.63.131.27:58938",state="publish"} 1

# SRT connections
srt_conns{id="rd",path="cloudru",remoteAddr="213.171.28.227:44785",state="read"} 1
srt_conns_ms_rtt{id="rd",path="cloudru",remoteAddr="213.171.28.227:44785",state="read"} 272.865973768724
`;

    const srtMonitor = new SrtGrouping({
      metricsFetcher: async () => ({ success: true, stdout: metricsPayload, stderr: "" }),
    });
    await srtMonitor.collectOnce();
    expect(srtMonitor.getPublishMap().get("109.63.131.27:58938")).toBe("cloudru");

    const streamMonitor = new RtmpGrouping({
      commandExecutor: () => ({ success: true, stdout: mediamtxPublisherSs, stderr: "" }),
      forwardMapProvider: () => srtMonitor.getForwardMap(),
      publishMapProvider: () => srtMonitor.getPublishMap(),
    });
    const snapshot = await streamMonitor.collectOnce();

    // The RTMP publisher lands in the logical stream keyed by the path — the same id the UI
    // merges with the SRT reader card.
    expect(snapshot.streams).toHaveLength(1);
    expect(snapshot.streams[0]?.id).toBe("cloudru");
    expect(snapshot.streams[0]?.inbound?.target).toBe("INBOUND");
    expect(snapshot.data.every((metric) => metric.stream_id === "cloudru")).toBe(true);
    expect(srtMonitor.getSnapshot().streams.some((stream) => stream.id === "cloudru")).toBe(true);
  });

  test("holds an uncorrelated mediamtx listener socket out of unrelated logical streams", async () => {
    // Before the publish map learns the peer (monitor restart race), the socket must stay
    // unassociated rather than grab an unrelated stream's time-window slot.
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({ success: true, stdout: mediamtxPublisherSs, stderr: "" }),
    });

    const snapshot = await monitor.collectOnce();

    expect(snapshot.data).toHaveLength(1);
    expect(snapshot.data[0]?.target).toBe("UNKNOWN");
    expect(snapshot.data[0]?.stream_id).toBeUndefined();
    expect(snapshot.streams).toHaveLength(0);
    expect(monitor.getEventsSince()).toEqual([]);
  });
});

describe("RtmpGrouping outbound reconnection", () => {
  test("should re-associate reconnected outbound to existing stream when inbound is still alive", async () => {
    let now = 1_000_000;
    let currentOutput = "";
    const monitor = new RtmpGrouping({
      now: () => now,
      commandExecutor: () => ({
        success: true,
        stdout: currentOutput,
        stderr: "",
      }),
    });

    // tick 1: inbound + outbound appear together → grouped into one stream
    currentOutput = `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:1935                            109.63.168.164:5030               users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:3482 bytes_acked:3482 bytes_received:11287860 segs_out:3566 segs_in:5036 data_segs_out:8 data_segs_in:5026 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:9 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 rcv_ooopack:12 snd_wnd:65024
ESTAB             0                   33686                            194.5.78.216:42468                              35.55.17.38:443                users:(("stunnel4",pid=345112,fd=13)) timer:(on,073ms,0)
         ts sack cubic wscale:7,7 rto:240 rtt:39.962/2.563 ato:50 mss:1448 pmtu:1500 rcvmss:1448 advmss:1448 cwnd:101 ssthresh:71 bytes_sent:11648642 bytes_retrans:343176 bytes_acked:11271781 bytes_received:8667 segs_out:8490 segs_in:2196 data_segs_out:8482 data_segs_in:20 send 29277414bps lastsnd:14 lastrcv:1212 lastack:9 pacing_rate 35132456bps delivery_rate 26294072bps delivered:8221 busy:11429ms rwnd_limited:661ms(5.8%) unacked:25 retrans:0/237 rcv_space:14480 rcv_ssthresh:31832 minrtt:37.973 snd_wnd:1775488 tcp-ulp-tls rxconf: none txconf: none`;

    const snap1 = await monitor.collectOnce();
    expect(snap1.streams).toHaveLength(1);
    expect(snap1.streams[0]?.outbound).toHaveLength(1);
    const streamId = snap1.streams[0]!.id;

    // tick 2: 30s later outbound reconnects with a new local port, inbound stays
    now += 30_000;

    currentOutput = `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:1935                            109.63.168.164:5030               users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:3482 bytes_acked:3482 bytes_received:50000000 segs_out:20000 segs_in:30000 data_segs_out:8 data_segs_in:29992 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:9 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 rcv_ooopack:12 snd_wnd:65024
ESTAB             0                   10000                            194.5.78.216:55555                              35.55.17.38:443                users:(("stunnel4",pid=345112,fd=14)) timer:(on,073ms,0)
         ts sack cubic wscale:7,7 rto:240 rtt:39.962/2.563 ato:50 mss:1448 pmtu:1500 rcvmss:1448 advmss:1448 cwnd:101 ssthresh:71 bytes_sent:500000 bytes_retrans:0 bytes_acked:500000 bytes_received:1000 segs_out:400 segs_in:200 data_segs_out:390 data_segs_in:5 send 29277414bps lastsnd:14 lastrcv:1212 lastack:9 pacing_rate 35132456bps delivery_rate 26294072bps delivered:390 busy:5000ms unacked:2 retrans:0/0 rcv_space:14480 rcv_ssthresh:31832 minrtt:37.973 snd_wnd:1775488 tcp-ulp-tls rxconf: none txconf: none`;

    const snap2 = await monitor.collectOnce();

    // The reconnected outbound should still be in the same logical stream
    expect(snap2.streams).toHaveLength(1);
    expect(snap2.streams[0]?.id).toBe(streamId);
    expect(snap2.streams[0]?.outbound).toHaveLength(1);
    expect(snap2.streams[0]?.outbound[0]?.peer_ip).toBe("35.55.17.38:443");
  });
});

describe("RtmpGrouping event generation", () => {
  test("should keep tiny inbound scanner connections out of snapshots and logs", async () => {
    let currentOutput = `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:1935                            203.0.113.10:5030               users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:0 bytes_acked:0 bytes_received:128 segs_out:1 segs_in:2 data_segs_out:0 data_segs_in:1 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:0 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 snd_wnd:65024
`;

    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: currentOutput,
        stderr: "",
      }),
    });

    const first = await monitor.collectOnce();

    expect(first.data).toEqual([]);
    expect(first.streams).toEqual([]);
    expect(monitor.getEventsSince()).toEqual([]);

    currentOutput = "";
    const second = await monitor.collectOnce();

    expect(second.data).toEqual([]);
    expect(second.streams).toEqual([]);
    expect(monitor.getEventsSince()).toEqual([]);
  });

  test("should promote inbound connections after enough payload bytes arrive", async () => {
    let currentOutput = `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:1935                            109.63.168.164:5030               users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:0 bytes_acked:0 bytes_received:512 segs_out:1 segs_in:2 data_segs_out:0 data_segs_in:1 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:0 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 snd_wnd:65024
`;

    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: currentOutput,
        stderr: "",
      }),
    });

    const pending = await monitor.collectOnce();
    expect(pending.data).toEqual([]);
    expect(monitor.getEventsSince()).toEqual([]);

    currentOutput = `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:1935                            109.63.168.164:5030               users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:3482 bytes_acked:3482 bytes_received:11287860 segs_out:3566 segs_in:5036 data_segs_out:8 data_segs_in:5026 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:9 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 rcv_ooopack:12 snd_wnd:65024
`;

    const confirmed = await monitor.collectOnce();
    const events = monitor.getEventsSince();

    expect(confirmed.data).toHaveLength(1);
    expect(confirmed.streams).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("stream_start");
  });

  test("should emit stream_start and target_connected events", async () => {
    const now = 1_000_000;
    const monitor = new RtmpGrouping({
      now: () => now,
      commandExecutor: () => ({
        success: true,
        stdout: `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:1935                            109.63.168.164:5030               users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:3482 bytes_acked:3482 bytes_received:11287860 segs_out:3566 segs_in:5036 data_segs_out:8 data_segs_in:5026 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:9 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 rcv_ooopack:12 snd_wnd:65024
ESTAB             0                   0                            194.5.78.216:42468                              35.55.17.38:443                users:(("stunnel4",pid=345112,fd=13)) timer:(on,073ms,0)
         ts sack cubic wscale:7,7 rto:240 rtt:39.962/2.563 ato:50 mss:1448 pmtu:1500 rcvmss:1448 advmss:1448 cwnd:101 ssthresh:71 bytes_sent:11648642 bytes_retrans:343176 bytes_acked:11271781 bytes_received:8667 segs_out:8490 segs_in:2196 data_segs_out:8482 data_segs_in:20 send 29277414bps lastsnd:14 lastrcv:1212 lastack:9 pacing_rate 35132456bps delivery_rate 26294072bps delivered:8221 busy:11429ms rwnd_limited:661ms(5.8%) unacked:25 retrans:0/237 rcv_space:14480 rcv_ssthresh:31832 minrtt:37.973 snd_wnd:1775488 tcp-ulp-tls rxconf: none txconf: none`,
        stderr: "",
      }),
    });

    await monitor.collectOnce();
    const events = monitor.getEventsSince();

    expect(events).toHaveLength(2);
    expect(events.map((e) => e.type)).toEqual(["stream_start", "target_connected"]);
    expect(events[0]?.target).toBe("INBOUND");
    expect(events[1]?.target).toBe("TWITCH");
  });

  test("should emit quality_degraded when health < 90 on non-first tick", async () => {
    let currentOutput = "";
    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: currentOutput,
        stderr: "",
      }),
    });

    // Tick 1
    currentOutput = `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:1935                            109.63.168.164:5030               users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:3482 bytes_acked:3482 bytes_received:11287860 segs_out:3566 segs_in:5036 data_segs_out:8 data_segs_in:5026 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:9 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 rcv_ooopack:12 snd_wnd:65024
ESTAB             0                   0                            194.5.78.216:42468                              35.55.17.38:443                users:(("stunnel4",pid=345112,fd=13)) timer:(on,073ms,0)
         ts sack cubic wscale:7,7 rto:240 rtt:39.962/2.563 ato:50 mss:1448 pmtu:1500 rcvmss:1448 advmss:1448 cwnd:101 ssthresh:71 bytes_sent:11648642 bytes_retrans:0 bytes_acked:11271781 bytes_received:8667 segs_out:8490 segs_in:2196 data_segs_out:8482 data_segs_in:20 send 29277414bps lastsnd:14 lastrcv:1212 lastack:9 pacing_rate 35132456bps delivery_rate 26294072bps delivered:8221 busy:11429ms rwnd_limited:661ms(5.8%) unacked:25 retrans:0/0 rcv_space:14480 rcv_ssthresh:31832 minrtt:37.973 snd_wnd:1775488 tcp-ulp-tls rxconf: none txconf: none`;

    await monitor.collectOnce();

    // Tick 2 - massive retrans
    currentOutput = `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:1935                            109.63.168.164:5030               users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:3482 bytes_acked:3482 bytes_received:11287860 segs_out:3566 segs_in:5036 data_segs_out:8 data_segs_in:5026 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:9 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 rcv_ooopack:12 snd_wnd:65024
ESTAB             0                   33686                            194.5.78.216:42468                              35.55.17.38:443                users:(("stunnel4",pid=345112,fd=13)) timer:(on,073ms,0)
         ts sack cubic wscale:7,7 rto:240 rtt:39.962/2.563 ato:50 mss:1448 pmtu:1500 rcvmss:1448 advmss:1448 cwnd:101 ssthresh:71 bytes_sent:15000000 bytes_retrans:343176 bytes_acked:11271781 bytes_received:8667 segs_out:8490 segs_in:2196 data_segs_out:18482 data_segs_in:20 send 29277414bps lastsnd:14 lastrcv:1212 lastack:9 pacing_rate 35132456bps delivery_rate 26294072bps delivered:8221 busy:11429ms rwnd_limited:661ms(5.8%) unacked:25 retrans:0/10000 rcv_space:14480 rcv_ssthresh:31832 notsent:100000000 minrtt:37.973 snd_wnd:1775488 tcp-ulp-tls rxconf: none txconf: none`;

    await monitor.collectOnce();

    const events = monitor.getEventsSince(2);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]?.type).toBe("quality_degraded");
    expect(events[0]?.metrics).toBeDefined();
    expect(events[0]?.metrics?.health).toBeLessThan(90);
  });

  test("should emit target_disconnected and stream_end when connections close", async () => {
    let currentOutput = `State             Recv-Q              Send-Q                          Local Address:Port                              Peer Address:Port              Process
ESTAB             0                   0                                194.5.78.216:1935                            109.63.168.164:5030               users:(("nginx",pid=455527,fd=4))
         sack cubic wscale:8,7 rto:205 rtt:4.266/0.429 ato:40 mss:1460 pmtu:1500 rcvmss:1460 advmss:1460 cwnd:10 bytes_sent:3482 bytes_acked:3482 bytes_received:11287860 segs_out:3566 segs_in:5036 data_segs_out:8 data_segs_in:5026 send 27379278bps lastsnd:11503 lastrcv:2 lastack:2 pacing_rate 54748928bps delivery_rate 2966720bps delivered:9 app_limited busy:26ms rcv_rtt:4.801 rcv_space:187009 rcv_ssthresh:1359123 minrtt:3.937 rcv_ooopack:12 snd_wnd:65024
ESTAB             0                   0                            194.5.78.216:42468                              35.55.17.38:443                users:(("stunnel4",pid=345112,fd=13)) timer:(on,073ms,0)
         ts sack cubic wscale:7,7 rto:240 rtt:39.962/2.563 ato:50 mss:1448 pmtu:1500 rcvmss:1448 advmss:1448 cwnd:101 ssthresh:71 bytes_sent:11648642 bytes_retrans:0 bytes_acked:11271781 bytes_received:8667 segs_out:8490 segs_in:2196 data_segs_out:8482 data_segs_in:20 send 29277414bps lastsnd:14 lastrcv:1212 lastack:9 pacing_rate 35132456bps delivery_rate 26294072bps delivered:8221 busy:11429ms rwnd_limited:661ms(5.8%) unacked:25 retrans:0/0 rcv_space:14480 rcv_ssthresh:31832 minrtt:37.973 snd_wnd:1775488 tcp-ulp-tls rxconf: none txconf: none`;

    const monitor = new RtmpGrouping({
      commandExecutor: () => ({
        success: true,
        stdout: currentOutput,
        stderr: "",
      }),
    });

    await monitor.collectOnce();
    let events = monitor.getEventsSince();
    expect(events).toHaveLength(2);

    // Now empty output
    currentOutput = "";
    await monitor.collectOnce();

    events = monitor.getEventsSince(2);
    expect(events).toHaveLength(2);

    const types = events.map((e) => e.type);
    expect(types).toContain("target_disconnected");
    expect(types).toContain("stream_end");
  });
});

describe("RtmpGrouping forward reconnect without forward map", () => {
  const infoLine = (bytesSent: number) =>
    `         ts sack cubic wscale:7,9 rto:212 rtt:11.281/4.176 ato:40 mss:1448 pmtu:1500 rcvmss:1448 advmss:1448 cwnd:659 bytes_sent:${bytesSent} bytes_acked:45781617 bytes_received:4246 segs_out:35332 segs_in:4594 data_segs_out:35322 data_segs_in:155 send 676700293bps lastsnd:8 lastrcv:390 lastack:9 pacing_rate 1353400584bps delivery_rate 324658616bps delivered:35322 app_limited busy:39174ms unacked:1 rcv_space:14480 rcv_ssthresh:66417 minrtt:8.636 snd_wnd:1000064`;

  const forwardSs = (local: string, peer: string, bytesSent: number) =>
    `State             Recv-Q           Send-Q                             Local Address:Port                                  Peer Address:Port           Process
ESTAB             0                256                                 ${local}                                 ${peer}            users:(("mediamtx",pid=242385,fd=13)) timer:(on,204ms,0)
${infoLine(bytesSent)}
`;

  const buildMonitor = (now: () => number, getOutput: () => string, getMap: () => Map<string, string>) =>
    new RtmpGrouping({
      now,
      commandExecutor: () => ({ success: true, stdout: getOutput(), stderr: "" }),
      forwardMapProvider: getMap,
      rtmpTargetResolver: { resolveTarget: async () => "VK" as const },
    });

  test("matches a forward peer rendered as IPv4-mapped IPv6 via the plain map entry", async () => {
    const now = 1_000_000;
    const monitor = buildMonitor(
      () => now,
      () => forwardSs("85.92.111.45:36714", "[::ffff:185.226.53.77]:1935", 45781628),
      () => new Map([["185.226.53.77:1935", "vk"]]),
    );

    const snapshot = await monitor.collectOnce();

    expect(snapshot.streams).toHaveLength(1);
    expect(snapshot.streams[0]?.id).toBe("vk");
    expect(snapshot.data[0]?.stream_id).toBe("vk");
  });

  test("re-associates a reconnected forward by retired peer when the map stays empty", async () => {
    let now = 1_000_000;
    let currentOutput = forwardSs("85.92.111.45:36714", "185.226.53.77:1935", 45781628);
    let currentMap = new Map([["185.226.53.77:1935", "vk"]]);
    const monitor = buildMonitor(
      () => now,
      () => currentOutput,
      () => currentMap,
    );

    const snap1 = await monitor.collectOnce();
    expect(snap1.streams).toHaveLength(1);
    const startedAt = snap1.streams[0]!.startedAt;

    now += 5_000;
    currentOutput = "";
    currentMap = new Map();
    const snap2 = await monitor.collectOnce();
    expect(snap2.streams).toEqual([]);

    now += 20_000;
    currentOutput = forwardSs("85.92.111.45:36715", "185.226.53.77:1935", 100000);
    const snap3 = await monitor.collectOnce();

    expect(snap3.streams).toHaveLength(1);
    expect(snap3.streams[0]?.id).toBe("vk");
    expect(snap3.streams[0]?.startedAt).toBe(startedAt);
    expect(snap3.streams[0]?.outbound).toHaveLength(1);
  });

  test("restores the original startedAt when the map re-correlates after a gap", async () => {
    let now = 1_000_000;
    let currentOutput = forwardSs("85.92.111.45:36714", "185.226.53.77:1935", 45781628);
    let currentMap = new Map([["185.226.53.77:1935", "vk"]]);
    const monitor = buildMonitor(
      () => now,
      () => currentOutput,
      () => currentMap,
    );

    const snap1 = await monitor.collectOnce();
    const startedAt = snap1.streams[0]!.startedAt;

    now += 5_000;
    currentOutput = "";
    currentMap = new Map();
    await monitor.collectOnce();

    now += 20_000;
    currentOutput = forwardSs("85.92.111.45:36715", "185.226.53.77:1935", 100000);
    currentMap = new Map([["185.226.53.77:1935", "vk"]]);
    const snap3 = await monitor.collectOnce();

    expect(snap3.streams).toHaveLength(1);
    expect(snap3.streams[0]?.startedAt).toBe(startedAt);
  });

  test("keeps the orphan when the retired entry expired", async () => {
    let now = 1_000_000;
    let currentOutput = forwardSs("85.92.111.45:36714", "185.226.53.77:1935", 45781628);
    let currentMap = new Map([["185.226.53.77:1935", "vk"]]);
    const monitor = buildMonitor(
      () => now,
      () => currentOutput,
      () => currentMap,
    );

    await monitor.collectOnce();

    now += 5_000;
    currentOutput = "";
    currentMap = new Map();
    await monitor.collectOnce();

    now += 61_000;
    currentOutput = forwardSs("85.92.111.45:36715", "185.226.53.77:1935", 100000);
    const snap3 = await monitor.collectOnce();

    expect(snap3.streams).toEqual([]);
    expect(snap3.data).toHaveLength(1);
    expect(snap3.data[0]?.stream_id).toBeUndefined();
  });

  test("keeps the orphan when the peer belongs to another platform", async () => {
    let now = 1_000_000;
    let currentOutput = forwardSs("85.92.111.45:36714", "185.226.53.77:1935", 45781628);
    let currentMap = new Map([["185.226.53.77:1935", "vk"]]);
    const monitor = buildMonitor(
      () => now,
      () => currentOutput,
      () => currentMap,
    );

    await monitor.collectOnce();

    now += 5_000;
    currentOutput = "";
    currentMap = new Map();
    await monitor.collectOnce();

    now += 20_000;
    currentOutput = forwardSs("85.92.111.45:36715", "203.0.113.50:1935", 100000);
    const snap3 = await monitor.collectOnce();

    expect(snap3.streams).toEqual([]);
    expect(snap3.data[0]?.stream_id).toBeUndefined();
  });

  test("keeps the orphan when several streams are known (no cross-stream guess)", async () => {
    let now = 1_000_000;
    const peerA = "185.226.53.77:1935";
    const peerB = "203.0.113.50:1935";
    let currentOutput = forwardSs("85.92.111.45:36714", peerA, 45781628) + forwardSs("85.92.111.45:36716", peerB, 1000);
    let currentMap = new Map([
      [peerA, "vk"],
      [peerB, "live"],
    ]);
    const monitor = buildMonitor(
      () => now,
      () => currentOutput,
      () => currentMap,
    );

    const snap1 = await monitor.collectOnce();
    expect(snap1.streams.map((s) => s.id).sort()).toEqual(["live", "vk"]);

    now += 5_000;
    currentOutput = "";
    currentMap = new Map();
    await monitor.collectOnce();

    // Two retired streams: a returning socket on peerA could be either path's,
    // so it must not rejoin vk by peer match alone.
    now += 20_000;
    currentOutput = forwardSs("85.92.111.45:36715", peerA, 200000);
    const snap3 = await monitor.collectOnce();

    expect(snap3.streams).toEqual([]);
    expect(snap3.data[0]?.stream_id).toBeUndefined();
  });
});
