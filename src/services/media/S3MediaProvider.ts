import type { Episode, MediaRef, UserProfile } from '../../types';
import { fetchApiJson, resolveApiUrl } from '../api/apiClient';
import type {
  MediaPlaybackResolution,
  MediaProvider,
  MediaUploadMetadata,
} from './MediaProvider';
import { uploadMediaDirectToStorage } from './storageUploadClient';

/**
 * Provider-independent S3-compatible media adapter (Backblaze B2, Cloudflare R2,
 * AWS S3, Wasabi, MinIO) with expiring Gcore CDN signed URL delivery and
 * authenticated proxy streaming fallback.
 *
 * Episodes store ONLY relative object paths (e.g. `audio/story-id/ep-id.mp3`).
 * Never contains hardcoded provider domains or credentials.
 */
export class S3MediaProvider implements MediaProvider {
  readonly providerType = 's3' as const;
  readonly displayName = 'Private Cloud Storage + CDN';
  readonly isImplemented = true;
  readonly isProductionProtected = true;

  async checkAccess(
    _mediaRef: MediaRef,
    user: UserProfile | null,
    episode?: Episode
  ): Promise<boolean> {
    if (!episode) return true;
    if ((episode.priceCoins ?? 0) <= 0) return true;
    return Boolean(user && !user.banned && !user.isDisabled);
  }

  async getPlaybackUrl(
    mediaRef: MediaRef,
    _user: UserProfile | null,
    episode?: Episode
  ): Promise<MediaPlaybackResolution> {
    const format = mediaRef.type === 'video' ? 'video' : 'audio';

    const payload = episode?.id
      ? { episodeId: episode.id, format }
      : { objectPath: mediaRef.id, format };

    const res = await fetchApiJson<{
      ok?: boolean;
      url?: string;
      expiresAt?: number;
      delivery?: 'cdn_signed' | 'authenticated_proxy_stream';
      mimeType?: string;
      error?: string;
    }>('/api/storage/playback-url', {
      method: 'POST',
      body: JSON.stringify(payload),
    });

    if (!res.ok || !res.data?.url) {
      throw new Error(
        res.error || res.data?.error || 'Unable to authorize private media stream right now.'
      );
    }

    const rawUrl = res.data.url;
    const resolvedUrl = rawUrl.startsWith('/') ? resolveApiUrl(rawUrl) : rawUrl;

    return {
      url: resolvedUrl,
      mimeType: res.data.mimeType || (format === 'video' ? 'video/mp4' : 'audio/mpeg'),
      provider: 's3',
      isSimulatedMedia: false,
      isProductionProtected: true,
      expiresAt: res.data.expiresAt,
      label:
        res.data.delivery === 'cdn_signed'
          ? 'CDN Signed Stream'
          : 'Authenticated Private Stream',
    };
  }

  async upload(file: File, metadata?: MediaUploadMetadata): Promise<MediaRef> {
    if (!metadata?.storyId) {
      throw new Error('storyId is required for direct cloud media uploads.');
    }
    const category = file.type.startsWith('video/') || /\.(mp4|webm)$/i.test(file.name)
      ? 'video'
      : 'audio';
    const result = await uploadMediaDirectToStorage({
      file,
      storyId: metadata.storyId,
      episodeId: metadata.episodeId,
      category,
      purpose: 'episode',
    });
    return result.mediaRef;
  }
}
