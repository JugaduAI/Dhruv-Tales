import { fetchApiJson } from '../api/apiClient';

export interface DriveBrowseFolderItem {
  id: string;
  name: string;
  path: string;
}

export interface DriveBrowseFileItem {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  mediaKind: 'audio' | 'video';
  sizeBytes: number;
  durationSec?: number;
  width?: number;
  height?: number;
}

export interface DriveBrowseResponse {
  currentPath: string;
  rootFolderName?: string;
  serviceAccountEmail: string;
  folders: DriveBrowseFolderItem[];
  files: DriveBrowseFileItem[];
}

export interface DrivePathResolveResponse {
  fileId: string;
  name: string;
  normalizedPath: string;
  mimeType: string;
  mediaKind: 'audio' | 'video';
  sizeBytes: number;
  durationSec?: number;
  width?: number;
  height?: number;
  previewProxyUrl?: string;
}

export type DrivePathResolveInput =
  | string
  | {
      path?: string;
      fileId?: string;
      slot?: 'audio' | 'video';
    };

export function formatBytesReadable(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

/**
 * Resolves a human-readable Google Drive path relative to `GOOGLE_DRIVE_ROOT_FOLDER_ID`
 * (e.g. `Mythology/Karna/ep1.mp3`) or a Drive File ID via `/api/drive/resolve-path`.
 */
export async function resolveDrivePathWithServiceAccount(
  input: DrivePathResolveInput
): Promise<DrivePathResolveResponse> {
  const payload =
    typeof input === 'string'
      ? { path: input }
      : {
          ...(input.path ? { path: input.path } : {}),
          ...(input.fileId ? { fileId: input.fileId } : {}),
          ...(input.slot ? { slot: input.slot } : {}),
        };

  const res = await fetchApiJson<DrivePathResolveResponse & { error?: string }>(
    '/api/drive/resolve-path',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );

  if (res.unreachable) {
    throw new Error(
      'Google Drive path lookup requires the backend server (/api/drive/resolve-path). You can still paste a Google Drive share link or File ID directly.'
    );
  }

  if (!res.ok || !res.data?.fileId) {
    throw new Error(res.error || 'Could not resolve the Google Drive path.');
  }

  return res.data;
}

/**
 * Lists folders and audio/video files inside `GOOGLE_DRIVE_ROOT_FOLDER_ID`
 * (or a selected subfolder path) via `/api/drive/browse`.
 */
export async function browseDriveFolderWithServiceAccount(
  path = ''
): Promise<DriveBrowseResponse> {
  const qs = new URLSearchParams();
  if (path.trim()) qs.set('path', path.trim());

  const queryStr = qs.toString();
  const res = await fetchApiJson<DriveBrowseResponse & { error?: string }>(
    `/api/drive/browse${queryStr ? `?${queryStr}` : ''}`,
    { method: 'GET' }
  );

  if (res.unreachable) {
    throw new Error(
      'Google Drive folder browsing requires the backend server (/api/drive/browse). You can still paste a Google Drive File ID or share link directly.'
    );
  }

  if (!res.ok || !res.data) {
    throw new Error(res.error || 'Could not browse Google Drive folder.');
  }

  return res.data;
}
