import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * Webhook destinations must name a public internet host.
 * Create and update use the literal check. Delivery also resolves DNS and
 * refuses the attempt when any answer is non-public.
 * Emulator and test mode still allow http://127.0.0.1 and http://localhost.
 */

const REJECTION_HINT =
  'Use an https URL on a public internet host. Localhost, .local, .internal, .localhost, metadata.google.internal, credentials, and private, loopback, link-local, CGNAT, multicast, or unspecified addresses (including IPv4-mapped IPv6) are not allowed.';

const IPV4_NON_PUBLIC_SUBNETS: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const IPV6_NON_PUBLIC_SUBNETS: ReadonlyArray<readonly [string, number]> = [
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['100::', 64],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
  ['2001::', 32],
  ['2001:2::', 48],
  ['2001:10::', 28],
  ['2001:db8::', 32],
];

const NON_PUBLIC_IPS = new BlockList();
for (const [address, prefix] of IPV4_NON_PUBLIC_SUBNETS) {
  NON_PUBLIC_IPS.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of IPV6_NON_PUBLIC_SUBNETS) {
  NON_PUBLIC_IPS.addSubnet(address, prefix, 'ipv6');
}

export type WebhookHostResolver = (hostname: string) => Promise<readonly string[]>;

export interface WebhookDestinationOptions {
  allowLoopbackHttp?: boolean;
  resolveHost?: WebhookHostResolver;
}

function rejectWebhookUrl(problem: string): string {
  return `Webhook URL rejected: ${problem} ${REJECTION_HINT}`;
}

export function normalizeWebhookHostname(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return host;
}

function isSpecialUseHostname(host: string): boolean {
  if (
    host.length === 0 ||
    host === 'localhost' ||
    host === 'localhost.localdomain' ||
    host === 'local' ||
    host === 'internal'
  ) {
    return true;
  }
  return host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal');
}

function isDevLoopbackHttp(url: URL): boolean {
  if (url.protocol !== 'http:') {
    return false;
  }
  const host = normalizeWebhookHostname(url.hostname);
  return host === 'localhost' || host === '127.0.0.1';
}

function groupsToIpv4(high: number, low: number): string {
  return `${(high >>> 8) & 0xff}.${high & 0xff}.${(low >>> 8) & 0xff}.${low & 0xff}`;
}

/**
 * Expands an IPv6 address to eight 16-bit groups.
 * Dotted IPv4 tails are converted before expansion.
 */
