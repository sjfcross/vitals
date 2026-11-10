import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

// The functions are deployed with --no-verify-jwt, and the gateway check would not help
// anyway: it accepts the publishable key, which ships in the public bundle. So every
// function calls requireCaller() first. It lets through exactly two callers:
//   1. the app, sending a logged-in user's session token as "Authorization: Bearer ...";
//   2. the nightly cron job, sending the CRON_SECRET function secret as "x-cron-secret".
// Returns null when the caller is allowed, otherwise the 401 response to send back.

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function deny(): Response {
  return new Response(JSON.stringify({ error: 'Unauthorized' }), {
    status: 401,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

// Compare digests so the comparison time does not depend on where the strings differ.
async function sameSecret(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder()
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ])
  const x = new Uint8Array(da), y = new Uint8Array(db)
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

export async function requireCaller(req: Request): Promise<Response | null> {
  const cronSecret = Deno.env.get('CRON_SECRET') ?? ''
  const sentSecret = req.headers.get('x-cron-secret') ?? ''
  // A short or missing CRON_SECRET disables the cron path instead of accepting a weak one.
  if (cronSecret.length >= 32 && sentSecret && await sameSecret(cronSecret, sentSecret)) return null

  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  if (!token) return deny()

  // getUser() asks the auth server, so the anon and publishable keys fail here: they are
  // not user sessions. Sign-ups are disabled, so a valid session means the owner.
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const { data, error } = await supabase.auth.getUser(token)
  if (error || !data?.user || data.user.is_anonymous) return deny()
  return null
}

// Dates end up in Google filter strings and request bodies, so accept only YYYY-MM-DD.
export function isIsoDate(v: unknown): v is string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))
}

export function badDate(): Response {
  return new Response(JSON.stringify({ error: 'startDate and endDate must be YYYY-MM-DD' }), {
    status: 400,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}
