// Keep checkout ownership separate from recovery. A callback that never
// arrives must not disable wallet reconciliation indefinitely.
const active = new Set<string>();
const foreground = new Set<string>();
export const isCheckingOut = (uid: string) => foreground.has(uid);

export async function withCheckout<T>(uid: string, work: () => Promise<T>,
  recoverIfPending: () => void, graceMs = 45000): Promise<T> {
  if (active.has(uid)) throw new Error('A checkout is already open.');
  active.add(uid);
  foreground.add(uid);
  const resume = () => {
    foreground.delete(uid);
    recoverIfPending();
  };
  const timer = setTimeout(resume, graceMs);
  try { return await work(); }
  finally {
    clearTimeout(timer);
    active.delete(uid);
    resume();
  }
}
