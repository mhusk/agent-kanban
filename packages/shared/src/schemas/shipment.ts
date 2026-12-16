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
  estimatedDelivery: IsoDateOnlySchema.nullable(),
  lastEvent: z.string().trim().min(1).max(MAX_SHIPMENT_EVENT_LENGTH).nullable(),
  lastCheckedAt: IsoDateTimeSchema.nullable(),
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
