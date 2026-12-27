import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Lock, MessageCircle, Plus, Send, Trash2, X } from 'lucide-react';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import {
  addEpisodeComment,
  deleteEpisodeComment,
  ENGAGEMENT_UPDATED_EVENT,
  getEpisodeEngagement,
  setEpisodeEmojiReaction,
  subscribeEpisodeEngagementRealtime,
  type EpisodeEngagementSnapshot,
} from '../services/engagement/episodeEngagementService';
import type { Episode } from '../types';
import {
  DEFAULT_LIKE_EMOJI,
  EPISODE_REACTIONS,
  EXTENDED_REACTION_EMOJIS,
  extractFirstReactionEmoji,
  isLikelyTouchDevice,
  MAX_COMMENT_LENGTH,
} from '../utils/retentionLogic';
import {
  LIKE_3D_DURATION_MS,
  LikeHeart3DBurst,
  preloadLike3DLayers,
} from './LikeHeart3DBurst';
import { UserAvatar } from './UserAvatar';

interface EpisodeEngagementSheetProps {
  episode: Episode;
  onClose: () => void;
}

export const EpisodeEngagementSheet: React.FC<EpisodeEngagementSheetProps> = ({
  episode,
  onClose,
}) => {
  const { lang } = useLanguage();
  const { authUser, profile } = useAppData();
  const currentUserId = authUser?.id ?? null;

  const [snapshot, setSnapshot] = useState<EpisodeEngagementSnapshot>(() =>
    getEpisodeEngagement(episode.id, currentUserId)
  );
  const [commentText, setCommentText] = useState('');
  const [authPromptVisible, setAuthPromptVisible] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [moreEmojisOpen, setMoreEmojisOpen] = useState(false);
  const [customEmojiText, setCustomEmojiText] = useState('');
  const [customEmojiHint, setCustomEmojiHint] = useState<string | null>(null);
  const [loveBurstKey, setLoveBurstKey] = useState<number | null>(null);
  const customEmojiInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (moreEmojisOpen && isLikelyTouchDevice()) {
      const id = window.setTimeout(() => customEmojiInputRef.current?.focus(), 20);
      return () => window.clearTimeout(id);
    }
    if (!moreEmojisOpen) {
      setCustomEmojiText('');
      setCustomEmojiHint(null);
    }
  }, [moreEmojisOpen]);

  useEffect(() => {
    preloadLike3DLayers();
  }, []);

  useEffect(() => {
    if (!loveBurstKey) return;
    const timer = window.setTimeout(() => setLoveBurstKey(null), LIKE_3D_DURATION_MS + 60);
    return () => window.clearTimeout(timer);
  }, [loveBurstKey]);

  // Real-time subscription so every user sees each other's comments & reactions live
  useEffect(() => {
    setSnapshot(getEpisodeEngagement(episode.id, currentUserId));
    const onLocalUpdate = () => setSnapshot(getEpisodeEngagement(episode.id, currentUserId));
    window.addEventListener(ENGAGEMENT_UPDATED_EVENT, onLocalUpdate);
    const unsubscribeRealtime = subscribeEpisodeEngagementRealtime(
      episode.id,
      currentUserId,
      (next) => setSnapshot(next)
    );
    return () => {
      window.removeEventListener(ENGAGEMENT_UPDATED_EVENT, onLocalUpdate);
      unsubscribeRealtime();
    };
  }, [episode.id, currentUserId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleReactEmoji = (emoji: string) => {
    setErrorMsg(null);
    const res = setEpisodeEmojiReaction(episode.id, currentUserId, emoji);
    if (res.requiresSignIn) {
      setAuthPromptVisible(true);
      return;
    }
    if (res.snapshot) {
      setSnapshot(res.snapshot);
    }
    if (emoji === DEFAULT_LIKE_EMOJI && res.activeEmoji === DEFAULT_LIKE_EMOJI) {
      setLoveBurstKey(Date.now());
    }
  };

  const handleCustomEmojiChange = (value: string) => {
    setCustomEmojiText(value);
    setCustomEmojiHint(null);
    const picked = extractFirstReactionEmoji(value);
    if (picked) {
      handleReactEmoji(picked);
      setCustomEmojiText('');
      setCustomEmojiHint(null);
      setMoreEmojisOpen(false);
    }
  };

  const handleCustomEmojiSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const picked = extractFirstReactionEmoji(customEmojiText);
    if (!picked) {
      setCustomEmojiHint(
        lang === 'hi'
          ? 'कृपया अपने कीबोर्ड से कोई एक इमोजी चुनें।'
          : 'Please pick an emoji from your keyboard.'
      );
      return;
    }
    handleReactEmoji(picked);
    setCustomEmojiText('');
    setCustomEmojiHint(null);
    setMoreEmojisOpen(false);
  };

  const handleSubmitComment = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (!currentUserId) {
      setAuthPromptVisible(true);
      return;
    }
    const res = addEpisodeComment({
      episodeId: episode.id,
      userId: currentUserId,
      authorName: profile?.displayName || authUser?.email?.split('@')[0] || 'Listener',
      authorInitials: profile?.avatarInitials || 'DT',
      authorAvatarUrl: profile?.avatarUrl ?? null,
      text: commentText,
    });
    if (res.requiresSignIn) {
      setAuthPromptVisible(true);
      return;
    }
    if (!res.ok) {
      if (res.errorKey === 'too_short' || res.errorKey === 'empty') {
        setErrorMsg(lang === 'hi' ? 'कम से कम 2 अक्षर लिखें।' : 'Write at least 2 characters.');
      } else {
        setErrorMsg(
          lang === 'hi'
            ? `कमेंट अधिकतम ${MAX_COMMENT_LENGTH} अक्षरों का हो सकता है।`
            : `Comments must be ${MAX_COMMENT_LENGTH} characters or less.`
        );
      }
      return;
    }
    setCommentText('');
    if (res.snapshot) {
      setSnapshot(res.snapshot);
    }
  };

  const handleDelete = (commentId: string) => {
    const next = deleteEpisodeComment(episode.id, commentId, currentUserId, profile?.role === 'admin');
    setSnapshot(next);
  };

  // Extra custom emojis that users reacted with outside the 4 defaults
  const extraActiveEmojis = useMemo(() => {
    const defaults = new Set(EPISODE_REACTIONS.map((r) => r.emoji));
    return Object.entries(snapshot.emojiCounts)
      .filter(([emoji, count]) => !defaults.has(emoji) && count > 0)
      .sort((a, b) => b[1] - a[1]);
  }, [snapshot.emojiCounts]);

  const epTitle = lang === 'hi' ? episode.titleHi : episode.title;

  return (
    <div
      data-testid="engagement-sheet-backdrop"
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-end md:items-center md:justify-end"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={lang === 'hi' ? 'लाइव चर्चा और रिएक्शन' : 'Live Discussion & Reactions'}
        data-testid="episode-engagement-sheet"
        onClick={(e) => e.stopPropagation()}
        className="w-full md:w-[400px] max-h-[82dvh] md:h-full md:max-h-full bg-[#121218] border-t md:border-t-0 md:border-l border-white/12 rounded-t-3xl md:rounded-none flex flex-col overflow-hidden shadow-2xl"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <p className="text-[11px] uppercase tracking-[0.14em] text-[#E5A93C] font-semibold inline-flex items-center gap-1.5">
              <MessageCircle className="w-3.5 h-3.5" aria-hidden="true" />
              {lang === 'hi' ? 'लाइव चर्चा और रिएक्शन' : 'Live Discussion & Reactions'}
            </p>
            <h3 className="font-display text-base font-semibold text-[#F5F3EE] truncate">
              Ep {episode.episodeNumber} · {epTitle}
            </h3>
          </div>
          <button
            type="button"
            data-testid="engagement-close-btn"
            onClick={onClose}
            aria-label={lang === 'hi' ? 'बंद करें' : 'Close comments'}
            className="min-w-[40px] min-h-[40px] rounded-full bg-white/5 hover:bg-white/10 text-[#F5F3EE] flex items-center justify-center transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Merged Like + 4 Default Reactions + ⌄ More Emojis */}
        <div className="px-5 py-3.5 border-b border-white/[0.06] space-y-2.5 shrink-0">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] text-[#A39E93] font-medium">
              {lang === 'hi' ? 'इस एपिसोड पर रिएक्ट करें' : 'React to this episode'}
            </p>
            {snapshot.totalReactions > 0 && (
              <span className="text-[11px] text-[#E5A93C] font-semibold tabular-nums">
                {snapshot.totalReactions} {lang === 'hi' ? 'रिएक्शन' : snapshot.totalReactions === 1 ? 'reaction' : 'reactions'}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {EPISODE_REACTIONS.map((item) => {
              const count = snapshot.emojiCounts[item.emoji] ?? 0;
              const active = snapshot.myEmoji === item.emoji;
              return (
                <button
                  key={item.kind}
                  type="button"
                  data-testid={`reaction-btn-${item.kind}`}
                  aria-pressed={active}
                  onClick={() => handleReactEmoji(item.emoji)}
                  className={`relative overflow-visible flex-1 min-h-[46px] px-1.5 py-1.5 rounded-xl border text-center flex flex-col items-center justify-center gap-0.5 transition-colors ${
                    active
                      ? 'bg-[#E5A93C]/20 border-[#E5A93C]/70 text-[#F3C669]'
                      : 'bg-[#181820] border-white/10 text-[#D6D2C9] hover:border-white/25'
                  }`}
                >
                  {item.emoji === DEFAULT_LIKE_EMOJI && loveBurstKey && (
                    <LikeHeart3DBurst burstKey={loveBurstKey} size={150} centered />
                  )}
                  <span
                    className={`text-base leading-none ${
                      item.emoji === DEFAULT_LIKE_EMOJI && loveBurstKey ? 'dt-like-btn-pop' : ''
                    }`}
                  >
                    {item.emoji}
                  </span>
                  <span className="text-[10px] font-medium tabular-nums">
                    {lang === 'hi' ? item.labelHi : item.labelEn}
                    {count > 0 ? ` · ${count}` : ''}
                  </span>
                </button>
              );
            })}

            {/* Gold + button to pick ANY emoji directly from device keyboard */}
            <button
              type="button"
              data-testid="sheet-more-emojis-btn"
              aria-expanded={moreEmojisOpen}
              aria-label={lang === 'hi' ? 'कीबोर्ड से इमोजी चुनें' : 'Add emoji from keyboard'}
              title={lang === 'hi' ? 'कीबोर्ड से इमोजी चुनें' : 'Add emoji from keyboard'}
              onClick={() => setMoreEmojisOpen((prev) => !prev)}
              className={`w-[42px] h-[42px] rounded-full border-2 flex items-center justify-center transition-colors shrink-0 ${
                moreEmojisOpen
                  ? 'bg-[#E5A93C]/30 border-[#F3C669] text-[#F3C669]'
                  : 'bg-[#3C3019]/80 border-[#E5A93C] text-[#F3C669] hover:bg-[#E5A93C]/25'
              }`}
            >
              <Plus
                className={`w-4 h-4 stroke-[2.5] transition-transform ${moreEmojisOpen ? 'rotate-45' : ''}`}
                aria-hidden="true"
              />
            </button>
          </div>

          {/* Active custom emoji counts */}
          {extraActiveEmojis.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {extraActiveEmojis.map(([emoji, count]) => {
                const active = snapshot.myEmoji === emoji;
                return (
                  <button
                    key={emoji}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleReactEmoji(emoji)}
                    className={`px-2 py-1 rounded-lg border text-[11px] inline-flex items-center gap-1 tabular-nums transition-colors ${
                      active
                        ? 'bg-[#E5A93C]/20 border-[#E5A93C]/70 text-[#F3C669]'
                        : 'bg-[#181820] border-white/10 text-[#D6D2C9] hover:border-white/25'
                    }`}
                  >
                    <span>{emoji}</span>
                    <span>{count}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Cross-device Emoji Picker: native keyboard on touch, clean universal emoji grid on desktop */}
          {moreEmojisOpen && (
            <div
              data-testid="sheet-emoji-picker-panel"
              className="rounded-xl bg-[#0B0B0E] border border-[#E5A93C]/35 p-2.5 space-y-2.5"
            >
              {isLikelyTouchDevice() ? (
                <form
                  data-testid="sheet-emoji-keyboard-form"
                  onSubmit={handleCustomEmojiSubmit}
                  className="space-y-1.5"
                >
                  <div className="flex items-center gap-2">
                    <input
                      ref={customEmojiInputRef}
                      type="text"
                      data-testid="sheet-emoji-keyboard-input"
                      value={customEmojiText}
                      onChange={(e) => handleCustomEmojiChange(e.target.value)}
                      enterKeyHint="send"
                      autoComplete="off"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-label={lang === 'hi' ? 'कीबोर्ड से इमोजी चुनें' : 'Pick emoji from keyboard'}
                      placeholder={
                        lang === 'hi'
                          ? 'कीबोर्ड से इमोजी चुनें…'
                          : 'Select emoji from keyboard…'
                      }
                      className="flex-1 h-9 px-3 rounded-lg bg-[#181820] border border-white/10 text-sm text-[#F5F3EE] placeholder:text-[#8A857B] focus:outline-none focus:border-[#E5A93C]"
                    />
                    <button
                      type="submit"
                      className="h-9 px-3 rounded-lg bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] transition-colors shrink-0"
                    >
                      {lang === 'hi' ? 'लगाएँ' : 'React'}
                    </button>
                  </div>
                  {customEmojiHint && (
                    <p className="text-[10px] text-amber-300">{customEmojiHint}</p>
                  )}
                </form>
              ) : (
                <div
                  data-testid="sheet-desktop-emoji-grid"
                  className="grid grid-cols-6 gap-1.5"
                >
                  {EXTENDED_REACTION_EMOJIS.map((emoji) => {
                    const active = snapshot.myEmoji === emoji;
                    return (
                      <button
                        key={emoji}
                        type="button"
                        data-testid={`sheet-desktop-emoji-${emoji}`}
                        onClick={() => {
                          handleReactEmoji(emoji);
                          setMoreEmojisOpen(false);
                        }}
                        className={`h-9 rounded-lg flex items-center justify-center text-[20px] leading-none transition-transform hover:scale-110 active:scale-95 ${
                          active
                            ? 'bg-[#E5A93C]/25 ring-1 ring-[#E5A93C]'
                            : 'bg-[#181820] hover:bg-white/10'
                        }`}
                      >
                        <span className="leading-none flex items-center justify-center select-none">
                          {emoji}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Sign-in gate banner triggered when a guest tries to react or comment */}
        {!currentUserId && authPromptVisible && (
          <div
            data-testid="engagement-signin-required"
            role="status"
            className="mx-5 mt-3 rounded-xl bg-[#E5A93C]/12 border border-[#E5A93C]/40 px-4 py-3 flex items-center justify-between gap-3 shrink-0"
          >
            <div className="flex items-start gap-2 text-xs text-[#F3C669]">
              <Lock className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                {lang === 'hi'
                  ? 'रिएक्ट या कमेंट करने के लिए साइन इन आवश्यक है।'
                  : 'Please sign in to react or post a comment.'}
              </span>
            </div>
            <Link
              to="/profile"
              onClick={onClose}
              className="min-h-[36px] px-3 rounded-lg bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold inline-flex items-center whitespace-nowrap shrink-0 hover:bg-[#F3C669]"
            >
              {lang === 'hi' ? 'साइन इन' : 'Sign In'}
            </Link>
          </div>
        )}

        {/* Live Comments List */}
        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3">
          {snapshot.comments.length === 0 ? (
            <div className="py-10 text-center space-y-1.5">
              <p className="text-sm text-[#D6D2C9]">
                {lang === 'hi' ? 'अभी कोई कमेंट नहीं है' : 'No comments yet'}
              </p>
              <p className="text-xs text-[#8A857B]">
                {lang === 'hi'
                  ? 'इस एपिसोड के बारे में अपने विचार साझा करने वाले पहले बनें।'
                  : 'Be the first to share your thoughts on this episode.'}
              </p>
            </div>
          ) : (
            snapshot.comments.map((cmt) => {
              const canDelete = currentUserId && (cmt.userId === currentUserId || profile?.role === 'admin');
              return (
                <div
                  key={cmt.id}
                  data-testid="episode-comment-item"
                  className="rounded-xl bg-[#181820] border border-white/[0.06] p-3.5 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <UserAvatar
                        src={cmt.authorAvatarUrl}
                        initials={cmt.authorInitials}
                        alt={cmt.authorName}
                        sizeClassName="w-7 h-7"
                        textClassName="text-[10px]"
                      />
                      <span className="text-xs font-semibold text-[#F5F3EE] truncate">
                        {cmt.authorName}
                      </span>
                      <span className="text-[10px] text-[#7E796F] shrink-0">
                        {new Date(cmt.createdAt).toLocaleDateString()}
                      </span>
                    </div>
                    {canDelete && (
                      <button
                        type="button"
                        onClick={() => handleDelete(cmt.id)}
                        aria-label="Delete comment"
                        className="text-[#8A857B] hover:text-rose-400 p-1 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-[#D6D2C9] leading-relaxed whitespace-pre-line">
                    {cmt.text}
                  </p>
                </div>
              );
            })
          )}
        </div>

        {/* Composer */}
        <form
          onSubmit={handleSubmitComment}
          className="px-4 py-3 border-t border-white/[0.08] bg-[#0D0D12] space-y-2 safe-bottom shrink-0"
        >
          {errorMsg && <p className="text-[11px] text-rose-300">{errorMsg}</p>}
          <div className="flex items-center gap-2">
            {currentUserId && (
              <UserAvatar
                src={profile?.avatarUrl}
                initials={profile?.avatarInitials || 'DT'}
                alt="Your avatar"
                sizeClassName="w-8 h-8"
                textClassName="text-[10px]"
              />
            )}
            <input
              type="text"
              data-testid="engagement-comment-input"
              maxLength={MAX_COMMENT_LENGTH}
              value={commentText}
              onFocus={() => {
                if (!currentUserId) setAuthPromptVisible(true);
              }}
              onChange={(e) => setCommentText(e.target.value)}
              placeholder={
                currentUserId
                  ? lang === 'hi'
                    ? 'अपना कमेंट लिखें...'
                    : 'Add a comment...'
                  : lang === 'hi'
                    ? 'कमेंट करने के लिए साइन इन करें...'
                    : 'Sign in to add a comment...'
              }
              className="flex-1 h-11 px-3.5 rounded-xl bg-[#181820] border border-white/10 text-xs text-[#F5F3EE] placeholder:text-[#8A857B] focus:outline-none focus:border-[#E5A93C]"
            />
            <button
              type="submit"
              data-testid="engagement-comment-submit"
              aria-label={lang === 'hi' ? 'कमेंट भेजें' : 'Post comment'}
              className="min-w-[44px] h-11 rounded-xl bg-[#E5A93C] hover:bg-[#F3C669] text-[#0B0B0E] flex items-center justify-center transition-colors shrink-0"
            >
              <Send className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
