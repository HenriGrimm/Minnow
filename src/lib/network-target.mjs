/**
 * Where a URL leads, as far as it can be told without I/O: the public
 * internet, this computer, the local network, a link-local address, or a cloud
 * metadata service. Pure (no DNS, no Node built-ins) so the permission
 * classifier can use it in the renderer too; the server adds DNS answers
 * (`server/network/egress.js`).
 */

/** @typedef {'public' | 'private' | 'loopback' | 'link-local' | 'metadata'} NetworkCategory */

/** Most sensitive first: a host with addresses in several categories takes the first. */
export const NETWORK_CATEGORY_ORDER = /** @type {const} */ (['metadata', 'link-local', 'loopback', 'private', 'public']);

/** @param {NetworkCategory[]} categories @returns {NetworkCategory} */
export function mostSensitiveCategory(categories) {
  for (const category of NETWORK_CATEGORY_ORDER) if (categories.includes(category)) return category;
  return 'public';
}

const METADATA_IPV4 = new Set(['169.254.169.254', '169.254.170.2', '169.254.170.23', '100.100.100.200', '192.0.0.192']);
const METADATA_HOSTS = new Set(['metadata', 'metadata.google.internal', 'metadata.goog', 'instance-data', 'instance-data.ec2.internal', 'metadata.azure.com']);

/** @param {string} text @returns {number[] | null} */
function parseIpv4(text) {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null;
}

/** @param {number[]} o @returns {NetworkCategory} */
function categorizeIpv4(o) {
  const [a, b] = o;
  if (METADATA_IPV4.has(o.join('.'))) return 'metadata';
  if (a === 169 && b === 254) return 'link-local';
  if (a === 127 || a === 0) return 'loopback';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) return 'private';
  // Benchmarking, documentation, protocol-assignment, multicast and reserved ranges never reach the public internet.
  if ((a === 198 && (b === 18 || b === 19)) || (a === 192 && b === 0 && (o[2] === 0 || o[2] === 2)) ||
    (a === 198 && b === 51 && o[2] === 100) || (a === 203 && b === 0 && o[2] === 113) || a >= 224) return 'private';
  return 'public';
}

/** @param {string} text @returns {number[] | null} eight 16-bit groups */
function parseIpv6(text) {
  let s = text.toLowerCase().replace(/%.*$/, '');
  // A trailing dotted IPv4 part (::ffff:1.2.3.4) becomes its two hex groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const o = parseIpv4(v4[1]);
    if (!o || !s.slice(0, v4.index).endsWith(':')) return null;
    s = `${s.slice(0, v4.index)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const group = (h) => (h ? h.split(':') : []).map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  const head = group(halves[0]);
  const rest = halves.length === 2 ? group(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill(0), ...rest];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
}

/** @param {number} hi @param {number} lo */
function v4From(hi, lo) {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

/** @param {number[]} g @returns {NetworkCategory} */
function categorizeIpv6(g) {
  const zeroTo = (n) => g.slice(0, n).every((x) => x === 0);
  if (zeroTo(7) && (g[7] === 0 || g[7] === 1)) return 'loopback';
  // IPv4-mapped (::ffff:a.b.c.d) and the old IPv4-compatible form carry an IPv4 address.
  if (zeroTo(5) && g[5] === 0xffff) return categorizeIpv4(v4From(g[6], g[7]));
  if (zeroTo(6)) return categorizeIpv4(v4From(g[6], g[7]));
  // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) also embed one; DNS64 networks give every public site a NAT64 address.
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return categorizeIpv4(v4From(g[6], g[7]));
  if (g[0] === 0x2002) return categorizeIpv4(v4From(g[1], g[2]));
  if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g.slice(2, 7).every((x) => x === 0) && g[7] === 0x254) return 'metadata';
  if ((g[0] & 0xffc0) === 0xfe80) return 'link-local';
  if ((g[0] & 0xfe00) === 0xfc00) return 'private';
  if ((g[0] & 0xff00) === 0xff00) return 'private';
  if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0)) return 'private';
  if (g[0] === 0x64 && g[1] === 0xff9b) return 'private';
  if (g[0] === 0x100 && g.slice(1, 4).every((x) => x === 0)) return 'private';
  return 'public';
}

/**
 * Category of a literal IP address, or null when `address` is not one.
 * @param {string} address
 * @returns {NetworkCategory | null}
 */
export function categorizeIpAddress(address) {
  const text = String(address ?? '').trim().replace(/^\[|\]$/g, '');
  const v4 = parseIpv4(text);
  if (v4) return categorizeIpv4(v4);
  if (!text.includes(':')) return null;
  const v6 = parseIpv6(text);
  return v6 ? categorizeIpv6(v6) : null;
}

/** @param {string} hostname */
export function normalizeHostname(hostname) {
  return String(hostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

/**
 * What a hostname is known to be without asking DNS: IP literals and the
 * names that always mean this computer, a metadata service or the local
 * network. Null for an ordinary name (DNS decides).
 * @param {string} hostname as `URL.hostname` gives it (IPv4 forms already canonical)
 * @returns {NetworkCategory | null}
 */
export function categorizeHostname(hostname) {
  const host = normalizeHostname(hostname);
  if (!host) return null;
  const ip = categorizeIpAddress(host);
  if (ip) return ip;
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  if (METADATA_HOSTS.has(host)) return 'metadata';
  if (!host.includes('.') || /\.(local|internal|lan|home\.arpa|intranet|corp|localdomain)$/.test(host)) return 'private';
  return null;
}

/**
 * Category of a URL's host: the DNS answer the caller supplies when there is
 * one, else what the name says, else public.
 * @param {string} url
 * @param {Record<string, NetworkCategory>} [resolved] DNS facts by lowercase hostname
 * @returns {{ origin: string, hostname: string, category: NetworkCategory } | null}
 */
export function categorizeUrl(url, resolved) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const hostname = normalizeHostname(parsed.hostname);
  const known = categorizeHostname(hostname);
  const fromDns = resolved && Object.hasOwn(resolved, hostname) ? resolved[hostname] : null;
  const category = known && fromDns ? mostSensitiveCategory([known, fromDns]) : known ?? fromDns ?? 'public';
  return { origin: parsed.origin, hostname, category };
}
