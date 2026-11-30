import { createClient } from 'npm:@supabase/supabase-js@2'
import OpenAI from 'npm:openai'
import { crypto as stdCrypto } from 'https://deno.land/std@0.224.0/crypto/mod.ts'
import { Image } from 'https://deno.land/x/imagescript@1.2.15/mod.ts'

const supabase = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
)
const openai = new OpenAI({ apiKey: Deno.env.get('OPENAI_API_KEY') })

const GEMINI_API_KEY   = Deno.env.get('GEMINI_API_KEY') ?? ''
const GEMINI_FLASH     = 'gemini-flash-latest'
const GEMINI_PRO       = 'gemini-pro-latest'
const GEMINI_BASE      = 'https://generativelanguage.googleapis.com'

// Video host. Bunny was retired in Nov 2026 (account deactivated); every new
// video is `gumlet://<asset_id>`. Old `bunny://` rows can no longer be fetched.
const GUMLET_API_KEY      = Deno.env.get('GUMLET_API_KEY')      ?? ''
const GUMLET_WORKSPACE_ID = Deno.env.get('GUMLET_WORKSPACE_ID') ?? ''
const GUMLET_SIGN_SECRET  = Deno.env.get('GUMLET_SIGN_SECRET')  ?? ''
const GUMLET_API          = 'https://api.gumlet.com/v1'
const GUMLET_CDN          = 'https://video.gumlet.io'

const PHASH_ENFORCE = true
const PHASH_DUP_THRESHOLD = 8
// Distance 0 is not "looks similar" — it is the identical image file. A member
// eating the same salad at the same desk produces a close hash, never an exact
// one, so 0 has no honest explanation and is rejected outright. Anything from 1
// to PHASH_DUP_THRESHOLD stays a human decision, because that range genuinely
// does contain honest repeat lunches.
const PHASH_IDENTICAL = 0

/** "2026-08-19" -> "19 Aug", for a rejection message a member has to act on. */
function fmtProofDate(d: string): string {
  const parsed = new Date(`${d}T00:00:00Z`)
  if (isNaN(parsed.getTime())) return d
  return `${parsed.getUTCDate()} ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][parsed.getUTCMonth()]}`
}
const NUMBER_REJECT_CONFIDENCE = 0.85

// Hybrid video: Flash counts first (cheap). If Flash would reject or the count
// is below FLASH tolerance, escalate to Pro (accurate) for a final verdict.
const HYBRID_VIDEO = true
const VIDEO_FLASH_TOLERANCE = 0.65 // Flash undercounts, so this is generous for the cheap approve path
const VIDEO_PRO_TOLERANCE   = 0.90 // Pro is accurate, so require most of the target

// Flash "Thinking Mode" for video: -1 = DYNAMIC (Flash spends reasoning tokens
// only on ambiguous videos, not obvious ones) -> better rep counts, lowest cost.
// Thinking tokens are billed as OUTPUT and drawn from maxOutputTokens, so the
// output cap MUST exceed the thinking spend or the JSON verdict comes back empty.
const FLASH_THINKING_BUDGET  = -1
const VIDEO_MAX_OUTPUT_TOKENS = 4096

// When an AI provider is momentarily THROTTLED/BUSY (429, 503, timeout, overloaded)
// we do NOT dump the submission on an admin. We null out ai_status so the
// retry-stuck-ai-submissions cron re-fires it a couple minutes later (rate
// windows reset every minute). Bounded by age so a permanently-failing row still
// reaches admin review as a last resort instead of looping forever.
// Matches the 6h window the retry crons use. At 20 minutes a Gemini 503 -- which
// is Google capacity, not our quota, and clears on its own -- stopped retrying
// and dumped the raw provider JSON on an admin.
const RETRY_MAX_AGE_MS = 6 * 60 * 60 * 1000
function isTransientError(msg: string): boolean {
  const m = (msg || '').toLowerCase()
  return m.includes('429') || m.includes('rate limit') || m.includes('rate_limit')
    || m.includes('resource_exhausted') || m.includes('quota')
    || m.includes('503') || m.includes('500') || m.includes('overloaded') || m.includes('unavailable')
    || m.includes('timeout') || m.includes('timed out') || m.includes('etimedout')
    || m.includes('econnreset') || m.includes('network') || m.includes('fetch failed')
}

// Above this we stream to Gemini instead of buffering. Web uploads skip
// compression entirely, so 250-300MB clips are normal and buffering them
// exhausts the function.
const STREAM_THRESHOLD_BYTES = 80 * 1024 * 1024

// Hard ceiling on analysing the ORIGINAL while the transcode is still queued.
//
// Streaming removed the MEMORY limit but not the CLOCK. The whole run has to
// finish inside the edge function's ~150s budget, and a 291MB original has to
// come down AND go up to Gemini within it. Measured on the Bunny results night:
// at 60 concurrent that tripped Gemini's rate limits, and even at 10 concurrent
// only one submission completed in five minutes.
//
// So: stream the originals that can realistically finish, and let anything
// larger wait for the transcode, whose download.mp4 is ~30MB for a 60s clip
// and analyses in seconds. Waiting is genuinely faster than failing repeatedly.
const FALLBACK_STREAM_CEILING = 200 * 1024 * 1024

// How long to wait for Gumlet's own transcode before analysing the original.
//
// A 60s / 90MB clip was ready ~55s after upload (13 Nov 2026), and the webhook
// re-kicks analysis the moment it is. So normally we simply wait. Only if the
// asset is still queued after this long -- a peak-time backlog, which is what
// stranded ~150 videos on Bunny for hours -- do we fall back to the original,
// which Gumlet serves from the moment the upload completes.
const ORIGINAL_FALLBACK_AFTER_MS = 3 * 60_000

// A direct upload the browser never completed. After this long it is not
// coming; tell the member rather than wait for the 60-minute escalation.
const UPLOAD_ABANDONED_AFTER_MS = 30 * 60_000


type Tier = { label: string; description: string; points: number }
type AIResult = {
  approved:   boolean
  confidence: number
  issues:     string[]
  feedback:   string
  read?: { value?: number | null; unit?: string | null } | null
  same_person?: 'same' | 'different' | 'unclear' | null
  authenticity?: 'self_recorded' | 'downloaded' | 'screen_recording' | 'unclear' | null
  // Why the model said approved=false. Only 'wrong_activity' and 'not_genuine'
  // are grounds to reject outright; everything else goes to a human.
  reject_kind?: 'wrong_activity' | 'not_genuine' | 'count_short' | 'audio_only' | 'other' | null
  // Hold tasks only: where the continuous hold starts and ends, in seconds
  // from the start of the clip.
  hold_start_s?: number | null
  hold_end_s?: number | null
}
type Decision = { status: 'approved' | 'rejected' | 'needs_review'; feedback: string; confidence: number; model?: 'flash' | 'pro' | null; holdSeconds?: number | null }
type GenOpts = { thinkingBudget?: number; maxOutputTokens?: number }

// Duration and size come free with the status call -- Gumlet returns them on
// the same asset record -- so they cost no extra request.
type VideoPollResult =
  | { kind: 'ready'; url: string; lengthSeconds: number | null; sizeBytes?: number }
  | { kind: 'pending' }
  | { kind: 'failed'; reason: string }

function clamp01(n: number): number { return Math.min(1, Math.max(0, n)) }
function extractRequiredCount(tier: Tier): number | null {
  const m = `${tier.label} ${tier.description}`.match(/(\d+)/)
  return m ? parseInt(m[1], 10) : null
}

// Extract a numeric target (e.g. "7,500 steps") from a FLAT numeric task whose
// threshold lives only in the title/description, not a tier. Restores the number
// safety-net for step/calorie/minute/km tasks that have no points_tiers.
function extractNumericTarget(title: string, desc: string): { value: number; unit: string } | null {
  const m = `${title} ${desc}`.match(/(\d[\d,\.]*)\s*(steps?|calories?|kcal|cals?|minutes?|mins?|km|kilometers?)/i)
  if (!m) return null
  const value = parseInt(m[1].replace(/[,\.]/g, ''), 10)
  if (!Number.isFinite(value) || value <= 0) return null
  const u = m[2].toLowerCase()
  const unit = u.startsWith('step') ? 'steps'
    : (u.startsWith('cal') || u === 'kcal') ? 'calories'
    : u.startsWith('min') ? 'minutes'
    : 'km'
  return { value, unit }
}

/// The threshold a TIER actually demands, read from the tier's own text.
///
/// A tier carries two different numbers: what you must achieve ("6,000 steps")
/// and what you earn for it (100 points). The image path used to hand the AI
/// `tier.points`, so a "6,000 steps → 100 Broccolis" tier told the model "this
/// requires AT LEAST 100" and a 300-step screenshot qualified. The same
/// confusion ran the other way on Kanpur's plank task, where "30 secs duration"
/// worth 50 points demanded "at least 50" and rejected honest 30-second planks.
///
/// Units are matched loosely because tier text is short and written by admins.
/// Returns null when the tier text carries no number at all, in which case the
/// caller keeps the old points-based behaviour.
function extractTierThreshold(tier: Tier): { value: number; unit: string } | null {
  const text = `${tier.label} ${tier.description ?? ''}`
  const m = text.match(/(\d[\d,]*)\s*\+?\s*(steps?|calories?|kcal|cals?|minutes?|mins?|seconds?|secs?|km|kilometers?)/i)
  if (!m) return null
  const value = parseInt(m[1].replace(/,/g, ''), 10)
  if (!Number.isFinite(value) || value <= 0) return null
  const u = m[2].toLowerCase()
  const unit = u.startsWith('step') ? 'steps'
    : (u.startsWith('cal') || u === 'kcal') ? 'calories'
    : u.startsWith('min') ? 'minutes'
    : u.startsWith('sec') ? 'seconds'
    : 'km'
  return { value, unit }
}

/// Seconds a HOLD tier demands ("30 sec", "2 min"), or null for anything else.
///
/// A hold is timed, not counted, which is why it can be checked when reps
/// cannot: the clip's own length is a hard ceiling on how long anyone held, and
/// the start and end of a static position survive 1 fps sampling where the
/// bottom of a fast rep does not.
function holdTargetSeconds(tier: Tier | null): number | null {
  if (!tier) return null
  const t = extractTierThreshold(tier)
  if (!t) return null
  if (t.unit === 'seconds') return t.value
  if (t.unit === 'minutes') return t.value * 60
  return null
}

