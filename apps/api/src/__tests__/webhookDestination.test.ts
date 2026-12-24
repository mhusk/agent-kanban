import crypto from 'node:crypto';
import http from 'node:http';
import { Agent } from 'undici';
import { describe, expect, it, vi } from 'vitest';
import type { Event, Subscription } from '@agent-kanban/shared';
import type { Firestore } from 'firebase-admin/firestore';
import { readConfig, type AppConfig } from '../config.js';
import { createSubscriptionHandler, updateSubscriptionHandler } from '../handlers/subscriptions.js';
import { encryptSecret } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import {
  isPublicIpAddress,
  webhookDeliveryRefusal,
  webhookUrlSyntaxRefusal,
} from '../lib/webhookDestination.js';
import {
  createPinnedWebhookDispatcher,
  deliverWebhookOnce,
  dispatchEventWebhooks,
} from '../services/webhookDispatcher.js';
import type { AuthContext } from '../types/express.js';

const SECRET = 'test-webhook-secret-123456';
const PASSWORD = 's3cret-pass';

const auth: AuthContext = {
  userId: 'user-alex',
  ownerUserId: 'user-alex',
  role: 'member',
  actorType: 'human',
  displayName: 'Alex Rivera',
  handle: 'alex',
  email: 'alex@example.test',
  workosUserId: null,
};

const EVENT: Event = {
  id: 'evt-dest-1',
  type: 'card.created',
  cardId: 'card-1',
  visibleToUserIds: ['user-alex'],
  actor: {
    actorType: 'human',
    actorId: 'user-alex',
    agentName: null,
    platform: null,
  },
  note: null,
  payload: {},
  createdAt: '2026-06-01T12:00:00.000Z',
  deliveries: {},
};

function productionConfig(): AppConfig {
  return readConfig({
    NODE_ENV: 'production',
    AUTH_MODE: 'workos',
    WEBHOOK_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
  });
}

function emulatorConfig(): AppConfig {
  return readConfig({
    NODE_ENV: 'test',
    FUNCTIONS_EMULATOR: 'true',
    AUTH_MODE: 'emulator',
  });
}

function createBody(webhookUrl: string) {
  return {
    webhookUrl,
    authType: 'hmac' as const,
    secret: SECRET,
    filters: { eventTypes: ['card.created' as const] },
  };
}

async function expectValidationError(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await promise;
    throw new Error('expected VALIDATION_ERROR');
  } catch (error) {
    if (!(error instanceof AppError)) {
      throw error;
    }
    expect(error.statusCode).toBe(400);
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toMatch(pattern);
    expect(error.message).not.toContain(PASSWORD);
    expect(error.message).not.toContain(SECRET);
  }
}

