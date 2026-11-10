import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { requireCaller, isIsoDate, badDate } from '../_shared/auth.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

async function getAccessToken(): Promise<string> {
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: Deno.env.get('GOOGLE_CLIENT_ID')!,
      client_secret: Deno.env.get('GOOGLE_CLIENT_SECRET')!,
      refresh_token: Deno.env.get('GOOGLE_REFRESH_TOKEN')!,
      grant_type: 'refresh_token',
    }),
  })
  const data = await resp.json()
  if (!data.access_token) throw new Error('Token refresh failed: ' + JSON.stringify(data))
  return data.access_token
}

function civilDateTime(date: string, hours: number, minutes: number, seconds: number) {
  const [year, month, day] = date.split('-').map(Number)
  return {
    date: { year, month, day },
    time: { hours, minutes, seconds },
  }
}

async function fetchDailyRollup(accessToken: string, dataType: string, startDate: string, endDate: string) {
  const resp = await fetch(
    `https://health.googleapis.com/v4/users/me/dataTypes/${dataType}/dataPoints:dailyRollUp`,
    {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        range: {
          start: civilDateTime(startDate, 0, 0, 0),
          end: civilDateTime(endDate, 23, 59, 59),
        },
        window_size_days: 1,
      }),
    }
  )
  const data = await resp.json()
  return { ok: resp.ok, status: resp.status, data }
}

// Page size and filter keep this to one or two requests. Without a filter, paging the full
// SpO2 history took ~145 s. Field names are snake_case: the camelCase form returns 400.
async function fetchListAll(accessToken: string, dataType: string, filter: string): Promise<{ ok: boolean; dataPoints: any[] }> {
  const allPoints: any[] = []
  let pageToken: string | null = null
  let ok = true

  do {
    const url = new URL(`https://health.googleapis.com/v4/users/me/dataTypes/${dataType}/dataPoints`)
    url.searchParams.set('page_size', '10000')
    url.searchParams.set('filter', filter)
    if (pageToken) url.searchParams.set('page_token', pageToken)

    const resp = await fetch(url.toString(), { headers: { 'Authorization': `Bearer ${accessToken}` } })
    const data = await resp.json()
    if (!resp.ok) { ok = false; break }
    allPoints.push(...(data.dataPoints ?? []))
    pageToken = data.nextPageToken ?? null
  } while (pageToken)

  return { ok, dataPoints: allPoints }
}

function parseDateFromDp(dp: any): string | null {
  const d = dp.civilStartTime?.date
  if (!d) return null
  return `${d.year}-${String(d.month).padStart(2,'0')}-${String(d.day).padStart(2,'0')}`
}

