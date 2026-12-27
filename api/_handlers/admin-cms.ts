import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import type {
  AuditActionType,
  ContentLanguage,
  CoverTheme,
  StoryFormat,
  StoryVisibility,
} from '../../src/types/index.js';
import {
  requireAdmin,
  sendAuthErrorResponse,
  writeAuditLog,
} from '../_lib/auth.js';
import { applyCorsHeaders } from '../_lib/cors.js';
import {
  DEFAULT_FRESH_RESET_OPTIONS,
  resolveResetCollections,
  validateResetConfirmation,
  type FreshLaunchResetOptions,
  type ResettableCollection,
} from '../_lib/freshLaunchPure.js';
import {
  DEFAULT_SITE_SETTINGS,
  sanitizeSafeUrl,
  sanitizeSiteSettings,
} from '../_lib/siteSettingsPure.js';

function parseBody(req: VercelRequest): Record<string, unknown> {
  if (!req.body) return {};
  if (typeof req.body === 'string') {
    try {
      return JSON.parse(req.body) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  return req.body as Record<string, unknown>;
}

function slugifyId(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'item'
  );
}

function isValidRecordId(id: string): boolean {
  return typeof id === 'string' && id.length >= 1 && id.length <= 160 && !id.includes('/');
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RESET_TABLE_MAP: Partial<Record<ResettableCollection, string>> = {
  auditLogs: 'audit_logs',
  stories: 'stories',
  episodes: 'episodes',
  creators: 'creators',
  interactiveChoices: 'story_choices',
  wallets: 'wallets',
  coinTransactions: 'transactions',
  episodeUnlocks: 'unlocks',
  listeningHistory: 'listening_history',
  bookmarks: 'bookmarks',
  dailyUnlocks: 'daily_unlocks',
  userChoices: 'story_choices',
  creatorRequests: 'creator_requests',
  sessions: 'sessions',
};

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/admin/cms.' });
    return;
  }

  try {
    const auth = await requireAdmin(req);
    const { supabase, uid: actorUid, email: actorEmail } = auth;

    const body = parseBody(req);
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    const payload =
      body.payload && typeof body.payload === 'object'
        ? (body.payload as Record<string, unknown>)
        : {};
    const nowIso = new Date().toISOString();

    // 1. Save Site Settings
    if (action === 'site_settings_save') {
      const sanitized = sanitizeSiteSettings(payload.settings);
      const summary =
        typeof payload.summary === 'string' && payload.summary.trim()
          ? payload.summary.trim()
          : 'Updated site settings, homepage layout, branding, or legal content';

      const { error: upsertErr } = await supabase.from('site_settings').upsert(
        {
          id: 'main',
          branding: sanitized.branding,
          footer: sanitized.footer,
          hero_banners: sanitized.heroBanners,
          homepage_sections: sanitized.homepageSections,
          languages: sanitized.languages,
          default_language: sanitized.defaultLanguage,
          legal_pages: sanitized.legalPages,
          updated_by_uid: actorUid,
          updated_at: nowIso,
        },
        { onConflict: 'id' }
      );
      if (upsertErr) throw new Error(upsertErr.message);

      await writeAuditLog(supabase, {
        adminId: actorUid,
        adminEmail: actorEmail,
        action: 'site_settings_update' as AuditActionType,
        target: 'site_settings',
        targetId: 'main',
        summary,
      });

      res.status(200).json({
        ok: true,
        settings: { ...sanitized, updatedAt: Date.now(), updatedByUid: actorUid },
      });
      return;
    }

    // 2. Story Create / Update
    if (action === 'story_create' || action === 'story_update') {
      const isEdit = action === 'story_update';
      const title = String(payload.title ?? '').trim().slice(0, 140);
      const titleHi = (String(payload.titleHi ?? '').trim() || title).slice(0, 140);
      const synopsis = String(payload.synopsis ?? '').trim().slice(0, 1200);
      const synopsisHi = (String(payload.synopsisHi ?? '').trim() || synopsis).slice(0, 1200);
      if (!title || !synopsis) {
        res.status(400).json({ code: 'invalid_story', error: 'Title and synopsis are required.' });
        return;
      }

      const id = isEdit
        ? String(payload.id ?? '').trim()
        : `story-${slugifyId(title)}-${crypto.randomBytes(2).toString('hex')}`;
      if (!isValidRecordId(id)) {
        res.status(400).json({ code: 'invalid_id', error: 'Invalid story ID.' });
        return;
      }

      const genreId = String(payload.genreId ?? 'mythology').trim().slice(0, 64);
      const creatorId = String(payload.creatorId ?? 'creator-admin').trim().slice(0, 64);
      const creatorName = String(payload.creatorName ?? 'Dhruv Tales Studio').trim().slice(0, 100);
      const rawOwner = String(payload.creatorOwnerUid ?? actorUid).trim();
      const creatorOwnerUid = UUID_REGEX.test(rawOwner) ? rawOwner : actorUid;
      const language = (['en', 'hi', 'bilingual'].includes(String(payload.language))
        ? payload.language
        : 'bilingual') as ContentLanguage;
      const visibility = (['published', 'draft', 'archived'].includes(String(payload.visibility))
        ? payload.visibility
        : 'published') as StoryVisibility;
      const format = (['audio', 'video', 'hybrid'].includes(String(payload.format))
        ? payload.format
        : 'audio') as StoryFormat;
      const coverTheme = String(payload.coverTheme ?? 'mythology-gold').slice(0, 40) as CoverTheme;
      const coverUrl = sanitizeSafeUrl(payload.coverUrl) ?? null;
      const backdropUrl = sanitizeSafeUrl(payload.backdropUrl) ?? null;
      const priceOverrideCoins =
        payload.priceOverrideCoins === null ||
        payload.priceOverrideCoins === '' ||
        payload.priceOverrideCoins === undefined
          ? null
          : Math.max(0, Math.min(100_000, Math.floor(Number(payload.priceOverrideCoins) || 0)));

      if (isEdit) {
        const { error: updErr } = await supabase
          .from('stories')
          .update({
            title,
            title_hi: titleHi,
            synopsis,
            synopsis_hi: synopsisHi,
            genre_id: genreId,
            language,
            creator_id: creatorId,
            creator_name: creatorName,
            cover_theme: coverTheme,
            cover_url: coverUrl,
            backdrop_url: backdropUrl,
            visibility,
            format,
            is_interactive: Boolean(payload.isInteractive),
            is_trending: Boolean(payload.isTrending),
            is_editors_pick: Boolean(payload.isEditorsPick),
            is_popular: Boolean(payload.isPopular),
            is_featured: Boolean(payload.isFeatured),
            price_override_coins: priceOverrideCoins,
            updated_at: nowIso,
          })
          .eq('id', id);
        if (updErr) throw new Error(updErr.message);
      } else {
        const { error: insErr } = await supabase.from('stories').insert({
          id,
          slug: slugifyId(title),
          title,
          title_hi: titleHi,
          synopsis,
          synopsis_hi: synopsisHi,
          genre_id: genreId,
          language,
          creator_id: creatorId,
          creator_owner_uid: creatorOwnerUid,
          creator_name: creatorName,
          cover_url: coverUrl,
          backdrop_url: backdropUrl,
          cover_theme: coverTheme,
          rating: 4.8,
          total_plays: 0,
          episode_count: 0,
          is_trending: Boolean(payload.isTrending),
          is_editors_pick: Boolean(payload.isEditorsPick),
          is_popular: Boolean(payload.isPopular),
          is_featured: Boolean(payload.isFeatured),
          visibility,
          format,
          is_interactive: Boolean(payload.isInteractive),
          price_override_coins: priceOverrideCoins,
          is_deleted: false,
          deleted_at: null,
          deleted_by_uid: null,
          published_at: nowIso,
          created_at: nowIso,
          updated_at: nowIso,
        });
        if (insErr) throw new Error(insErr.message);
      }

      await writeAuditLog(supabase, {
        adminId: actorUid,
        adminEmail: actorEmail,
        action: (isEdit ? 'story_update' : 'story_create') as AuditActionType,
        target: 'stories',
        targetId: id,
        summary: `${isEdit ? 'Updated' : 'Created'} story "${title}" (${visibility})`,
      });

      res.status(200).json({ ok: true, id });
      return;
    }

    // 3. Story Soft-Delete / Restore / Hard-Delete
    if (
      action === 'story_soft_delete' ||
      action === 'story_restore' ||
      action === 'story_hard_delete'
    ) {
      const id = String(payload.id ?? '').trim();
      const title = String(payload.title ?? id).trim().slice(0, 140);
      if (!isValidRecordId(id)) {
        res.status(400).json({ code: 'invalid_id', error: 'Invalid story ID.' });
        return;
      }

      if (action === 'story_soft_delete') {
        await supabase
          .from('stories')
          .update({
            is_deleted: true,
            visibility: 'archived',
            deleted_at: nowIso,
            deleted_by_uid: actorUid,
            updated_at: nowIso,
          })
          .eq('id', id);

        await supabase
          .from('episodes')
          .update({
            is_deleted: true,
            deleted_at: nowIso,
            deleted_by_uid: actorUid,
          })
          .eq('story_id', id);

        await writeAuditLog(supabase, {
          adminId: actorUid,
          adminEmail: actorEmail,
          action: 'story_soft_delete',
          target: 'stories',
          targetId: id,
          summary: `Moved story "${title}" to Trash (restorable)`,
        });
        res.status(200).json({ ok: true, id });
        return;
      }

      if (action === 'story_restore') {
        await supabase
          .from('stories')
          .update({
            is_deleted: false,
            visibility: 'draft',
            deleted_at: null,
            deleted_by_uid: null,
            updated_at: nowIso,
          })
          .eq('id', id);

        await supabase
          .from('episodes')
          .update({
            is_deleted: false,
            deleted_at: null,
            deleted_by_uid: null,
          })
          .eq('story_id', id);

        await writeAuditLog(supabase, {
          adminId: actorUid,
          adminEmail: actorEmail,
          action: 'story_restore',
          target: 'stories',
          targetId: id,
          summary: `Restored story "${title}" from Trash as draft`,
        });
        res.status(200).json({ ok: true, id });
        return;
      }

      await supabase.from('episodes').delete().eq('story_id', id);
      await supabase.from('stories').delete().eq('id', id);

      await writeAuditLog(supabase, {
        adminId: actorUid,
        adminEmail: actorEmail,
        action: 'story_delete',
        target: 'stories',
        targetId: id,
        summary: `Permanently deleted story "${title}"`,
      });
      res.status(200).json({ ok: true, id });
      return;
    }

    // 4. Episode Create / Update / Soft-Delete / Restore / Hard-Delete
    if (
      action === 'episode_create' ||
      action === 'episode_update' ||
      action === 'episode_soft_delete' ||
      action === 'episode_restore' ||
      action === 'episode_hard_delete'
    ) {
      if (action === 'episode_create' || action === 'episode_update') {
        const isEdit = action === 'episode_update';
        const storyId = String(payload.storyId ?? '').trim();
        const title = String(payload.title ?? '').trim().slice(0, 160);
        const titleHi = (String(payload.titleHi ?? '').trim() || title).slice(0, 160);
        if (!isValidRecordId(storyId) || !title) {
          res.status(400).json({ code: 'invalid_episode', error: 'storyId and title are required.' });
          return;
        }
        const id = isEdit
          ? String(payload.id ?? '').trim()
          : `ep-${storyId.slice(0, 24)}-${crypto.randomBytes(3).toString('hex')}`;
        if (!isValidRecordId(id)) {
          res.status(400).json({ code: 'invalid_id', error: 'Invalid episode ID.' });
          return;
        }

        const episodeNumber = Math.max(1, Math.min(500, Math.floor(Number(payload.episodeNumber) || 1)));
        const durationSec = Math.max(10, Math.min(86400, Math.floor(Number(payload.durationSec) || 180)));
        const priceStars = Math.max(0, Math.min(100_000, Math.floor(Number(payload.priceCoins) || 0)));
        const description = String(payload.description ?? '').trim().slice(0, 600);
        const descriptionHi = (String(payload.descriptionHi ?? '').trim() || description).slice(0, 600);
        const provider = payload.provider === 's3' ? 's3' : 'demo';
        const mediaId = String(payload.mediaId ?? id).trim().slice(0, 320) || id;
        const mediaType = payload.mediaType === 'video' ? 'video' : 'audio';
        const videoObjectPath =
          typeof payload.videoObjectPath === 'string'
            ? payload.videoObjectPath.trim().slice(0, 320)
            : '';

        const mediaRef = { provider, id: mediaId, type: mediaType };
        const videoMediaRef = videoObjectPath
          ? { provider: 's3', id: videoObjectPath, type: 'video' }
          : mediaType === 'video'
            ? mediaRef
            : null;

        if (isEdit) {
          const { error: updErr } = await supabase
            .from('episodes')
            .update({
              episode_number: episodeNumber,
              title,
              title_hi: titleHi,
              description,
              description_hi: descriptionHi,
              duration_sec: durationSec,
              price_stars: priceStars,
              media_ref: mediaRef,
              ...(mediaType === 'audio' ? { audio_ref: mediaRef } : {}),
              ...(videoMediaRef ? { video_media_ref: videoMediaRef } : {}),
            })
            .eq('id', id);
          if (updErr) throw new Error(updErr.message);
        } else {
          const { data: storyRow } = await supabase
            .from('stories')
            .select('creator_owner_uid, episode_count')
            .eq('id', storyId)
            .maybeSingle();

          const ownerCandidate =
            typeof storyRow?.creator_owner_uid === 'string' ? storyRow.creator_owner_uid : actorUid;
          const creatorOwnerUid = UUID_REGEX.test(ownerCandidate) ? ownerCandidate : actorUid;

          const { error: insErr } = await supabase.from('episodes').insert({
            id,
            story_id: storyId,
            creator_owner_uid: creatorOwnerUid,
            episode_number: episodeNumber,
            title,
            title_hi: titleHi,
            description,
            description_hi: descriptionHi,
            duration_sec: durationSec,
            price_stars: priceStars,
            media_ref: mediaRef,
            audio_ref: mediaType === 'audio' ? mediaRef : null,
            video_media_ref: videoMediaRef,
            is_deleted: false,
            deleted_at: null,
            deleted_by_uid: null,
            published_at: nowIso,
            created_at: nowIso,
          });
          if (insErr) throw new Error(insErr.message);

          if (storyRow) {
            await supabase
              .from('stories')
              .update({
                episode_count: Number(storyRow.episode_count ?? 0) + 1,
                updated_at: nowIso,
              })
              .eq('id', storyId);
          }
        }

        await writeAuditLog(supabase, {
          adminId: actorUid,
          adminEmail: actorEmail,
          action: (isEdit ? 'episode_update' : 'episode_create') as AuditActionType,
          target: 'episodes',
          targetId: id,
          summary: `${isEdit ? 'Updated' : 'Created'} Episode ${episodeNumber} "${title}" (${priceStars} stars)`,
        });
        res.status(200).json({ ok: true, id });
        return;
      }

      const id = String(payload.id ?? '').trim();
      const title = String(payload.title ?? id).trim().slice(0, 160);
      if (!isValidRecordId(id)) {
        res.status(400).json({ code: 'invalid_id', error: 'Invalid episode ID.' });
        return;
      }

      if (action === 'episode_soft_delete') {
        await supabase
          .from('episodes')
          .update({
            is_deleted: true,
            deleted_at: nowIso,
            deleted_by_uid: actorUid,
          })
          .eq('id', id);

        await writeAuditLog(supabase, {
          adminId: actorUid,
          adminEmail: actorEmail,
          action: 'episode_soft_delete',
          target: 'episodes',
          targetId: id,
          summary: `Moved episode "${title}" to Trash (restorable)`,
        });
        res.status(200).json({ ok: true, id });
        return;
      }

      if (action === 'episode_restore') {
        await supabase
          .from('episodes')
          .update({
            is_deleted: false,
            deleted_at: null,
            deleted_by_uid: null,
          })
          .eq('id', id);

        await writeAuditLog(supabase, {
          adminId: actorUid,
          adminEmail: actorEmail,
          action: 'episode_restore',
          target: 'episodes',
          targetId: id,
          summary: `Restored episode "${title}" from Trash`,
        });
        res.status(200).json({ ok: true, id });
        return;
      }

      await supabase.from('episodes').delete().eq('id', id);
      await writeAuditLog(supabase, {
        adminId: actorUid,
        adminEmail: actorEmail,
        action: 'episode_delete',
        target: 'episodes',
        targetId: id,
        summary: `Permanently deleted episode "${title}"`,
      });
      res.status(200).json({ ok: true, id });
      return;
    }

    // 5. Creator Create / Update / Delete
    if (action === 'creator_create' || action === 'creator_update' || action === 'creator_delete') {
      if (action === 'creator_delete') {
        const id = String(payload.id ?? '').trim();
        const name = String(payload.name ?? id).trim().slice(0, 100);
        if (!isValidRecordId(id)) {
          res.status(400).json({ code: 'invalid_id', error: 'Invalid creator ID.' });
          return;
        }
        const { data: existingCreator } = await supabase
          .from('creators')
          .select('owner_uid')
          .eq('id', id)
          .maybeSingle();
        const ownerUid =
          typeof existingCreator?.owner_uid === 'string' && existingCreator.owner_uid.trim()
            ? existingCreator.owner_uid.trim()
            : '';

        const { error: delErr } = await supabase.from('creators').delete().eq('id', id);
        if (delErr) throw new Error(delErr.message);

        let demotedOwner = false;
        if (ownerUid && UUID_REGEX.test(ownerUid)) {
          const { count: remainingCount } = await supabase
            .from('creators')
            .select('id', { count: 'exact', head: true })
            .eq('owner_uid', ownerUid);

          if ((remainingCount ?? 0) === 0) {
            const { data: ownerProfile } = await supabase
              .from('profiles')
              .select('role')
              .eq('id', ownerUid)
              .maybeSingle();

            if (ownerProfile?.role === 'creator') {
              await supabase
                .from('profiles')
                .update({ role: 'listener', updated_at: new Date().toISOString() })
                .eq('id', ownerUid)
                .eq('role', 'creator');

              const { data: settingsRow } = await supabase
                .from('site_settings')
                .select('branding')
                .eq('id', 'main')
                .maybeSingle();
              if (settingsRow?.branding && typeof settingsRow.branding === 'object') {
                const branding = settingsRow.branding as Record<string, unknown>;
                const dir =
                  branding.roleDirectory && typeof branding.roleDirectory === 'object'
                    ? ({ ...(branding.roleDirectory as Record<string, unknown>) })
                    : null;
                if (dir && ownerUid in dir) {
                  delete dir[ownerUid];
                  await supabase
                    .from('site_settings')
                    .update({
                      branding: { ...branding, roleDirectory: dir },
                      updated_at: new Date().toISOString(),
                    })
                    .eq('id', 'main');
                }
              }
              demotedOwner = true;
            }
          }
        }

        await writeAuditLog(supabase, {
          adminId: actorUid,
          adminEmail: actorEmail,
          action: 'creator_delete',
          target: 'creators',
          targetId: id,
          summary: demotedOwner
            ? `Deleted creator profile "${name}" (${id}) and revoked Studio access (demoted owner to Chaska)`
            : `Deleted creator profile "${name}" (${id})`,
        });
        res.status(200).json({ ok: true, id, demotedOwner });
        return;
      }

      const isEdit = action === 'creator_update';
      const name = String(payload.name ?? '').trim().slice(0, 100);
      const rawHandle = String(payload.handle ?? '').trim();
      const handle = (rawHandle.startsWith('@') ? rawHandle : `@${rawHandle || slugifyId(name)}`).slice(0, 60);
      if (!name) {
        res.status(400).json({ code: 'invalid_creator', error: 'Creator name is required.' });
        return;
      }
      const id = isEdit
        ? String(payload.id ?? '').trim()
        : `creator-${slugifyId(name)}-${crypto.randomBytes(2).toString('hex')}`;
      if (!isValidRecordId(id)) {
        res.status(400).json({ code: 'invalid_id', error: 'Invalid creator ID.' });
        return;
      }
      const language = (['en', 'hi', 'bilingual'].includes(String(payload.language))
        ? payload.language
        : 'bilingual') as ContentLanguage;
      const bioEn = String(payload.bioEn ?? '').trim().slice(0, 400);
      const bioHi = (String(payload.bioHi ?? '').trim() || bioEn).slice(0, 400);
      const rawOwner = String(payload.ownerUid ?? actorUid).trim();
      const ownerUid = UUID_REGEX.test(rawOwner) ? rawOwner : actorUid;
      const accentPalette = String(payload.accentPalette ?? '#E5A93C').trim().slice(0, 40);

      if (isEdit) {
        const { error: updErr } = await supabase
          .from('creators')
          .update({
            name,
            handle,
            bio_en: bioEn,
            bio_hi: bioHi,
            language,
            verified: Boolean(payload.verified),
            accent_palette: accentPalette,
          })
          .eq('id', id);
        if (updErr) throw new Error(updErr.message);
      } else {
        const { error: insErr } = await supabase.from('creators').insert({
          id,
          owner_uid: ownerUid,
          name,
          handle,
          bio_en: bioEn,
          bio_hi: bioHi,
          language,
          followers_count: 0,
          stories_count: 0,
          verified: Boolean(payload.verified),
          accent_palette: accentPalette,
        });
        if (insErr) throw new Error(insErr.message);
      }

      await writeAuditLog(supabase, {
        adminId: actorUid,
        adminEmail: actorEmail,
        action: (isEdit ? 'creator_update' : 'creator_create') as AuditActionType,
        target: 'creators',
        targetId: id,
        summary: `${isEdit ? 'Updated' : 'Created'} creator "${name}" (${handle})`,
      });
      res.status(200).json({ ok: true, id });
      return;
    }

    // 6. Admin User Profile Edit (displayName / bio)
    if (action === 'user_update') {
      const targetUid = String(payload.uid ?? '').trim();
      const displayName = String(payload.displayName ?? '').trim().slice(0, 80);
      const bio = String(payload.bio ?? '').trim().slice(0, 300);
      if (!UUID_REGEX.test(targetUid) || !displayName) {
        res.status(400).json({ code: 'invalid_user', error: 'Valid uid and displayName are required.' });
        return;
      }

      const { error: updErr } = await supabase
        .from('profiles')
        .update({
          display_name: displayName,
          bio,
          updated_at: nowIso,
        })
        .eq('id', targetUid);
      if (updErr) throw new Error(updErr.message);

      await writeAuditLog(supabase, {
        adminId: actorUid,
        adminEmail: actorEmail,
        action: 'user_profile_admin_update',
        target: 'profiles',
        targetId: targetUid,
        summary: `Updated user profile (${targetUid}) displayName to "${displayName}"`,
      });
      res.status(200).json({ ok: true, uid: targetUid });
      return;
    }

    // 7. Clear All Audit Logs
    if (action === 'audit_logs_clear') {
      const confirmPhrase = String(payload.confirmPhrase ?? '');
      if (!validateResetConfirmation('audit_logs_clear', confirmPhrase)) {
        res.status(400).json({
          code: 'confirmation_required',
          error: 'Type CLEAR to confirm wiping all audit logs.',
        });
        return;
      }

      const { count } = await supabase
        .from('audit_logs')
        .select('id', { count: 'exact', head: true });
      await supabase.from('audit_logs').delete().neq('id', '00000000-0000-0000-0000-000000000000');

      res.status(200).json({ ok: true, deleted: count ?? 0 });
      return;
    }

    // 8. Fresh Launch Reset (preserves active Admin and all admin accounts)
    if (action === 'fresh_launch_reset') {
      const confirmPhrase = String(payload.confirmPhrase ?? '');
      if (!validateResetConfirmation('fresh_launch_reset', confirmPhrase)) {
        res.status(400).json({
          code: 'confirmation_required',
          error: 'Type RESET to confirm wiping test and demo data.',
        });
        return;
      }

      const rawOpts =
        payload.options && typeof payload.options === 'object'
          ? (payload.options as Partial<FreshLaunchResetOptions>)
          : {};
      const options: FreshLaunchResetOptions = {
        clearAuditLogs:
          typeof rawOpts.clearAuditLogs === 'boolean'
            ? rawOpts.clearAuditLogs
            : DEFAULT_FRESH_RESET_OPTIONS.clearAuditLogs,
        clearCatalog:
          typeof rawOpts.clearCatalog === 'boolean'
            ? rawOpts.clearCatalog
            : DEFAULT_FRESH_RESET_OPTIONS.clearCatalog,
        clearEconomyRecords:
          typeof rawOpts.clearEconomyRecords === 'boolean'
            ? rawOpts.clearEconomyRecords
            : DEFAULT_FRESH_RESET_OPTIONS.clearEconomyRecords,
        clearUserActivity:
          typeof rawOpts.clearUserActivity === 'boolean'
            ? rawOpts.clearUserActivity
            : DEFAULT_FRESH_RESET_OPTIONS.clearUserActivity,
        clearNonAdminUsers:
          typeof rawOpts.clearNonAdminUsers === 'boolean'
            ? rawOpts.clearNonAdminUsers
            : DEFAULT_FRESH_RESET_OPTIONS.clearNonAdminUsers,
        resetSiteSettings:
          typeof rawOpts.resetSiteSettings === 'boolean'
            ? rawOpts.resetSiteSettings
            : DEFAULT_FRESH_RESET_OPTIONS.resetSiteSettings,
      };

      const collections = resolveResetCollections(options, true);
      const deletedByCollection: Record<string, number> = {};
      let totalDeleted = 0;

      for (const colName of collections) {
        if (colName === 'users') {
          const { data: nonAdmins } = await supabase
            .from('profiles')
            .select('id')
            .neq('role', 'admin')
            .neq('id', actorUid);
          const ids = (nonAdmins ?? []).map((r) => String(r.id));
          if (ids.length > 0) {
            await supabase.from('profiles').delete().in('id', ids);
          }
          deletedByCollection.users = ids.length;
          totalDeleted += ids.length;
          continue;
        }

        if (colName === 'wallets') {
          const { count } = await supabase
            .from('wallets')
            .select('user_id', { count: 'exact', head: true });
          await supabase
            .from('wallets')
            .update({ stars: 0, lifetime_purchased: 0, lifetime_spent: 0, updated_at: nowIso })
            .neq('user_id', '00000000-0000-0000-0000-000000000000');
          deletedByCollection.wallets = count ?? 0;
          totalDeleted += count ?? 0;
          continue;
        }

        const table = RESET_TABLE_MAP[colName];
        if (!table) continue;
        const { count } = await supabase.from(table).select('*', { count: 'exact', head: true });
        if (table === 'sessions') {
          await supabase.from(table).delete().neq('user_id', actorUid);
        } else {
          await supabase.from(table).delete().neq('id', '');
        }
        deletedByCollection[colName] = count ?? 0;
        totalDeleted += count ?? 0;
      }

      if (options.resetSiteSettings) {
        await supabase.from('site_settings').upsert(
          {
            id: 'main',
            branding: DEFAULT_SITE_SETTINGS.branding,
            footer: DEFAULT_SITE_SETTINGS.footer,
            hero_banners: DEFAULT_SITE_SETTINGS.heroBanners,
            homepage_sections: DEFAULT_SITE_SETTINGS.homepageSections,
            languages: DEFAULT_SITE_SETTINGS.languages,
            default_language: DEFAULT_SITE_SETTINGS.defaultLanguage,
            legal_pages: DEFAULT_SITE_SETTINGS.legalPages,
            updated_by_uid: actorUid,
            updated_at: nowIso,
          },
          { onConflict: 'id' }
        );
      }

      res.status(200).json({
        ok: true,
        totalDeleted,
        deletedByCollection,
        siteSettingsReset: options.resetSiteSettings,
      });
      return;
    }

    res.status(400).json({ code: 'unknown_action', error: `Unsupported CMS action "${action}".` });
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    console.error('[api/admin/cms] Unexpected error:', err);
    res.status(500).json({
      code: 'internal_error',
      error: 'Unable to save CMS change right now.',
    });
  }
}
