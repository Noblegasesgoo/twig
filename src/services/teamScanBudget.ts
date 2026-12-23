export const scanLimits = { bytes: 128 * 1024 * 1024, knowledge: 30_000 };

// Only one walker runs at a time. A paused walker holds no open descriptor.
// It resumes at the exact fact (or unopened file) that needed another slot.
export class IndexBudget {
  remaining = 0;
  final = false;

  *available(): Generator<void, boolean> {
    if (!this.remaining && !this.final) yield;
    return this.remaining > 0;
  }

  *take(): Generator<void, boolean> {
    if (!this.remaining && !(yield* this.available())) return false;
    this.remaining--;
    return true;
  }

  run(walkers: Map<string, Generator<void>>, pool: number) {
    while (walkers.size) {
      // Distribute the remainder by alias, never by command-line order.
      const share = Math.floor(pool / walkers.size);
      const extra = new Set([...walkers.keys()].sort().slice(0, pool % walkers.size));
      this.final = pool === 0;
      for (const [repo, walker] of walkers) {
        const grant = share + Number(extra.has(repo));
        if (!grant && !this.final) continue;
        this.remaining = grant;
        if (walker.next().done) walkers.delete(repo);
        pool -= grant - this.remaining;
      }
    }
  }
}
