import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type {
  AuditActionType,
  AuditLogEntry,
  Category,
  CoinPackage,
  CoinWallet,
  Creator,
  CreatorRequest,
  EconomySettings,
  Episode,
  PlatformRoleTier,
  Story,
  StoryVisibility,
  UserProfile,
} from '../../types';
import {
  getRoleDefinition,
  mapTierToDbRole,
  resolveUserRoleTier,
} from '../../utils/roleHierarchy';
import { DEFAULT_ECONOMY_SETTINGS } from '../access/episodeAccess';
import { DEFAULT_COIN_PACKAGES } from '../payments/PaymentProvider';
import { slugify } from '../studio/studioAnalytics';
import {
  buildCreatorFolderName,
  DUPLICATE_CREATOR_ERROR,
  generateUserCode,
  isValidUserCode,
  parseStructuredStoragePath,
} from '../../utils/identityRules';
import { deleteStorageObjectByPath } from '../media/storageUploadClient';
import { DEFAULT_CATEGORIES } from './defaultCategories';
import {
  mapAuditLogRow,
  mapCategoryRow,
  mapCoinPackageRow,
  mapCreatorRequestRow,
  mapCreatorRow,
  mapEconomySettingsRow,
  mapEpisodeRow,
  mapProfileRow,
  mapStoryRow,
  mapWalletRow,
  type DbRow,
} from './mappers';

export interface AdminDashboardBundle {
  users: UserProfile[];
  creatorRequests: CreatorRequest[];
  stories: Story[];
  episodes: Episode[];
  creators: Creator[];
  categories: Category[];
  wallets: CoinWallet[];
  coinPackages: CoinPackage[];
  economySettings: EconomySettings;
  auditLogs: AuditLogEntry[];
}

function requireConfigured(): void {
  if (!isSupabaseConfigured) {
    throw new Error(
      'Supabase is not configured yet. Configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY to use Admin tools.'
    );
  }
}

