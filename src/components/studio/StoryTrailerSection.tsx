import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clapperboard,
  Film,
  FolderOpen,
  Loader2,
  Mic,
  Play,
  Save,
  Trash2,
} from 'lucide-react';
import { MinimalTrailerPopup } from '../MinimalTrailerPopup';
import { DriveFolderPicker } from './DriveFolderPicker';
import { useLanguage } from '../../hooks/useLanguage';
import { resolveCreatorMediaInput } from '../../services/media';
import {
  resolveDrivePathWithServiceAccount,
  type DriveBrowseFileItem,
} from '../../services/media/drivePathClient';
import {
  getStoryTrailer,
  removeStoryTrailer,
  saveStoryTrailer,
} from '../../services/media/trailerStore';
import type { Episode, MediaRef, Story, StoryTrailerRecord } from '../../types';

interface StoryTrailerSectionProps {
  stories: Story[];
  selectedStory: Story | null;
  episodes: Episode[];
  onSelectStory: (storyId: string) => void;
  onJumpToEpisodes: () => void;
  onStatusMessage?: (msg: { type: 'success' | 'error'; text: string }) => void;
}

export const StoryTrailerSection: React.FC<StoryTrailerSectionProps> = ({
  stories,
  selectedStory,
  episodes,
  onSelectStory,
  onJumpToEpisodes,
  onStatusMessage,
}) => {
  const { lang } = useLanguage();

  const [savedTrailer, setSavedTrailer] = useState<StoryTrailerRecord | null>(null);
  const [trailerTitle, setTrailerTitle] = useState('');
  const [videoInput, setVideoInput] = useState('');
  const [audioInput, setAudioInput] = useState('');
  const [videoRef, setVideoRef] = useState<MediaRef | null>(null);
  const [audioRef, setAudioRef] = useState<MediaRef | null>(null);
  const [probingSlot, setProbingSlot] = useState<'video' | 'audio' | null>(null);
  const [slotNotice, setSlotNotice] = useState<{
    video?: string;
    audio?: string;
  }>({});
  const [drivePickerSlot, setDrivePickerSlot] = useState<'audio' | 'video' | null>(null);
  const [saving, setSaving] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  // Hydrate trailer form whenever selectedStory changes
  useEffect(() => {
    if (!selectedStory) {
      setSavedTrailer(null);
      setTrailerTitle('');
      setVideoInput('');
      setAudioInput('');
      setVideoRef(null);
      setAudioRef(null);
      setSlotNotice({});
      return;
    }

    const existing = getStoryTrailer(selectedStory.id);
    setSavedTrailer(existing);
    setTrailerTitle(existing?.title ?? '');
    const initialVideo =
      existing?.videoRef ??
      (selectedStory.trailerMediaRef?.type === 'video' ? selectedStory.trailerMediaRef : null);
    const initialAudio =
      existing?.audioRef ??
      (selectedStory.trailerMediaRef?.type === 'audio' ? selectedStory.trailerMediaRef : null);
    setVideoRef(initialVideo ?? null);
    setAudioRef(initialAudio ?? null);
    setVideoInput(initialVideo?.id ?? '');
    setAudioInput(initialAudio?.id ?? '');
    setSlotNotice({});
  }, [selectedStory]);

  const resolveMediaInput = async (
    slot: 'video' | 'audio',
    rawValue: string
  ): Promise<MediaRef | null> => {
    const trimmed = rawValue.trim();
    if (!trimmed) return null;

    // 1. Direct URL or Google Drive share URL
    if (/^https?:\/\//i.test(trimmed)) {
      const driveMatch =
        trimmed.match(/\/file\/d\/([a-zA-Z0-9_-]{10,120})/i) ??
        trimmed.match(/[?&]id=([a-zA-Z0-9_-]{10,120})/i);

      if (driveMatch?.[1]) {
        return { provider: 'drive', id: driveMatch[1], type: slot };
      }

      const parsed = resolveCreatorMediaInput(trimmed, slot);
      if (parsed.ok) {
        return parsed.mediaRef;
      }
      return { provider: 'gcs', id: trimmed, type: slot };
    }

    // 2. Existing Drive file ID (alphanumeric without slashes)
    if (!trimmed.includes('/') && /^[a-zA-Z0-9_-]{18,120}$/.test(trimmed)) {
      return { provider: 'drive', id: trimmed, type: slot };
    }

    // 3. Google Drive Service Account relative path (e.g. Trinetra/Trailer.mp4)
    setProbingSlot(slot);
    try {
      const resolved = await resolveDrivePathWithServiceAccount({ path: trimmed, slot });
      const ref: MediaRef = { provider: 'drive', id: resolved.fileId, type: slot };
      setSlotNotice((prev) => ({
        ...prev,
        [slot]: `Linked from Drive: ${resolved.name}`,
      }));
      return ref;
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Could not locate this path in Google Drive. You can also paste a direct HTTPS video/audio link.';
      setSlotNotice((prev) => ({ ...prev, [slot]: msg }));
      throw new Error(msg);
    } finally {
      setProbingSlot(null);
    }
  };

  const handleDrivePicked = async (slot: 'audio' | 'video', file: DriveBrowseFileItem) => {
    setDrivePickerSlot(null);
    if (slot === 'video') {
      setVideoInput(file.path);
    } else {
      setAudioInput(file.path);
    }
    try {
      const ref = await resolveMediaInput(slot, file.path);
      if (slot === 'video') setVideoRef(ref);
      else setAudioRef(ref);
    } catch {
      // Notice already shown inline
    }
  };

  const handleSaveTrailer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStory) return;

    if (!videoInput.trim() && !audioInput.trim()) {
      onStatusMessage?.({
        type: 'error',
        text:
          lang === 'hi'
            ? 'कृपया कम से कम एक वीडियो या ऑडियो ट्रेलर लिंक/फ़ाइल जोड़ें।'
            : 'Please attach at least one Video or Audio trailer link or Drive path before saving.',
      });
      return;
    }

    setSaving(true);
    try {
      const resolvedVideo = videoInput.trim()
        ? await resolveMediaInput('video', videoInput)
        : null;
      const resolvedAudio = audioInput.trim()
        ? await resolveMediaInput('audio', audioInput)
        : null;

      const record = await saveStoryTrailer({
        storyId: selectedStory.id,
        title: trailerTitle.trim() || undefined,
        videoRef: resolvedVideo,
        audioRef: resolvedAudio,
      });

      setSavedTrailer(record);
      setVideoRef(record.videoRef ?? null);
      setAudioRef(record.audioRef ?? null);

      onStatusMessage?.({
        type: 'success',
        text:
          lang === 'hi'
            ? `"${selectedStory.titleHi || selectedStory.title}" का ट्रेलर / प्रीव्यू सेव हो गया है।`
            : `Saved Trailer / Preview for "${selectedStory.title}". Listeners will see it first in Preview Trailer.`,
      });
    } catch (err) {
      onStatusMessage?.({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Unable to save trailer right now.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveTrailer = async () => {
    if (!selectedStory) return;
    setSaving(true);
    try {
      await removeStoryTrailer(selectedStory.id);
      setSavedTrailer(null);
      setTrailerTitle('');
      setVideoInput('');
      setAudioInput('');
      setVideoRef(null);
      setAudioRef(null);
      setSlotNotice({});
      onStatusMessage?.({
        type: 'success',
        text:
          lang === 'hi'
            ? 'ट्रेलर हटा दिया गया है।'
            : `Removed custom trailer for "${selectedStory.title}".`,
      });
    } finally {
      setSaving(false);
    }
  };

  const hasSavedTrailer = Boolean(savedTrailer?.videoRef || savedTrailer?.audioRef);

  return (
    <section data-testid="studio-trailer-section" className="space-y-5">
      {/* Story Picker + Next Step CTA */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 rounded-2xl bg-[#141418] border border-white/[0.08] p-5">
        <div className="space-y-1.5 flex-1 max-w-md">
          <label
            htmlFor="studio-trailer-story-select"
            className="text-xs font-medium text-[#A39E93] block"
          >
            {lang === 'hi'
              ? 'ट्रेलर / प्रीव्यू के लिए कहानी चुनें'
              : 'Select story for Trailer / Preview'}
          </label>
          <select
            id="studio-trailer-story-select"
            value={selectedStory?.id ?? ''}
            onChange={(e) => onSelectStory(e.target.value)}
            className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C]"
          >
            {stories.length === 0 ? (
              <option value="">
                {lang === 'hi' ? 'पहले एक कहानी बनाएँ' : 'Create a story first'}
              </option>
            ) : (
              stories.map((s) => (
                <option key={s.id} value={s.id}>
                  {lang === 'hi' ? s.titleHi : s.title} ({s.visibility})
                </option>
              ))
            )}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {selectedStory && (
            <button
              type="button"
              data-testid="studio-preview-trailer-btn"
              onClick={() => setPreviewOpen(true)}
              className="min-h-[44px] px-4 rounded-xl bg-[#1C1C24] border border-[#E5A93C]/45 text-[#F3C669] hover:bg-[#E5A93C]/15 text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap"
            >
              <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
              {lang === 'hi' ? 'ट्रेलर प्रीव्यू देखें' : 'Preview Trailer'}
            </button>
          )}
          <button
            type="button"
            onClick={onJumpToEpisodes}
            className="min-h-[44px] px-4 rounded-xl bg-[#0B0B0E] border border-white/15 text-xs font-medium text-[#F5F3EE] hover:border-[#E5A93C]/50 transition-colors whitespace-nowrap"
          >
            {lang === 'hi' ? 'आगे: एपिसोड अपलोड →' : 'Next: Upload Episodes →'}
          </button>
        </div>
      </div>

      {/* Main Trailer / Preview Upload Form */}
      {!selectedStory ? (
        <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-8 text-center space-y-2">
          <Clapperboard className="w-8 h-8 text-[#E5A93C] mx-auto" aria-hidden="true" />
          <p className="text-sm text-[#A39E93]">
            {lang === 'hi'
              ? 'ट्रेलर या प्रीव्यू अपलोड करने से पहले कम से कम एक कहानी बनाएँ।'
              : 'Create a story first to upload its official Trailer or Preview clip before adding episodes.'}
          </p>
        </div>
      ) : (
        <form
          onSubmit={handleSaveTrailer}
          className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 sm:p-6 space-y-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-white/[0.07] pb-4">
            <div className="space-y-1">
              <div className="inline-flex items-center gap-2 text-xs font-semibold text-[#E5A93C]">
                <Clapperboard className="w-4 h-4" aria-hidden="true" />
                <span>
                  {lang === 'hi'
                    ? 'चरण 1 · कहानी ट्रेलर / प्रीव्यू (एपिसोड अपलोड से पहले)'
                    : 'Step 1 · Story Trailer / Preview (Before Episode Upload)'}
                </span>
              </div>
              <h2 className="font-display text-xl font-semibold text-[#F5F3EE]">
                {lang === 'hi' ? selectedStory.titleHi : selectedStory.title}
              </h2>
              <p className="text-xs text-[#A39E93] max-w-2xl leading-relaxed">
                {lang === 'hi'
                  ? 'श्रोताओं को सभी एपिसोड देखने से पहले एक संक्षिप्त वीडियो या ऑडियो झलक दिखाएँ। यह होमपेज के शैली प्रीव्यू में सबसे पहले चलेगा।'
                  : 'Upload a short Video or Audio teaser before publishing full episodes. It plays automatically whenever listeners tap "Preview Trailer" in the genre showcase.'}
              </p>
            </div>

            {hasSavedTrailer && (
              <span
                data-testid="studio-trailer-active-badge"
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/15 border border-emerald-400/35 text-emerald-300 text-xs font-medium"
              >
                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                {lang === 'hi' ? 'ट्रेलर सक्रिय' : 'Trailer Attached'}
              </span>
            )}
          </div>

          {/* Optional Trailer Label */}
          <div className="space-y-1.5 max-w-lg">
            <label
              htmlFor="studio-trailer-title"
              className="text-xs font-medium text-[#D6D2C9] block"
            >
              {lang === 'hi' ? 'ट्रेलर शीर्षक (वैकल्पिक)' : 'Trailer Label (optional)'}
            </label>
            <input
              id="studio-trailer-title"
              type="text"
              value={trailerTitle}
              onChange={(e) => setTrailerTitle(e.target.value)}
              placeholder={
                lang === 'hi' ? 'जैसे: आधिकारिक टीज़र · सीज़न 1' : 'e.g. Official Teaser · Season 1'
              }
              className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] placeholder:text-[#6E6A62] focus:outline-none focus:border-[#E5A93C]"
            />
          </div>

          {/* Video & Audio Trailer Upload Slots */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {/* Video Trailer Slot */}
            <div className="rounded-xl bg-[#0E0E13] border border-white/[0.08] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="studio-trailer-video-input"
                  className="text-xs font-semibold text-[#F5F3EE] inline-flex items-center gap-1.5"
                >
                  <Film className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                  {lang === 'hi' ? 'वीडियो ट्रेलर / प्रीव्यू' : 'Video Trailer / Preview'}
                </label>
                <button
                  type="button"
                  onClick={() => setDrivePickerSlot('video')}
                  className="min-h-[34px] px-2.5 rounded-lg bg-[#181820] border border-white/10 text-[11px] font-medium text-[#F3C669] hover:border-[#E5A93C]/50 inline-flex items-center gap-1.5 transition-colors"
                >
                  <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                  {lang === 'hi' ? 'ड्राइव चुनें' : 'Browse Drive'}
                </button>
              </div>
              <input
                id="studio-trailer-video-input"
                data-testid="studio-trailer-video-input"
                type="text"
                value={videoInput}
                onChange={(e) => setVideoInput(e.target.value)}
                placeholder="Drive path (Story/Trailer.mp4), Drive link, or direct .mp4 URL"
                className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-xs sm:text-sm text-[#F5F3EE] placeholder:text-[#6E6A62] focus:outline-none focus:border-[#E5A93C]"
              />
              {probingSlot === 'video' ? (
                <p className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  Resolving Drive video path...
                </p>
              ) : slotNotice.video ? (
                <p className="text-[11px] text-[#A39E93]">{slotNotice.video}</p>
              ) : videoRef ? (
                <p className="text-[11px] text-emerald-400">
                  Saved ({videoRef.provider}): {videoRef.id.slice(0, 38)}
                </p>
              ) : (
                <p className="text-[11px] text-[#7E7970]">
                  Supports Google Drive path, Drive share link, or direct MP4/WebM link.
                </p>
              )}
            </div>

            {/* Audio Trailer Slot */}
            <div className="rounded-xl bg-[#0E0E13] border border-white/[0.08] p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="studio-trailer-audio-input"
                  className="text-xs font-semibold text-[#F5F3EE] inline-flex items-center gap-1.5"
                >
                  <Mic className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                  {lang === 'hi' ? 'ऑडियो ट्रेलर / प्रोमो' : 'Audio Trailer / Promo'}
                </label>
                <button
                  type="button"
                  onClick={() => setDrivePickerSlot('audio')}
                  className="min-h-[34px] px-2.5 rounded-lg bg-[#181820] border border-white/10 text-[11px] font-medium text-[#F3C669] hover:border-[#E5A93C]/50 inline-flex items-center gap-1.5 transition-colors"
                >
                  <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                  {lang === 'hi' ? 'ड्राइव चुनें' : 'Browse Drive'}
                </button>
              </div>
              <input
                id="studio-trailer-audio-input"
                data-testid="studio-trailer-audio-input"
                type="text"
                value={audioInput}
                onChange={(e) => setAudioInput(e.target.value)}
                placeholder="Drive path (Story/Promo.mp3), Drive link, or direct .mp3/.wav URL"
                className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-xs sm:text-sm text-[#F5F3EE] placeholder:text-[#6E6A62] focus:outline-none focus:border-[#E5A93C]"
              />
              {probingSlot === 'audio' ? (
                <p className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  Resolving Drive audio path...
                </p>
              ) : slotNotice.audio ? (
                <p className="text-[11px] text-[#A39E93]">{slotNotice.audio}</p>
              ) : audioRef ? (
                <p className="text-[11px] text-emerald-400">
                  Saved ({audioRef.provider}): {audioRef.id.slice(0, 38)}
                </p>
              ) : (
                <p className="text-[11px] text-[#7E7970]">
                  Ideal for audio-first stories or voiceover teasers before Episode 1.
                </p>
              )}
            </div>
          </div>

          {/* Save / Remove Actions */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="submit"
                disabled={saving || probingSlot !== null}
                data-testid="studio-save-trailer-btn"
                className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] disabled:opacity-50 inline-flex items-center gap-2 transition-colors"
              >
                {saving ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Save className="w-4 h-4" aria-hidden="true" />
                )}
                {lang === 'hi' ? 'ट्रेलर / प्रीव्यू सेव करें' : 'Save Trailer / Preview'}
              </button>

              {hasSavedTrailer && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleRemoveTrailer()}
                  className="min-h-[44px] px-4 rounded-xl border border-rose-500/30 text-rose-300 hover:bg-rose-500/10 text-xs font-medium inline-flex items-center gap-1.5 transition-colors"
                >
                  <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                  {lang === 'hi' ? 'ट्रेलर हटाएँ' : 'Remove Trailer'}
                </button>
              )}
            </div>

            {savedTrailer?.updatedAt && (
              <span className="text-[11px] text-[#8A857B]">
                Updated {new Date(savedTrailer.updatedAt).toLocaleDateString()}
              </span>
            )}
          </div>
        </form>
      )}

      {/* Drive Folder Picker Modal for Trailer Slots */}
      {drivePickerSlot && (
        <DriveFolderPicker
          slot={drivePickerSlot}
          onClose={() => setDrivePickerSlot(null)}
          onSelectFile={(file) => void handleDrivePicked(drivePickerSlot, file)}
        />
      )}

      {/* Live Inline Minimal Trailer Preview */}
      {previewOpen && selectedStory && (
        <MinimalTrailerPopup
          story={selectedStory}
          episodes={episodes}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </section>
  );
};