// A borderline hold (within this of the tier) earns the tier. Matches the
// leeway admins write into hold tasks ("within about 3 seconds").
const HOLD_LEEWAY_SECONDS = 3

// Gumlet signed URL: HMAC-SHA1 (hex) over the path + expiry, keyed with the
// BASE64-DECODED sign secret. Verified on a real asset 13 Nov 2026 -- the raw
// and hex-decoded key variants both return 403.
async function gumletSignUrl(url: string, ttlSeconds = 900): Promise<string> {
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds
  const keyBytes = Uint8Array.from(atob(GUMLET_SIGN_SECRET), c => c.charCodeAt(0))
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign'])
  const path = url.slice(GUMLET_CDN.length)
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(path + String(expires))))
  let token = ''
  for (const b of sig) token += b.toString(16).padStart(2, '0')
  return `${url}?token=${token}&expires=${expires}`
}

// Thumbnails are served without a token even with signed URLs on.
function gumletThumbUrl(assetId: string): string {
  return `${GUMLET_CDN}/${GUMLET_WORKSPACE_ID}/${assetId}/thumbnail-1-0.png`
}

async function fetchBytes(url: string): Promise<Uint8Array | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return null
    return new Uint8Array(await res.arrayBuffer())
  } catch { return null }
}

function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 8192
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  return btoa(binary)
}

async function computeDHash(bytes: Uint8Array): Promise<string | null> {
  try {
    const img = await Image.decode(bytes)
    const small = img.resize(9, 8)
    let hash = 0n
    let bit = 0n
    for (let y = 1; y <= 8; y++) {
      for (let x = 1; x <= 8; x++) {
        const l = small.getRGBAAt(x, y)
        const r = small.getRGBAAt(x + 1, y)
        const lb = 0.299 * l[0] + 0.587 * l[1] + 0.114 * l[2]
        const rb = 0.299 * r[0] + 0.587 * r[1] + 0.114 * r[2]
        if (lb > rb) hash |= (1n << bit)
        bit++
      }
    }
    return hash.toString(16).padStart(16, '0')
  } catch (e) { console.warn('[dhash] decode failed', e instanceof Error ? e.message : e); return null }
}

/**
 * Spread between the darkest and brightest pixel, sampled across the WHOLE
 * image. 0 means every pixel is the same shade — a blank frame.
 *
 * This replaced counting bits in the dHash, which was never a blankness signal.
 * dHash resizes to 9x8 by SAMPLING, not averaging, so a step screenshot that is
 * mostly flat background samples as flat background and sets almost no bits.
 * Measured on the four members it wrongly rejected: 2, 4, 4 and 6 bits set,
 * against a threshold of "2 or fewer means blank". Their luminance ranges were
 * 228, 254, 255 and 239; a true black or white frame is 0.0.
 */
async function luminanceRange(bytes: Uint8Array): Promise<number | null> {
  try {
    const img = await Image.decode(bytes)
    const w = img.width, h = img.height
    if (w < 2 || h < 2) return null
    // ~64 samples along the shorter side: enough to find text on a background,
    // cheap enough not to matter next to the model call.
    const step = Math.max(1, Math.floor(Math.min(w, h) / 64))
    let min = 255, max = 0
    for (let y = 1; y <= h; y += step) {
      for (let x = 1; x <= w; x += step) {
        const p = img.getRGBAAt(x, y)
        const l = 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2]
        if (l < min) min = l
        if (l > max) max = l
      }
    }
    return max - min
  } catch (e) {
    console.warn('[blank] decode failed', e instanceof Error ? e.message : e)
    return null
  }
}

function hamming(aHex: string, bHex: string): number {
  let x = BigInt('0x' + aHex) ^ BigInt('0x' + bHex)
  let count = 0
  while (x > 0n) { count += Number(x & 1n); x >>= 1n }
  return count
}

