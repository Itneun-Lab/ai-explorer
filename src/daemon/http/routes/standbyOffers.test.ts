import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerStandbyOfferRoutes, type StandbyOffersApi } from './standbyOffers.js';

function app(api: Partial<StandbyOffersApi>) {
  const f = Fastify({ logger: false });
  const offers: StandbyOffersApi = {
    offers: api.offers ?? (() => []),
    onOffers: api.onOffers ?? (() => () => {}),
    accept: api.accept ?? (() => ({ ok: true })),
    dismiss: api.dismiss ?? (() => {}),
  };
  registerStandbyOfferRoutes(f, { offers });
  return f;
}

describe('standby offer routes (확인 후)', () => {
  it('lists the offers', async () => {
    const f = app({ offers: () => [{ id: 'a', since: 5 }] });
    const r = await f.inject({ method: 'GET', url: '/api/standby-offers' });
    expect(r.json()).toEqual({ items: [{ id: 'a', since: 5 }] });
  });

  it('accept passes the monitor\'s answer through, refusals included', async () => {
    const accept = vi.fn((id: string) => (id === 'a'
      ? { ok: true as const }
      : { ok: false as const, reason: 'working' as const }));
    const f = app({ accept });
    const ok = await f.inject({ method: 'POST', url: '/api/standby-offers/a/accept' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true });
    const no = await f.inject({ method: 'POST', url: '/api/standby-offers/b/accept' });
    expect(no.json()).toEqual({ ok: false, reason: 'working' });
    expect(accept.mock.calls.map((c) => c[0])).toEqual(['a', 'b']);
  });

  it('passes the offer\'s since when the card sends it', async () => {
    const accept = vi.fn(() => ({ ok: true as const }));
    const dismiss = vi.fn();
    const f = app({ accept, dismiss });
    await f.inject({ method: 'POST', url: '/api/standby-offers/a/accept', payload: { since: 123 } });
    await f.inject({ method: 'POST', url: '/api/standby-offers/a/dismiss', payload: { since: 456 } });
    expect(accept).toHaveBeenCalledWith('a', 123);
    expect(dismiss).toHaveBeenCalledWith('a', 456);
  });

  it('takes the body as the app bridge sends it (a JSON string, {} when there is no since)', async () => {
    const accept = vi.fn(() => ({ ok: true as const }));
    const dismiss = vi.fn();
    const f = app({ accept, dismiss });
    const json = { 'content-type': 'application/json' };
    const r = await f.inject({ method: 'POST', url: '/api/standby-offers/a/accept', payload: JSON.stringify({ since: 7 }), headers: json });
    expect(r.statusCode).toBe(200);
    await f.inject({ method: 'POST', url: '/api/standby-offers/a/dismiss', payload: '{}', headers: json });
    expect(accept).toHaveBeenCalledWith('a', 7);
    expect(dismiss).toHaveBeenCalledWith('a', undefined);
  });

  it('rejects a since that is not a number', async () => {
    const f = app({});
    const r = await f.inject({ method: 'POST', url: '/api/standby-offers/a/accept', payload: { since: 'x' } });
    expect(r.statusCode).toBe(400);
  });

  it('dismiss forwards the id', async () => {
    const dismiss = vi.fn();
    const f = app({ dismiss });
    const r = await f.inject({ method: 'POST', url: '/api/standby-offers/x%20y/dismiss' });
    expect(r.json()).toEqual({ ok: true });
    expect(dismiss).toHaveBeenCalledWith('x y', undefined);
  });
});
