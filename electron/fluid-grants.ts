/**
 * One-shot display-media grants. `arm` stores one per shell WebContents; the
 * display-media handler consumes it. A grant that is not used within
 * {@link FLUID_GRANT_TTL_MS} is gone, so a later getDisplayMedia call from the
 * same window is denied like any other unarmed request.
 */

export const FLUID_GRANT_TTL_MS = 5_000;

export interface FluidGrant<T> {
  /** The document that armed it; the request must come from the same one. */
  documentUrl: string;
  target: T;
  systemAudio: boolean;
  expiresAt: number;
}

export class FluidGrantStore<T> {
  private readonly grants = new Map<number, FluidGrant<T>>();

  constructor(private readonly ttlMs = FLUID_GRANT_TTL_MS) {}

  /** Replace any earlier grant for this WebContents. */
  arm(webContentsId: number, grant: Omit<FluidGrant<T>, 'expiresAt'>, now: number): FluidGrant<T> {
    const stored = { ...grant, expiresAt: now + this.ttlMs };
    this.grants.set(webContentsId, stored);
    return stored;
  }

  /** Consume the grant: returned at most once, and never after it expired. */
  take(webContentsId: number, now: number): FluidGrant<T> | null {
    const grant = this.grants.get(webContentsId);
    if (!grant) return null;
    this.grants.delete(webContentsId);
    return grant.expiresAt >= now ? grant : null;
  }

  clear(webContentsId: number): void {
    this.grants.delete(webContentsId);
  }

  has(webContentsId: number, now: number): boolean {
    const grant = this.grants.get(webContentsId);
    if (!grant) return false;
    if (grant.expiresAt < now) {
      this.grants.delete(webContentsId);
      return false;
    }
    return true;
  }
}