async function gumletCheckStatus(assetId: string): Promise<VideoPollResult> {
  if (!GUMLET_API_KEY || !GUMLET_WORKSPACE_ID || !GUMLET_SIGN_SECRET) return { kind: 'failed', reason: 'Video service credentials missing on the server.' }
  // One status call, no polling loop. The webhook re-kicks analysis when the
  // transcode finishes, and dispatch-analysis retries as the safety net, so
  // spinning here would only hold a slot that another video could use.
  // deno-lint-ignore no-explicit-any
  let asset: any
  try {
    const res = await fetch(`${GUMLET_API}/video/assets/${assetId}`, {
      headers: { 'Authorization': `Bearer ${GUMLET_API_KEY}`, 'accept': 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    if (res.status === 404) return { kind: 'failed', reason: 'Video was deleted from the video service before analysis. Please re-upload.' }
    if (!res.ok) { console.warn('[gumlet] status http', res.status); return { kind: 'pending' } }
    asset = await res.json()
  } catch (e) {
    console.warn('[gumlet] status check error', e instanceof Error ? e.message : e)
    return { kind: 'pending' }
  }

  const status: string = asset?.status ?? ''
  const duration = Number(asset?.input?.duration)
  const lengthSeconds = Number.isFinite(duration) && duration > 0 ? Math.round(duration) : null
  const ageMs = Date.now() - Number(asset?.created_at ?? Date.now())

  if (status === 'errored') {
    console.warn('[gumlet] errored', assetId, JSON.stringify(asset?.error ?? null))
    return { kind: 'failed', reason: 'We could not process this video. Please record it again and re-upload — an MP4 from your phone camera works best.' }
  }
  if (status === 'upload-pending') {
    if (ageMs > UPLOAD_ABANDONED_AFTER_MS) return { kind: 'failed', reason: 'Video upload was incomplete. Please try again on a stable network.' }
    return { kind: 'pending' }
  }

  if (status === 'ready') {
    // download.mp4 exists only when the asset was created with mp4_access.
    // gumlet-upload always sets it; anything else falls through to the original.
    // deno-lint-ignore no-explicit-any
    const mp4 = (asset?.output?.storage_details?.video ?? []).find((v: any) => v?.fileName === 'download.mp4')
    if (mp4) {
      const url = await gumletSignUrl(`${GUMLET_CDN}/${GUMLET_WORKSPACE_ID}/${assetId}/download.mp4`)
      return { kind: 'ready', url, lengthSeconds, sizeBytes: Number(mp4.size) || undefined }
    }
  }

  // Still transcoding (or ready without an MP4). Analyse the uploaded original
  // once we have waited long enough -- see ORIGINAL_FALLBACK_AFTER_MS.
  if (status === 'ready' || ageMs > ORIGINAL_FALLBACK_AFTER_MS) {
    const orig: string | undefined = asset?.original_download_url
    const size = Number(asset?.input?.size)
    if (orig && Number.isFinite(size) && size > 0 && size <= FALLBACK_STREAM_CEILING) {
      console.log('[gumlet] transcode not ready after', Math.round(ageMs / 1000), 's; analysing original', size, 'bytes')
      return { kind: 'ready', url: orig, lengthSeconds, sizeBytes: size }
    }
    if (orig && size > FALLBACK_STREAM_CEILING) console.log('[gumlet] original too large to transfer in budget, waiting for transcode. size =', size)
  }
  return { kind: 'pending' }
}


function buildVideoPrompt(
  taskTitle: string,
  taskDesc: string,
  claimedTier: Tier | null,
  taskPoints: number,
  referenceCount = 0,
  requiredReps: number | null = null,
  durationSeconds: number | null = null,
  holdTarget: number | null = null,
): string {
  const hasReference = referenceCount > 0
  // A hold tier's number is seconds, not reps -- "30 sec" must not be read as
  // "30 reps" and run through the seconds-per-rep sanity check.
  const req = holdTarget != null ? null : (claimedTier ? extractRequiredCount(claimedTier) : requiredReps)
  const jobCount = hasReference ? 'FOUR' : 'THREE'
  const identityJob = hasReference ? `

JOB 4 — IS THIS THE SAME PERSON?
The FIRST ${referenceCount === 1 ? 'image is a still' : `${referenceCount} images are stills`} from this member's OWN earlier approved submission${referenceCount === 1 ? '' : 's'}. The video is their new one.
Decide whether the person exercising in the video is the same individual.
BE CONSERVATIVE. Different clothing, hair, lighting, room, camera angle or distance are NORMAL and are NOT evidence of a different person.
${referenceCount > 1 ? 'The reference stills may be blurred or awkwardly timed — if the person matches ANY of them, answer "same".\n' : ''}Answer "different" ONLY when facial features or body type clearly show it is somebody else.
If the face is not clearly visible in either the stills or the video, answer "unclear".
This never rejects anyone on its own — a human reviews every "different".` : ''

  // The model cannot see how long the clip is, so it happily called a 1-second
  // video "20 jumping jacks". Stating the measured duration and the target lets
  // it apply the obvious physical sanity check.
  const factsBlock = (durationSeconds != null || req != null || holdTarget != null) ? `

MEASURED FACTS (from the file itself, not from the member):
${durationSeconds != null ? `- This video is ${durationSeconds} seconds long.\n` : ''}${holdTarget != null ? `- The member claims ONE continuous hold of at least ${holdTarget} seconds.\n` : ''}${req != null ? `- The task asks for ${req} reps.\n` : ''}${(durationSeconds != null && req != null) ? `- That is ${(durationSeconds / req).toFixed(2)} seconds per rep. A real full-range rep takes roughly 0.8-1.5 seconds, so far below that means the reps are NOT all present in this clip, whatever it appears to show.\n` : ''}` : ''

  return `You are a fair AI reviewer for a wellness challenge app reviewing a VIDEO. You have ${jobCount} jobs.

TASK: "${taskTitle}"${taskDesc ? `\nDESCRIPTION: ${taskDesc}` : ''}
${claimedTier ? `CLAIMED TIER: "${claimedTier.label}"${req != null ? ` (target: ${req})` : ''}` : `POINTS: ${taskPoints}`}${factsBlock}

JOB 1 — GENUINE & RIGHT ACTIVITY?
Confirm the member is genuinely performing the RIGHT activity for this task. Set approved=false ONLY if clearly cheating: a completely different activity, a screen recording / screenshot / random clip, or obviously faked/simulated motion. Otherwise approved=true.

JOB 2 — IS THIS THE MEMBER'S OWN RECORDING, OR SOMETHING THEY FOUND?
Members are supposed to film themselves on a phone. Report what you see in "authenticity":
  • "self_recorded" — an ordinary phone video: a home, gym, terrace or street, imperfect framing and lighting. This is what almost every honest submission looks like. Default to this.
  • "downloaded" — a produced clip taken from the internet. Real signals seen before: black bars at top/bottom or left/right; burned-in captions, titles or subtitles (e.g. "JUMPING JACKS" across the frame); logos, watermarks or channel handles; studio lighting and professional camera work; a fitness-model physique with an instructional feel; scenery or seasonal decoration that does not fit (e.g. a Christmas tree in August in India); the clip cutting or looping unnaturally.
  • "screen_recording" — filming or capturing another screen: a visible device bezel, moiré/scan lines, a cursor, a progress bar or UI chrome.
  • "unclear" — you genuinely cannot tell.
Judge only what is visible. An ordinary gym or good lighting alone is NOT evidence of a download — many members train in gyms.

${holdTarget != null ? `JOB 3 — TIME THE HOLD (use timestamps, do not count in your head).
  • Find the moment the member is FIRST fully in the hold position (body off the floor, held still). That is hold_start_s, in seconds from the start of the video.
  • Find the moment the hold ENDS: they drop, rest the chest/hips/body on the floor, or stand up. If they hold until the video ends, use the video's end. That is hold_end_s.
  • If they rest and start again, report ONLY the first continuous hold.
  • Setting up, getting into position, picking up the phone and walking away are NOT part of the hold.
  • Report what you saw, even if it is below the claim. Never stretch the numbers to reach ${holdTarget} seconds.
  • Put hold_end_s minus hold_start_s in "read.value" with unit "seconds".
  • A hold that is shorter than the claim is NOT cheating: keep approved=true if it is a genuine attempt at the right exercise. Timing is decided separately.
` : `JOB 3 — COUNT CAREFULLY (this is where mistakes happen).
The video is sampled at a low frame rate, so fast reps can fall between frames. Count deliberately:
  • Watch the clip chronologically from start to finish.
  • Count each rep as one full cycle (start position → full range of motion → back to start). For a hold like plank, count the seconds held instead.
  • Reps can happen quickly — look for partial reps at the edges and do NOT skip any.
  • If you cannot clearly see a rep actually happen, do NOT invent it. Never guess a number up or down to match the target.
  • Put your best honest integer in "read.value" and the unit in "read.unit" ("reps" or "seconds"). Use null ONLY if it is genuinely uncountable.
`}
${identityJob}

Always give an honest "confidence" between 0 and 1 for your verdict. Never omit it and never send 0 unless you truly have no basis at all — a missing or zero confidence sends the member to a human queue.

If approved=false, classify WHY in "reject_kind":
  wrong_activity  = they are doing a different exercise, or barely exercising at all
  not_genuine     = downloaded, screen-recorded, edited or otherwise not their own attempt
  count_short     = the exercise is correct and genuine, you just counted fewer reps than the tier needs
  audio_only      = the exercise is correct, genuine AND the reps look complete; your ONLY complaint is that you could not hear them counting out loud
  other           = anything else
Be honest here. Missing or inaudible counting on its own is audio_only, never count_short.

Respond JSON only:
{"approved":true|false,"confidence":0.0-1.0,"issues":["short"],"feedback":"ONLY if approved=false: 1 sentence why (wrong activity / fake). Empty otherwise.","read":{"value":<rep or second count, or null>,"unit":"reps|seconds|null"},"authenticity":"self_recorded|downloaded|screen_recording|unclear","reject_kind":"wrong_activity|not_genuine|count_short|audio_only|other"${holdTarget != null ? ',"hold_start_s":<number or null>,"hold_end_s":<number or null>' : ''}${hasReference ? ',"same_person":"same|different|unclear"' : ''}}`
}

function buildImagePrompt(taskTitle: string, taskDesc: string, numericTarget: { value: number; unit: string } | null, taskPoints: number): string {
  const unitWord = numericTarget?.unit ? ` ${numericTarget.unit}` : ''
  const tierBlock = numericTarget
    ? `NUMERIC TARGET: this task requires AT LEAST ${numericTarget.value}${unitWord}.

Read the number and enforce it:
  1. Read the MAIN number in the image (e.g. the large "steps today" figure). IGNORE every other number — leaderboard / other people's counts, distance (km), calories, time, battery %, dates.
  2. Compare ONLY that main number to ${numericTarget.value}. GREATER THAN OR EQUAL → APPROVE.
     Examples: 7,544 vs 7,500 → APPROVE. 7,693 vs 7,500 → APPROVE. 8,181 vs 7,500 → APPROVE.
  3. Only if the main number is CLEARLY legible and CLEARLY below ${numericTarget.value} (e.g. 6,666 vs 7,500) → approved=false, confidence 0.9+.
  4. If you CANNOT clearly read the main number (blur, glare, cropped) → APPROVE anyway with confidence ~0.6.
  Always put the exact main number you read in the "read.value" field.`
    : `POINTS: ${taskPoints}`

  return `You are a fair, LENIENT AI reviewer for a wellness challenge app. Default to APPROVE. Only reject when the image is clearly wrong, or a legible number is clearly below the tier. When unsure → APPROVE.

TASK: "${taskTitle}"${taskDesc ? `\nDESCRIPTION: ${taskDesc}` : ''}
${tierBlock}

WHAT THE IMAGE SHOULD ROUGHLY SHOW (derive from the task):
  • Step/fitness → a fitness tracker screenshot (ANY app) or activity photo.
  • Food/meal/protein/veggie → a photo of food or drink.
  • Water/hydration → water container or a hydration app.
  • Habit → the relevant photo/screenshot.

APPROVE when the image is plausibly the right KIND of proof (and, if numeric, meets the tier). Benefit of the doubt.
REJECT when clearly unrelated (random selfie for a food task, a landscape for a step task), clearly AI/stock, OR a clearly-legible number below the tier.

FOOD TASKS — BE VERY LENIENT: example foods are EXAMPLES not a whitelist; corn/soup/smoothie/chilla/curd all fine; poor lighting/angle/half-eaten/takeaway/selfie-with-food → APPROVE. Do NOT nitpick ingredients or "healthy enough".

THE TASK'S OWN RULES WIN. If the DESCRIPTION above states what does or does not qualify — a required portion, "raw only", a food that is excluded — apply THAT, not the general leniency above. The description is written by the organisers for this specific task; the guidance above is only a default for when the description is silent.

CONFIDENCE: clearly right → 0.85–0.95. Unsure → 0.60 (approved=true). Clearly wrong / below-number → approved=false, 0.9+.

Respond JSON only:
{"approved":true|false,"confidence":0.0-1.0,"issues":["short"],"feedback":"ONLY if rejected: 1–2 sentences on what to submit. Empty if approved.","read":{"value":<number or null>,"unit":"steps|calories|reps|minutes|null"}}`
}

const INLINE_LIMIT = 15 * 1024 * 1024

async function geminiGenerate(parts: unknown[], prompt: string, model: string, opts?: GenOpts): Promise<AIResult> {
  const generationConfig: Record<string, unknown> = {
    response_mime_type: 'application/json',
    temperature: 0.1,
    maxOutputTokens: opts?.maxOutputTokens ?? 2048,
  }
  if (opts?.thinkingBudget !== undefined) {
    // gemini-2.5-series uses thinkingBudget (-1 dynamic, 0 off, N fixed).
    generationConfig.thinkingConfig = { thinkingBudget: opts.thinkingBudget }
  }
  const reqBody = JSON.stringify({
    contents: [{ role: 'user', parts: [...parts, { text: prompt }] }],
    generationConfig,
  })
  // Retry transient Gemini failures (429/500/503/overloaded/network) with
  // backoff so a brief Pro/Flash demand spike self-heals INSIDE the call rather
  // than surfacing to an admin. Non-transient errors (4xx, bad output) fail fast.
  let lastErr: Error | null = null
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, attempt * 4000)) // 4s, then 8s
    let genRes: Response
    try {
      genRes = await fetch(`${GEMINI_BASE}/v1beta/models/${model}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-goog-api-key': GEMINI_API_KEY },
        body: reqBody,
      })
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e)); continue // network blip -> retry
    }
    if (!genRes.ok) {
      const errTxt = (await genRes.text()).slice(0, 200)
      const err = new Error(`Gemini ${model} failed (${genRes.status}): ${errTxt}`)
      if (genRes.status === 429 || genRes.status === 500 || genRes.status === 503) { lastErr = err; continue } // transient -> retry
      throw err // non-transient -> fail now
    }
    const genData = await genRes.json() as { candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[] }
    const candidate = genData.candidates?.[0]
    if (!candidate?.content) throw new Error(`Gemini ${model} no content (finishReason: ${candidate?.finishReason ?? 'unknown'})`)
    // Join all text parts (thoughts are not returned unless includeThoughts is set).
    const text = (candidate.content.parts ?? []).map(p => p.text ?? '').join('')
    if (!text.trim()) throw new Error(`Gemini ${model} empty output (finishReason: ${candidate.finishReason ?? 'unknown'} — likely maxOutputTokens exhausted by thinking)`)
    try { return JSON.parse(text) as AIResult } catch { throw new Error(`Gemini ${model} JSON parse failed: ${text.slice(0, 200)}`) }
  }
  throw lastErr ?? new Error(`Gemini ${model} failed after retries`)
}

// Fetch video once, return bytes + mime so Flash and Pro can reuse it.
async function fetchVideo(signedUrl: string): Promise<{ bytes: Uint8Array; mime: string }> {
  const res = await fetch(signedUrl, { signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`Could not fetch video (${res.status})`)
  // Gumlet serves the ORIGINAL as binary/octet-stream; Gemini needs a video type.
  const ct = res.headers.get('content-type') ?? ''
  return { bytes: new Uint8Array(await res.arrayBuffer()), mime: ct.startsWith('video/') ? ct : 'video/mp4' }
}

/**
 * Stream a video straight from the video host into Gemini's File API without ever
 * holding it in memory, and return the file_uri to analyse.
 *
 * This is what makes the stalled-transcode fallback actually usable. Members
 * on the web app upload with NO compression (video_compress has no web
 * implementation), so a single clip is routinely 250-300MB -- one measured at
 * 304,932,768 bytes. fetchVideo() buffers the whole response, which at that
 * size exhausts the edge function, so the fallback carried a 200MB cap and
 * simply skipped them. The result was the worst possible outcome: the host had
 * the original sitting there and served it happily (verified: ranged GET
 * returns 206), but we declined to look at it and reported "still processing"
 * for hours.
 *
 * Piping response.body straight into the upload keeps memory flat regardless
 * of file size. Gemini needs the exact byte count up front, which the caller
 * already knows from the Content-Range on the availability probe.
 *
 * Returns a file_uri usable by BOTH Flash and Pro, so an escalation reuses the
 * upload instead of transferring the file a second time.
 */
async function streamVideoToGemini(
  signedUrl: string,
  sizeBytes: number,
  mime: string,
): Promise<{ fileUri: string; fileName: string }> {
  // 120s aborted our own transfer before the platform ever would. A 138MB
  // original at a realistic edge-to-CDN rate needs longer than that, and the
  // abort surfaced as a timeout error which isTransientError classified as
  // "Reviewer busy" -- making a self-inflicted limit look like Gemini
  // throttling us. Raised well past the expected transfer time.
  const src = await fetch(signedUrl, { signal: AbortSignal.timeout(300_000) })
  if (!src.ok || !src.body) throw new Error(`Could not open video stream (${src.status})`)

  const initRes = await fetch(`${GEMINI_BASE}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'X-goog-api-key': GEMINI_API_KEY,
      'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(sizeBytes),
      'X-Goog-Upload-Header-Content-Type': mime, 'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: 'proof_video' } }),
  })
  if (!initRes.ok) throw new Error(`Stream upload init failed (${initRes.status})`)
  const uploadUrl = initRes.headers.get('x-goog-upload-url') ?? initRes.headers.get('X-Goog-Upload-URL')
  if (!uploadUrl) throw new Error('No upload URL for streamed video')

  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Length': String(sizeBytes),
      'X-Goog-Upload-Offset': '0',
      'X-Goog-Upload-Command': 'upload, finalize',
    },
    body: src.body,
    // Deno requires this to send a streaming request body.
    // deno-lint-ignore no-explicit-any
    duplex: 'half',
  } as any)
  if (!uploadRes.ok) throw new Error(`Stream upload failed (${uploadRes.status})`)

  const data = await uploadRes.json() as { file: { name: string; uri: string; state: string } }
  let state = data.file.state
  const start = Date.now()
  while (state === 'PROCESSING' && Date.now() - start < 180_000) {
    await new Promise(r => setTimeout(r, 3000))
    const sr = await fetch(`${GEMINI_BASE}/v1beta/${data.file.name}`, { headers: { 'X-goog-api-key': GEMINI_API_KEY } })
    if (!sr.ok) break
    state = ((await sr.json()) as { state: string }).state
  }
  if (state !== 'ACTIVE') throw new Error(`Streamed video not ready (state: ${state})`)
  return { fileUri: data.file.uri, fileName: data.file.name }
}

