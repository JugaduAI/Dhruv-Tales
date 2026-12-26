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
import { StorageUploadButton } from './StorageUploadButton';
import { useLanguage } from '../../hooks/useLanguage';
import { resolveCreatorMediaInput } from '../../services/media';
import {
  resolveDrivePathWithServiceAccount,
  type DriveBrowseFileItem,
} from '../../services/media/drivePathClient';
import {
  getEpisodeDemoReel,
  getEpisodeDemoReelsForStory,
  getStoryTrailer,
  removeEpisodeDemoReel,
  removeStoryTrailer,
  saveEpisodeDemoReel,
  saveStoryTrailer,
} from '../../services/media/trailerStore';
import type {
  Episode,
  EpisodeDemoReelRecord,
  MediaRef,
  Story,
  StoryTrailerRecord,
} from '../../types';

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
  const [drivePickerSlot, setDrivePickerSlot] = useState<
    'audio' | 'video' | 'ep-audio' | 'ep-video' | null
  >(null);
  const [saving, setSaving] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewEpisodeReel, setPreviewEpisodeReel] = useState<{
    episode: Episode;
    mediaRef: MediaRef;
    title?: string;
  } | null>(null);

  // Episode-level Free Demo / Intro Reel state
  const storyEpisodes = episodes
    .filter((ep) => selectedStory && ep.storyId === selectedStory.id)
    .sort((a, b) => a.episodeNumber - b.episodeNumber);
  const [selectedEpId, setSelectedEpId] = useState('');
  const [episodeReels, setEpisodeReels] = useState<EpisodeDemoReelRecord[]>([]);
  const [epReelTitle, setEpReelTitle] = useState('');
  const [epVideoInput, setEpVideoInput] = useState('');
  const [epAudioInput, setEpAudioInput] = useState('');
  const [epVideoRef, setEpVideoRef] = useState<MediaRef | null>(null);
  const [epAudioRef, setEpAudioRef] = useState<MediaRef | null>(null);
  const [savingEpReel, setSavingEpReel] = useState(false);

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
      setEpisodeReels([]);
      setSelectedEpId('');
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

    const reels = getEpisodeDemoReelsForStory(selectedStory.id);
    setEpisodeReels(reels);
    const firstEp = episodes
      .filter((ep) => ep.storyId === selectedStory.id)
      .sort((a, b) => a.episodeNumber - b.episodeNumber)[0];
    setSelectedEpId(firstEp?.id ?? '');
  }, [episodes, selectedStory]);

  // Hydrate episode demo reel inputs whenever selected episode changes
  useEffect(() => {
    if (!selectedStory || !selectedEpId) {
      setEpReelTitle('');
      setEpVideoInput('');
      setEpAudioInput('');
      setEpVideoRef(null);
      setEpAudioRef(null);
      return;
    }
    const existing = getEpisodeDemoReel(selectedStory.id, selectedEpId);
    setEpReelTitle(existing?.title ?? '');
    setEpVideoRef(existing?.videoRef ?? null);
    setEpAudioRef(existing?.audioRef ?? null);
    setEpVideoInput(existing?.videoRef?.id ?? '');
    setEpAudioInput(existing?.audioRef?.id ?? '');
  }, [selectedEpId, selectedStory]);

  const resolveMediaInput = async (
    slot: 'video' | 'audio',
    rawValue: string
  ): Promise<MediaRef | null> => {
    const trimmed = rawValue.trim();
    if (!trimmed) return null;

    // 0. Provider-independent relative S3/B2 object path (e.g. trailers/story-id/file.mp4)
    if (/^(audio|video|trailers|demos|thumbnails)\/[a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+$/.test(trimmed) && !trimmed.includes('..')) {
      return { provider: 's3', id: trimmed, type: slot };
    }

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

  const handleDrivePicked = async (
    slot: 'audio' | 'video' | 'ep-audio' | 'ep-video',
    file: DriveBrowseFileItem
  ) => {
    setDrivePickerSlot(null);
    const mediaSlot: 'audio' | 'video' =
      slot === 'video' || slot === 'ep-video' ? 'video' : 'audio';

    if (slot === 'video') setVideoInput(file.path);
    else if (slot === 'audio') setAudioInput(file.path);
    else if (slot === 'ep-video') setEpVideoInput(file.path);
    else setEpAudioInput(file.path);

    try {
      const ref = await resolveMediaInput(mediaSlot, file.path);
      if (slot === 'video') setVideoRef(ref);
      else if (slot === 'audio') setAudioRef(ref);
      else if (slot === 'ep-video') setEpVideoRef(ref);
      else setEpAudioRef(ref);
    } catch {
      // Notice already shown inline
    }
  };

  const handleSaveEpisodeReel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedStory || !selectedEpId) return;

    if (!epVideoInput.trim() && !epAudioInput.trim()) {
      onStatusMessage?.({
        type: 'error',
        text:
          lang === 'hi'
            ? 'कृपया एपिसोड डेमो रील के लिए कम से कम एक वीडियो या ऑडियो लिंक जोड़ें।'
            : 'Please attach at least one Video or Audio link for the Episode Demo / Intro Reel.',
      });
      return;
    }

    setSavingEpReel(true);
    try {
      const resolvedVideo = epVideoInput.trim()
        ? await resolveMediaInput('video', epVideoInput)
        : null;
      const resolvedAudio = epAudioInput.trim()
        ? await resolveMediaInput('audio', epAudioInput)
        : null;

      saveEpisodeDemoReel({
        storyId: selectedStory.id,
        episodeId: selectedEpId,
        title: epReelTitle.trim() || undefined,
        videoRef: resolvedVideo,
        audioRef: resolvedAudio,
      });

      setEpVideoRef(resolvedVideo);
      setEpAudioRef(resolvedAudio);
      setEpisodeReels(getEpisodeDemoReelsForStory(selectedStory.id));

      const ep = storyEpisodes.find((x) => x.id === selectedEpId);
      onStatusMessage?.({
        type: 'success',
        text:
          lang === 'hi'
            ? `एपिसोड ${ep?.episodeNumber ?? ''} की मुफ़्त डेमो / इंट्रो रील सेव हो गई है।`
            : `Saved Free Demo / Intro Reel for Episode ${ep?.episodeNumber ?? ''}. Listeners can watch it free on the story page and Home feed.`,
      });
    } catch (err) {
      onStatusMessage?.({
        type: 'error',
        text:
          err instanceof Error ? err.message : 'Unable to save episode demo reel right now.',
      });
    } finally {
      setSavingEpReel(false);
    }
  };

  const handleRemoveEpisodeReel = (episodeId: string) => {
    if (!selectedStory) return;
    removeEpisodeDemoReel(selectedStory.id, episodeId);
    setEpisodeReels(getEpisodeDemoReelsForStory(selectedStory.id));
    if (selectedEpId === episodeId) {
      setEpReelTitle('');
      setEpVideoInput('');
      setEpAudioInput('');
      setEpVideoRef(null);
      setEpAudioRef(null);
    }
    onStatusMessage?.({
      type: 'success',
      text:
        lang === 'hi'
          ? 'एपिसोड डेमो रील हटा दी गई है।'
          : 'Removed episode demo / intro reel.',
    });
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
                <div className="flex items-center gap-1.5 flex-wrap justify-end">
                  <StorageUploadButton
                    storyId={selectedStory.id}
                    category="video"
                    purpose="trailer"
                    compact
                    label={lang === 'hi' ? 'अपलोड MP4/WebM' : 'Upload File'}
                    testId="studio-upload-trailer-video-btn"
                    onUploaded={(res) => {
                      setVideoInput(res.objectPath);
                      setVideoRef(res.mediaRef);
                      setSlotNotice((prev) => ({
                        ...prev,
                        video: `Uploaded to storage: ${res.objectPath}`,
                      }));
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setDrivePickerSlot('video')}
                    className="min-h-[34px] px-2.5 rounded-lg bg-[#181820] border border-white/10 text-[11px] font-medium text-[#F3C669] hover:border-[#E5A93C]/50 inline-flex items-center gap-1.5 transition-colors"
                  >
                    <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                    {lang === 'hi' ? 'ड्राइव चुनें' : 'Browse Drive'}
                  </button>
                </div>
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
                <div className="flex items-center gap-1.5 flex-wrap justify-end">
                  <StorageUploadButton
                    storyId={selectedStory.id}
                    category="audio"
                    purpose="trailer"
                    compact
                    label={lang === 'hi' ? 'अपलोड MP3/M4A' : 'Upload File'}
                    testId="studio-upload-trailer-audio-btn"
                    onUploaded={(res) => {
                      setAudioInput(res.objectPath);
                      setAudioRef(res.mediaRef);
                      setSlotNotice((prev) => ({
                        ...prev,
                        audio: `Uploaded to storage: ${res.objectPath}`,
                      }));
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setDrivePickerSlot('audio')}
                    className="min-h-[34px] px-2.5 rounded-lg bg-[#181820] border border-white/10 text-[11px] font-medium text-[#F3C669] hover:border-[#E5A93C]/50 inline-flex items-center gap-1.5 transition-colors"
                  >
                    <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                    {lang === 'hi' ? 'ड्राइव चुनें' : 'Browse Drive'}
                  </button>
                </div>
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

      {/* Episode-Level Free Demo / Intro Reels Manager */}
      {selectedStory && storyEpisodes.length > 0 && (
        <form
          onSubmit={handleSaveEpisodeReel}
          data-testid="studio-episode-demo-reel-form"
          className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 sm:p-6 space-y-5"
        >
          <div className="space-y-1 border-b border-white/[0.07] pb-4">
            <div className="inline-flex items-center gap-2 text-xs font-semibold text-[#E5A93C]">
              <Film className="w-4 h-4" aria-hidden="true" />
              <span>
                {lang === 'hi'
                  ? 'वैकल्पिक · एपिसोड मुफ़्त डेमो / इंट्रो रील'
                  : 'Optional · Episode Free Demo / Intro Reels'}
              </span>
            </div>
            <p className="text-xs text-[#A39E93] max-w-2xl leading-relaxed">
              {lang === 'hi'
                ? 'किसी खास एपिसोड की छोटी मुफ़्त झलक जोड़ें। यह तुरंत उस कहानी के पेज और "रील्स" मेनू में दिखेगी।'
                : 'Attach a short free preview reel for any specific episode. It appears immediately on that story page and in the Reels menu tab.'}
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label
                htmlFor="studio-ep-reel-select"
                className="text-xs font-medium text-[#D6D2C9] block"
              >
                {lang === 'hi' ? 'एपिसोड चुनें' : 'Select Episode'}
              </label>
              <select
                id="studio-ep-reel-select"
                data-testid="studio-ep-reel-select"
                value={selectedEpId}
                onChange={(e) => setSelectedEpId(e.target.value)}
                className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C]"
              >
                {storyEpisodes.map((ep) => (
                  <option key={ep.id} value={ep.id}>
                    Ep {ep.episodeNumber} · {lang === 'hi' ? ep.titleHi || ep.title : ep.title}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="studio-ep-reel-title"
                className="text-xs font-medium text-[#D6D2C9] block"
              >
                {lang === 'hi' ? 'रील शीर्षक (वैकल्पिक)' : 'Reel Label (optional)'}
              </label>
              <input
                id="studio-ep-reel-title"
                type="text"
                value={epReelTitle}
                onChange={(e) => setEpReelTitle(e.target.value)}
                placeholder={lang === 'hi' ? 'जैसे: एपिसोड 2 की झलक' : 'e.g. Ep 2 Sneak Peek'}
                className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] placeholder:text-[#6E6A62] focus:outline-none focus:border-[#E5A93C]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-xl bg-[#0E0E13] border border-white/[0.08] p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="studio-ep-reel-video"
                  className="text-xs font-semibold text-[#F5F3EE] inline-flex items-center gap-1.5"
                >
                  <Film className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                  {lang === 'hi' ? 'एपिसोड वीडियो डेमो रील' : 'Episode Video Demo Reel'}
                </label>
                <div className="flex items-center gap-1.5 flex-wrap justify-end">
                  <StorageUploadButton
                    storyId={selectedStory.id}
                    episodeId={selectedEpId || undefined}
                    category="video"
                    purpose="demo"
                    compact
                    label={lang === 'hi' ? 'अपलोड फ़ाइल' : 'Upload File'}
                    testId="studio-upload-ep-reel-video-btn"
                    onUploaded={(res) => {
                      setEpVideoInput(res.objectPath);
                      setEpVideoRef(res.mediaRef);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setDrivePickerSlot('ep-video')}
                    className="min-h-[34px] px-2.5 rounded-lg bg-[#181820] border border-white/10 text-[11px] font-medium text-[#F3C669] hover:border-[#E5A93C]/50 inline-flex items-center gap-1.5 transition-colors"
                  >
                    <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                    {lang === 'hi' ? 'ड्राइव चुनें' : 'Browse Drive'}
                  </button>
                </div>
              </div>
              <input
                id="studio-ep-reel-video"
                data-testid="studio-ep-reel-video-input"
                type="text"
                value={epVideoInput}
                onChange={(e) => setEpVideoInput(e.target.value)}
                placeholder="Direct HTTPS .mp4/.webm URL, media ID, or Drive path"
                className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-xs sm:text-sm text-[#F5F3EE] placeholder:text-[#6E6A62] focus:outline-none focus:border-[#E5A93C]"
              />
              {epVideoRef && (
                <p className="text-[11px] text-emerald-400">
                  Saved ({epVideoRef.provider}): {epVideoRef.id.slice(0, 38)}
                </p>
              )}
            </div>

            <div className="rounded-xl bg-[#0E0E13] border border-white/[0.08] p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="studio-ep-reel-audio"
                  className="text-xs font-semibold text-[#F5F3EE] inline-flex items-center gap-1.5"
                >
                  <Mic className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                  {lang === 'hi' ? 'एपिसोड ऑडियो डेमो रील' : 'Episode Audio Demo Reel'}
                </label>
                <div className="flex items-center gap-1.5 flex-wrap justify-end">
                  <StorageUploadButton
                    storyId={selectedStory.id}
                    episodeId={selectedEpId || undefined}
                    category="audio"
                    purpose="demo"
                    compact
                    label={lang === 'hi' ? 'अपलोड फ़ाइल' : 'Upload File'}
                    testId="studio-upload-ep-reel-audio-btn"
                    onUploaded={(res) => {
                      setEpAudioInput(res.objectPath);
                      setEpAudioRef(res.mediaRef);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => setDrivePickerSlot('ep-audio')}
                    className="min-h-[34px] px-2.5 rounded-lg bg-[#181820] border border-white/10 text-[11px] font-medium text-[#F3C669] hover:border-[#E5A93C]/50 inline-flex items-center gap-1.5 transition-colors"
                  >
                    <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                    {lang === 'hi' ? 'ड्राइव चुनें' : 'Browse Drive'}
                  </button>
                </div>
              </div>
              <input
                id="studio-ep-reel-audio"
                data-testid="studio-ep-reel-audio-input"
                type="text"
                value={epAudioInput}
                onChange={(e) => setEpAudioInput(e.target.value)}
                placeholder="Direct HTTPS .mp3/.wav URL, media ID, or Drive path"
                className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-xs sm:text-sm text-[#F5F3EE] placeholder:text-[#6E6A62] focus:outline-none focus:border-[#E5A93C]"
              />
              {epAudioRef && (
                <p className="text-[11px] text-emerald-400">
                  Saved ({epAudioRef.provider}): {epAudioRef.id.slice(0, 38)}
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="submit"
              disabled={savingEpReel || probingSlot !== null || !selectedEpId}
              data-testid="studio-save-ep-reel-btn"
              className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] disabled:opacity-50 inline-flex items-center gap-2 transition-colors"
            >
              {savingEpReel ? (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="w-4 h-4" aria-hidden="true" />
              )}
              {lang === 'hi' ? 'एपिसोड डेमो रील सेव करें' : 'Save Episode Demo Reel'}
            </button>
          </div>

          {episodeReels.length > 0 && (
            <div className="border-t border-white/[0.07] pt-4 space-y-2.5">
              <p className="text-xs font-semibold text-[#D6D2C9]">
                {lang === 'hi'
                  ? `अपलोड की गई एपिसोड डेमो रील्स (${episodeReels.length})`
                  : `Uploaded Episode Demo Reels (${episodeReels.length})`}
              </p>
              <div className="divide-y divide-white/[0.06] rounded-xl bg-[#0E0E13] border border-white/[0.08] overflow-hidden">
                {episodeReels.map((reel) => {
                  const ep = storyEpisodes.find((x) => x.id === reel.episodeId);
                  if (!ep) return null;
                  const preferred = reel.videoRef ?? reel.audioRef;
                  if (!preferred) return null;
                  return (
                    <div
                      key={reel.episodeId}
                      className="px-4 py-3 flex flex-wrap items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[#F5F3EE] truncate">
                          Ep {ep.episodeNumber} · {reel.title || (lang === 'hi' ? ep.titleHi || ep.title : ep.title)}
                        </p>
                        <p className="text-[11px] text-[#9B968B]">
                          {preferred.type === 'video' ? 'Video' : 'Audio'} · {preferred.provider}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            setPreviewEpisodeReel({
                              episode: ep,
                              mediaRef: preferred,
                              title: reel.title,
                            })
                          }
                          className="min-h-[34px] px-3 rounded-lg bg-[#1C1C24] border border-[#E5A93C]/40 text-[#F3C669] text-[11px] font-medium inline-flex items-center gap-1"
                        >
                          <Play className="w-3 h-3 fill-current" aria-hidden="true" />
                          {lang === 'hi' ? 'देखें' : 'Preview'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemoveEpisodeReel(ep.id)}
                          aria-label={`Remove demo reel for Episode ${ep.episodeNumber}`}
                          className="min-h-[34px] px-2.5 rounded-lg border border-rose-500/30 text-rose-300 hover:bg-rose-500/10 text-[11px] inline-flex items-center"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </form>
      )}

      {/* Drive Folder Picker Modal for Trailer / Demo Reel Slots */}
      {drivePickerSlot && (
        <DriveFolderPicker
          slot={drivePickerSlot === 'video' || drivePickerSlot === 'ep-video' ? 'video' : 'audio'}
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

      {/* Live Inline Episode Demo Reel Preview */}
      {previewEpisodeReel && selectedStory && (
        <MinimalTrailerPopup
          story={selectedStory}
          episodes={episodes}
          mediaRefOverride={previewEpisodeReel.mediaRef}
          episodeOverride={previewEpisodeReel.episode}
          reelTitle={
            previewEpisodeReel.title ||
            (lang === 'hi'
              ? previewEpisodeReel.episode.titleHi || previewEpisodeReel.episode.title
              : previewEpisodeReel.episode.title)
          }
          reelBadge={
            lang === 'hi'
              ? `एपि. ${previewEpisodeReel.episode.episodeNumber} डेमो`
              : `Ep ${previewEpisodeReel.episode.episodeNumber} Demo`
          }
          onClose={() => setPreviewEpisodeReel(null)}
        />
      )}
    </section>
  );
};
