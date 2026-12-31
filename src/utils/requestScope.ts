// Invalidate queued work as well as in-flight responses on a context switch.
export class RequestScope {
  private revision = 0;
  begin() {
    const revision = ++this.revision;
    return () => revision === this.revision;
  }
  invalidate() { this.revision++; }
}

// Acquire before yielding to React. A second event in the same render cannot
// enter the same form twice. This is separate from database idempotency.
export class ActionGate {
  private held = new Set<string>();
  enter(key = 'form') {
    if (this.held.has(key)) return false;
    this.held.add(key);
    return true;
  }
  leave(key = 'form') { this.held.delete(key); }
}
