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
  /** 4 (highest / full control) down to 1 (standard listener) */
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
  canManageSiteSettings: boolean;
  canManageEconomy: boolean;
  canDeletePermanently: boolean;
  canModerateUsers: boolean;
  canAccessStudio: boolean;
}

export const PLATFORM_ROLE_ORDER: PlatformRoleTier[] = [
  'sovereign',
  'sutradhar',
  'sentinel',
  'voyager',
];

/**
 * 4 unique Dhruv Tales storytelling roles with strictly decreasing platform access:
 * 1. Sovereign  (Rank 4 — Owner · Full Control)
 * 2. Sutradhar  (Rank 3 — Manager · Catalog, Creators & Studio)
 * 3. Sentinel   (Rank 2 — Moderator · Trust, Safety & Reviews)
 * 4. Voyager    (Rank 1 — User · Listener & Explorer)
 */
export const ROLE_HIERARCHY: Record<PlatformRoleTier, RoleTierDefinition> = {
  sovereign: {
    tier: 'sovereign',
    rank: 4,
    nameEn: 'Sovereign',
    nameHi: 'सम्राट (Sovereign)',
    subtitleEn: 'Full platform control, roles, economy & site governance',
    subtitleHi: 'पूर्ण नियंत्रण, भूमिका प्रबंधन, स्टार्स और साइट सेटिंग्स',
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
    canManageSiteSettings: true,
    canManageEconomy: true,
    canDeletePermanently: true,
    canModerateUsers: true,
    canAccessStudio: true,
  },
  sutradhar: {
    tier: 'sutradhar',
    rank: 3,
    nameEn: 'Sutradhar',
    nameHi: 'सूत्रधार (Sutradhar)',
    subtitleEn: 'Catalog, creators, categories, analytics & studio lead',
    subtitleHi: 'कहानियाँ, क्रिएटर्स, श्रेणियाँ, एनालिटिक्स और स्टूडियो प्रबंधन',
    badgeClass: 'bg-indigo-500/20 border-indigo-400/50 text-indigo-200',
    dbRole: 'admin',
    allowedAdminTabs: ['analytics', 'stories', 'requests', 'creators', 'categories'],
    canManageRoles: false,
    canManageSiteSettings: false,
    canManageEconomy: false,
    canDeletePermanently: false,
    canModerateUsers: false,
    canAccessStudio: true,
  },
  sentinel: {
    tier: 'sentinel',
    rank: 2,
    nameEn: 'Sentinel',
    nameHi: 'प्रहरी (Sentinel)',
    subtitleEn: 'Content moderation, creator reviews & user safety',
    subtitleHi: 'कंटेंट मॉडरेशन, क्रिएटर अनुरोध और यूज़र सुरक्षा',
    badgeClass: 'bg-emerald-500/20 border-emerald-400/50 text-emerald-200',
    dbRole: 'admin',
    allowedAdminTabs: ['stories', 'users', 'requests'],
    canManageRoles: false,
    canManageSiteSettings: false,
    canManageEconomy: false,
    canDeletePermanently: false,
    canModerateUsers: true,
    canAccessStudio: false,
  },
  voyager: {
    tier: 'voyager',
    rank: 1,
    nameEn: 'Voyager',
    nameHi: 'यात्री (Voyager)',
    subtitleEn: 'Standard listener & story explorer access',
    subtitleHi: 'सामान्य श्रोता और कहानी एक्सप्लोरर पहुँच',
    badgeClass: 'bg-white/[0.06] border-white/15 text-[#D6D2C9]',
    dbRole: 'listener',
    allowedAdminTabs: [],
    canManageRoles: false,
    canManageSiteSettings: false,
    canManageEconomy: false,
    canDeletePermanently: false,
    canModerateUsers: false,
    canAccessStudio: false,
  },
};

export function isValidPlatformRoleTier(value: unknown): value is PlatformRoleTier {
  return (
    value === 'sovereign' ||
    value === 'sutradhar' ||
    value === 'sentinel' ||
    value === 'voyager'
  );
}

/**
 * Maps a 4-tier platform role to the canonical Postgres public.profiles.role value
 * that strictly satisfies `profiles_role_check` ('listener' | 'creator' | 'admin').
 */
export function mapTierToDbRole(tier: PlatformRoleTier): UserRole {
  return ROLE_HIERARCHY[tier].dbRole;
}

/**
 * Resolves the effective 4-tier role for any user profile using both
 * their Postgres `role` column and the persisted `roleDirectory` map.
 */
export function resolveUserRoleTier(
  profile: Pick<UserProfile, 'uid' | 'role' | 'roleTier'> | null | undefined,
  roleDirectory?: Record<string, PlatformRoleTier>
): PlatformRoleTier {
  if (!profile) return 'voyager';

  if (profile.role === 'listener') {
    return 'voyager';
  }

  const mapped = roleDirectory?.[profile.uid];
  if (profile.role === 'admin') {
    if (mapped && isValidPlatformRoleTier(mapped) && mapped !== 'voyager') {
      return mapped;
    }
    if (profile.roleTier && isValidPlatformRoleTier(profile.roleTier) && profile.roleTier !== 'voyager') {
      return profile.roleTier;
    }
    // Existing Postgres admins without a lower override default to full-control Sovereign
    return 'sovereign';
  }

  // Approved creator accounts stay Voyager in admin hierarchy unless promoted
  if (mapped && isValidPlatformRoleTier(mapped)) {
    return mapped;
  }
  return 'voyager';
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
  roleDirectory?: Record<string, PlatformRoleTier>
): boolean {
  if (!profile || profile.banned || profile.isDisabled) return false;
  const tier = resolveUserRoleTier(profile, roleDirectory);
  return ROLE_HIERARCHY[tier].allowedAdminTabs.length > 0;
}

export function canAccessCreatorStudio(
  profile: Pick<UserProfile, 'uid' | 'role' | 'roleTier' | 'banned' | 'isDisabled'> | null | undefined,
  roleDirectory?: Record<string, PlatformRoleTier>
): boolean {
  if (!profile || profile.banned || profile.isDisabled) return false;
  if (profile.role === 'creator') return true;
  const tier = resolveUserRoleTier(profile, roleDirectory);
  return ROLE_HIERARCHY[tier].canAccessStudio;
}

export function getAllowedAdminTabsForTier(tier: PlatformRoleTier): AdminTabKey[] {
  return ROLE_HIERARCHY[tier].allowedAdminTabs;
}

/**
 * Only Sovereign (Owner) may change platform roles, and cannot demote themselves accidentally.
 */
export function canActorChangeUserRole(
  actorTier: PlatformRoleTier,
  actorUid: string,
  targetUid: string
): boolean {
  if (!ROLE_HIERARCHY[actorTier].canManageRoles) return false;
  if (actorUid === targetUid) return false;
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
