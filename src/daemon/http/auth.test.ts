import { describe, expect, it } from 'vitest';
import { isLoopback } from './auth.js';

describe('isLoopback', () => {
  it('accepts standard loopback addresses', () => {
    expect(isLoopback('127.0.0.1')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
    expect(isLoopback('localhost')).toBe(true);
  });

  it('accepts IPv4-mapped IPv6 loopback', () => {
    expect(isLoopback('::ffff:127.0.0.1')).toBe(true);
  });

  it('strips IPv6 zone id', () => {
    expect(isLoopback('::1%lo')).toBe(true);
  });

  it('rejects LAN and tailscale addresses', () => {
    expect(isLoopback('192.168.1.10')).toBe(false);
    expect(isLoopback('100.64.0.5')).toBe(false);
    expect(isLoopback('10.0.0.5')).toBe(false);
  });

  it('rejects empty / nullish', () => {
    expect(isLoopback(undefined)).toBe(false);
    expect(isLoopback(null)).toBe(false);
    expect(isLoopback('')).toBe(false);
  });
});
