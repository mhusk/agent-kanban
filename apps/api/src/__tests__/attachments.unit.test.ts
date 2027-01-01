import { describe, expect, it, vi } from 'vitest';
import type { Firestore } from 'firebase-admin/firestore';
import type { Storage } from 'firebase-admin/storage';
import { AttachmentSchema, CardSchema, type Attachment, type Card } from '@agent-kanban/shared';
import type { AppConfig } from '../config.js';
import { listCardAttachmentsHandler } from '../handlers/attachments.js';
import type { AuthContext } from '../types/express.js';

type Bucket = ReturnType<Storage['bucket']>;

const alex: AuthContext = {
  userId: 'user-alex',
  ownerUserId: 'user-alex',
  role: 'member',
  actorType: 'human',
  displayName: 'Alex Rivera',
  handle: 'alex',
  email: 'alex@example.test',
  workosUserId: null,
};

function makeCard(id: string): Card {
  return CardSchema.parse({
    id,
    title: 'Kitchen remodel',
    description: '',
    status: 'todo',
    tags: [],
    assignedUserIds: ['user-alex'],
    awareUserIds: [],
    visibleToUserIds: ['user-alex'],
    priorityScore: 50,
    priorityReason: null,
    due: null,
    dueFirm: false,
    dueHasTime: false,
    recurrence: null,
    links: [],
    checklists: [],
    commentCount: 0,
    archived: false,
    enteredStatusAt: '2026-05-01T12:00:00.000Z',
    lastTouchedAt: '2026-05-01T12:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-01T12:00:00.000Z',
    searchTokens: ['kitchen', 'remodel'],
    trelloUrl: null,
    trelloShortLink: null,
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
  });
}

function makeAttachment(
  overrides: Partial<Attachment> & {
    id: string;
    fileName: string;
    contentType: Attachment['contentType'];
  },
): Attachment {
  return AttachmentSchema.parse({
    cardId: 'card-1',
    storagePath: `cards/card-1/${overrides.id}/${overrides.fileName}`,
    size: 2048,
    uploadedBy: 'user-alex',
    createdAt: '2026-05-01T12:00:00.000Z',
    ...overrides,
  });
}

