import { PasswordRecovery } from '../components/PasswordRecovery';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { ActionGate } from '../utils/requestScope';
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  LogOut,
  MailCheck,
  Mic,
  MonitorSmartphone,
  RefreshCw,
  Shield,
  ShieldAlert,
  Sparkles,
  Star,
  Trash2,
} from 'lucide-react';
import { AutoResizeTextarea } from '../components/AutoResizeTextarea';
import { AvatarPickerModal } from '../components/profile/AvatarPickerModal';
import { UserAvatar } from '../components/UserAvatar';
import { useAppData } from '../hooks/useAuthAndActivity';
import { useLanguage } from '../hooks/useLanguage';
import { resolveDisplayIdentity } from '../services/supabase/activityPersistence';
import { extractOAuthErrorFromLocation } from '../services/supabase/authService';
import {
  canAccessAdminPanel,
  canAccessCreatorStudio,
  getRoleLabel,
  resolveUserRoleTier,
} from '../utils/roleHierarchy';
import { getSafeErrorMessage } from '../utils/validation';
import { validateNoEmoji } from '../utils/identityRules';
import type { ContentLanguage, LanguageCode, PlaybackFormat } from '../types';

export const ProfilePage: React.FC = () => {
  const { lang, supportedLanguages, setLang, t } = useLanguage();
  const {
    firebaseUser,
    profile,
    profileSyncError,
    authReady, recoveryUid, finishRecovery,
    isVerifiedUser,
    preferredFormat,
    wallet,
    episodeUnlocks,
    creatorRequest,
    siteSettings,
    loginWithGoogle,
    loginWithEmail,
    registerWithEmail,
    logout,
    sendVerification,
    refreshVerificationStatus,
    updateProfile,
    deleteAccount,
    submitCreatorRequest,
    refreshProfileAndRequest,
  } = useAppData();

  // Auth form state
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [signupName, setSignupName] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authInfo, setAuthInfo] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);

  // Profile edit state
  const [editName, setEditName] = useState('');
  const [editBio, setEditBio] = useState('');
  const [editLang, setEditLang] = useState<LanguageCode>(lang);
  const [editFormat, setEditFormat] = useState<PlaybackFormat>(preferredFormat);
  const [profileStatus, setProfileStatus] = useState<string | null>(null);
  const [profileBusy, setProfileBusy] = useState(false);

  // Verification & account sync status
  const [verifyMessage, setVerifyMessage] = useState<string | null>(null);
  const [refreshingProfile, setRefreshingProfile] = useState(false);
  const [copiedUserId, setCopiedUserId] = useState(false);
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);

  // Become a Creator form state
  const [studioName, setStudioName] = useState('');
  const [creatorHandle, setCreatorHandle] = useState('');
  const [creatorLang, setCreatorLang] = useState<ContentLanguage>('bilingual');
  const [creatorPitch, setCreatorPitch] = useState('');
  const [creatorSampleLink, setCreatorSampleLink] = useState('');
  const [creatorReqBusy, setCreatorReqBusy] = useState(false);
  const [creatorReqMessage, setCreatorReqMessage] = useState<string | null>(null);

  // Delete modal
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const identity = resolveDisplayIdentity(profile, firebaseUser);

  useEffect(() => {
    const oauthErr = extractOAuthErrorFromLocation();
    if (oauthErr) {
      setAuthError(oauthErr);
    }
  }, []);

  useEffect(() => {
    if (profile || firebaseUser) {
      setEditName(profile?.displayName || identity.displayName);
      setEditBio(profile?.bio ?? '');
      if (profile?.preferredLanguage) {
        setEditLang(profile.preferredLanguage);
      }
      setEditFormat(profile?.preferredFormat === 'video' ? 'video' : 'audio');
    }
  }, [profile, firebaseUser, identity.displayName]);

  useEffect(() => {
    if (creatorRequest) {
      setStudioName(creatorRequest.studioName);
      setCreatorHandle(creatorRequest.handle);
      setCreatorLang(creatorRequest.language);
      setCreatorPitch(creatorRequest.pitch);
      setCreatorSampleLink(creatorRequest.sampleLink ?? '');
    }
  }, [creatorRequest]);

  useEffect(() => {
    if (!confirmDeleteOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deleteBusy) setConfirmDeleteOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirmDeleteOpen, deleteBusy]);

  const formGate = React.useRef(new ActionGate());
  const [passwordUpdatedFor,setPasswordUpdatedFor] = useState('');
  const sendReset = async () => {
    if (!formGate.current.enter()) return;
    setAuthBusy(true);
    setAuthInfo(null);
    setAuthError(null);
    try {
      if (!isSupabaseConfigured || !email.trim()) throw Error();
      const {error} = await supabase.auth.resetPasswordForEmail(email.trim(), {
        redirectTo: window.location.origin + '/',
      });
      if (error) throw error;
      setAuthInfo(lang === 'hi' ? 'यदि खाता मौजूद है तो ईमेल में पासवर्ड लिंक देखें।' : 'If this account exists, check your email for a password reset link.');
    } catch {
      setAuthError(lang === 'hi' ? 'ईमेल जाँचें और कुछ देर बाद फिर कोशिश करें।' : 'Check your email address and try again later.');
    } finally {
      formGate.current.leave();
      setAuthBusy(false);
    }
  };
  const handleGoogleSignIn = async () => {
    setAuthError(null);
    setAuthInfo(null);
    if (!formGate.current.enter()) return;
    setAuthBusy(true);
    try {
      await loginWithGoogle();
    } catch (err) {
      setAuthError(getSafeErrorMessage(err, 'Google sign-in failed.'));
    } finally {
      formGate.current.leave();
      setAuthBusy(false);
    }
  };

  const handleEmailAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthInfo(null);
    if (!email.trim() || !password) {
      setAuthError('Please enter both email address and password.');
      return;
    }
    if (authMode === 'signup' && password.length < 6) {
      setAuthError('Password must be at least 6 characters.');
      return;
    }

    if (!formGate.current.enter()) return;
    setAuthBusy(true);
    try {
      if (authMode === 'login') {
        await loginWithEmail(email, password);
      } else {
        const result = await registerWithEmail(email, password, signupName || email.split('@')[0]);
        if (result?.needsEmailConfirmation) {
          setAuthInfo(
            'Account created! Please check your email inbox and click the confirmation link before signing in.'
          );
        }
      }
      setPassword('');
      setShowPassword(false);
    } catch (err) {
      const raw = err instanceof Error ? err.message : '';
      if (raw.toLowerCase().includes('email logins are disabled') || raw.includes('operation-not-allowed')) {
        setAuthError('Email/Password sign-in is currently unavailable. Please continue with Google.');
      } else {
        setAuthError(getSafeErrorMessage(err, 'Authentication failed.'));
      }
    } finally {
      formGate.current.leave();
      setAuthBusy(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editName.trim()) return;
    setProfileBusy(true);
    setProfileStatus(null);
    try {
      await updateProfile({
        displayName: editName,
        bio: editBio,
        preferredLanguage: editLang,
        preferredFormat: editFormat,
      });
      setProfileStatus(t('profile.profileSaved'));
    } catch (err) {
      setProfileStatus(getSafeErrorMessage(err, 'Could not update profile.'));
    } finally {
      setProfileBusy(false);
    }
  };

  const handleSubmitCreatorRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatorReqMessage(null);
    const nameCheck = validateNoEmoji(studioName, 'Studio Name');
    if (!nameCheck.valid) {
      setCreatorReqMessage(nameCheck.error ?? 'Emojis are not allowed in Studio Name.');
      return;
    }
    const handleCheck = validateNoEmoji(creatorHandle, 'Creator Handle');
    if (!handleCheck.valid) {
      setCreatorReqMessage(handleCheck.error ?? 'Emojis are not allowed in Creator Handle.');
      return;
    }
    setCreatorReqBusy(true);
    try {
      await submitCreatorRequest({
        studioName,
        handle: creatorHandle,
        language: creatorLang,
        pitch: creatorPitch,
        sampleLink: creatorSampleLink,
      });
      setCreatorReqMessage(t('profile.reqStatusPending'));
    } catch (err) {
      setCreatorReqMessage(getSafeErrorMessage(err, 'Unable to submit creator request.'));
    } finally {
      setCreatorReqBusy(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!formGate.current.enter()) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deleteAccount();
      setConfirmDeleteOpen(false);
    } catch (err) {
      const raw = err instanceof Error ? err.message : '';
      if (raw.includes('requires-recent-login')) {
        setDeleteError(
          'For security, please sign out and sign back in right before deleting your account.'
        );
      } else {
        setDeleteError(getSafeErrorMessage(err, 'Could not finish clearing activity.'));
      }
    } finally {
      formGate.current.leave();
      setDeleteBusy(false);
    }
  };

  if (!authReady) {
    return (
      <div className="max-w-3xl mx-auto px-4 sm:px-6 py-12">
        <div className="h-64 rounded-2xl bg-[#141418] animate-pulse" />
      </div>
    );
  }

  return (
    <div
      className={
        identity.isSignedIn
          ? 'max-w-4xl mx-auto px-4 sm:px-6 py-6 sm:py-10 space-y-8'
          : 'min-h-[calc(100dvh-11rem)] max-w-4xl mx-auto px-4 sm:px-6 py-8 sm:py-12 flex flex-col items-center justify-center'
      }
    >
      {identity.isSignedIn && (
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h1 className="font-display text-3xl sm:text-4xl font-semibold text-[#F5F3EE]">
            {t('profile.title')}
          </h1>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={refreshingProfile}
              onClick={async () => {
                setRefreshingProfile(true);
                try {
                  await refreshProfileAndRequest();
                } finally {
                  setRefreshingProfile(false);
                }
              }}
              className="min-h-[44px] px-3.5 rounded-xl bg-[#141418] border border-white/15 text-xs font-medium text-[#E5A93C] hover:border-[#E5A93C]/50 disabled:opacity-60 inline-flex items-center gap-2 transition-colors"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${refreshingProfile ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {t('common.refresh')}
            </button>
            <button
              type="button"
              onClick={() => void logout()}
              className="min-h-[44px] px-4 rounded-xl bg-[#141418] border border-white/15 text-xs font-medium text-[#F5F3EE] hover:border-white/30 inline-flex items-center gap-2 transition-colors"
            >
              <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
              {t('profile.signOut')}
            </button>
          </div>
        </div>
      )}

      {/* Signed-Out Auth View (Centered) */}
      {!identity.isSignedIn ? (
        <section className="w-full max-w-md mx-auto rounded-2xl bg-[#141418] border border-white/[0.08] p-6 sm:p-8 space-y-6 shadow-[0_24px_80px_rgba(0,0,0,0.45)]">
          <div className="space-y-1.5 text-center">
            <h1 className="font-display text-2xl sm:text-3xl font-semibold text-[#F5F3EE]">
              {t('profile.signInHeading')}
            </h1>
            <p className="text-sm text-[#A39E93]">{t('profile.signInSub')}</p>
          </div>

          <button
            type="button"
            disabled={authBusy}
            onClick={() => void handleGoogleSignIn()}
            className="w-full min-h-[46px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-sm font-semibold hover:bg-[#F3C669] disabled:opacity-60 transition-colors"
          >
            {t('profile.continueWithGoogle')}
          </button>

          <div className="flex items-center gap-3 text-xs text-[#9B968B]">
            <div className="h-px flex-1 bg-white/10" />
            <span>{t('profile.orEmail')}</span>
            <div className="h-px flex-1 bg-white/10" />
          </div>

          {/* Login / Signup segmented tabs */}
          <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[#0B0B0E] border border-white/10">
            <button
              type="button"
              data-testid="auth-tab-login"
              onClick={() => {
                setAuthMode('login');
                setAuthError(null);
                setAuthInfo(null);
                setShowPassword(false);
              }}
              className={`min-h-[44px] rounded-lg text-xs font-semibold transition-colors ${
                authMode === 'login' ? 'bg-[#1C1C22] text-[#F5F3EE]' : 'text-[#A39E93]'
              }`}
            >
              {t('profile.tabLogin')}
            </button>
            <button
              type="button"
              data-testid="auth-tab-signup"
              onClick={() => {
                setAuthMode('signup');
                setAuthError(null);
                setAuthInfo(null);
                setShowPassword(false);
              }}
              className={`min-h-[44px] rounded-lg text-xs font-semibold transition-colors ${
                authMode === 'signup' ? 'bg-[#1C1C22] text-[#F5F3EE]' : 'text-[#A39E93]'
              }`}
            >
              {t('profile.tabSignup')}
            </button>
          </div>

          <form onSubmit={handleEmailAuth} className="space-y-4">
            {authMode === 'signup' && (
              <div className="space-y-1.5">
                <label htmlFor="auth-name" className="text-xs font-medium text-[#A39E93] block">
                  {t('profile.displayNameLabel')}
                </label>
                <input
                  id="auth-name"
                  type="text"
                  maxLength={80}
                  value={signupName}
                  onChange={(e) => setSignupName(e.target.value)}
                  className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C]"
                  required
                />
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="auth-email" className="text-xs font-medium text-[#A39E93] block">
                {t('profile.emailLabel')}
              </label>
              <input
                id="auth-email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C]"
                required
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="auth-password" className="text-xs font-medium text-[#A39E93] block">
                {t('profile.passwordLabel')}
              </label>
              <div className="relative">
                <input
                  id="auth-password"
                  data-testid="auth-password-input"
                  type={showPassword ? 'text' : 'password'}
                  autoComplete={authMode === 'login' ? 'current-password' : 'new-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full h-11 pl-3.5 pr-12 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C]"
                  required
                />
                <button
                  type="button"
                  data-testid="toggle-password-visibility"
                  aria-label={
                    showPassword
                      ? lang === 'hi'
                        ? 'पासवर्ड छिपाएँ'
                        : 'Hide password'
                      : lang === 'hi'
                        ? 'पासवर्ड देखें'
                        : 'Show password'
                  }
                  aria-pressed={showPassword}
                  onClick={() => setShowPassword((prev) => !prev)}
                  className="absolute right-0 top-0 h-11 w-11 inline-flex items-center justify-center rounded-r-xl text-[#A39E93] hover:text-[#F5F3EE] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E5A93C]"
                >
                  {showPassword ? (
                    <EyeOff className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <Eye className="w-4 h-4" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>

            {authMode === 'login' && <button type="button" disabled={authBusy} onClick={sendReset}
              className="min-h-11 text-sm text-[#E5A93C]">
              {lang === 'hi' ? 'पासवर्ड भूल गए? ईमेल लिंक भेजें' : 'Forgot password? Email a reset link'}
            </button>}
            {authInfo && (
              <p
                role="status"
                className="text-xs text-[#F3C669] bg-[#E5A93C]/10 border border-[#E5A93C]/30 rounded-xl px-4 py-3 leading-relaxed"
              >
                {authInfo}
              </p>
            )}

            {authError && (
              <p
                role="alert"
                className="text-xs text-rose-300 bg-rose-950/40 border border-rose-500/25 rounded-xl px-4 py-3 leading-relaxed"
              >
                {authError}
              </p>
            )}

            <button
              type="submit"
              disabled={authBusy}
              className="w-full min-h-[44px] rounded-xl bg-[#1C1C22] border border-white/15 text-sm font-semibold text-[#F5F3EE] hover:border-[#E5A93C]/50 disabled:opacity-50 transition-colors"
            >
              {authMode === 'login' ? t('profile.loginBtn') : t('profile.signupBtn')}
            </button>

            <p className="text-[11px] text-[#9B968B] leading-relaxed">
              {t('profile.emailAuthConsoleNote')}
            </p>
          </form>
        </section>
      ) : (
        <div className="space-y-8">
          {firebaseUser && recoveryUid === firebaseUser.id ?
            <PasswordRecovery key={firebaseUser.id} uid={firebaseUser.id} onDone={()=>{
              setPasswordUpdatedFor(firebaseUser.id);
              finishRecovery();
            }}/> : firebaseUser && passwordUpdatedFor === firebaseUser.id ?
            <p role="status">{lang === 'hi' ? 'पासवर्ड बदल गया।' : 'Password updated.'}</p> : null}
          {/* Email verification notice if unverified */}
          {!isVerifiedUser && (
            <div className="rounded-2xl bg-[#1C1C22] border border-[#E5A93C]/40 p-5 space-y-3">
              <div className="flex items-start gap-3">
                <MailCheck className="w-5 h-5 text-[#E5A93C] shrink-0 mt-0.5" aria-hidden="true" />
                <div className="space-y-1">
                  <p className="text-sm font-medium text-[#F5F3EE]">
                    {t('profile.verifyEmailBanner')}
                  </p>
                  {verifyMessage && <p className="text-xs text-[#E5A93C]">{verifyMessage}</p>}
                </div>
              </div>
              <div className="flex flex-wrap gap-2 pl-8">
                <button
                  type="button"
                  onClick={async () => {
                    await sendVerification();
                    setVerifyMessage('Verification email sent. Check your inbox.');
                  }}
                  className="min-h-[44px] px-4 rounded-lg bg-[#141418] border border-white/15 text-xs font-medium text-[#F5F3EE]"
                >
                  {t('profile.resendVerify')}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await refreshVerificationStatus();
                    setVerifyMessage(
                      ok ? 'Email verified! Cloud sync is now active.' : 'Still not verified yet.'
                    );
                  }}
                  className="min-h-[44px] px-4 rounded-lg bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold"
                >
                  {t('profile.refreshVerify')}
                </button>
              </div>
            </div>
          )}

          {/* Profile sync error banner (e.g. missing Supabase table GRANTs) */}
          {profileSyncError && (
            <div
              role="alert"
              className="rounded-2xl bg-amber-950/35 border border-amber-500/35 p-5 space-y-2.5"
            >
              <div className="flex items-start gap-3">
                <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="space-y-1 text-xs leading-relaxed">
                  <p className="text-sm font-semibold text-amber-200">
                    Could not refresh your account details
                  </p>
                  <p className="text-[#D6D2C9]">
                    Please try clicking <strong className="text-[#F5F3EE]">Refresh</strong> above in a moment.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Account Summary + Edit Profile */}
          <section className="rounded-2xl bg-[#141418] border border-white/[0.08] p-6 space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-white/[0.08] pb-5">
              <div className="flex items-center gap-4 min-w-0">
                <button
                  type="button"
                  data-testid="open-avatar-picker-btn"
                  aria-label={lang === 'hi' ? 'प्रोफ़ाइल फ़ोटो बदलें' : 'Change profile picture'}
                  onClick={() => setAvatarPickerOpen(true)}
                  className="relative group rounded-full focus-visible:outline-none shrink-0"
                >
                  <UserAvatar
                    src={identity.avatarUrl}
                    initials={identity.avatarInitials}
                    alt={identity.displayName}
                    sizeClassName="w-16 h-16"
                    textClassName="text-xl"
                    ringClassName="ring-2 ring-[#E5A93C]/50 group-hover:ring-[#E5A93C] transition-all"
                  />
                  <span className="absolute -bottom-0.5 -right-0.5 w-6 h-6 rounded-full bg-[#E5A93C] text-[#0B0B0E] flex items-center justify-center shadow-md ring-2 ring-[#141418] group-hover:scale-105 transition-transform">
                    <Camera className="w-3 h-3" aria-hidden="true" />
                  </span>
                </button>
                <div className="min-w-0">
                  <h2 className="font-display text-xl font-semibold text-[#F5F3EE] truncate">
                    {identity.displayName}
                  </h2>
                  <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                    <span
                      data-testid="profile-user-code"
                      className="text-xs font-mono-tabular text-[#D6D2C9] tracking-wide"
                    >
                      ID: {profile?.userCode || 'Pending'}
                    </span>
                    {profile?.userCode && (
                      <button
                        type="button"
                        data-testid="copy-user-code-btn"
                        aria-label={lang === 'hi' ? 'यूज़र आईडी कॉपी करें' : 'Copy User ID'}
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(profile.userCode!);
                            setCopiedUserId(true);
                            window.setTimeout(() => setCopiedUserId(false), 1800);
                          } catch {
                            // Ignore clipboard permission errors on restricted contexts
                          }
                        }}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.06] border border-white/10 text-[11px] font-medium text-[#E5A93C] hover:bg-white/[0.12] transition-colors"
                      >
                        {copiedUserId ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-400" aria-hidden="true" />
                            <span className="text-emerald-400">
                              {lang === 'hi' ? 'कॉपी हुआ' : 'Copied'}
                            </span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" aria-hidden="true" />
                            <span>{lang === 'hi' ? 'कॉपी' : 'Copy'}</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                  <p className="text-xs text-[#E5A93C] mt-0.5 tabular-nums">
                    {t('profile.roleLabel')}:{' '}
                    <span className="font-semibold">
                      {getRoleLabel(
                        resolveUserRoleTier(profile, siteSettings.branding.roleDirectory),
                        lang
                      )}
                    </span>{' '}
                    · {wallet.balance.toLocaleString()} {t('coins.unit')}
                  </p>
                </div>
              </div>

              {/* Single-Device Enforcement Read-Only Summary */}
              <div className="rounded-xl bg-[#0B0B0E] border border-white/10 px-3.5 py-2.5 text-xs space-y-1">
                <p className="text-[#F5F3EE] font-medium inline-flex items-center gap-1.5">
                  <MonitorSmartphone className="w-3.5 h-3.5 text-[#E5A93C]" aria-hidden="true" />
                  {t('session.deviceStatusHeading')}
                </p>
                <p className="text-[#A39E93] truncate max-w-[240px]">
                  {profile?.activeDevice?.deviceInfo.label ?? t('session.activeDeviceNone')}
                </p>
                <p className="text-[#9B968B] tabular-nums">
                  {t('session.warningsCountLabel')}:{' '}
                  <span
                    className={
                      (profile?.warningCount ?? 0) > 0 ? 'text-[#F3C669] font-medium' : 'text-[#D6D2C9]'
                    }
                  >
                    {profile?.warningCount ?? 0} / 3
                  </span>
                </p>
              </div>
            </div>

            <form onSubmit={handleSaveProfile} className="space-y-4">
              <h3 className="text-sm font-semibold text-[#F5F3EE]">
                {t('profile.editProfileHeading')}
              </h3>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="space-y-1.5">
                  <label htmlFor="profile-name" className="text-xs text-[#A39E93] block">
                    {t('profile.displayNameLabel')}
                  </label>
                  <input
                    id="profile-name"
                    type="text"
                    maxLength={80}
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C]"
                    required
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="profile-lang" className="text-xs text-[#A39E93] block">
                    {t('profile.languagePrefLabel')}
                  </label>
                    <select
                      id="profile-lang"
                      value={editLang}
                      onChange={(e) => {
                        const next = e.target.value as LanguageCode;
                        setEditLang(next);
                        setLang(next);
                      }}
                      className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C]"
                    >
                      {supportedLanguages.map((item) => (
                        <option key={item.code} value={item.code}>
                          {item.nativeLabel} ({item.label})
                        </option>
                      ))}
                    </select>
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="profile-format" className="text-xs text-[#A39E93] block">
                    {t('profile.preferredFormatLabel')}
                  </label>
                  <select
                    id="profile-format"
                    value={editFormat}
                    onChange={(e) => setEditFormat(e.target.value as PlaybackFormat)}
                    className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] focus:outline-none focus:border-[#E5A93C]"
                  >
                    <option value="audio">{t('player.audioMode')}</option>
                    <option value="video">{t('player.videoMode')}</option>
                  </select>
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="profile-bio" className="text-xs text-[#A39E93] block">
                  {t('profile.bioLabel')}
                </label>
                <AutoResizeTextarea
                  id="profile-bio"
                  minRows={2}
                  maxLength={300}
                  value={editBio}
                  onChange={(e) => setEditBio(e.target.value)}
                  placeholder="Tell fellow listeners what genres you enjoy..."
                  className="w-full p-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE] placeholder:text-[#9B968B] focus:outline-none focus:border-[#E5A93C]"
                />
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="submit"
                  disabled={profileBusy || !isVerifiedUser}
                  className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] disabled:opacity-50 transition-colors"
                >
                  {t('profile.saveProfile')}
                </button>
                {profileStatus && (
                  <span className="text-xs text-[#E5A93C] inline-flex items-center gap-1.5">
                    <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
                    {profileStatus}
                  </span>
                )}
              </div>
            </form>
          </section>

          {/* Role Workspaces Quick Links */}
          <section className="rounded-2xl bg-[#141418] border border-white/[0.08] p-6 space-y-4">
            <h2 className="font-display text-xl font-semibold text-[#F5F3EE]">
              {t('profile.workspacesHeading')}
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Link
                to="/wallet"
                className="min-h-[56px] p-4 rounded-xl bg-[#0B0B0E] border border-white/10 hover:border-[#E5A93C]/50 flex items-center justify-between gap-2 transition-colors"
              >
                <span className="inline-flex items-center gap-2.5 text-sm font-medium text-[#F5F3EE]">
                  <Star className="w-4 h-4 text-[#E5A93C] fill-[#E5A93C]" aria-hidden="true" />
                  {t('profile.openWallet')}
                </span>
                <ArrowRight className="w-4 h-4 text-[#8A857B]" aria-hidden="true" />
              </Link>

              {canAccessCreatorStudio(profile, siteSettings.branding.roleDirectory) && (
                <Link
                  to="/studio"
                  className="min-h-[56px] p-4 rounded-xl bg-[#0B0B0E] border border-[#E5A93C]/30 hover:border-[#E5A93C] flex items-center justify-between gap-2 transition-colors"
                >
                  <span className="inline-flex items-center gap-2.5 text-sm font-medium text-[#F5F3EE]">
                    <Mic className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                    {t('profile.openStudio')}
                  </span>
                  <ArrowRight className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                </Link>
              )}

              {canAccessAdminPanel(profile, siteSettings.branding.roleDirectory) && (
                <Link
                  to="/admin"
                  className="min-h-[56px] p-4 rounded-xl bg-[#0B0B0E] border border-[#E5A93C]/30 hover:border-[#E5A93C] flex items-center justify-between gap-2 transition-colors"
                >
                  <span className="inline-flex items-center gap-2.5 text-sm font-medium text-[#F5F3EE]">
                    <Shield className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                    {t('profile.openAdmin')}
                  </span>
                  <ArrowRight className="w-4 h-4 text-[#E5A93C]" aria-hidden="true" />
                </Link>
              )}
            </div>
          </section>

          {/* Become a Creator Application Flow (for standard listener role) */}
          {profile?.role === 'listener' && (
            <section
              id="become-creator"
              className="rounded-2xl bg-[#141418] border border-white/[0.08] p-6 space-y-5"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <h2 className="font-display text-xl font-semibold text-[#F5F3EE] flex items-center gap-2">
                    <Sparkles className="w-5 h-5 text-[#E5A93C]" aria-hidden="true" />
                    {t('profile.becomeCreatorHeading')}
                  </h2>
                  <p className="text-xs text-[#A39E93] max-w-2xl leading-relaxed">
                    {t('profile.becomeCreatorDesc')}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void refreshProfileAndRequest()}
                  className="min-h-[44px] px-3 rounded-lg text-xs text-[#E5A93C] hover:text-[#F3C669] font-medium inline-flex items-center"
                >
                  {t('common.refresh')}
                </button>
              </div>

              {creatorRequest && (
                <div className="rounded-xl bg-[#0B0B0E] border border-white/10 p-4 space-y-1.5 text-xs">
                  <p
                    className={`font-semibold ${
                      creatorRequest.status === 'approved'
                        ? 'text-emerald-400'
                        : creatorRequest.status === 'rejected'
                          ? 'text-rose-300'
                          : 'text-[#E5A93C]'
                    }`}
                  >
                    {creatorRequest.status === 'pending'
                      ? t('profile.reqStatusPending')
                      : creatorRequest.status === 'approved'
                        ? t('profile.reqStatusApproved')
                        : t('profile.reqStatusRejected')}
                  </p>
                  <p className="text-[#A39E93]">
                    {creatorRequest.studioName} ({creatorRequest.handle})
                  </p>
                  {creatorRequest.reviewNote && (
                    <p className="text-[#D6D2C9]">Admin note: {creatorRequest.reviewNote}</p>
                  )}
                </div>
              )}

              {(!creatorRequest || creatorRequest.status === 'rejected') && (
                <form onSubmit={handleSubmitCreatorRequest} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="space-y-1.5">
                      <label htmlFor="creator-studio-name" className="text-xs text-[#A39E93] block">
                        {t('profile.studioNameLabel')}
                      </label>
                      <input
                        id="creator-studio-name"
                        type="text"
                        required
                        maxLength={100}
                        value={studioName}
                        onChange={(e) => setStudioName(e.target.value)}
                        className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="creator-handle" className="text-xs text-[#A39E93] block">
                        {t('profile.handleLabel')}
                      </label>
                      <input
                        id="creator-handle"
                        type="text"
                        placeholder="@yourstudio"
                        maxLength={60}
                        value={creatorHandle}
                        onChange={(e) => setCreatorHandle(e.target.value)}
                        className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="creator-lang" className="text-xs text-[#A39E93] block">
                        {t('profile.storyLanguageLabel')}
                      </label>
                      <select
                        id="creator-lang"
                        value={creatorLang}
                        onChange={(e) => setCreatorLang(e.target.value as ContentLanguage)}
                        className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                      >
                        <option value="bilingual">{t('common.bilingual')}</option>
                        <option value="hi">{t('common.hindi')}</option>
                        <option value="en">{t('common.english')}</option>
                      </select>
                    </div>
                  </div>
                  <p className="text-[11px] text-[#8A857B]">
                    {lang === 'hi'
                      ? 'स्टूडियो नाम और हैंडल अद्वितीय होने चाहिए (इमोजी की अनुमति नहीं)। स्वीकृति के बाद इन्हें बदला नहीं जा सकता।'
                      : 'Studio name and handle must be unique (no emojis). Once approved, they are permanently locked.'}
                  </p>

                  <div className="space-y-1.5">
                    <label htmlFor="creator-pitch" className="text-xs text-[#A39E93] block">
                      {t('profile.pitchLabel')}
                    </label>
                    <AutoResizeTextarea
                      id="creator-pitch"
                      minRows={3}
                      required
                      minLength={10}
                      maxLength={600}
                      value={creatorPitch}
                      onChange={(e) => setCreatorPitch(e.target.value)}
                      className="w-full p-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="creator-sample" className="text-xs text-[#A39E93] block">
                      {t('profile.sampleLinkLabel')}
                    </label>
                    <input
                      id="creator-sample"
                      type="url"
                      maxLength={300}
                      placeholder="https://..."
                      value={creatorSampleLink}
                      onChange={(e) => setCreatorSampleLink(e.target.value)}
                      className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/10 text-sm text-[#F5F3EE]"
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="submit"
                      disabled={creatorReqBusy || !isVerifiedUser}
                      className="min-h-[44px] px-5 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] disabled:opacity-50 transition-colors"
                    >
                      {creatorRequest?.status === 'rejected'
                        ? t('profile.resubmitCreatorReq')
                        : t('profile.submitCreatorReq')}
                    </button>
                    {creatorReqMessage && (
                      <span className="text-xs text-[#E5A93C]">{creatorReqMessage}</span>
                    )}
                  </div>
                </form>
              )}
            </section>
          )}

          {/* Coin Wallet Summary Section */}
          <section className="rounded-2xl bg-[#141418] border border-white/[0.08] p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <h2 className="font-display text-xl font-semibold text-[#F5F3EE] flex items-center gap-2">
                  <Star className="w-5 h-5 text-[#E5A93C] fill-[#E5A93C]" aria-hidden="true" />
                  {t('profile.walletHeading')}
                </h2>
                <p className="text-xs text-[#A39E93] max-w-2xl">
                  {t('profile.walletDesc')}
                </p>
              </div>
              <Link
                to="/wallet"
                className="min-h-[44px] px-4 rounded-xl bg-[#E5A93C] text-[#0B0B0E] text-xs font-semibold hover:bg-[#F3C669] transition-colors inline-flex items-center gap-2 whitespace-nowrap"
              >
                <Star className="w-4 h-4 fill-current" aria-hidden="true" />
                {t('profile.openWallet')}
              </Link>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 tabular-nums">
              <div className="rounded-xl bg-[#0B0B0E] border border-[#E5A93C]/30 p-4">
                <p className="text-[11px] text-[#A39E93]">{t('wallet.balanceLabel')}</p>
                <p className="font-display text-2xl font-semibold text-[#F3C669] mt-1">
                  {wallet.balance.toLocaleString()}
                </p>
              </div>
              <div className="rounded-xl bg-[#0B0B0E] border border-white/10 p-4">
                <p className="text-[11px] text-[#A39E93]">{t('wallet.statPurchased')}</p>
                <p className="font-display text-2xl font-semibold text-[#F5F3EE] mt-1">
                  {wallet.lifetimePurchased.toLocaleString()}
                </p>
              </div>
              <div className="rounded-xl bg-[#0B0B0E] border border-white/10 p-4">
                <p className="text-[11px] text-[#A39E93]">{t('wallet.statSpent')}</p>
                <p className="font-display text-2xl font-semibold text-[#F5F3EE] mt-1">
                  {wallet.lifetimeSpent.toLocaleString()}
                </p>
              </div>
              <div className="rounded-xl bg-[#0B0B0E] border border-white/10 p-4">
                <p className="text-[11px] text-[#A39E93]">{t('wallet.statUnlocked')}</p>
                <p className="font-display text-2xl font-semibold text-[#F5F3EE] mt-1">
                  {episodeUnlocks.length}
                </p>
              </div>
            </div>
          </section>

          {/* Danger Zone: Delete Account */}
          <section className="rounded-2xl bg-[#141418] border border-rose-500/20 p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-rose-300 flex items-center gap-2">
                <ShieldAlert className="w-4 h-4" aria-hidden="true" />
                {t('profile.dangerZone')}
              </h2>
              <p className="text-xs text-[#A39E93] max-w-xl">{t('profile.dangerDesc')}</p>
            </div>
            <button
              type="button"
              onClick={() => setConfirmDeleteOpen(true)}
              className="min-h-[44px] px-4 rounded-xl border border-rose-500/40 text-rose-300 hover:bg-rose-500/10 text-xs font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              {t('profile.deleteBtn')}
            </button>
          </section>
        </div>
      )}

      {/* Delete Account Confirmation Dialog */}
      {confirmDeleteOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t('profile.confirmDeleteTitle')}
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div className="w-full max-w-md rounded-2xl bg-[#141418] border border-white/10 p-6 space-y-4">
            <h2 className="font-display text-xl font-semibold text-[#F5F3EE]">
              {t('profile.confirmDeleteTitle')}
            </h2>
            <p className="text-sm text-[#A39E93] leading-relaxed">
              {t('profile.confirmDeleteBody')}
            </p>
            {deleteError && <p className="text-xs text-rose-300">{deleteError}</p>}
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmDeleteOpen(false)}
                className="min-h-[44px] px-4 rounded-xl bg-[#1C1C22] text-xs font-medium text-[#F5F3EE]"
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                disabled={deleteBusy}
                onClick={() => void handleConfirmDelete()}
                className="min-h-[44px] px-4 rounded-xl bg-rose-600 text-white text-xs font-semibold hover:bg-rose-500 disabled:opacity-50"
              >
                {t('profile.confirmDeleteBtn')}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Avatar Picker & Circular Custom Cropper Modal */}
      {avatarPickerOpen && (
        <AvatarPickerModal
          currentAvatarUrl={identity.avatarUrl}
          initials={identity.avatarInitials}
          onClose={() => setAvatarPickerOpen(false)}
          onSave={async (nextAvatarUrl) => {
            await updateProfile({
              displayName: identity.displayName,
              bio: profile?.bio ?? '',
              preferredLanguage: profile?.preferredLanguage ?? lang,
              preferredFormat: profile?.preferredFormat ?? preferredFormat,
              avatarUrl: nextAvatarUrl,
            });
            setProfileStatus(
              lang === 'hi'
                ? 'प्रोफ़ाइल फ़ोटो सफलतापूर्वक अपडेट हो गई।'
                : 'Profile picture updated successfully.'
            );
          }}
        />
      )}
    </div>
  );
};
