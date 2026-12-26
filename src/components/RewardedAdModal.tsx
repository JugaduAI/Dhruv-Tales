import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Loader2, PlayCircle, ShieldCheck, Star, Tv, X } from 'lucide-react';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import {
  claimRewardedAdCompletion,
  getActiveRewardedAdAdapter,
} from '../services/ads/rewardedAdService';
import { sanitizeRewardedAdConfig } from '../utils/retentionLogic';

interface RewardedAdModalProps {
  onClose: () => void;
  onRewardClaimed?: (starsAwarded: number) => void;
}

export const RewardedAdModal: React.FC<RewardedAdModalProps> = ({
  onClose,
  onRewardClaimed,
}) => {
  const { lang } = useLanguage();
  const { authUser, siteSettings, refreshWallet, applyWalletUpdate } = useAppData();
  const adConfig = sanitizeRewardedAdConfig(siteSettings.branding.rewardedAdConfig);
  const adapter = getActiveRewardedAdAdapter();

  const [phase, setPhase] = useState<'playing' | 'claiming' | 'completed' | 'signin_required' | 'error'>('playing');
  const [remainingSec, setRemainingSec] = useState<number>(adConfig.adDurationSec);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [awardedStars, setAwardedStars] = useState<number>(0);

  const progressPct = Math.max(
    0,
    Math.min(100, ((adConfig.adDurationSec - remainingSec) / Math.max(1, adConfig.adDurationSec)) * 100)
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && phase !== 'claiming') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [phase, onClose]);

  useEffect(() => {
    if (phase !== 'playing') return;

    // If a custom SDK adapter is registered, run it instead of the built-in preview timer
    if (!adapter.usesBuiltInTimer && adapter.showAd) {
      let cancelled = false;
      void adapter.showAd(adConfig).then(async (session) => {
        if (cancelled) return;
        if (!session.completed) {
          onClose();
          return;
        }
        await finalizeReward();
      });
      return () => {
        cancelled = true;
      };
    }

    if (remainingSec <= 0) {
      void finalizeReward();
      return;
    }

    const timer = window.setTimeout(() => {
      setRemainingSec((prev) => Math.max(0, prev - 1));
    }, 1000);

    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, remainingSec]);

  const finalizeReward = async () => {
    if (!authUser) {
      setPhase('signin_required');
      return;
    }
    setPhase('claiming');
    setErrorText(null);
    try {
      const result = await claimRewardedAdCompletion(authUser, adConfig);
      if (result.ok) {
        const stars = result.starsAwarded ?? adConfig.rewardStars;
        if (result.wallet) {
          applyWalletUpdate(result.wallet, result.transaction);
        } else {
          await refreshWallet().catch((err) => {
            console.warn('[RewardedAdModal] Wallet refresh after reward failed:', err);
          });
        }
        setAwardedStars(stars);
        setPhase('completed');
        onRewardClaimed?.(stars);
      } else if (result.requiresSignIn) {
        setPhase('signin_required');
      } else {
        setErrorText(
          result.error ||
            (lang === 'hi'
              ? 'रिवॉर्ड अभी जोड़ा नहीं जा सका।'
              : 'Unable to credit reward right now.')
        );
        setPhase('error');
      }
    } catch (err) {
      setErrorText(
        err instanceof Error && err.message
          ? err.message
          : lang === 'hi'
            ? 'रिवॉर्ड अभी जोड़ा नहीं जा सका।'
            : 'Unable to credit reward right now.'
      );
      setPhase('error');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={lang === 'hi' ? 'विज्ञापन देखें और स्टार्स कमाएँ' : 'Watch Ad & Earn Stars'}
      data-testid="rewarded-ad-modal"
      className="fixed inset-0 z-[70] bg-black/85 backdrop-blur-md flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md rounded-2xl bg-[#121218] border border-emerald-400/35 overflow-hidden shadow-2xl">
        {/* Top bar */}
        <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between gap-3 bg-[#0D0D12]">
          <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
            <Tv className="w-4 h-4" aria-hidden="true" />
            <span>{lang === 'hi' ? 'रिवॉर्डेड प्रीव्यू विज्ञापन' : 'Rewarded Ad Preview'}</span>
          </div>
          <button
            type="button"
            data-testid="rewarded-ad-close-btn"
            disabled={phase === 'claiming'}
            onClick={onClose}
            aria-label={lang === 'hi' ? 'विज्ञापन बंद करें' : 'Close ad'}
            className="min-w-[36px] min-h-[36px] rounded-full bg-white/5 hover:bg-white/10 text-[#D6D2C9] flex items-center justify-center transition-colors disabled:opacity-50"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 text-center space-y-5">
          {phase === 'playing' && (
            <>
              <div className="relative rounded-2xl bg-gradient-to-br from-[#17211F] via-[#121319] to-[#1B1712] border border-white/10 px-6 py-10 space-y-3 overflow-hidden">
                <div
                  aria-hidden="true"
                  className="absolute inset-0 bg-[radial-gradient(circle_at_30%_20%,rgba(52,211,153,0.18),transparent_55%),radial-gradient(circle_at_80%_80%,rgba(229,169,60,0.16),transparent_60%)]"
                />
                <div className="relative z-10 w-14 h-14 rounded-full bg-emerald-500/20 border border-emerald-400/45 flex items-center justify-center mx-auto text-emerald-300">
                  <PlayCircle className="w-7 h-7" aria-hidden="true" />
                </div>
                <div className="relative z-10 space-y-1">
                  <p className="text-xs uppercase tracking-[0.16em] text-emerald-300/90 font-semibold">
                    {adapter.displayName}
                  </p>
                  <h3 className="font-display text-xl font-semibold text-[#F5F3EE]">
                    {lang === 'hi'
                      ? `+${adConfig.rewardStars} स्टार्स अनलॉक हो रहे हैं`
                      : `Earning +${adConfig.rewardStars} Stars`}
                  </h3>
                  <p className="text-xs text-[#A39E93] tabular-nums" data-testid="rewarded-ad-countdown">
                    {lang === 'hi'
                      ? `कृपया ${remainingSec} सेकंड प्रतीक्षा करें — पूरा देखने पर ही स्टार्स मिलेंगे।`
                      : `Stay for ${remainingSec}s — Stars are credited only after completion.`}
                  </p>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="h-2 w-full rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-emerald-400 to-[#E5A93C] transition-[width] duration-700 ease-linear"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <div className="flex items-center justify-between text-[11px] font-mono-tabular text-[#A39E93]">
                  <span>{Math.round(progressPct)}%</span>
                  <span>{remainingSec}s left</span>
                </div>
              </div>

              <button
                type="button"
                onClick={onClose}
                className="min-h-[40px] px-4 rounded-xl border border-white/15 text-xs font-medium text-[#A39E93] hover:text-[#F5F3EE] transition-colors"
              >
                {lang === 'hi' ? 'रद्द करें (कोई स्टार नहीं)' : 'Cancel (No Stars Awarded)'}
              </button>
            </>
          )}

          {phase === 'claiming' && (
            <div className="py-8 space-y-3">
              <Loader2 className="w-8 h-8 text-emerald-300 animate-spin mx-auto" aria-hidden="true" />
              <p className="text-sm font-medium text-[#F5F3EE]">
                {lang === 'hi' ? 'आपके वॉलेट में स्टार्स जोड़े जा रहे हैं...' : 'Crediting Stars to your wallet...'}
              </p>
            </div>
          )}

          {phase === 'completed' && (
            <div className="py-4 space-y-4" data-testid="rewarded-ad-success">
              <div className="w-14 h-14 rounded-full bg-emerald-500/20 border border-emerald-400/50 flex items-center justify-center mx-auto text-emerald-300">
                <CheckCircle2 className="w-8 h-8" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <h3 className="font-display text-2xl font-semibold text-[#F5F3EE]">
                  +{awardedStars} {lang === 'hi' ? 'स्टार्स मिले!' : 'Stars Earned!'}
                </h3>
                <p className="text-xs text-[#A39E93]">
                  {lang === 'hi'
                    ? 'ये स्टार्स आपके वॉलेट में सुरक्षित रूप से जोड़ दिए गए हैं।'
                    : 'Your reward has been safely credited to your immutable Star ledger.'}
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                className="w-full min-h-[44px] rounded-xl bg-emerald-500 hover:bg-emerald-400 text-[#07120E] text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors"
              >
                <Star className="w-4 h-4 fill-current" aria-hidden="true" />
                {lang === 'hi' ? 'जारी रखें' : 'Continue'}
              </button>
            </div>
          )}

          {phase === 'signin_required' && (
            <div className="py-4 space-y-4" data-testid="rewarded-ad-signin-prompt">
              <div className="w-14 h-14 rounded-full bg-[#E5A93C]/20 border border-[#E5A93C]/45 flex items-center justify-center mx-auto text-[#F3C669]">
                <ShieldCheck className="w-7 h-7" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <h3 className="font-display text-xl font-semibold text-[#F5F3EE]">
                  {lang === 'hi' ? 'स्टार्स सेव करने के लिए साइन इन करें' : 'Sign In to Claim Your Stars'}
                </h3>
                <p className="text-xs text-[#A39E93]">
                  {lang === 'hi'
                    ? `विज्ञापन पूरा हुआ! +${adConfig.rewardStars} स्टार्स अपने वॉलेट में पाने के लिए साइन इन करें।`
                    : `Preview complete! Sign in to receive +${adConfig.rewardStars} Stars in your real wallet.`}
                </p>
              </div>
              <div className="flex flex-col gap-2">
                <Link
                  to="/profile"
                  onClick={onClose}
                  className="w-full min-h-[44px] rounded-xl bg-[#E5A93C] hover:bg-[#F3C669] text-[#0B0B0E] text-sm font-semibold inline-flex items-center justify-center transition-colors"
                >
                  {lang === 'hi' ? 'साइन इन करें' : 'Sign In'}
                </Link>
                <button
                  type="button"
                  onClick={onClose}
                  className="w-full min-h-[40px] rounded-xl border border-white/15 text-xs text-[#A39E93] hover:text-[#F5F3EE]"
                >
                  {lang === 'hi' ? 'बंद करें' : 'Close'}
                </button>
              </div>
            </div>
          )}

          {phase === 'error' && (
            <div className="py-4 space-y-4">
              <p className="text-sm text-rose-300 bg-rose-950/50 border border-rose-500/30 rounded-xl p-3">
                {errorText}
              </p>
              <button
                type="button"
                onClick={onClose}
                className="w-full min-h-[44px] rounded-xl bg-[#1C1C22] border border-white/15 text-sm font-semibold text-[#F5F3EE]"
              >
                {lang === 'hi' ? 'बंद करें' : 'Close'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
