import { z } from 'zod';
import { IsoDateOnlySchema, IsoDateTimeSchema, NoteSchema } from './common.js';
import { detectShipmentCarrier } from '../utils/shipmentCarrier.js';

export const MAX_SHIPMENTS_PER_CARD = 10;
export const MAX_TRACKING_NUMBER_LENGTH = 64;
export const MAX_SHIPMENT_LABEL_LENGTH = 80;
export const MAX_SHIPMENT_EVENT_LENGTH = 200;

export const AMAZON_TBA_TRACKING_MESSAGE = 'Amazon TBA tracking numbers are not supported';
export const TRACKING_NUMBER_CHARSET_MESSAGE =
  'Tracking number must contain only letters, digits, and hyphens';

const AMAZON_TBA_TRACKING = /^TBA\d+$/;
const TRACKING_NUMBER_CHARSET = /^[A-Z0-9-]+$/;

export const ShipmentCarrierSchema = z.enum(['usps', 'ups', 'fedex', 'other']);
export type ShipmentCarrier = z.infer<typeof ShipmentCarrierSchema>;

export const ShipmentStatusSchema = z.enum([
  'pending',
  'in_transit',
  'out_for_delivery',
  'delivered',
  'exception',
  'unknown',
]);
export type ShipmentStatus = z.infer<typeof ShipmentStatusSchema>;

export const ShipmentOnDeliveredSchema = z.enum(['note', 'complete']);
export type ShipmentOnDelivered = z.infer<typeof ShipmentOnDeliveredSchema>;

export const ShipmentTrackingStateSchema = z.enum(['pending', 'tracked', 'untracked', 'error']);
export type ShipmentTrackingState = z.infer<typeof ShipmentTrackingStateSchema>;

/** Ship24 `statusMilestone` values. Stored beside the coarser `status` field. */
export const Ship24MilestoneSchema = z.enum([
  'pending',
  'info_received',
  'in_transit',
  'out_for_delivery',
  'failed_attempt',
  'available_for_pickup',
  'delivered',
  'exception',
]);
export type Ship24Milestone = z.infer<typeof Ship24MilestoneSchema>;

export const MAX_SHIPMENT_HANDLED_KEYS = 32;
export const MAX_TRACKING_ERROR_LENGTH = 200;
export const MAX_SHIPMENT_EVENT_LOCATION_LENGTH = 160;
export const MAX_SHIPMENT_EVENT_TIME_LENGTH = 40;

export const ShipmentEventObjectSchema = z.object({
  description: z.string().trim().min(1).max(MAX_SHIPMENT_EVENT_LENGTH),
  location: z.string().trim().min(1).max(MAX_SHIPMENT_EVENT_LOCATION_LENGTH).nullable(),
  time: z.string().trim().min(1).max(MAX_SHIPMENT_EVENT_TIME_LENGTH).nullable(),
});
export type ShipmentEventObject = z.infer<typeof ShipmentEventObjectSchema>;

/**
 * Agent writes still store a short string. Provider sync stores description, location, and time.
 * Older documents keep the string.
 */
export const ShipmentLastEventSchema = z
  .union([z.string().trim().min(1).max(MAX_SHIPMENT_EVENT_LENGTH), ShipmentEventObjectSchema])
  .nullable();
export type ShipmentLastEvent = z.infer<typeof ShipmentLastEventSchema>;

export const TrackingNumberSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_TRACKING_NUMBER_LENGTH)
  .transform((value) => value.toUpperCase())
  .refine((value) => TRACKING_NUMBER_CHARSET.test(value), {
    message: TRACKING_NUMBER_CHARSET_MESSAGE,
  })
  .refine((value) => !AMAZON_TBA_TRACKING.test(value), {
    message: AMAZON_TBA_TRACKING_MESSAGE,
  });

export const ShipmentSchema = z.object({
  trackingNumber: TrackingNumberSchema,
  carrier: ShipmentCarrierSchema.nullable(),
  label: z.string().trim().min(1).max(MAX_SHIPMENT_LABEL_LENGTH).nullable(),
  followEta: z.boolean(),
  onDelivered: ShipmentOnDeliveredSchema,
  status: ShipmentStatusSchema,
  statusLabel: z.string().trim().min(1).max(80).nullable().default(null),
  statusMilestone: Ship24MilestoneSchema.nullable().default(null),
  estimatedDelivery: IsoDateOnlySchema.nullable(),
  lastEvent: ShipmentLastEventSchema,
  lastCheckedAt: IsoDateTimeSchema.nullable(),
  lastSyncedAt: IsoDateTimeSchema.nullable().default(null),
  trackerId: z.string().trim().min(1).max(100).nullable().default(null),
  trackingState: ShipmentTrackingStateSchema.default('pending'),
  trackingError: z.string().trim().min(1).max(MAX_TRACKING_ERROR_LENGTH).nullable().default(null),
  handledKeys: z
    .array(z.string().trim().min(1).max(180))
    .max(MAX_SHIPMENT_HANDLED_KEYS)
    .default([]),
  addedAt: IsoDateTimeSchema,
  addedBy: z.string().trim().min(1).max(120).nullable(),
});
export type Shipment = z.infer<typeof ShipmentSchema>;

export function rejectDuplicateShipments(
  shipments: ReadonlyArray<{ trackingNumber: string }>,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  shipments.forEach((shipment, index) => {
    if (seen.has(shipment.trackingNumber)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Duplicate tracking number',
        path: [index, 'trackingNumber'],
      });
      return;
    }
    seen.add(shipment.trackingNumber);
  });
}

export const ShipmentsSchema = z
  .array(ShipmentSchema)
  .max(MAX_SHIPMENTS_PER_CARD)
  .superRefine(rejectDuplicateShipments)
  .default([]);

export const AddCardShipmentInputSchema = z
  .object({
    trackingNumber: TrackingNumberSchema,
    carrier: ShipmentCarrierSchema.nullable().optional(),
    label: z.string().trim().min(1).max(MAX_SHIPMENT_LABEL_LENGTH).optional(),
    followEta: z.boolean().optional().default(false),
    onDelivered: ShipmentOnDeliveredSchema.optional().default('note'),
    status: ShipmentStatusSchema.optional().default('pending'),
    estimatedDelivery: IsoDateOnlySchema.nullable().optional().default(null),
    lastEvent: z
      .string()
      .trim()
      .min(1)
      .max(MAX_SHIPMENT_EVENT_LENGTH)
      .nullable()
      .optional()
      .default(null),
    ifUpdatedAt: IsoDateTimeSchema.optional(),
    note: NoteSchema.optional(),
  })
  .strict()
  .transform((input) => ({
    trackingNumber: input.trackingNumber,
    carrier:
      input.carrier === undefined ? detectShipmentCarrier(input.trackingNumber) : input.carrier,
    label: input.label ?? null,
    followEta: input.followEta,
    onDelivered: input.onDelivered,
    status: input.status,
    estimatedDelivery: input.estimatedDelivery,
    lastEvent: input.lastEvent,
    ifUpdatedAt: input.ifUpdatedAt,
    note: input.note,
  }));
export type AddCardShipmentInput = z.infer<typeof AddCardShipmentInputSchema>;

export const RemoveCardShipmentInputSchema = z
  .object({
    trackingNumber: TrackingNumberSchema,
    ifUpdatedAt: IsoDateTimeSchema.optional(),
    note: NoteSchema.optional(),
  })
  .strict();
export type RemoveCardShipmentInput = z.infer<typeof RemoveCardShipmentInputSchema>;