function createFakeDb(card: Card, attachments: Attachment[]): Firestore {
  const db = {
    collection(name: string) {
      if (name !== 'cards') {
        throw new Error(`Unexpected collection: ${name}`);
      }
      return {
        doc(id: string) {
          return {
            id,
            async get() {
              const found = id === card.id ? card : undefined;
              return {
                id,
                exists: found !== undefined,
                data: () => (found ? { ...found } : undefined),
              };
            },
            collection(sub: string) {
              if (sub !== 'attachments') {
                throw new Error(`Unexpected subcollection: ${sub}`);
              }
              return {
                orderBy() {
                  return {
                    async get() {
                      return {
                        docs: attachments.map((att) => ({
                          id: att.id,
                          data: () => ({ ...att }),
                        })),
                      };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  };
  return db as unknown as Firestore;
}

const prodLikeConfig = {
  isEmulator: false,
  isTest: false,
  webhookEncryptionKey: '0'.repeat(64),
} as unknown as AppConfig;

describe('listCardAttachmentsHandler', () => {
  it('preserves the exact attachment response shape and skips storage when includeDownloadUrls is omitted', async () => {
    const card = makeCard('card-1');
    const photo = makeAttachment({
      id: 'att-img-1',
      fileName: 'countertop.jpg',
      contentType: 'image/jpeg',
      createdAt: '2026-05-01T12:00:00.000Z',
    });
    const pdf = makeAttachment({
      id: 'att-pdf-1',
      fileName: 'quote.pdf',
      contentType: 'application/pdf',
      createdAt: '2026-05-01T12:01:00.000Z',
    });

    const getSignedUrl = vi.fn();
    const bucket = {
      name: 'test-bucket',
      file: vi.fn(() => ({ getSignedUrl })),
    } as unknown as Bucket;

    const result = await listCardAttachmentsHandler(alex, 'card-1', {
      db: createFakeDb(card, [photo, pdf]),
      bucket,
      config: prodLikeConfig,
    });

    expect(getSignedUrl).not.toHaveBeenCalled();
    expect(result.attachments).toEqual([photo, pdf]);
    for (const item of result.attachments) {
      expect('downloadUrl' in item).toBe(false);
      expect('downloadUrlExpiresAt' in item).toBe(false);
    }
  });

  it('mints signed read URLs in parallel for image attachments only when includeDownloadUrls is true', async () => {
    const card = makeCard('card-1');
    const photo1 = makeAttachment({
      id: 'att-img-1',
      fileName: 'before.jpg',
      contentType: 'image/jpeg',
      createdAt: '2026-05-01T12:00:00.000Z',
    });
    const photo2 = makeAttachment({
      id: 'att-img-2',
      fileName: 'after.png',
      contentType: 'image/png',
      createdAt: '2026-05-01T12:01:00.000Z',
    });
    const pdf = makeAttachment({
      id: 'att-pdf-1',
      fileName: 'invoice.pdf',
      contentType: 'application/pdf',
      createdAt: '2026-05-01T12:02:00.000Z',
    });

    let inFlight = 0;
    let maxConcurrent = 0;
    const requestedPaths: string[] = [];

    const bucket = {
      name: 'test-bucket',
      file(storagePath: string) {
        return {
          async getSignedUrl(opts: { action: string; expires: number }) {
            requestedPaths.push(storagePath);
            inFlight += 1;
            maxConcurrent = Math.max(maxConcurrent, inFlight);
            await Promise.resolve();
            try {
              expect(opts.action).toBe('read');
              return [`https://storage.example.test/${storagePath}?sig=ok`];
            } finally {
              inFlight -= 1;
            }
          },
        };
      },
    } as unknown as Bucket;

    const fixedNow = new Date('2026-05-01T15:00:00.000Z');
    const expectedExpiresAt = new Date(fixedNow.getTime() + 15 * 60 * 1000).toISOString();

    const result = await listCardAttachmentsHandler(alex, 'card-1', {
      db: createFakeDb(card, [photo1, photo2, pdf]),
      bucket,
      config: prodLikeConfig,
      now: () => fixedNow,
      includeDownloadUrls: true,
    });

    expect(maxConcurrent).toBe(2);
    expect(requestedPaths).toEqual([photo1.storagePath, photo2.storagePath]);
    expect(result.attachments).toEqual([
      {
        ...photo1,
        downloadUrl: `https://storage.example.test/${photo1.storagePath}?sig=ok`,
        downloadUrlExpiresAt: expectedExpiresAt,
      },
      {
        ...photo2,
        downloadUrl: `https://storage.example.test/${photo2.storagePath}?sig=ok`,
        downloadUrlExpiresAt: expectedExpiresAt,
      },
      pdf,
    ]);
    expect('downloadUrl' in result.attachments[2]!).toBe(false);
    expect('downloadUrlExpiresAt' in result.attachments[2]!).toBe(false);
  });

  it('skips storage calls when includeDownloadUrls is true but no image attachments exist', async () => {
    const card = makeCard('card-1');
    const pdf = makeAttachment({
      id: 'att-pdf-1',
      fileName: 'manual.pdf',
      contentType: 'application/pdf',
    });

    const fileSpy = vi.fn();
    const bucket = {
      name: 'test-bucket',
      file: fileSpy,
    } as unknown as Bucket;

    const result = await listCardAttachmentsHandler(alex, 'card-1', {
      db: createFakeDb(card, [pdf]),
      bucket,
      config: prodLikeConfig,
      includeDownloadUrls: true,
    });

    expect(fileSpy).not.toHaveBeenCalled();
    expect(result.attachments).toEqual([pdf]);
  });
});
