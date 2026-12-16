import { isValidIsoDateOnly } from '../schemas/common.js';
import {
  MAX_SHIPMENT_EVENT_LENGTH,
  MAX_SHIPMENT_EVENT_LOCATION_LENGTH,
  MAX_SHIPMENT_EVENT_TIME_LENGTH,
  MAX_SHIPMENT_HANDLED_KEYS,
  ShipmentSchema,
  type Shipment,
  type ShipmentCarrier,
  type ShipmentEventObject,
  type ShipmentStatus,
  type Ship24Milestone,
} from '../schemas/shipment.js';

/** Free per-shipment plan: 10 new trackers each UTC month. */
export const SHIP24_MONTHLY_TRACKER_CAP = 10;

export const SHIP24_UNTRACKED_CAP_REASON = 'Monthly Ship24 tracker limit reached';
export const SHIP24_UNTRACKED_UNCONFIGURED_REASON = 'Ship24 is not configured';
export const SHIP24_UNTRACKED_LENGTH_REASON = 'Tracking number cannot be sent to Ship24';
export const SHIP24_TRACKER_ERROR_REASON = 'Ship24 tracker was not created';

const DELIVERED_KEY = 'delivered';

const MILESTONE_LABELS: Record<Ship24Milestone, string> = {
  pending: 'Pending',
  info_received: 'Info received',
  in_transit: 'In transit',
  out_for_delivery: 'Out for delivery',
  failed_attempt: 'Failed attempt',
  available_for_pickup: 'Available for pickup',
  delivered: 'Delivered',
  exception: 'Exception',
};

const MILESTONES = new Set<string>(Object.keys(MILESTONE_LABELS));

export interface MappedShip24Status {
  status: ShipmentStatus;
  statusLabel: string;
  milestone: Ship24Milestone;
}

/**
 * Maps a Ship24 `statusMilestone` onto the card shipment.
 * `status` stays on the existing shipment enum. `statusLabel` keeps the milestone name.
 */
export function mapShip24Status(milestone: string): MappedShip24Status | null {
  if (!MILESTONES.has(milestone)) {
    return null;
  }
  const known = milestone as Ship24Milestone;
  return {
    status: coarseStatus(known),
    statusLabel: MILESTONE_LABELS[known],
    milestone: known,
  };
}

function coarseStatus(milestone: Ship24Milestone): ShipmentStatus {
  switch (milestone) {
    case 'pending':
    case 'info_received':
      return 'pending';
    case 'in_transit':
      return 'in_transit';
    case 'out_for_delivery':
    case 'available_for_pickup':
      return 'out_for_delivery';
    case 'delivered':
      return 'delivered';
    case 'failed_attempt':
    case 'exception':
      return 'exception';
    default: {
      const unsupported: never = milestone;
      return unsupported;
    }
  }
}

/** Courier code hint for `POST /trackers`. Unknown carriers omit the hint. */
export function ship24CourierCode(carrier: ShipmentCarrier | null): string | null {
  switch (carrier) {
    case 'usps':
      return 'us-post';
    case 'ups':
      return 'ups';
    case 'fedex':
      return 'fedex';
    case 'other':
    case null:
      return null;
    default: {
      const unsupported: never = carrier;
      return unsupported;
    }
  }
}

export function trackerCapDecision(
  currentCount: number,
  cap: number = SHIP24_MONTHLY_TRACKER_CAP,
): 'reserve' | 'untracked' {
  if (!Number.isInteger(currentCount) || currentCount < 0 || !Number.isInteger(cap) || cap < 1) {
    return 'untracked';
  }
  return currentCount < cap ? 'reserve' : 'untracked';
}

/** Ship24 accepts tracking numbers of 5 to 50 characters. */
export function canSendTrackingNumber(trackingNumber: string): boolean {
  return trackingNumber.length >= 5 && trackingNumber.length <= 50;
}

export function parseShip24DeliveryDate(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(value.trim());
  if (!match?.[1] || !isValidIsoDateOnly(match[1])) {
    return null;
  }
  return match[1];
}

export interface Ship24EventSnapshot {
  eventId: string | null;
  description: string | null;
  location: string | null;
  time: string | null;
  milestone: Ship24Milestone | null;
}

export interface Ship24Snapshot {
  trackerId: string | null;
  trackingNumber: string | null;
  milestone: Ship24Milestone | null;
  /** True when the payload included `delivery.estimatedDeliveryDate`, even if it was null. */
  estimatedDeliveryPresent: boolean;
  estimatedDelivery: string | null;
  event: Ship24EventSnapshot | null;
}

export interface ShipmentSyncPlan {
  shipment: Shipment;
  changed: boolean;
  /** YYYY-MM-DD to store as the card due, or null to leave the due alone. */
  dueDate: string | null;
  comments: string[];
  complete: boolean;
}

