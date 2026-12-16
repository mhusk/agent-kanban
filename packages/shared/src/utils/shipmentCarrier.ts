const UPS_TRACKING = /^1Z[A-Z0-9]{16}$/;

/**
 * Guess a carrier from a tracking number.
 * UPS is `1Z` plus 16 letters or digits.
 * FedEx is 12 or 15 digits, or 20 digits that do not start with 9.
 * USPS is 21 or 22 digits, or 20 digits that start with 9.
 * Any other shape is null. This never returns `other`.
 */
export function detectShipmentCarrier(trackingNumber: string): 'usps' | 'ups' | 'fedex' | null {
  const value = trackingNumber.trim().toUpperCase();
  if (UPS_TRACKING.test(value)) {
    return 'ups';
  }
  if (/^\d{12}$/.test(value) || /^\d{15}$/.test(value)) {
    return 'fedex';
  }
  if (/^\d{21,22}$/.test(value)) {
    return 'usps';
  }
  if (/^\d{20}$/.test(value)) {
    return value.startsWith('9') ? 'usps' : 'fedex';
  }
  return null;
}
