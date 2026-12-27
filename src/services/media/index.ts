import type { Episode, MediaProviderType, MediaRef, UserProfile } from '../../types';
import { DemoMediaProvider } from './DemoMediaProvider';
import { GcsProvider } from './GcsProvider';
import type { MediaProvider } from './MediaProvider';
import { invalidatePlaybackUrlCache, S3MediaProvider } from './S3MediaProvider';
import { UnavailableMediaProvider } from './UnavailableMediaProvider';
import { YouTubeProvider } from './YouTubeProvider';

const providerRegistry: Record<MediaProviderType, MediaProvider> = {
  demo: new DemoMediaProvider(),
  youtube: new YouTubeProvider(),
  gcs: new GcsProvider(),
  s3: new S3MediaProvider(),
  unavailable: new UnavailableMediaProvider(),
};

export function getMediaProvider(type: MediaProviderType): MediaProvider {
  return providerRegistry[type];
}

export function listMediaProviders(): MediaProvider[] {
  return Object.values(providerRegistry);
}

/**
 * Quietly warms the signed playback URL cache before the user clicks Play.
 * Swallows errors so background prefetching never disrupts the UI.
 */
export async function prefetchMediaPlaybackUrl(
  mediaRef: MediaRef | null | undefined,
  user: UserProfile | null,
  episode?: Episode
): Promise<void> {
  if (!mediaRef || mediaRef.provider !== 's3') return;
  try {
    await providerRegistry.s3.getPlaybackUrl(mediaRef, user, episode);
  } catch {
    // Background prefetch failures are ignored; Play will retry normally
  }
}

export { invalidatePlaybackUrlCache };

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
