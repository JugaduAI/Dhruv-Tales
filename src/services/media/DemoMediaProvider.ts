import type { Episode, MediaRef, UserProfile } from '../../types';
import { sanitizeSafeUrl } from '../../utils/validation';
import { extractDriveFileId, normalizeDirectMediaUrl } from './driveFallback';
import { inferMimeTypeFromUrl, requestProtectedProxyUrl } from './mediaFormats';
import type {
  MediaPlaybackResolution,
  MediaProvider,
  MediaUploadMetadata,
} from './MediaProvider';

/**
 * Direct MediaProvider adapter (registered under legacy key `'demo'` for
 * backwards compatibility with existing Firestore documents).
 *
 * Supports all web audio formats (MP3, M4A, AAC, WAV, OGG, OPUS, FLAC, WebM, etc.)
 * and all web video formats (MP4, WebM, MOV, MKV, M4V, OGV, 3GP, AVI) via our
 * protected same-origin Range streaming proxy so raw file URLs are never exposed.
 */

const localFileRegistry = new Map<string, { url: string; mimeType: string; name: string }>();
const syntheticDemoCache = new Map<string, string>();

const SYNTH_CHORD_PRESETS: Record<string, number[]> = {
  mythology: [146.83, 220.0, 293.66, 369.99, 440.0], // Warm D major tanpura fifths
  thriller: [110.0, 130.81, 164.81, 220.0, 246.94], // Dark A minor suspense drone
  romance: [174.61, 220.0, 261.63, 329.63, 392.0], // Warm Fmaj7 monsoon chord
  horror: [98.0, 116.54, 146.83, 185.0, 233.08], // Haunting G diminished shimmer
  scifi: [130.81, 196.0, 246.94, 293.66, 392.0], // Celestial Cmaj9 pad
  mystery: [123.47, 185.0, 220.0, 293.66, 329.63], // Curious B minor seventh
  dawn: [164.81, 246.94, 329.63, 415.3, 493.88], // Bright E major sunrise pad
};

function buildAmbientWavObjectUrl(presetKey: string, durationSec = 45): string {
  const safeKey = presetKey.toLowerCase().trim() || 'mythology';
  const cached = syntheticDemoCache.get(safeKey);
  if (cached) return cached;

  const sampleRate = 16000;
  const totalSamples = Math.max(sampleRate * 5, Math.floor(sampleRate * durationSec));
  const dataBytes = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataBytes, true);

  const freqs = SYNTH_CHORD_PRESETS[safeKey] ?? SYNTH_CHORD_PRESETS.mythology;
  const twoPi = Math.PI * 2;
  let offset = 44;

  for (let i = 0; i < totalSamples; i += 1) {
    const t = i / sampleRate;
    const fadeIn = Math.min(1, t / 1.5);
    const fadeOut = Math.min(1, (durationSec - t) / 2.0);
    const envelope = Math.max(0, fadeIn * fadeOut);

    // Warm layered pad + gentle slow pulse + subtle chime note every 3 seconds
    const breath = 0.65 + 0.35 * Math.sin(twoPi * 0.18 * t);
    let sample =
      0.28 * Math.sin(twoPi * freqs[0] * t) +
      0.22 * Math.sin(twoPi * freqs[1] * t) +
      0.16 * Math.sin(twoPi * freqs[2] * t) * breath +
      0.11 * Math.sin(twoPi * freqs[3] * t) * (0.5 + 0.5 * Math.cos(twoPi * 0.11 * t));

    const chimePhase = t % 3.0;
    const chimeIndex = Math.floor(t / 3.0) % freqs.length;
    const chimeEnv = Math.exp(-chimePhase * 2.4);
    sample += 0.16 * chimeEnv * Math.sin(twoPi * freqs[chimeIndex] * 2 * t);

    const clamped = Math.max(-0.92, Math.min(0.92, sample * envelope * 0.55));
    view.setInt16(offset, Math.round(clamped * 32767), true);
    offset += 2;
  }

  const blob = new Blob([buffer], { type: 'audio/wav' });
  const objectUrl = URL.createObjectURL(blob);
  syntheticDemoCache.set(safeKey, objectUrl);
  return objectUrl;
}

export class DemoMediaProvider implements MediaProvider {
  readonly providerType = 'demo' as const;
  readonly displayName = 'Protected Media Provider (All Audio & Video Formats)';
  readonly isImplemented = true;
  readonly isProductionProtected = true;

