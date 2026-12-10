import type { BlobMode } from '#src/enum';

type Mode = { mode: null } | { mode: BlobMode; until: number };

export class BlobBehavior {
  private current: Mode = { mode: null };

  get mode() {
    return this.current.mode;
  }

  enter(mode: BlobMode | null, until: number) {
    this.current = mode === null ? { mode: null } : { mode, until };
  }

  expire(now: number) {
    if (this.current.mode === null || now <= this.current.until) {
      return false;
    }
    this.current = { mode: null };

    return true;
  }
}
