import React, { useState } from 'react';
import type { User } from '@supabase/supabase-js';
import { AlertTriangle, Loader2, Save, X } from 'lucide-react';
import { AutoResizeTextarea } from '../AutoResizeTextarea';
import { CoverImageUploader } from '../CoverImageUploader';
import { StorageUploadButton } from '../studio/StorageUploadButton';
import { isMediaRefUnavailable } from '../../utils/mediaAvailability';
import type {
  Category,
  ContentLanguage,
  CoverTheme,
  Creator,
  Episode,
  Story,
  StoryFormat,
  StoryVisibility,
  UserProfile,
} from '../../types';
import {
  adminSaveCreatorCms,
  adminSaveEpisodeCms,
  adminSaveStoryCms,
  adminUpdateUserDisplayName,
} from '../../services/supabase/adminCmsService';
import { useBilingualAutoTranslate } from '../../services/translate/translateService';

const COVER_THEMES: CoverTheme[] = [
  'mythology-gold',
  'horror-amber',
  'thriller-noir',
  'romance-mist',
  'crime-deco',
  'kids-lantern',
  'motivation-dawn',
  'comedy-bazaar',
  'mystery-emerald',
  'folklore-crimson',
  'scifi-indigo',
  'drama-sepia',
];

interface StoryModalProps {
  firebaseUser: User | null;
  actor: UserProfile;
  story: Story | null;
  categories: Category[];
  creators: Creator[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export const AdminStoryEditorModal: React.FC<StoryModalProps> = ({
  firebaseUser,
  actor,
  story,
  categories,
  creators,
  onClose,
  onSaved,
}) => {
  const isEdit = Boolean(story);
  const defaultCreator = creators[0];
  const [title, setTitle] = useState(story?.title ?? '');
  const [titleHi, setTitleHi] = useState(story?.titleHi ?? '');
  const [synopsis, setSynopsis] = useState(story?.synopsis ?? '');
  const [synopsisHi, setSynopsisHi] = useState(story?.synopsisHi ?? '');
  const [genreId, setGenreId] = useState(story?.genreId ?? categories[0]?.id ?? 'mythology');
  const [creatorId, setCreatorId] = useState(story?.creatorId ?? defaultCreator?.id ?? 'creator-admin');
  const [language, setLanguage] = useState<ContentLanguage>(story?.language ?? 'bilingual');
  const [format, setFormat] = useState<StoryFormat>(story?.format ?? 'audio');
  const [visibility, setVisibility] = useState<StoryVisibility>(story?.visibility ?? 'published');
  const [coverTheme, setCoverTheme] = useState<CoverTheme>(story?.coverTheme ?? 'mythology-gold');
  const [coverUrl, setCoverUrl] = useState(story?.coverUrl ?? '');
  const [backdropUrl, setBackdropUrl] = useState(story?.backdropUrl ?? '');
  const [priceOverride, setPriceOverride] = useState(
    story?.priceOverrideCoins !== null && story?.priceOverrideCoins !== undefined
      ? String(story.priceOverrideCoins)
      : ''
  );
  const [isTrending, setIsTrending] = useState(Boolean(story?.isTrending));
  const [isEditorsPick, setIsEditorsPick] = useState(Boolean(story?.isEditorsPick));
  const [isPopular, setIsPopular] = useState(Boolean(story?.isPopular));
  const [isFeatured, setIsFeatured] = useState(Boolean(story?.isFeatured));
  const [isInteractive, setIsInteractive] = useState(Boolean(story?.isInteractive));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { translatingTarget, scheduleTranslation } = useBilingualAutoTranslate(500);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const effectiveTitle = title.trim() || titleHi.trim();
    const effectiveSynopsis = synopsis.trim() || synopsisHi.trim();
    if (!effectiveTitle || !effectiveSynopsis) {
      setError('Story title and synopsis are required.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const selectedCreator = creators.find((c) => c.id === creatorId);
      await adminSaveStoryCms(
        firebaseUser,
        actor,
        {
          id: story?.id,
          title: effectiveTitle,
          titleHi: titleHi.trim() || effectiveTitle,
          synopsis: effectiveSynopsis,
          synopsisHi: synopsisHi.trim() || effectiveSynopsis,
          genreId,
          language,
          creatorId,
          creatorName: selectedCreator?.name ?? story?.creatorName ?? 'Dhruv Tales Studio',
          creatorOwnerUid: selectedCreator?.ownerUid ?? story?.creatorOwnerUid ?? actor.uid,
          coverUrl,
          backdropUrl,
          coverTheme,
          visibility,
          format,
          isInteractive,
          isTrending,
          isEditorsPick,
          isPopular,
          isFeatured,
          priceOverrideCoins: priceOverride.trim() === '' ? null : Math.max(0, Math.floor(Number(priceOverride) || 0)),
        },
        isEdit
      );
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save story.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? 'Edit Story' : 'Create Story'}
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-2xl rounded-2xl bg-[#141418] border border-white/12 p-6 space-y-4 my-8"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-display text-xl font-semibold text-[#F5F3EE]">
            {isEdit ? `Edit Story: ${story?.title}` : 'Add New Story'}
          </h3>
          <button type="button" onClick={onClose} className="p-2 text-[#A39E93] hover:text-[#F5F3EE]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-[#A39E93] flex items-center justify-between gap-2">
              <span>Title (EN) *</span>
              {translatingTarget.adminStoryTitle === 'en' && (
                <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  Translating…
                </span>
              )}
            </span>
            <input
              value={title}
              onChange={(e) => {
                const nextVal = e.target.value;
                setTitle(nextVal);
                scheduleTranslation('adminStoryTitle', nextVal, 'en', setTitleHi);
              }}
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93] flex items-center justify-between gap-2">
              <span>Title (HI)</span>
              {translatingTarget.adminStoryTitle === 'hi' && (
                <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  Translating…
                </span>
              )}
            </span>
            <input
              value={titleHi}
              onChange={(e) => {
                const nextVal = e.target.value;
                setTitleHi(nextVal);
                scheduleTranslation('adminStoryTitle', nextVal, 'hi', setTitle);
              }}
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-[#A39E93] flex items-center justify-between gap-2">
              <span>Synopsis (EN) *</span>
              {translatingTarget.adminStorySynopsis === 'en' && (
                <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  Translating…
                </span>
              )}
            </span>
            <AutoResizeTextarea
              minRows={3}
              value={synopsis}
              onChange={(e) => {
                const nextVal = e.target.value;
                setSynopsis(nextVal);
                scheduleTranslation('adminStorySynopsis', nextVal, 'en', setSynopsisHi);
              }}
              className="w-full p-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93] flex items-center justify-between gap-2">
              <span>Synopsis (HI)</span>
              {translatingTarget.adminStorySynopsis === 'hi' && (
                <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  Translating…
                </span>
              )}
            </span>
            <AutoResizeTextarea
              minRows={3}
              value={synopsisHi}
              onChange={(e) => {
                const nextVal = e.target.value;
                setSynopsisHi(nextVal);
                scheduleTranslation('adminStorySynopsis', nextVal, 'hi', setSynopsis);
              }}
              className="w-full p-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-[#A39E93]">Genre / Category</span>
            <select
              value={genreId}
              onChange={(e) => setGenreId(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            >
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.nameEn}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93]">Creator</span>
            <select
              value={creatorId}
              onChange={(e) => setCreatorId(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            >
              {creators.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93]">Language</span>
            <select
              value={language}
              onChange={(e) => setLanguage(e.target.value as ContentLanguage)}
              className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            >
              <option value="bilingual">Bilingual</option>
              <option value="hi">Hindi</option>
              <option value="en">English</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93]">Format</span>
            <select
              value={format}
              onChange={(e) => setFormat(e.target.value as StoryFormat)}
              className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            >
              <option value="audio">Audio</option>
              <option value="video">Video</option>
              <option value="hybrid">Hybrid (Audio + Video)</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93]">Visibility</span>
            <select
              value={visibility}
              onChange={(e) => setVisibility(e.target.value as StoryVisibility)}
              className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            >
              <option value="published">Published</option>
              <option value="draft">Draft</option>
              <option value="archived">Archived</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93]">Story Price Override (Stars)</span>
            <input
              type="number"
              min={0}
              placeholder="Empty = per-episode"
              value={priceOverride}
              onChange={(e) => setPriceOverride(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
        </div>

        <div className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span className="text-[#A39E93]">Cover Theme</span>
            <select
              value={coverTheme}
              onChange={(e) => setCoverTheme(e.target.value as CoverTheme)}
              className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            >
              {COVER_THEMES.map((th) => (
                <option key={th} value={th}>
                  {th}
                </option>
              ))}
            </select>
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <CoverImageUploader
              orientation="portrait"
              label="Portrait Cover (Story Cards)"
              value={coverUrl}
              onChange={setCoverUrl}
              disabled={saving}
              compact
            />
            <CoverImageUploader
              orientation="landscape"
              label="Landscape Poster (Hero Banner)"
              value={backdropUrl}
              onChange={setBackdropUrl}
              disabled={saving}
              compact
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-4 text-xs text-[#D6D2C9] pt-1">
          {[
            ['Featured', isFeatured, setIsFeatured],
            ["Editor's Pick", isEditorsPick, setIsEditorsPick],
            ['Trending', isTrending, setIsTrending],
            ['Popular', isPopular, setIsPopular],
            ['Interactive', isInteractive, setIsInteractive],
          ].map(([label, val, setter]) => (
            <label key={label as string} className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={val as boolean}
                onChange={(e) => (setter as React.Dispatch<React.SetStateAction<boolean>>)(e.target.checked)}
                className="accent-[#E5A93C]"
              />
              <span>{label as string}</span>
            </label>
          ))}
        </div>

        {error && <p className="text-xs text-[#F5C2B4]">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] px-4 rounded-xl border border-white/15 text-xs text-[#D6D2C9]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="min-h-[40px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'Saving...' : isEdit ? 'Save Story' : 'Create Story'}
          </button>
        </div>
      </form>
    </div>
  );
};

interface EpisodeModalProps {
  firebaseUser: User | null;
  actor: UserProfile;
  episode: Episode | null;
  stories: Story[];
  defaultStoryId?: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export const AdminEpisodeEditorModal: React.FC<EpisodeModalProps> = ({
  firebaseUser,
  actor,
  episode,
  stories,
  defaultStoryId,
  onClose,
  onSaved,
}) => {
  const isEdit = Boolean(episode);
  const [storyId, setStoryId] = useState(episode?.storyId ?? defaultStoryId ?? stories[0]?.id ?? '');
  const [episodeNumber, setEpisodeNumber] = useState(String(episode?.episodeNumber ?? 1));
  const [title, setTitle] = useState(episode?.title ?? '');
  const [titleHi, setTitleHi] = useState(episode?.titleHi ?? '');
  const [description, setDescription] = useState(episode?.description ?? '');
  const [descriptionHi, setDescriptionHi] = useState(episode?.descriptionHi ?? '');
  const [durationSec, setDurationSec] = useState(String(episode?.durationSec ?? 180));
  const [priceCoins, setPriceCoins] = useState(String(episode?.priceCoins ?? 0));
  const [provider, setProvider] = useState<'demo' | 's3'>(
    episode?.mediaRef?.provider === 'demo' ? 'demo' : 's3'
  );
  const initialAudioUnavailable =
    isEdit &&
    Boolean(
      (episode?.audioRef && isMediaRefUnavailable(episode.audioRef)) ||
        (episode?.mediaRef && isMediaRefUnavailable(episode.mediaRef))
    );
  const initialVideoUnavailable =
    isEdit && Boolean(episode?.videoMediaRef && isMediaRefUnavailable(episode.videoMediaRef));
  const [mediaId, setMediaId] = useState(
    episode?.mediaRef && !isMediaRefUnavailable(episode.mediaRef) ? episode.mediaRef.id : ''
  );
  const [mediaType, setMediaType] = useState<'audio' | 'video'>(
    episode?.mediaRef?.type === 'video' ? 'video' : 'audio'
  );
  const [videoObjectPath, setVideoObjectPath] = useState(
    episode?.videoMediaRef?.provider === 's3' && !isMediaRefUnavailable(episode.videoMediaRef)
      ? episode.videoMediaRef.id
      : ''
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { translatingTarget, scheduleTranslation } = useBilingualAutoTranslate(500);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const effectiveTitle = title.trim() || titleHi.trim();
    if (!storyId || !effectiveTitle) {
      setError('Story and Episode title are required.');
      return;
    }
    if (!mediaId.trim()) {
      setError(
        'Upload a replacement file to Backblaze B2 storage or provide a valid relative object path (e.g. audio/story-id/ep-1.mp3).'
      );
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const parentStory = stories.find((s) => s.id === storyId);
      await adminSaveEpisodeCms(
        firebaseUser,
        actor,
        {
          id: episode?.id,
          storyId,
          creatorOwnerUid: parentStory?.creatorOwnerUid ?? actor.uid,
          episodeNumber: Math.max(1, Math.floor(Number(episodeNumber) || 1)),
          title: effectiveTitle,
          titleHi: titleHi.trim() || effectiveTitle,
          description: description.trim() || descriptionHi.trim(),
          descriptionHi: descriptionHi.trim() || description.trim(),
          durationSec: Math.max(10, Math.floor(Number(durationSec) || 180)),
          priceCoins: Math.max(0, Math.floor(Number(priceCoins) || 0)),
          provider,
          mediaId: mediaId.trim(),
          mediaType,
          videoObjectPath,
        },
        isEdit
      );
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save episode.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? 'Edit Episode' : 'Add Episode'}
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-xl rounded-2xl bg-[#141418] border border-white/12 p-6 space-y-4 my-8"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-display text-xl font-semibold text-[#F5F3EE]">
            {isEdit ? `Edit Episode ${episode?.episodeNumber}` : 'Add New Episode'}
          </h3>
          <button type="button" onClick={onClose} className="p-2 text-[#A39E93] hover:text-[#F5F3EE]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <label className="sm:col-span-2 space-y-1">
            <span className="text-[#A39E93]">Story</span>
            <select
              disabled={isEdit}
              value={storyId}
              onChange={(e) => setStoryId(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE] disabled:opacity-60"
            >
              {stories.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93]">Episode #</span>
            <input
              type="number"
              min={1}
              value={episodeNumber}
              onChange={(e) => setEpisodeNumber(e.target.value)}
              className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-[#A39E93] flex items-center justify-between gap-2">
              <span>Title (EN) *</span>
              {translatingTarget.adminEpTitle === 'en' && (
                <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  Translating…
                </span>
              )}
            </span>
            <input
              value={title}
              onChange={(e) => {
                const nextVal = e.target.value;
                setTitle(nextVal);
                scheduleTranslation('adminEpTitle', nextVal, 'en', setTitleHi);
              }}
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93] flex items-center justify-between gap-2">
              <span>Title (HI)</span>
              {translatingTarget.adminEpTitle === 'hi' && (
                <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  Translating…
                </span>
              )}
            </span>
            <input
              value={titleHi}
              onChange={(e) => {
                const nextVal = e.target.value;
                setTitleHi(nextVal);
                scheduleTranslation('adminEpTitle', nextVal, 'hi', setTitle);
              }}
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-[#A39E93]">Duration (seconds)</span>
            <input
              type="number"
              min={10}
              value={durationSec}
              onChange={(e) => setDurationSec(e.target.value)}
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93]">Price (Stars, 0 = Free)</span>
            <input
              type="number"
              min={0}
              value={priceCoins}
              onChange={(e) => setPriceCoins(e.target.value)}
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
        </div>

        {(initialAudioUnavailable || initialVideoUnavailable) && (
          <div
            role="status"
            className="rounded-xl bg-amber-500/10 border border-amber-400/30 p-3 flex items-start gap-2 text-xs text-amber-200"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" aria-hidden="true" />
            <span>
              Media unavailable on the existing reference. Upload a replacement file below — the episode ID, purchases, unlocks, and user progress will be preserved, and the old reference is only replaced after a successful upload.
            </span>
          </div>
        )}

        <div className="rounded-xl bg-[#0B0B0E] border border-white/10 p-3.5 space-y-3 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="text-[#A39E93]">Format</span>
              <select
                value={mediaType}
                onChange={(e) => setMediaType(e.target.value as 'audio' | 'video')}
                className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#141418] border border-white/12 text-[#F5F3EE]"
              >
                <option value="audio">Audio</option>
                <option value="video">Video</option>
              </select>
            </label>
            <div className="flex flex-col justify-end">
              <StorageUploadButton
                storyId={storyId}
                episodeId={episode?.id || undefined}
                episodeNumber={Math.max(1, Math.floor(Number(episodeNumber) || 1))}
                category={mediaType}
                purpose="episode"
                compact
                label={
                  initialAudioUnavailable || mediaId.trim()
                    ? mediaType === 'video'
                      ? 'Replace Video'
                      : 'Replace Audio'
                    : mediaType === 'video'
                      ? 'Upload Video'
                      : 'Upload Audio'
                }
                testId="admin-ep-upload-primary-btn"
                onUploaded={(res) => {
                  setProvider('s3');
                  setMediaId(res.objectPath);
                }}
              />
            </div>
          </div>

          <label className="block space-y-1">
            <span className="text-[#A39E93]">Storage Object Path (B2 / S3)</span>
            <input
              value={mediaId}
              onChange={(e) => {
                setProvider('s3');
                setMediaId(e.target.value);
              }}
              placeholder="Dhruv-Tales/admin_12345678901/story_abcd/ep-1/audio/ep-1-v1.mp3"
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#141418] border border-white/12 text-[#F5F3EE]"
            />
          </label>

          <div className="space-y-2 pt-2 border-t border-white/[0.06]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[#A39E93]">Optional Video Object Path (for Audio/Video switch)</span>
              <StorageUploadButton
                storyId={storyId}
                episodeId={episode?.id || undefined}
                episodeNumber={Math.max(1, Math.floor(Number(episodeNumber) || 1))}
                category="video"
                purpose="episode"
                compact
                label={initialVideoUnavailable || videoObjectPath.trim() ? 'Replace Video' : 'Upload Video'}
                testId="admin-ep-upload-video-btn"
                onUploaded={(res) => {
                  setVideoObjectPath(res.objectPath);
                }}
              />
            </div>
            <input
              value={videoObjectPath}
              onChange={(e) => setVideoObjectPath(e.target.value)}
              placeholder="Dhruv-Tales/admin_12345678901/story_abcd/ep-1/video/ep-1-v1.mp4 (leave blank if audio-only)"
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#141418] border border-white/12 text-[#F5F3EE]"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-[#A39E93] flex items-center justify-between gap-2">
              <span>Description (EN)</span>
              {translatingTarget.adminEpDesc === 'en' && (
                <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  Translating…
                </span>
              )}
            </span>
            <AutoResizeTextarea
              minRows={2}
              value={description}
              onChange={(e) => {
                const nextVal = e.target.value;
                setDescription(nextVal);
                scheduleTranslation('adminEpDesc', nextVal, 'en', setDescriptionHi);
              }}
              className="w-full p-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93] flex items-center justify-between gap-2">
              <span>Description (HI)</span>
              {translatingTarget.adminEpDesc === 'hi' && (
                <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  Translating…
                </span>
              )}
            </span>
            <AutoResizeTextarea
              minRows={2}
              value={descriptionHi}
              onChange={(e) => {
                const nextVal = e.target.value;
                setDescriptionHi(nextVal);
                scheduleTranslation('adminEpDesc', nextVal, 'hi', setDescription);
              }}
              className="w-full p-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
        </div>

        {error && <p className="text-xs text-[#F5C2B4]">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] px-4 rounded-xl border border-white/15 text-xs text-[#D6D2C9]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="min-h-[40px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'Saving...' : isEdit ? 'Save Episode' : 'Create Episode'}
          </button>
        </div>
      </form>
    </div>
  );
};

interface CreatorModalProps {
  firebaseUser: User | null;
  actor: UserProfile;
  creator: Creator | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export const AdminCreatorEditorModal: React.FC<CreatorModalProps> = ({
  firebaseUser,
  actor,
  creator,
  onClose,
  onSaved,
}) => {
  const isEdit = Boolean(creator);
  const [name, setName] = useState(creator?.name ?? '');
  const [handle, setHandle] = useState(creator?.handle ?? '');
  const [ownerUid, setOwnerUid] = useState(creator?.ownerUid ?? actor.uid);
  const [language, setLanguage] = useState<ContentLanguage>(creator?.language ?? 'bilingual');
  const [bioEn, setBioEn] = useState(creator?.bioEn ?? '');
  const [bioHi, setBioHi] = useState(creator?.bioHi ?? '');
  const [accentPalette, setAccentPalette] = useState(creator?.accentPalette ?? '#E5A93C');
  const [verified, setVerified] = useState(Boolean(creator?.verified ?? true));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { translatingTarget, scheduleTranslation } = useBilingualAutoTranslate();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Creator studio name is required.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await adminSaveCreatorCms(
        firebaseUser,
        actor,
        {
          id: creator?.id,
          ownerUid,
          name,
          handle,
          bioEn,
          bioHi,
          language,
          verified,
          accentPalette,
        },
        isEdit
      );
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save creator.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? 'Edit Creator' : 'Add Creator'}
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-lg rounded-2xl bg-[#141418] border border-white/12 p-6 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-display text-xl font-semibold text-[#F5F3EE]">
            {isEdit ? `Edit Creator: ${creator?.name}` : 'Add Creator Profile'}
          </h3>
          <button type="button" onClick={onClose} className="p-2 text-[#A39E93] hover:text-[#F5F3EE]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-[#A39E93]">Creator / Studio Name *</span>
            <input
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93]">Handle</span>
            <input
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder="@studio"
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            />
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <label className="space-y-1">
            <span className="text-[#A39E93]">Language</span>
            <select
              value={language}
              onChange={(e) => setLanguage(e.target.value as ContentLanguage)}
              className="w-full min-h-[38px] px-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
            >
              <option value="bilingual">Bilingual</option>
              <option value="hi">Hindi</option>
              <option value="en">English</option>
            </select>
          </label>
          <label className="space-y-1">
            <span className="text-[#A39E93]">Owner User UID</span>
            <input
              disabled={isEdit}
              value={ownerUid}
              onChange={(e) => setOwnerUid(e.target.value)}
              className="w-full min-h-[38px] px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE] disabled:opacity-60"
            />
          </label>
        </div>

        <label className="block space-y-1 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-[#A39E93]">Bio (EN)</span>
            {translatingTarget.bio === 'en' && (
              <span className="text-[11px] text-[#E5A93C]">Translating…</span>
            )}
          </div>
          <AutoResizeTextarea
            minRows={2}
            value={bioEn}
            onChange={(e) => {
              const val = e.target.value;
              setBioEn(val);
              scheduleTranslation('bio', val, 'en', (translated) => setBioHi(translated));
            }}
            className="w-full p-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
          />
        </label>
        <label className="block space-y-1 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-[#A39E93]">Bio (HI)</span>
            {translatingTarget.bio === 'hi' && (
              <span className="text-[11px] text-[#E5A93C]">अनुवाद हो रहा है…</span>
            )}
          </div>
          <AutoResizeTextarea
            minRows={2}
            value={bioHi}
            onChange={(e) => {
              const val = e.target.value;
              setBioHi(val);
              scheduleTranslation('bio', val, 'hi', (translated) => setBioEn(translated));
            }}
            className="w-full p-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
          />
        </label>

        <div className="flex items-center justify-between text-xs">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={verified}
              onChange={(e) => setVerified(e.target.checked)}
              className="accent-[#E5A93C]"
            />
            <span className="text-[#D6D2C9]">Verified Creator</span>
          </label>
          <label className="inline-flex items-center gap-2">
            <span className="text-[#A39E93]">Accent</span>
            <input
              type="color"
              value={accentPalette}
              onChange={(e) => setAccentPalette(e.target.value)}
              className="w-8 h-8 rounded bg-transparent border border-white/15"
            />
          </label>
        </div>

        {error && <p className="text-xs text-[#F5C2B4]">{error}</p>}

        <div className="flex justify-end gap-2 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] px-4 rounded-xl border border-white/15 text-xs text-[#D6D2C9]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="min-h-[40px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'Saving...' : isEdit ? 'Save Creator' : 'Create Creator'}
          </button>
        </div>
      </form>
    </div>
  );
};

interface UserEditModalProps {
  firebaseUser: User | null;
  actor: UserProfile;
  target: UserProfile;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export const AdminUserEditModal: React.FC<UserEditModalProps> = ({
  firebaseUser,
  actor,
  target,
  onClose,
  onSaved,
}) => {
  const [displayName, setDisplayName] = useState(target.displayName);
  const [bio, setBio] = useState(target.bio ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!displayName.trim()) {
      setError('Display name is required.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await adminUpdateUserDisplayName(firebaseUser, actor, target, displayName, bio);
      await onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update user.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Edit User Profile"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-md rounded-2xl bg-[#141418] border border-white/12 p-6 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-display text-lg font-semibold text-[#F5F3EE]">
            Edit User: {target.email || target.uid}
          </h3>
          <button type="button" onClick={onClose} className="p-2 text-[#A39E93] hover:text-[#F5F3EE]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <label className="block space-y-1 text-xs">
          <span className="text-[#A39E93]">Display Name</span>
          <input
            required
            value={displayName}
            onChange={(e) => setDisplayName(e.target.value)}
            className="w-full min-h-[38px] px-3 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
          />
        </label>

        <label className="block space-y-1 text-xs">
          <span className="text-[#A39E93]">Bio</span>
          <AutoResizeTextarea
            minRows={3}
            value={bio}
            onChange={(e) => setBio(e.target.value)}
            className="w-full p-2.5 rounded-lg bg-[#0B0B0E] border border-white/12 text-[#F5F3EE]"
          />
        </label>

        {error && <p className="text-xs text-[#F5C2B4]">{error}</p>}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] px-4 rounded-xl border border-white/15 text-xs text-[#D6D2C9]"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving}
            className="min-h-[40px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-60"
          >
            <Save className="w-3.5 h-3.5" />
            {saving ? 'Saving...' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
};
