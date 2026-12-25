import type { Track } from "../../core/types";
import { isLoopbackRemote } from "../net-addr";

export interface SrtMetrics {
  protocol: "SRT" | "SRTLA";
  target: "INBOUND" | "OUTBOUND";
  stream_id?: string;
  peer_ip: string | null;
  mode: "publish" | "read" | string;

  rtt: number;
  rtt_jitter: number;

  tx_bps: number;
  rx_bps: number;
  link_capacity_bps: number;

  bytes_sent: number;
  bytes_received: number;

  drop_percent: number;

  recv_q: number;
  send_q: number;
  recv_buffer_ms: number;
  send_buffer_ms: number;
  tsbpd_delay_ms: number;

  retrans_total: number;
  flight_size: number;
  flow_window: number;

  health: number;
  is_first_tick: boolean;
}

export interface ApiSrtConn {
  id: string;
  path: string;
  remoteAddr?: string;
  state: string;
  msRTT?: number;
  mbpsLinkCapacity?: number;
  mbpsSendRate?: number;
  mbpsReceiveRate?: number;
  bytesSent?: number;
  bytesReceived?: number;
  bytesSendBuf?: number;
  bytesReceiveBuf?: number;
  msSendBuf?: number;
  msReceiveBuf?: number;
  msSendTsbPdDelay?: number;
  msReceiveTsbPdDelay?: number;
  packetsFlightSize?: number;
  packetsFlowWindow?: number;
  packetsRetrans?: number;
  packetsReceivedRetrans?: number;
  packetsReceivedLossRate?: number;
  packetsSendLossRate?: number;
  packetsReceived?: number;
  packetsSent?: number;
  packetsReceivedDrop?: number;
  packetsSendDrop?: number;
}

export interface ApiRtmpConn {
  id: string;
  path: string;
  remoteAddr?: string;
  state: string;
}

export interface ApiPath {
  name: string;
  available?: boolean;
  availableTime?: string | null;
  readyTime?: string | null;
  source?: { type: string; id?: string } | null;
  tracks2?: Array<{ codec: string; codecProps?: Track["codecProps"] }>;
  readerCount?: number;
  readers?: unknown[];
  forwardDestCount?: number;
}

export interface ApiForwardDest {
  id: string;
  state: string;
  type?: string;
  protocol?: string;
  typeSpecific?: { remoteAddr?: string } | null;
}

export interface MediamtxMockTick {
  paths?: ApiPath[];
  srtConns?: ApiSrtConn[];
  rtmpConns?: ApiRtmpConn[];
  forwards?: Record<string, ApiForwardDest[]>;
  srtlaPaths?: string[];
  elapsedMs?: number;
}

interface ApiListResponse<T> {
  items?: T[];
}

interface SrtPreviousState {
  packets_received_drop: number;
  packets_send_drop: number;
  packets_received: number;
  packets_sent: number;
  packets_retrans: number;
  packets_received_retrans: number;
  tx_bps: number;
  rx_bps: number;
  timestamp: number;
}

interface ThroughputSample {
  bytes_sent: number;
  bytes_received: number;
  timestamp: number;
}

interface RttSample {
  rtt: number;
  timestamp: number;
}

export type MediamtxCollectResult =
  | {
      success: true;
      metrics: SrtMetrics[];
      forwardMap: Map<string, string>;
      publishMap: Map<string, string>;
    }
  | { success: false; error: string };

export interface MediamtxCollectorOptions {
  fetcher?: (url: string) => Promise<Response>;
  controlBase?: string;
  metricsBase?: string;
  now?: () => number;
  useMockData?: boolean;
  mockTicks?: MediamtxMockTick[];
}

export class MediamtxCollector {
  private static readonly RATE_WINDOW_SAMPLE_COUNT = 4;
  private static readonly RTT_WINDOW_SAMPLE_COUNT = 6;
  private static readonly LIST_PAGE_SIZE = 1000;

