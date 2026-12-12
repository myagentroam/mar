import { describe, expect, it } from 'vitest';
import { isValidSocks5ProxyUrl } from '../../src/host/network.js';

describe('public Host network utilities', () => {
  it('exposes the shared SOCKS5 URL validation without provider-specific behavior', () => {
    expect(isValidSocks5ProxyUrl('socks5://localhost:1080')).toBe(true);
    expect(isValidSocks5ProxyUrl('socks5://user:password@proxy.example:1080')).toBe(true);
    expect(isValidSocks5ProxyUrl('https://proxy.example')).toBe(false);
    expect(isValidSocks5ProxyUrl('socks5://proxy.example/path')).toBe(false);
  });
});
