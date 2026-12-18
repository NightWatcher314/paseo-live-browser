import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createConnection } from 'node:net';
import { createHash } from 'node:crypto';
import { chmod, unlink } from 'node:fs/promises';
import path from 'node:path';

/** Linux limits a socket path to 107 bytes. */
const MAX_SOCKET_PATH = 107;

/** Where a data directory's control socket is. Windows has no socket files: there it is a named pipe named after the directory. The bridge computes the same. */
export function controlSocketPath(dataRoot: string, platform: NodeJS.Platform = process.platform): string {
 if (platform === 'win32') return '\\\\.\\pipe\\paseo-live-browser-' + createHash('sha256').update(path.resolve(dataRoot)).digest('hex').slice(0, 24);
 return path.join(dataRoot, 'gate.sock');
}

/**
 * The control socket bridges and host scripts use to reach this plugin instance. It lives in the daemon's own data directory,
 * so its path stays the same across plugin reloads, and a dead owner shows as a refused connection instead of a stale port.
 * Only the daemon user can open it (file 0600 in a 0700 directory; a Windows pipe allows its creator).
 */
export class ControlGate {
 private server?: Server;
 constructor(readonly socketPath: string) {
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) throw new Error(`Control socket path is longer than ${MAX_SOCKET_PATH} bytes: ${socketPath}`);
 }
 async start(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<void> {
  if (await answers(this.socketPath)) throw new Error(`Another Live Browser instance already serves ${this.socketPath}.`);
  // A socket file nobody answers on is left from an instance that exited without closing it.
  const pipe = process.platform === 'win32';
  if (!pipe) await unlink(this.socketPath).catch(() => {});
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(this.socketPath, () => { server.off('error', reject); resolve(); }); });
  if (!pipe) await chmod(this.socketPath, 0o600);
  this.server = server;
 }
 async close(): Promise<void> {
  const server = this.server; if (!server) return;
  this.server = undefined;
  await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
 }
}

function answers(socketPath: string): Promise<boolean> {
 return new Promise(resolve => {
  const socket = createConnection(socketPath);
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('error', () => resolve(false));
 });
}
