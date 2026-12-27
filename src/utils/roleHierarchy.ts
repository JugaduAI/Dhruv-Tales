import type { PlatformRoleTier, UserProfile, UserRole } from '../types';

export type AdminTabKey =
  | 'analytics'
  | 'stories'
  | 'site'
  | 'economy'
  | 'users'
  | 'requests'
  | 'creators'
  | 'categories'
  | 'storage'
  | 'audit';

export interface RoleTierDefinition {
  tier: PlatformRoleTier;
  /** 5 (Owner / Chief) down to 1 (Listener / Chaska) */
  rank: number;
  nameEn: string;
  nameHi: string;
  subtitleEn: string;
  subtitleHi: string;
  badgeClass: string;
  /** Safe value written to public.profiles.role (satisfies Postgres profiles_role_check) */
  dbRole: UserRole;
  allowedAdminTabs: AdminTabKey[];
  canManageRoles: boolean;
  canAssignChief: boolean;
  canManageSiteSettings: boolean;
  canManageEconomy: boolean;
  canDeletePermanently: boolean;
  canLaunchCleanup: boolean;
  canModerateUsers: boolean;
  canAccessStudio: boolean;
  isOwnerStudioView: boolean;
  isDeviceWarningImmune: boolean;
}

export const PLATFORM_ROLE_ORDER: PlatformRoleTier[] = [
  'chief',
  'co_chief',
  'incharge',
  'kalakaar',
  'chaska',
];

/**
 * 5 unique Dhruv Tales storytelling roles:
 * 1. Chief     (Rank 5 — Owner · Full Control + Device Warning Immune)
 * 2. Co-Chief  (Rank 4 — Co-owner · Full Access except Owner safety/wipe + Device Warning Immune)
 * 3. Incharge  (Rank 3 — Admin · Analytics, Stories, Site, Users, Requests, Creators, Categories)
 * 4. Kalakaar  (Rank 2 — Creator · Publish & watch own stories free; pays Stars for others)
 * 5. Chaska    (Rank 1 — Listener · Purchase Stars, watch & listen)
 */
