import { isSupabaseConfigured, supabase } from '../../lib/supabase';
import type { SiteSettings } from '../../types';
import { CACHE_TTLS, publicAppCache } from '../cache/appCache';
import {
  DEFAULT_HERO_BANNERS,
  DEFAULT_HOMEPAGE_SECTIONS,
  DEFAULT_LANGUAGE_OPTIONS,
  DEFAULT_LEGAL_PAGES,
  DEFAULT_SITE_SETTINGS,
  isValidHexColor,
  resolveSectionStories,
  sanitizeSafeUrl,
  sanitizeSiteSettings,
} from './siteSettingsPure';

export {
  DEFAULT_HERO_BANNERS,
  DEFAULT_HOMEPAGE_SECTIONS,
  DEFAULT_LANGUAGE_OPTIONS,
  DEFAULT_LEGAL_PAGES,
  DEFAULT_SITE_SETTINGS,
  isValidHexColor,
  resolveSectionStories,
  sanitizeSafeUrl,
  sanitizeSiteSettings,
};

const SITE_SETTINGS_STORAGE_KEY = 'dhruvtales_site_settings_cache_v1';
const SITE_SETTINGS_CACHE_KEY = 'catalog:homepage:site_settings';
const SITE_SETTINGS_COLUMNS =
  'id,branding,footer,hero_banners,homepage_sections,languages,default_language,legal_pages,updated_at,updated_by_uid';

export function invalidateSiteSettingsCache(): void {
  publicAppCache.invalidate(SITE_SETTINGS_CACHE_KEY);
}

/**
 * Applies validated theme colors and document title from SiteSettings live without redeploy.
 */
export function applySiteThemeToDocument(settings: SiteSettings, lang: string): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (isValidHexColor(settings.branding.accentHex)) {
    root.style.setProperty('--accent-gold', settings.branding.accentHex);
  }
  if (isValidHexColor(settings.branding.accentHoverHex)) {
    root.style.setProperty('--accent-gold-hover', settings.branding.accentHoverHex);
  }
  if (isValidHexColor(settings.branding.bgCanvasHex)) {
    root.style.setProperty('--bg-canvas', settings.branding.bgCanvasHex);
    root.style.backgroundColor = settings.branding.bgCanvasHex;
    if (document.body) {
      document.body.style.backgroundColor = settings.branding.bgCanvasHex;
    }
  }
  if (isValidHexColor(settings.branding.bgSurfaceHex)) {
    root.style.setProperty('--bg-surface', settings.branding.bgSurfaceHex);
  }
  const appName =
    lang === 'hi' && settings.branding.appNameHi
      ? settings.branding.appNameHi
      : settings.branding.appNameEn;
  const tagline =
    lang === 'hi' && settings.branding.taglineHi
      ? settings.branding.taglineHi
      : settings.branding.taglineEn;
  if (appName) {
    document.title = tagline ? `${appName} — ${tagline}` : appName;
  }
}

export function applySiteBrandingToDocument(settings: SiteSettings, lang = 'en'): void {
  applySiteThemeToDocument(settings, lang);
}

export function loadCachedSiteSettings(): SiteSettings {
  if (typeof window === 'undefined') return DEFAULT_SITE_SETTINGS;
  try {
    const raw = window.localStorage.getItem(SITE_SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SITE_SETTINGS;
    return sanitizeSiteSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_SITE_SETTINGS;
  }
}

export function saveCachedSiteSettings(settings: SiteSettings): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SITE_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota issues
  }
  publicAppCache.set(SITE_SETTINGS_CACHE_KEY, settings, CACHE_TTLS.HOMEPAGE_MS);
}

export async function fetchSiteSettings(options?: {
  forceRefresh?: boolean;
}): Promise<SiteSettings> {
  if (!isSupabaseConfigured) {
    return loadCachedSiteSettings();
  }
  return publicAppCache.getOrLoad(
    SITE_SETTINGS_CACHE_KEY,
    CACHE_TTLS.HOMEPAGE_MS,
    async () => {
      try {
        const { data, error } = await supabase
          .from('site_settings')
          .select(SITE_SETTINGS_COLUMNS)
          .eq('id', 'main')
          .maybeSingle();

        if (error || !data) {
          return loadCachedSiteSettings();
        }

        const row = data as Record<string, unknown>;
        const sanitized = sanitizeSiteSettings({
          branding: row.branding,
          footer: row.footer,
          heroBanners: row.hero_banners,
          homepageSections: row.homepage_sections,
          languages: row.languages,
          defaultLanguage: row.default_language,
          legalPages: row.legal_pages,
          updatedAt: row.updated_at ? Date.parse(String(row.updated_at)) || undefined : undefined,
          updatedByUid: typeof row.updated_by_uid === 'string' ? row.updated_by_uid : undefined,
        });
        saveCachedSiteSettings(sanitized);
        return sanitized;
      } catch {
        return loadCachedSiteSettings();
      }
    },
    { forceRefresh: options?.forceRefresh }
  );
}
