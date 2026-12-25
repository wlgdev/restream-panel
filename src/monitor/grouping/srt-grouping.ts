import type { StreamBandwidthLog } from "../bandwidth-log";
import { MediamtxCollector, type MediamtxMockTick, type SrtMetrics } from "../collectors/mediamtx-collector";
import type { StreamEventLog } from "../event-log";
import type { LogicalStream } from "../types";

export interface SrtSnapshot {
  success: boolean;
  data: SrtMetrics[];
  streams: LogicalStream[];
  timestamp: string;
  error?: string;
}

interface ActiveSrtStreamState {
  startedAt: number;
}

interface SrtGroupingOptions {
  fetcher?: (url: string) => Promise<Response>;
  controlBase?: string;
  metricsBase?: string;
  now?: () => number;
  useMockData?: boolean;
  mockTicks?: MediamtxMockTick[];
  eventLog?: StreamEventLog;
  streamBandwidthLog?: StreamBandwidthLog;
}

export class SrtGrouping {
  private lastSnapshot: SrtSnapshot = {
    success: true,
    data: [],
    streams: [],
    timestamp: new Date(0).toISOString(),
  };

  private readonly activeStreams = new Map<string, ActiveSrtStreamState>();
  private readonly lastKnownConnections = new Map<string, { target: string; peerIp: string | null }>();

  private lastForwardMap = new Map<string, string>();
  private lastPublishMap = new Map<string, string>();

  private readonly collector: MediamtxCollector;
  private readonly now: () => number;
  private readonly eventLog?: StreamEventLog;
  private readonly streamBandwidthLog?: StreamBandwidthLog;

  public constructor(options: SrtGroupingOptions = {}) {
    this.collector = new MediamtxCollector({
      fetcher: options.fetcher,
      controlBase: options.controlBase,
      metricsBase: options.metricsBase,
      now: options.now,
      useMockData: options.useMockData,
      mockTicks: options.mockTicks,
    });
    this.now = options.now ?? Date.now;
    this.eventLog = options.eventLog;
    this.streamBandwidthLog = options.streamBandwidthLog;
  }

  public parseSrtlaPaths(output: string): Set<string> {
    return this.collector.parseSrtlaPaths(output);
  }

  public getForwardMap(): Map<string, string> {
    return this.lastForwardMap;
  }

  public getPublishMap(): Map<string, string> {
    return this.lastPublishMap;
  }

  public async collectOnce(): Promise<SrtSnapshot> {
    const result = await this.collector.collect();
    const timestamp = new Date().toISOString();

    if (!result.success) {
      this.lastSnapshot = {
        success: false,
        data: [],
        streams: [],
        timestamp,
        error: result.error,
      };
      return this.lastSnapshot;
    }

    this.lastForwardMap = result.forwardMap;
    this.lastPublishMap = result.publishMap;
    this.syncActiveStreams(result.metrics);
    const streams = this.buildLogicalStreams(result.metrics);
    this.streamBandwidthLog?.recordStreams(streams, Math.floor(this.now() / 1000));

    this.lastSnapshot = {
      success: true,
      data: result.metrics,
      streams,
      timestamp,
    };
    return this.lastSnapshot;
  }

  public getSnapshot(): SrtSnapshot {
    return this.lastSnapshot;
  }

  public getTracks(path: string) {
    return this.collector.getTracks(path);
  }

  public getReaders(path: string) {
    return this.collector.getReaders(path);
  }

  private syncActiveStreams(metrics: SrtMetrics[]): void {
    const now = this.now();
    const currentStreamIds = new Set<string>();

    for (const metric of metrics) {
      if (!metric.stream_id) continue;
      currentStreamIds.add(metric.stream_id);

      const mtxStartedAt = this.collector.getStartedAt(metric.stream_id);
      const known = this.activeStreams.get(metric.stream_id);
      if (!known) {
        this.activeStreams.set(metric.stream_id, { startedAt: mtxStartedAt ?? now });
        if (this.eventLog) {
          this.eventLog.push({
            timestamp: new Date(now).toISOString(),
            type: metric.target === "INBOUND" ? "stream_start" : "target_connected",
            protocol: "SRT",
            streamId: metric.stream_id,
            target: metric.target,
            peerIp: metric.peer_ip,
          });
        }
      } else if (mtxStartedAt !== null) {
        known.startedAt = mtxStartedAt;
      }
      this.lastKnownConnections.set(metric.stream_id, {
        target: metric.target,
        peerIp: metric.peer_ip,
      });
    }

    for (const [streamId] of this.activeStreams) {
      if (!currentStreamIds.has(streamId)) {
        this.activeStreams.delete(streamId);
        const lastKnown = this.lastKnownConnections.get(streamId);
        if (this.eventLog && lastKnown) {
          this.eventLog.push({
            timestamp: new Date(now).toISOString(),
            type: lastKnown.target === "INBOUND" ? "stream_end" : "target_disconnected",
            protocol: "SRT",
            streamId,
            target: lastKnown.target,
            peerIp: lastKnown.peerIp,
          });
        }
        this.lastKnownConnections.delete(streamId);
      }
    }
  }

  private buildLogicalStreams(metrics: SrtMetrics[]): LogicalStream[] {
    const streamMap = new Map<string, LogicalStream>();

    for (const metric of metrics) {
      if (!metric.stream_id) continue;

      if (!streamMap.has(metric.stream_id)) {
        const state = this.activeStreams.get(metric.stream_id);
        streamMap.set(metric.stream_id, {
          id: metric.stream_id,
          startedAt: state?.startedAt ?? this.now(),
          inbound: null,
          outbound: [],
          tracks: this.collector.getTracks(metric.stream_id) ?? undefined,
          readers: this.collector.getReaders(metric.stream_id),
        });
      }

      const stream = streamMap.get(metric.stream_id)!;
      if (metric.target === "INBOUND") {
        stream.inbound = metric;
      } else {
        stream.outbound.push(metric);
      }
    }

    return [...streamMap.values()];
  }
}