async function runVideoModel(video: { bytes: Uint8Array; mime: string }, prompt: string, model: string, opts?: GenOpts, references: { bytes: Uint8Array; mime: string }[] = []): Promise<AIResult> {
  // References go FIRST so "the FIRST image(s)" in the prompt is unambiguous.
  const refPart = references.map(r => ({ inline_data: { mime_type: r.mime, data: bytesToBase64(r.bytes) } }))
  if (video.bytes.byteLength <= INLINE_LIMIT) {
    return geminiGenerate([...refPart, { inline_data: { mime_type: video.mime, data: bytesToBase64(video.bytes) } }], prompt, model, opts)
  }
  // Large videos: Gemini File API (upload once, poll, generate)
  const initRes = await fetch(`${GEMINI_BASE}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'X-goog-api-key': GEMINI_API_KEY,
      'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': video.bytes.byteLength.toString(),
      'X-Goog-Upload-Header-Content-Type': video.mime, 'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: 'proof_video' } }),
  })
  if (!initRes.ok) throw new Error(`Upload init failed (${initRes.status})`)
  const uploadUrl = initRes.headers.get('x-goog-upload-url') ?? initRes.headers.get('X-Goog-Upload-URL')
  if (!uploadUrl) throw new Error('No upload URL')
  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers: { 'Content-Length': video.bytes.byteLength.toString(), 'X-Goog-Upload-Offset': '0', 'X-Goog-Upload-Command': 'upload, finalize' },
    body: video.bytes,
  })
  if (!uploadRes.ok) throw new Error(`Upload failed (${uploadRes.status})`)
  const uploadData = await uploadRes.json() as { file: { name: string; uri: string; state: string } }
  const fileName = uploadData.file.name, fileUri = uploadData.file.uri
  let state = uploadData.file.state
  const deleteFile = () => { fetch(`${GEMINI_BASE}/v1beta/${fileName}`, { method: 'DELETE', headers: { 'X-goog-api-key': GEMINI_API_KEY } }).catch(() => {}) }
  const start = Date.now()
  while (state === 'PROCESSING' && Date.now() - start < 20_000) {
    await new Promise(r => setTimeout(r, 2000))
    const sr = await fetch(`${GEMINI_BASE}/v1beta/${fileName}`, { headers: { 'X-goog-api-key': GEMINI_API_KEY } })
    if (!sr.ok) break
    state = ((await sr.json()) as { state: string }).state
  }
  if (state !== 'ACTIVE') { deleteFile(); throw new Error(`Video processing did not complete (state: ${state})`) }
  try { return await geminiGenerate([...refPart, { file_data: { mime_type: video.mime, file_uri: fileUri } }], prompt, model, opts) } finally { deleteFile() }
}

/**
 * Stills from the member's EARLIEST approved videos in this org, used to check
 * the same person keeps showing up.
 *
 * Anchored on the EARLIEST approved submissions, not the most recent: if a fake
 * ever slips through, anchoring on "most recent" would make that fake the new
 * baseline and every later fake would match it.
 *
 * Returns up to TWO references from two different submissions. The video
 * host's thumbnail is a single auto-picked frame and is often motion-blurred — with a
 * single reference one bad frame produces a false "different person", and every
 * false positive costs an admin a manual review. Two independent frames give
 * the model a fair chance to recognise the member.
 *
 * Returns [] whenever anything is missing or slow — the identity check is an
 * enhancement, and must never block or fail a submission.
 */
async function fetchIdentityAnchors(
  userId: string,
  orgId: string,
  excludeSubmissionId: string,
): Promise<{ bytes: Uint8Array; mime: string }[]> {
  // Kill switch. From Task 1 onward ~776 members have an anchor, so a prompt
  // that turns out to over-flag "different" would bury the admins in manual
  // reviews mid-event. Setting IDENTITY_CHECK=off in the edge function's env
  // disables it in seconds, with no redeploy and no code change; every other
  // anti-cheat job keeps running exactly as before.
  if ((Deno.env.get('IDENTITY_CHECK') ?? 'on').toLowerCase() === 'off') return []
  try {
    const { data } = await supabase
      .from('task_submissions')
      .select('id, proof_url')
      .eq('user_id', userId)
      .eq('org_id', orgId)
      .eq('status', 'approved')
      .like('proof_url', 'gumlet://%')
      .neq('id', excludeSubmissionId)
      .order('submitted_at', { ascending: true })
      .limit(2)
    const rows = (data ?? []) as { proof_url: string }[]
    if (rows.length === 0) return [] // first submission — this one becomes the baseline
    const out: { bytes: Uint8Array; mime: string }[] = []
    for (const row of rows) {
      const assetId = row.proof_url.replace('gumlet://', '')
      const res = await fetch(gumletThumbUrl(assetId), { signal: AbortSignal.timeout(8000) })
      if (!res.ok) continue
      out.push({ bytes: new Uint8Array(await res.arrayBuffer()), mime: 'image/png' })
    }
    return out
  } catch (e) {
    console.warn('[identity] anchors unavailable', e instanceof Error ? e.message : e)
    return []
  }
}

// HYBRID: Flash first (with dynamic thinking); escalate to Pro only when Flash
// would reject or count low.
async function decideVideo(
  signedUrl: string,
  taskTitle: string,
  taskDesc: string,
  claimedTier: Tier | null,
  taskPoints: number,
  references: { bytes: Uint8Array; mime: string }[] = [],
  requiredReps: number | null = null,
  durationSeconds: number | null = null,
  sizeBytes: number | null = null,
  holdTarget: number | null = null,
): Promise<Decision> {
  const hasReference = references.length > 0
  const prompt = buildVideoPrompt(taskTitle, taskDesc, claimedTier, taskPoints, references.length, requiredReps, durationSeconds, holdTarget)

  // Anything too large to hold in memory goes to Gemini as a stream. Below
  // that, buffer as before -- the buffered path also lets Pro reuse the bytes
  // without a second transfer.
  let video: { bytes: Uint8Array; mime: string } | null = null
  let streamed: { fileUri: string; fileName: string } | null = null
  if (sizeBytes != null && sizeBytes > STREAM_THRESHOLD_BYTES) {
    console.log('[video] streaming', sizeBytes, 'bytes to Gemini (too large to buffer)')
    streamed = await streamVideoToGemini(signedUrl, sizeBytes, 'video/mp4')
  } else {
    video = await fetchVideo(signedUrl)
  }
  const runModel = (model: string, opts?: GenOpts) =>
    streamed
      ? geminiGenerate(
          [
            ...references.map(r => ({ inline_data: { mime_type: r.mime, data: bytesToBase64(r.bytes) } })),
            { file_data: { mime_type: 'video/mp4', file_uri: streamed!.fileUri } },
          ],
          prompt, model, opts,
        )
      : runVideoModel(video!, prompt, model, opts, references)

  // AI CANNOT reliably count reps from video (front/depth angles, knees-down,
  // portrait framing, ~1fps sampling all defeat counting). So the rep count is
  // ADVISORY ONLY and never rejects a genuine member. The AI's job for video is
  // anti-cheat: is this a genuine attempt at the RIGHT exercise?
  //   genuine -> approve   |   fake / wrong activity -> reject (confirmed by Pro)
  const flash = await runModel(GEMINI_FLASH, { thinkingBudget: FLASH_THINKING_BUDGET, maxOutputTokens: VIDEO_MAX_OUTPUT_TOKENS })
  const fConf = clamp01(flash.confidence ?? 0)
  // Hold length from Flash's own timestamps, clamped to the clip. Carried on
  // every verdict below so the handler can compare it with the claimed tier.
  let holdSeconds: number | null = null
  if (holdTarget != null) {
    const hs = Number(flash.hold_start_s), he = Number(flash.hold_end_s)
    if (Number.isFinite(hs) && Number.isFinite(he) && he > hs && hs >= 0) {
      const end = durationSeconds != null ? Math.min(he, durationSeconds) : he
      holdSeconds = Math.max(0, Math.round(end - hs))
    }
  }
  const done = (d: Decision): Decision => ({ ...d, holdSeconds })
  // Escalate only when Flash actually doubts the video's ORIGIN.
  //
  // `approved` was being read as "suspects a fake", but the model folds its rep
  // COUNT into that field: it returns approved=false on a perfectly genuine clip
  // simply because it counted 8 burpees where 10 were claimed. Counting is
  // explicitly advisory (see above) -- it must never drive an escalation.
  //
  // The logging added alongside this settled it. Of 63 videos checked on 21 Aug,
  // 6 escalated and ALL 6 carried authenticity="self_recorded" -- the model itself
  // confirming it was the member's own recording. Zero were genuinely suspicious.
  // Confidence was no help either: genuine and flagged clips both report
  // 0.75-0.85, which is why raising 0.55 -> 0.75 changed almost nothing.
  //
  // So gate on what the model actually says about origin. By this point
  // "downloaded" and "screen_recording" have already returned needs_review
  // above, so this escalates only on a genuine "unclear" -- and Pro still
  // confirms every rejection after it.
  const flashFlagsFake = flash.approved === false
    && fConf >= 0.55
    && flash.authenticity !== 'self_recorded'

  // Record what the CHEAP check actually thought, and whether that was enough to
  // escalate. Only the final (Pro) confidence is stored on the row, so the number
  // that drives this decision has never been visible -- which meant the threshold
  // could only ever be tuned by guesswork. With this, one day of data says
  // exactly where the line belongs.
  console.log('[video/flash]', JSON.stringify({
    approved: flash.approved,
    fConf,
    escalated: flashFlagsFake,
    authenticity: flash.authenticity ?? null,
    same_person: flash.same_person ?? null,
  }))

  // Identity mismatch NEVER rejects — full-body framing makes faces small and
  // a wrongly-accused member is far worse than a missed cheat. It routes to a
  // human instead, whatever the activity verdict was.
  if (hasReference && flash.same_person === 'different') {
    return done({
      status: 'needs_review',
      feedback: 'The person in this video looks different from this member\'s earlier submissions — please confirm.',
      confidence: fConf,
      model: 'flash',
    })
  }

  // A clip that is not the member's own recording goes to a human, never to a
  // silent approve. We do NOT auto-reject on it: "downloaded" is a judgement
  // call from visual cues, and accusing an honest member of stealing a video is
  // far worse than costing an admin one review. This is the path Nimish
  // Somani's produced fitness clip took through on 16 Aug.
  if (flash.authenticity === 'downloaded' || flash.authenticity === 'screen_recording') {
    return done({
      status: 'needs_review',
      feedback: flash.authenticity === 'screen_recording'
        ? 'This looks like a recording of another screen rather than a original video — please confirm.'
        : 'This looks like it may be a downloaded clip rather than the member\'s own recording — please confirm.',
      confidence: fConf,
      model: 'flash',
    })
  }

  // Genuine (or unsure) -> approve on the cheap Flash path. No count gate.
  // Exception: a verdict carrying no confidence at all is not an approval
  // anyone stands behind, so a human looks. Two Pro approvals on 16 Aug landed
  // with ai_confidence = 0.000 because the model omitted the field entirely.
  if (!flashFlagsFake) {
    if (fConf <= 0) {
      return done({ status: 'needs_review', feedback: 'The AI could not judge this video confidently — please confirm.', confidence: fConf, model: 'flash' })
    }
    return done({ status: 'approved', feedback: '', confidence: fConf, model: 'flash' })
  }

  // Flash suspects fake / wrong activity -> confirm with Pro before rejecting so
  // we NEVER reject a genuine video on Flash's word alone.
  let pro: AIResult
  try {
    pro = await runModel(GEMINI_PRO, { maxOutputTokens: VIDEO_MAX_OUTPUT_TOKENS })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[video/pro escalation failed]', msg)
    // Throttled Pro -> let the handler auto-retry (throw) instead of dumping to admin.
    if (isTransientError(msg)) throw e
    // Pro unavailable -> don't hard-reject on Flash alone; a human confirms.
    return done({ status: 'needs_review', feedback: 'Could not fully verify this video — please confirm the exercise.', confidence: fConf, model: 'flash' })
  }
  const pConf = clamp01(pro.confidence ?? 0)
  if (pro.approved === false && pConf >= 0.55) {
    // A rejection only stands when the video is genuinely wrong -- a different
    // exercise, or not the member's own recording. Anything else goes to a
    // human instead of straight to the member.
    //
    // On 20 Aug the burpee task produced 8 AI rejections and admins overturned
    // 7 of them. Every overturned one was a counting complaint ("only 9 of the
    // required 10", "no audible rep counting"). That is the model arguing about
    // a number it cannot measure: video is sampled at ~1fps in portrait framing,
    // which is exactly why the count is documented as advisory above. The one
    // rejection that survived was a member walking instead of doing burpees.
    //
    // So: keep the model's judgement, but let it only REJECT for the reasons it
    // is reliable on. A short count or inaudible counting becomes a review,
    // where an admin can see the video and decide.
    const groundsToReject = pro.reject_kind === 'wrong_activity' || pro.reject_kind === 'not_genuine'
    if (groundsToReject) {
      return done({ status: 'rejected', feedback: pro.feedback || 'This video does not clearly show you performing the required exercise. Please re-record showing the full exercise.', confidence: pConf, model: 'pro' })
    }
    // Silence is not cheating. Members did the reps and simply forgot to count
    // aloud, or their phone mic picked up nothing. Failing them for that
    // punishes the recording, not the effort, so approve.
    if (pro.reject_kind === 'audio_only') {
      return done({ status: 'approved', feedback: '', confidence: pConf, model: 'pro' })
    }
    return done({
      status: 'needs_review',
      // The member must not be told a rep number the AI cannot stand behind.
      feedback: 'Our automated check could not fully confirm this one, so a person is reviewing it.',
      confidence: pConf,
      model: 'pro',
    })
  }

  // Pro disagrees with Flash. We reach here ONLY because Flash already suspected
  // a fake, so this is a genuine split decision between two models -- not a
  // clean pass. It used to approve outright, which is exactly how a downloaded
  // fitness clip was auto-approved at 0.9 confidence on 16 Aug while Flash had
  // correctly flagged it. A human breaks the tie instead.
  //
  // Cost is small and measured: only 6 of 776 Task-0 submissions (0.8%) reached
  // the Pro escalation at all, so this adds a handful of reviews per task.
  return done({
    status: 'needs_review',
    feedback: 'Our automated checks disagreed on this video — please confirm the exercise.',
    confidence: pConf,
    model: 'pro',
  })
}

Deno.serve(async (req: Request) => {
  let submissionId: string | undefined
  // Hoisted so the outer catch can fence its write. It was block-scoped inside
  // the try, so that write threw a ReferenceError, was swallowed, and the row
  // sat in 'analyzing' until the 10-minute stale reset.
  let claimToken = ''
  try {
    const body = await req.json()
    const record = body.record ?? body
    // Set by reanalyze_submission when an ADMIN explicitly asks for a re-check.
    // Without it a re-analysis of an already-decided row is discarded below, so
    // the Re-analyze button could never produce a verdict.
    const forced: boolean = body.force === true || record.force === true
    submissionId = record.id
    const orgId: string = record.org_id
    if (!submissionId || !orgId) return new Response(JSON.stringify({ error: 'Missing id or org_id' }), { status: 400 })

    // ai_started_at stamped on EVERY claim, not just reanalyze_submission's forced
    // re-checks. release_stalled_video_backlog uses it to tell "genuinely in
    // flight right now" apart from "stale, submitted_at is just old" -- without
    // it, a first-time analysis claimed moments before the 45-min mark had no
    // way to prove it was still running and got stomped back to needs_review
    // mid-check, same bug as the forced-recheck case, just the other origin.
    //
    // claimToken is this run's FENCING TOKEN. Every write below is gated on
    // ai_started_at still equalling it, so an older run that is still in flight
    // when a newer one starts can no longer write anything -- it discovers it
    // was superseded and exits. Without this, an admin hitting Re-analyze while
    // an analysis was already running produced TWO concurrent reviews of the
    // same submission, and whichever finished last silently overwrote the
    // other's verdict. reanalyze_submission stamps a fresh ai_started_at, which
    // is exactly what invalidates the older run's token.
    claimToken = new Date().toISOString()
    const { data: claimed } = await supabase.from('task_submissions').update({ ai_status: 'analyzing', ai_started_at: claimToken }).is('ai_status', null).eq('id', submissionId).select('id')
    if (!claimed || claimed.length === 0) return new Response(JSON.stringify({ skipped: true }), { status: 200 })

    const { data: sub } = await supabase
      .from('task_submissions')
      .select('user_id, task_id, challenge_id, proof_url, selected_tier_index, task_snapshot, submitted_at, submitted_date, ai_started_at, tasks(title, description, points, points_tiers, min_video_seconds), profiles:user_id(name)')
      .eq('id', submissionId).eq('ai_started_at', claimToken).maybeSingle()

    // Superseded before we even started reading -- bail out before spending a
    // single AI call on a verdict that could never be written.
    if (!sub) {
      console.log('[analyze-submission] superseded before analysis began', submissionId)
      return new Response(JSON.stringify({ skipped: 'superseded' }), { status: 200 })
    }

    if (!sub.proof_url) {
      await supabase.from('task_submissions').update({ ai_status: 'needs_review', ai_feedback: 'No proof image found.' }).eq('id', submissionId).eq('ai_started_at', claimToken)
      return new Response(JSON.stringify({ aiStatus: 'needs_review' }), { status: 200 })
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sd = sub as any
    const taskTitle: string = sd.tasks?.title ?? 'wellness task'
    const taskDesc: string  = sd.tasks?.description ?? ''
    const taskPoints: number = sd.tasks?.points ?? 0
    const memberName: string = sd.profiles?.name ?? 'A member'
    const tiers: Tier[] | null = sd.tasks?.points_tiers ?? null
    const claimedTierIndex: number | null = sd.selected_tier_index ?? null
    // Snapshot first, live join second. On 23 Aug the equivalent lookup in
    // approveSubmission() (dashboard) silently returned null on 3 real
    // submissions -- points_tiers[index] came back empty off the live join for
    // reasons never fully pinned down, and finalPoints fell through to the
    // task's base value instead of the claimed tier (10 instead of 150/200).
    // task_snapshot.selected_tier is written once at submission time and
    // never depends on a join resolving correctly later; it held the right
    // tier on all three broken rows.
    const claimedTier: Tier | null =
      sd.task_snapshot?.selected_tier ??
      ((tiers && claimedTierIndex != null) ? (tiers[claimedTierIndex] ?? null) : null)
    const submittedAt: string = sd.submitted_at ?? new Date().toISOString()
    // reanalyze_submission() stamps ai_started_at = now() on every forced re-check
    // but never touches submitted_at. A re-check of a days-old submission was
    // computing retry budget from THAT original date, so it was already past
    // RETRY_MAX_AGE_MS before the retry loop even started -- one transient
    // Gemini hiccup and it gave up immediately with "was busy", never actually
    // retrying. Prefer ai_started_at (this attempt's clock) when it is set;
    // first-time analysis never sets it, so that path is unaffected.
    const retryAnchor: string = sd.ai_started_at ?? submittedAt
    const minVideoSeconds: number | null = sd.tasks?.min_video_seconds ?? null
    // Seconds the claimed tier demands, for timed holds (plank). Null for
    // everything else, which then decides exactly as before.
    const holdTarget: number | null = holdTargetSeconds(claimedTier)
    // Rep target for the "common sense" duration check in the prompt: the tier
    // if there is one, otherwise the first number in the task text.
    const requiredReps: number | null = claimedTier
      ? extractRequiredCount(claimedTier)
      : (extractNumericTarget(taskTitle, taskDesc)?.value ?? null)

    // Throttled/busy -> requeue for the retry cron (no admin work); bounded by age.
    const requeueOrReview = async (errMsg: string, reviewFeedback: string) => {
      const canRetry = isTransientError(errMsg) && (Date.now() - new Date(retryAnchor).getTime()) < RETRY_MAX_AGE_MS
      if (canRetry) {
        await supabase.from('task_submissions').update({ ai_status: null, ai_feedback: 'Reviewer busy — retrying automatically.' }).eq('id', submissionId).eq('ai_started_at', claimToken)
        return new Response(JSON.stringify({ aiStatus: 'retry', error: errMsg }), { status: 200 })
      }
      // reviewFeedback used to carry the provider's raw error, so an admin saw
      // a wall of Gemini JSON. Keep the detail in the logs; show a sentence.
      const humane = isTransientError(errMsg)
        ? 'The AI service was busy for too long on this one. The proof is fine — please review it manually.'
        : 'The AI could not analyse this proof automatically. Please review it manually.'
      console.error('[analyze-submission/needs_review]', reviewFeedback)
      await supabase.from('task_submissions').update({ ai_status: 'needs_review', ai_feedback: humane }).eq('id', submissionId).eq('ai_started_at', claimToken)
      return new Response(JSON.stringify({ aiStatus: 'needs_review', error: errMsg }), { status: 200 })
    }

    const isGumlet = sub.proof_url.startsWith('gumlet://')
    // Retired host. The account is gone, so these files cannot be fetched.
    const isLegacyBunny = sub.proof_url.startsWith('bunny://')
    const isVideo = isGumlet || isLegacyBunny || /\.(mp4|mov|m4v|webm|mkv|3gp)$/i.test(sub.proof_url)
    const medium: 'image' | 'video' = isVideo ? 'video' : 'image'

    let decision: Decision

    if (medium === 'video') {
      if (!GEMINI_API_KEY) {
        await supabase.from('task_submissions').update({ ai_status: 'needs_review', ai_feedback: 'Video proof — admin review required.' }).eq('id', submissionId).eq('ai_started_at', claimToken)
        return new Response(JSON.stringify({ aiStatus: 'needs_review', reason: 'gemini_not_configured' }), { status: 200 })
      }
      let videoUrl: string | null = null
      let videoSeconds: number | null = null
      let videoSize: number | null = null
      if (isLegacyBunny) {
        await supabase.from('task_submissions').update({ ai_status: 'needs_review', ai_feedback: 'This video was stored on the old video service and is no longer available — please review manually.' }).eq('id', submissionId).eq('ai_started_at', claimToken)
        return new Response(JSON.stringify({ aiStatus: 'needs_review', reason: 'legacy_bunny' }), { status: 200 })
      }
      if (isGumlet) {
        const assetId = sub.proof_url.replace('gumlet://', '')
        const poll = await gumletCheckStatus(assetId)
        if (poll.kind === 'ready') {
          videoUrl = poll.url; videoSeconds = poll.lengthSeconds; videoSize = poll.sizeBytes ?? null
          // Recorded for the dashboard and the duplicate tools. Best-effort.
          await supabase.from('task_submissions').update({
            ...(videoSeconds != null ? { video_seconds: videoSeconds } : {}),
            ...(videoSize != null ? { video_bytes: videoSize } : {}),
          }).eq('id', submissionId).eq('ai_started_at', claimToken)
        }
        else if (poll.kind === 'pending') {
          await supabase.from('task_submissions').update({ ai_status: null, ai_feedback: 'Video still processing — will retry.' }).eq('id', submissionId).eq('ai_started_at', claimToken)
          return new Response(JSON.stringify({ aiStatus: 'retry' }), { status: 200 })
        } else {
          await supabase.from('task_submissions').update({ ai_status: 'needs_review', ai_feedback: poll.reason }).eq('id', submissionId).eq('ai_started_at', claimToken)
          return new Response(JSON.stringify({ aiStatus: 'needs_review', reason: 'video_host_failed' }), { status: 200 })
        }
      } else {
        const { data: signed } = await supabase.storage.from('task-proofs').createSignedUrl(sub.proof_url, 300)
        videoUrl = signed?.signedUrl ?? null
        if (!videoUrl) {
          await supabase.from('task_submissions').update({ ai_status: 'needs_review', ai_feedback: 'Could not access proof video.' }).eq('id', submissionId).eq('ai_started_at', claimToken)
          return new Response(JSON.stringify({ aiStatus: 'needs_review' }), { status: 200 })
        }
      }
      // Duration floor, checked server-side before any AI spend.
      //
      // This is the authoritative check: the mobile app blocks short clips
      // before upload, but that probe fails open by design (a probe that simply
      // errors must never block a member) and an older app build would not have
      // it at all. Rejecting rather than reviewing keeps admin load at zero --
      // the member can re-record and resubmit straight away.
      //
      // Only runs when the admin set a minimum AND the host reported a length;
      // either being absent means the rule is simply off for this submission.
      if (minVideoSeconds != null && videoSeconds != null && videoSeconds < minVideoSeconds) {
        const msg = `This video is ${videoSeconds} seconds long, but this task needs at least ${minVideoSeconds} seconds so the full set is visible. Please record the whole set in one take and upload again.`
        await supabase.from('task_submissions').update({
          ai_status: 'rejected', ai_feedback: msg, ai_confidence: 1,
          status: 'rejected', rejection_reason: msg, reviewed_at: new Date().toISOString(),
        }).eq('id', submissionId).eq('ai_started_at', claimToken)
        await supabase.from('feed_items').insert({
          org_id: orgId, type: 'submission_rejected',
          title: `Your ${taskTitle} submission was not approved`,
          content: msg, is_auto_generated: true, author_id: sub.user_id,
          challenge_id: sub.challenge_id ?? null,
        })
        return new Response(JSON.stringify({ aiStatus: 'rejected', reason: 'too_short', seconds: videoSeconds }), { status: 200 })
      }

      // A clip shorter than the claimed hold cannot contain it. This is the
      // file's own measured length, not the model's opinion, so it rejects
      // outright, before any AI spend, and names the tier the clip could
      // support so the member can resubmit at once.
      if (holdTarget != null && videoSeconds != null && videoSeconds < holdTarget - HOLD_LEEWAY_SECONDS) {
        const fits = (tiers ?? [])
          .map(t => ({ t, secs: holdTargetSeconds(t) }))
          .filter(x => x.secs != null && x.secs - HOLD_LEEWAY_SECONDS <= videoSeconds!)
          .sort((a, b) => b.secs! - a.secs!)[0]
        const hint = fits ? ` If you held for ${fits.t.label}, choose that option and upload again.` : ' Please record the full hold in one take and upload again.'
        const msg = `Your video is ${videoSeconds} seconds long, so it cannot show a ${holdTarget}-second hold.${hint}`
        await supabase.from('task_submissions').update({
          ai_status: 'rejected', ai_feedback: msg, ai_confidence: 1,
          status: 'rejected', rejection_reason: msg, reviewed_at: new Date().toISOString(),
        }).eq('id', submissionId).eq('ai_started_at', claimToken)
        await supabase.from('feed_items').insert({
          org_id: orgId, type: 'submission_rejected',
          title: `Your ${taskTitle} submission was not approved`,
          content: msg, is_auto_generated: true, author_id: sub.user_id,
          challenge_id: sub.challenge_id ?? null,
        })
        return new Response(JSON.stringify({ aiStatus: 'rejected', reason: 'shorter_than_hold', seconds: videoSeconds }), { status: 200 })
      }

      // Re-used video, caught before a single AI token is spent.
      //
      // The host renders the thumbnail from a fixed frame, so an identical source
      // file yields identical thumbnail bytes -- a SHA-256 of it is an exact
      // fingerprint. Photos had this since migration 049; videos had nothing at
      // all, and a sweep on 22 Aug found 67 re-used clips worth 26,220 points,
      // including one submitted under two different members' names.
      //
      // FAILS OPEN on purpose: any fetch or hash problem falls through to normal
      // analysis. A member must never be blocked because a thumbnail 404'd.
      if (isGumlet) {
        try {
          const thumbRes = await fetch(gumletThumbUrl(sub.proof_url.replace('gumlet://', '')), { signal: AbortSignal.timeout(8000) })
          if (thumbRes.ok) {
            const thumbBytes = new Uint8Array(await thumbRes.arrayBuffer())
            // A tiny body is an error page or a placeholder, not a real frame.
            if (thumbBytes.byteLength > 512) {
              const digest = new Uint8Array(await stdCrypto.subtle.digest('SHA-256', thumbBytes))
              let fingerprint = ''
              for (const b of digest) fingerprint += b.toString(16).padStart(2, '0')

              await supabase.from('task_submissions').update({ video_fingerprint: fingerprint }).eq('id', submissionId).eq('ai_started_at', claimToken)

              const { data: priorRows } = await supabase
                .from('task_submissions')
                .select('id, user_id, submitted_date, tasks(title)')
                .eq('org_id', orgId)
                .eq('video_fingerprint', fingerprint)
                .neq('id', submissionId)
                .neq('status', 'rejected')
                .order('submitted_at', { ascending: true })
                .limit(1)

              const prior = (priorRows ?? [])[0] as
                { id: string; user_id: string; submitted_date: string; tasks?: { title?: string } } | undefined

              if (prior) {
                // A THUMBNAIL match is a candidate, not a verdict.
                //
                // The host takes the thumbnail from a fixed frame, so a member who
                // films in the same room from the same spot produces the same
                // opening frame every day -- even when the recording is
                // genuinely new. Rejecting on that alone wrongly penalised three
                // members on 22 Aug, one of whom had three provably different
                // files across three days. His team said so and they were right.
                //
                // Identity is the FULL-FILE hash, which is not available here
                // without downloading the whole video. So hand it to a human:
                // the Duplicates page plays both videos side by side and states
                // whether the full files match.
                const priorTask = prior.tasks?.title ? ` for "${prior.tasks.title}"` : ''
                const msg = prior.user_id === sub.user_id
                  ? `This video looks like the one you submitted on ${prior.submitted_date}${priorTask} — please confirm.`
                  : `This video looks like one already submitted by another member on ${prior.submitted_date}${priorTask} — please confirm.`
                await supabase.from('task_submissions').update({
                  ai_status: 'needs_review', ai_feedback: msg, ai_confidence: 0.9,
                }).eq('id', submissionId).eq('ai_started_at', claimToken).eq('status', 'pending')
                return new Response(JSON.stringify({ aiStatus: 'needs_review', reason: 'possible_duplicate_video' }), { status: 200 })
              }
            }
          }
        } catch (e) {
          console.warn('[video-dup] skipped:', e instanceof Error ? e.message : e)
        }
      }

      // Identity anchors are best-effort: empty on first submission, or on any
      // lookup/fetch problem. Analysis proceeds exactly as before when absent.
      const identityRefs = await fetchIdentityAnchors(sub.user_id, orgId, submissionId)
      try {
        decision = await decideVideo(videoUrl ?? '', taskTitle, taskDesc, claimedTier, taskPoints, identityRefs, requiredReps, videoSeconds, videoSize, holdTarget)
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e)
        console.error('[analyze-submission/video]', errMsg)
        return await requeueOrReview(errMsg, `Video analysis failed: ${errMsg}`)
      }

      // Hold timing. The model's measured hold is compared with the claimed
      // tier, but a short reading only ever sends the video to a person: the
      // timestamps have not yet been checked against enough real plank videos
      // to take points away on their word. Recorded either way so they can be.
      if (holdTarget != null) {
        console.log('[video/hold]', JSON.stringify({ submissionId, holdTarget, holdSeconds: decision.holdSeconds ?? null, videoSeconds, status: decision.status }))
        if (decision.holdSeconds != null) {
          await supabase.from('task_submissions').update({ ai_read_value: decision.holdSeconds }).eq('id', submissionId).eq('ai_started_at', claimToken)
        }
        if (decision.status === 'approved' && decision.holdSeconds != null && decision.holdSeconds < holdTarget - HOLD_LEEWAY_SECONDS) {
          decision = {
            ...decision,
            status: 'needs_review',
            feedback: `AI timed the continuous hold at about ${decision.holdSeconds} seconds, but the claimed tier is ${holdTarget} seconds (video is ${videoSeconds ?? '?'} s). Check the video and approve at the tier the hold reached.`,
          }
        }
      }
    } else {
      // ---- IMAGE (GPT-4o + pHash) ----
      const { data: signed } = await supabase.storage.from('task-proofs').createSignedUrl(sub.proof_url, 120)
      if (!signed?.signedUrl) {
        await supabase.from('task_submissions').update({ ai_status: 'needs_review', ai_feedback: 'Could not access proof image.' }).eq('id', submissionId).eq('ai_started_at', claimToken)
        return new Response(JSON.stringify({ aiStatus: 'needs_review' }), { status: 200 })
      }
      const bytes = await fetchBytes(signed.signedUrl)
      if (!bytes) {
        await supabase.from('task_submissions').update({ ai_status: 'needs_review', ai_feedback: 'Could not download proof image.' }).eq('id', submissionId).eq('ai_started_at', claimToken)
        return new Response(JSON.stringify({ aiStatus: 'needs_review' }), { status: 200 })
      }
      const currentBase64 = bytesToBase64(bytes)

      // Track the closest duplicate separately for THIS task vs a DIFFERENT task.
      let sameTaskMinDist = 999
      let sameTaskDate: string | null = null
      let crossTaskMinDist = 999
      let crossTaskTitle: string | null = null
      const myHash = await computeDHash(bytes)

      // A BLANK photo is not proof of anything.
      //
      // dHash compares adjacent-pixel brightness, so a uniform image -- a fully
      // black screenshot, a lens-cap shot -- sets no bits at all. Found 22 Aug:
      // eight all-black images had been auto-approved for 200 points each, one
      // member submitting a black frame EVERY day of the league. The image
      // prompt is deliberately lenient ("if you cannot read the number, approve
      // anyway"), so a picture with no content sails through -- and the AI
      // reported 0.95 confidence, having read a number that was not there.
      //
      // Rejecting outright rather than queueing: there is nothing for a human
      // to weigh up, and the member can simply upload a real screenshot.
      //
      // Measured by luminance SPREAD, not by dHash bits. The bit count was
      // wrong: dHash samples 9x8 instead of averaging, so a step screenshot
      // that is mostly flat background sets 2-6 bits -- inside the "2 or fewer
      // is blank" threshold. On 22-23 Aug it rejected four members with
      // perfectly readable step counts; one resubmitted TEN times in an hour,
      // every attempt killed within seconds, before an admin approved by hand.
      //
      // Their luminance ranges were 228, 254, 255 and 239. A true black or
      // white frame is 0.0, so 12 leaves an enormous margin and still catches
      // the all-black frames that were being auto-approved for 200 points.
      {
        const range = await luminanceRange(bytes)
        if (range !== null && range < 12) {
          const msg = 'This photo appears to be blank — no step count or content is visible. '
            + 'Please upload a clear screenshot for this day.'
          await supabase.from('task_submissions').update({
            ai_status: 'rejected', ai_feedback: msg, ai_confidence: 1,
            status: 'rejected', rejection_reason: msg,
            reviewed_at: new Date().toISOString(),
          }).eq('id', submissionId).eq('ai_started_at', claimToken).eq('status', 'pending')
          await supabase.from('feed_items').insert({
            org_id: orgId, type: 'submission_rejected',
            title: `Your ${taskTitle} submission was not approved`,
            content: msg, is_auto_generated: true, author_id: sub.user_id,
            challenge_id: sub.challenge_id ?? null,
          })
          return new Response(JSON.stringify({ aiStatus: 'rejected', reason: 'blank_image' }), { status: 200 })
        }
      }

      if (myHash) {
        // Compare against the member's recent approved proofs in THIS org (not
        // just this task) so the same photo reused for a DIFFERENT task is
        // caught too.
        //
        // The org filter is essential: a member can play more than one event,
        // and without it we compare against proofs from a finished event. That
        // rejects a genuine new submission with "you already submitted this
        // photo for <task>" naming a task they did months ago in another org.
        const { data: prevHashed } = await supabase.from('task_submissions')
          .select('id, task_id, proof_hash, submitted_date, tasks(title)').eq('user_id', sub.user_id)
          .eq('org_id', orgId)
          .eq('status', 'approved').not('proof_hash', 'is', null).neq('id', submissionId)
          .order('submitted_at', { ascending: false }).limit(50)
        for (const p of prevHashed ?? []) {
          if (!p.proof_hash) continue
          const d = hamming(myHash, p.proof_hash)
          if (p.task_id === sub.task_id) {
            if (d < sameTaskMinDist) {
              sameTaskMinDist = d
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              sameTaskDate = (p as any).submitted_date ?? null
            }
          } else if (d < crossTaskMinDist) {
            crossTaskMinDist = d
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            crossTaskTitle = (p as any).tasks?.title ?? null
          }
        }
        console.log('[phash]', JSON.stringify({ submissionId, sameTaskMinDist, crossTaskMinDist }))
        await supabase.from('task_submissions').update({ proof_hash: myHash }).eq('id', submissionId).eq('ai_started_at', claimToken)
      }

      // Numeric target, in priority order:
      //   1. the threshold written in the claimed TIER ("6,000 steps")
      //   2. the tier's points, only when its text carries no number at all
      //      (legacy behaviour, kept so old tasks decide exactly as before)
      //   3. the task text, for flat numeric tasks with no tiers
      //      (STEP "7,500 steps" lives only in the description)
      const numericTarget: { value: number; unit: string } | null = claimedTier
        ? (extractTierThreshold(claimedTier) ?? { value: claimedTier.points, unit: '' })
        : extractNumericTarget(taskTitle, taskDesc)
      const prompt = buildImagePrompt(taskTitle, taskDesc, numericTarget, taskPoints)
      let ai: AIResult
      try {
        const response = await openai.chat.completions.create({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: [ { type: 'text', text: prompt }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${currentBase64}`, detail: 'high' } } ] }],
          response_format: { type: 'json_object' }, temperature: 0.1, max_tokens: 400,
        })
        ai = JSON.parse(response.choices[0].message.content ?? '{}')
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e)
        console.error('[analyze-submission/openai-image]', errMsg)
        return await requeueOrReview(errMsg, `AI analysis failed: ${errMsg}`)
      }

      // Image decision — number-authoritative for numeric tasks, lenient otherwise.
      let status: 'approved' | 'rejected' | 'needs_review'
      let feedback = ai.feedback ?? ''
      const conf = clamp01(ai.confidence ?? 0)
      const readVal = ai.read && typeof ai.read.value === 'number' ? ai.read.value : null

      if (numericTarget) {
        // Trust the READ NUMBER, not GPT-4o's verdict: approve >= target, reject
        // only when confidently below, review when unclear. A genuine achiever is
        // never false-rejected on a misjudgment (e.g. 7,693 read as "below 7,500").
        const unitWord = numericTarget.unit ? ` ${numericTarget.unit}` : ''
        if (readVal != null && readVal >= numericTarget.value) {
          status = 'approved'; feedback = ''
        } else if (readVal != null && readVal < numericTarget.value) {
          if (conf >= NUMBER_REJECT_CONFIDENCE) {
            status = 'rejected'
            feedback = `Your screenshot shows ${readVal}${unitWord}, which is below the ${numericTarget.value}${unitWord} required. Please submit a screenshot showing at least ${numericTarget.value}${unitWord}.`
          } else {
            status = 'needs_review'
            feedback = 'The number looks below target but the read is unclear — please verify.'
          }
        } else {
          // No number read — be lenient: a valid-looking screenshot is approved;
          // anything else goes to review (never auto-rejected on a misread).
          if (ai.approved && conf >= 0.55) { status = 'approved'; feedback = '' }
          else { status = 'needs_review'; feedback = ai.feedback || 'Could not read the number clearly — please verify the screenshot.' }
        }

        // Recorded so a later day can be compared against it. Best-effort.
        await supabase.from('task_submissions').update({ ai_read_value: readVal }).eq('id', submissionId).eq('ai_started_at', claimToken)

        // The same step count as an earlier day, from a DIFFERENT file.
        //
        // An identical file is already rejected by the exact-duplicate cron
        // (storage MD5). What it cannot see is a fresh screenshot of an old
        // screen: new bytes, same number. A real day landing on exactly the
        // same count (e.g. 10,234 twice) is rare but honest, so a person
        // decides -- never an automatic rejection. Steps only: a "30 minutes"
        // workout repeats exactly every day by design.
        const isSteps = numericTarget.unit === 'steps' || ai.read?.unit === 'steps'
        if (status === 'approved' && isSteps && readVal != null && readVal >= 100) {
          const { data: sameCount } = await supabase.from('task_submissions')
            .select('submitted_date')
            .eq('user_id', sub.user_id).eq('org_id', orgId).eq('task_id', sub.task_id)
            .eq('status', 'approved').eq('ai_read_value', readVal)
            .neq('id', submissionId).neq('submitted_date', sub.submitted_date)
            .order('submitted_at', { ascending: false }).limit(1)
          const prior = (sameCount ?? [])[0] as { submitted_date: string } | undefined
          if (prior) {
            status = 'needs_review'
            feedback = `Same step count (${readVal.toLocaleString('en-IN')}) as this member's approved screenshot on ${fmtProofDate(prior.submitted_date)}, from a different file. Check it is a new day's screenshot.`
          }
        }
      } else {
        // Non-numeric tasks (food, water, habit) — trust the lenient AI verdict.
        if (ai.approved && conf >= 0.60) status = 'approved'
        else if (!ai.approved && conf >= 0.55) status = 'rejected'
        else status = 'needs_review'
      }

      if (PHASH_ENFORCE && status === 'approved') {
        const unit = ai.read?.unit ?? null
        // Skip number/screenshot proofs (step/calorie/minute app screens
        // legitimately look near-identical day to day).
        const isScreenshot = unit === 'steps' || unit === 'calories' || unit === 'minutes'
        if (!isScreenshot) {
          if (crossTaskMinDist <= PHASH_IDENTICAL) {
            // The IDENTICAL file already used for a DIFFERENT task -> wrong
            // image, reject. Only distance 0 is safe to reject on: it is the
            // same file, which has no honest explanation.
            status = 'rejected'
            feedback = crossTaskTitle
              ? `This is the wrong image for this task — you already submitted this photo for "${crossTaskTitle}". Each task needs its own photo. Please upload a new photo for "${taskTitle}".`
              : `This is the wrong image for this task — this photo was already submitted for another task. Each task needs its own photo. Please upload a new photo for "${taskTitle}".`
          } else if (crossTaskMinDist <= PHASH_DUP_THRESHOLD) {
            // Close but not identical, across two tasks. This branch used to
            // REJECT, and it was wrong every time it fired: an 8x8 dHash is
            // dominated by the person, shirt and background, so a member who
            // photographs every meal in the same chair scores 5-8 against
            // themselves no matter what is on the plate. All three members it
            // hit during the National event (Dipin Mehta d=8, Pratham Talreja
            // d=5, Rahul Malhotra d=6) had genuinely different food, verified
            // by eye; it never once caught a real reuse.
            //
            // Same-task already treats 1..8 as a human decision for exactly
            // this reason. Cross-task now matches it.
            status = 'needs_review'
            feedback = crossTaskTitle
              ? `This photo looks similar to the one submitted for "${crossTaskTitle}". Please verify it is a new photo for this task.`
              : `This photo looks similar to one submitted for another task. Please verify it is a new photo for this task.`
          } else if (sameTaskMinDist <= PHASH_IDENTICAL) {
            // Byte-for-byte the same image the member already used for this
            // task. Not a similar meal — the same file. Rejected outright so a
            // person does not have to confirm the obvious; on 21 Aug six of
            // these piled up and five sat unactioned for hours.
            status = 'rejected'
            feedback = sameTaskDate
              ? `This is the same photo you already submitted on ${fmtProofDate(sameTaskDate)}. Please take a new photo for today's task.`
              : `This is the same photo you have already submitted for this task. Please take a new photo for today's task.`
          } else if (sameTaskMinDist <= PHASH_DUP_THRESHOLD) {
            // Close but not identical -> could honestly be the same lunch on a
            // different day, so a person decides.
            status = 'needs_review'
            feedback = 'This photo looks very similar to a previous submission for this task. Please verify it is a new photo.'
          }
        }
      }
      decision = { status, feedback, confidence: conf }
    }

    // ---- Shared write ----
    //
    // An admin can decide a submission WHILE this analysis is running: the row is
    // claimed at the start (ai_status null -> 'analyzing'), but the verdict lands
    // up to 150s later. Without a guard the AI would overwrite that decision --
    // approving something a human had just rejected, points and all. Re-checking
    // status here means the last word belongs to the person, not the model.
    //
    // The token match doubles as the supersession check. If a newer run has
    // claimed this submission since we started, our token no longer matches and
    // this returns nothing -- we must stop here. Every UPDATE below is fenced,
    // so a superseded run cannot write a verdict, but it could still have
    // posted a feed item ("X completed Y") for a verdict that never landed.
    // Returning early is what keeps the two consistent.
    const { data: stillPending } = await supabase
      .from('task_submissions').select('status').eq('id', submissionId).eq('ai_started_at', claimToken).maybeSingle()
    if (!stillPending) {
      console.log('[analyze-submission] superseded by a newer run; discarding this verdict', submissionId)
      return new Response(JSON.stringify({ skipped: 'superseded' }), { status: 200 })
    }
    if (stillPending.status !== 'pending') {
      if (!forced) {
        console.log('[analyze-submission] decided by a human while analysing; leaving it alone', submissionId)
        return new Response(JSON.stringify({ skipped: 'already_decided' }), { status: 200 })
      }
      // An admin explicitly asked to re-check an already-decided submission.
      // Record the verdict so they can see it, but do NOT touch status or
      // points: the guard above exists because the model must never overturn a
      // person, and "re-check this" is a request for an opinion, not authority.
      // The admin approves or rejects from the queue as usual.
      console.log('[analyze-submission] forced re-analysis of a decided row; recording verdict only', submissionId)
      await supabase.from('task_submissions').update({
        ai_status: decision.status,
        ai_feedback: decision.feedback || null,
        ai_confidence: decision.confidence,
        ai_video_model: decision.model ?? null,
      }).eq('id', submissionId).eq('ai_started_at', claimToken)
      return new Response(JSON.stringify({
        aiStatus: decision.status, forced: true, statusUnchanged: stillPending.status,
      }), { status: 200 })
    }

    const aiStatus = decision.status
    const feedback = decision.feedback
    // ONE atomic write, not two sequential ones. It used to be ai_status set
    // first, then a SEPARATE update for status/points_awarded -- if that second
    // call failed (network blip, exactly the kind seen all day under load), the
    // row was left split: ai_status='approved' forever, status still 'pending',
    // points_awarded null, reviewed_at null. Nothing caught it: the outer
    // catch's rescue only matches ai_status='analyzing', which by then was
    // already overwritten. Found live -- a burpee video sat exactly in this
    // state, AI-approved but never actually approved, until an admin noticed.
    // A single call either commits both together or throws before touching
    // anything, so ai_status stays 'analyzing' and the existing outer-catch
    // rescue (below) handles it correctly with no new logic needed.
    const finalPoints = aiStatus === 'approved' ? (claimedTier?.points ?? taskPoints) : null
    const sharedUpdate: Record<string, unknown> = {
      ai_status: aiStatus, ai_feedback: feedback || null, ai_confidence: decision.confidence, ai_video_model: decision.model ?? null,
    }
    if (aiStatus === 'approved') {
      sharedUpdate.status = 'approved'; sharedUpdate.points_awarded = finalPoints; sharedUpdate.reviewed_at = new Date().toISOString()
    } else if (aiStatus === 'rejected') {
      sharedUpdate.status = 'rejected'; sharedUpdate.rejection_reason = feedback || 'Rejected by AI review.'; sharedUpdate.reviewed_at = new Date().toISOString()
    }
    const { error: writeErr } = await supabase.from('task_submissions').update(sharedUpdate).eq('id', submissionId).eq('ai_started_at', claimToken).eq('status', 'pending')
    if (writeErr) throw new Error(`Shared write failed: ${writeErr.message}`)

    if (aiStatus === 'approved') {
      await supabase.from('feed_items').insert({ org_id: orgId, type: 'submission_approved', title: `${memberName} completed ${taskTitle}`, content: `+${finalPoints} 🥦 broccoli points earned`, is_auto_generated: true, author_id: sub.user_id, challenge_id: sub.challenge_id ?? null })
    }
    if (aiStatus === 'rejected') {
      await supabase.from('feed_items').insert({ org_id: orgId, type: 'submission_rejected', title: `Your ${taskTitle} submission was not approved`, content: feedback || 'Please resubmit with a clear proof.', is_auto_generated: true, author_id: sub.user_id, challenge_id: sub.challenge_id ?? null })
    }

    return new Response(JSON.stringify({ aiStatus, feedback, confidence: decision.confidence, medium }), { status: 200 })
  } catch (err) {
    console.error('[analyze-submission]', err)
    if (submissionId) {
      // Unexpected (non-API) failure: send to admin review as a bounded last
      // resort. Throttle/rate-limit self-heal is handled by requeueOrReview above.
      try { await supabase.from('task_submissions').update({ ai_status: 'needs_review', ai_feedback: 'AI analysis failed — please review manually.' }).eq('id', submissionId).eq('ai_started_at', claimToken).eq('ai_status', 'analyzing') } catch { /* ignore */ }
    }
    return new Response(JSON.stringify({ error: 'Internal error' }), { status: 200 })
  }
})