export const ROLE_HIERARCHY: Record<PlatformRoleTier, RoleTierDefinition> = {
  chief: {
    tier: 'chief',
    rank: 5,
    nameEn: 'Chief',
    nameHi: 'चीफ़ (Chief)',
    subtitleEn: 'Owner — full control, roles, economy, cleanup & device immunity',
    subtitleHi: 'ओनर — पूर्ण नियंत्रण, भूमिका प्रबंधन, स्टार्स, रीसेट और डिवाइस छूट',
    badgeClass: 'bg-[#E5A93C]/20 border-[#E5A93C]/55 text-[#F3C669]',
    dbRole: 'admin',
    allowedAdminTabs: [
      'analytics',
      'stories',
      'site',
      'economy',
      'users',
      'requests',
      'creators',
      'categories',
      'storage',
      'audit',
    ],
    canManageRoles: true,
    canAssignChief: true,
    canManageSiteSettings: true,
    canManageEconomy: true,
    canDeletePermanently: true,
    canLaunchCleanup: true,
    canModerateUsers: true,
    canAccessStudio: true,
    isOwnerStudioView: true,
    isDeviceWarningImmune: true,
  },
  co_chief: {
    tier: 'co_chief',
    rank: 4,
    nameEn: 'Co-Chief',
    nameHi: 'को-चीफ़ (Co-Chief)',
    subtitleEn: 'Co-owner — full operations except Chief protection, wipes & read-only logs',
    subtitleHi: 'को-ओनर — लगभग पूर्ण नियंत्रण (ओनर सुरक्षा, रीसेट और लॉग डिलीट सुरक्षित)',
    badgeClass: 'bg-amber-400/15 border-amber-300/45 text-amber-200',
    dbRole: 'admin',
    allowedAdminTabs: [
      'analytics',
      'stories',
      'site',
      'economy',
      'users',
      'requests',
      'creators',
      'categories',
      'storage',
      'audit',
    ],
    canManageRoles: true,
    canAssignChief: false,
    canManageSiteSettings: true,
    canManageEconomy: true,
    canDeletePermanently: false,
    canLaunchCleanup: false,
    canModerateUsers: true,
    canAccessStudio: true,
    isOwnerStudioView: true,
    isDeviceWarningImmune: true,
  },
  incharge: {
    tier: 'incharge',
    rank: 3,
    nameEn: 'Incharge',
    nameHi: 'इंचार्ज (Incharge)',
    subtitleEn: 'Admin — Analytics, Stories, Site, Users, Requests, Creators & Categories',
    subtitleHi: 'एडमिन — एनालिटिक्स, कहानियाँ, साइट, यूज़र्स, अनुरोध, क्रिएटर्स और श्रेणियाँ',
    badgeClass: 'bg-indigo-500/20 border-indigo-400/50 text-indigo-200',
    dbRole: 'admin',
    allowedAdminTabs: [
      'analytics',
      'stories',
      'site',
      'users',
      'requests',
      'creators',
      'categories',
    ],
    canManageRoles: false,
    canAssignChief: false,
    canManageSiteSettings: true,
    canManageEconomy: false,
    canDeletePermanently: false,
    canLaunchCleanup: false,
    canModerateUsers: true,
    canAccessStudio: false,
    isOwnerStudioView: false,
    isDeviceWarningImmune: false,
  },
  kalakaar: {
    tier: 'kalakaar',
    rank: 2,
    nameEn: 'Kalakaar',
    nameHi: 'कलाकार (Kalakaar)',
    subtitleEn: 'Approved Creator — publish & watch own stories free; pay Stars for others',
    subtitleHi: 'क्रिएटर — अपनी कहानियाँ प्रकाशित और मुफ़्त देखें; दूसरों के लिए स्टार्स लगेंगे',
    badgeClass: 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200',
    dbRole: 'creator',
    allowedAdminTabs: [],
    canManageRoles: false,
    canAssignChief: false,
    canManageSiteSettings: false,
    canManageEconomy: false,
    canDeletePermanently: false,
    canLaunchCleanup: false,
    canModerateUsers: false,
    canAccessStudio: true,
    isOwnerStudioView: false,
    isDeviceWarningImmune: false,
  },
  chaska: {
    tier: 'chaska',
    rank: 1,
    nameEn: 'Chaska',
    nameHi: 'चस्का (Chaska)',
    subtitleEn: 'Listener — purchase Stars, watch and listen to stories',
    subtitleHi: 'श्रोता — स्टार्स खरीदें और कहानियाँ देखें-सुनें',
    badgeClass: 'bg-white/[0.06] border-white/15 text-[#D6D2C9]',
    dbRole: 'listener',
    allowedAdminTabs: [],
    canManageRoles: false,
    canAssignChief: false,
    canManageSiteSettings: false,
    canManageEconomy: false,
    canDeletePermanently: false,
    canLaunchCleanup: false,
    canModerateUsers: false,
    canAccessStudio: false,
    isOwnerStudioView: false,
    isDeviceWarningImmune: false,
  },
};

export function normalizePlatformRoleTier(value: unknown): PlatformRoleTier | null {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (v === 'chief' || v === 'sovereign') return 'chief';
  if (v === 'co_chief' || v === 'co-chief') return 'co_chief';
  if (v === 'incharge' || v === 'sutradhar' || v === 'sentinel') return 'incharge';
  if (v === 'kalakaar' || v === 'creator') return 'kalakaar';
  if (v === 'chaska' || v === 'voyager' || v === 'listener') return 'chaska';
  return null;
}

export function isValidPlatformRoleTier(value: unknown): value is PlatformRoleTier {
  return (
    value === 'chief' ||
    value === 'co_chief' ||
    value === 'incharge' ||
    value === 'kalakaar' ||
    value === 'chaska'
  );
}

export function isDeviceWarningImmuneTier(tier: PlatformRoleTier): boolean {
  return ROLE_HIERARCHY[tier].isDeviceWarningImmune;
}

/**
 * Maps a 5-tier platform role to the canonical Postgres public.profiles.role value
 * that strictly satisfies `profiles_role_check` ('listener' | 'creator' | 'admin').
 */
export function mapTierToDbRole(tier: PlatformRoleTier): UserRole {
  return ROLE_HIERARCHY[tier].dbRole;
}

/**
 * Resolves the effective 5-tier role for any user profile using both
 * their Postgres `role` column and the persisted `roleDirectory` map (including legacy aliases).
 */
