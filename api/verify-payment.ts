import {confirmedCredit} from './_lib/starResults.js';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { AuthError, requireAuth } from './_lib/auth.js';
import { applyCorsHeaders } from './_lib/cors.js';
import { isValidId, mapCoinPackageRow, type DbRow } from './_lib/dbMappers.js';
import {
  DEFAULT_COIN_PACKAGES,
  type CoinCheckoutReceipt,
} from './_lib/defaultCoinPackages.js';
import {
  RazorpayApiError,
  verifyRazorpayOrderMatchesPackage,
  verifyRazorpayPaymentSignature,
} from './_lib/razorpayCore.js';
import { isSupabaseAdminConfigured, ServerConfigError } from './_lib/supabaseAdmin.js';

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
    res.status(405).json({ code: 'method_not_allowed', error: 'Use POST /api/verify-payment.' });
    return;
  }

  let verifiedPaymentId = '';
  let verifiedOrderId = '';

  try {
    const body = parseBody(req);
    const verification = await verifyRazorpayPaymentSignature(
      {
        razorpay_order_id: body.razorpay_order_id,
        razorpay_payment_id: body.razorpay_payment_id,
        razorpay_signature: body.razorpay_signature,
      },
      process.env
    );
    verifiedPaymentId = verification.payment_id;
    verifiedOrderId = verification.order_id;

    const packageId = typeof body.packageId === 'string' ? body.packageId.trim() : '';

    // When purchasing a Star package, crediting the user's Supabase wallet is MANDATORY.
    if (packageId) {
      if (!isValidId(packageId)) {
        res.status(400).json({
          verified: true,
          credited: false,
          order_id: verification.order_id,
          payment_id: verification.payment_id,
          code: 'invalid_package',
          error: `Payment ${verification.payment_id} was verified, but the Star package ID is invalid. Contact support with your payment ID.`,
        });
        return;
      }

      if (!isSupabaseAdminConfigured(process.env)) {
        res.status(503).json({
          verified: true,
          credited: false,
          order_id: verification.order_id,
          payment_id: verification.payment_id,
          code: 'server_not_configured',
          error: `Payment ${verification.payment_id} was verified, but Supabase server credentials are not configured to credit Stars.`,
        });
        return;
      }

      // Verify authentic Supabase JWT & reject banned accounts; skip single-device session mismatch
      // so a paid customer never loses credited Stars due to a stale browser tab session ID.
      const auth = await requireAuth(req, { skipSessionCheck: true });
      const { supabase, uid } = auth;

      let coinPackage = DEFAULT_COIN_PACKAGES.find((p) => p.id === packageId && p.active) ?? null;
      const { data: pkgRow } = await supabase
        .from('coin_packages')
        .select('id,name,name_hi,coins,bonus_coins,price_inr,active,sort_order,created_at,updated_at')
        .eq('id', packageId)
        .maybeSingle();

      if (pkgRow) {
        const dbPkg = mapCoinPackageRow(pkgRow as DbRow);
        coinPackage = dbPkg.active ? dbPkg : null;
      }

      if (!coinPackage) {
        res.status(404).json({
          verified: true,
          credited: false,
          order_id: verification.order_id,
          payment_id: verification.payment_id,
          code: 'package_unavailable',
          error: `Payment ${verification.payment_id} succeeded, but Star pack "${packageId}" is no longer active. Contact support with your payment ID.`,
        });
        return;
      }

      await verifyRazorpayOrderMatchesPackage(
        {
          orderId: verification.order_id,
          expectedAmountPaise: Math.round(coinPackage.priceInr * 100),
          expectedPackageId: coinPackage.id,
          expectedUid: uid,
          paymentId: verification.payment_id,
          expectedStars: coinPackage.coins + coinPackage.bonusCoins,
        },
        process.env
      );

      const totalStars = coinPackage.coins + coinPackage.bonusCoins;
      const { data: rpcResult, error: rpcError } = await supabase.rpc('credit_stars', {
        p_user: uid,
        p_stars: totalStars,
        p_amount_inr: coinPackage.priceInr,
        p_order_id: verification.order_id,
        p_payment_id: verification.payment_id,
        p_note: `Razorpay payment ${verification.payment_id}: ${coinPackage.name}`,
      });

      if (rpcError || !rpcResult || !confirmedCredit(rpcResult, uid, totalStars, verification.payment_id)) {
        const rawErr = rpcError?.message || 'credit_stars RPC returned an unexpected result.';
        const missingFn =
          rawErr.toLowerCase().includes('could not find the function') ||
          rawErr.toLowerCase().includes('does not exist');
        throw new Error(
          missingFn
            ? `Supabase function public.credit_stars is missing. Run supabase/schema.sql in Supabase SQL Editor.`
            : rawErr
        );
      }

      const resultObj = rpcResult as {
        status?: string;
        wallet?: Record<string, unknown>;
        transaction?: Record<string, unknown> | null;
      };
      const alreadyProcessed = resultObj.status === 'already_processed';
      const nowMs = Date.now();

      const receipt: CoinCheckoutReceipt = {
        provider: 'razorpay',
        receiptId: verification.payment_id,
        packageId: coinPackage.id,
        packageName: coinPackage.name,
        baseCoins: coinPackage.coins,
        bonusCoins: coinPackage.bonusCoins,
        coinsCredited: totalStars,
        totalCoins: totalStars,
        priceInr: coinPackage.priceInr,
        isSimulated: false,
        completedAt: nowMs,
        message: alreadyProcessed
          ? `Payment ${verification.payment_id} was already credited to your wallet.`
          : `Payment verified via Razorpay — added ${totalStars} Stars.`,
      };

      res.status(200).json({
        verified: true,
        credited: true,
        alreadyProcessed,
        order_id: verification.order_id,
        payment_id: verification.payment_id,
        wallet: resultObj.wallet ?? null,
        transaction: resultObj.transaction ?? null,
        transactions: resultObj.transaction ? [resultObj.transaction] : [],
        receipt,
        provider: 'razorpay',
        mode: 'server',
      });
      return;
    }

    res.status(200).json({
      verified: true,
      order_id: verification.order_id,
      payment_id: verification.payment_id,
      provider: 'razorpay',
    });
  } catch (err) {
    if (err instanceof RazorpayApiError) {
      res.status(err.status).json({
        verified: false,
        credited: false,
        code: err.code,
        error: err.message,
      });
      return;
    }
    if (err instanceof AuthError) {
      res.status(err.status).json({
        verified: Boolean(verifiedPaymentId),
        credited: false,
        ...(verifiedOrderId ? { order_id: verifiedOrderId } : {}),
        ...(verifiedPaymentId ? { payment_id: verifiedPaymentId } : {}),
        code: err.code,
        error: verifiedPaymentId
          ? `Payment ${verifiedPaymentId} was verified, but your session could not be authenticated before Stars could be credited. Sign in again and contact support with payment ID ${verifiedPaymentId}.`
          : err.message,
      });
      return;
    }
    if (err instanceof ServerConfigError) {
      res.status(err.status).json({
        verified: Boolean(verifiedPaymentId),
        credited: false,
        ...(verifiedOrderId ? { order_id: verifiedOrderId } : {}),
        ...(verifiedPaymentId ? { payment_id: verifiedPaymentId } : {}),
        code: err.code,
        error: verifiedPaymentId
          ? `Payment ${verifiedPaymentId} was verified, but server wallet configuration failed: ${err.message}`
          : err.message,
      });
      return;
    }
    console.error('[api/verify-payment] Unexpected error:', err);
    res.status(500).json({
      verified: Boolean(verifiedPaymentId),
      credited: false,
      ...(verifiedOrderId ? { order_id: verifiedOrderId } : {}),
      ...(verifiedPaymentId ? { payment_id: verifiedPaymentId } : {}),
      code: 'verification_error',
      error: verifiedPaymentId
        ? `Payment ${verifiedPaymentId} was verified, but crediting Stars failed unexpectedly. Please contact support with payment ID ${verifiedPaymentId}.`
        : 'Unable to verify payment signature right now.',
    });
  }
}
