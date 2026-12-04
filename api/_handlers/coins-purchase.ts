import type { VercelRequest, VercelResponse } from '@vercel/node';
import { applyCorsHeaders } from '../_lib/cors.js';

/**
 * Demo/mock star purchases are permanently disabled in production.
 * All star purchases must go through /api/create-order + /api/verify-payment (Razorpay).
 */
export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  if (applyCorsHeaders(req, res)) return;
  res.setHeader('Cache-Control', 'private, no-store');
  res.status(410).json({
    code: 'demo_payments_disabled',
    error: 'Demo purchases are disabled. Please complete payment via Razorpay Checkout.',
  });
}