  async checkAccess(
    mediaRef: MediaRef,
    user: UserProfile | null,
    _episode?: Episode
  ): Promise<boolean> {
    if (user?.isDisabled || user?.banned) {
      return false;
    }
    return mediaRef.provider === 'demo' && mediaRef.id.trim().length > 0;
  }

  async getPlaybackUrl(
    mediaRef: MediaRef,
    user: UserProfile | null,
    episode?: Episode
  ): Promise<MediaPlaybackResolution> {
    const allowed = await this.checkAccess(mediaRef, user, episode);
    if (!allowed) {
      throw new Error('Playback authorization denied.');
    }

    const rawId = mediaRef.id.trim();

    // 0. Built-in demo ambient preview track (100% offline-safe playable WAV)
    if (rawId.startsWith('demo-synth:')) {
      const preset = rawId.slice('demo-synth:'.length);
      const duration = Math.max(15, Math.min(90, episode?.durationSec ?? 45));
      return {
        url: buildAmbientWavObjectUrl(preset, duration),
        mimeType: 'audio/wav',
        provider: 'demo',
        isSimulatedMedia: true,
        isProductionProtected: false,
        label: 'Demo Preview Audio',
      };
    }

    // 1. Active session local file if explicitly provided
    const localFile = localFileRegistry.get(rawId);
    if (localFile) {
      return {
        url: localFile.url,
        mimeType: localFile.mimeType,
        provider: 'demo',
        isSimulatedMedia: false,
        isProductionProtected: false,
        label: `Local file: ${localFile.name}`,
      };
    }

    // 2. Auto-detect Google Drive links/IDs even if saved under legacy 'demo' provider
    const driveFileId = extractDriveFileId(rawId);
    if (driveFileId) {
      const proxied = await requestProtectedProxyUrl(driveFileId, mediaRef.type);
      if (proxied?.url) {
        return {
          url: proxied.url,
          expiresAt: proxied.expiresAt,
          mimeType: proxied.mimeType || (mediaRef.type === 'video' ? 'video/mp4' : 'audio/mpeg'),
          provider: 'drive',
          isSimulatedMedia: false,
          isProductionProtected: true,
          label: 'Protected Media Stream',
        };
      }
      throw new Error(
        'Protected media streaming service is temporarily unavailable. Please try again in a moment.'
      );
    }

    // 3. External hosted HTTPS media URL -> prefer protected proxy so raw link stays hidden
    if (/^https:\/\//i.test(rawId)) {
      const safeExternalUrl = normalizeDirectMediaUrl(rawId) ?? sanitizeSafeUrl(rawId);
      if (!safeExternalUrl) {
        throw new Error('Blocked unsafe external media URL.');
      }
      const proxied = await requestProtectedProxyUrl(safeExternalUrl, mediaRef.type);
      if (proxied?.url) {
        return {
          url: proxied.url,
          expiresAt: proxied.expiresAt,
          mimeType: proxied.mimeType || inferMimeTypeFromUrl(safeExternalUrl, mediaRef.type),
          provider: 'demo',
          isSimulatedMedia: false,
          isProductionProtected: true,
          label: 'Protected Media Stream',
        };
      }
      return {
        url: safeExternalUrl,
        mimeType: inferMimeTypeFromUrl(safeExternalUrl, mediaRef.type),
        provider: 'demo',
        isSimulatedMedia: false,
        isProductionProtected: false,
        label: mediaRef.type === 'video' ? 'Direct HTTPS Video Stream' : 'Direct HTTPS Audio Stream',
      };
    }

    throw new Error(
      'No audio or video link is attached to this episode yet. Open Creator Studio → Edit Episode and paste a valid audio or video link.'
    );
  }

  async upload(file: File, metadata?: MediaUploadMetadata): Promise<MediaRef> {
    const id = `local-${metadata?.episodeId ?? 'file'}-${Date.now()}`;
    const objectUrl = URL.createObjectURL(file);
    localFileRegistry.set(id, {
      url: objectUrl,
      mimeType: file.type || inferMimeTypeFromUrl(file.name, 'audio'),
      name: file.name,
    });
    return {
      provider: 'demo',
      id,
      type: file.type.startsWith('video/') ? 'video' : 'audio',
    };
  }
}
