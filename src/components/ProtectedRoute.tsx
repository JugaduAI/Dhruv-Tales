import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft,
  Lock,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  UserCheck,
  WifiOff,
} from 'lucide-react';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import { useOnlineStatus } from '../hooks/usePWAInstall';
import { hasRouteAccess } from '../services/studio/studioAnalytics';
import {
  canAccessAdminPanel,
  canAccessCreatorStudio,
  getRoleLabel,
  resolveUserRoleTier,
} from '../utils/roleHierarchy';
import type { UserRole } from '../types';

interface ProtectedRouteProps {
  allowedRoles: UserRole[];
  children: React.ReactNode;
}

export const ProtectedRoute: React.FC<ProtectedRouteProps> = ({ allowedRoles, children }) => {
  const { authUser, profile, authReady, profileSyncError, siteSettings, refreshProfileAndRequest } =
    useAppData();
  const { lang, t } = useLanguage();
  const isOnline = useOnlineStatus();
  const [retrying, setRetrying] = useState(false);

  // Compute offline state early so a signed-in user never flashes "Guest (Signed Out)" while profile hydrates
  const isOfflineBlock =
    !isOnline ||
    (Boolean(profileSyncError) &&
      /failed to fetch|network|offline|load failed/i.test(profileSyncError ?? ''));

  if (!authReady || (authUser && !profile && !isOfflineBlock)) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="min-h-[55vh] flex items-center justify-center px-4"
      >
        <div className="w-7 h-7 rounded-full border-2 border-[#E5A93C]/25 border-t-[#E5A93C] animate-spin" />
        <span className="sr-only">Loading</span>
      </div>
    );
  }

  const baseCheck = hasRouteAccess(profile, allowedRoles);
  const isStudioRoute = allowedRoles.includes('creator');
  const isAdminOnlyRoute = allowedRoles.length === 1 && allowedRoles[0] === 'admin';
  const roleTierAllowed = !profile
    ? false
    : isStudioRoute
      ? canAccessCreatorStudio(profile, siteSettings.branding.roleDirectory)
      : isAdminOnlyRoute
        ? canAccessAdminPanel(profile, siteSettings.branding.roleDirectory)
        : baseCheck.allowed;
  const check =
    baseCheck.allowed && roleTierAllowed
      ? baseCheck
      : {
          allowed: false as const,
          reason:
            !profile
              ? ('unauthenticated' as const)
              : profile.banned || profile.isDisabled
                ? ('disabled' as const)
                : ('role' as const),
        };
  if (check.allowed && authUser && authUser.id === profile?.uid && !profileSyncError) {
    return <React.Fragment key={authUser.id}>{children}</React.Fragment>;
  }

  // If the user is offline (or lost connection during profile sync), show an honest Offline state
  // instead of a false "Access Restricted" role error.

  if (isOfflineBlock || profileSyncError || (authUser && profile && authUser.id !== profile.uid)) {
    const handleRetry = async () => {
      setRetrying(true);
      try {
        await refreshProfileAndRequest();
      } finally {
        setRetrying(false);
      }
    };

    return (
      <div
        data-testid="offline-route-screen"
        className="max-w-2xl mx-auto px-4 sm:px-6 py-12 sm:py-16"
      >
        <div className="rounded-2xl bg-[#141418] border border-[#E5A93C]/25 p-6 sm:p-10 space-y-6">
          <div className="flex items-start gap-4">
            <div className="w-12 h-12 rounded-xl bg-[#1C1C22] border border-[#E5A93C]/35 text-[#F3C669] flex items-center justify-center shrink-0">
              <WifiOff className="w-6 h-6" aria-hidden="true" />
            </div>
            <div className="space-y-1.5">
              <h1 className="font-display text-2xl sm:text-3xl font-semibold text-[#F5F3EE]">
                {isOfflineBlock ? (lang === 'hi' ? 'आप अभी ऑफ़लाइन हैं' : "You're Currently Offline")
                  : (lang === 'hi' ? 'खाते की पुष्टि नहीं हुई' : 'Account verification pending')}
              </h1>
              <p className="text-sm text-[#A39E93] leading-relaxed">
                {lang === 'hi'
                  ? 'आपकी भूमिका की पुष्टि नहीं हुई। कनेक्शन जाँचकर दोबारा कोशिश करें।'
                  : 'We could not verify your account access. Check your connection and retry.'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              disabled={retrying}
              onClick={() => void handleRetry()}
              className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-sm font-semibold hover:bg-[#F3C669] disabled:opacity-60 transition-colors inline-flex items-center gap-2 whitespace-nowrap"
            >
              <RefreshCw
                className={`w-4 h-4 ${retrying ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {lang === 'hi' ? 'फिर से प्रयास करें' : 'Retry Connection'}
            </button>

            <Link
              to="/"
              className="min-h-[44px] px-4 rounded-xl border border-white/10 text-sm font-medium text-[#A39E93] hover:text-[#F5F3EE] hover:border-white/25 transition-colors inline-flex items-center gap-2 whitespace-nowrap"
            >
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
              {t('access.goHome')}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const bodyText =
    check.reason === 'unauthenticated'
      ? t('access.signInRequiredBody')
      : check.reason === 'disabled'
        ? t('access.disabledBody')
        : t('access.roleRequiredBody');

  const canApplyAsCreator =
    profile &&
    !profile.isDisabled &&
    profile.role === 'listener' &&
    allowedRoles.includes('creator');

  const currentRoleDisplay = profile
    ? getRoleLabel(resolveUserRoleTier(profile, siteSettings.branding.roleDirectory), lang)
    : t('access.guestRole');

  const requiredRolesDisplay = allowedRoles.includes('creator')
    ? lang === 'hi'
      ? 'कलाकार / को-चीफ़ / चीफ़'
      : 'Kalakaar / Co-Chief / Chief'
    : allowedRoles.includes('admin')
      ? lang === 'hi'
        ? 'इंचार्ज / को-चीफ़ / चीफ़'
        : 'Incharge / Co-Chief / Chief'
      : lang === 'hi'
        ? 'चस्का'
        : 'Chaska';

  return (
    <div
      data-testid="no-access-screen"
      className="max-w-2xl mx-auto px-4 sm:px-6 py-12 sm:py-16"
    >
      <div className="rounded-2xl bg-[#141418] border border-white/[0.08] p-6 sm:p-10 space-y-6">
        <div className="flex items-start gap-4">
          <div className="w-12 h-12 rounded-xl bg-[#1C1C22] border border-[#E5A93C]/30 text-[#E5A93C] flex items-center justify-center shrink-0">
            {check.reason === 'disabled' ? (
              <ShieldAlert className="w-6 h-6" aria-hidden="true" />
            ) : (
              <Lock className="w-6 h-6" aria-hidden="true" />
            )}
          </div>
          <div className="space-y-1.5">
            <h1 className="font-display text-2xl sm:text-3xl font-semibold text-[#F5F3EE]">
              {t('access.noAccessTitle')}
            </h1>
            <p className="text-sm text-[#A39E93] leading-relaxed">{bodyText}</p>
          </div>
        </div>

        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-xl bg-[#0B0B0E] border border-white/[0.08] p-4 text-xs">
          <div className="space-y-1">
            <dt className="text-[#8A857B]">{t('access.currentRoleLabel')}</dt>
            <dd className="font-medium text-[#F5F3EE]">{currentRoleDisplay}</dd>
          </div>
          <div className="space-y-1">
            <dt className="text-[#8A857B]">{t('access.requiredRolesLabel')}</dt>
            <dd className="font-medium text-[#E5A93C]">{requiredRolesDisplay}</dd>
          </div>
        </dl>

        <div className="flex flex-wrap items-center gap-3 pt-1">
          {!profile && (
            <Link
              to="/profile"
              className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-sm font-semibold hover:bg-[#F3C669] transition-colors inline-flex items-center gap-2 whitespace-nowrap"
            >
              <UserCheck className="w-4 h-4" aria-hidden="true" />
              {t('nav.signIn')}
            </Link>
          )}

          {canApplyAsCreator && (
            <Link
              to="/profile#become-creator"
              className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-sm font-semibold hover:bg-[#F3C669] transition-colors inline-flex items-center gap-2 whitespace-nowrap"
            >
              <Sparkles className="w-4 h-4" aria-hidden="true" />
              {t('access.applyCreatorCta')}
            </Link>
          )}

          {profile && (
            <Link
              to="/profile"
              className="min-h-[44px] px-4 rounded-xl bg-[#1C1C22] border border-white/15 text-sm font-medium text-[#F5F3EE] hover:border-white/30 transition-colors inline-flex items-center gap-2 whitespace-nowrap"
            >
              {t('access.goProfile')}
            </Link>
          )}

          <Link
            to="/"
            className="min-h-[44px] px-4 rounded-xl border border-white/10 text-sm font-medium text-[#A39E93] hover:text-[#F5F3EE] hover:border-white/25 transition-colors inline-flex items-center gap-2 whitespace-nowrap"
          >
            <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            {t('access.goHome')}
          </Link>
        </div>
      </div>
    </div>
  );
};
