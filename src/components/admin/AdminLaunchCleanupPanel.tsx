import React, { useState } from 'react';
import type { User } from '@supabase/supabase-js';
import { AlertTriangle, RotateCcw, ShieldAlert, Trash2, X } from 'lucide-react';
import {
  adminClearAuditLogs,
  adminFreshLaunchReset,
} from '../../services/supabase/adminCmsService';
import {
  DEFAULT_FRESH_RESET_OPTIONS,
  validateResetConfirmation,
  type FreshLaunchResetOptions,
} from '../../services/supabase/freshLaunchPure';
import type { UserProfile } from '../../types';
import { getSafeErrorMessage } from '../../utils/validation';

interface AdminLaunchCleanupPanelProps {
  firebaseUser: User | null;
  actor: UserProfile | null;
  auditLogCount: number;
  counts: {
    stories: number;
    episodes: number;
    creators: number;
    wallets: number;
    users: number;
  };
  onCompleted: (message: string, didResetSiteSettings?: boolean) => Promise<void>;
  onError: (message: string) => void;
}

export const AdminLaunchCleanupPanel: React.FC<AdminLaunchCleanupPanelProps> = ({
  firebaseUser,
  actor,
  auditLogCount,
  counts,
  onCompleted,
  onError,
}) => {
  const [clearModalOpen, setClearModalOpen] = useState(false);
  const [clearPhrase, setClearPhrase] = useState('');
  const [clearingAudits, setClearingAudits] = useState(false);

  const [options, setOptions] = useState<FreshLaunchResetOptions>(DEFAULT_FRESH_RESET_OPTIONS);
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetPhrase, setResetPhrase] = useState('');
  const [resetting, setResetting] = useState(false);

  const hasAnyResetScope =
    options.clearAuditLogs ||
    options.clearCatalog ||
    options.clearEconomyRecords ||
    options.clearUserActivity ||
    options.clearNonAdminUsers ||
    options.resetSiteSettings;

  const handleConfirmClearAudits = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateResetConfirmation('audit_logs_clear', clearPhrase)) return;
    setClearingAudits(true);
    try {
      const res = await adminClearAuditLogs(firebaseUser, clearPhrase);
      setClearModalOpen(false);
      setClearPhrase('');
      await onCompleted(`Cleared ${res.deleted} audit log entries. Audit log is now fresh.`);
    } catch (err) {
      onError(getSafeErrorMessage(err, 'Unable to clear audit logs.'));
    } finally {
      setClearingAudits(false);
    }
  };

  const handleConfirmFreshReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!actor || !validateResetConfirmation('fresh_launch_reset', resetPhrase)) return;
    setResetting(true);
    try {
      const res = await adminFreshLaunchReset(firebaseUser, actor, options, resetPhrase);
      setResetModalOpen(false);
      setResetPhrase('');
      await onCompleted(
        `Fresh Launch Reset complete — deleted ${res.totalDeleted} test/demo records${
          res.siteSettingsReset ? ' and reset site settings to clean defaults' : ''
        }. Your Admin account, Genres, and Star Packages are preserved.`,
        res.siteSettingsReset
      );
    } catch (err) {
      onError(getSafeErrorMessage(err, 'Fresh launch reset failed.'));
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Quick Clear Audit Logs Bar */}
      <div className="rounded-xl bg-[#141418] border border-white/[0.08] p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <p className="text-xs font-semibold text-[#F5F3EE]">
            Audit Log Maintenance ({auditLogCount} entries)
          </p>
          <p className="text-xs text-[#A39E93]">
            Wipe all testing audit entries so your production audit trail starts completely clean.
          </p>
        </div>
        <button
          type="button"
          data-testid="admin-clear-audits-btn"
          disabled={auditLogCount === 0 || clearingAudits}
          onClick={() => {
            setClearPhrase('');
            setClearModalOpen(true);
          }}
          className="min-h-[40px] px-4 rounded-xl border border-rose-500/40 bg-rose-500/10 text-rose-200 hover:bg-rose-500/20 disabled:opacity-45 text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap"
        >
          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
          Clear All Audit Logs
        </button>
      </div>

      {/* Fresh Launch Reset Panel */}
      <div
        data-testid="admin-fresh-launch-panel"
        className="rounded-2xl bg-[#141418] border border-rose-500/25 p-5 space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 max-w-2xl">
            <h3 className="font-display text-lg font-semibold text-[#F5F3EE] flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" aria-hidden="true" />
              Fresh Launch Reset — Clean All Test &amp; Demo Data
            </h3>
            <p className="text-xs text-[#A39E93] leading-relaxed">
              Finished testing? Wipe selected test records from Supabase in one step before publishing.
              Your Admin account, Genres, and Star Packages are always preserved.
            </p>
          </div>
          <button
            type="button"
            data-testid="admin-fresh-reset-btn"
            disabled={!hasAnyResetScope || resetting || !actor}
            onClick={() => {
              setResetPhrase('');
              setResetModalOpen(true);
            }}
            className="min-h-[42px] px-4 rounded-xl bg-rose-600 text-white hover:bg-rose-500 disabled:opacity-45 text-xs font-semibold inline-flex items-center gap-2 transition-colors whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            Wipe Test Data &amp; Start Fresh
          </button>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
          <label className="flex items-start gap-2.5 rounded-xl bg-[#0B0B0E] border border-white/8 p-3 cursor-pointer">
            <input
              type="checkbox"
              checked={options.clearAuditLogs}
              onChange={(e) => setOptions((prev) => ({ ...prev, clearAuditLogs: e.target.checked }))}
              className="mt-0.5 accent-[#E5A93C]"
            />
            <span>
              <span className="font-medium text-[#F5F3EE] block">Clear Audit Logs ({auditLogCount})</span>
              <span className="text-[#8A857B]">Removes all past admin audit history.</span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-xl bg-[#0B0B0E] border border-white/8 p-3 cursor-pointer">
            <input
              type="checkbox"
              checked={options.clearCatalog}
              onChange={(e) => setOptions((prev) => ({ ...prev, clearCatalog: e.target.checked }))}
              className="mt-0.5 accent-[#E5A93C]"
            />
            <span>
              <span className="font-medium text-[#F5F3EE] block">
                Remove Demo/Test Catalog ({counts.stories} stories, {counts.episodes} episodes, {counts.creators} creators)
              </span>
              <span className="text-[#8A857B]">Clears stories, episodes, creators, and interactive choices.</span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-xl bg-[#0B0B0E] border border-white/8 p-3 cursor-pointer">
            <input
              type="checkbox"
              checked={options.clearEconomyRecords}
              onChange={(e) =>
                setOptions((prev) => ({ ...prev, clearEconomyRecords: e.target.checked }))
              }
              className="mt-0.5 accent-[#E5A93C]"
            />
            <span>
              <span className="font-medium text-[#F5F3EE] block">
                Clear Test Wallets &amp; Star Ledger ({counts.wallets} wallets)
              </span>
              <span className="text-[#8A857B]">
                Clears wallets, star transactions, episode unlocks, and test payment orders.
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-xl bg-[#0B0B0E] border border-white/8 p-3 cursor-pointer">
            <input
              type="checkbox"
              checked={options.clearUserActivity}
              onChange={(e) =>
                setOptions((prev) => ({ ...prev, clearUserActivity: e.target.checked }))
              }
              className="mt-0.5 accent-[#E5A93C]"
            />
            <span>
              <span className="font-medium text-[#F5F3EE] block">
                Clear Listening History, Bookmarks &amp; Sessions
              </span>
              <span className="text-[#8A857B]">
                Clears history, bookmarks, daily unlocks, user choices, creator requests, and session logs.
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-xl bg-[#0B0B0E] border border-white/8 p-3 cursor-pointer">
            <input
              type="checkbox"
              checked={options.resetSiteSettings}
              onChange={(e) =>
                setOptions((prev) => ({ ...prev, resetSiteSettings: e.target.checked }))
              }
              className="mt-0.5 accent-[#E5A93C]"
            />
            <span>
              <span className="font-medium text-[#F5F3EE] block">
                Reset Site Settings &amp; Browser Cache
              </span>
              <span className="text-[#8A857B]">
                Restores clean default banners/sections and clears local test caches.
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 rounded-xl bg-[#0B0B0E] border border-rose-500/20 p-3 cursor-pointer">
            <input
              type="checkbox"
              checked={options.clearNonAdminUsers}
              onChange={(e) =>
                setOptions((prev) => ({ ...prev, clearNonAdminUsers: e.target.checked }))
              }
              className="mt-0.5 accent-rose-500"
            />
            <span>
              <span className="font-medium text-rose-200 block">
                Also Remove Non-Admin Test User Docs ({Math.max(0, counts.users - 1)} non-admin)
              </span>
              <span className="text-[#8A857B]">
                Optional. Your own Admin account is always protected.
              </span>
            </span>
          </label>
        </div>
      </div>

      {/* Confirm Clear Audit Logs Modal */}
      {clearModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-audits-modal-title"
          data-testid="admin-clear-audits-modal"
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <form
            onSubmit={(e) => void handleConfirmClearAudits(e)}
            className="w-full max-w-md rounded-2xl bg-[#141418] border border-rose-500/35 p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <h2
                id="clear-audits-modal-title"
                className="font-display text-xl font-semibold text-[#F5F3EE]"
              >
                Clear All Audit Logs?
              </h2>
              <button
                type="button"
                disabled={clearingAudits}
                onClick={() => setClearModalOpen(false)}
                aria-label="Close"
                className="min-w-[40px] min-h-[40px] rounded-lg bg-[#0B0B0E] border border-white/10 text-[#A39E93] hover:text-[#F5F3EE] inline-flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-[#A39E93] leading-relaxed">
              This permanently deletes all {auditLogCount} audit log entries from Supabase. Type{' '}
              <strong className="text-[#F5F3EE]">CLEAR</strong> below to confirm.
            </p>
            <input
              type="text"
              data-testid="clear-audits-confirm-input"
              value={clearPhrase}
              onChange={(e) => setClearPhrase(e.target.value)}
              placeholder="Type CLEAR"
              autoFocus
              className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/15 text-sm text-[#F5F3EE] placeholder:text-[#78736A]"
            />
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={clearingAudits}
                onClick={() => setClearModalOpen(false)}
                className="min-h-[42px] px-4 rounded-xl bg-[#1C1C22] text-xs font-medium text-[#F5F3EE]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={clearingAudits || !validateResetConfirmation('audit_logs_clear', clearPhrase)}
                className="min-h-[42px] px-5 rounded-xl bg-rose-600 text-white text-xs font-semibold hover:bg-rose-500 disabled:opacity-45"
              >
                {clearingAudits ? 'Clearing…' : 'Confirm Clear Logs'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Confirm Fresh Launch Reset Modal */}
      {resetModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="fresh-reset-modal-title"
          data-testid="admin-fresh-reset-modal"
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <form
            onSubmit={(e) => void handleConfirmFreshReset(e)}
            className="w-full max-w-md rounded-2xl bg-[#141418] border border-rose-500/40 p-6 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <h2
                id="fresh-reset-modal-title"
                className="font-display text-xl font-semibold text-[#F5F3EE] flex items-center gap-2"
              >
                <AlertTriangle className="w-5 h-5 text-rose-400 shrink-0" aria-hidden="true" />
                Confirm Fresh Launch Reset
              </h2>
              <button
                type="button"
                disabled={resetting}
                onClick={() => setResetModalOpen(false)}
                aria-label="Close"
                className="min-w-[40px] min-h-[40px] rounded-lg bg-[#0B0B0E] border border-white/10 text-[#A39E93] hover:text-[#F5F3EE] inline-flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-[#A39E93] leading-relaxed">
              This permanently removes all selected test and demo tables from Supabase so your
              platform launches completely clean. Your Admin account, Genres, and Star Packages will NOT be
              deleted. Type <strong className="text-[#F5F3EE]">RESET</strong> below to continue.
            </p>

            <input
              type="text"
              data-testid="fresh-reset-confirm-input"
              value={resetPhrase}
              onChange={(e) => setResetPhrase(e.target.value)}
              placeholder="Type RESET"
              autoFocus
              className="w-full h-11 px-3.5 rounded-xl bg-[#0B0B0E] border border-white/15 text-sm text-[#F5F3EE] placeholder:text-[#78736A]"
            />

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={resetting}
                onClick={() => setResetModalOpen(false)}
                className="min-h-[42px] px-4 rounded-xl bg-[#1C1C22] text-xs font-medium text-[#F5F3EE]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={resetting || !validateResetConfirmation('fresh_launch_reset', resetPhrase)}
                className="min-h-[42px] px-5 rounded-xl bg-rose-600 text-white text-xs font-semibold hover:bg-rose-500 disabled:opacity-45"
              >
                {resetting ? 'Wiping Test Data…' : 'Wipe & Start Fresh'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