export function resolveUserRoleTier(
  profile: Pick<UserProfile, 'uid' | 'role' | 'roleTier'> | null | undefined,
  roleDirectory?: Record<string, string>
): PlatformRoleTier {
  if (!profile) return 'chaska';

  if (profile.role === 'listener') {
    return 'chaska';
  }

  const mapped = normalizePlatformRoleTier(roleDirectory?.[profile.uid]);
  if (profile.role === 'admin') {
    if (mapped && (mapped === 'chief' || mapped === 'co_chief' || mapped === 'incharge')) {
      return mapped;
    }
    const profileTier = normalizePlatformRoleTier(profile.roleTier);
    if (profileTier && (profileTier === 'chief' || profileTier === 'co_chief' || profileTier === 'incharge')) {
      return profileTier;
    }
    // Existing Postgres admins without a lower override default to full-control Chief (Owner)
    return 'chief';
  }

  // Postgres role === 'creator' always resolves to Kalakaar unless explicitly elevated (never happens for DB creator)
  if (profile.role === 'creator') {
    return 'kalakaar';
  }

  return 'chaska';
}

export function getRoleDefinition(tier: PlatformRoleTier): RoleTierDefinition {
  return ROLE_HIERARCHY[tier];
}

export function getRoleLabel(tier: PlatformRoleTier, lang: string): string {
  const def = ROLE_HIERARCHY[tier];
  return lang === 'hi' ? def.nameHi : def.nameEn;
}

export function canAccessAdminPanel(
  profile: Pick<UserProfile, 'uid' | 'role' | 'roleTier' | 'banned' | 'isDisabled'> | null | undefined,
  roleDirectory?: Record<string, string>
): boolean {
  if (!profile || profile.banned || profile.isDisabled) return false;
  const tier = resolveUserRoleTier(profile, roleDirectory);
  return ROLE_HIERARCHY[tier].allowedAdminTabs.length > 0;
}

export function canAccessCreatorStudio(
  profile: Pick<UserProfile, 'uid' | 'role' | 'roleTier' | 'banned' | 'isDisabled'> | null | undefined,
  roleDirectory?: Record<string, string>
): boolean {
  if (!profile || profile.banned || profile.isDisabled) return false;
  if (profile.role === 'creator') return true;
  const tier = resolveUserRoleTier(profile, roleDirectory);
  return ROLE_HIERARCHY[tier].canAccessStudio;
}

export function getAllowedAdminTabsForTier(tier: PlatformRoleTier): AdminTabKey[] {
  return ROLE_HIERARCHY[tier].allowedAdminTabs;
}

export function getAssignableRoleTiersForActor(actorTier: PlatformRoleTier): PlatformRoleTier[] {
  if (actorTier === 'chief') {
    return ['chief', 'co_chief', 'incharge', 'kalakaar', 'chaska'];
  }
  if (actorTier === 'co_chief') {
    return ['co_chief', 'incharge', 'kalakaar', 'chaska'];
  }
  return [];
}

/**
 * Chief may manage all roles (except demoting self).
 * Co-Chief may manage Incharge, Kalakaar, and Chaska (cannot modify Chief or assign Chief).
 */
export function canActorChangeUserRole(
  actorTier: PlatformRoleTier,
  actorUid: string,
  targetUid: string,
  targetTier?: PlatformRoleTier,
  nextTier?: PlatformRoleTier
): boolean {
  const actorDef = ROLE_HIERARCHY[actorTier];
  if (!actorDef.canManageRoles) return false;
  if (actorUid === targetUid) return false;
  if (!actorDef.canAssignChief) {
    if (targetTier === 'chief') return false;
    if (nextTier === 'chief') return false;
  }
  return true;
}

/**
 * Moderation actions (ban, unban, force logout, reset warnings) require strictly higher rank
 * than the target user, and never allow self-banning.
 */
export function canActorModerateUser(
  actorTier: PlatformRoleTier,
  targetTier: PlatformRoleTier,
  actorUid: string,
  targetUid: string
): boolean {
  if (actorUid === targetUid) return false;
  const actorDef = ROLE_HIERARCHY[actorTier];
  if (!actorDef.canModerateUsers) return false;
  return actorDef.rank > ROLE_HIERARCHY[targetTier].rank;
}
