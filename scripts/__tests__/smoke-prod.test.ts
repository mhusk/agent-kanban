import { describe, expect, it } from 'vitest';
import { runProdSmoke } from '../smoke-prod.js';

describe('runProdSmoke', () => {
  it('verifies /api/health and /.well-known/oauth-protected-resource without an API key', async () => {
    const calls: Array<{ url: string; headers?: unknown }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      calls.push({ url, headers: init?.headers });

      if (url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/.well-known/oauth-protected-resource')) {
        return new Response(JSON.stringify({ resource: 'https://example.test/mcp' }), {
          status: 200,
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const res = await runProdSmoke({
      prodUrl: 'https://example.test/',
      fetchFn: mockFetch,
    });

    expect(res).toEqual({
      healthOk: true,
      oauthResource: 'https://example.test/mcp',
      snapshotChecked: false,
    });
    expect(calls.map((c) => c.url)).toEqual([
      'https://example.test/api/health',
      'https://example.test/.well-known/oauth-protected-resource',
    ]);
  });

  it('also verifies /api/workspace/snapshot when SMOKE_API_KEY is supplied and fails on non-200', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/health')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/.well-known/oauth-protected-resource')) {
        return new Response(JSON.stringify({ resource: 'https://example.test/mcp' }), {
          status: 200,
        });
      }
      if (url.endsWith('/api/workspace/snapshot')) {
        const headers = init?.headers as Record<string, string> | undefined;
        expect(headers?.Authorization).toBe('Bearer test-smoke-token');
        expect(headers?.['X-Agent-Name']).toBe('Production Smoke Check');
        return new Response(JSON.stringify({ cards: [{ id: 'c1' }, { id: 'c2' }] }), {
          status: 200,
        });
      }
      return new Response('Unexpected', { status: 500 });
    };

    const okRes = await runProdSmoke({
      prodUrl: 'https://example.test',
      apiKey: 'test-smoke-token',
      fetchFn: mockFetch,
    });
    expect(okRes).toEqual({
      healthOk: true,
      oauthResource: 'https://example.test/mcp',
      snapshotChecked: true,
      snapshotCardCount: 2,
    });

    const failingFetch: typeof fetch = async () => new Response('Unavailable', { status: 503 });
    await expect(
      runProdSmoke({
        prodUrl: 'https://example.test',
        fetchFn: failingFetch,
        sleepFn: async () => {},
      }),
    ).rejects.toThrow(/HTTP 503/);
  });

  it('retries with exponential backoff and recovers after transient HTTP 503 responses', async () => {
    let healthAttempts = 0;
    const delays: number[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/health')) {
        healthAttempts += 1;
        if (healthAttempts < 3) {
          return new Response('Cold start', { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/.well-known/oauth-protected-resource')) {
        return new Response(JSON.stringify({ resource: 'https://example.test/mcp' }), {
          status: 200,
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const res = await runProdSmoke({
      prodUrl: 'https://example.test',
      fetchFn: mockFetch,
      maxAttempts: 4,
      initialDelayMs: 100,
      sleepFn: async (ms) => {
        delays.push(ms);
      },
    });

    expect(res).toEqual({
      healthOk: true,
      oauthResource: 'https://example.test/mcp',
      snapshotChecked: false,
    });
    expect(healthAttempts).toBe(3);
    expect(delays).toEqual([100, 200]);
  });

  it('retries transient network errors and fails after exhausting maxAttempts', async () => {
    let networkAttempts = 0;
    const networkDelays: number[] = [];
    const flakyNetworkFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/health')) {
        networkAttempts += 1;
        if (networkAttempts === 1) {
          throw new TypeError('fetch failed');
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ resource: 'https://example.test/mcp' }), {
        status: 200,
      });
    };

    const recovered = await runProdSmoke({
      prodUrl: 'https://example.test',
      fetchFn: flakyNetworkFetch,
      maxAttempts: 3,
      initialDelayMs: 50,
      sleepFn: async (ms) => {
        networkDelays.push(ms);
      },
    });
    expect(recovered.healthOk).toBe(true);
    expect(networkAttempts).toBe(2);
    expect(networkDelays).toEqual([50]);

    let exhaustedAttempts = 0;
    const exhaustedDelays: number[] = [];
    const always503Fetch: typeof fetch = async () => {
      exhaustedAttempts += 1;
      return new Response('Unavailable', { status: 503 });
    };

    await expect(
      runProdSmoke({
        prodUrl: 'https://example.test',
        fetchFn: always503Fetch,
        maxAttempts: 3,
        initialDelayMs: 100,
        sleepFn: async (ms) => {
          exhaustedDelays.push(ms);
        },
      }),
    ).rejects.toThrow(/\/api\/health failed with HTTP 503/);
    expect(exhaustedAttempts).toBe(3);
    expect(exhaustedDelays).toEqual([100, 200]);
  });

  it('fails immediately without retrying on HTTP 404', async () => {
    let attempts = 0;
    const delays: number[] = [];
    const notFoundFetch: typeof fetch = async () => {
      attempts += 1;
      return new Response('Not Found', { status: 404 });
    };

    await expect(
      runProdSmoke({
        prodUrl: 'https://example.test',
        fetchFn: notFoundFetch,
        maxAttempts: 4,
        initialDelayMs: 100,
        sleepFn: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toThrow(/\/api\/health failed with HTTP 404/);
    expect(attempts).toBe(1);
    expect(delays).toEqual([]);
  });
});
