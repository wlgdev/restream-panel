import { join } from "path";

import { forwardGetTest, metrics1, metrics2, metrics3, pathGetTest } from "../mocks/srt";
import { test_vk } from "../mocks/ss";
import { type ApiServerOptions, createApiServer } from "./api";
import { loadConfig } from "./config";
import { StreamBandwidthLog } from "./monitor/bandwidth-log";
import { StreamEventLog } from "./monitor/event-log";
import { RtmpGrouping } from "./monitor/grouping/rtmp-grouping";
import { SrtGrouping } from "./monitor/grouping/srt-grouping";
import { MonitorManager } from "./monitor/monitor-manager";

const config = loadConfig();
// Mock fixtures (no ss/mediamtx needed) are opt-in via `bun run dev:mock` / `start:mock`.
// A plain `bun run src/main.ts` always talks to the real local mediamtx — including on Windows.
const useMockData = process.env.MOCK === "1";

const sharedEventLog = new StreamEventLog();
const sharedBandwidthLog = new StreamBandwidthLog();

const srtGrouping = new SrtGrouping({
  useMockData,
  mockOutputs: [metrics1, metrics2, metrics3],
  eventLog: sharedEventLog,
  streamBandwidthLog: sharedBandwidthLog,
  // Forward id is the one mediamtx reports in /metrics; mockForwards is keyed "path:id".
  // The ss fixture dials 185.226.53.77:1935 (VK) while the verbatim snapshot forward peer
  // is 45.136.22.81 — remapped so the mock demo keeps a merged stream, like production
  // where both sides come from the same server.
  pathInfo: useMockData
    ? {
        mockPaths: { test: pathGetTest },
        mockForwards: {
          "test:5935aa57-d38d-4ac9-8df4-c534f0a9a72d": forwardGetTest.replace(
            "45.136.22.81:1935",
            "185.226.53.77:1935",
          ),
        },
      }
    : undefined,
});
const rtmpGrouping = new RtmpGrouping({
  useMockData,
  mockOutputs: [test_vk],
  forwardMapProvider: () => srtGrouping.getForwardMap(),
  publishMapProvider: () => srtGrouping.getPublishMap(),
  eventLog: sharedEventLog,
  streamBandwidthLog: sharedBandwidthLog,
  tracks: srtGrouping,
});

const manager = new MonitorManager({
  rtmpGrouping,
  srtGrouping,
  eventLog: sharedEventLog,
  streamBandwidthLog: sharedBandwidthLog,
});
manager.startBackgroundPolling();

// Check for TLS certificate and key in the application directory
// Using process.cwd() as primary search location
const certDir = process.cwd();
const keyPath = join(certDir, "key.pem");
const certPath = join(certDir, "cert.pem");

let serveOptions: ApiServerOptions = {};
let protocol = "http";

try {
  const keyExists = await Bun.file(keyPath).exists();
  const certExists = await Bun.file(certPath).exists();

  if (keyExists && certExists) {
    serveOptions = {
      tls: {
        key: Bun.file(keyPath),
        cert: Bun.file(certPath),
      },
    };
    protocol = "https";
  }
} catch (err) {
  console.warn("Error checking for SSL certificates:", err);
}

function isAddressInUseError(err: unknown): boolean {
  if (typeof err === "object" && err !== null && "code" in err && err.code === "EADDRINUSE") {
    return true;
  }
  return String(err).includes("EADDRINUSE");
}

// Bun.serve binds synchronously and throws on EADDRINUSE.
let server: ReturnType<typeof createApiServer>;
try {
  server = createApiServer(config, manager, serveOptions);
} catch (err: unknown) {
  if (isAddressInUseError(err)) {
    console.error(`\n❌ Error: Port ${config.port} is already in use!`);
    console.error(`   Please stop the other instance of Restream Panel (or check for 'bun' processes).`);
    console.error(`   Alternatively, use '--port=XXXX' to specify a different port.\n`);
    process.exit(1);
  }
  throw err;
}

console.log("Starting Restream Panel...");
console.log(`Version: ${typeof VERSION === "undefined" ? "dev" : VERSION}`);
console.log(`Port: ${config.port}`);
console.log(`IP: ${config.ip}`);

if (protocol === "https") {
  console.log(`🔒 SSL Enabled using:`);
  console.log(`   Key: ${keyPath}`);
  console.log(`   Cert: ${certPath}`);
}

console.log(`\n🚀 Restream Panel is running at ${protocol}://${config.ip}:${config.port}`);
if (config.ip !== "localhost") {
  console.log(`   (Also accessible via ${protocol}://localhost:${config.port})`);
}

console.log("\nDefault credentials: admin / restream");
console.log("Press Ctrl+C to stop the server");

// Global error handler for the process to catch binding errors if app.listen is async
process.on("uncaughtException", (err) => {
  if (isAddressInUseError(err)) {
    console.error(`\n❌ Error: Port ${config.port} is already in use!`);
    console.error(`   Please stop the other instance of Restream Panel (or check for 'bun' processes).`);
    console.error(`   Alternatively, use '--port=XXXX' to specify a different port.\n`);
    process.exit(1);
  }
  console.error("Uncaught exception:", err);
  process.exit(1);
});

// Handle unhandled promise rejections too
process.on("unhandledRejection", (err) => {
  if (isAddressInUseError(err)) {
    console.error(`\n❌ Error: Port ${config.port} is already in use!`);
    console.error(`   Please stop the other instance of Restream Panel.`);
    process.exit(1);
  }
  console.error("Unhandled rejection:", err);
});

process.on("SIGINT", () => {
  console.log("\nStopping server...");
  manager.stopAll();
  server.stop();
  process.exit(0);
});