  private readonly states = new Map<string, SrtPreviousState>();
  private readonly throughputSamples = new Map<string, ThroughputSample[]>();
  private readonly rttSamples = new Map<string, RttSample[]>();
  private readonly pathTracks = new Map<string, Track[]>();
  private readonly pathReaders = new Map<string, number>();
  private readonly pathStartedAt = new Map<string, number>();
  private mockIndex = 0;
  private pendingMockElapsedMs: number | null = null;

  private readonly fetcher: (url: string) => Promise<Response>;
  private readonly controlBase: string;
  private readonly metricsBase: string;
  private readonly now: () => number;
  private readonly useMockData: boolean;
  private readonly mockTicks: MediamtxMockTick[];

  public constructor(options: MediamtxCollectorOptions = {}) {
    this.fetcher = options.fetcher ?? ((url) => fetch(url));
    this.controlBase = options.controlBase ?? "http://localhost:9997";
    this.metricsBase = options.metricsBase ?? "http://localhost:9998";
    this.now = options.now ?? Date.now;
    this.useMockData = options.useMockData ?? false;
    this.mockTicks = options.mockTicks ?? [];
  }

  public getTracks(path: string): Track[] | undefined {
    return this.pathTracks.get(path);
  }

  public getReaders(path: string): number | undefined {
    return this.pathReaders.get(path);
  }

  public getStartedAt(path: string): number | null {
    return this.pathStartedAt.get(path) ?? null;
  }

