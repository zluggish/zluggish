export class AttemptBudget<K> {
  private readonly entries = new Map<K, { count: number; expires: number }>();

  constructor(
    private readonly limit = 10,
    private readonly now: () => number = Date.now,
  ) {}

  available(key: K) {
    const now = this.now();

    for (const [entryKey, entry] of this.entries) {
      if (entry.expires <= now) {
        this.entries.delete(entryKey);
      }
    }
    const entry = this.entries.get(key);

    return entry ? entry.count < this.limit : this.entries.size < 4096;
  }

  take(key: K) {
    if (!this.available(key)) {
      return false;
    }
    const entry = this.entries.get(key) ?? { count: 0, expires: this.now() + 60_000 };
    this.entries.set(key, { ...entry, count: entry.count + 1 });

    return true;
  }
}

export class PasswordLimits {
  private readonly peers: AttemptBudget<string>;

  private readonly accounts: AttemptBudget<number>;

  private readonly hashing = new Set<number>();

  private active = 0;

  constructor(now: () => number = Date.now) {
    this.peers = new AttemptBudget(30, now);
    this.accounts = new AttemptBudget(10, now);
  }

  acquire(peer: string, account: number | undefined): (() => void) | null {
    if (!this.peers.available(peer) || (account !== undefined && !this.accounts.available(account))) {
      return null;
    }
    this.peers.take(peer);
    if (account !== undefined) {
      this.accounts.take(account);
    }

    if (this.active >= 4 || (account !== undefined && this.hashing.has(account))) {
      return null;
    }
    this.active++;
    if (account !== undefined) {
      this.hashing.add(account);
    }
    let released = false;

    return () => {
      if (released) {
        return;
      }
      released = true;
      this.active--;
      if (account !== undefined) {
        this.hashing.delete(account);
      }
    };
  }
}
