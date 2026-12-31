import { ActionGate } from '../utils/requestScope';
import { useStudioPage, useStudioSearch } from '../hooks/useStudioPage';
import { editSet, invalidateStudio, nextNumber, PAGE_SIZE, studioRead } from '../services/studio/studioPages';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BarChart3,
  BookOpen,
  CheckCircle2,
  ChevronRight,
  Clapperboard,
  Clock,
  Edit3,
  ExternalLink,
  Film,
  GitBranch,
  HardDrive,
  Layers,
  Loader2,
  Lock,
  Mic,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Star,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { AutoResizeTextarea } from '../components/AutoResizeTextarea';
import { CoverImageUploader } from '../components/CoverImageUploader';
import { PortraitVideoFrame } from '../components/PortraitVideoFrame';
import { CreatorMediaManager } from '../components/studio/CreatorMediaManager';
import { StorageUploadButton } from '../components/studio/StorageUploadButton';
import { StoryTrailerSection } from '../components/studio/StoryTrailerSection';
import { applyEpisodeMediaVersionUpdate } from '../services/media/durationHelper';
import {
  commitEpisodeMediaSelection,
  isStaleMediaConflictError,
  saveEpisodeWithMediaAtomic,
} from '../services/media/storageUploadClient';
import { fetchEpisodeById } from '../services/supabase/catalogService';
import { getStoryTrailer } from '../services/media/trailerStore';
import {
  hasAnyUnavailableEpisodeMedia,
  isMediaRefUnavailable,
  isValidRelativeStoragePath,
  MEDIA_UNAVAILABLE_SHORT,
} from '../utils/mediaAvailability';
import { useAudioPlayer } from '../hooks/useAudioPlayer';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import { formatPlayCount } from '../services/access/episodeAccess';
import {
  deleteCreatorEpisodeFromFirestore,
  deleteCreatorStoryFromFirestore,
  fetchCreatorStudioSummary,
  directoryPage, studioStories, studioAnalyticsPage, studioEpisodePage,
  invalidateCreatorStudioSummaryCache,
  persistReorderedEpisodesToFirestore,
  saveCreatorEpisodeToFirestore,
  saveCreatorStoryToFirestore,
} from '../services/supabase/studioService';
import {
  formatRealDuration,
  getMediaProvider,
  isPlaceholderMediaRef,
  SUPPORTED_AUDIO_FORMAT_LABEL,
  SUPPORTED_VIDEO_FORMAT_LABEL,
} from '../services/media';
import {
  detectVideoAspectFormat,
  formatVideoDimensions,
  type VideoAspectFormat,
} from '../services/media/portraitVideo';
import {

  reorderEpisodeList,
  validateChoicePoint,
} from '../services/studio/studioAnalytics';
import { useBilingualAutoTranslate } from '../services/translate/translateService';
import { isSupabaseConfigured, supabase } from '../lib/supabase';
import { getRoleDefinition, resolveUserRoleTier } from '../utils/roleHierarchy';
import { getSafeErrorMessage } from '../utils/validation';
import type {
  ContentLanguage,
  CoverTheme,
  Creator,
  Episode,
  EpisodeChoicePoint,
  InteractiveChoiceOption,
  MediaRef,
  Story,
  StoryFormat,
  StoryVisibility,
} from '../types';

const COVER_THEMES: CoverTheme[] = [
  'mythology-gold',
  'romance-mist',
  'thriller-noir',
  'horror-amber',
  'crime-deco',
  'kids-lantern',
  'motivation-dawn',
  'comedy-bazaar',
  'mystery-emerald',
  'folklore-crimson',
  'scifi-indigo',
  'drama-sepia',
];

type StudioTab = 'stories' | 'trailer' | 'episodes' | 'media' | 'analytics';

interface StoryFormState {
  id?: string;
  title: string;
  titleHi: string;
  synopsis: string;
  synopsisHi: string;
  genreId: string;
  language: ContentLanguage;
  coverTheme: CoverTheme;
  coverUrl: string;
  backdropUrl: string;
  visibility: StoryVisibility;
  format: StoryFormat;
  isInteractive: boolean;
}

interface EpisodeFormState {
  id?: string;
  episodeNumber: number;
  title: string;
  titleHi: string;
  description: string;
  descriptionHi: string;
  durationSec: number;
  priceCoins: number;
  isEnding: boolean;
  audioRef: MediaRef;
  videoMediaRef: MediaRef | null;
  hasChoicePoint: boolean;
  choiceTriggerAtEnd: boolean;
  choiceTriggerAtSec: number;
  choicePromptEn: string;
  choicePromptHi: string;
  choiceOptions: InteractiveChoiceOption[];
  expectedAudioRevision?: number | null;
  expectedVideoRevision?: number | null;
  expectedAudioPath?: string | null;
  expectedVideoPath?: string | null;
  initialIsEnding?: boolean;
  initialChoicePointJson?: string | null;
  initialEpisodeNumber?: number;
  initialTitleHi?: string;
  initialDescription?: string;
  initialDescriptionHi?: string;
  initialDurationSec?: number;
  initialPriceCoins?: number;
}

export const CreatorStudioPage: React.FC = () => {
  const {profile,siteSettings} = useAppData();
  const tier = resolveUserRoleTier(profile,siteSettings.branding.roleDirectory);
  if (!profile || profile.banned || profile.isDisabled || !getRoleDefinition(tier).canAccessStudio) return null;
  return <StudioWorkspace key={JSON.stringify([profile.uid,tier])}/>;
};

