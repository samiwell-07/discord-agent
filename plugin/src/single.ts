import { createServer } from "node:net";
import { SetupError } from "./config.ts";

const PORT = 47823;

/**
 * Makes sure only one copy of the bot runs, because two copies would post everything twice.
 * The port is only reachable from this PC, and the system frees it even if the bot crashes.
 */
export async function claimSingleInstance(port = PORT): Promise<void> {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) =>
      reject(error.code === "EADDRINUSE" ? new SetupError("The bot is already running on this PC.") : error),
    );
    server.listen({ port, host: "127.0.0.1", exclusive: true }, resolve);
  });
  server.unref();
}
