/**
 * A server address as people type it: `localhost:1234` means
 * `http://localhost:1234`. An address that names a scheme is left alone.
 */
export function withAddressScheme(raw: string, scheme: 'http' | 'https'): string {
  const address = raw.trim();
  if (!address || /^[a-z][a-z\d+.-]*:\/\//i.test(address)) return address;
  return `${scheme}://${address}`;
}
