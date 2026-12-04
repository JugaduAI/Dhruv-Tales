export interface AppVersionManifest {
  buildId: string;
  builtAt: number;
}

/**
 * Safely parses a /version.json payload returned by the deployed server/CDN.
 */
export function parseVersionManifest(raw: unknown): AppVersionManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const buildId = typeof record.buildId === 'string' ? record.buildId.trim() : '';
  if (!buildId) return null;
  const builtAt =
    typeof record.builtAt === 'number' && Number.isFinite(record.builtAt)
      ? record.builtAt
      : 0;
  return { buildId, builtAt };
}

/**
 * Returns true when the server's deployed build ID differs from the client's loaded bundle build ID.
 * Ignores local Vite dev sentinel ('dev') so local development never loops on reload prompts.
 */
export function hasNewerBuildVersion(
  currentBuildId: string | null | undefined,
  remoteBuildId: string | null | undefined
): boolean {
  const local = (currentBuildId ?? '').trim();
  const remote = (remoteBuildId ?? '').trim();
  if (!local || !remote) return false;
  if (local === 'dev' || remote === 'dev') return false;
  return local !== remote;
}

/**
 * Throttles version polling checks triggered by focus/visibility events.
 */
export function shouldCheckForUpdateNow(
  lastCheckedAtMs: number,
  nowMs: number,
  minIntervalMs = 15_000
): boolean {
  if (!Number.isFinite(lastCheckedAtMs) || lastCheckedAtMs <= 0) return true;
  return nowMs - lastCheckedAtMs >= minIntervalMs;
}
