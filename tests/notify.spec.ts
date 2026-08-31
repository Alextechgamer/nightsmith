import { createServer, type Server } from "node:http";
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { WebhookNotifier, type NotifyEvent } from "../src/core/notify.js";

const event: NotifyEvent = {
  type: "task.done",
  timestamp: "2026-08-30T00:00:00.000Z",
  payload: { task: "T2" }
};

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}/`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

describe("WebhookNotifier", () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await close(server);
      server = undefined;
    }
  });

  it("returns ok:true with status on successful delivery", async () => {
    let receivedBody = "";
    let receivedContentType: string | undefined;
    server = createServer((req, res) => {
      receivedContentType = req.headers["content-type"];
      req.on("data", (chunk) => (receivedBody += chunk));
      req.on("end", () => {
        res.writeHead(200);
        res.end();
      });
    });
    const url = await listen(server);

    const notifier = new WebhookNotifier({ url });
    const result = await notifier.notify(event);

    expect(result).toEqual({ ok: true, status: 200 });
    expect(receivedContentType).toBe("application/json");
    expect(JSON.parse(receivedBody)).toEqual(event);
  });

  it("returns ok:false with status on a non-2xx response", async () => {
    server = createServer((req, res) => {
      res.writeHead(500);
      res.end();
    });
    const url = await listen(server);

    const notifier = new WebhookNotifier({ url });
    const result = await notifier.notify(event);

    expect(result).toEqual({ ok: false, status: 500 });
  });

  it("resolves ok:false without throwing when the server is unreachable", async () => {
    // Bind then close so the port is known-free.
    const probe = createServer();
    const url = await listen(probe);
    await close(probe);

    const notifier = new WebhookNotifier({ url });
    const result = await notifier.notify(event);

    expect(result.ok).toBe(false);
    expect(result.status).toBeUndefined();
  });

  it("aborts a slow server via timeoutMs and resolves ok:false", async () => {
    server = createServer((req, res) => {
      // Never respond within the notifier's timeout.
      setTimeout(() => {
        res.writeHead(200);
        res.end();
      }, 5_000).unref();
    });
    const url = await listen(server);

    const notifier = new WebhookNotifier({ url, timeoutMs: 100 });
    const start = Date.now();
    const result = await notifier.notify(event);

    expect(result.ok).toBe(false);
    expect(result.status).toBeUndefined();
    expect(Date.now() - start).toBeLessThan(4_000);
  });
});