function expandIpv6Groups(address: string): number[] | null {
  const zoneAt = address.indexOf('%');
  let textual = zoneAt === -1 ? address : address.slice(0, zoneAt);
  if (textual.includes('.')) {
    const lastColon = textual.lastIndexOf(':');
    if (lastColon === -1) {
      return null;
    }
    const dotted = textual.slice(lastColon + 1);
    if (isIP(dotted) !== 4) {
      return null;
    }
    const octets = dotted.split('.').map((part) => Number(part));
    if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) {
      return null;
    }
    const high = ((octets[0]! << 8) | octets[1]!).toString(16);
    const low = ((octets[2]! << 8) | octets[3]!).toString(16);
    textual = `${textual.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = textual.split('::');
  if (halves.length > 2) {
    return null;
  }
  const parseSide = (side: string): string[] => (side.length === 0 ? [] : side.split(':'));
  const left = parseSide(halves[0] ?? '');
  const right = halves.length === 2 ? parseSide(halves[1] ?? '') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    return null;
  }
  const groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (groups.length !== 8) {
    return null;
  }
  const numbers: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) {
      return null;
    }
    numbers.push(Number.parseInt(group, 16));
  }
  return numbers;
}

function groupAt(groups: readonly number[], index: number): number {
  return groups[index] ?? 0;
}

/**
 * IPv4 carried inside an IPv6 transition address: IPv4-compatible, IPv4-mapped,
 * IPv4-translated, 6to4, NAT64, or Teredo.
 * Other IPv6 addresses return null.
 */
function embeddedIpv4(address: string): string | null {
  const groups = expandIpv6Groups(address.toLowerCase());
  if (groups === null) {
    return null;
  }
  const compatible =
    groupAt(groups, 0) === 0 &&
    groupAt(groups, 1) === 0 &&
    groupAt(groups, 2) === 0 &&
    groupAt(groups, 3) === 0 &&
    groupAt(groups, 4) === 0 &&
    groupAt(groups, 5) === 0;
  const mapped =
    groupAt(groups, 0) === 0 &&
    groupAt(groups, 1) === 0 &&
    groupAt(groups, 2) === 0 &&
    groupAt(groups, 3) === 0 &&
    groupAt(groups, 4) === 0 &&
    groupAt(groups, 5) === 0xffff;
  const translated =
    groupAt(groups, 0) === 0 &&
    groupAt(groups, 1) === 0 &&
    groupAt(groups, 2) === 0 &&
    groupAt(groups, 3) === 0 &&
    groupAt(groups, 4) === 0xffff &&
    groupAt(groups, 5) === 0;
  const nat64 =
    groupAt(groups, 0) === 0x64 &&
    groupAt(groups, 1) === 0xff9b &&
    groupAt(groups, 2) === 0 &&
    groupAt(groups, 3) === 0 &&
    groupAt(groups, 4) === 0 &&
    groupAt(groups, 5) === 0;
  const nat64Local =
    groupAt(groups, 0) === 0x64 &&
    groupAt(groups, 1) === 0xff9b &&
    groupAt(groups, 2) === 1 &&
    groupAt(groups, 3) === 0 &&
    groupAt(groups, 4) === 0 &&
    groupAt(groups, 5) === 0;
  if (compatible || mapped || translated || nat64 || nat64Local) {
    return groupsToIpv4(groupAt(groups, 6), groupAt(groups, 7));
  }
  if (groupAt(groups, 0) === 0x2002) {
    return groupsToIpv4(groupAt(groups, 1), groupAt(groups, 2));
  }
  if (groupAt(groups, 0) === 0x2001 && groupAt(groups, 1) === 0) {
    return groupsToIpv4(groupAt(groups, 6) ^ 0xffff, groupAt(groups, 7) ^ 0xffff);
  }
  return null;
}

export function isPublicIpAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) {
    return !NON_PUBLIC_IPS.check(address, 'ipv4');
  }
  if (kind === 6) {
    const embedded = embeddedIpv4(address);
    if (embedded !== null && !isPublicIpAddress(embedded)) {
      return false;
    }
    return !NON_PUBLIC_IPS.check(address, 'ipv6');
  }
  return false;
}

export function webhookUrlSyntaxRefusal(
  webhookUrl: string,
  options?: Pick<WebhookDestinationOptions, 'allowLoopbackHttp'>,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    return rejectWebhookUrl('The URL is not valid.');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return rejectWebhookUrl('The URL includes credentials.');
  }
  if (options?.allowLoopbackHttp === true && isDevLoopbackHttp(parsed)) {
    return null;
  }
  if (parsed.protocol !== 'https:') {
    return rejectWebhookUrl('The URL must use https.');
  }
  const host = normalizeWebhookHostname(parsed.hostname);
  if (host.length === 0) {
    return rejectWebhookUrl('The URL is missing a host.');
  }
  if (isIP(host) !== 0) {
    if (!isPublicIpAddress(host)) {
      return rejectWebhookUrl(`Host "${host}" is not a public internet address.`);
    }
    return null;
  }
  if (isSpecialUseHostname(host)) {
    return rejectWebhookUrl(`Host "${host}" is not a public DNS name.`);
  }
  return null;
}

export async function resolveWebhookHost(hostname: string): Promise<string[]> {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

export type VerifiedWebhookDestination =
  { ok: true; addresses: readonly string[] } | { ok: false; refusal: string };

export async function resolveVerifiedWebhookDestination(
  webhookUrl: string,
  options?: WebhookDestinationOptions,
): Promise<VerifiedWebhookDestination> {
  const syntaxRefusal = webhookUrlSyntaxRefusal(webhookUrl, options);
  if (syntaxRefusal !== null) {
    return { ok: false, refusal: syntaxRefusal };
  }

  let parsed: URL;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    return { ok: false, refusal: rejectWebhookUrl('The URL is not valid.') };
  }
  if (options?.allowLoopbackHttp === true && isDevLoopbackHttp(parsed)) {
    return { ok: true, addresses: [] };
  }
  const host = normalizeWebhookHostname(parsed.hostname);
  // IP literals were classified by the syntax check, including mapped addresses.
  if (isIP(host) !== 0) {
    return { ok: true, addresses: [host] };
  }

  const resolveHost = options?.resolveHost ?? resolveWebhookHost;
  let addresses: readonly string[];
  try {
    addresses = await resolveHost(host);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      refusal: `Webhook delivery refused: host "${host}" could not be resolved (${detail.slice(0, 200)}). Use a public https host.`,
    };
  }
  if (addresses.length === 0) {
    return {
      ok: false,
      refusal: `Webhook delivery refused: host "${host}" did not resolve to an address. Use a public https host.`,
    };
  }
  for (const address of addresses) {
    if (!isPublicIpAddress(address)) {
      return {
        ok: false,
        refusal: `Webhook delivery refused: host "${host}" resolved to non-public address "${address}". Use a public https host.`,
      };
    }
  }
  return { ok: true, addresses };
}

export async function webhookDeliveryRefusal(
  webhookUrl: string,
  options?: WebhookDestinationOptions,
): Promise<string | null> {
  const result = await resolveVerifiedWebhookDestination(webhookUrl, options);
  return result.ok ? null : result.refusal;
}
