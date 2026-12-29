import type { Episode, MediaProviderType, MediaRef, UserProfile } from '../../types';
import { DemoMediaProvider } from './DemoMediaProvider';
import type { MediaProvider } from './MediaProvider';
import {
  invalidatePlaybackUrlCache,
  PlaybackAuthError,
  S3MediaProvider,
  selectPrimaryPlaybackRef,
  type PlaybackUrlRequestOptions,
} from './S3MediaProvider';
import { UnavailableMediaProvider } from './UnavailableMediaProvider';

const s3Provider = new S3MediaProvider();

const providerRegistry: Record<MediaProviderType, MediaProvider> = {
  demo: new DemoMediaProvider(),
  s3: s3Provider,
  unavailable: new UnavailableMediaProvider(),
};

export function getMediaProvider(type: MediaProviderType): MediaProvider {
  return providerRegistry[type];
}

export function listMediaProviders(): MediaProvider[] {
  return Object.values(providerRegistry);
}

/**
 * Quietly warms the signed playback URL cache for a single format before Play.
 * Swallows errors and AbortErrors so background prefetching never disrupts the UI.
 */
export async function prefetchMediaPlaybackUrl(
  mediaRef: MediaRef | null | undefined,
  user: UserProfile | null,
  episode?: Episode,
  options?: PlaybackUrlRequestOptions
): Promise<void> {
  if (!mediaRef || mediaRef.provider !== 's3') return;
  if (options?.signal?.aborted) return;
  try {
    await s3Provider.getPlaybackUrl(mediaRef, user, episode, options);
  } catch {
    // Background prefetch failures (including AbortError) are ignored; Play will retry normally
  }
}

export { invalidatePlaybackUrlCache, PlaybackAuthError, selectPrimaryPlaybackRef };
export {
  classifyProviderCategory,
  mediaDiagnostics,
  type MediaDiagnosticEvent,
  type MediaDiagnosticsSnapshot,
  type MediaProviderCategory,
} from './mediaDiagnostics';

export {
  formatRealDuration,
  inferMimeTypeFromUrl,
  isPlaceholderMediaRef,
  normalizeDirectMediaUrl,
  probeMediaMetadata,
  SUPPORTED_AUDIO_FORMAT_LABEL,
  SUPPORTED_VIDEO_FORMAT_LABEL,
  type MediaProbeResult,
} from './mediaFormats';
export type { MediaProvider, MediaPlaybackResolution, MediaUploadMetadata } from './MediaProvider';
export type { PlaybackUrlRequestOptions };
