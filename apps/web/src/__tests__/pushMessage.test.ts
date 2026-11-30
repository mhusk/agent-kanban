import { describe, expect, it } from 'vitest';
import {
  buildDeclarativePushPayload,
  DECLARATIVE_WEB_PUSH_MARKER,
  FALLBACK_PUSH_BODY,
  FALLBACK_PUSH_TITLE,
  MAX_WEB_PUSH_PAYLOAD_BYTES,
  parseDeclarativePushPayload,
  utf8ByteLength,
} from '../lib/pushMessage.js';

describe('pushMessage declarative payload builder and parser', () => {
  it('builds and parses a valid declarative push payload', () => {
    const payload = buildDeclarativePushPayload({
      title: 'Due soon',
      body: 'Return library books',
      navigate: 'https://app.example.test/cards/card-123',
      tag: 'due-card123',
      lang: 'en',
      appBadge: 2,
    });

    expect(payload).toEqual({
      web_push: DECLARATIVE_WEB_PUSH_MARKER,
      notification: {
        title: 'Due soon',
        body: 'Return library books',
        navigate: 'https://app.example.test/cards/card-123',
        tag: 'due-card123',
        lang: 'en',
      },
      app_badge: 2,
    });

    expect(parseDeclarativePushPayload(JSON.stringify(payload))).toEqual({
      title: 'Due soon',
      body: 'Return library books',
      navigate: 'https://app.example.test/cards/card-123',
      tag: 'due-card123',
      lang: 'en',
      appBadge: 2,
      isFallback: false,
    });
  });

  it('rejects non-absolute navigate URLs and empty titles when building', () => {
    expect(() =>
      buildDeclarativePushPayload({
        title: 'Due soon',
        body: 'Test',
        navigate: '/cards/card-123',
      }),
    ).toThrow(/absolute http\(s\) URL/i);

    expect(() =>
      buildDeclarativePushPayload({
        title: 'Due soon',
        body: 'Test',
        navigate: 'javascript:alert(1)',
      }),
    ).toThrow(/absolute http\(s\) URL/i);

    expect(() =>
      buildDeclarativePushPayload({
        title: '   ',
        body: 'Test',
        navigate: 'https://app.example.test/cards/card-123',
      }),
    ).toThrow(/title/i);
  });

  it('returns fallback notification on malformed JSON, wrong marker, missing title, or non-absolute navigate', () => {
    const expectedFallback = {
      title: FALLBACK_PUSH_TITLE,
      body: FALLBACK_PUSH_BODY,
      navigate: '/',
      isFallback: true,
    };

    expect(parseDeclarativePushPayload('{not-valid-json')).toEqual(expectedFallback);
    expect(
      parseDeclarativePushPayload(
        JSON.stringify({
          web_push: 9999,
          notification: { title: 'Due soon', navigate: 'https://app.example.test/' },
        }),
      ),
    ).toEqual(expectedFallback);
    expect(
      parseDeclarativePushPayload(
        JSON.stringify({
          web_push: 8030,
          notification: { title: '   ', navigate: 'https://app.example.test/' },
        }),
      ),
    ).toEqual(expectedFallback);
    expect(
      parseDeclarativePushPayload(
        JSON.stringify({
          web_push: 8030,
          notification: { title: 'Due soon', navigate: '/cards/card-123' },
        }),
      ),
    ).toEqual(expectedFallback);
    expect(
      parseDeclarativePushPayload(
        JSON.stringify({
          web_push: 8030,
          notification: { title: 'Due soon', navigate: 'javascript:alert(1)' },
        }),
      ),
    ).toEqual(expectedFallback);
  });

  it('truncates long ASCII and multi-byte UTF-8 bodies to stay within 3993 bytes without splitting surrogate pairs', () => {
    const longAsciiBody = 'A'.repeat(5000);
    const asciiPayload = buildDeclarativePushPayload({
      title: 'Overdue',
      body: longAsciiBody,
      navigate: 'https://app.example.test/cards/card-ascii',
      tag: 'overdue-ascii',
      lang: 'en',
      appBadge: 12,
    });
    const asciiJson = JSON.stringify(asciiPayload);
    expect(utf8ByteLength(asciiJson)).toBeLessThanOrEqual(MAX_WEB_PUSH_PAYLOAD_BYTES);
    expect(asciiPayload.notification.body?.endsWith('…')).toBe(true);

    // 4-byte emoji characters (surrogate pairs in UTF-16)
    const longEmojiBody = '🛒'.repeat(1500);
    const emojiPayload = buildDeclarativePushPayload({
      title: 'Due soon',
      body: longEmojiBody,
      navigate: 'https://app.example.test/cards/card-emoji',
      tag: 'due-emoji',
      lang: 'en',
      appBadge: 1,
    });
    const emojiJson = JSON.stringify(emojiPayload);
    expect(utf8ByteLength(emojiJson)).toBeLessThanOrEqual(MAX_WEB_PUSH_PAYLOAD_BYTES);
    const body = emojiPayload.notification.body ?? '';
    expect(body.endsWith('…')).toBe(true);
    // Ensure no lone UTF-16 surrogates remain (TextEncoder replaces lone surrogates with U+FFFD)
    expect(new TextDecoder().decode(new TextEncoder().encode(body))).toBe(body);
  });
});