function civilDateFromSampleTime(dp: any): string | null {
  // Data is nested under the type key: dp.heartRateVariability.sampleTime or dp.oxygenSaturation.sampleTime
  const typeKeys = Object.keys(dp || {}).filter(k => k !== 'dataSource')
  let d = null
  for (const k of typeKeys) {
    d = dp[k]?.sampleTime?.civilTime?.date
    if (d) break
  }
  if (!d) return null
  return `${d.year}-${String(d.month).padStart(2,'0')}-${String(d.day).padStart(2,'0')}`
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const denied = await requireCaller(req)
    if (denied) return denied
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {}

    const endDate = body.endDate ?? new Date().toISOString().split('T')[0]
    const startDate = body.startDate ?? (() => {
      const d = new Date()
      d.setDate(d.getDate() - 30)
      return d.toISOString().split('T')[0]
    })()

    if (!isIsoDate(startDate) || !isIsoDate(endDate)) return badDate()

    const accessToken = await getAccessToken()

    // The active-minutes daily rollup is capped at 14 days by the API.
    const cap14StartDate = (() => {
      const d = new Date(endDate)
      d.setDate(d.getDate() - 13)
      const s = new Date(startDate)
      return (d > s ? d : s).toISOString().split('T')[0]
    })()

    // The filter's upper bound is exclusive, so include endDate by stopping at the next day.
    const dayAfterEnd = new Date(new Date(endDate).getTime() + 86400000).toISOString().split('T')[0]
    const sampleFilter = (field: string) =>
      `${field}.sample_time.civil_time >= "${startDate}" AND ${field}.sample_time.civil_time < "${dayAfterEnd}"`
    const dailyFilter = (field: string) =>
      `${field}.date >= "${startDate}" AND ${field}.date < "${dayAfterEnd}"`

    const [distResult, amResult, hrResult, hrvResult, spo2Result] = await Promise.all([
      fetchDailyRollup(accessToken, 'distance', startDate, endDate).catch(e => ({ ok: false, status: 0, data: { error: e.message } })),
      fetchDailyRollup(accessToken, 'active-minutes', cap14StartDate, endDate).catch(e => ({ ok: false, status: 0, data: { error: e.message } })),
      fetchListAll(accessToken, 'daily-resting-heart-rate', dailyFilter('daily_resting_heart_rate')).catch(() => ({ ok: false, dataPoints: [] })),
      fetchListAll(accessToken, 'heart-rate-variability', sampleFilter('heart_rate_variability')).catch(() => ({ ok: false, dataPoints: [] })),
      fetchListAll(accessToken, 'oxygen-saturation', sampleFilter('oxygen_saturation')).catch(() => ({ ok: false, dataPoints: [] })),
    ])

    // A failed metric must not look like a successful sync with no data.
    const failed = Object.entries({ distance: distResult, activeMinutes: amResult, restingHr: hrResult, hrv: hrvResult, spo2: spo2Result })
      .filter(([, r]) => !r.ok)
      .map(([name]) => name)

    const byDate: Record<string, { date: string; km?: number; active_minutes?: number; resting_hr_bpm?: number; hrv_rmssd?: number; spo2_pct?: number }> = {}

    function ensureDate(d: string) {
      if (!byDate[d]) byDate[d] = { date: d }
      return byDate[d]
    }

    // Distance
    if (distResult.ok) {
      for (const dp of distResult.data.rollupDataPoints ?? []) {
        const date = parseDateFromDp(dp)
        if (!date) continue
        const mm = dp.distance?.millimetersSum ?? dp.distance?.meters ?? dp.distance?.value
        if (mm != null) ensureDate(date).km = Math.round(parseFloat(mm) / 10000) / 100
      }
    }

    // Active minutes
    if (amResult.ok) {
      for (const dp of amResult.data.rollupDataPoints ?? []) {
        const date = parseDateFromDp(dp)
        if (!date) continue
        const levels: any[] = dp.activeMinutes?.activeMinutesRollupByActivityLevel ?? []
        if (levels.length > 0) {
          const total = levels.reduce((sum: number, l: any) => sum + (parseInt(l.activeMinutesSum) || 0), 0)
          if (total > 0) ensureDate(date).active_minutes = total
        }
      }
    }

    // Resting HR: Fitbit's own daily value (not the heart-rate rollup, which is the all-day average)
    if (hrResult.ok) {
      for (const dp of hrResult.dataPoints) {
        const d = dp.dailyRestingHeartRate?.date
        const bpm = dp.dailyRestingHeartRate?.beatsPerMinute
        if (!d || bpm == null) continue
        const date = `${d.year}-${String(d.month).padStart(2,'0')}-${String(d.day).padStart(2,'0')}`
        ensureDate(date).resting_hr_bpm = parseInt(bpm)
      }
    }

    // HRV — list endpoint, average RMSSD per day, filter to requested range
    if (hrvResult.ok) {
      const rmssdByDate: Record<string, number[]> = {}
      for (const dp of hrvResult.dataPoints ?? []) {
        const date = civilDateFromSampleTime(dp)
        if (!date || date < startDate || date > endDate) continue
        const val = dp.heartRateVariability?.rootMeanSquareOfSuccessiveDifferencesMilliseconds
        if (val != null) {
          if (!rmssdByDate[date]) rmssdByDate[date] = []
          rmssdByDate[date].push(parseFloat(val))
        }
      }
      for (const [date, vals] of Object.entries(rmssdByDate)) {
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length
        ensureDate(date).hrv_rmssd = Math.round(avg * 10) / 10
      }
    }

    // SpO2 — list endpoint, min per day (catches overnight dips), filter to requested range
    if (spo2Result.ok) {
      const spo2ByDate: Record<string, number[]> = {}
      for (const dp of spo2Result.dataPoints ?? []) {
        const date = civilDateFromSampleTime(dp)
        if (!date || date < startDate || date > endDate) continue
        const val = dp.oxygenSaturation?.percentage
        if (val != null && parseFloat(val) >= 80) {
          if (!spo2ByDate[date]) spo2ByDate[date] = []
          spo2ByDate[date].push(parseFloat(val))
        }
      }
      for (const [date, vals] of Object.entries(spo2ByDate)) {
        const min = Math.min(...vals)
        ensureDate(date).spo2_pct = Math.round(min * 10) / 10
      }
    }

    const rows = Object.values(byDate)

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    // Row objects only carry a metric key when a value was found, and active-minutes only
    // covers 14 days. A plain .upsert() would send NULL for the missing keys
    // and erase older values, so this goes through a COALESCE upsert instead.
    let upsertError = null
    if (rows.length > 0) {
      const { error } = await supabase.rpc('upsert_activity', { rows })
      upsertError = error
    }

    return new Response(
      JSON.stringify({ synced: rows.length, upsertError, failed }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  } catch (err) {
    return new Response(
      JSON.stringify({ error: (err as Error).message }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})
