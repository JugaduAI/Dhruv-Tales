import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export class ServerConfigError extends Error {
  status: number;
  code: string;

  constructor(message: string, code = 'server_not_configured', status = 503) {
    super(message);
    this.name = 'ServerConfigError';
    this.code = code;
    this.status = status;
  }
}

let cachedAdminClient: SupabaseClient | null = null;
let cachedEnvSignature = '';

function readSupabaseServerEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): { url: string; serviceRoleKey: string } {
  const url = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceRoleKey = (env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return { url, serviceRoleKey };
}

export function isSupabaseAdminConfigured(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): boolean {
  const { url, serviceRoleKey } = readSupabaseServerEnv(env);
  return Boolean(url && serviceRoleKey);
}

/**
 * Returns a server-only Supabase client authenticated with SUPABASE_SERVICE_ROLE_KEY.
 * NEVER import this module from frontend `src/` code.
 */
export function getSupabaseAdmin(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): SupabaseClient {
  const { url, serviceRoleKey } = readSupabaseServerEnv(env);

  if (!url || !serviceRoleKey) {
    throw new ServerConfigError(
      'Supabase server credentials are not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in your server environment.'
    );
  }

  const signature = `${url}|${serviceRoleKey.slice(0, 12)}|${serviceRoleKey.length}`;
  if (cachedAdminClient && cachedEnvSignature === signature) {
    return cachedAdminClient;
  }

  cachedAdminClient = createClient(url, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
  cachedEnvSignature = signature;
  return cachedAdminClient;
}
