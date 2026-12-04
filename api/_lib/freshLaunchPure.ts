export interface FreshLaunchResetOptions {
  clearAuditLogs: boolean;
  clearCatalog: boolean;
  clearEconomyRecords: boolean;
  clearUserActivity: boolean;
  clearNonAdminUsers: boolean;
  resetSiteSettings: boolean;
}

export const DEFAULT_FRESH_RESET_OPTIONS: FreshLaunchResetOptions = {
  clearAuditLogs: true,
  clearCatalog: true,
  clearEconomyRecords: true,
  clearUserActivity: true,
  clearNonAdminUsers: false,
  resetSiteSettings: true,
};

export type ResettableCollection =
  | 'auditLogs'
  | 'stories'
  | 'episodes'
  | 'creators'
  | 'interactiveChoices'
  | 'wallets'
  | 'coinTransactions'
  | 'episodeUnlocks'
  | 'paymentOrders'
  | 'listeningHistory'
  | 'bookmarks'
  | 'dailyUnlocks'
  | 'userChoices'
  | 'creatorRequests'
  | 'sessions'
  | 'users';

export function resolveResetCollections(
  options: FreshLaunchResetOptions,
  includeServerOnlyCollections: boolean
): ResettableCollection[] {
  const list: ResettableCollection[] = [];
  if (options.clearAuditLogs) {
    list.push('auditLogs');
  }
  if (options.clearCatalog) {
    list.push('episodes', 'stories', 'creators', 'interactiveChoices');
  }
  if (options.clearEconomyRecords) {
    list.push('coinTransactions', 'episodeUnlocks', 'wallets');
    if (includeServerOnlyCollections) {
      list.push('paymentOrders');
    }
  }
  if (options.clearUserActivity) {
    list.push(
      'listeningHistory',
      'bookmarks',
      'dailyUnlocks',
      'userChoices',
      'creatorRequests',
      'sessions'
    );
  }
  if (options.clearNonAdminUsers) {
    list.push('users');
  }
  return list;
}

export function isProtectedFromReset(
  collectionName: string,
  docId: string,
  actorUid: string,
  docData?: Record<string, unknown>
): boolean {
  if (collectionName === 'admins') {
    return true;
  }
  if (collectionName === 'users') {
    if (docId === actorUid) return true;
    if (docData && (docData.role === 'admin' || docData.admin === true)) {
      return true;
    }
  }
  return false;
}

export function validateResetConfirmation(
  mode: 'audit_logs_clear' | 'fresh_launch_reset',
  phrase: string
): boolean {
  const normalized = phrase.trim().toUpperCase();
  if (mode === 'audit_logs_clear') {
    return normalized === 'CLEAR';
  }
  return normalized === 'RESET';
}