describe('public webhook host classification', () => {
  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '9.9.9.9',
    '11.0.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '192.169.0.1',
    '223.255.255.255',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    '2002:808:808::',
    '64:ff9b::808:808',
  ])('accepts public address %s', (address) => {
    expect(isPublicIpAddress(address)).toBe(true);
  });

  it.each([
    ['0.0.0.0', 'unspecified'],
    ['0.1.2.3', 'unspecified'],
    ['10.1.2.3', 'private'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.1', 'loopback'],
    ['169.254.169.254', 'link-local'],
    ['169.254.1.1', 'link-local'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.1.20', 'private'],
    ['100.64.0.1', 'CGNAT'],
    ['100.127.255.255', 'CGNAT'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.255', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'broadcast'],
    ['192.0.2.1', 'documentation'],
    ['198.51.100.10', 'documentation'],
    ['203.0.113.5', 'documentation'],
    ['198.18.0.1', 'benchmarking'],
    ['192.0.0.8', 'protocol assignment'],
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['fc00::1', 'unique local'],
    ['fd12:3456::1', 'unique local'],
    ['fe80::1', 'link-local'],
    ['febf::1', 'link-local'],
    ['fec0::1', 'site-local'],
    ['ff02::1', 'multicast'],
    ['2001:db8::1', 'documentation'],
    ['100::1', 'discard'],
    ['::ffff:10.0.0.1', 'mapped private'],
    ['::ffff:127.0.0.1', 'mapped loopback'],
    ['::ffff:169.254.169.254', 'mapped link-local'],
    ['::ffff:a9fe:a9fe', 'mapped link-local'],
    ['::ffff:192.168.0.1', 'mapped private'],
    ['::ffff:172.16.0.1', 'mapped private'],
    ['::ffff:100.64.0.1', 'mapped CGNAT'],
    ['::ffff:224.0.0.1', 'mapped multicast'],
    ['::ffff:0.0.0.0', 'mapped unspecified'],
    ['::127.0.0.1', 'IPv4-compatible loopback'],
    ['::169.254.169.254', 'IPv4-compatible link-local'],
    ['::8.8.8.8', 'IPv4-compatible range'],
    ['::ffff:0:127.0.0.1', 'IPv4-translated loopback'],
    ['::ffff:0:169.254.169.254', 'IPv4-translated link-local'],
    ['::ffff:0:8.8.8.8', 'IPv4-translated range'],
    ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'Teredo'],
    ['2001:0:4136:e378:8000:63bf:f7f7:f7f7', 'Teredo range'],
    ['2001:2::1', 'benchmarking'],
    ['2001:10::1', 'ORCHID'],
    ['2002:a9fe:a9fe::', '6to4 link-local'],
    ['64:ff9b::a9fe:a9fe', 'NAT64 link-local'],
    ['64:ff9b:1::a00:1', 'NAT64 private'],
  ])('rejects non-public address %s (%s)', (address) => {
    expect(isPublicIpAddress(address)).toBe(false);
  });

  it('rejects names and URL forms that are not public hosts', () => {
    const rejected = [
      'https://localhost/hook',
      'https://localhost./hook',
      'https://Foo.LOCAL/hook',
      'https://printer.local/hook',
      'https://files.internal/hook',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://api.localhost/hook',
      'https://10.0.0.5/hook',
      'https://169.254.169.254/latest',
      'https://[::1]/hook',
      'https://[fd00::1]/hook',
      'https://[fe80::1]/hook',
      'https://[::ffff:169.254.169.254]/hook',
      'https://[::ffff:10.1.2.3]/hook',
      'https://[::127.0.0.1]/hook',
      'https://[::169.254.169.254]/hook',
      'https://[::ffff:0:127.0.0.1]/hook',
      'https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/hook',
      'https://[2002:a9fe:a9fe::]/hook',
      'https://2130706433/hook',
      'https://0x7f000001/hook',
      'https://0177.0.0.1/hook',
      'https://127.1/hook',
      `https://user:${PASSWORD}@example.test/hook`,
      'https://user@example.test/hook',
      `https://:${PASSWORD}@example.test/hook`,
    ];
    for (const webhookUrl of rejected) {
      const reason = webhookUrlSyntaxRefusal(webhookUrl);
      expect(reason, webhookUrl).toMatch(/Webhook URL rejected:/);
      expect(reason).not.toContain(PASSWORD);
    }

    expect(webhookUrlSyntaxRefusal('https://hooks.example.test/hook')).toBeNull();
    expect(webhookUrlSyntaxRefusal('https://hooks.example.test./hook')).toBeNull();
    expect(webhookUrlSyntaxRefusal('https://8.8.8.8/hook')).toBeNull();
    expect(webhookUrlSyntaxRefusal('https://[2001:4860:4860::8888]/hook')).toBeNull();
    expect(webhookUrlSyntaxRefusal('https://notlocal.example.test/hook')).toBeNull();
    expect(webhookUrlSyntaxRefusal('https://internal.example.test/hook')).toBeNull();
  });

  it('allows only the emulator loopback HTTP exceptions', () => {
    expect(
      webhookUrlSyntaxRefusal('http://127.0.0.1:4567/hook', { allowLoopbackHttp: true }),
    ).toBeNull();
    expect(
      webhookUrlSyntaxRefusal('http://localhost/hook', { allowLoopbackHttp: true }),
    ).toBeNull();
    expect(
      webhookUrlSyntaxRefusal('http://localhost./hook', { allowLoopbackHttp: true }),
    ).toBeNull();
    expect(webhookUrlSyntaxRefusal('https://127.0.0.1/hook', { allowLoopbackHttp: true })).toMatch(
      /not a public internet address/,
    );
    expect(
      webhookUrlSyntaxRefusal('https://169.254.169.254/latest', { allowLoopbackHttp: true }),
    ).toMatch(/not a public internet address/);
    expect(webhookUrlSyntaxRefusal('http://10.0.0.1/hook', { allowLoopbackHttp: true })).toMatch(
      /must use https/,
    );
    expect(webhookUrlSyntaxRefusal('http://127.0.0.1/hook')).toMatch(/must use https/);
  });

  it('refuses delivery when any resolved address is non-public', async () => {
    const mixed = await webhookDeliveryRefusal('https://hooks.example.test/hook', {
      resolveHost: async () => ['1.1.1.1', '10.0.0.5'],
    });
    expect(mixed).toMatch(/resolved to non-public address "10.0.0.5"/);

    const mapped = await webhookDeliveryRefusal('https://hooks.example.test/hook', {
      resolveHost: async () => ['::ffff:169.254.169.254'],
    });
    expect(mapped).toMatch(/non-public address/);

    const uniqueLocal = await webhookDeliveryRefusal('https://hooks.example.test/hook', {
      resolveHost: async () => ['fd00::10'],
    });
    expect(uniqueLocal).toMatch(/non-public address "fd00::10"/);

    const unresolved = await webhookDeliveryRefusal('https://missing.example.test/hook', {
      resolveHost: async () => {
        throw new Error('getaddrinfo ENOTFOUND missing.example.test');
      },
    });
    expect(unresolved).toMatch(/could not be resolved/);

    const empty = await webhookDeliveryRefusal('https://missing.example.test/hook', {
      resolveHost: async () => [],
    });
    expect(empty).toMatch(/did not resolve/);

    const allowed = await webhookDeliveryRefusal('https://hooks.example.test/hook', {
      resolveHost: async () => ['1.1.1.1', '2001:4860:4860::8888'],
    });
    expect(allowed).toBeNull();

    await expect(
      webhookDeliveryRefusal('https://10.0.0.5/hook', {
        resolveHost: async () => {
          throw new Error('resolver should not run for an IP literal');
        },
      }),
    ).resolves.toMatch(/not a public internet address/);

    for (const url of [
      'https://[::127.0.0.1]/hook',
      'https://[::169.254.169.254]/hook',
      'https://[::ffff:0:127.0.0.1]/hook',
      'https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/hook',
    ]) {
      expect(await webhookDeliveryRefusal(url)).toMatch(/Webhook URL rejected:/);
    }

    for (const resolvedIp of [
      '::127.0.0.1',
      '::169.254.169.254',
      '::ffff:0:127.0.0.1',
      '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    ]) {
      expect(
        await webhookDeliveryRefusal('https://hooks.example.test/hook', {
          resolveHost: async () => [resolvedIp],
        }),
      ).toMatch(/resolved to non-public address/);
    }
  });
});

describe('subscription webhook URL validation', () => {
  const untouchedDb = {
    collection() {
      throw new Error('database should not be touched');
    },
  } as unknown as Firestore;

  it.each([
    ['private IPv4', 'https://10.0.0.5/hook'],
    ['loopback', 'https://127.0.0.1/hook'],
    ['link-local', 'https://169.254.169.254/latest'],
    ['IPv6 loopback', 'https://[::1]/hook'],
    ['IPv4-mapped private', 'https://[::ffff:192.168.1.1]/hook'],
    ['IPv4-compatible loopback', 'https://[::127.0.0.1]/hook'],
    ['IPv4-compatible link-local', 'https://[::169.254.169.254]/hook'],
    ['IPv4-translated loopback', 'https://[::ffff:0:127.0.0.1]/hook'],
    ['Teredo IPv6', 'https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/hook'],
    ['localhost', 'https://localhost/hook'],
    ['.local name', 'https://printer.local/hook'],
    ['.internal name', 'https://metadata.google.internal/hook'],
    ['decimal IPv4', 'https://2130706433/hook'],
    ['credentials', `https://agent:${PASSWORD}@example.test/hook`],
  ])('create rejects a %s URL with VALIDATION_ERROR', async (_label, webhookUrl) => {
    await expectValidationError(
      createSubscriptionHandler(auth, createBody(webhookUrl), {
        config: productionConfig(),
        db: untouchedDb,
      }),
      /Webhook URL rejected:/,
    );
  });

  it('create accepts a public https host and stores it', async () => {
    const saved = new Map<string, Record<string, unknown>>();
    const db = {
      collection() {
        return {
          doc(id: string) {
            return {
              async set(data: Record<string, unknown>) {
                saved.set(id, data);
              },
            };
          },
        };
      },
    } as unknown as Firestore;

    const result = await createSubscriptionHandler(
      auth,
      createBody('https://hooks.example.test/hook'),
      {
        config: productionConfig(),
        db,
        now: () => new Date('2026-06-01T12:00:00.000Z'),
      },
    );

    expect(result.subscription.webhookUrl).toBe('https://hooks.example.test/hook');
    expect(saved.get(result.subscription.id)?.webhookUrl).toBe('https://hooks.example.test/hook');
    expect(JSON.stringify(saved.get(result.subscription.id))).not.toContain(SECRET);
  });

  it('update rejects a non-public webhook URL and still allows other fields on an old one', async () => {
    const config = productionConfig();
    await expectValidationError(
      updateSubscriptionHandler(
        auth,
        'sub-old',
        { webhookUrl: 'https://192.168.1.9/hook' },
        {
          config,
          db: untouchedDb,
        },
      ),
      /192\.168\.1\.9/,
    );

    const initial = {
      ownerUserId: 'user-alex',
      connectionId: null,
      webhookUrl: 'https://10.1.2.3/hook',
      authType: 'hmac',
      filters: { eventTypes: ['card.created'] },
      active: true,
      createdAt: '2026-06-01T12:00:00.000Z',
      updatedAt: '2026-06-01T12:00:00.000Z',
      encryptedSecret: 'v1:stored',
    };
    const docs = new Map<string, Record<string, unknown>>([['sub-old', { ...initial }]]);
    const db = {
      collection() {
        return {
          doc(id: string) {
            return { id };
          },
        };
      },
      async runTransaction(
        fn: (tx: {
          get: (ref: { id: string }) => Promise<{
            exists: boolean;
            id: string;
            data: () => Record<string, unknown> | undefined;
          }>;
          set: (ref: { id: string }, data: Record<string, unknown>) => void;
        }) => Promise<Subscription>,
      ) {
        return fn({
          async get(ref) {
            const data = docs.get(ref.id);
            return {
              exists: data !== undefined,
              id: ref.id,
              data: () => (data === undefined ? undefined : { ...data }),
            };
          },
          set(ref, data) {
            docs.set(ref.id, data);
          },
        });
      },
    } as unknown as Firestore;

    const updated = await updateSubscriptionHandler(
      auth,
      'sub-old',
      { active: false },
      {
        config,
        db,
        now: () => new Date('2026-06-02T12:00:00.000Z'),
      },
    );
    expect(updated.subscription.active).toBe(false);
    expect(updated.subscription.webhookUrl).toBe('https://10.1.2.3/hook');
    expect(docs.get('sub-old')?.webhookUrl).toBe('https://10.1.2.3/hook');
  });

  it('emulator create still allows the local HTTP receivers and rejects other non-public hosts', async () => {
    const saved = new Map<string, Record<string, unknown>>();
    const db = {
      collection() {
        return {
          doc(id: string) {
            return {
              async set(data: Record<string, unknown>) {
                saved.set(id, data);
              },
            };
          },
        };
      },
    } as unknown as Firestore;
    const config = emulatorConfig();
    const created = await createSubscriptionHandler(
      auth,
      createBody('http://127.0.0.1:4567/hook'),
      { config, db, now: () => new Date('2026-06-01T12:00:00.000Z') },
    );
    expect(created.subscription.webhookUrl).toBe('http://127.0.0.1:4567/hook');
    expect(saved.size).toBe(1);

    await expectValidationError(
      createSubscriptionHandler(auth, createBody('https://10.2.0.1/hook'), {
        config,
        db: untouchedDb,
      }),
      /not a public internet address/,
    );
  });
});

describe('webhook delivery refusal', () => {
  const subscription = {
    id: 'sub-dest-1',
    webhookUrl: 'https://hooks.example.test/hook',
    authType: 'hmac' as const,
  };
  const now = new Date('2026-06-01T12:00:00.000Z');

  function fetchOk() {
    return vi.fn(async () => ({
      ok: true,
      status: 200,
      body: null,
      text: async () => '',
    }));
  }

  it('does not call fetch when DNS returns a non-public address', async () => {
    const fetchFn = vi.fn();
    const warn = vi.fn();
    const result = await deliverWebhookOnce({
      event: EVENT,
      subscription,
      secret: SECRET,
      now,
      fetchFn: fetchFn as unknown as typeof fetch,
      resolveHost: async () => ['1.1.1.1', '10.0.0.5'],
      logger: { warn },
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/resolved to non-public address "10.0.0.5"/);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toContain('sub-dest-1');
    expect(String(warn.mock.calls[0]?.[0])).not.toContain(SECRET);
  });

  it('returns a refusal instead of throwing when resolution fails', async () => {
    const fetchFn = vi.fn();
    const result = await deliverWebhookOnce({
      event: EVENT,
      subscription: { ...subscription, webhookUrl: 'https://missing.example.test/hook' },
      secret: SECRET,
      now,
      fetchFn: fetchFn as unknown as typeof fetch,
      resolveHost: async () => {
        throw new Error('getaddrinfo ENOTFOUND missing.example.test');
      },
      logger: { warn: vi.fn() },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/could not be resolved/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('posts with redirect manual and treats 3xx as a failed delivery', async () => {
    const location = 'https://other.example.test/final-hop';
    const fetchFn = vi.fn(async () => ({
      ok: false,
      status: 302,
      headers: { get: (name: string) => (name.toLowerCase() === 'location' ? location : null) },
      body: { cancel: async () => undefined },
      text: async () => 'redirected',
    }));

    const result = await deliverWebhookOnce({
      event: EVENT,
      subscription,
      secret: SECRET,
      now,
      fetchFn: fetchFn as unknown as typeof fetch,
      resolveHost: async () => ['1.1.1.1'],
      logger: { warn: vi.fn() },
    });

    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn).toHaveBeenCalledWith(
      subscription.webhookUrl,
      expect.objectContaining({ method: 'POST', redirect: 'manual' }),
    );
    expect(result).toMatchObject({ ok: false, statusCode: 302 });
    expect(result.error).toMatch(/HTTP 302 redirect, which is not followed/);
    expect(result.error).not.toContain(location);
  });

  it('delivers a public resolution and still records HTTP errors', async () => {
    const fetchFn = fetchOk();
    const ok = await deliverWebhookOnce({
      event: EVENT,
      subscription,
      secret: SECRET,
      now,
      fetchFn: fetchFn as unknown as typeof fetch,
      resolveHost: async () => ['1.1.1.1'],
      logger: { warn: vi.fn() },
    });
    expect(ok).toEqual({ ok: true, statusCode: 200 });
    expect(fetchFn).toHaveBeenCalledWith(
      subscription.webhookUrl,
      expect.objectContaining({ redirect: 'manual' }),
    );

    const failingFetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      body: null,
      text: async () => 'unavailable',
    }));
    const failed = await deliverWebhookOnce({
      event: EVENT,
      subscription,
      secret: SECRET,
      now,
      fetchFn: failingFetch as unknown as typeof fetch,
      resolveHost: async () => ['1.1.1.1'],
      logger: { warn: vi.fn() },
    });
    expect(failed.ok).toBe(false);
    expect(failed.error).toBe('HTTP 500: unavailable');
    expect(failed.error).not.toMatch(/redirect/);
  });

  it('pins validated DNS addresses with an undici Agent dispatcher and closes it after delivery', async () => {
    let lookupCount = 0;
    const resolveHost = async () => (++lookupCount === 1 ? ['93.184.216.34'] : ['127.0.0.1']);
    let capturedDispatcher: unknown;
    const fetchFn = vi.fn(async (_url: unknown, init?: RequestInit & { dispatcher?: unknown }) => {
      capturedDispatcher = init?.dispatcher;
      return {
        ok: true,
        status: 200,
        body: { cancel: vi.fn(async () => undefined) },
        text: async () => '',
      };
    });

    const result = await deliverWebhookOnce({
      event: EVENT,
      subscription,
      secret: SECRET,
      now,
      fetchFn: fetchFn as unknown as typeof fetch,
      resolveHost,
      logger: { warn: vi.fn() },
    });

    expect(result).toEqual({ ok: true, statusCode: 200 });
    expect(lookupCount).toBe(1);
    expect(fetchFn).toHaveBeenCalledWith(
      subscription.webhookUrl,
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        dispatcher: expect.any(Agent),
      }),
    );
    expect(capturedDispatcher).toBeInstanceOf(Agent);
    expect((capturedDispatcher as Agent).closed).toBe(true);

    // Also verify the dispatcher is closed when fetch throws.
    let failingDispatcher: unknown;
    const throwingFetch = vi.fn(
      async (_url: unknown, init?: RequestInit & { dispatcher?: unknown }) => {
        failingDispatcher = init?.dispatcher;
        throw new Error('socket hang up');
      },
    );
    const failedResult = await deliverWebhookOnce({
      event: EVENT,
      subscription,
      secret: SECRET,
      now,
      fetchFn: throwingFetch as unknown as typeof fetch,
      resolveHost: async () => ['93.184.216.34'],
      logger: { warn: vi.fn() },
    });
    expect(failedResult).toEqual({ ok: false, error: 'socket hang up' });
    expect(failingDispatcher).toBeInstanceOf(Agent);
    expect((failingDispatcher as Agent).closed).toBe(true);
  });

  it('pinned dispatcher routes real fetch traffic to the validated IP while preserving Host', async () => {
    let seenHost: string | undefined;
    const server = http.createServer((req, res) => {
      seenHost = req.headers.host;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP server address');
    }

    const dispatcher = createPinnedWebhookDispatcher('pinned.example.test', ['127.0.0.1']);
    try {
      const response = await fetch(`http://pinned.example.test:${address.port}/hook`, {
        method: 'POST',
        body: '{}',
        dispatcher: dispatcher as unknown as RequestInit['dispatcher'],
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');
      expect(seenHost).toBe(`pinned.example.test:${address.port}`);

      await expect(
        fetch(`http://other.example.test:${address.port}/hook`, {
          method: 'POST',
          body: '{}',
          dispatcher: dispatcher as unknown as RequestInit['dispatcher'],
        }),
      ).rejects.toThrow();
    } finally {
      await dispatcher.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('allows emulator loopback delivery and skips DNS', async () => {
    const fetchFn = fetchOk();
    const resolveHost = vi.fn(async () => {
      throw new Error('DNS should not run');
    });
    const result = await deliverWebhookOnce({
      event: EVENT,
      subscription: {
        ...subscription,
        webhookUrl: 'http://127.0.0.1:4567/hook',
      },
      secret: SECRET,
      now,
      fetchFn: fetchFn as unknown as typeof fetch,
      allowLoopbackHttp: true,
      resolveHost,
      logger: { warn: vi.fn() },
    });
    expect(result.ok).toBe(true);
    expect(resolveHost).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledWith(
      'http://127.0.0.1:4567/hook',
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('records a DNS refusal on the delivery without calling fetch', async () => {
    const config = productionConfig();
    const subId = 'sub-dest-1';
    const stored = {
      ownerUserId: 'user-alex',
      connectionId: null,
      webhookUrl: 'https://hooks.example.test/hook',
      authType: 'hmac',
      filters: { eventTypes: ['card.created'] },
      active: true,
      createdAt: '2026-06-01T12:00:00.000Z',
      updatedAt: '2026-06-01T12:00:00.000Z',
      encryptedSecret: encryptSecret(SECRET, config),
    };
    const subs = new Map<string, Record<string, unknown>>([[subId, stored]]);
    const deliveries = new Map<string, Record<string, unknown>>();
    const events = new Map<string, Record<string, unknown>>();

    function docApi(store: Map<string, Record<string, unknown>>, id: string) {
      return {
        id,
        async get() {
          const data = store.get(id);
          return {
            exists: data !== undefined,
            id,
            data: () => (data === undefined ? undefined : { ...data }),
          };
        },
        async set(data: Record<string, unknown>, options?: { merge?: boolean }) {
          if (options?.merge === true) {
            store.set(id, { ...(store.get(id) ?? {}), ...data });
            return;
          }
          store.set(id, data);
        },
        async update(data: Record<string, unknown>) {
          store.set(id, { ...(store.get(id) ?? {}), ...data });
        },
      };
    }

    const db = {
      collection(name: string) {
        if (name === 'subscriptions') {
          return {
            where() {
              return this;
            },
            async get() {
              return {
                docs: [...subs.entries()].map(([id, data]) => ({
                  id,
                  data: () => ({ ...data }),
                })),
              };
            },
            doc(id: string) {
              return docApi(subs, id);
            },
          };
        }
        if (name === 'webhookDeliveries') {
          return { doc: (id: string) => docApi(deliveries, id) };
        }
        if (name === 'events') {
          return { doc: (id: string) => docApi(events, id) };
        }
        throw new Error(`unexpected collection ${name}`);
      },
    } as unknown as Firestore;

    const fetchFn = vi.fn();
    const warn = vi.fn();
    const summary = await dispatchEventWebhooks(EVENT, {
      db,
      config,
      fetchFn: fetchFn as unknown as typeof fetch,
      resolveHost: async () => ['10.0.0.5'],
      logger: { warn },
      now: () => now,
    });

    expect(summary).toEqual({ attempted: 1, succeeded: 0, failed: 1 });
    expect(fetchFn).not.toHaveBeenCalled();
    const delivery = deliveries.get(`${EVENT.id}_${subId}`);
    expect(delivery?.status).toBe('pending');
    expect(delivery?.lastError).toMatch(/resolved to non-public address "10.0.0.5"/);
    expect(JSON.stringify(delivery)).not.toContain(SECRET);
    expect(warn).toHaveBeenCalled();
  });
});
