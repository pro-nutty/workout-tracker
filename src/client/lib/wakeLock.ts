import type { WakeLockAdapter } from '../../shared/platform.ts';

interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
}

export class ScreenWakeLockManager implements WakeLockAdapter {
  private sentinel: WakeLockSentinelLike | null = null;
  private active = false;

  private handleVisibilityChange = () => {
    if (this.active && document.visibilityState === 'visible') {
      void this.requestLock();
    }
  };

  async acquire(): Promise<void> {
    this.active = true;
    document.addEventListener('visibilitychange', this.handleVisibilityChange);
    await this.requestLock();
  }

  async release(): Promise<void> {
    this.active = false;
    document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    if (this.sentinel && !this.sentinel.released) {
      try {
        await this.sentinel.release();
      } catch {
        // Ignore wake lock release errors
      }
    }
    this.sentinel = null;
  }

  private async requestLock(): Promise<void> {
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request(type: 'screen'): Promise<WakeLockSentinelLike> };
      };
      if (nav.wakeLock) {
        this.sentinel = await nav.wakeLock.request('screen');
      }
    } catch {
      // Wake lock unsupported or denied; degrade silently
    }
  }
}
