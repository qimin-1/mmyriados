import { describe, expect, it } from 'vitest';
import { EdgeSocketRegistry } from './edge-sockets.js';

describe('EdgeSocketRegistry.deleteIfCurrent', () => {
  it('does not let an old socket close remove a reconnected replacement', () => {
    const registry = new EdgeSocketRegistry();
    const oldSocket = { close() {} } as never;
    const newSocket = { close() {} } as never;
    registry.set('device-1', oldSocket);
    registry.set('device-1', newSocket);

    expect(registry.deleteIfCurrent('device-1', oldSocket)).toBe(false);
    expect(registry.get('device-1')).toBe(newSocket);
    expect(registry.deleteIfCurrent('device-1', newSocket)).toBe(true);
    expect(registry.get('device-1')).toBeUndefined();
  });
});