const StudioWorkspace: React.FC = () => {
  const { lang, t } = useLanguage();
  const { playEpisode, syncEpisodeMediaUpdate } = useAudioPlayer();
  const {
    profile,
    categories,
    creators,
    siteSettings,
    refreshCatalog,
  } = useAppData();

  const actorTier = useMemo(
    () => resolveUserRoleTier(profile, siteSettings.branding.roleDirectory),
    [profile, siteSettings.branding.roleDirectory]
  );
  const isOwnerStudioView = getRoleDefinition(actorTier).isOwnerStudioView;

  const [activeTab, setActiveTab] = useState<StudioTab>('stories');
  const [chosenCreator, chooseCreator] = useState<Creator|null>(null);
  const [revision, refreshPages] = useState(0);
  const uid = profile?.uid || '';
  const selectedCreatorId = chosenCreator?.id ?? null;
  const owner = isOwnerStudioView ? chosenCreator?.ownerUid || '' : uid;
  const scope = JSON.stringify([uid,actorTier,owner,selectedCreatorId]);
  const storiesNav = useStudioSearch(scope);
  const {page,query} = storiesNav;
  const directoryMode = isOwnerStudioView && !chosenCreator;
  const directory = useStudioPage(directoryMode ? JSON.stringify([scope,page,revision]) : '',
    () => directoryPage(uid,actorTier,page));
  const storyPage = useStudioPage(!directoryMode ? JSON.stringify([scope,page,query,revision]) : '',
    () => studioStories(uid,actorTier,owner,selectedCreatorId || '',page,query));
  const studioCreators = directory.data?.items ?? [];
  const directoryTotal = directory.data?.total ?? '—';
  const ownStories = useMemo(() => storyPage.data?.items ?? [], [storyPage.data]);
  const listing = directoryMode ? directory : storyPage;
  const loadingStudio = !listing.data && !listing.failed;
  const [editEpisodes,setEditEpisodes] = useState<Episode[]>([]);
  const [editorStoryId,setEditorStoryId] = useState('');
  const [selectedStoryId, setSelectedStoryId] = useState<string>('');
  const [ownerProfilesById, setOwnerProfilesById] = useState<
    Record<
      string,
      { displayName: string; email: string; phoneNumber?: string | null; userCode?: string | null }
    >
  >({});
  const formGate = useRef(new ActionGate());
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Bidirectional English <-> Hindi auto-translation state for Story & Episode modals
  const {
    translatingTarget,
    scheduleTranslation,
    cancelAll: cancelAllTranslations,
  } = useBilingualAutoTranslate(300);

  // Story modal state
  const [storyModalOpen, setStoryModalOpen] = useState(false);
  const [storyForm, setStoryForm] = useState<StoryFormState>({
    title: '',
    titleHi: '',
    synopsis: '',
    synopsisHi: '',
    genreId: categories[0]?.id ?? 'mythology',
    language: 'bilingual',
    coverTheme: 'mythology-gold',
    coverUrl: '',
    backdropUrl: '',
    visibility: 'draft',
    format: 'audio',
    isInteractive: false,
  });

  // Episode modal state
  const [episodeModalOpen, setEpisodeModalOpen] = useState(false);
  const [episodeForm, setEpisodeForm] = useState<EpisodeFormState | null>(null);
  const [videoDetectedDimensions, setVideoDetectedDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [studioPreviewAspect, setStudioPreviewAspect] = useState<VideoAspectFormat>('16:9');
  const [studioPreviewNaturalAspect, setStudioPreviewNaturalAspect] = useState<number | null>(null);
  const [studioPreviewUrl, setStudioPreviewUrl] = useState<string | null>(null);
  const [studioPreviewLoading, setStudioPreviewLoading] = useState(false);

  // Storage upload & relative object path metadata state
  type SlotProbeState = {
    status: 'idle' | 'probing' | 'verified' | 'unverified';
    durationSec?: number | null;
    width?: number;
    height?: number;
    resolvedUrl?: string;
    fileName?: string;
    sizeBytes?: number;
    message?: string;
  };
  const [audioPathInput, setAudioPathInput] = useState('');
  const [audioProbe, setAudioProbe] = useState<SlotProbeState>({ status: 'idle' });
  const [videoPathInput, setVideoPathInput] = useState('');
  const [videoProbe, setVideoProbe] = useState<SlotProbeState>({ status: 'idle' });
  const [durationDetected, setDurationDetected] = useState(false);
  const [episodeSaveConflict, setEpisodeSaveConflict] = useState<string | null>(null);
  const [episodeModalError, setEpisodeModalError] = useState<string | null>(null);
  const [refreshingLatestEp, setRefreshingLatestEp] = useState(false);
  const audioProbeSeqRef = useRef(0);
  const videoProbeSeqRef = useRef(0);

  // Delete story confirmation
  const [deleteStoryTarget, setDeleteStoryTarget] = useState<Story | null>(null);

  // Resolve inline Studio preview URL (Backblaze B2 / Gcore CDN or authenticated stream proxy)
  useEffect(() => {
    let cancelled = false;
    const videoRef = episodeForm?.videoMediaRef;
    if (!episodeModalOpen || !videoRef) {
      setStudioPreviewUrl(null);
      setStudioPreviewLoading(false);
      return;
    }

    if (videoProbe.resolvedUrl) {
      setStudioPreviewUrl(videoProbe.resolvedUrl);
      setStudioPreviewLoading(false);
      return;
    }

    setStudioPreviewLoading(true);
    const provider = getMediaProvider(videoRef.provider);
    const previewEpisodeContext =
      episodeForm?.id && editorStoryId
        ? editEpisodes.find((ep) => ep.id === episodeForm.id)
        : undefined;
    void provider
      .getPlaybackUrl(videoRef, profile, previewEpisodeContext)
      .then((res) => {
        if (!cancelled) {
          setStudioPreviewUrl(res.url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStudioPreviewUrl(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setStudioPreviewLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    episodeModalOpen,
    episodeForm?.videoMediaRef,
    episodeForm?.id,
    videoProbe.resolvedUrl,
    editorStoryId,
    editEpisodes,
    profile,
  ]);

  const loadStudioData = useCallback(async () => {
    invalidateStudio(uid);
    invalidateCreatorStudioSummaryCache(uid);
    refreshPages(n => n+1);
  }, [uid]);
  useEffect(() => {
    const refresh = () => {
      if (!document.hidden && activeTab === 'analytics' && !busy && !episodeModalOpen && !storyModalOpen) void loadStudioData();
    };
    window.addEventListener('focus',refresh);
    return () => window.removeEventListener('focus',refresh);
  }, [activeTab,busy,episodeModalOpen,storyModalOpen,loadStudioData]);
  useEffect(() => {
    return () => {
      invalidateStudio(uid);
      invalidateCreatorStudioSummaryCache(uid);
    };
  }, [uid,loadStudioData]);

  // Load owner display name, email, and contact metadata for Chief / Co-Chief creator cards
  useEffect(() => {
    setOwnerProfilesById({});
    if (!directoryMode || !directory.data || !isSupabaseConfigured) return;
    const ids = [...new Set(directory.data.items.map(c=>c.ownerUid).filter(Boolean))];
    if (!ids.length) return;
    let active = true;
    void supabase
      .from('profiles')
      .select('id, display_name, email, phone_number, user_code')
      .in('id',ids)
      .then(({ data }) => {
        if (!active || !Array.isArray(data)) return;
        const map: Record<
          string,
          { displayName: string; email: string; phoneNumber?: string | null; userCode?: string | null }
        > = {};
        for (const row of data) {
          const id = String(row.id ?? '').trim();
          if (!id) continue;
          map[id] = {
            displayName: String(row.display_name ?? '').trim() || 'Creator',
            email: String(row.email ?? '').trim(),
            phoneNumber: typeof row.phone_number === 'string' ? row.phone_number.trim() : null,
            userCode: typeof row.user_code === 'string' ? row.user_code.trim() : null,
          };
        }
        setOwnerProfilesById(map);
      });
    return () => {
      active = false;
    };
  }, [directoryMode,directory.data]);

  useEffect(() => {
    if (!storyModalOpen && !episodeModalOpen && !deleteStoryTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        if (deleteStoryTarget) setDeleteStoryTarget(null);
        else if (episodeModalOpen) setEpisodeModalOpen(false);
        else if (storyModalOpen) setStoryModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [storyModalOpen, episodeModalOpen, deleteStoryTarget, busy]);

  const myCreatorProfile = useMemo<Creator>(() => {
    if (!profile) {
      return {
        id: 'creator-local',
        ownerUid: '',
        name: 'Creator Studio',
        handle: '@studio',
        language: 'bilingual',
        followersCount: 0,
        storiesCount: 0,
        verified: false,
      };
    }
    const found = creators.find((c) => c.ownerUid === profile.uid);
    if (found) return found;
    return {
      id: `creator-${profile.uid.slice(0, 20)}`,
      ownerUid: profile.uid,
      name: profile.displayName || 'Dhruv Tales Creator',
      handle: `@${(profile.displayName || 'creator').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20)}`,
      language: 'bilingual',
      followersCount: 0,
      storiesCount: ownStories.length,
      verified: profile.role === 'admin',
    };
  }, [creators, profile, ownStories.length]);

  const activeCreator = isOwnerStudioView ? chosenCreator : myCreatorProfile;

  const effectiveCreatorForMutations = activeCreator ?? myCreatorProfile;

  const visibleStories = useMemo(() => {
    if (!isOwnerStudioView) return ownStories;
    if (!activeCreator) return [];
    return ownStories.filter(
      (s) =>
        s.creatorId === activeCreator.id ||
        (activeCreator.ownerUid && s.creatorOwnerUid === activeCreator.ownerUid)
    );
  }, [isOwnerStudioView, ownStories, activeCreator]);

  const summaryResult = useStudioPage(JSON.stringify([scope,revision]), () =>
    isOwnerStudioView && activeCreator && !owner ? Promise.resolve(null) :
      fetchCreatorStudioSummary(owner || null,uid));
  const studioSummary = summaryResult.data;
  const displayStats = studioSummary && {...studioSummary, followers:effectiveCreatorForMutations.followersCount};

  const selectedStory = useMemo(
    () => visibleStories.find((s) => s.id === selectedStoryId) ?? visibleStories[0] ?? null,
    [visibleStories, selectedStoryId]
  );

  const storyKey = JSON.stringify([scope,selectedStory?.id]);
  const epNav = useStudioSearch(storyKey);
  const [chart,setChart] = useState({key:'',page:0});
  const chartPage = chart.key === storyKey ? chart.page : 0;
  const setChartPage = (page:number) => setChart({key:storyKey,page});
  const storyRef = useRef(storyKey);
  storyRef.current = storyKey;

  useEffect(() => { if (!episodeModalOpen) setEditEpisodes([]); }, [episodeModalOpen]);
  const episodeOwner = isOwnerStudioView ? '' : uid;
  const fullEpisodes = (id:string) => editSet(n => studioEpisodePage(id,episodeOwner,n,''));
  const episodePage = useStudioPage(selectedStory && (activeTab==='episodes'||activeTab==='trailer')
    ? JSON.stringify([storyKey,activeTab,epNav.page,epNav.query,revision]) : '', async () => {
      const id = selectedStory!.id;
      if (activeTab==='trailer') return {items:await fullEpisodes(id),more:false};
      return studioRead(uid,['episodes',storyKey,epNav.page,epNav.query],
        () => studioEpisodePage(id,episodeOwner,epNav.page,epNav.query));
    });
  const selectedStoryEpisodes = episodePage.data?.items ?? [];
  const analytics = useStudioPage(activeTab==='analytics' && selectedStory
    ? JSON.stringify([storyKey,chartPage,revision]) : '',
    () => studioAnalyticsPage(uid,actorTier,selectedStory!,chartPage));
  const storyAnalytics = analytics.data;
  // Re-entering a story must revalidate permissions, even within the page cache TTL.
  useEffect(() => {
    if (activeTab !== 'analytics') return;
    return () => invalidateStudio(uid);
  }, [activeTab,storyKey,uid]);
  const prepareEditor = async (ep?: Episode) => {
    if (!selectedStory || busy) return;
    if (!formGate.current.enter()) return;
    setBusy(true);
    try {
      const all = await fullEpisodes(selectedStory.id);
      if (storyKey !== storyRef.current) return;
      setEditorStoryId(selectedStory.id);
      setEditEpisodes(all);
      if (ep) {
        const latest = all.find(e => e.id === ep.id);
        if (!latest) throw new Error('Episode unavailable');
        openEditEpisode(latest);
      } else openCreateEpisode(nextNumber(all));
    } catch {
      setBanner({type:'error',text:lang==='hi'?'एपिसोड फिर से लोड करें।':'Refresh the episode list and retry.'});
    } finally { formGate.current.leave(); setBusy(false); }
  };
  // --- Story CRUD Handlers ---
  const openCreateStory = () => {
    setBanner(null);
    cancelAllTranslations();
    setStoryForm({
      title: '',
      titleHi: '',
      synopsis: '',
      synopsisHi: '',
      genreId: categories[0]?.id ?? 'mythology',
      language: 'bilingual',
      coverTheme: 'mythology-gold',
      coverUrl: '',
      backdropUrl: '',
      visibility: 'draft',
      format: 'audio',
      isInteractive: false,
    });
    setStoryModalOpen(true);
  };

  const openEditStory = (story: Story) => {
    setBanner(null);
    cancelAllTranslations();
    setStoryForm({
      id: story.id,
      title: story.title,
      titleHi: story.titleHi,
      synopsis: story.synopsis,
      synopsisHi: story.synopsisHi,
      genreId: story.genreId,
      language: story.language,
      coverTheme: story.coverTheme,
      coverUrl: story.coverUrl ?? '',
      backdropUrl: story.backdropUrl ?? '',
      visibility: story.visibility,
      format: story.format,
      isInteractive: story.isInteractive,
    });
    setStoryModalOpen(true);
  };

  const handleSaveStory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile) return;
    const effectiveTitle = storyForm.title.trim() || storyForm.titleHi.trim();
    const effectiveSynopsis = storyForm.synopsis.trim() || storyForm.synopsisHi.trim();
    if (effectiveTitle.length < 2 || effectiveSynopsis.length < 5) {
      setBanner({ type: 'error', text: 'Please enter a valid story title and synopsis.' });
      return;
    }

    if (!formGate.current.enter()) return;
    setBusy(true);
    setBanner(null);
    try {
      const saved = await saveCreatorStoryToFirestore(
        storyForm,
        effectiveCreatorForMutations.ownerUid || profile.uid,
        effectiveCreatorForMutations
      );
      setStoryModalOpen(false);
      storiesNav.setText('');
      storiesNav.setPage(0);
      setSelectedStoryId(saved.id);
      await refreshCatalog();
      await loadStudioData();
      setBanner({
        type: 'success',
        text: storyForm.id
          ? `Updated "${saved.title}".`
          : `Created "${saved.title}".`,
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: getSafeErrorMessage(err, 'Unable to save story.'),
      });
    } finally {
      formGate.current.leave(); setBusy(false);
    }
  };

  const handleDeleteStory = async () => {
    if (!deleteStoryTarget) return;
    if (!formGate.current.enter()) return;
    setBusy(true);
    setBanner(null);
    try {
      const epIds = (await fullEpisodes(deleteStoryTarget.id))
        .filter((e) => e.storyId === deleteStoryTarget.id)
        .map((e) => e.id);
      await deleteCreatorStoryFromFirestore(deleteStoryTarget.id, epIds);
      setDeleteStoryTarget(null);
      await refreshCatalog();
      await loadStudioData();
      setBanner({
        type: 'success',
        text: `Deleted "${deleteStoryTarget.title}" and ${epIds.length} episodes.`,
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: getSafeErrorMessage(err, 'Unable to delete story.'),
      });
    } finally {
      formGate.current.leave(); setBusy(false);
    }
  };

  // --- Episode CRUD & Reorder Handlers ---
  const openCreateEpisode = (nextNum:number) => {
    if (!selectedStory) return;
    setBanner(null);
    audioProbeSeqRef.current += 1;
    videoProbeSeqRef.current += 1;
    setVideoDetectedDimensions(null);
    setStudioPreviewNaturalAspect(null);
    setDurationDetected(false);
    setEpisodeSaveConflict(null);
    setEpisodeModalError(null);
    setAudioProbe({ status: 'idle' });
    setVideoProbe({ status: 'idle' });

    setEpisodeForm({
      episodeNumber: nextNum,
      title: '',
      titleHi: '',
      description: '',
      descriptionHi: '',
      durationSec: 1,
      priceCoins: nextNum <= 2 ? 0 : 10,
      isEnding: false,
      audioRef: {
        provider: 'demo',
        id: `demo-audio-${selectedStory.id}-ep${nextNum}`,
        type: 'audio',
      },
      videoMediaRef: null,
      hasChoicePoint: false,
      choiceTriggerAtEnd: true,
      choiceTriggerAtSec: 25,
      choicePromptEn: '',
      choicePromptHi: '',
      choiceOptions: [
        { id: `opt-${Date.now()}-1`, labelEn: '', labelHi: '', nextEpisodeId: '' },
        { id: `opt-${Date.now()}-2`, labelEn: '', labelHi: '', nextEpisodeId: '' },
      ],
    });
    setAudioPathInput('');
    setVideoPathInput('');
    setEpisodeModalOpen(true);
  };

  const openEditEpisode = (ep: Episode) => {
    setBanner(null);
    audioProbeSeqRef.current += 1;
    videoProbeSeqRef.current += 1;
    setVideoDetectedDimensions(null);
    setStudioPreviewNaturalAspect(null);
    setAudioProbe({ status: 'idle' });
    setVideoProbe({ status: 'idle' });
    const cp = ep.choicePoint;
    const existingAudio = ep.audioRef ?? ep.mediaRef;
    setDurationDetected(ep.durationSec > 1);
    setEpisodeSaveConflict(null);
    setEpisodeModalError(null);
    setEpisodeForm({
      id: ep.id,
      episodeNumber: ep.episodeNumber,
      title: ep.title,
      titleHi: ep.titleHi,
      description: ep.description ?? '',
      descriptionHi: ep.descriptionHi ?? '',
      durationSec: ep.durationSec,
      priceCoins: ep.priceCoins ?? 0,
      isEnding: Boolean(ep.isEnding),
      audioRef: existingAudio,
      videoMediaRef: ep.videoMediaRef ?? null,
      hasChoicePoint: Boolean(cp),
      choiceTriggerAtEnd: cp ? Boolean(cp.triggerAtEnd ?? !cp.triggerAtSec) : true,
      choiceTriggerAtSec: cp?.triggerAtSec ?? 25,
      choicePromptEn: cp?.promptEn ?? '',
      choicePromptHi: cp?.promptHi ?? '',
      choiceOptions:
        cp && cp.options.length >= 2
          ? cp.options.map((o) => ({ ...o }))
          : [
              { id: `opt-${Date.now()}-1`, labelEn: '', labelHi: '', nextEpisodeId: '' },
              { id: `opt-${Date.now()}-2`, labelEn: '', labelHi: '', nextEpisodeId: '' },
            ],
      expectedAudioRevision:
        typeof ep.audioMediaRevision === 'number' && Number.isInteger(ep.audioMediaRevision) && ep.audioMediaRevision >= 0
          ? ep.audioMediaRevision
          : null,
      expectedVideoRevision:
        typeof ep.videoMediaRevision === 'number' && Number.isInteger(ep.videoMediaRevision) && ep.videoMediaRevision >= 0
          ? ep.videoMediaRevision
          : null,
      expectedAudioPath: existingAudio?.provider === 's3' ? existingAudio.id : null,
      expectedVideoPath: ep.videoMediaRef?.provider === 's3' ? ep.videoMediaRef.id : null,
      initialIsEnding: Boolean(ep.isEnding),
      initialChoicePointJson: cp ? JSON.stringify(cp) : null,
      initialEpisodeNumber: ep.episodeNumber,
      initialTitleHi: (ep.titleHi ?? '').trim(),
      initialDescription: (ep.description ?? '').trim(),
      initialDescriptionHi: (ep.descriptionHi ?? '').trim(),
      initialDurationSec: ep.durationSec,
      initialPriceCoins: ep.priceCoins ?? 0,
    });
    setAudioPathInput(existingAudio.provider === 's3' ? existingAudio.id : '');
    setVideoPathInput(ep.videoMediaRef?.provider === 's3' ? ep.videoMediaRef.id : '');
    setEpisodeModalOpen(true);

    if (existingAudio.provider === 's3' && !isPlaceholderMediaRef(existingAudio)) {
      setAudioProbe({
        status: 'verified',
        fileName: existingAudio.id,
        durationSec: ep.durationSec > 1 ? ep.durationSec : null,
        message: `Storage object: ${existingAudio.id}`,
      });
    }
    if (ep.videoMediaRef && ep.videoMediaRef.provider === 's3' && !isPlaceholderMediaRef(ep.videoMediaRef)) {
      setVideoProbe({
        status: 'verified',
        fileName: ep.videoMediaRef.id,
        durationSec: ep.durationSec > 1 ? ep.durationSec : null,
        message: `Storage object: ${ep.videoMediaRef.id}`,
      });
    }
  };

  const handleOpenFullStudioPreview = () => {
    if (!selectedStory || !episodeForm?.videoMediaRef) return;
    const previewEpisode: Episode = {
      id: episodeForm.id ?? `studio-preview-${Date.now()}`,
      storyId: selectedStory.id,
      creatorOwnerUid: selectedStory.creatorOwnerUid,
      episodeNumber: episodeForm.episodeNumber,
      title: episodeForm.title.trim() || `Episode ${episodeForm.episodeNumber}`,
      titleHi: episodeForm.titleHi.trim() || episodeForm.title.trim() || `Episode ${episodeForm.episodeNumber}`,
      description: episodeForm.description,
      descriptionHi: episodeForm.descriptionHi,
      durationSec: episodeForm.durationSec,
      priceCoins: 0,
      mediaRef: episodeForm.audioRef,
      audioRef: episodeForm.audioRef,
      videoMediaRef: episodeForm.videoMediaRef,
      publishedAt: new Date().toISOString(),
    };
    void playEpisode(selectedStory, previewEpisode, 0, undefined, 'video');
  };

  const handleSaveEpisode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!profile || !selectedStory || !episodeForm) return;
    if (selectedStory.id !== editorStoryId) {
      setEpisodeModalError(lang==='hi'?'कहानी बदल गई है। एडिटर फिर खोलें।':'Story changed. Reopen the editor.');
      return;
    }
    if (episodeForm.title.trim().length < 2) {
      setBanner({ type: 'error', text: 'Episode title is required.' });
      return;
    }

    let resolvedAudioRef = episodeForm.audioRef;
    let resolvedVideoRef = episodeForm.videoMediaRef;
    let resolvedDuration =
      audioProbe.durationSec ??
      videoProbe.durationSec ??
      (Number.isFinite(episodeForm.durationSec) && episodeForm.durationSec > 0
        ? episodeForm.durationSec
        : 1);

    // Accept relative Backblaze B2 / S3 object paths entered directly
    if (audioPathInput.trim() && audioPathInput.trim() !== episodeForm.audioRef?.id) {
      if (isValidRelativeStoragePath(audioPathInput)) {
        resolvedAudioRef = { provider: 's3', id: audioPathInput.trim(), type: 'audio' };
      } else {
        setBanner({
          type: 'error',
          text: 'Please upload an audio file directly or enter a valid relative storage path (e.g. audio/story-id/ep-1.mp3).',
        });
        return;
      }
    }

    if (videoPathInput.trim() && videoPathInput.trim() !== episodeForm.videoMediaRef?.id) {
      if (isValidRelativeStoragePath(videoPathInput)) {
        resolvedVideoRef = { provider: 's3', id: videoPathInput.trim(), type: 'video' };
      } else {
        setBanner({
          type: 'error',
          text: 'Please upload a video file directly or enter a valid relative storage path (e.g. video/story-id/ep-1.mp4).',
        });
        return;
      }
    }

    const hasRealAudio = !isPlaceholderMediaRef(resolvedAudioRef);
    const hasRealVideo =
      Boolean(resolvedVideoRef) && !isPlaceholderMediaRef(resolvedVideoRef);

    if (!hasRealAudio && !hasRealVideo) {
      setBanner({
        type: 'error',
        text: 'Upload an audio or video file before saving.',
      });
      return;
    }

    // If only a video file is attached, mirror it to audioRef so video-only episodes save & play cleanly
    const effectiveAudioRef: MediaRef = hasRealAudio
      ? resolvedAudioRef
      : { ...(resolvedVideoRef as MediaRef), type: 'audio' };

    const safeDurationSec = Math.max(1, Math.min(86400, Math.round(resolvedDuration)));

    let choicePointPayload: EpisodeChoicePoint | null = null;
    if (episodeForm.hasChoicePoint) {
      choicePointPayload = {
        id: `cp-${episodeForm.id ?? Date.now()}`,
        triggerAtEnd: episodeForm.choiceTriggerAtEnd,
        triggerAtSec: episodeForm.choiceTriggerAtEnd ? undefined : episodeForm.choiceTriggerAtSec,
        promptEn: episodeForm.choicePromptEn.trim(),
        promptHi: episodeForm.choicePromptHi.trim() || episodeForm.choicePromptEn.trim(),
        options: episodeForm.choiceOptions.map((opt) => ({
          ...opt,
          labelEn: opt.labelEn.trim(),
          labelHi: opt.labelHi.trim() || opt.labelEn.trim(),
        })),
      };
      const validIds = new Set(editEpisodes.map((ep) => ep.id));
      const validationErr = validateChoicePoint(choicePointPayload, validIds, episodeForm.id);
      if (validationErr) {
        setBanner({ type: 'error', text: validationErr });
        return;
      }
    }

    if (!formGate.current.enter()) return;
    setBusy(true);
    setBanner(null);
    setEpisodeSaveConflict(null);
    setEpisodeModalError(null);
    try {
      const otherEpisodes = editEpisodes.filter((ep) => ep.id !== episodeForm.id);
      if (otherEpisodes.some(e=>e.episodeNumber === episodeForm.episodeNumber)) {
        throw new Error('Episode number already exists.');
      }
      const totalAfter = otherEpisodes.length + 1;
      const anyVideo = Boolean(resolvedVideoRef) || otherEpisodes.some((ep) => Boolean(ep.videoMediaRef));
      const anyChoice = Boolean(choicePointPayload) || otherEpisodes.some((ep) => Boolean(ep.choicePoint));

      const existingEp = episodeForm.id
        ? editEpisodes.find((ep) => ep.id === episodeForm.id) ?? null
        : null;
      const mode: 'create' | 'update' = episodeForm.id ? 'update' : 'create';
      const targetEpisodeId =
        episodeForm.id?.trim() || `ep-${selectedStory.id.slice(0, 24)}-${Date.now().toString(36)}`;
      const audioCommitPath =
        hasRealAudio && effectiveAudioRef.provider === 's3' && effectiveAudioRef.id.startsWith('Dhruv-Tales/')
          ? effectiveAudioRef.id
          : null;
      const videoCommitPath =
        hasRealVideo && resolvedVideoRef?.provider === 's3' && resolvedVideoRef.id.startsWith('Dhruv-Tales/')
          ? resolvedVideoRef.id
          : null;
      const isReplacingAudioManaged =
        Boolean(existingEp && audioCommitPath && existingEp.audioRef?.id !== audioCommitPath);
      const isReplacingVideoManaged =
        Boolean(existingEp && videoCommitPath && existingEp.videoMediaRef?.id !== videoCommitPath);
      const updateAudioSlot =
        mode === 'create' ||
        effectiveAudioRef.id !== (episodeForm.expectedAudioPath ?? existingEp?.audioRef?.id ?? null);
      const updateVideoSlot =
        mode === 'create' ||
        (resolvedVideoRef?.id ?? null) !==
          (episodeForm.expectedVideoPath ?? existingEp?.videoMediaRef?.id ?? null);

      if (mode === 'update' && updateAudioSlot && typeof episodeForm.expectedAudioRevision !== 'number') {
        setEpisodeModalError('Unable to verify the current audio media revision. Click Refresh Latest before saving.');
        return;
      }
      if (mode === 'update' && updateVideoSlot && typeof episodeForm.expectedVideoRevision !== 'number') {
        setEpisodeModalError('Unable to verify the current video media revision. Click Refresh Latest before saving.');
        return;
      }

      const currentChoicePointJson = choicePointPayload ? JSON.stringify(choicePointPayload) : null;
      const updateIsEnding =
        mode === 'create' || episodeForm.isEnding !== Boolean(episodeForm.initialIsEnding);
      const updateChoicePoint =
        mode === 'create'
          ? Boolean(choicePointPayload)
          : currentChoicePointJson !== (episodeForm.initialChoicePointJson ?? null);
      const clearChoicePoint =
        mode === 'update' && updateChoicePoint && choicePointPayload === null;

      const updateEpisodeNumber =
        mode === 'create' || episodeForm.episodeNumber !== episodeForm.initialEpisodeNumber;
      const updateTitleHi =
        mode === 'create' || episodeForm.titleHi.trim() !== (episodeForm.initialTitleHi ?? '');
      const updateDescription =
        mode === 'create' || episodeForm.description.trim() !== (episodeForm.initialDescription ?? '');
      const updateDescriptionHi =
        mode === 'create' || episodeForm.descriptionHi.trim() !== (episodeForm.initialDescriptionHi ?? '');
      const updateDurationSec =
        mode === 'create' || safeDurationSec !== episodeForm.initialDurationSec || updateAudioSlot || updateVideoSlot;
      const updatePriceStars =
        mode === 'create' || episodeForm.priceCoins !== episodeForm.initialPriceCoins;

      let finalSavedEp: Episode;
      const atomicRes = await saveEpisodeWithMediaAtomic({
        mode,
        storyId: selectedStory.id,
        episodeId: targetEpisodeId,
        episodeNumber: episodeForm.episodeNumber,
        title: episodeForm.title,
        titleHi: episodeForm.titleHi,
        description: episodeForm.description,
        descriptionHi: episodeForm.descriptionHi,
        durationSec: safeDurationSec,
        priceCoins: episodeForm.priceCoins,
        isEnding: episodeForm.isEnding,
        choicePoint: choicePointPayload as unknown as Record<string, unknown> | null,
        ...(clearChoicePoint ? { clearChoicePoint: true } : {}),
        audioRef: effectiveAudioRef,
        videoMediaRef: resolvedVideoRef,
        audioDurationSec: updateAudioSlot ? (audioProbe.durationSec ?? null) : null,
        videoDurationSec: updateVideoSlot ? (videoProbe.durationSec ?? null) : null,
        expectedAudioRevision:
          mode === 'update' && updateAudioSlot ? (episodeForm.expectedAudioRevision ?? null) : null,
        expectedVideoRevision:
          mode === 'update' && updateVideoSlot ? (episodeForm.expectedVideoRevision ?? null) : null,
        expectedAudioPath: mode === 'update' && updateAudioSlot ? (episodeForm.expectedAudioPath ?? null) : null,
        expectedVideoPath: mode === 'update' && updateVideoSlot ? (episodeForm.expectedVideoPath ?? null) : null,
        updateAudioSlot,
        updateVideoSlot,
        updateChoicePoint,
        updateIsEnding,
        updateEpisodeNumber,
        updateTitleHi,
        updateDescription,
        updateDescriptionHi,
        updateDurationSec,
        updatePriceStars,
      });

      if (!atomicRes.skippedPreMigration) {
        const nextAudioDur =
          typeof atomicRes.audioDurationSec === 'number' && atomicRes.audioDurationSec > 0
            ? atomicRes.audioDurationSec
            : undefined;
        const nextVideoDur =
          typeof atomicRes.videoDurationSec === 'number' && atomicRes.videoDurationSec > 0
            ? atomicRes.videoDurationSec
            : undefined;
        finalSavedEp = {
          ...(existingEp ?? {
            id: atomicRes.episodeId || targetEpisodeId,
            storyId: selectedStory.id,
            creatorOwnerUid: selectedStory.creatorOwnerUid || profile.uid,
            priceCoins: episodeForm.priceCoins,
            publishedAt: new Date().toISOString(),
          }),
          id: atomicRes.episodeId || targetEpisodeId,
          episodeNumber: episodeForm.episodeNumber,
          title: episodeForm.title.trim(),
          titleHi: episodeForm.titleHi.trim() || episodeForm.title.trim(),
          description: episodeForm.description,
          descriptionHi: episodeForm.descriptionHi,
          priceCoins: profile.role === 'admin' ? episodeForm.priceCoins : (existingEp?.priceCoins ?? episodeForm.priceCoins),
          isEnding: episodeForm.isEnding,
          choicePoint: choicePointPayload ?? undefined,
          mediaRef: atomicRes.mediaRef ?? effectiveAudioRef,
          audioRef: atomicRes.audioRef ?? effectiveAudioRef,
          videoMediaRef: (atomicRes.videoMediaRef ?? resolvedVideoRef) ?? undefined,
          durationSec: atomicRes.durationSec ?? safeDurationSec,
          audioMediaRevision: atomicRes.audioMediaRevision ?? existingEp?.audioMediaRevision ?? 0,
          videoMediaRevision: atomicRes.videoMediaRevision ?? existingEp?.videoMediaRevision ?? 0,
        };
        if (nextAudioDur !== undefined) finalSavedEp.audioDurationSec = nextAudioDur;
        else delete finalSavedEp.audioDurationSec;
        if (nextVideoDur !== undefined) finalSavedEp.videoDurationSec = nextVideoDur;
        else delete finalSavedEp.videoDurationSec;
      } else {
        // Pre-migration fallback ONLY when save_episode_with_media_atomic RPC does not exist yet
        const initialMetadataAudioRef =
          isReplacingAudioManaged && existingEp?.audioRef ? existingEp.audioRef : effectiveAudioRef;
        const initialMetadataVideoRef =
          isReplacingVideoManaged ? (existingEp?.videoMediaRef ?? null) : resolvedVideoRef;
        const savedEp = await saveCreatorEpisodeToFirestore(
          {
            id: episodeForm.id,
            storyId: selectedStory.id,
            episodeNumber: episodeForm.episodeNumber,
            title: episodeForm.title,
            titleHi: episodeForm.titleHi,
            description: episodeForm.description,
            descriptionHi: episodeForm.descriptionHi,
            durationSec:
              isReplacingAudioManaged || isReplacingVideoManaged
                ? (existingEp?.durationSec ?? safeDurationSec)
                : safeDurationSec,
            audioDurationSec: isReplacingAudioManaged ? undefined : (audioProbe.durationSec ?? null),
            videoDurationSec: isReplacingVideoManaged ? undefined : (videoProbe.durationSec ?? null),
            priceCoins: episodeForm.priceCoins,
            isEnding: episodeForm.isEnding,
            audioRef: initialMetadataAudioRef,
            videoMediaRef: initialMetadataVideoRef,
            choicePoint: choicePointPayload,
          },
          selectedStory.creatorOwnerUid || profile.uid,
          totalAfter,
          anyVideo,
          anyChoice,
          profile.role
        );
        finalSavedEp = savedEp;
        if (audioCommitPath || videoCommitPath) {
          const commitRes = await commitEpisodeMediaSelection({
            storyId: selectedStory.id,
            episodeId: savedEp.id,
            audioObjectPath: audioCommitPath,
            videoObjectPath: videoCommitPath,
            audioDurationSec: audioProbe.durationSec ?? null,
            videoDurationSec: videoProbe.durationSec ?? null,
            episodeDurationSec: safeDurationSec,
          });
          if (commitRes.skippedPreMigration && (isReplacingAudioManaged || isReplacingVideoManaged)) {
            finalSavedEp = await saveCreatorEpisodeToFirestore(
              {
                id: savedEp.id,
                storyId: selectedStory.id,
                episodeNumber: episodeForm.episodeNumber,
                title: episodeForm.title,
                titleHi: episodeForm.titleHi,
                description: episodeForm.description,
                descriptionHi: episodeForm.descriptionHi,
                durationSec: safeDurationSec,
                audioDurationSec: audioProbe.durationSec ?? null,
                videoDurationSec: videoProbe.durationSec ?? null,
                priceCoins: episodeForm.priceCoins,
                isEnding: episodeForm.isEnding,
                audioRef: effectiveAudioRef,
                videoMediaRef: resolvedVideoRef,
                choicePoint: choicePointPayload,
              },
              selectedStory.creatorOwnerUid || profile.uid,
              totalAfter,
              anyVideo,
              anyChoice,
              profile.role
            );
          } else if (commitRes.ok && !commitRes.skippedPreMigration) {
            finalSavedEp = {
              ...savedEp,
              mediaRef: effectiveAudioRef,
              audioRef: effectiveAudioRef,
              videoMediaRef: resolvedVideoRef ?? undefined,
              durationSec: safeDurationSec,
            };
          }
        }
      }

      syncEpisodeMediaUpdate(finalSavedEp);
      setEpisodeModalOpen(false);
      await refreshCatalog();
      await loadStudioData();
      setBanner({
        type: 'success',
        text: `Saved Episode ${episodeForm.episodeNumber} ("${episodeForm.title}").`,
      });
    } catch (err) {
      if (isStaleMediaConflictError(err)) {
        const conflictMsg =
          err instanceof Error && err.message
            ? err.message
            : 'This episode was updated in another session. Refresh the latest version before saving your changes.';
        setEpisodeSaveConflict(conflictMsg);
        setEpisodeModalError(conflictMsg);
      } else {
        const msg = getSafeErrorMessage(err, 'Unable to save episode.');
        setEpisodeModalError(msg);
        setBanner({ type: 'error', text: msg });
      }
    } finally {
      formGate.current.leave(); setBusy(false);
    }
  };

  const handleRefreshLatestEpisode = async () => {
    if (!episodeForm?.id || !formGate.current.enter()) return;
    setBusy(true);
    setRefreshingLatestEp(true);
    setEpisodeModalError(null);
    try {
      const latest = await fetchEpisodeById(episodeForm.id, { forceRefresh: true });
      await loadStudioData();
      if (!latest) {
        setEpisodeModalError('Could not load the latest episode record. It may have been deleted.');
        return;
      }
      setEditEpisodes(await fullEpisodes(latest.storyId));
      openEditEpisode(latest);
      setEpisodeSaveConflict(null);
      setBanner({
        type: 'success',
        text: 'Refreshed latest episode version. Any previously uploaded staged files remain safely preserved in Media Manager.',
      });
    } catch (err) {
      setEpisodeModalError(getSafeErrorMessage(err, 'Failed to refresh the latest episode version.'));
    } finally {
      formGate.current.leave();
      setBusy(false);
      setRefreshingLatestEp(false);
    }
  };

  const handleReorderEpisode = async (episodeId: string, direction: 'up' | 'down') => {
    if (!selectedStory) return;
    if (!formGate.current.enter()) return;
    setBusy(true);
    setBanner(null);
    try {
      const all = await fullEpisodes(selectedStory.id);
      const reordered = reorderEpisodeList(all, episodeId, direction);
      const original = new Map(all.map(ep=>[ep.id,ep.episodeNumber]));
      await persistReorderedEpisodesToFirestore(reordered.filter(ep=>original.get(ep.id)!==ep.episodeNumber));
      await loadStudioData();
      await refreshCatalog();
      setBanner({ type: 'success', text: 'Episode order updated.' });
    } catch (err) {
      setBanner({
        type: 'error',
        text: getSafeErrorMessage(err, 'Unable to reorder episodes.'),
      });
    } finally {
      formGate.current.leave(); setBusy(false);
    }
  };

  const handleDeleteEpisode = async (ep: Episode) => {
    if (!selectedStory) return;
    if (!formGate.current.enter()) return;
    setBusy(true);
    setBanner(null);
    try {
      const remaining = (await fullEpisodes(selectedStory.id))
        .filter((e) => e.id !== ep.id)
        .map((e, i) => ({ ...e, episodeNumber: i + 1 }));
      await deleteCreatorEpisodeFromFirestore(
        selectedStory.id,
        ep.id,
        remaining,
        profile?.uid
      );
      await refreshCatalog();
      await loadStudioData();
      setBanner({
        type: 'success',
        text: `Episode ${ep.episodeNumber} removed from your studio and sent to Admin review (_dot).`,
      });
    } catch (err) {
      setBanner({
        type: 'error',
        text: getSafeErrorMessage(err, 'Unable to delete episode.'),
      });
    } finally {
      formGate.current.leave(); setBusy(false);
    }
  };

  const maxEpisodePlays = Math.max(1,storyAnalytics?.maxPlays ?? 0);
  const navigation = (n:number, more:boolean, move:(value:number)=>void, label:string,
    search?:ReturnType<typeof useStudioSearch>) => (
    <div className="flex flex-wrap gap-2 items-center text-xs text-[#E5A93C]">
      {search && <input type="search" aria-label={label} placeholder={label} value={search.text}
        onChange={e=>search.setText(e.target.value)} maxLength={100}
        className="rounded-xl bg-[#141418] border border-white/10 px-3 h-11 text-white w-full sm:w-72"/>}
      {(n>0 || more) && <>
        <button type="button" className="p-3 disabled:opacity-40" disabled={!n||busy} onClick={()=>move(n-1)}>← {lang==='hi'?'पिछला':'Previous'}</button>
        <span>{lang==='hi'?'पृष्ठ':'Page'} {n+1}</span>
        <button type="button" className="p-3 disabled:opacity-40" disabled={!more||busy} onClick={()=>move(n+1)}>{lang==='hi'?'अगला':'Next'} →</button>
      </>}
    </div>
  );
  const retryPanel = <button type="button" className="p-3 text-amber-300" onClick={()=>void loadStudioData()}>
    {lang==='hi'?'डेटा उपलब्ध नहीं है। पुनः प्रयास करें':'Data unavailable. Retry'}
  </button>;
  const loadingPanel = <p role="status" className="text-sm text-[#A39E93]">{lang==='hi'?'लोड हो रहा है…':'Loading…'}</p>;
  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 py-6 sm:py-10 space-y-8">
      {/* Studio Header */}
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-[#E5A93C] tracking-wide">
            {isOwnerStudioView
              ? activeCreator
                ? `${activeCreator.name} · ${activeCreator.handle}`
                : lang === 'hi'
                  ? 'ऑल क्रिएटर्स ओवरव्यू'
                  : 'All Creators Overview'
              : `${myCreatorProfile.name} · ${myCreatorProfile.handle}`}
          </p>
          <h1 className="font-display text-3xl sm:text-4xl font-semibold text-[#F5F3EE]">
            {t('studio.title')}
          </h1>
          <p className="text-sm text-[#A39E93] max-w-2xl leading-relaxed">
            {isOwnerStudioView && !activeCreator
              ? lang === 'hi'
                ? 'किसी क्रिएटर को चुनकर उनकी कहानियाँ और एपिसोड देखें, संपादित करें या अपडेट करें।'
                : 'Select a creator to inspect, edit, update, or remove their stories and episodes.'
              : t('studio.subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void loadStudioData()}
            disabled={loadingStudio}
            className="min-h-[44px] px-4 rounded-xl bg-[#141418] border border-white/15 text-xs font-medium text-[#F5F3EE] hover:border-white/30 inline-flex items-center gap-2 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingStudio ? 'animate-spin' : ''}`} aria-hidden="true" />
            {t('common.refresh')}
          </button>
          {(!isOwnerStudioView || activeCreator) && (
            <button
              type="button"
              data-testid="studio-new-story-btn"
              onClick={openCreateStory}
              className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] inline-flex items-center gap-2 transition-colors whitespace-nowrap"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              {t('studio.newStoryBtn')}
            </button>
          )}
        </div>
      </header>

      {/* Owner Studio Breadcrumb (All Creators -> Creator -> Story) */}
      {isOwnerStudioView && activeCreator && (
        <nav aria-label="Studio hierarchy" className="flex flex-wrap items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => {
              chooseCreator(null);
              setSelectedStoryId('');
              setActiveTab('stories');
            }}
            className="min-h-[34px] px-3 rounded-lg bg-[#141418] border border-white/10 text-[#E5A93C] hover:border-[#E5A93C]/50 inline-flex items-center gap-1.5 font-medium transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            {lang === 'hi' ? 'सभी क्रिएटर्स' : 'All Creators'}
          </button>
          <ChevronRight className="w-3.5 h-3.5 text-[#55524B]" aria-hidden="true" />
          <button
            type="button"
            onClick={() => setActiveTab('stories')}
            className={`font-medium transition-colors ${
              activeTab === 'stories' ? 'text-[#F5F3EE]' : 'text-[#A39E93] hover:text-[#F5F3EE]'
            }`}
          >
            {activeCreator.name}
          </button>
          {activeTab !== 'stories' && selectedStory && (
            <>
              <ChevronRight className="w-3.5 h-3.5 text-[#55524B]" aria-hidden="true" />
              <span className="text-[#F5F3EE] font-medium truncate max-w-[260px]">
                {lang === 'hi' ? selectedStory.titleHi : selectedStory.title}
              </span>
            </>
          )}
        </nav>
      )}

      {/* Feedback Banner */}
      {banner && (
        <div
          role={banner.type === 'error' ? 'alert' : 'status'}
          className={`rounded-xl px-4 py-3 text-xs border flex items-center justify-between gap-3 ${
            banner.type === 'success'
              ? 'bg-[#141418] border-[#E5A93C]/45 text-[#F3C669]'
              : 'bg-rose-950/40 border-rose-500/35 text-rose-200'
          }`}
        >
          <span className="inline-flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
            {banner.text}
          </span>
          <button
            type="button"
            aria-label={t('common.close')}
            onClick={() => setBanner(null)}
            className="text-current opacity-70 hover:opacity-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {displayStats && (
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-4 tabular-nums">
        {isOwnerStudioView && !activeCreator ? (
          <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
            <div className="flex items-center justify-between text-xs text-[#A39E93]">
              <span>{lang === 'hi' ? 'कुल क्रिएटर्स' : 'Total Creators'}</span>
              <Users className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
            </div>
            <p className="font-display text-3xl font-semibold text-[#F5F3EE]">
              {directoryTotal}
            </p>
            <p className="text-[11px] text-[#8A857B]">
              {lang === 'hi' ? 'कहानियाँ देखने के लिए चुनें' : 'Select a creator to open'}
            </p>
          </div>
        ) : (
          <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
            <div className="flex items-center justify-between text-xs text-[#A39E93]">
              <span>
                {isOwnerStudioView
                  ? lang === 'hi'
                    ? 'क्रिएटर कहानियाँ'
                    : 'Creator Stories'
                  : t('studio.statStories')}
              </span>
              <BookOpen className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
            </div>
            <p className="font-display text-3xl font-semibold text-[#F5F3EE]">{displayStats.totalStories}</p>
            <p className="text-[11px] text-[#8A857B]">
              {displayStats.publishedStories} {t('common.published')} · {displayStats.draftStories} {t('common.draft')}
            </p>
          </div>
        )}

        <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
          <div className="flex items-center justify-between text-xs text-[#A39E93]">
            <span>
              {isOwnerStudioView && !activeCreator
                ? lang === 'hi'
                  ? 'कुल कहानियाँ'
                  : 'All Stories'
                : t('studio.statEpisodes')}
            </span>
            <Layers className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
          </div>
          <p className="font-display text-3xl font-semibold text-[#F5F3EE]">
            {isOwnerStudioView && !activeCreator ? displayStats.totalStories : displayStats.totalEpisodes}
          </p>
          <p className="text-[11px] text-[#8A857B]">
            {isOwnerStudioView && !activeCreator
              ? `${displayStats.publishedStories} ${t('common.published')} · ${displayStats.draftStories} ${t('common.draft')}`
              : lang === 'hi'
                ? 'ऑडियो और वीडियो तैयार'
                : 'Audio & Video Ready'}
          </p>
        </div>

        <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
          <div className="flex items-center justify-between text-xs text-[#A39E93]">
            <span>
              {isOwnerStudioView && !activeCreator
                ? t('studio.statEpisodes')
                : t('studio.statPlays')}
            </span>
            <BarChart3 className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
          </div>
          <p className="font-display text-3xl font-semibold text-[#F5F3EE]">
            {isOwnerStudioView && !activeCreator
              ? displayStats.totalEpisodes
              : formatPlayCount(displayStats.totalPlays)}
          </p>
          <p className="text-[11px] text-[#8A857B]">
            {isOwnerStudioView && !activeCreator ? 'Audio & Video Ready' : 'Catalog plays'}
          </p>
        </div>

        <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-2">
          <div className="flex items-center justify-between text-xs text-[#A39E93]">
            <span>
              {isOwnerStudioView && !activeCreator
                ? t('studio.statPlays')
                : t('studio.statFollowers')}
            </span>
            <Users className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
          </div>
          <p className="font-display text-3xl font-semibold text-[#F5F3EE]">
            {isOwnerStudioView && !activeCreator
              ? formatPlayCount(displayStats.totalPlays)
              : formatPlayCount(displayStats.followers)}
          </p>
          <p className="text-[11px] text-[#8A857B]">
            {isOwnerStudioView && !activeCreator
              ? 'Catalog plays'
              : effectiveCreatorForMutations.handle}
          </p>
        </div>
      </section>

      )}
      {!studioSummary && <p role="status" className="text-xs text-amber-300">
        {lang==='hi'?'सारांश अभी उपलब्ध नहीं है।':'Summary currently unavailable.'}
      </p>}
      {activeTab!=='media' && navigation(page,!!listing.data?.more,storiesNav.setPage,
        lang==='hi'?'कहानी खोजें':'Search stories',directoryMode ? undefined : storiesNav)}
      {listing.failed ? retryPanel : loadingStudio && loadingPanel}

      {/* OWNER STUDIO LEVEL 1: CREATORS DIRECTORY */}
      {isOwnerStudioView && !activeCreator && (
        <section className="space-y-3" data-testid="owner-studio-creators-list">
          <div className="flex items-center justify-between gap-3">
            <h2 className="font-display text-xl font-semibold text-[#F5F3EE]">
              {lang === 'hi' ? 'क्रिएटर्स' : 'Creators'}
            </h2>
            <span className="text-xs text-[#8A857B] tabular-nums">
              {directoryTotal}{' '}
              {directoryTotal === 1
                ? lang === 'hi'
                  ? 'क्रिएटर'
                  : 'Creator'
                : lang === 'hi'
                  ? 'क्रिएटर्स'
                  : 'Creators'}
            </span>
          </div>

          {!directory.data ? null : studioCreators.length === 0 ? (
            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-10 text-center space-y-2">
              <h3 className="font-display text-lg font-semibold text-[#F5F3EE]">
                {lang === 'hi' ? 'अभी कोई क्रिएटर नहीं मिला' : 'No creators found yet'}
              </h3>
              <p className="text-sm text-[#A39E93]">
                {lang === 'hi'
                  ? 'क्रिएटर आवेदन मंज़ूर होने पर वे यहाँ दिखेंगे।'
                  : 'Approved creators will appear here with their stories and episodes.'}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {studioCreators.map((creator) => {
                const cEpisodesCount = creator.episodeTotal;
                const ownerMeta = creator.ownerUid
                  ? ownerProfilesById[creator.ownerUid]
                  : undefined;
                const ownerLine = ownerMeta
                  ? ownerMeta.email
                    ? `${ownerMeta.displayName} (${ownerMeta.email})`
                    : ownerMeta.displayName
                  : creator.handle;
                const contactLine = ownerMeta?.phoneNumber || ownerMeta?.userCode || '';

                return (
                  <button
                    key={creator.id}
                    type="button"
                    data-testid={`owner-studio-creator-${creator.id}`}
                    onClick={() => {
                      chooseCreator(creator);
                      setSelectedStoryId('');
                      setActiveTab('stories');
                    }}
                    className="w-full text-left rounded-2xl bg-[#141418] border border-white/[0.08] hover:border-[#E5A93C]/45 p-5 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-4 group"
                  >
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                        <span className="text-emerald-400 font-semibold">
                          {lang === 'hi' ? 'मंज़ूर' : 'Approved'}
                        </span>
                        <span className="text-[#55524B]">·</span>
                        <span className="text-[#A39E93]">{creator.handle}</span>
                        <span className="text-[#55524B]">·</span>
                        <span className="text-[#A39E93] uppercase">{creator.language}</span>
                      </div>
                      <h3 className="font-display text-lg font-semibold text-[#F5F3EE] truncate">
                        {creator.name}
                      </h3>
                      <p className="text-xs text-[#A39E93] truncate">{ownerLine}</p>
                      {contactLine && (
                        <p className="text-xs font-mono-tabular text-[#D6D2C9]">{contactLine}</p>
                      )}
                    </div>

                    <div className="flex items-center gap-4 shrink-0">
                      <div className="flex items-center gap-4 text-xs tabular-nums">
                        <div>
                          <p className="text-[#F5F3EE] font-semibold text-base">
                            {creator.storiesCount}
                          </p>
                          <p className="text-[#8A857B] text-[11px]">
                            {creator.storiesCount === 1
                              ? lang === 'hi'
                                ? 'कहानी'
                                : 'Story'
                              : lang === 'hi'
                                ? 'कहानियाँ'
                                : 'Stories'}
                          </p>
                        </div>
                        <div>
                          <p className="text-[#F5F3EE] font-semibold text-base">
                            {cEpisodesCount}
                          </p>
                          <p className="text-[#8A857B] text-[11px]">
                            {cEpisodesCount === 1
                              ? lang === 'hi'
                                ? 'एपिसोड'
                                : 'Episode'
                              : lang === 'hi'
                                ? 'एपिसोड्स'
                                : 'Episodes'}
                          </p>
                        </div>
                      </div>
                      <ChevronRight
                        className="w-5 h-5 text-[#8A857B] group-hover:text-[#E5A93C] transition-colors"
                        aria-hidden="true"
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Studio Workspace Tabs (Trailer / Preview placed directly BEFORE Episodes Upload) */}
      {(!isOwnerStudioView || activeCreator) && (
      <>
      <div className="flex items-center gap-1 border-b border-white/[0.08] overflow-x-auto">
        {(
          [
            { id: 'stories', label: t('studio.tabStories'), icon: BookOpen },
            {
              id: 'trailer',
              label: lang === 'hi' ? 'डेमो / इंट्रो रील्स' : 'Demo & Intro Reels',
              icon: Clapperboard,
            },
            { id: 'episodes', label: t('studio.tabEpisodes'), icon: Layers },
            {
              id: 'media',
              label: lang === 'hi' ? 'मीडिया मैनेजर' : 'Media Manager',
              icon: HardDrive,
            },
            { id: 'analytics', label: t('studio.tabAnalytics'), icon: BarChart3 },
          ] as const
        ).map((tab) => {
          const Icon = tab.icon;
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              data-testid={`studio-tab-${tab.id}`}
              onClick={() => setActiveTab(tab.id)}
              className={`min-h-[44px] px-4 py-2.5 text-xs sm:text-sm font-medium border-b-2 inline-flex items-center gap-2 whitespace-nowrap transition-colors ${
                active
                  ? 'border-[#E5A93C] text-[#F5F3EE]'
                  : 'border-transparent text-[#A39E93] hover:text-[#F5F3EE]'
              }`}
            >
              <Icon className="w-4 h-4" aria-hidden="true" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: STORIES */}
      {activeTab === 'stories' && (
        <section className="space-y-4">
          {!storyPage.data ? null : visibleStories.length === 0 ? (
            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-10 text-center space-y-3">
              <h2 className="font-display text-xl font-semibold text-[#F5F3EE]">
                {t('studio.noStoriesTitle')}
              </h2>
              <p className="text-sm text-[#A39E93] max-w-md mx-auto">{t('studio.noStoriesBody')}</p>
              <button
                type="button"
                onClick={openCreateStory}
                className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] inline-flex items-center gap-2"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                {t('studio.newStoryBtn')}
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {visibleStories.map((story) => {
                const epsCount = story.episodeCount;
                const genre = categories.find((c) => c.id === story.genreId);
                return (
                  <div
                    key={story.id}
                    className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 flex flex-col md:flex-row md:items-center justify-between gap-4"
                  >
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                        <span
                          className={
                            story.visibility === 'published'
                              ? 'text-emerald-400 font-medium'
                              : story.visibility === 'draft'
                                ? 'text-[#E5A93C] font-medium'
                                : 'text-[#8A857B] font-medium'
                          }
                        >
                          {story.visibility === 'published'
                            ? t('common.published')
                            : story.visibility === 'draft'
                              ? t('common.draft')
                              : t('common.archived')}
                        </span>
                        <span className="text-[#55524B]">·</span>
                        <span className="text-[#A39E93]">
                          {genre ? (lang === 'hi' ? genre.nameHi : genre.nameEn) : story.genreId}
                        </span>
                        <span className="text-[#55524B]">·</span>
                        <span className="text-[#A39E93] uppercase">{story.language}</span>
                        <span className="text-[#55524B]">·</span>
                        <span className="text-[#A39E93] tabular-nums">
                          {epsCount} {t('common.episodes')}
                        </span>
                        {story.isInteractive && (
                          <>
                            <span className="text-[#55524B]">·</span>
                            <span className="text-[#F3C669]">{t('story.interactiveChoice')}</span>
                          </>
                        )}
                      </div>

                      <h3 className="font-display text-lg font-semibold text-[#F5F3EE] truncate">
                        {lang === 'hi' ? story.titleHi : story.title}
                      </h3>
                      <p className="text-xs text-[#A39E93] line-clamp-2 max-w-2xl">
                        {lang === 'hi' ? story.synopsisHi : story.synopsis}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedStoryId(story.id);
                          setActiveTab('trailer');
                        }}
                        className="min-h-[40px] px-3.5 rounded-xl bg-[#1C1C24] border border-[#E5A93C]/40 text-xs font-medium text-[#F3C669] hover:border-[#E5A93C] inline-flex items-center gap-1.5 transition-colors"
                      >
                        <Clapperboard className="w-3.5 h-3.5" aria-hidden="true" />
                        {lang === 'hi' ? 'ट्रेलर' : 'Trailer'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedStoryId(story.id);
                          setActiveTab('episodes');
                        }}
                        className="min-h-[40px] px-3.5 rounded-xl bg-[#1C1C22] border border-white/10 text-xs font-medium text-[#F5F3EE] hover:border-[#E5A93C]/50 transition-colors"
                      >
                        {t('studio.tabEpisodes')}
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditStory(story)}
                        className="min-h-[40px] px-3.5 rounded-xl bg-[#0B0B0E] border border-white/15 text-xs font-medium text-[#F5F3EE] hover:border-white/30 inline-flex items-center gap-1.5 transition-colors"
                      >
                        <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                        {t('common.edit')}
                      </button>
                      <Link
                        to={`/story/${story.id}`}
                        className="min-h-[40px] px-3 rounded-xl border border-white/10 text-xs text-[#A39E93] hover:text-[#F5F3EE] inline-flex items-center gap-1"
                        aria-label={`View ${story.title}`}
                      >
                        <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                      </Link>
                      <button
                        type="button"
                        onClick={() => setDeleteStoryTarget(story)}
                        className="min-h-[40px] px-3 rounded-xl border border-rose-500/30 text-rose-300 hover:bg-rose-500/10 text-xs inline-flex items-center gap-1 transition-colors"
                        aria-label={`${t('common.delete')} ${story.title}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* TAB 2: TRAILER / PREVIEW (BEFORE EPISODE UPLOAD) */}
      {activeTab === 'trailer' && selectedStory && !episodePage.data && (episodePage.failed ? retryPanel : loadingPanel)}
      {activeTab === 'trailer' && (!selectedStory || episodePage.data) && (
        <StoryTrailerSection
          stories={visibleStories}
          selectedStory={selectedStory}
          episodes={selectedStoryEpisodes}
          onSelectStory={(storyId) => setSelectedStoryId(storyId)}
          onJumpToEpisodes={() => setActiveTab('episodes')}
          onStatusMessage={(msg) => setBanner(msg)}
        />
      )}

      {/* TAB 3: EPISODES & INTERACTIVE CHOICES */}
      {activeTab === 'episodes' && (
        <section className="space-y-5">
          {/* Quick Trailer / Preview Callout directly before Episode Upload */}
          {selectedStory && (
            <div
              data-testid="studio-pre-episode-trailer-bar"
              className="rounded-2xl bg-[#16161D] border border-[#E5A93C]/30 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="flex items-start gap-3 min-w-0">
                <span className="w-10 h-10 rounded-xl bg-[#E5A93C]/15 border border-[#E5A93C]/40 text-[#F3C669] flex items-center justify-center shrink-0">
                  <Clapperboard className="w-5 h-5" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-[#F5F3EE]">
                    {lang === 'hi' ? 'कहानी ट्रेलर / प्रीव्यू' : 'Story Trailer / Preview'}
                  </p>
                  <p className="text-[11px] text-[#A39E93] truncate">
                    {getStoryTrailer(selectedStory.id)
                      ? lang === 'hi'
                        ? 'ट्रेलर जुड़ा हुआ है — एपिसोड से पहले प्रीव्यू तैयार है।'
                        : 'Trailer attached — ready for Genre Showcase previews.'
                      : lang === 'hi'
                        ? 'एपिसोड अपलोड करने से पहले एक संक्षिप्त वीडियो या ऑडियो ट्रेलर जोड़ें।'
                        : 'Attach a short video or audio teaser before uploading full episodes.'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setActiveTab('trailer')}
                className="min-h-[40px] px-4 rounded-xl bg-[#1C1C26] border border-[#E5A93C]/50 text-[#F3C669] hover:bg-[#E5A93C] hover:text-[#0B0B0E] text-xs font-semibold transition-colors whitespace-nowrap shrink-0"
              >
                {getStoryTrailer(selectedStory.id)
                  ? lang === 'hi'
                    ? 'ट्रेलर संपादित करें'
                    : 'Manage Trailer'
                  : lang === 'hi'
                    ? '+ ट्रेलर / प्रीव्यू जोड़ें'
                    : '+ Upload Trailer / Preview'}
              </button>
            </div>
          )}

          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 rounded-2xl bg-[#141418] border border-white/[0.08] p-5">
            <div className="space-y-1.5 flex-1 max-w-md">
              <label htmlFor="studio-story-select" className="text-xs font-medium text-[#A39E93] block">
                {t('studio.selectStoryPrompt')}
              </label>
              <select
                id="studio-story-select"
                value={selectedStory?.id ?? ''}
                onChange={(e) => setSelectedStoryId(e.target.value)}
                className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C]"
              >
                {visibleStories.map((s) => (
                  <option key={s.id} value={s.id}>
                    {lang === 'hi' ? s.titleHi : s.title} ({s.visibility})
                  </option>
                ))}
              </select>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                data-testid="studio-add-episode-btn"
                disabled={!selectedStory || busy || !episodePage.data}
                onClick={()=>void prepareEditor()}
                className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] disabled:opacity-40 inline-flex items-center gap-2 whitespace-nowrap"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                {t('studio.newEpisodeBtn')}
              </button>
            </div>
          </div>

          {selectedStory && navigation(epNav.page,!!episodePage.data?.more,epNav.setPage,lang==='hi'?'एपिसोड खोजें':'Search episodes',epNav)}
          {selectedStory && !episodePage.data && (episodePage.failed ? retryPanel : loadingPanel)}
          {selectedStory && episodePage.data && selectedStoryEpisodes.length === 0 && (
            <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-8 text-center text-sm text-[#A39E93]">
              {lang==='hi'?'इस पृष्ठ पर कोई एपिसोड नहीं है।':'No episodes on this page.'}
            </div>
          )}

          {selectedStory && selectedStoryEpisodes.length > 0 && (
            <div className="space-y-2.5">
              {selectedStoryEpisodes.map((ep, idx) => (
                <div
                  key={ep.id}
                  className="rounded-2xl bg-[#141418] border border-white/[0.08] p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs tabular-nums">
                      <span className="font-semibold text-[#E5A93C]">
                        {t('common.episode')} {ep.episodeNumber}
                      </span>
                      <span className="text-[#55524B]">·</span>
                      <span className="text-[#A39E93]">
                        {ep.durationSec > 1 ? formatRealDuration(ep.durationSec) : 'Auto'}
                      </span>
                      <span className="text-[#55524B]">·</span>
                      <span className="text-[#F3C669] inline-flex items-center gap-1 tabular-nums">
                        <Star className="w-3 h-3 text-[#E5A93C] fill-[#E5A93C]" aria-hidden="true" />
                        {ep.priceCoins === 0 ? t('common.free') : `${ep.priceCoins} ${t('coins.unit')}`}
                      </span>
                      <span className="text-[#55524B]">·</span>
                      {hasAnyUnavailableEpisodeMedia(ep) ? (
                        <span className="inline-flex items-center gap-1 text-amber-300 font-medium">
                          <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                          {MEDIA_UNAVAILABLE_SHORT}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[#A39E93]">
                          <Mic className="w-3 h-3 text-[#E5A93C]" aria-hidden="true" />
                          {lang === 'hi' ? 'ऑडियो जुड़ा हुआ' : 'Audio attached'}
                        </span>
                      )}
                      {ep.videoMediaRef && !isMediaRefUnavailable(ep.videoMediaRef) && (
                        <>
                          <span className="text-[#55524B]">·</span>
                          <span className="inline-flex items-center gap-1 text-[#F3C669]">
                            <Film className="w-3 h-3" aria-hidden="true" />
                            Video
                          </span>
                        </>
                      )}
                      {ep.choicePoint && (
                        <>
                          <span className="text-[#55524B]">·</span>
                          <span className="inline-flex items-center gap-1 text-emerald-400">
                            <GitBranch className="w-3 h-3" aria-hidden="true" />
                            {ep.choicePoint.options.length} branches
                          </span>
                        </>
                      )}
                    </div>
                    <h3 className="font-medium text-sm sm:text-base text-[#F5F3EE] truncate">
                      {lang === 'hi' ? ep.titleHi : ep.title}
                    </h3>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={busy || (!epNav.query && !epNav.page && idx === 0)}
                      onClick={() => void handleReorderEpisode(ep.id, 'up')}
                      aria-label={t('studio.moveUp')}
                      title={t('studio.moveUp')}
                      className="min-h-[40px] min-w-[40px] rounded-xl bg-[#0B0B0E] border border-white/10 text-[#A39E93] hover:text-[#F5F3EE] disabled:opacity-30 inline-flex items-center justify-center"
                    >
                      <ArrowUp className="w-4 h-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={busy || (!epNav.query && !episodePage.data?.more && idx === selectedStoryEpisodes.length - 1)}
                      onClick={() => void handleReorderEpisode(ep.id, 'down')}
                      aria-label={t('studio.moveDown')}
                      title={t('studio.moveDown')}
                      className="min-h-[40px] min-w-[40px] rounded-xl bg-[#0B0B0E] border border-white/10 text-[#A39E93] hover:text-[#F5F3EE] disabled:opacity-30 inline-flex items-center justify-center"
                    >
                      <ArrowDown className="w-4 h-4" aria-hidden="true" />
                    </button>
                    {ep.videoMediaRef && !isMediaRefUnavailable(ep.videoMediaRef) && (
                      <button
                        type="button"
                        data-testid={`studio-preview-ep-${ep.episodeNumber}`}
                        onClick={() => void playEpisode(selectedStory, ep, 0, undefined, 'video')}
                        className="min-h-[40px] px-3 rounded-xl bg-[#E5A93C]/15 border border-[#E5A93C]/40 text-xs font-medium text-[#F3C669] hover:bg-[#E5A93C] hover:text-[#0B0B0E] inline-flex items-center gap-1.5 transition-colors"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                        {t('studio.videoPreviewBtn')}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void prepareEditor(ep)}
                      className={`min-h-[40px] px-3.5 rounded-xl border text-xs font-medium inline-flex items-center gap-1.5 ${
                        hasAnyUnavailableEpisodeMedia(ep)
                          ? 'bg-amber-500/15 border-amber-400/40 text-amber-200 hover:bg-amber-500/25'
                          : 'bg-[#1C1C22] border-white/10 text-[#F5F3EE] hover:border-[#E5A93C]/50'
                      }`}
                    >
                      <Edit3 className="w-3.5 h-3.5" aria-hidden="true" />
                      {hasAnyUnavailableEpisodeMedia(ep) ? 'Replace Media' : t('common.edit')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDeleteEpisode(ep)}
                      aria-label={`${t('common.delete')} ${ep.title}`}
                      className="min-h-[40px] px-3 rounded-xl border border-rose-500/30 text-rose-300 hover:bg-rose-500/10 inline-flex items-center justify-center"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* TAB: CREATOR MEDIA MANAGER & STORAGE USAGE */}
      {activeTab === 'media' && (
        <CreatorMediaManager
          adminMode={isOwnerStudioView}
          ownerUidFilter={isOwnerStudioView ? activeCreator?.ownerUid : undefined}
          onVersionRestored={async (res) => {
            if (res.episodeId && (res.category === 'audio' || res.category === 'video')) {
              const targetEp = await fetchEpisodeById(res.episodeId,{forceRefresh:true}).catch(()=>null);
              if (targetEp) {
                const updatedEp = applyEpisodeMediaVersionUpdate(targetEp, {
                  category: res.category,
                  objectPath: res.objectPath,
                  durationSec: res.durationMeasured === false ? null : (res.durationSec ?? null),
                  ...(res.audioDurationState ? { audioDurationState: res.audioDurationState } : {}),
                  ...(res.videoDurationState ? { videoDurationState: res.videoDurationState } : {}),
                  audioMediaRevision: res.audioMediaRevision,
                  videoMediaRevision: res.videoMediaRevision,
                });
                setEditEpisodes((prev) =>
                  prev.map((ep) => (ep.id === updatedEp.id ? updatedEp : ep))
                );
                syncEpisodeMediaUpdate(updatedEp);
              }
            }
            void refreshCatalog();
            void loadStudioData();
          }}
          onStorageChanged={() => {
            void refreshCatalog();
            void loadStudioData();
          }}
        />
      )}

      {/* TAB 3: PER-STORY ANALYTICS */}
      {activeTab === 'analytics' && (
        <section className="space-y-6">
          <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
            <div className="space-y-1">
              <h2 className="font-display text-xl font-semibold text-[#F5F3EE]">
                {t('studio.analyticsHeading')}
              </h2>
              <p className="text-xs text-[#A39E93]">{t('studio.analyticsSub')}</p>
            </div>
            <select
              aria-label={t('studio.selectStoryPrompt')}
              value={selectedStory?.id ?? ''}
              onChange={(e) => setSelectedStoryId(e.target.value)}
              className="h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C] sm:w-72"
            >
              {visibleStories.map((s) => (
                <option key={s.id} value={s.id}>
                  {lang === 'hi' ? s.titleHi : s.title}
                </option>
              ))}
            </select>
          </div>

          {studioSummary && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 tabular-nums">
              <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-4 space-y-1">
                <p className="text-[11px] text-[#A39E93]">
                  {lang === 'hi' ? 'अद्वितीय श्रोता (संपूर्ण)' : 'Unique Listeners (All Stories)'}
                </p>
                <p className="font-display text-2xl font-semibold text-[#F5F3EE]">
                  {studioSummary.uniqueListeners}
                </p>
              </div>
              <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-4 space-y-1">
                <p className="text-[11px] text-[#A39E93]">
                  {lang === 'hi' ? 'पूर्ण किए गए प्ले (संपूर्ण)' : 'Completed Listens (All Stories)'}
                </p>
                <p className="font-display text-2xl font-semibold text-emerald-400">
                  {studioSummary.completedListens}
                </p>
              </div>
              <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-4 space-y-1">
                <p className="text-[11px] text-[#A39E93]">
                  {lang === 'hi' ? 'संग्रहित कहानियाँ' : 'Archived Stories'}
                </p>
                <p className="font-display text-2xl font-semibold text-[#A39E93]">
                  {studioSummary.archivedStories}
                </p>
              </div>
            </div>
          )}

          {!selectedStory && storyPage.data && <p>{lang==='hi'?'इस पृष्ठ पर कोई कहानी नहीं है।':'No stories on this page.'}</p>}
          {selectedStory && !storyAnalytics && (analytics.failed ? retryPanel : loadingPanel)}
          {storyAnalytics && (
            <div className="space-y-2 text-xs text-[#A39E93]">
              {navigation(chartPage,(chartPage+1)*PAGE_SIZE<storyAnalytics.totalEpisodes,setChartPage,'')}
              <p>{lang==='hi'?'हर श्रोता का प्रति एपिसोड नवीनतम रिकॉर्ड। रीप्ले अलग से नहीं गिने जाते।':'Latest record per listener and episode. Replays are not counted separately.'}</p>
              <p>{storyAnalytics.totalEpisodes} {lang==='hi'?'एपिसोड':'episodes'} · {storyAnalytics.uniqueListeners} {lang==='hi'?'अलग श्रोता':'unique listeners'} · {storyAnalytics.incomplete} {lang==='hi'?'अधूरे':'incomplete'} · {lang==='hi'?'औसत प्रगति':'Average progress'} {storyAnalytics.avgProgressPct === null ? '—' : storyAnalytics.avgProgressPct+'%'}</p>
            </div>
          )}
          {storyAnalytics && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 tabular-nums">
                <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-1">
                  <p className="text-xs text-[#A39E93]">{lang==='hi'?'सुनने के रिकॉर्ड':'Listening records'}</p>
                  <p className="font-display text-3xl font-semibold text-[#F5F3EE]">
                    {storyAnalytics.totalTrackedPlays}
                  </p>
                </div>
                <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-1">
                  <p className="text-xs text-[#A39E93]">{t('studio.completions')}</p>
                  <p className="font-display text-3xl font-semibold text-[#F3C669]">
                    {storyAnalytics.totalCompletions}
                  </p>
                </div>
                <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-5 space-y-1">
                  <p className="text-xs text-[#A39E93]">{t('studio.completionRate')}</p>
                  <p className="font-display text-3xl font-semibold text-emerald-400">
                    {storyAnalytics.completionRatePct}%
                  </p>
                </div>
              </div>

              <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-[#F5F3EE]">
                    {t('studio.episodeChartHeading')}
                  </h3>
                  <div className="flex items-center gap-4 text-[11px] text-[#A39E93]">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-2.5 h-2.5 rounded-sm bg-[#E5A93C]" />
                      {lang==='hi'?'सुनने के रिकॉर्ड':'Listening records'}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-2.5 h-2.5 rounded-sm bg-emerald-400" />
                      {t('studio.completions')}
                    </span>
                  </div>
                </div>

                {storyAnalytics.totalEpisodes === 0 ? (
                  <p className="text-xs text-[#A39E93] py-6">{t('studio.noAnalyticsYet')}</p>
                ) : (
                  <div className="space-y-3 tabular-nums">
                    {storyAnalytics.episodes.map((row) => {
                      const playsPct = Math.round((row.plays / maxEpisodePlays) * 100);
                      const compPct = Math.round((row.completions / maxEpisodePlays) * 100);
                      return (
                        <div key={row.episodeId} className="space-y-1.5">
                          <div className="flex items-center justify-between text-xs gap-3">
                            <span className="text-[#F5F3EE] truncate">
                              Ep {row.episodeNumber}: {lang === 'hi' ? row.titleHi : row.title}
                            </span>
                            <span className="text-[#A39E93] text-right">
                              {row.plays} {lang==='hi'?'श्रोता':'listeners'} · {row.completions} {lang==='hi'?'पूर्ण':'complete'} ({row.completionRatePct}%) · {lang==='hi'?'औसत':'Avg'} {row.avgProgressPct === null ? '—' : row.avgProgressPct+'%'}
                            </span>
                          </div>
                          <svg
                            viewBox="0 0 100 6"
                            preserveAspectRatio="none"
                            className="w-full h-3 rounded-full overflow-hidden bg-[#0B0B0E]"
                            role="img"
                            aria-label={`Episode ${row.episodeNumber}: ${row.plays} listeners, ${row.completions} completions`}
                          >
                            <rect x="0" y="0" width={playsPct} height="6" fill="#E5A93C" opacity="0.45" />
                            <rect x="0" y="0" width={compPct} height="6" fill="#34D399" />
                          </svg>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      )}
      </>
      )}

      {/* Ownership Security Notice */}
      <footer className="rounded-xl bg-[#141418] border border-white/[0.08] px-4 py-3 text-xs text-[#A39E93] flex items-center gap-2.5">
        <ShieldCheck className="w-4 h-4 text-[#E5A93C] shrink-0" aria-hidden="true" />
        <span>{t('studio.ownershipNotice')}</span>
      </footer>

      {/* CREATE / EDIT STORY MODAL */}
      {storyModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={storyForm.id ? t('studio.editStoryHeading') : t('studio.createStoryHeading')}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
        >
          <form
            onSubmit={handleSaveStory}
            className="w-full max-w-2xl rounded-2xl bg-[#141418] border border-white/15 p-6 space-y-5 my-8 max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-display text-2xl font-semibold text-[#F5F3EE]">
                {storyForm.id ? t('studio.editStoryHeading') : t('studio.createStoryHeading')}
              </h2>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => {
                  cancelAllTranslations();
                  setStoryModalOpen(false);
                }}
                className="min-w-[44px] min-h-[44px] rounded-lg bg-[#0B0B0E] border border-white/10 text-[#A39E93] hover:text-[#F5F3EE] flex items-center justify-center shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs text-[#A39E93] block">{t('studio.storyTitleEn')}</label>
                  {translatingTarget.storyTitle === 'en' && (
                    <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      Translating…
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  maxLength={140}
                  value={storyForm.title}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setStoryForm((prev) => ({ ...prev, title: nextVal }));
                    scheduleTranslation('storyTitle', nextVal, 'en', (translated) => {
                      setStoryForm((prev) => ({ ...prev, titleHi: translated }));
                    });
                  }}
                  className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs text-[#A39E93] block">{t('studio.storyTitleHi')}</label>
                  {translatingTarget.storyTitle === 'hi' && (
                    <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      Translating…
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  maxLength={140}
                  value={storyForm.titleHi}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setStoryForm((prev) => ({ ...prev, titleHi: nextVal }));
                    scheduleTranslation('storyTitle', nextVal, 'hi', (translated) => {
                      setStoryForm((prev) => ({ ...prev, title: translated }));
                    });
                  }}
                  className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs text-[#A39E93] block">{t('studio.storySynopsisEn')}</label>
                  {translatingTarget.storySynopsis === 'en' && (
                    <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      Translating…
                    </span>
                  )}
                </div>
                <AutoResizeTextarea
                  minRows={3}
                  maxLength={1200}
                  value={storyForm.synopsis}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setStoryForm((prev) => ({ ...prev, synopsis: nextVal }));
                    scheduleTranslation('storySynopsis', nextVal, 'en', (translated) => {
                      setStoryForm((prev) => ({ ...prev, synopsisHi: translated }));
                    });
                  }}
                  className="w-full p-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs text-[#A39E93] block">{t('studio.storySynopsisHi')}</label>
                  {translatingTarget.storySynopsis === 'hi' && (
                    <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      Translating…
                    </span>
                  )}
                </div>
                <AutoResizeTextarea
                  minRows={3}
                  maxLength={1200}
                  value={storyForm.synopsisHi}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setStoryForm((prev) => ({ ...prev, synopsisHi: nextVal }));
                    scheduleTranslation('storySynopsis', nextVal, 'hi', (translated) => {
                      setStoryForm((prev) => ({ ...prev, synopsis: translated }));
                    });
                  }}
                  className="w-full p-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs text-[#A39E93] block">{t('studio.storyGenre')}</label>
                <select
                  value={storyForm.genreId}
                  onChange={(e) => setStoryForm({ ...storyForm, genreId: e.target.value })}
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                >
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {lang === 'hi' ? cat.nameHi : cat.nameEn}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs text-[#A39E93] block">{t('studio.storyLanguage')}</label>
                <select
                  value={storyForm.language}
                  onChange={(e) =>
                    setStoryForm({ ...storyForm, language: e.target.value as ContentLanguage })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                >
                  <option value="bilingual">{t('common.bilingual')}</option>
                  <option value="hi">{t('common.hindi')}</option>
                  <option value="en">{t('common.english')}</option>
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs text-[#A39E93] block">{t('studio.storyStatus')}</label>
                <select
                  value={storyForm.visibility}
                  onChange={(e) =>
                    setStoryForm({ ...storyForm, visibility: e.target.value as StoryVisibility })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                >
                  <option value="draft">{t('common.draft')}</option>
                  <option value="published">{t('common.published')}</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs text-[#A39E93] block">{t('studio.storyCoverTheme')}</label>
                <select
                  value={storyForm.coverTheme}
                  onChange={(e) =>
                    setStoryForm({ ...storyForm, coverTheme: e.target.value as CoverTheme })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                >
                  {COVER_THEMES.map((theme) => (
                    <option key={theme} value={theme}>
                      {theme}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs text-[#A39E93] block">{t('studio.storyFormat')}</label>
                <select
                  value={storyForm.format}
                  onChange={(e) =>
                    setStoryForm({ ...storyForm, format: e.target.value as StoryFormat })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                >
                  <option value="audio">Audio</option>
                  <option value="hybrid">Audio & Video</option>
                  <option value="video">Video</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <CoverImageUploader
                orientation="portrait"
                label="Portrait Cover (Story Cards)"
                value={storyForm.coverUrl}
                onChange={(nextUrl) => setStoryForm((prev) => ({ ...prev, coverUrl: nextUrl }))}
                disabled={busy}
              />
              <CoverImageUploader
                orientation="landscape"
                label="Landscape Poster (Hero Banner)"
                value={storyForm.backdropUrl}
                onChange={(nextUrl) => setStoryForm((prev) => ({ ...prev, backdropUrl: nextUrl }))}
                disabled={busy}
              />
            </div>

            <label className="flex items-center gap-2.5 text-xs text-[#D6D2C9] cursor-pointer">
              <input
                type="checkbox"
                checked={storyForm.isInteractive}
                onChange={(e) => setStoryForm({ ...storyForm, isInteractive: e.target.checked })}
                className="w-4 h-4 accent-[#E5A93C]"
              />
              {t('studio.storyInteractive')}
            </label>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => {
                  cancelAllTranslations();
                  setStoryModalOpen(false);
                }}
                className="min-h-[44px] px-4 rounded-xl bg-[#1C1C22] text-xs font-medium text-[#F5F3EE]"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] disabled:opacity-50"
              >
                {t('studio.saveStoryBtn')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* CREATE / EDIT EPISODE & INTERACTIVE CHOICE MODAL */}
      {episodeModalOpen && episodeForm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={episodeForm.id ? t('studio.editEpisodeHeading') : t('studio.createEpisodeHeading')}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
        >
          <form
            onSubmit={handleSaveEpisode}
            className="w-full max-w-2xl rounded-2xl bg-[#141418] border border-white/15 p-6 space-y-5 my-8 max-h-[90vh] overflow-y-auto"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="font-display text-2xl font-semibold text-[#F5F3EE]">
                {episodeForm.id ? t('studio.editEpisodeHeading') : t('studio.createEpisodeHeading')}
              </h2>
              <button
                type="button"
                aria-label={t('common.close')}
                onClick={() => setEpisodeModalOpen(false)}
                className="min-w-[44px] min-h-[44px] rounded-lg bg-[#0B0B0E] border border-white/10 text-[#A39E93] hover:text-[#F5F3EE] flex items-center justify-center shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs text-[#A39E93] block">{t('studio.epNumber')}</label>
                <input
                  type="number"
                  min={1}
                  max={1000}
                  required
                  value={episodeForm.episodeNumber}
                  onChange={(e) =>
                    setEpisodeForm({ ...episodeForm, episodeNumber: Number(e.target.value) || 1 })
                  }
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <span className="text-xs text-[#A39E93] block">Detected Duration</span>
                <div
                  data-testid="studio-detected-duration"
                  className="w-full min-h-[44px] px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-xs text-[#F5F3EE] flex items-center gap-2 tabular-nums"
                >
                  {audioProbe.status === 'probing' || videoProbe.status === 'probing' ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 text-[#E5A93C] animate-spin shrink-0" aria-hidden="true" />
                      <span className="text-[#A39E93]">Detecting…</span>
                    </>
                  ) : durationDetected && episodeForm.durationSec > 1 ? (
                    <>
                      <Clock className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
                      <span className="font-medium text-emerald-300">
                        {formatRealDuration(episodeForm.durationSec)}
                      </span>
                    </>
                  ) : (
                    <>
                      <Clock className="w-3.5 h-3.5 text-[#8A857B] shrink-0" aria-hidden="true" />
                      <span className="text-[#A39E93]">Auto-detected from file</span>
                    </>
                  )}
                </div>
                <p className="text-[11px] text-[#8A857B]">
                  Read automatically from your real audio/video file — no length limits or trimming.
                </p>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="studio-ep-price-coins"
                  className="text-xs text-[#A39E93] flex items-center gap-1.5"
                >
                  <span>{t('studio.priceCoinsLabel')}</span>
                  {Boolean(episodeForm.id) && profile?.role !== 'admin' && (
                    <Lock className="w-3 h-3 text-[#E5A93C]" aria-hidden="true" />
                  )}
                </label>
                <input
                  id="studio-ep-price-coins"
                  data-testid="studio-ep-price-input"
                  type="number"
                  min={0}
                  max={100000}
                  step={1}
                  disabled={Boolean(episodeForm.id) && profile?.role !== 'admin'}
                  value={episodeForm.priceCoins}
                  onChange={(e) => {
                    const parsed = Math.max(0, Math.min(100000, Math.floor(Number(e.target.value) || 0)));
                    setEpisodeForm({
                      ...episodeForm,
                      priceCoins: parsed,
                    });
                  }}
                  className="w-full h-11 px-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] tabular-nums disabled:opacity-60 disabled:cursor-not-allowed"
                />
                <p className="text-[11px] text-[#8A857B]">
                  {Boolean(episodeForm.id) && profile?.role !== 'admin'
                    ? t('studio.priceLockedHint')
                    : t('studio.priceSetOnceHint')}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs text-[#A39E93] block">{t('studio.epTitleEn')}</label>
                  {translatingTarget.episodeTitle === 'en' && (
                    <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      Translating…
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  required
                  maxLength={160}
                  value={episodeForm.title}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setEpisodeForm((prev) => (prev ? { ...prev, title: nextVal } : prev));
                    scheduleTranslation('episodeTitle', nextVal, 'en', (translated) => {
                      setEpisodeForm((prev) => (prev ? { ...prev, titleHi: translated } : prev));
                    });
                  }}
                  className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs text-[#A39E93] block">{t('studio.epTitleHi')}</label>
                  {translatingTarget.episodeTitle === 'hi' && (
                    <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      Translating…
                    </span>
                  )}
                </div>
                <input
                  type="text"
                  maxLength={160}
                  value={episodeForm.titleHi}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setEpisodeForm((prev) => (prev ? { ...prev, titleHi: nextVal } : prev));
                    scheduleTranslation('episodeTitle', nextVal, 'hi', (translated) => {
                      setEpisodeForm((prev) => (prev ? { ...prev, title: translated } : prev));
                    });
                  }}
                  className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs text-[#A39E93] block">{t('studio.epDescEn')}</label>
                  {translatingTarget.episodeDesc === 'en' && (
                    <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      Translating…
                    </span>
                  )}
                </div>
                <AutoResizeTextarea
                  minRows={2}
                  maxLength={600}
                  value={episodeForm.description}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setEpisodeForm((prev) => (prev ? { ...prev, description: nextVal } : prev));
                    scheduleTranslation('episodeDesc', nextVal, 'en', (translated) => {
                      setEpisodeForm((prev) => (prev ? { ...prev, descriptionHi: translated } : prev));
                    });
                  }}
                  className="w-full p-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs text-[#A39E93] block">{t('studio.epDescHi')}</label>
                  {translatingTarget.episodeDesc === 'hi' && (
                    <span className="text-[11px] text-[#E5A93C] inline-flex items-center gap-1">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                      Translating…
                    </span>
                  )}
                </div>
                <AutoResizeTextarea
                  minRows={2}
                  maxLength={600}
                  value={episodeForm.descriptionHi}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setEpisodeForm((prev) => (prev ? { ...prev, descriptionHi: nextVal } : prev));
                    scheduleTranslation('episodeDesc', nextVal, 'hi', (translated) => {
                      setEpisodeForm((prev) => (prev ? { ...prev, description: translated } : prev));
                    });
                  }}
                  className="w-full p-3 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                />
              </div>
            </div>

            {/* Backblaze B2 / S3 Direct Media Upload Slots */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 rounded-xl bg-[#0B0B0E] border border-white/[0.08] p-4">
              {/* AUDIO SLOT */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-medium text-[#F5F3EE]">Audio File</p>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <StorageUploadButton
                      storyId={selectedStory?.id ?? ''}
                      episodeId={episodeForm.id || undefined}
                      episodeNumber={episodeForm.episodeNumber}
                      category="audio"
                      purpose="episode"
                      stageOnly={Boolean(
                        episodeForm.id &&
                          !isPlaceholderMediaRef(episodeForm.audioRef) &&
                          !isMediaRefUnavailable(episodeForm.audioRef)
                      )}
                      compact
                      label={
                        episodeForm.id && !isPlaceholderMediaRef(episodeForm.audioRef)
                          ? 'Replace Audio'
                          : isMediaRefUnavailable(episodeForm.audioRef) && episodeForm.id
                            ? 'Replace Audio'
                            : 'Upload MP3/M4A'
                      }
                      testId="studio-upload-audio-storage-btn"
                      onUploaded={(res) => {
                        setAudioPathInput(res.objectPath);
                        const probedDur = res.durationSec && res.durationSec > 0 ? res.durationSec : undefined;
                        if (probedDur) setDurationDetected(true);
                        setEpisodeForm((prev) =>
                          prev
                            ? {
                                ...prev,
                                audioRef: res.mediaRef,
                                ...(probedDur ? { durationSec: probedDur } : {}),
                              }
                            : prev
                        );
                        setAudioProbe({
                          status: 'verified',
                          fileName: res.originalFileName || res.objectPath,
                          durationSec: probedDur,
                          message: res.staged
                            ? `Staged (${res.detectedFormat || 'audio'})${probedDur ? ` · ${formatRealDuration(probedDur)}` : ''} — click Save Episode to activate`
                            : `Uploaded & verified (${res.detectedFormat || 'audio'})${probedDur ? ` · ${formatRealDuration(probedDur)}` : ''}`,
                        });
                      }}
                    />
                  </div>
                </div>
                {episodeForm.id && isMediaRefUnavailable(episodeForm.audioRef) && (
                  <p className="text-[11px] leading-snug text-amber-300 inline-flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>
                      Media unavailable — upload a replacement file. Existing episode ID, unlocks, and progress are preserved until replaced.
                    </span>
                  </p>
                )}

                <div className="space-y-1.5">
                  <label htmlFor="studio-audio-path-input" className="text-[11px] text-[#A39E93] block">
                    Relative storage object path (auto-filled after upload)
                  </label>
                  <input
                    id="studio-audio-path-input"
                    data-testid="studio-audio-path-input"
                    type="text"
                    value={audioPathInput}
                    onChange={(e) => {
                      const val = e.target.value;
                      setAudioPathInput(val);
                      if (!val.trim()) {
                        audioProbeSeqRef.current += 1;
                        setAudioProbe({ status: 'idle' });
                      } else if (isValidRelativeStoragePath(val)) {
                        setEpisodeForm((prev) =>
                          prev
                            ? { ...prev, audioRef: { provider: 's3', id: val.trim(), type: 'audio' } }
                            : prev
                        );
                        setAudioProbe({
                          status: 'verified',
                          fileName: val.trim(),
                          message: `Storage object: ${val.trim()}`,
                        });
                      } else {
                        setAudioProbe({ status: 'idle' });
                      }
                    }}
                    placeholder="Dhruv-Tales/creator_12345678901/story_id/ep-1/audio/ep-1-v1.mp3"
                    className="w-full h-10 px-3 rounded-lg bg-[#141418] border border-white/15 text-xs text-[#F5F3EE] placeholder:text-[#66625B] focus:outline-none focus:border-[#E5A93C]"
                  />

                  {audioProbe.status === 'verified' && (
                    <p className="text-[11px] leading-snug text-emerald-300 inline-flex items-start gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{audioProbe.message}</span>
                    </p>
                  )}
                  {audioProbe.status === 'unverified' && (
                    <p className="text-[11px] leading-snug text-rose-300 inline-flex items-start gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{audioProbe.message}</span>
                    </p>
                  )}
                </div>

                <p className="text-[11px] text-[#8A857B] leading-relaxed">
                  Supported audio formats: {SUPPORTED_AUDIO_FORMAT_LABEL}
                </p>

                {!isPlaceholderMediaRef(episodeForm.audioRef) && (
                  <p className="text-[11px] text-[#A39E93] truncate">
                    Attached: {audioProbe.fileName || episodeForm.audioRef.id}
                    {audioProbe.durationSec && audioProbe.durationSec > 0 && (
                      <span className="ml-1.5 text-emerald-400 font-mono-tabular">
                        · {formatRealDuration(audioProbe.durationSec)}
                      </span>
                    )}
                  </p>
                )}

                {audioProbe.resolvedUrl && (
                  <audio
                    key={audioProbe.resolvedUrl}
                    src={audioProbe.resolvedUrl}
                    controls
                    controlsList="nodownload"
                    preload="metadata"
                    onLoadedMetadata={(e) => {
                      const a = e.currentTarget;
                      if (Number.isFinite(a.duration) && a.duration > 0) {
                        const realDur = Math.max(1, Math.min(86400, Math.round(a.duration)));
                        setDurationDetected(true);
                        setAudioProbe((prev) => ({
                          ...prev,
                          durationSec: realDur,
                        }));
                        setEpisodeForm((prev) => (prev ? { ...prev, durationSec: realDur } : prev));
                      }
                    }}
                    className="w-full h-9 rounded-lg"
                    aria-label="Audio file preview"
                  />
                )}
              </div>

              {/* VIDEO SLOT */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-medium text-[#F5F3EE]">
                    Video File (Optional — Audio ⇄ Video)
                  </p>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <StorageUploadButton
                      storyId={selectedStory?.id ?? ''}
                      episodeId={episodeForm.id || undefined}
                      episodeNumber={episodeForm.episodeNumber}
                      category="video"
                      purpose="episode"
                      stageOnly={Boolean(
                        episodeForm.id &&
                          episodeForm.videoMediaRef &&
                          !isPlaceholderMediaRef(episodeForm.videoMediaRef) &&
                          !isMediaRefUnavailable(episodeForm.videoMediaRef)
                      )}
                      compact
                      label={
                        episodeForm.videoMediaRef ? 'Replace Video' : 'Upload MP4/WebM'
                      }
                      testId="studio-upload-video-storage-btn"
                      onUploaded={(res) => {
                        setVideoPathInput(res.objectPath);
                        const probedDur = res.durationSec && res.durationSec > 0 ? res.durationSec : undefined;
                        if (probedDur) setDurationDetected(true);
                        setEpisodeForm((prev) =>
                          prev
                            ? {
                                ...prev,
                                videoMediaRef: res.mediaRef,
                                ...(probedDur && !audioProbe.durationSec ? { durationSec: probedDur } : {}),
                              }
                            : prev
                        );
                        setVideoProbe({
                          status: 'verified',
                          fileName: res.originalFileName || res.objectPath,
                          durationSec: probedDur,
                          message: res.staged
                            ? `Staged (${res.detectedFormat || 'video'})${probedDur ? ` · ${formatRealDuration(probedDur)}` : ''} — click Save Episode to activate`
                            : `Uploaded & verified (${res.detectedFormat || 'video'})${probedDur ? ` · ${formatRealDuration(probedDur)}` : ''}`,
                        });
                      }}
                    />
                  </div>
                </div>
                {episodeForm.videoMediaRef && isMediaRefUnavailable(episodeForm.videoMediaRef) && (
                  <p className="text-[11px] leading-snug text-amber-300 inline-flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                    <span>
                      Media unavailable — upload a replacement video. Existing reference is kept until upload succeeds.
                    </span>
                  </p>
                )}

                <div className="space-y-1.5">
                  <label htmlFor="studio-video-path-input" className="text-[11px] text-[#A39E93] block">
                    Relative storage object path (auto-filled after upload)
                  </label>
                  <input
                    id="studio-video-path-input"
                    data-testid="studio-video-path-input"
                    type="text"
                    value={videoPathInput}
                    onChange={(e) => {
                      const val = e.target.value;
                      setVideoPathInput(val);
                      if (!val.trim()) {
                        videoProbeSeqRef.current += 1;
                        setVideoProbe({ status: 'idle' });
                      } else if (isValidRelativeStoragePath(val)) {
                        setEpisodeForm((prev) =>
                          prev
                            ? {
                                ...prev,
                                videoMediaRef: { provider: 's3', id: val.trim(), type: 'video' },
                              }
                            : prev
                        );
                        setVideoProbe({
                          status: 'verified',
                          fileName: val.trim(),
                          message: `Storage object: ${val.trim()}`,
                        });
                      } else {
                        setVideoProbe({ status: 'idle' });
                      }
                    }}
                    placeholder="Dhruv-Tales/creator_12345678901/story_id/ep-1/video/ep-1-v1.mp4"
                    className="w-full h-10 px-3 rounded-lg bg-[#141418] border border-white/15 text-xs text-[#F5F3EE] placeholder:text-[#66625B] focus:outline-none focus:border-[#E5A93C]"
                  />

                  {videoProbe.status === 'verified' && (
                    <p className="text-[11px] leading-snug text-emerald-300 inline-flex items-start gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{videoProbe.message}</span>
                    </p>
                  )}
                  {videoProbe.status === 'unverified' && (
                    <p className="text-[11px] leading-snug text-rose-300 inline-flex items-start gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" aria-hidden="true" />
                      <span>{videoProbe.message}</span>
                    </p>
                  )}
                </div>

                <p
                  data-testid="studio-video-instruction"
                  className="text-[11px] text-[#8A857B] leading-relaxed"
                >
                  Supported video formats: {SUPPORTED_VIDEO_FORMAT_LABEL}. Plays in original size and full duration.
                </p>

                <div className="flex items-center justify-between gap-2">
                  <p
                    data-testid="studio-attached-video-ref"
                    className="text-[11px] text-[#A39E93] truncate"
                  >
                    {episodeForm.videoMediaRef
                      ? `Attached: ${videoProbe.fileName || episodeForm.videoMediaRef.id}`
                      : 'None attached'}
                    {videoDetectedDimensions && (
                      <span className="ml-1.5 text-emerald-400 font-mono-tabular">
                        · {formatVideoDimensions(videoDetectedDimensions.width, videoDetectedDimensions.height)}
                      </span>
                    )}
                  </p>
                  {episodeForm.videoMediaRef && (
                    <button
                      type="button"
                      onClick={() => {
                        videoProbeSeqRef.current += 1;
                        setEpisodeForm({ ...episodeForm, videoMediaRef: null });
                        setVideoPathInput('');
                        setVideoProbe({ status: 'idle' });
                        setVideoDetectedDimensions(null);
                        setStudioPreviewNaturalAspect(null);
                      }}
                      className="min-h-[32px] px-2.5 rounded-lg border border-white/10 text-[11px] text-[#A39E93] hover:text-rose-300 shrink-0"
                    >
                      {t('studio.clearVideoBtn')}
                    </button>
                  )}
                </div>
              </div>

              {/* Original-Format Studio Video Preview */}
              {episodeForm.videoMediaRef && (
                <div className="sm:col-span-2 pt-3 border-t border-white/[0.08] space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs font-medium text-[#F3C669]">
                      {t('studio.videoPreviewHeading')} ·{' '}
                      {videoDetectedDimensions
                        ? `${formatVideoDimensions(videoDetectedDimensions.width, videoDetectedDimensions.height)} (Original)`
                        : 'Original Size'}
                    </p>
                    <button
                      type="button"
                      onClick={handleOpenFullStudioPreview}
                      className="min-h-[36px] px-3 rounded-lg bg-[#1C1C22] border border-white/15 text-xs font-medium text-[#F5F3EE] hover:border-[#E5A93C]/50 inline-flex items-center gap-1.5"
                    >
                      <Film className="w-3.5 h-3.5 text-[#E5A93C]" aria-hidden="true" />
                      {t('studio.videoFullPreviewBtn')}
                    </button>
                  </div>
                  <PortraitVideoFrame
                    aspect={studioPreviewAspect}
                    naturalAspectRatio={studioPreviewNaturalAspect}
                    frameTestId="studio-portrait-video-preview"
                    maxHeightCss="300px"
                    maxWidthCss="460px"
                  >
                    {studioPreviewLoading ? (
                      <div className="w-full h-full flex items-center justify-center bg-black">
                        <Loader2 className="w-6 h-6 text-[#E5A93C] animate-spin" aria-hidden="true" />
                      </div>
                    ) : studioPreviewUrl ? (
                      <video
                        key={studioPreviewUrl}
                        src={studioPreviewUrl}
                        controls
                        controlsList="nodownload"
                        playsInline
                        preload="metadata"
                        onContextMenu={(e) => e.preventDefault()}
                        onLoadedMetadata={(e) => {
                          const v = e.currentTarget;
                          if (v.videoWidth > 0 && v.videoHeight > 0) {
                            setVideoDetectedDimensions({ width: v.videoWidth, height: v.videoHeight });
                            setStudioPreviewAspect(
                              detectVideoAspectFormat(v.videoWidth, v.videoHeight)
                            );
                            setStudioPreviewNaturalAspect(v.videoWidth / v.videoHeight);
                          }
                          if (Number.isFinite(v.duration) && v.duration > 0) {
                            const realDur = Math.max(1, Math.min(86400, Math.round(v.duration)));
                            setDurationDetected(true);
                            setVideoProbe((prev) => ({
                              ...prev,
                              durationSec: realDur,
                            }));
                            setEpisodeForm((prev) => (prev ? { ...prev, durationSec: realDur } : prev));
                          }
                        }}
                        className="w-full h-full object-contain bg-black"
                        aria-label={t('studio.videoPreviewHeading')}
                      />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center bg-black p-3 text-center text-[11px] text-[#A39E93]">
                        {t('video.errorTitle')}
                      </div>
                    )}
                  </PortraitVideoFrame>
                </div>
              )}
            </div>

            <label className="flex items-center gap-2.5 text-xs text-[#D6D2C9] cursor-pointer">
              <input
                type="checkbox"
                checked={episodeForm.isEnding}
                onChange={(e) => setEpisodeForm({ ...episodeForm, isEnding: e.target.checked })}
                className="w-4 h-4 accent-[#E5A93C]"
              />
              {t('studio.epIsEnding')}
            </label>

            {/* Interactive Choice Point Editor */}
            <div className="rounded-xl bg-[#0B0B0E] border border-white/[0.08] p-4 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <h3 className="text-sm font-semibold text-[#F5F3EE] flex items-center gap-2">
                  <GitBranch className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                  {t('studio.choiceEditorHeading')}
                </h3>
                <label className="flex items-center gap-2 text-xs text-[#D6D2C9] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={episodeForm.hasChoicePoint}
                    onChange={(e) =>
                      setEpisodeForm({ ...episodeForm, hasChoicePoint: e.target.checked })
                    }
                    className="w-4 h-4 accent-[#E5A93C]"
                  />
                  {t('studio.enableChoiceToggle')}
                </label>
              </div>

              {episodeForm.hasChoicePoint && (
                <div className="space-y-4 pt-2 border-t border-white/[0.08]">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <label className="text-xs text-[#A39E93] block">
                        {t('studio.choiceTriggerMode')}
                      </label>
                      <select
                        value={episodeForm.choiceTriggerAtEnd ? 'end' : 'timestamp'}
                        onChange={(e) =>
                          setEpisodeForm({
                            ...episodeForm,
                            choiceTriggerAtEnd: e.target.value === 'end',
                          })
                        }
                        className="w-full h-10 px-3 rounded-lg bg-[#141418] border border-white/10 text-xs text-[#F5F3EE]"
                      >
                        <option value="end">{t('studio.triggerAtEnd')}</option>
                        <option value="timestamp">{t('studio.triggerAtTimestamp')}</option>
                      </select>
                    </div>
                    {!episodeForm.choiceTriggerAtEnd && (
                      <div className="space-y-1">
                        <label className="text-xs text-[#A39E93] block">
                          {t('studio.triggerAtTimestamp')}
                        </label>
                        <input
                          type="number"
                          min={2}
                          max={episodeForm.durationSec}
                          value={episodeForm.choiceTriggerAtSec}
                          onChange={(e) =>
                            setEpisodeForm({
                              ...episodeForm,
                              choiceTriggerAtSec: Number(e.target.value) || 15,
                            })
                          }
                          className="w-full h-10 px-3 rounded-lg bg-[#141418] border border-white/10 text-xs text-[#F5F3EE] tabular-nums"
                        />
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <input
                        type="text"
                        placeholder={t('studio.choicePromptEn')}
                        value={episodeForm.choicePromptEn}
                        onChange={(e) => {
                          const val = e.target.value;
                          setEpisodeForm((prev) => (prev ? { ...prev, choicePromptEn: val } : prev));
                          scheduleTranslation('choicePrompt', val, 'en', (translated) => {
                            setEpisodeForm((prev) =>
                              prev ? { ...prev, choicePromptHi: translated } : prev
                            );
                          });
                        }}
                        className="w-full h-10 px-3 rounded-lg bg-[#141418] border border-white/10 text-xs text-[#F5F3EE]"
                      />
                      {translatingTarget.choicePrompt === 'en' && (
                        <span className="text-[10px] text-[#E5A93C]">Translating…</span>
                      )}
                    </div>
                    <div className="space-y-1">
                      <input
                        type="text"
                        placeholder={t('studio.choicePromptHi')}
                        value={episodeForm.choicePromptHi}
                        onChange={(e) => {
                          const val = e.target.value;
                          setEpisodeForm((prev) => (prev ? { ...prev, choicePromptHi: val } : prev));
                          scheduleTranslation('choicePrompt', val, 'hi', (translated) => {
                            setEpisodeForm((prev) =>
                              prev ? { ...prev, choicePromptEn: translated } : prev
                            );
                          });
                        }}
                        className="w-full h-10 px-3 rounded-lg bg-[#141418] border border-white/10 text-xs text-[#F5F3EE]"
                      />
                      {translatingTarget.choicePrompt === 'hi' && (
                        <span className="text-[10px] text-[#E5A93C]">अनुवाद हो रहा है…</span>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-medium text-[#A39E93]">
                        {t('studio.choiceOptionsHeading')}
                      </p>
                      {episodeForm.choiceOptions.length < 3 && (
                        <button
                          type="button"
                          onClick={() =>
                            setEpisodeForm({
                              ...episodeForm,
                              choiceOptions: [
                                ...episodeForm.choiceOptions,
                                {
                                  id: `opt-${Date.now()}`,
                                  labelEn: '',
                                  labelHi: '',
                                  nextEpisodeId: '',
                                },
                              ],
                            })
                          }
                          className="text-xs text-[#E5A93C] hover:text-[#F3C669] font-medium"
                        >
                          + {t('studio.addOptionBtn')}
                        </button>
                      )}
                    </div>

                    {episodeForm.choiceOptions.map((opt, idx) => (
                      <div
                        key={opt.id}
                        className="grid grid-cols-1 sm:grid-cols-3 gap-2 rounded-lg bg-[#141418] border border-white/[0.06] p-3"
                      >
                        <input
                          type="text"
                          placeholder={`${t('studio.optionLabelEn')} #${idx + 1}`}
                          value={opt.labelEn}
                          onChange={(e) => {
                            const val = e.target.value;
                            const optId = opt.id;
                            setEpisodeForm((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    choiceOptions: prev.choiceOptions.map((item) =>
                                      item.id === optId ? { ...item, labelEn: val } : item
                                    ),
                                  }
                                : prev
                            );
                            scheduleTranslation(`choiceOpt-${optId}`, val, 'en', (translated) => {
                              setEpisodeForm((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      choiceOptions: prev.choiceOptions.map((item) =>
                                        item.id === optId ? { ...item, labelHi: translated } : item
                                      ),
                                    }
                                  : prev
                              );
                            });
                          }}
                          className="h-9 px-2.5 rounded-lg bg-[#0B0B0E] border border-white/10 text-xs text-[#F5F3EE]"
                        />
                        <input
                          type="text"
                          placeholder={`${t('studio.optionLabelHi')} #${idx + 1}`}
                          value={opt.labelHi}
                          onChange={(e) => {
                            const val = e.target.value;
                            const optId = opt.id;
                            setEpisodeForm((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    choiceOptions: prev.choiceOptions.map((item) =>
                                      item.id === optId ? { ...item, labelHi: val } : item
                                    ),
                                  }
                                : prev
                            );
                            scheduleTranslation(`choiceOpt-${optId}`, val, 'hi', (translated) => {
                              setEpisodeForm((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      choiceOptions: prev.choiceOptions.map((item) =>
                                        item.id === optId ? { ...item, labelEn: translated } : item
                                      ),
                                    }
                                  : prev
                              );
                            });
                          }}
                          className="h-9 px-2.5 rounded-lg bg-[#0B0B0E] border border-white/10 text-xs text-[#F5F3EE]"
                        />
                        <div className="flex items-center gap-1.5">
                          <select
                            value={opt.nextEpisodeId}
                            onChange={(e) => {
                              const next = [...episodeForm.choiceOptions];
                              next[idx] = { ...opt, nextEpisodeId: e.target.value };
                              setEpisodeForm({ ...episodeForm, choiceOptions: next });
                            }}
                            className="flex-1 h-9 px-2 rounded-lg bg-[#0B0B0E] border border-white/10 text-xs text-[#F5F3EE]"
                          >
                            <option value="">{t('studio.optionTargetEp')}...</option>
                            {editEpisodes
                              .filter((candidate) => candidate.id !== episodeForm.id)
                              .map((candidate) => (
                                <option key={candidate.id} value={candidate.id}>
                                  Ep {candidate.episodeNumber}: {candidate.title}
                                </option>
                              ))}
                          </select>
                          {episodeForm.choiceOptions.length > 2 && (
                            <button
                              type="button"
                              aria-label="Remove option"
                              onClick={() =>
                                setEpisodeForm({
                                  ...episodeForm,
                                  choiceOptions: episodeForm.choiceOptions.filter((_, i) => i !== idx),
                                })
                              }
                              className="w-8 h-9 rounded-lg border border-white/10 text-[#A39E93] hover:text-rose-300 flex items-center justify-center shrink-0"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {episodeSaveConflict && (
              <div
                role="alert"
                data-testid="studio-stale-conflict-banner"
                className="rounded-xl bg-amber-500/12 border border-amber-400/40 px-4 py-3 text-xs text-amber-100 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="flex items-start gap-2 min-w-0 flex-1">
                  <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>{episodeSaveConflict}</span>
                </div>
                <button
                  type="button"
                  disabled={refreshingLatestEp}
                  onClick={() => void handleRefreshLatestEpisode()}
                  className="min-h-[34px] px-3 rounded-lg bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  {refreshingLatestEp ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  Refresh Latest
                </button>
              </div>
            )}

            {episodeModalError && !episodeSaveConflict && (
              <div
                role="alert"
                className="rounded-xl bg-rose-950/40 border border-rose-500/35 px-4 py-3 text-xs text-rose-200 flex items-start gap-2"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>{episodeModalError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setEpisodeModalOpen(false)}
                className="min-h-[44px] px-4 rounded-xl bg-[#1C1C22] text-xs font-medium text-[#F5F3EE]"
              >
                {t('common.cancel')}
              </button>
              <button
                type="submit"
                disabled={busy}
                className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] disabled:opacity-50"
              >
                {t('studio.saveEpisodeBtn')}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* DELETE STORY CONFIRMATION MODAL */}
      {deleteStoryTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t('studio.deleteStoryBtn')}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md rounded-2xl bg-[#141418] border border-white/15 p-6 space-y-4">
            <h2 className="font-display text-xl font-semibold text-[#F5F3EE]">
              {t('studio.deleteStoryBtn')}
            </h2>
            <p className="text-sm text-[#A39E93] leading-relaxed">
              {t('studio.deleteStoryConfirm')} &ldquo;{deleteStoryTarget.title}&rdquo;
            </p>
            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => setDeleteStoryTarget(null)}
                className="min-h-[40px] px-4 rounded-xl bg-[#1C1C22] text-xs font-medium text-[#F5F3EE]"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleDeleteStory()}
                className="min-h-[40px] px-4 rounded-xl bg-rose-600 text-white text-xs font-semibold hover:bg-rose-500 disabled:opacity-50"
              >
                {t('common.delete')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

