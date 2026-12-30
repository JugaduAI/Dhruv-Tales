import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { AuditActionType } from '../../src/types/index.js';
import {
  canActorRunCmsAction,
  CMS_UUID_REGEX,
  isValidCmsRecordId,
  parseStrictNonNegativeRevision,
  RESET_TABLE_MAP,
  sanitizeCreatorPayload,
  sanitizeEpisodePayload,
  sanitizeStoryPayload,
  sanitizeUserProfileAdminUpdatePayload,
} from '../_lib/adminCmsCore.js';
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
} from '../_lib/freshLaunchPure.js';
import { resolveServerRoleTier } from '../_lib/sessionPresenceCore.js';
import {
  DEFAULT_SITE_SETTINGS,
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

async function syncStoryEpisodeCount(
  supabase: Awaited<ReturnType<typeof requireAdmin>>['supabase'],
  storyId: string,
  nowIso: string
): Promise<void> {
  const { count } = await supabase
    .from('episodes')
    .select('id', { count: 'exact', head: true })
    .eq('story_id', storyId)
    .eq('is_deleted', false);
  await supabase
    .from('stories')
    .update({ episode_count: count ?? 0, updated_at: nowIso })
    .eq('id', storyId);
}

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

    const { data: tierSettingsRow } = await supabase
      .from('site_settings')
      .select('branding')
      .eq('id', 'main')
      .maybeSingle();
    const roleDirectory =
      tierSettingsRow?.branding &&
      typeof tierSettingsRow.branding === 'object' &&
      (tierSettingsRow.branding as Record<string, unknown>).roleDirectory &&
      typeof (tierSettingsRow.branding as Record<string, unknown>).roleDirectory === 'object'
        ? ((tierSettingsRow.branding as Record<string, unknown>)
            .roleDirectory as Record<string, unknown>)
        : null;
    const actorTier = resolveServerRoleTier({
      uid: actorUid,
      dbRole: auth.role,
      roleDirectory,
    });
    if (!canActorRunCmsAction(action, actorTier)) {
      res.status(403).json({
        code: 'forbidden_tier',
        error: 'Only Chief (Owner) can run permanent deletes or platform reset actions.',
      });
      return;
    }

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
      const parsed = sanitizeStoryPayload(payload, { isEdit, actorUid, nowIso });
      if (!parsed.ok) {
        res.status(400).json({ code: parsed.code, error: parsed.error });
        return;
      }

      if (isEdit) {
        const { error: updErr } = await supabase
          .from('stories')
          .update(parsed.row)
          .eq('id', parsed.id);
        if (updErr) throw new Error(updErr.message);
      } else {
        const { error: insErr } = await supabase.from('stories').insert(parsed.row);
        if (insErr) throw new Error(insErr.message);
      }

      await writeAuditLog(supabase, {
        adminId: actorUid,
        adminEmail: actorEmail,
        action: (isEdit ? 'story_update' : 'story_create') as AuditActionType,
        target: 'stories',
        targetId: parsed.id,
        summary: `${isEdit ? 'Updated' : 'Created'} story "${parsed.title}" (${parsed.visibility})`,
      });

      res.status(200).json({ ok: true, id: parsed.id });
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
      if (!isValidCmsRecordId(id)) {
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
        let storyOwnerUid: string | null = null;
        if (!isEdit && isValidCmsRecordId(storyId)) {
          const { data: storyRow } = await supabase
            .from('stories')
            .select('creator_owner_uid')
            .eq('id', storyId)
            .maybeSingle();
          storyOwnerUid =
            typeof storyRow?.creator_owner_uid === 'string' ? storyRow.creator_owner_uid : null;
        }

        const parsed = sanitizeEpisodePayload(payload, {
          isEdit,
          actorUid,
          storyOwnerUid,
          nowIso,
        });
        if (!parsed.ok) {
          res.status(400).json({ code: parsed.code, error: parsed.error });
          return;
        }

        const fieldUpdates = parsed.fieldUpdates;
        const expectedAudioRevRes = parseStrictNonNegativeRevision(
          payload.expectedAudioRevision,
          'Expected audio revision'
        );
        if (!expectedAudioRevRes.valid) {
          res.status(400).json({ code: expectedAudioRevRes.code, error: expectedAudioRevRes.error });
          return;
        }
        const expectedVideoRevRes = parseStrictNonNegativeRevision(
          payload.expectedVideoRevision,
          'Expected video revision'
        );
        if (!expectedVideoRevRes.valid) {
          res.status(400).json({ code: expectedVideoRevRes.code, error: expectedVideoRevRes.error });
          return;
        }
        if (isEdit && fieldUpdates.updateAudioSlot && !expectedAudioRevRes.present) {
          res.status(400).json({
            code: 'missing_expected_revision',
            error: 'Expected audio revision is required when modifying episode audio.',
          });
          return;
        }
        if (isEdit && fieldUpdates.updateVideoSlot && !expectedVideoRevRes.present) {
          res.status(400).json({
            code: 'missing_expected_revision',
            error: 'Expected video revision is required when modifying episode video.',
          });
          return;
        }

        const audioRefObj = fieldUpdates.updateAudioSlot
          ? ((parsed.row.audio_ref as { provider?: string; id?: string; type?: string } | null | undefined) ?? null)
          : null;
        const videoRefObj = fieldUpdates.updateVideoSlot
          ? ((parsed.row.video_media_ref as { provider?: string; id?: string; type?: string } | null | undefined) ?? null)
          : null;
        const hasManagedAudio =
          audioRefObj?.provider === 's3' && typeof audioRefObj.id === 'string' && audioRefObj.id.startsWith('Dhruv-Tales/');
        const hasManagedVideo =
          videoRefObj?.provider === 's3' && typeof videoRefObj.id === 'string' && videoRefObj.id.startsWith('Dhruv-Tales/');
        const hasExpectedOcc =
          expectedAudioRevRes.present ||
          expectedVideoRevRes.present ||
          typeof payload.expectedAudioPath === 'string' ||
          typeof payload.expectedVideoPath === 'string';

        const rpcPayload = {
          p_mode: isEdit ? 'update' : 'create',
          p_story_id: parsed.storyId,
          p_episode_id: parsed.id,
          p_actor_uid: actorUid,
          p_actor_email: actorEmail,
          p_actor_is_admin: true,
          p_episode_number: parsed.episodeNumber,
          p_title: parsed.title,
          p_title_hi: String(parsed.row.title_hi ?? parsed.title),
          p_description: String(parsed.row.description ?? ''),
          p_description_hi: String(parsed.row.description_hi ?? parsed.row.description ?? ''),
          p_duration_sec:
            typeof parsed.row.duration_sec === 'number' ? parsed.row.duration_sec : 180,
          p_price_stars: parsed.priceStars,
          p_is_ending: fieldUpdates.isEnding,
          p_choice_point: fieldUpdates.choicePoint,
          p_audio_ref: audioRefObj,
          p_video_ref: videoRefObj,
          p_audio_duration_sec:
            fieldUpdates.updateAudioSlot && typeof parsed.row.audio_duration_sec === 'number'
              ? parsed.row.audio_duration_sec
              : null,
          p_video_duration_sec:
            fieldUpdates.updateVideoSlot && typeof parsed.row.video_duration_sec === 'number'
              ? parsed.row.video_duration_sec
              : null,
          p_expected_audio_revision: expectedAudioRevRes.value,
          p_expected_video_revision: expectedVideoRevRes.value,
          p_expected_audio_path:
            typeof payload.expectedAudioPath === 'string' ? payload.expectedAudioPath.trim() : null,
          p_expected_video_path:
            typeof payload.expectedVideoPath === 'string' ? payload.expectedVideoPath.trim() : null,
          p_update_audio_slot: fieldUpdates.updateAudioSlot,
          p_update_video_slot: fieldUpdates.updateVideoSlot,
          p_update_choice_point: fieldUpdates.updateChoicePoint,
          p_update_is_ending: fieldUpdates.updateIsEnding,
          p_update_title_hi: fieldUpdates.updateTitleHi,
          p_update_description: fieldUpdates.updateDescription,
          p_update_description_hi: fieldUpdates.updateDescriptionHi,
          p_update_duration_sec: fieldUpdates.updateDurationSec,
          p_update_price_stars: fieldUpdates.updatePriceStars,
          p_update_episode_number: fieldUpdates.updateEpisodeNumber,
        };

        const { data: atomicData, error: atomicErr } = await supabase.rpc(
          'save_episode_with_media_atomic',
          rpcPayload
        );

        if (!atomicErr && atomicData && typeof atomicData === 'object') {
          const d = atomicData as Record<string, unknown>;
          res.status(200).json({
            ok: true,
            id: typeof d.episodeId === 'string' ? d.episodeId : parsed.id,
            mediaCommitted: true,
            audioMediaRevision: d.audioMediaRevision,
            videoMediaRevision: d.videoMediaRevision,
            audioDurationSec: d.audioDurationSec ?? null,
            videoDurationSec: d.videoDurationSec ?? null,
            durationSec: d.durationSec,
            episodeCount: d.episodeCount,
          });
          return;
        }

        if (atomicErr) {
          const rawMsg = atomicErr.message ?? '';
          const msgLower = `${atomicErr.code ?? ''} ${rawMsg}`.toLowerCase();
          const isMissingAtomicRpc =
            msgLower.includes('pgrst202') ||
            msgLower.includes('42883') ||
            msgLower.includes('could not find the function') ||
            (msgLower.includes('save_episode_with_media_atomic') && msgLower.includes('does not exist'));

          if (!isMissingAtomicRpc) {
            if (rawMsg.startsWith('DT_CONFLICT:')) {
              const parts = rawMsg.split(':');
              res.status(409).json({
                code: parts[1] || 'conflict',
                error: parts.slice(2).join(':').trim() || 'Conflict saving episode media.',
              });
              return;
            }
            if (rawMsg.startsWith('DT_FORBIDDEN:')) {
              const parts = rawMsg.split(':');
              res.status(403).json({
                code: parts[1] || 'forbidden',
                error: parts.slice(2).join(':').trim() || 'Not authorized to save this episode.',
              });
              return;
            }
            if (rawMsg.startsWith('DT_NOT_FOUND:')) {
              const parts = rawMsg.split(':');
              res.status(404).json({
                code: parts[1] || 'not_found',
                error: parts.slice(2).join(':').trim() || 'Target story, episode, or media not found.',
              });
              return;
            }
            if (rawMsg.startsWith('DT_INVALID:')) {
              const parts = rawMsg.split(':');
              res.status(400).json({
                code: parts[1] || 'invalid_request',
                error: parts.slice(2).join(':').trim() || 'Invalid episode save payload.',
              });
              return;
            }
            console.error('[admin/cms] save_episode_with_media_atomic failed:', atomicErr.message);
            res.status(503).json({
              code: 'atomic_save_failed',
              error: 'Unable to save episode and media safely. No changes were applied.',
            });
            return;
          }

          // Pre-migration fallback ONLY when save_episode_with_media_atomic does not exist yet
          if (hasExpectedOcc && (hasManagedAudio || hasManagedVideo)) {
            res.status(503).json({
              code: 'migration_missing',
              error: 'Database migration for atomic episode saving is not installed yet. Existing media was preserved.',
            });
            return;
          }
        }

        const stripOptionalDurations = (r: Record<string, unknown>) => {
          const copy = { ...r };
          delete copy.audio_duration_sec;
          delete copy.video_duration_sec;
          return copy;
        };
        const isMissingDurationColumnErr = (msg: string | undefined) => {
          const lower = (msg ?? '').toLowerCase();
          return (
            lower.includes('audio_duration_sec') ||
            lower.includes('video_duration_sec')
          ) && (lower.includes('does not exist') || lower.includes('schema cache') || lower.includes('pgrst204') || lower.includes('42703'));
        };

        if (isEdit) {
          let { error: updErr } = await supabase
            .from('episodes')
            .update(parsed.row)
            .eq('id', parsed.id);
          if (updErr && isMissingDurationColumnErr(updErr.message)) {
            ({ error: updErr } = await supabase
              .from('episodes')
              .update(stripOptionalDurations(parsed.row))
              .eq('id', parsed.id));
          }
          if (updErr) throw new Error(updErr.message);
        } else {
          let { error: insErr } = await supabase.from('episodes').insert(parsed.row);
          if (insErr && isMissingDurationColumnErr(insErr.message)) {
            ({ error: insErr } = await supabase
              .from('episodes')
              .insert(stripOptionalDurations(parsed.row)));
          }
          if (insErr) throw new Error(insErr.message);
          await syncStoryEpisodeCount(supabase, parsed.storyId, nowIso);
        }

        await writeAuditLog(supabase, {
          adminId: actorUid,
          adminEmail: actorEmail,
          action: (isEdit ? 'episode_update' : 'episode_create') as AuditActionType,
          target: 'episodes',
          targetId: parsed.id,
          summary: `${isEdit ? 'Updated' : 'Created'} Episode ${parsed.episodeNumber} "${parsed.title}" (${parsed.priceStars} stars)`,
        });
        res.status(200).json({ ok: true, id: parsed.id, mediaCommitted: false });
        return;
      }

      const id = String(payload.id ?? '').trim();
      const title = String(payload.title ?? id).trim().slice(0, 160);
      if (!isValidCmsRecordId(id)) {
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
        if (!isValidCmsRecordId(id)) {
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
        if (ownerUid && CMS_UUID_REGEX.test(ownerUid)) {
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
      const parsed = sanitizeCreatorPayload(payload, { isEdit, actorUid });
      if (!parsed.ok) {
        res.status(400).json({ code: parsed.code, error: parsed.error });
        return;
      }

      if (isEdit) {
        const { error: updErr } = await supabase
          .from('creators')
          .update(parsed.row)
          .eq('id', parsed.id);
        if (updErr) throw new Error(updErr.message);
      } else {
        const { error: insErr } = await supabase.from('creators').insert(parsed.row);
        if (insErr) throw new Error(insErr.message);
      }

      await writeAuditLog(supabase, {
        adminId: actorUid,
        adminEmail: actorEmail,
        action: (isEdit ? 'creator_update' : 'creator_create') as AuditActionType,
        target: 'creators',
        targetId: parsed.id,
        summary: `${isEdit ? 'Updated' : 'Created'} creator "${parsed.name}" (${parsed.handle})`,
      });
      res.status(200).json({ ok: true, id: parsed.id });
      return;
    }

    // 6. Admin User Profile Edit (displayName / bio)
    if (action === 'user_update') {
      const parsed = sanitizeUserProfileAdminUpdatePayload(payload, { nowIso });
      if (!parsed.ok) {
        res.status(400).json({ code: parsed.code, error: parsed.error });
        return;
      }

      const { error: updErr } = await supabase
        .from('profiles')
        .update(parsed.row)
        .eq('id', parsed.targetUid);
      if (updErr) throw new Error(updErr.message);

      await writeAuditLog(supabase, {
        adminId: actorUid,
        adminEmail: actorEmail,
        action: 'user_profile_admin_update',
        target: 'profiles',
        targetId: parsed.targetUid,
        summary: `Updated user profile (${parsed.targetUid}) displayName to "${parsed.displayName}"`,
      });
      res.status(200).json({ ok: true, uid: parsed.targetUid });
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
