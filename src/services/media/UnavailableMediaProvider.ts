import type { Episode, MediaRef, UserProfile } from '../../types';
import { MEDIA_UNAVAILABLE_MESSAGE } from '../../utils/mediaAvailability';
import type {
  MediaPlaybackResolution,
  MediaProvider,
  MediaUploadMetadata,
} from './MediaProvider';

/**
 * Safe sentinel adapter for legacy/removed storage references (e.g., old Drive records).
 * Never performs network calls, never deletes DB rows, and surfaces a clean
 * "Media unavailable" state so players never loop or display broken embeds.
 */
export class UnavailableMediaProvider implements MediaProvider {
  readonly providerType = 'unavailable' as const;
  readonly displayName = 'Media Unavailable (Needs Re-upload)';
  readonly isImplemented = false;
  readonly isProductionProtected = false;

  async checkAccess(
    _mediaRef: MediaRef,
    _user: UserProfile | null,
    _episode?: Episode
  ): Promise<boolean> {
    return false;
  }

  async getPlaybackUrl(
    _mediaRef: MediaRef,
    _user: UserProfile | null,
    _episode?: Episode
  ): Promise<MediaPlaybackResolution> {
    throw new Error(MEDIA_UNAVAILABLE_MESSAGE);
  }

  async upload(_file: File, _metadata?: MediaUploadMetadata): Promise<MediaRef> {
    throw new Error('Upload new media to Backblaze B2 storage to replace this unavailable item.');
  }
}
