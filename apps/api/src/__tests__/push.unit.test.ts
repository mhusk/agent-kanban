import { describe, expect, it } from 'vitest';
import type { Firestore } from 'firebase-admin/firestore';
import { isPushConfigured, readConfig } from '../config.js';
import { getPushConfig, hashPushEndpoint } from '../services/webPush.js';

describe('Push config & endpoint hashing', () => {
  it('detects when VAPID and origin configuration is complete', () => {
    const emptyConfig = readConfig({});
    expect(isPushConfigured(emptyConfig)).toBe(false);

    const partialConfig = readConfig({
      VAPID_PUBLIC_KEY: 'test-public-key',
      VAPID_PRIVATE_KEY: 'test-private-key',
      VAPID_SUBJECT: 'mailto:push@example.test',
    });
    expect(isPushConfigured(partialConfig)).toBe(false);

    const fullConfig = readConfig({
      VAPID_PUBLIC_KEY: 'test-public-key',
      VAPID_PRIVATE_KEY: 'test-private-key',
      VAPID_SUBJECT: 'mailto:push@example.test',
      PUBLIC_APP_ORIGIN: 'https://app.example.test/',
    });
    expect(isPushConfigured(fullConfig)).toBe(true);
    expect(fullConfig.publicAppOrigin).toBe('https://app.example.test');
  });

  it('hashes push endpoints deterministically as SHA-256 hex', () => {
    const hash1 = hashPushEndpoint('https://push.example.test/sub/one');
    const hash2 = hashPushEndpoint('https://push.example.test/sub/one');
    const hash3 = hashPushEndpoint('https://push.example.test/sub/two');

    expect(hash1).toMatch(/^[a-f0-9]{64}$/);
    expect(hash1).toBe(hash2);
    expect(hash1).not.toBe(hash3);
  });

  it('returns configured publicKey without exposing vapidPrivateKey or endpoints', async () => {
    const fakeDb = {
      collection(name: string) {
        if (name === 'pushSubscriptions') {
          return {
            where() {
              return {
                async get() {
                  return { size: 2 };
                },
              };
            },
          };
        }
        return {
          doc() {
            return {
              async get() {
                return {
                  exists: true,
                  data: () => ({ unreadCount: 4, updatedAt: '2026-06-01T12:00:00.000Z' }),
                };
              },
            };
          },
        };
      },
    } as unknown as Firestore;

    const configured = readConfig({
      VAPID_PUBLIC_KEY: 'test-public-key-value',
      VAPID_PRIVATE_KEY: 'test-private-key-secret',
      VAPID_SUBJECT: 'mailto:push@example.test',
      PUBLIC_APP_ORIGIN: 'https://app.example.test',
    });

    const response = await getPushConfig(
      { userId: 'user-alex' },
      { db: fakeDb, config: configured },
    );

    expect(response).toEqual({
      configured: true,
      publicKey: 'test-public-key-value',
      subscriptionCount: 2,
      unreadCount: 4,
    });
    expect(JSON.stringify(response)).not.toContain('test-private-key-secret');
  });
});