export function planShipmentSync(
  shipment: Shipment,
  snapshot: Ship24Snapshot,
  syncedAt: string,
): ShipmentSyncPlan {
  const statusSource = snapshot.milestone ?? snapshot.event?.milestone ?? null;
  const mapped = statusSource === null ? null : mapShip24Status(statusSource);
  const nextEstimated = snapshot.estimatedDeliveryPresent
    ? snapshot.estimatedDelivery
    : shipment.estimatedDelivery;
  const nextEvent = snapshot.event?.description
    ? toStoredEvent(snapshot.event)
    : shipment.lastEvent;

  const keys = new Set(shipment.handledKeys);
  const comments: string[] = [];
  const name = packageName(shipment);
  const oldEta = shipment.estimatedDelivery;
  if (oldEta !== null && nextEstimated !== null && nextEstimated > oldEta) {
    const delayKey = `delay:${oldEta}:${nextEstimated}`;
    if (!keys.has(delayKey)) {
      keys.add(delayKey);
      comments.push(`ETA for ${name} moved from ${oldEta} to ${nextEstimated}.`);
    }
  }

  const alertMilestone = alertMilestoneOf(snapshot);
  if (alertMilestone !== null) {
    const eventKey = alertKey(alertMilestone, snapshot.event);
    if (!keys.has(eventKey)) {
      keys.add(eventKey);
      const detail = snapshot.event?.description
        ? `: ${clip(snapshot.event.description, 160)}`
        : '';
      comments.push(
        alertMilestone === 'failed_attempt'
          ? `Delivery attempt failed for ${name}${detail}.`
          : `Shipment exception for ${name}${detail}.`,
      );
    }
  }

  let complete = false;
  const delivered = mapped?.milestone === 'delivered';
  if (delivered && !keys.has(DELIVERED_KEY)) {
    keys.add(DELIVERED_KEY);
    if (shipment.onDelivered === 'complete') {
      complete = true;
    } else {
      comments.push(`${name} was delivered.`);
    }
  }

  const dueDate =
    !complete && shipment.followEta && nextEstimated !== null && nextEstimated !== oldEta
      ? nextEstimated
      : null;

  const next = ShipmentSchema.parse({
    ...shipment,
    status: mapped?.status ?? shipment.status,
    statusLabel: mapped?.statusLabel ?? shipment.statusLabel,
    statusMilestone: mapped?.milestone ?? shipment.statusMilestone,
    estimatedDelivery: nextEstimated,
    lastEvent: nextEvent,
    lastCheckedAt: syncedAt,
    lastSyncedAt: syncedAt,
    handledKeys: trimHandledKeys([...keys]),
  });

  const dataChanged = shipmentContentChanged(shipment, next);
  if (!dataChanged && comments.length === 0 && !complete && dueDate === null) {
    return {
      shipment,
      changed: false,
      dueDate: null,
      comments: [],
      complete: false,
    };
  }

  return {
    shipment: next,
    changed: true,
    dueDate,
    comments,
    complete,
  };
}

export function parseShip24TrackingRecord(raw: unknown): Ship24Snapshot | null {
  const record = asRecord(raw);
  if (record === null) {
    return null;
  }
  const tracker = asRecord(record.tracker);
  const shipment = asRecord(record.shipment);
  const trackerId = nonEmptyString(tracker?.trackerId);
  const trackingNumber = nonEmptyString(tracker?.trackingNumber)?.toUpperCase() ?? null;
  if (trackerId === null && trackingNumber === null) {
    return null;
  }
  const delivery = asRecord(shipment?.delivery);
  const estimatedDeliveryPresent =
    delivery !== null && Object.prototype.hasOwnProperty.call(delivery, 'estimatedDeliveryDate');
  const events = Array.isArray(record.events) ? record.events : [];
  return {
    trackerId,
    trackingNumber,
    milestone: readMilestone(shipment?.statusMilestone),
    estimatedDeliveryPresent,
    estimatedDelivery: estimatedDeliveryPresent
      ? parseShip24DeliveryDate(delivery?.estimatedDeliveryDate)
      : null,
    event: pickLatestEvent(events),
  };
}

/** Webhook bodies without a `trackings` array, including test pings, yield no snapshots. */
export function parseShip24WebhookPayload(raw: unknown): Ship24Snapshot[] {
  const record = asRecord(raw);
  if (record === null || !Array.isArray(record.trackings)) {
    return [];
  }
  const snapshots: Ship24Snapshot[] = [];
  for (const item of record.trackings) {
    const parsed = parseShip24TrackingRecord(item);
    if (parsed !== null) {
      snapshots.push(parsed);
    }
  }
  return snapshots;
}

