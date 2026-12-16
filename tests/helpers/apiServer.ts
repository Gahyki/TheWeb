import { createServer, type RequestListener } from "node:http";
import type { Express } from "express";

/** Serves what `build` makes for the server's own address, on a free loopback port. */
export async function serveAt(build: (baseUrl: string) => RequestListener) {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Test API server did not bind to a TCP port.");
  }

  const baseUrl = `http://127.0.0.1:${address.port}`;
  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  try {
    server.on("request", build(baseUrl));
  } catch (error) {
    // Else the open server keeps the test file from exiting.
    await close();
    throw error;
  }
  return { baseUrl, close };
}

export const startApiServer = (app: Express) => serveAt(() => app);
