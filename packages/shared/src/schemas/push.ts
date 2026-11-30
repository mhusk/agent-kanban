import { z } from 'zod';
import { EntityIdSchema, HttpsUrlSchema, IsoDateTimeSchema } from './common.js';

export const PushEndpointUrlSchema = HttpsUrlSchema.refine(
  (value) => value.length <= 2048,
  'Endpoint URL must be 2048 characters or fewer',
);

export const PushSubscriptionKeysSchema = z
  .object({
    p256dh: z.string().trim().min(1).max(512),
    auth: z.string().trim().min(1).max(512),
  })
  .strict();
export type PushSubscriptionKeys = z.infer<typeof PushSubscriptionKeysSchema>;

export const CreatePushSubscriptionInputSchema = z
  .object({
    endpoint: PushEndpointUrlSchema,
    keys: PushSubscriptionKeysSchema,
    expirationTime: z.number().finite().nullable().optional().default(null),
  })
  .strict();
export type CreatePushSubscriptionInput = z.infer<typeof CreatePushSubscriptionInputSchema>;

export const DeletePushSubscriptionInputSchema = z
  .object({
    endpoint: PushEndpointUrlSchema,
  })
  .strict();
export type DeletePushSubscriptionInput = z.infer<typeof DeletePushSubscriptionInputSchema>;

export const PushConfigResponseSchema = z.object({
  configured: z.boolean(),
  publicKey: z.string().trim().min(1).nullable(),
  subscriptionCount: z.number().int().min(0),
  unreadCount: z.number().int().min(0),
});
export type PushConfigResponse = z.infer<typeof PushConfigResponseSchema>;

export const PushSubscriptionRecordSchema = z.object({
  id: EntityIdSchema,
  ownerUserId: EntityIdSchema,
  endpoint: PushEndpointUrlSchema,
  p256dh: z.string().trim().min(1).max(512),
  auth: z.string().trim().min(1).max(512),
  expirationTime: z.number().finite().nullable().default(null),
  createdAt: IsoDateTimeSchema,
  updatedAt: IsoDateTimeSchema,
});
export type PushSubscriptionRecord = z.infer<typeof PushSubscriptionRecordSchema>;

export const PushStateSchema = z.object({
  unreadCount: z.number().int().min(0).default(0),
  updatedAt: IsoDateTimeSchema,
});
export type PushState = z.infer<typeof PushStateSchema>;
