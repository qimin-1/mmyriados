/**
 * Which paired device has a live socket.
 *
 * Extracted from the hub: the map is a self-contained concern, and the hub was on the
 * 800-line rail. Revoking a device has to drop its socket as well as its credential —
 * the frame loop never re-checks pairing status, so an open socket kept flowing.
 */
import type WebSocket from 'ws';

export class EdgeSocketRegistry {
  private readonly sockets = new Map<string, WebSocket>();

  set(deviceId: string, socket: WebSocket): void {
    this.sockets.set(deviceId, socket);
  }

  get(deviceId: string): WebSocket | undefined {
    return this.sockets.get(deviceId);
  }

  delete(deviceId: string): void {
    this.sockets.delete(deviceId);
  }

  /**
   * Removes the entry only when it is still this socket.
   *
   * A reconnect overwrites the map with the new socket; the old socket's close
   * event must not delete the replacement or mark the device offline.
   */
  deleteIfCurrent(deviceId: string, socket: WebSocket): boolean {
    if (this.sockets.get(deviceId) !== socket) return false;
    this.sockets.delete(deviceId);
    return true;
  }

  /** Drops the device's socket, if any. Returns whether one was open. */
  drop(deviceId: string): boolean {
    const socket = this.sockets.get(deviceId);
    if (!socket) return false;
    try {
      socket.close(4003, 'Device revoked');
    } catch {
      // Already closing; the map entry is the real state.
    }
    this.sockets.delete(deviceId);
    return true;
  }

  values(): IterableIterator<WebSocket> {
    return this.sockets.values();
  }

  clear(): void {
    this.sockets.clear();
  }

  /** Closes every socket and empties the map, for shutdown. */
  closeAll(code: number, reason: string): void {
    for (const ws of this.sockets.values()) {
      try {
        ws.close(code, reason);
      } catch {
        // ignore close errors
      }
    }
    this.sockets.clear();
  }
}
