import type {
  ApiForwardDest,
  ApiPath,
  ApiSrtConn,
  MediamtxMockTick,
} from "../src/monitor/collectors/mediamtx-collector";

export const pathTest: ApiPath = {
  name: "test",
  available: true,
  availableTime: "2026-09-06T07:59:32.4044976+03:00",
  readyTime: "2026-09-06T07:59:32.4044976+03:00",
  tracks2: [
    {
      codec: "H264",
      codecProps: {
        width: 1920,
        height: 1080,
        profile: "Main",
        level: "4",
      },
    },
    {
      codec: "MPEG-4 Audio",
      codecProps: {
        sampleRate: 48000,
        channelCount: 1,
      },
    },
  ],
  readerCount: 0,
  readers: [],
  forwardDestCount: 1,
};

export const forwardTest: ApiForwardDest = {
  id: "5935aa57-d38d-4ac9-8df4-c534f0a9a72d",
  state: "forwarding",
  type: "rtmp",
  protocol: "rtmp",
  typeSpecific: {
    remoteAddr: "45.136.22.81:1935",
  },
};

export const forwardVk: ApiForwardDest = {
  ...forwardTest,
  typeSpecific: {
    remoteAddr: "185.226.53.77:1935",
  },
};

const irlPublishBase: ApiSrtConn = {
  id: "4c24014f-64e9-4b58-a10f-4363ffc4342b",
  path: "irl",
  remoteAddr: "109.63.168.164:62573",
  state: "publish",
  packetsSent: 0,
  packetsReceived: 1366,
  packetsRetrans: 0,
  packetsReceivedRetrans: 2,
  packetsSendDrop: 0,
  packetsReceivedDrop: 1,
  bytesSent: 0,
  bytesReceived: 1885080,
  packetsFlowWindow: 25600,
  packetsFlightSize: 0,
  msRTT: 7.572421770329825,
  mbpsSendRate: 0,
  mbpsReceiveRate: 0.5666292831176653,
  mbpsLinkCapacity: 828.6848606634227,
  bytesSendBuf: 0,
  msSendBuf: 0,
  msSendTsbPdDelay: 3000,
  bytesReceiveBuf: 221088,
  msReceiveBuf: 3009,
  msReceiveTsbPdDelay: 3000,
  packetsSendLossRate: 0,
  packetsReceivedLossRate: 3.508771929824561,
};

const irlReadBase: ApiSrtConn = {
  id: "59020314-3aa6-4938-9e8f-fa6b09164816",
  path: "irl",
  remoteAddr: "109.63.168.164:60484",
  state: "read",
  packetsSent: 1344,
  packetsReceived: 0,
  packetsRetrans: 0,
  packetsReceivedRetrans: 0,
  packetsSendDrop: 0,
  packetsReceivedDrop: 0,
  bytesSent: 1091064,
  bytesReceived: 0,
  packetsFlowWindow: 25600,
  packetsFlightSize: 2,
  msRTT: 5.860056905278974,
  mbpsSendRate: 0.37005578228796776,
  mbpsReceiveRate: 0,
  mbpsLinkCapacity: 0.2332763671875,
  bytesSendBuf: 1316,
  msSendBuf: 0,
  msSendTsbPdDelay: 120,
  bytesReceiveBuf: 0,
  msReceiveBuf: 0,
  msReceiveTsbPdDelay: 120,
  packetsSendLossRate: 0,
  packetsReceivedLossRate: 0,
};

export const srtTick1: MediamtxMockTick = {
  srtConns: [irlPublishBase, irlReadBase],
};

export const srtTick2: MediamtxMockTick = {
  srtConns: [
    {
      ...irlPublishBase,
      packetsReceived: 3642,
      packetsReceivedRetrans: 2,
      packetsReceivedDrop: 1,
      bytesReceived: 5025960,
      msRTT: 7.43704145387736,
      mbpsReceiveRate: 0.526866346302599,
      mbpsLinkCapacity: 2572.9744885615623,
      bytesReceiveBuf: 213192,
      msReceiveBuf: 0,
      packetsReceivedLossRate: 0,
    },
    {
      ...irlReadBase,
      packetsSent: 4518,
      bytesSent: 3374608,
      msRTT: 4.779504244677538,
      mbpsSendRate: 0.3805931024449481,
      mbpsLinkCapacity: 0.177734375,
      bytesSendBuf: 1504,
    },
  ],
};