async function recordAdminAudit(
  actor: UserProfile,
  action: AuditActionType,
  targetCollection: string,
  targetId: string,
  summary: string
): Promise<AuditLogEntry> {
  const nowIso = new Date().toISOString();
  const id = `audit_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  await supabase.from('audit_logs').insert({
    id,
    admin_id: actor.uid,
    admin_email: actor.email || '',
    action,
    target: targetCollection,
    target_id: targetId,
    summary,
    details: {},
    created_at: nowIso,
  });

  return {
    id,
    actorUid: actor.uid,
    actorEmail: actor.email || '',
    action,
    targetCollection,
    targetId,
    summary,
    createdAt: Date.now(),
  };
}

export async function fetchAdminDashboardBundle(): Promise<AdminDashboardBundle> {
  if (!isSupabaseConfigured) {
    return {
      users: [],
      creatorRequests: [],
      stories: [],
      episodes: [],
      creators: [],
      categories: DEFAULT_CATEGORIES,
      wallets: [],
      coinPackages: DEFAULT_COIN_PACKAGES,
      economySettings: DEFAULT_ECONOMY_SETTINGS,
      auditLogs: [],
    };
  }

  const [
    profilesRes,
    sessionsRes,
    reqRes,
    storiesRes,
    episodesRes,
    creatorsRes,
    categoriesRes,
    walletsRes,
    packagesRes,
    economyRes,
    auditRes,
  ] = await Promise.all([
    supabase.from('profiles').select('*').order('created_at', { ascending: false }).limit(500),
    supabase.from('sessions').select('*').limit(500),
    supabase
      .from('creator_requests')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(200),
    supabase.from('stories').select('*').order('updated_at', { ascending: false }).limit(500),
    supabase.from('episodes').select('*').order('episode_number', { ascending: true }).limit(2000),
    supabase.from('creators').select('*').order('followers_count', { ascending: false }).limit(300),
    supabase.from('categories').select('*').order('sort_order', { ascending: true }).limit(100),
    supabase.from('wallets').select('*').limit(500),
    supabase.from('coin_packages').select('*').order('sort_order', { ascending: true }).limit(50),
    supabase.from('economy_settings').select('*').eq('id', 'economy').maybeSingle(),
    supabase
      .from('audit_logs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(250),
  ]);

  const sessionByUid = new Map<string, DbRow>();
  for (const row of (sessionsRes.data ?? []) as DbRow[]) {
    if (typeof row.user_id === 'string') {
      sessionByUid.set(row.user_id, row);
    }
  }

  const users = ((profilesRes.data ?? []) as DbRow[]).map((row) =>
    mapProfileRow(row, sessionByUid.get(String(row.id ?? '')) ?? null)
  );
  const creatorRequests = ((reqRes.data ?? []) as DbRow[]).map(mapCreatorRequestRow);
  const stories = ((storiesRes.data ?? []) as DbRow[]).map(mapStoryRow);
  const episodes = ((episodesRes.data ?? []) as DbRow[]).map(mapEpisodeRow);
  const creators = ((creatorsRes.data ?? []) as DbRow[]).map(mapCreatorRow);
  const categories = ((categoriesRes.data ?? []) as DbRow[]).map(mapCategoryRow);
  const wallets = ((walletsRes.data ?? []) as DbRow[]).map(mapWalletRow);
  const coinPackages = ((packagesRes.data ?? []) as DbRow[]).map(mapCoinPackageRow);
  const economySettings = mapEconomySettingsRow(
    (economyRes.data as DbRow | null) ?? null
  );
  const auditLogs = ((auditRes.data ?? []) as DbRow[]).map(mapAuditLogRow);

  return {
    users,
    creatorRequests,
    stories,
    episodes,
    creators,
    categories: categories.length > 0 ? categories : DEFAULT_CATEGORIES,
    wallets,
    coinPackages: coinPackages.length > 0 ? coinPackages : DEFAULT_COIN_PACKAGES,
    economySettings,
    auditLogs,
  };
}

export async function adminChangeUserRole(
  actor: UserProfile,
  target: UserProfile,
  nextTier: PlatformRoleTier,
  currentRoleDirectory?: Record<string, PlatformRoleTier>
): Promise<{ auditLog: AuditLogEntry; nextRoleDirectory: Record<string, PlatformRoleTier> }> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  const dbRole = mapTierToDbRole(nextTier);
  const prevTier = resolveUserRoleTier(target, currentRoleDirectory);

  const { error } = await supabase
    .from('profiles')
    .update({
      role: dbRole,
      updated_at: nowIso,
    })
    .eq('id', target.uid);
  if (error) throw new Error(error.message);

  // Persist the exact 4-tier role assignment inside site_settings.branding.roleDirectory
  // so Sovereign / Sutradhar / Sentinel / Voyager sync live across all devices without violating Postgres role checks.
  const { data: settingsRow } = await supabase
    .from('site_settings')
    .select('branding')
    .eq('id', 'main')
    .maybeSingle();

  const existingBranding =
    settingsRow?.branding && typeof settingsRow.branding === 'object'
      ? (settingsRow.branding as Record<string, unknown>)
      : {};
  const existingDirectory =
    existingBranding.roleDirectory && typeof existingBranding.roleDirectory === 'object'
      ? ({ ...(existingBranding.roleDirectory as Record<string, PlatformRoleTier>) })
      : ({ ...(currentRoleDirectory ?? {}) });

  if (nextTier === 'voyager') {
    delete existingDirectory[target.uid];
  } else {
    existingDirectory[target.uid] = nextTier;
  }

  const { error: settingsErr } = await supabase.from('site_settings').upsert(
    {
      id: 'main',
      branding: {
        ...existingBranding,
        roleDirectory: existingDirectory,
      },
      updated_by_uid: actor.uid,
      updated_at: nowIso,
    },
    { onConflict: 'id' }
  );
  if (settingsErr) {
    throw new Error(settingsErr.message);
  }

  const prevLabel = getRoleDefinition(prevTier).nameEn;
  const nextLabel = getRoleDefinition(nextTier).nameEn;
  const auditLog = await recordAdminAudit(
    actor,
    'user_role_change',
    'profiles',
    target.uid,
    `Changed role for ${target.displayName} (${target.email || target.uid}) from ${prevLabel} to ${nextLabel}`
  );

  return {
    auditLog,
    nextRoleDirectory: existingDirectory,
  };
}

export async function adminReviewCreatorRequest(
  actor: UserProfile,
  req: CreatorRequest,
  decision: 'approved' | 'rejected',
  reviewNote?: string
): Promise<AuditLogEntry> {
  requireConfigured();
  const nowIso = new Date().toISOString();

  if (decision === 'approved') {
    // Ensure creator studio profile exists with an immutable <slug>_<11digitUserCode> folder_slug
    const { data: existingCreator } = await supabase
      .from('creators')
      .select('id')
      .eq('owner_uid', req.userId)
      .maybeSingle();

    if (!existingCreator) {
      const { data: applicantProfile } = await supabase
        .from('profiles')
        .select('user_code')
        .eq('id', req.userId)
        .maybeSingle();
      const rawCode = (applicantProfile as { user_code?: string | null } | null)?.user_code;
      const userCode = isValidUserCode(rawCode) ? rawCode.trim() : generateUserCode();
      const folderSlug = buildCreatorFolderName(req.studioName, userCode);

      const { error: insertErr } = await supabase.from('creators').insert({
        id: `creator-${slugify(req.studioName)}-${Date.now().toString(36)}`,
        owner_uid: req.userId,
        name: req.studioName.slice(0, 100),
        handle: req.handle.slice(0, 60),
        folder_slug: folderSlug,
        bio_en: req.pitch.slice(0, 400),
        bio_hi: req.pitch.slice(0, 400),
        language: req.language,
        followers_count: 0,
        stories_count: 0,
        verified: true,
        accent_palette: '#E5A93C',
      });
      if (insertErr) {
        const msg = insertErr.message || '';
        if (insertErr.code === '23505' || msg.toLowerCase().includes('unique') || msg.toLowerCase().includes('duplicate')) {
          throw new Error(DUPLICATE_CREATOR_ERROR);
        }
        throw new Error(msg || 'Failed to create studio profile.');
      }
    }

    const { error: roleErr } = await supabase
      .from('profiles')
      .update({
        role: 'creator',
        updated_at: nowIso,
      })
      .eq('id', req.userId)
      .neq('role', 'admin');
    if (roleErr) throw new Error(roleErr.message);
  }

  const { error: reqErr } = await supabase
    .from('creator_requests')
    .update({
      status: decision,
      review_note: reviewNote?.trim() || null,
      reviewed_by_uid: actor.uid,
      updated_at: nowIso,
    })
    .eq('id', req.id);
  if (reqErr) throw new Error(reqErr.message);

  return recordAdminAudit(
    actor,
    decision === 'approved' ? 'creator_request_approve' : 'creator_request_reject',
    'creator_requests',
    req.id,
    `${decision === 'approved' ? 'Approved' : 'Rejected'} creator application for "${req.studioName}" (${req.userEmail})`
  );
}

export async function adminUpdateStoryModeration(
  actor: UserProfile,
  story: Story,
  patch: Partial<{
    visibility: StoryVisibility;
    isTrending: boolean;
    isEditorsPick: boolean;
    isPopular: boolean;
    isFeatured: boolean;
  }>,
  summary: string
): Promise<AuditLogEntry> {
  requireConfigured();
  const dbPatch: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (patch.visibility !== undefined) dbPatch.visibility = patch.visibility;
  if (patch.isTrending !== undefined) dbPatch.is_trending = patch.isTrending;
  if (patch.isEditorsPick !== undefined) dbPatch.is_editors_pick = patch.isEditorsPick;
  if (patch.isPopular !== undefined) dbPatch.is_popular = patch.isPopular;
  if (patch.isFeatured !== undefined) dbPatch.is_featured = patch.isFeatured;

  const { error } = await supabase.from('stories').update(dbPatch).eq('id', story.id);
  if (error) throw new Error(error.message);

  const action: AuditActionType =
    patch.visibility !== undefined ? 'story_visibility_change' : 'story_curation_toggle';

  return recordAdminAudit(actor, action, 'stories', story.id, summary);
}

export async function adminDeleteStory(
  actor: UserProfile,
  story: Story,
  episodeIds: string[]
): Promise<AuditLogEntry> {
  requireConfigured();
  await supabase.from('episodes').delete().eq('story_id', story.id);
  const { error } = await supabase.from('stories').delete().eq('id', story.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'story_delete',
    'stories',
    story.id,
    `Permanently deleted story "${story.title}" and ${episodeIds.length} episode(s)`
  );
}

export async function adminUpdateEpisodePrice(
  actor: UserProfile,
  episode: Episode,
  nextPriceCoins: number
): Promise<AuditLogEntry> {
  requireConfigured();
  const safePrice = Math.max(0, Math.min(100_000, Math.floor(nextPriceCoins)));
  const { error } = await supabase
    .from('episodes')
    .update({
      price_stars: safePrice,
      updated_at: new Date().toISOString(),
    })
    .eq('id', episode.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'episode_price_change',
    'episodes',
    episode.id,
    `Updated Episode ${episode.episodeNumber} "${episode.title}" price to ${safePrice} Stars`
  );
}

export async function adminUpdateStoryPriceOverride(
  actor: UserProfile,
  story: Story,
  priceOverrideCoins: number | null
): Promise<AuditLogEntry> {
  requireConfigured();
  const safeOverride =
    priceOverrideCoins === null
      ? null
      : Math.max(0, Math.min(100_000, Math.floor(priceOverrideCoins)));

  const { error } = await supabase
    .from('stories')
    .update({
      price_override_coins: safeOverride,
      updated_at: new Date().toISOString(),
    })
    .eq('id', story.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'story_price_override',
    'stories',
    story.id,
    safeOverride === null
      ? `Cleared story-level Star price override on "${story.title}"`
      : `Set story-level Star price override on "${story.title}" to ${safeOverride} Stars`
  );
}

export async function adminUpdateEconomySettings(
  actor: UserProfile,
  settings: {
    dailyFreeEnabled: boolean;
    dailyFreeLimit: number;
  }
): Promise<{ settings: EconomySettings; log: AuditLogEntry }> {
  requireConfigured();
  const safeLimit = Math.max(0, Math.min(20, Math.floor(settings.dailyFreeLimit)));
  const nowIso = new Date().toISOString();

  const { error } = await supabase.from('economy_settings').upsert(
    {
      id: 'economy',
      daily_free_enabled: Boolean(settings.dailyFreeEnabled),
      daily_free_limit: safeLimit,
      updated_by_uid: actor.uid,
      updated_at: nowIso,
    },
    { onConflict: 'id' }
  );
  if (error) throw new Error(error.message);

  const saved: EconomySettings = {
    id: 'economy',
    dailyFreeEnabled: Boolean(settings.dailyFreeEnabled),
    dailyFreeLimit: safeLimit,
    updatedAt: Date.now(),
    updatedByUid: actor.uid,
  };

  const log = await recordAdminAudit(
    actor,
    'economy_settings_update',
    'economy_settings',
    'economy',
    `Updated daily free unlocks: ${saved.dailyFreeEnabled ? `enabled (${saved.dailyFreeLimit}/day)` : 'disabled'}`
  );

  return { settings: saved, log };
}

export async function adminSaveCoinPackage(
  actor: UserProfile,
  pkg: Omit<CoinPackage, 'id'> & { id?: string },
  isEdit: boolean
): Promise<{ pkg: CoinPackage; log: AuditLogEntry }> {
  requireConfigured();
  const nowIso = new Date().toISOString();
  const id =
    isEdit && pkg.id?.trim()
      ? pkg.id.trim()
      : `pack-${slugify(pkg.name)}-${Date.now().toString(36)}`;

  const cleanCoins = Math.max(1, Math.min(1_000_000, Math.floor(Number(pkg.coins) || 10)));
  const cleanBonus = Math.max(0, Math.min(1_000_000, Math.floor(Number(pkg.bonusCoins) || 0)));
  const cleanPriceInr = Math.max(0, Math.min(1_000_000, Number(pkg.priceInr) || 0));
  const cleanSort = Math.floor(Number(pkg.sortOrder) || 0);

  const row = {
    id,
    name: pkg.name.trim().slice(0, 80),
    name_hi: (pkg.nameHi?.trim() || pkg.name.trim()).slice(0, 80),
    coins: cleanCoins,
    bonus_coins: cleanBonus,
    price_inr: cleanPriceInr,
    active: pkg.active !== false,
    sort_order: cleanSort,
    updated_at: nowIso,
  };

  const { error } = await supabase.from('coin_packages').upsert(row, { onConflict: 'id' });
  if (error) throw new Error(error.message);

  const saved: CoinPackage = {
    id,
    name: row.name,
    nameHi: row.name_hi,
    coins: cleanCoins,
    bonusCoins: cleanBonus,
    priceInr: cleanPriceInr,
    active: row.active,
    sortOrder: cleanSort,
    updatedAt: Date.now(),
  };

  const log = await recordAdminAudit(
    actor,
    isEdit ? 'coin_package_update' : 'coin_package_create',
    'coin_packages',
    id,
    `${isEdit ? 'Updated' : 'Created'} Star package "${saved.name}" (${saved.coins}+${saved.bonusCoins} Stars @ ₹${saved.priceInr})`
  );

  return { pkg: saved, log };
}

export async function adminDeleteCoinPackage(
  actor: UserProfile,
  pkg: CoinPackage
): Promise<AuditLogEntry> {
  requireConfigured();
  const { error } = await supabase.from('coin_packages').delete().eq('id', pkg.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'coin_package_delete',
    'coin_packages',
    pkg.id,
    `Deleted Star package "${pkg.name}" (${pkg.id})`
  );
}

export async function adminDeleteEpisode(
  actor: UserProfile,
  episode: Episode
): Promise<AuditLogEntry> {
  requireConfigured();

  // Best-effort cleanup of linked Backblaze B2 objects when Admin permanently deletes an episode
  const pathsToDelete = new Set<string>();
  for (const ref of [episode.mediaRef, episode.audioRef, episode.videoMediaRef]) {
    if (ref?.provider === 's3' && ref.id && parseStructuredStoragePath(ref.id)) {
      pathsToDelete.add(ref.id.trim());
    }
  }
  await Promise.allSettled(
    Array.from(pathsToDelete).map((p) => deleteStorageObjectByPath(p))
  );

  const { error } = await supabase.from('episodes').delete().eq('id', episode.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'episode_delete',
    'episodes',
    episode.id,
    `Permanently deleted Episode ${episode.episodeNumber} "${episode.title}"${
      pathsToDelete.size > 0 ? ` and removed ${pathsToDelete.size} B2 file(s)` : ''
    }`
  );
}

export async function adminToggleCreatorVerified(
  actor: UserProfile,
  creator: Creator,
  verified: boolean
): Promise<AuditLogEntry> {
  requireConfigured();
  const { error } = await supabase
    .from('creators')
    .update({
      verified,
      updated_at: new Date().toISOString(),
    })
    .eq('id', creator.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'creator_verify_toggle',
    'creators',
    creator.id,
    `${verified ? 'Verified' : 'Unverified'} creator "${creator.name}" (${creator.handle})`
  );
}

export async function adminSaveCategory(
  actor: UserProfile,
  cat: Omit<Category, 'id'> & { id?: string },
  isEdit: boolean
): Promise<AuditLogEntry> {
  requireConfigured();
  const slug = slugify(cat.slug || cat.nameEn);
  const id = isEdit && cat.id?.trim() ? cat.id.trim() : slug;
  const nowIso = new Date().toISOString();

  const { error } = await supabase.from('categories').upsert(
    {
      id,
      slug,
      name_en: cat.nameEn.trim().slice(0, 80),
      name_hi: (cat.nameHi.trim() || cat.nameEn.trim()).slice(0, 80),
      description_en: (cat.descriptionEn ?? '').trim().slice(0, 300),
      description_hi: (cat.descriptionHi ?? '').trim().slice(0, 300),
      accent_hex: (cat.accentHex ?? '#E5A93C').trim().slice(0, 20),
      sort_order: Math.floor(Number(cat.sortOrder) || 0),
      is_active: cat.isActive !== false,
      updated_at: nowIso,
    },
    { onConflict: 'id' }
  );
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    isEdit ? 'category_update' : 'category_create',
    'categories',
    id,
    `${isEdit ? 'Updated' : 'Created'} category "${cat.nameEn}" (${id})`
  );
}

export async function adminDeleteCategory(
  actor: UserProfile,
  cat: Category
): Promise<AuditLogEntry> {
  requireConfigured();
  const { error } = await supabase.from('categories').delete().eq('id', cat.id);
  if (error) throw new Error(error.message);

  return recordAdminAudit(
    actor,
    'category_delete',
    'categories',
    cat.id,
    `Deleted category "${cat.nameEn}" (${cat.id})`
  );
}
