const IDLE_TIMEOUT = 5 * 60 * 1000;

export function isIdleExpired(lastActivity: number, now: number): boolean {
  return now - lastActivity >= IDLE_TIMEOUT;
}

// Each unlocked shell owns one clock. No event can revive a locked clock.
export class IdleLock {
  private lastActivity: number | null;

  constructor(now: number) {
    this.lastActivity = now;
  }

  remaining(now: number): number {
    if (this.lastActivity === null || isIdleExpired(this.lastActivity, now)) {
      this.lock();
      return 0;
    }
    return this.lastActivity + IDLE_TIMEOUT - now;
  }

  touch(now: number): boolean {
    if (!this.remaining(now)) return false;
    this.lastActivity = now;
    return true;
  }

  lock(): void {
    this.lastActivity = null;
  }
}
