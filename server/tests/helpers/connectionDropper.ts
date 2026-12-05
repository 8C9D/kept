import { connect, createServer, type AddressInfo, type Socket } from "node:net";

/**
 * A TCP proxy in front of a test Postgres that kills connections on demand: the
 * way the source database disappears from under the backup job when the Mac
 * sleeps mid-run (2026-12-04), made to happen in a test.
 *
 * pg_dump's connections pass untouched, told apart by the `application_name`
 * libpq puts in the startup message (node-pg sends none). Of the others, the
 * first `drops` are allowed to connect and authenticate, and are then reset by
 * the proxy at their first query, so the job sees a connection that worked and
 * then went away (`ECONNRESET`), not one that never opened.
 */
export async function startConnectionDropper(databaseUrl: string, drops: number) {
  const target = new URL(databaseUrl);
  const targetPort = Number(target.port || "5432");
  let remaining = drops;
  const open = new Set<Socket>();

  const server = createServer((client) => {
    const upstream = connect(targetPort, target.hostname);
    open.add(client);
    open.add(upstream);
    let phase: "startup" | "doomed" | "spared" = "startup";

    client.on("data", (chunk) => {
      if (phase === "startup" && isStartupMessage(chunk)) {
        phase = chunk.includes("pg_dump") || remaining === 0 ? "spared" : "doomed";
      } else if (phase === "doomed" && chunk[0] === SIMPLE_QUERY) {
        remaining -= 1;
        upstream.destroy();
        client.resetAndDestroy();
        return;
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => client.write(chunk));
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      socket.on("error", () => other.destroy());
      socket.on("close", () => {
        open.delete(socket);
        other.destroy();
      });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);

  return {
    url: url.toString(),
    dropped: () => drops - remaining,
    close: () =>
      new Promise<void>((resolve) => {
        open.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
}

/** The `Q` message: node-pg sends every parameterless query this way. */
const SIMPLE_QUERY = 0x51;

/** Protocol 3.0 in the second word; an SSLRequest or GSSENCRequest carries another. */
function isStartupMessage(chunk: Buffer): boolean {
  return chunk.length >= 8 && chunk.readInt32BE(4) === 196_608;
}
