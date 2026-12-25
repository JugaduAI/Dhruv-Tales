import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Lock, MessageCircle, Send, Trash2, X } from 'lucide-react';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import {
  addEpisodeComment,
  deleteEpisodeComment,
  ENGAGEMENT_UPDATED_EVENT,
  getEpisodeEngagement,
  toggleEpisodeReaction,
  type EpisodeEngagementSnapshot,
} from '../services/engagement/episodeEngagementService';
import type { Episode } from '../types';
import {
  EPISODE_REACTIONS,
  MAX_COMMENT_LENGTH,
  type EpisodeReactionKind,
} from '../utils/retentionLogic';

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

  useEffect(() => {
    setSnapshot(getEpisodeEngagement(episode.id, currentUserId));
    const onUpdate = () => setSnapshot(getEpisodeEngagement(episode.id, currentUserId));
    window.addEventListener(ENGAGEMENT_UPDATED_EVENT, onUpdate);
    return () => window.removeEventListener(ENGAGEMENT_UPDATED_EVENT, onUpdate);
  }, [episode.id, currentUserId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleReact = (kind: EpisodeReactionKind) => {
    setErrorMsg(null);
    const res = toggleEpisodeReaction(episode.id, currentUserId, kind);
    if (res.requiresSignIn) {
      setAuthPromptVisible(true);
      return;
    }
    if (res.snapshot) {
      setSnapshot(res.snapshot);
    }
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
        aria-label={lang === 'hi' ? 'कमेंट और रिएक्शन' : 'Comments & Reactions'}
        data-testid="episode-engagement-sheet"
        onClick={(e) => e.stopPropagation()}
        className="w-full md:w-[400px] max-h-[82dvh] md:h-full md:max-h-full bg-[#121218] border-t md:border-t-0 md:border-l border-white/12 rounded-t-3xl md:rounded-none flex flex-col overflow-hidden shadow-2xl"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <p className="text-[11px] uppercase tracking-[0.14em] text-[#E5A93C] font-semibold inline-flex items-center gap-1.5">
              <MessageCircle className="w-3.5 h-3.5" aria-hidden="true" />
              {lang === 'hi' ? 'कमेंट और रिएक्शन' : 'Comments & Reactions'}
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

        {/* Reactions Bar */}
        <div className="px-5 py-3.5 border-b border-white/[0.06] space-y-2 shrink-0">
          <p className="text-[11px] text-[#A39E93] font-medium">
            {lang === 'hi' ? 'इस एपिसोड पर रिएक्ट करें' : 'React to this episode'}
          </p>
          <div className="grid grid-cols-4 gap-2">
            {EPISODE_REACTIONS.map((item) => {
              const count = snapshot.counts[item.kind] ?? 0;
              const active = snapshot.myReaction === item.kind;
              return (
                <button
                  key={item.kind}
                  type="button"
                  data-testid={`reaction-btn-${item.kind}`}
                  aria-pressed={active}
                  onClick={() => handleReact(item.kind)}
                  className={`min-h-[46px] px-2 py-1.5 rounded-xl border text-center flex flex-col items-center justify-center gap-0.5 transition-colors ${
                    active
                      ? 'bg-[#E5A93C]/20 border-[#E5A93C]/70 text-[#F3C669]'
                      : 'bg-[#181820] border-white/10 text-[#D6D2C9] hover:border-white/25'
                  }`}
                >
                  <span className="text-base leading-none">{item.emoji}</span>
                  <span className="text-[10px] font-medium tabular-nums">
                    {lang === 'hi' ? item.labelHi : item.labelEn}
                    {count > 0 ? ` · ${count}` : ''}
                  </span>
                </button>
              );
            })}
          </div>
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

        {/* Comments List */}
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
                      <span className="w-6 h-6 rounded-full bg-[#E5A93C]/20 text-[#F3C669] text-[10px] font-bold flex items-center justify-center shrink-0">
                        {cmt.authorInitials}
                      </span>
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
