import { describe, expect, it } from 'vitest';

import { assertSafeCloneUrl, isBlockedAddress } from './foundry-clone.js';

const publicResolver = async (): Promise<string[]> => ['93.184.216.34'];
const privateResolver = async (): Promise<string[]> => ['192.168.1.5'];

describe('isBlockedAddress', () => {
  it.each([
    ['127.0.0.1', true],
    ['10.1.2.3', true],
    ['172.16.0.9', true],
    ['192.168.0.1', true],
    ['169.254.169.254', true],
    ['100.64.0.1', true],
    ['224.0.0.1', true],
    ['::1', true],
    ['::', true],
    ['fc00::1', true],
    ['fe80::1', true],
    ['::ffff:127.0.0.1', true],
    ['93.184.216.34', false],
    ['2606:2800:220:1::1', false],
    ['::ffff:93.184.216.34', false],
  ])('%s -> blocked=%s', (address, blocked) => {
    expect(isBlockedAddress(address)).toBe(blocked);
  });
});

describe('assertSafeCloneUrl', () => {
  it('accepts a public https repo and returns the resolved addresses', async () => {
    const result = await assertSafeCloneUrl('https://github.com/acme/tool.git', publicResolver);
    expect(result.host).toBe('github.com');
    expect(result.addresses).toEqual(['93.184.216.34']);
  });

  it('accepts http as well (mirrors are often plain http)', async () => {
    await expect(
      assertSafeCloneUrl('http://mirror.example.org/acme/tool.git', publicResolver),
    ).resolves.toMatchObject({ host: 'mirror.example.org' });
  });

  it.each([
    'ftp://github.com/acme/tool.git',
    'file:///etc/passwd',
    'git@github.com:acme/tool.git',
  ])('rejects non-http(s) url %s', async (url) => {
    await expect(assertSafeCloneUrl(url, publicResolver)).rejects.toThrow(
      /not a URL|http\(s\)/,
    );
  });

  it.each([
    'http://localhost:3000/acme/tool.git',
    'http://127.0.0.1/acme/tool.git',
    'http://[::1]/acme/tool.git',
    'http://10.0.0.8/acme/tool.git',
    'http://169.254.169.254/latest/meta-data',
    'http://box.local/acme/tool.git',
    'http://metadata.internal/acme/tool.git',
  ])('rejects loopback/private/reserved host %s', async (url) => {
    await expect(assertSafeCloneUrl(url, publicResolver)).rejects.toThrow(
      /private|reserved|public host/,
    );
  });

  it('rejects a hostname that resolves to a private address (DNS rebinding shape)', async () => {
    await expect(
      assertSafeCloneUrl('https://evil.example.com/acme/tool.git', privateResolver),
    ).rejects.toThrow(/private\/reserved address/);
  });

  it('rejects a host that does not resolve', async () => {
    await expect(
      assertSafeCloneUrl('https://nowhere.example.invalid/x.git', async () => []),
    ).rejects.toThrow(/does not resolve/);
  });

  it('rejects garbage before touching the network', async () => {
    await expect(assertSafeCloneUrl('not a url', publicResolver)).rejects.toThrow(/not a URL/);
  });
});