  public async collect(): Promise<MediamtxCollectResult> {
    try {
      const tick = await this.fetchTick();
      const activeSrtConns = tick.srtConns.filter((c) => c.id && c.path && c.state && c.state !== "idle");
      this.evictDeadConnections(activeSrtConns.map((c) => c.id));
      this.updatePathMetadata(tick.paths);

      const metrics = activeSrtConns.map((conn) => this.calculateHealth(conn, tick.srtlaPaths));
      const forwardMap = MediamtxCollector.buildForwardMap(tick.forwards);
      const publishMap = MediamtxCollector.buildPublishMap(tick.rtmpConns);

      return { success: true, metrics, forwardMap, publishMap };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to fetch MediaMTX state",
      };
    }
  }

  public parseSrtlaPaths(output: string): Set<string> {
    const paths = new Set<string>();

    for (const line of output.split("\n")) {
      const match = line.match(/^srtla_groups\{[^}]*path="([^"]+)"[^}]*\}\s+\d+/);
      if (match) {
        paths.add(match[1]!);
      }
    }

    return paths;
  }

  private async fetchTick(): Promise<{
    paths: ApiPath[];
    srtConns: ApiSrtConn[];
    rtmpConns: ApiRtmpConn[];
    forwards: Map<string, ApiForwardDest[]>;
    srtlaPaths: Set<string>;
  }> {
    if (this.useMockData && this.mockTicks.length > 0) {
      const item = this.mockTicks[this.mockIndex] ?? this.mockTicks[0]!;
      this.mockIndex = (this.mockIndex + 1) % this.mockTicks.length;
      this.pendingMockElapsedMs = item.elapsedMs ?? null;

      return {
        paths: item.paths ?? [],
        srtConns: item.srtConns ?? [],
        rtmpConns: item.rtmpConns ?? [],
        forwards: new Map(Object.entries(item.forwards ?? {})),
        srtlaPaths: new Set(item.srtlaPaths ?? []),
      };
    }

    this.pendingMockElapsedMs = null;
    const page = `itemsPerPage=${MediamtxCollector.LIST_PAGE_SIZE}`;
    const paths = await this.fetchApiList<ApiPath>(`${this.controlBase}/v3/paths/list?${page}`, false);

    const hasSrtPublisher = paths.some((p) => p.source?.type === "srtConn");
    const needSrtConns = hasSrtPublisher || paths.some((p) => (MediamtxCollector.readReaderCount(p) ?? 0) > 0);
    const needRtmpConns = paths.some((p) => p.source?.type === "rtmpConn");
    const pathsWithForwards = paths.filter(
      (p) => p.available !== false && (p.forwardDestCount === undefined || p.forwardDestCount > 0),
    );

    const [srtConns, rtmpConns, forwardEntries, srtlaPaths] = await Promise.all([
      needSrtConns
        ? this.fetchApiList<ApiSrtConn>(`${this.controlBase}/v3/srt/conns/list?${page}`, true)
        : Promise.resolve([]),
      needRtmpConns
        ? this.fetchApiList<ApiRtmpConn>(`${this.controlBase}/v3/rtmp/conns/list?${page}`, true)
        : Promise.resolve([]),
      Promise.all(
        pathsWithForwards.map(async (p): Promise<[string, ApiForwardDest[]]> => {
          const dests = await this.fetchPathForwards(p.name);
          return [p.name, dests];
        }),
      ),
      hasSrtPublisher ? this.fetchSrtlaPaths() : Promise.resolve(new Set<string>()),
    ]);

    return {
      paths,
      srtConns,
      rtmpConns,
      forwards: new Map(forwardEntries),
      srtlaPaths,
    };
  }

  private async fetchApiList<T>(url: string, allowNotFound: boolean): Promise<T[]> {
    const response = await this.fetcher(url);
    if (allowNotFound && response.status === 404) {
      return [];
    }
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    const body = (await response.json()) as ApiListResponse<T>;
    return Array.isArray(body?.items) ? body.items : [];
  }

  private async fetchPathForwards(path: string): Promise<ApiForwardDest[]> {
    try {
      const url = `${this.controlBase}/v3/paths/forward-dests/list?path=${encodeURIComponent(path)}&itemsPerPage=${MediamtxCollector.LIST_PAGE_SIZE}`;
      const response = await this.fetcher(url);
      if (!response.ok) return [];
      const body = (await response.json()) as ApiListResponse<ApiForwardDest>;
      return Array.isArray(body?.items) ? body.items : [];
    } catch {
      return [];
    }
  }

  private async fetchSrtlaPaths(): Promise<Set<string>> {
    try {
      const response = await this.fetcher(`${this.metricsBase}/metrics?type=srtla_groups`);
      if (!response.ok) return new Set();
      return this.parseSrtlaPaths(await response.text());
    } catch {
      return new Set();
    }
  }

  private updatePathMetadata(paths: ApiPath[]): void {
    this.pathTracks.clear();
    this.pathReaders.clear();
    this.pathStartedAt.clear();

    for (const item of paths) {
      if (!item?.name) continue;

      const tracks: Track[] = [];
      for (const raw of item.tracks2 ?? []) {
        if (!raw || !raw.codec) continue;
        tracks.push({ codec: raw.codec, codecProps: raw.codecProps });
      }
      this.pathTracks.set(item.name, tracks);

      const readers = MediamtxCollector.readReaderCount(item);
      if (readers !== undefined) {
        this.pathReaders.set(item.name, readers);
      }

      const startedAt = MediamtxCollector.parseTime(item.availableTime ?? item.readyTime);
      if (startedAt !== null) {
        this.pathStartedAt.set(item.name, startedAt);
      }
    }
  }

  private static readReaderCount(item: ApiPath): number | undefined {
    if (typeof item.readerCount === "number") return item.readerCount;
    if (Array.isArray(item.readers)) return item.readers.length;
    return undefined;
  }

  private static parseTime(value: unknown): number | null {
    if (typeof value !== "string" || !value) return null;
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }

  private static buildForwardMap(forwards: Map<string, ApiForwardDest[]>): Map<string, string> {
    const map = new Map<string, string>();
    const ambiguous = new Set<string>();

    for (const [path, dests] of forwards) {
      for (const dest of dests) {
        if (dest.state === "idle") continue;
        const addr = dest.typeSpecific?.remoteAddr;
        if (typeof addr !== "string" || !addr) continue;

        const owner = map.get(addr);
        if (owner === undefined && !ambiguous.has(addr)) {
          map.set(addr, path);
        } else if (owner !== path) {
          map.delete(addr);
          ambiguous.add(addr);
        }
      }
    }

    return map;
  }

  private static buildPublishMap(conns: ApiRtmpConn[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const conn of conns) {
      if (conn.state === "publish" && conn.path && conn.remoteAddr && !isLoopbackRemote(conn.remoteAddr)) {
        map.set(conn.remoteAddr, conn.path);
      }
    }
    return map;
  }

  private evictDeadConnections(liveIds: string[]): void {
    const live = new Set(liveIds);
    for (const cache of [this.states, this.throughputSamples, this.rttSamples]) {
      for (const id of cache.keys()) {
        if (!live.has(id)) cache.delete(id);
      }
    }
  }

  private calculateHealth(conn: ApiSrtConn, srtlaPaths: Set<string>): SrtMetrics {
    const stateKey = conn.id;
    const prevState = this.states.get(conn.id);
    const wallClockNow = this.now();
    const sampleTimestamp =
      prevState && this.pendingMockElapsedMs !== null ? prevState.timestamp + this.pendingMockElapsedMs : wallClockNow;

    const rtt = conn.msRTT || 0;
    const link_capacity_bps = Math.max(0, Math.round((conn.mbpsLinkCapacity || 0) * 1_000_000));
    const bytes_sent = conn.bytesSent || 0;
    const bytes_received = conn.bytesReceived || 0;
    const send_q = conn.bytesSendBuf || 0;
    const recv_q = conn.bytesReceiveBuf || 0;
    const send_buffer_ms = conn.msSendBuf || 0;
    const recv_buffer_ms = conn.msReceiveBuf || 0;
    const tsbpdDelayMs = Math.max(conn.msSendTsbPdDelay || 0, conn.msReceiveTsbPdDelay || 0);
    const flight_size = conn.packetsFlightSize || 0;
    const flow_window = conn.packetsFlowWindow || 0;
    const packets_retrans = conn.packetsRetrans || 0;
    const packets_received_retrans = conn.packetsReceivedRetrans || 0;
    const retrans_total = packets_retrans + packets_received_retrans;
    const isPublish = conn.state === "publish";
    const drop_percent = Number(
      (isPublish ? conn.packetsReceivedLossRate || 0 : conn.packetsSendLossRate || 0).toFixed(2),
    );

    let health = 100;
    const isFirstTick = !prevState;

    const currentPackets = isPublish ? conn.packetsReceived || 0 : conn.packetsSent || 0;
    const currentDrops = isPublish ? conn.packetsReceivedDrop || 0 : conn.packetsSendDrop || 0;
    const currentRetrans = isPublish ? packets_received_retrans : packets_retrans;

    const previousSamples = this.throughputSamples.get(stateKey) ?? [];
    const lastSample = previousSamples[previousSamples.length - 1];
    const countersReset =
      !!lastSample && (bytes_sent < lastSample.bytes_sent || bytes_received < lastSample.bytes_received);

    const nextSamples = countersReset
      ? [{ bytes_sent, bytes_received, timestamp: sampleTimestamp }]
      : [...previousSamples, { bytes_sent, bytes_received, timestamp: sampleTimestamp }].slice(
          -MediamtxCollector.RATE_WINDOW_SAMPLE_COUNT,
        );

    this.throughputSamples.set(stateKey, nextSamples);

    const tx_bps = Math.max(0, Math.round((conn.mbpsSendRate || 0) * 1_000_000));
    const rx_bps = Math.max(0, Math.round((conn.mbpsReceiveRate || 0) * 1_000_000));

    const previousRttSamples = this.rttSamples.get(stateKey) ?? [];
    const nextRttSamples = [...previousRttSamples, { rtt, timestamp: sampleTimestamp }].slice(
      -MediamtxCollector.RTT_WINDOW_SAMPLE_COUNT,
    );
    this.rttSamples.set(stateKey, nextRttSamples);

    const rtt_jitter = MediamtxCollector.calculateRttJitter(nextRttSamples);

    if (prevState) {
      const packetDelta = Math.max(
        0,
        currentPackets - (isPublish ? prevState.packets_received : prevState.packets_sent),
      );
      const dropDelta = Math.max(
        0,
        currentDrops - (isPublish ? prevState.packets_received_drop : prevState.packets_send_drop),
      );
      const retransDelta = Math.max(
        0,
        currentRetrans - (isPublish ? prevState.packets_received_retrans : prevState.packets_retrans),
      );

      const dropRatePenalty = packetDelta > 0 ? Math.min(10, (dropDelta / packetDelta) * 150) : 0;
      const lossRatePenalty = Math.min(10, drop_percent * 0.5);
      const retransPenalty = packetDelta > 0 ? Math.min(15, (retransDelta / packetDelta) * 200) : 0;
      const rttPenalty = Math.min(10, Math.max(0, (rtt - 150) / 30));
      const rttJitterPenalty = Math.min(25, Math.max(0, (rtt_jitter - 20) / 4));
      const queueDelayMs = isPublish ? Math.max(0, recv_buffer_ms - tsbpdDelayMs) : send_buffer_ms;
      const bufferPenalty = Math.min(20, Math.max(0, queueDelayMs - 150) / 40);
      const queueBytesPenalty = isPublish ? 0 : Math.min(8, Math.max(0, send_q - 256_000) / 128_000);
      const flightPenalty =
        !isPublish && flow_window > 0 ? Math.min(8, Math.max(0, (flight_size / flow_window - 0.85) * 35)) : 0;

      health -=
        dropRatePenalty +
        lossRatePenalty +
        retransPenalty +
        rttPenalty +
        rttJitterPenalty +
        bufferPenalty +
        queueBytesPenalty +
        flightPenalty;
    } else {
      const firstTickBufferPenalty = isPublish
        ? Math.min(4, Math.max(0, recv_buffer_ms - tsbpdDelayMs - 250) / 150)
        : Math.min(4, Math.max(0, send_buffer_ms - 250) / 80);
      health -= firstTickBufferPenalty;
    }

    health = Math.max(0, Math.min(100, Math.round(health)));

    this.states.set(conn.id, {
      packets_received_drop: conn.packetsReceivedDrop || 0,
      packets_send_drop: conn.packetsSendDrop || 0,
      packets_received: conn.packetsReceived || 0,
      packets_sent: conn.packetsSent || 0,
      packets_retrans,
      packets_received_retrans,
      tx_bps,
      rx_bps,
      timestamp: sampleTimestamp,
    });

    const isSrtla = isPublish && srtlaPaths.has(conn.path);

    return {
      protocol: isSrtla ? "SRTLA" : "SRT",
      target: isPublish ? "INBOUND" : "OUTBOUND",
      stream_id: conn.path,
      peer_ip: conn.remoteAddr ? conn.remoteAddr : null,
      mode: conn.state,
      rtt,
      rtt_jitter,
      tx_bps,
      rx_bps,
      link_capacity_bps,
      bytes_sent,
      bytes_received,
      drop_percent,
      recv_q,
      send_q,
      recv_buffer_ms,
      send_buffer_ms,
      tsbpd_delay_ms: tsbpdDelayMs,
      retrans_total,
      flight_size,
      flow_window,
      health,
      is_first_tick: isFirstTick,
    };
  }

  private static calculateRttJitter(samples: RttSample[]): number {
    if (samples.length < 2) {
      return 0;
    }

    let totalDelta = 0;

    for (let index = 1; index < samples.length; index += 1) {
      totalDelta += Math.abs(samples[index]!.rtt - samples[index - 1]!.rtt);
    }

    return Number((totalDelta / (samples.length - 1)).toFixed(1));
  }
}
