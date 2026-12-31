import {requireAuth, sendAuthErrorResponse} from './_lib/auth.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCorsHeaders } from './_lib/cors.js';
import { isValidId, mapCoinPackageRow, type DbRow } from './_lib/dbMappers.js';
import { DEFAULT_COIN_PACKAGES } from './_lib/defaultCoinPackages.js';
import { createRazorpayOrder, RazorpayApiError } from './_lib/razorpayCore.js';
import { getSupabaseAdmin, isSupabaseAdminConfigured } from './_lib/supabaseAdmin.js';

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

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/create-order.' });
    return;
  }

  try {
    const body = parseBody(req);
    const packageId = typeof body.packageId === 'string' ? body.packageId.trim() : '';

    let amountPaise: unknown = body.amount;
    let receipt: unknown = body.receipt;
    const notes: Record<string, string> = {};

    // When purchasing a Dhruv Tales Star package, enforce authoritative server-side price
    if (packageId) {
      if (!isValidId(packageId)) {
        res.status(400).json({ code: 'invalid_package', error: 'Invalid Star package ID.' });
        return;
      }

      let pkg = DEFAULT_COIN_PACKAGES.find((p) => p.id === packageId && p.active) ?? null;

      if (isSupabaseAdminConfigured(process.env)) {
        try {
          const supabase = getSupabaseAdmin();
          const { data } = await supabase
            .from('coin_packages')
            .select('id,name,name_hi,coins,bonus_coins,price_inr,active,sort_order,created_at,updated_at')
            .eq('id', packageId)
            .maybeSingle();
          if (data) {
            const dbPkg = mapCoinPackageRow(data as DbRow);
            pkg = dbPkg.active ? dbPkg : null;
          }
        } catch {
          // Fall back to default package catalog if database lookup fails
        }
      }

      if (!pkg) {
        res.status(404).json({
          code: 'package_unavailable',
          error: 'This Star package is no longer available.',
        });
        return;
      }

      amountPaise = Math.round(pkg.priceInr * 100);
      if (!receipt) {
        receipt = `star_${pkg.id}_${String(Date.now()).slice(-6)}`;
      }
      const buyer = await requireAuth(req, {skipSessionCheck:true});
      notes.buyerUid = buyer.uid;
      notes.stars = String(pkg.coins + pkg.bonusCoins);
      notes.packageId = pkg.id;
      notes.packageName = pkg.name;
    }

    const order = await createRazorpayOrder(
      {
        amount: amountPaise,
        currency: body.currency ?? 'INR',
        receipt,
        notes,
      },
      process.env
    );

    res.status(200).json(order);
  } catch (err) {
    if (sendAuthErrorResponse(res, err)) return;
    if (err instanceof RazorpayApiError) {
      res.status(err.status).json({ code: err.code, error: err.message });
      return;
    }
    console.error('[api/create-order] Unexpected error:', err);
    res.status(500).json({
      code: 'razorpay_api_error',
      error: 'Unable to create Razorpay order right now.',
    });
  }
}