export function readShip24ResultTrackings(body: unknown): Ship24Snapshot[] {
  const record = asRecord(body);
  const data = asRecord(record?.data);
  if (data === null || !Array.isArray(data.trackings)) {
    return [];
  }
  return parseShip24WebhookPayload({ trackings: data.trackings });
}

export function readCreatedTrackerId(body: unknown): string | null {
  const record = asRecord(body);
  const data = asRecord(record?.data);
  const tracker = asRecord(data?.tracker);
  return nonEmptyString(tracker?.trackerId);
}

export function readShip24ErrorCode(body: unknown): string | null {
  const record = asRecord(body);
  if (record === null || !Array.isArray(record.errors)) {
    return null;
  }
  const first = asRecord(record.errors[0]);
  const code = nonEmptyString(first?.code);
  if (code === null || !/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(code)) {
    return null;
  }
  return code;
}

function alertMilestoneOf(snapshot: Ship24Snapshot): 'failed_attempt' | 'exception' | null {
  if (snapshot.milestone === 'failed_attempt' || snapshot.milestone === 'exception') {
    return snapshot.milestone;
  }
  if (snapshot.event?.milestone === 'failed_attempt' || snapshot.event?.milestone === 'exception') {
    return snapshot.event.milestone;
  }
  return null;
}

function packageName(shipment: Shipment): string {
  if (shipment.label !== null) {
    return `${shipment.label} (${shipment.trackingNumber})`;
  }
  return shipment.trackingNumber;
}

function alertKey(
  milestone: 'failed_attempt' | 'exception',
  event: Ship24EventSnapshot | null,
): string {
  const raw = event?.eventId
    ? `event:${event.eventId}`
    : `event:${milestone}:${event?.time ?? ''}:${event?.description ?? ''}`;
  return raw.length <= 180 ? raw : raw.slice(0, 180);
}

function toStoredEvent(event: Ship24EventSnapshot): ShipmentEventObject {
  return {
    description: clip(event.description ?? 'Update', MAX_SHIPMENT_EVENT_LENGTH),
    location:
      event.location === null ? null : clip(event.location, MAX_SHIPMENT_EVENT_LOCATION_LENGTH),
    time: event.time === null ? null : clip(event.time, MAX_SHIPMENT_EVENT_TIME_LENGTH),
  };
}

function trimHandledKeys(keys: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(key);
  }
  if (unique.length <= MAX_SHIPMENT_HANDLED_KEYS) {
    return unique;
  }
  const delivered = unique.filter((key) => key === DELIVERED_KEY);
  const rest = unique.filter((key) => key !== DELIVERED_KEY);
  const room = MAX_SHIPMENT_HANDLED_KEYS - delivered.length;
  return [...rest.slice(Math.max(0, rest.length - room)), ...delivered];
}

function shipmentContentChanged(before: Shipment, after: Shipment): boolean {
  return (
    before.status !== after.status ||
    before.statusLabel !== after.statusLabel ||
    before.statusMilestone !== after.statusMilestone ||
    before.estimatedDelivery !== after.estimatedDelivery ||
    !sameLastEvent(before.lastEvent, after.lastEvent) ||
    before.handledKeys.join('\n') !== after.handledKeys.join('\n')
  );
}

function sameLastEvent(left: Shipment['lastEvent'], right: Shipment['lastEvent']): boolean {
  if (left === right) {
    return true;
  }
  if (left === null || right === null || typeof left === 'string' || typeof right === 'string') {
    return false;
  }
  return (
    left.description === right.description &&
    left.location === right.location &&
    left.time === right.time
  );
}

function pickLatestEvent(events: readonly unknown[]): Ship24EventSnapshot | null {
  let best: { order: number; event: Ship24EventSnapshot } | null = null;
  for (let index = 0; index < events.length; index += 1) {
    const record = asRecord(events[index]);
    if (record === null) {
      continue;
    }
    const description = nonEmptyString(record.status);
    const event: Ship24EventSnapshot = {
      eventId: nonEmptyString(record.eventId),
      description,
      location: nonEmptyString(record.location),
      time: nonEmptyString(record.occurrenceDatetime),
      milestone: readMilestone(record.statusMilestone),
    };
    if (
      event.eventId === null &&
      event.description === null &&
      event.location === null &&
      event.time === null &&
      event.milestone === null
    ) {
      continue;
    }
    const order =
      typeof record.order === 'number' && Number.isFinite(record.order) ? record.order : index;
    if (best === null || order >= best.order) {
      best = { order, event };
    }
  }
  return best === null ? null : best.event;
}

function readMilestone(value: unknown): Ship24Milestone | null {
  if (typeof value !== 'string' || !MILESTONES.has(value)) {
    return null;
  }
  return value as Ship24Milestone;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function clip(value: string, maxLength: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxLength) {
    return trimmed;
  }
  return trimmed.slice(0, maxLength);
}
