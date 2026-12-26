import {
  handleUniversalEdgeApiRequest,
  type UniversalEdgeEnv,
} from '../../api/_lib/universalEdgeHandler';

function readNetlifyEnv(): UniversalEdgeEnv {
  const netlifyGlobal = (
    globalThis as {
      Netlify?: { env?: { toObject?: () => Record<string, string | undefined> } };
    }
  ).Netlify;

  const rawEnv =
    netlifyGlobal?.env?.toObject?.() ??
    (typeof process !== 'undefined' && process.env ? process.env : {});

  return {
    SUPABASE_URL: rawEnv.SUPABASE_URL,
    SUPABASE_ANON_KEY: rawEnv.SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: rawEnv.SUPABASE_SERVICE_ROLE_KEY,
    MEDIA_SIGNING_SECRET: rawEnv.MEDIA_SIGNING_SECRET,
    ALLOWED_ORIGINS: rawEnv.ALLOWED_ORIGINS,
    RAZORPAY_KEY_ID: rawEnv.RAZORPAY_KEY_ID,
    RAZORPAY_KEY_SECRET: rawEnv.RAZORPAY_KEY_SECRET,
    STORAGE_PROVIDER: rawEnv.STORAGE_PROVIDER,
    STORAGE_ENDPOINT: rawEnv.STORAGE_ENDPOINT,
    STORAGE_REGION: rawEnv.STORAGE_REGION,
    STORAGE_BUCKET: rawEnv.STORAGE_BUCKET,
    STORAGE_ACCESS_KEY: rawEnv.STORAGE_ACCESS_KEY,
    STORAGE_SECRET_KEY: rawEnv.STORAGE_SECRET_KEY,
    STORAGE_FORCE_PATH_STYLE: rawEnv.STORAGE_FORCE_PATH_STYLE,
    CDN_PROVIDER: rawEnv.CDN_PROVIDER,
    CDN_BASE_URL: rawEnv.CDN_BASE_URL,
    CDN_SIGNING_SECRET: rawEnv.CDN_SIGNING_SECRET,
    CDN_ORIGIN_SHIELD_ENABLED: rawEnv.CDN_ORIGIN_SHIELD_ENABLED,
    CDN_ORIGIN_SHIELD_LOCATION: rawEnv.CDN_ORIGIN_SHIELD_LOCATION,
    CDN_SIGNED_URL_TTL_SEC: rawEnv.CDN_SIGNED_URL_TTL_SEC,
    STORAGE_LIMIT_BYTES: rawEnv.STORAGE_LIMIT_BYTES,
    DAILY_ORIGIN_BANDWIDTH_LIMIT_BYTES: rawEnv.DAILY_ORIGIN_BANDWIDTH_LIMIT_BYTES,
    MONTHLY_CDN_BANDWIDTH_LIMIT_BYTES: rawEnv.MONTHLY_CDN_BANDWIDTH_LIMIT_BYTES,
    DAILY_CLASS_B_LIMIT: rawEnv.DAILY_CLASS_B_LIMIT,
    DAILY_CLASS_C_LIMIT: rawEnv.DAILY_CLASS_C_LIMIT,
    MONTHLY_CDN_REQUESTS_LIMIT: rawEnv.MONTHLY_CDN_REQUESTS_LIMIT,
    STORAGE_ENFORCE_HARD_LIMITS: rawEnv.STORAGE_ENFORCE_HARD_LIMITS,
    STORAGE_HARD_STOP_PERCENT: rawEnv.STORAGE_HARD_STOP_PERCENT,
  };
}

export default async function handler(request: Request): Promise<Response> {
  const response = await handleUniversalEdgeApiRequest(
    request,
    readNetlifyEnv(),
    'dhruv-tales-netlify'
  );
  return response ?? new Response('Not Found', { status: 404 });
}