export const srtTick3: MediamtxMockTick = {
  srtConns: [
    {
      ...irlPublishBase,
      packetsReceived: 5538,
      packetsReceivedRetrans: 6,
      packetsReceivedDrop: 2,
      bytesReceived: 7642440,
      msRTT: 7.545880935123125,
      mbpsReceiveRate: 0.5865115930538366,
      mbpsLinkCapacity: 72.13029316964496,
      bytesReceiveBuf: 218456,
      msReceiveBuf: 3011,
      packetsReceivedLossRate: 0,
    },
    {
      ...irlReadBase,
      packetsSent: 7178,
      packetsRetrans: 2,
      bytesSent: 5272756,
      msRTT: 4.682698564519622,
      mbpsSendRate: 0.3550308791464068,
      mbpsLinkCapacity: 0.177734375,
      bytesSendBuf: 1128,
    },
  ],
};

export const srtNullTick: MediamtxMockTick = {
  paths: [],
  srtConns: [],
  rtmpConns: [],
  forwards: {},
  srtlaPaths: [],
};

const srtlaTestConn: ApiSrtConn = {
  id: "33706734-a2b0-490c-85a9-22c727e29a25",
  path: "test",
  remoteAddr: "127.0.0.1:50699",
  state: "publish",
  packetsSent: 0,
  packetsReceived: 444848,
  packetsRetrans: 0,
  packetsReceivedRetrans: 0,
  packetsSendDrop: 0,
  packetsReceivedDrop: 0,
  bytesSent: 0,
  bytesReceived: 500723592,
  packetsFlowWindow: 25600,
  packetsFlightSize: 0,
  msRTT: 4.217762407127708,
  mbpsSendRate: 0,
  mbpsReceiveRate: 4.917892607131807,
  mbpsLinkCapacity: 10.69692541823041,
  bytesSendBuf: 0,
  msSendBuf: 0,
  msSendTsbPdDelay: 2000,
  bytesReceiveBuf: 1335928,
  msReceiveBuf: 1997,
  msReceiveTsbPdDelay: 2000,
  packetsSendLossRate: 0,
  packetsReceivedLossRate: 0,
};

export const combinedTick1: MediamtxMockTick = {
  paths: [pathTest],
  srtConns: [srtlaTestConn],
  rtmpConns: [],
  forwards: { test: [forwardTest] },
  srtlaPaths: ["test"],
};

export const combinedTick2: MediamtxMockTick = {
  paths: [pathTest],
  srtConns: [
    {
      ...srtlaTestConn,
      packetsReceived: 465100,
      bytesReceived: 523400000,
      mbpsReceiveRate: 5.12,
      msRTT: 4.35,
    },
  ],
  rtmpConns: [],
  forwards: { test: [forwardTest] },
  srtlaPaths: ["test"],
};

export const combinedTick3: MediamtxMockTick = {
  paths: [pathTest],
  srtConns: [
    {
      ...srtlaTestConn,
      packetsReceived: 486200,
      bytesReceived: 547100000,
      mbpsReceiveRate: 4.98,
      msRTT: 4.18,
    },
  ],
  rtmpConns: [],
  forwards: { test: [forwardTest] },
  srtlaPaths: ["test"],
};

export const combinedNullTick: MediamtxMockTick = {
  paths: [{ ...pathTest, available: false, availableTime: null, readyTime: null, tracks2: [] }],
  srtConns: [],
  rtmpConns: [],
  forwards: { test: [{ ...forwardTest, state: "idle", typeSpecific: null }] },
  srtlaPaths: [],
};

export const vkDemoTicks: MediamtxMockTick[] = [combinedTick1, combinedTick2, combinedTick3].map((tick) => ({
  ...tick,
  forwards: { test: [forwardVk] },
}));
