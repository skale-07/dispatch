import net from "node:net";

/**
 * A loopback port nobody is using. The console's own setting refuses 0, and
 * a fixed port would collide with an operator's checkout console (8899),
 * so the shell asks the OS for one and hands the number on.
 */
export function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => (port > 0 ? resolve(port) : reject(new Error("the OS did not assign a port"))));
    });
  });
}
