import type { MediaProviderType } from '../../types';
import { DemoMediaProvider } from './DemoMediaProvider';
import { GcsProvider } from './GcsProvider';
import type { MediaProvider } from './MediaProvider';
import { S3MediaProvider } from './S3MediaProvider';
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
