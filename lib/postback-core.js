/**
 * Gollah master postback processor (production)
 * ---------------------------------------------------------------------------
 * TWO-LAYER COIN ARCHITECTURE (never merge these into one constant):
 *
 *   Layer 1 — Wallet / withdrawal (client only):
 *     WALLET_COINS_PER_USD = 1000  →  1000 coins = $1.00 cashout value
 *
 *   Layer 2 — Offerwall user share of advertiser revenue (THIS FILE):
 *     OFFERWALL_USER_COINS_PER_USD = 450  →  45% of $1.00 raw advertiser USD
 *     Platform retains 55% gross margin on advertiser payout_usd.
 *     coins_awarded = round(|payout_usd| * 450) when USD is authoritative.
 *
 * ANTI-DOUBLE-SCALING:
 *   - If the network sends explicit USD → convert with 450 (Layer 2).
 *   - If the network sends only pre-scaled user coins → KEEP those coins and
 *     back-derive payout_usd = coins / 450 (do NOT apply 45% again).
 *   - Same formula for credits and chargebacks (sign applied after).
 *   - Ambiguous amount/reward is treated as coins (never guessed as USD).
 *
 * Offer completions → postbacks + user_notifications (with coins delta)
 *                  + live_activity (via DB trigger)
 * Chargebacks → signed postbacks row + atomic clawback + reversal notif
 * Referral 7% → DB trigger trg_postbacks_referral_commission (idempotent)
 *
 * SECURITY: Fail-closed secret (POSTBACK_MASTER_SECRET / POSTBACK_SECRET_*).
 * GUARD: Reject non-UUID / placeholder user_id before any Postgres uuid touch.
 * IDEMPOTENCY: INSERT-first on direction-aware unique index
 *              (provider, trans_id, credit|rev). 23505 = duplicate, no credit.
 * BALANCE: Atomic RPC apply_coin_delta only (service_role). No non-atomic RMW.
 */

const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

/**
 * Layer 2 ONLY — user coins per $1.00 raw advertiser payout_usd (45% share).
 * Do NOT use this for wallet/withdrawal math (that is 1000 on the client).
 */
const OFFERWALL_USER_COINS_PER_USD = 450;
/** @deprecated alias — prefer OFFERWALL_USER_COINS_PER_USD */
const USER_COINS_PER_USD = OFFERWALL_USER_COINS_PER_USD;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function getServiceDb() {
  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function toNum(v, fallback) {
  if (v == null || v === '') return fallback;
  const s = String(v).trim();
  if (!s || s.indexOf('{') !== -1 || s.indexOf('}') !== -1) return fallback;
  if (/^(nan|undefined|null|true|false)$/i.test(s)) return fallback;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : fallback;
}

function str(v, max) {
  if (v == null) return '';
  return String(v).trim().slice(0, max || 500);
}

function isValidUuid(value) {
  const s = str(value, 80);
  if (!s) return false;
  if (s.indexOf('{') !== -1 || s.indexOf('}') !== -1) return false;
  if (s.indexOf('%') !== -1) return false;
  return UUID_RE.test(s);
}

function normalizeProvider(p) {
  const s = str(p, 80).toLowerCase().replace(/[\s_-]+/g, '');
  const map = {
    ovnix: 'Ovnix',
    adlexy: 'Adlexy',
    adlaxy: 'Adlexy',
    rewardtym: 'RewardTym',
    vortexwall: 'VortexWall',
    vortex: 'VortexWall',
    gemiad: 'GemiAd',
    gemi: 'GemiAd',
    upwall: 'Upwall',
    clickwall: 'Clickwall',
    click: 'Clickwall',
    revtoo: 'Revtoo',
    taskwall: 'Taskwall',
    task: 'Taskwall',
    theoremreach: 'TheoremReach',
    theorem: 'TheoremReach',
    cpx: 'CPX Research',
    cpxresearch: 'CPX Research',
    lootably: 'Lootably',
    adgate: 'Adgate',
    offertoro: 'OfferToro',
    torox: 'Torox',
    bitlabs: 'BitLabs',
    monlix: 'Monlix',
    offery: 'Offery'
  };
  if (map[s]) return map[s];
  if (!p) return 'Unknown';
  return String(p).charAt(0).toUpperCase() + String(p).slice(1);
}

function timingSafeEqualStr(a, b) {
  const aa = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (aa.length !== bb.length) {
    const dummy = Buffer.alloc(aa.length);
    try {
      crypto.timingSafeEqual(aa, dummy);
    } catch (_) {}
    return false;
  }
  return crypto.timingSafeEqual(aa, bb);
}

function resolveProviderSecretEnv(provider) {
  const provKey = str(provider || 'Unknown')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  // Primary derived key (e.g. CPX Research → CPXRESEARCH)
  const primary = process.env['POSTBACK_SECRET_' + provKey] || '';
  if (primary) return primary;
  // CPX alias: POSTBACK_SECRET_CPX ↔ POSTBACK_SECRET_CPXRESEARCH
  if (provKey === 'CPXRESEARCH' || provKey === 'CPX') {
    return (
      process.env.POSTBACK_SECRET_CPXRESEARCH ||
      process.env.POSTBACK_SECRET_CPX ||
      ''
    );
  }
  return '';
}

function assertPostbackSecret(provider, q) {
  const provKey = str(provider || 'Unknown')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const perWall = resolveProviderSecretEnv(provider);
  const master = process.env.POSTBACK_MASTER_SECRET || '';
  const required = perWall || master;

  if (!required) {
    console.warn('[postback] REJECT: no secret configured (set POSTBACK_MASTER_SECRET)');
    return { ok: false, statusCode: 403, body: 'Forbidden' };
  }

  const got = str(
    (q && (q.secret || q.password || q.key || q.token || q.pass || q.api_key)) || '',
    500
  );
  let matched = !!(got && timingSafeEqualStr(got, required));
  // CPX only: allow the alternate env name (CPX ↔ CPXRESEARCH). Never for other providers.
  if (!matched && got && (provKey === 'CPXRESEARCH' || provKey === 'CPX')) {
    const alt =
      process.env.POSTBACK_SECRET_CPXRESEARCH ||
      process.env.POSTBACK_SECRET_CPX ||
      '';
    if (alt && alt !== required && timingSafeEqualStr(got, alt)) matched = true;
  }
  if (!got || !matched) {
    console.warn('[postback] REJECT: invalid or missing secret for', provider);
    return { ok: false, statusCode: 403, body: 'Forbidden' };
  }
  return { ok: true };
}

/**
 * UNIFIED money normalization — one deterministic rule for every wall.
 *
 * Priority (zero guessing):
 *  1. Explicit coin fields (coins_awarded, coins, points, vc, …) → keep as coins,
 *     derive payout_usd = coins / 450.
 *  2. Explicit USD fields (payout_usd, revenue, reward_usd, price) → coins =
 *     round(|usd| * 450).
 *  3. q.payout alone:
 *       - decimal / non-integer → treat as USD
 *       - integer-looking → treat as coins (many walls send coin amounts in "payout")
 *  4. Bare amount / reward → ALWAYS coins (never scaled by 450).
 *  5. Contamination (same numeric value present in both a coin field and a USD
 *     field) → prefer coins, discard the USD interpretation.
 */
function normalizeMoneyFields(q) {
  const explicitCoins = toNum(
    q.coins_awarded ?? q.coins ?? q.points ?? q.virtual_currency ?? q.user_amount ?? q.vc,
    NaN
  );
  // Strict USD fields only — q.payout is handled separately below
  const explicitUsd = toNum(
    q.payout_usd ?? q.revenue ?? q.reward_usd ?? q.price,
    NaN
  );
  const payoutField = toNum(q.payout, NaN);
  const ambiguous = toNum(q.amount ?? q.reward, NaN);

  let coinsIn = Number.isFinite(explicitCoins) ? explicitCoins : NaN;
  let usdIn = Number.isFinite(explicitUsd) ? explicitUsd : NaN;

  // q.payout: decimal → USD, integer-looking → coins
  if (!Number.isFinite(coinsIn) && !Number.isFinite(usdIn) && Number.isFinite(payoutField)) {
    const isIntegerLooking = Math.abs(payoutField - Math.round(payoutField)) < 1e-9;
    if (isIntegerLooking) {
      coinsIn = payoutField;
    } else {
      usdIn = payoutField;
    }
  } else if (Number.isFinite(payoutField) && !Number.isFinite(usdIn) && !Number.isFinite(coinsIn)) {
    // Already covered above; kept for clarity
  } else if (Number.isFinite(payoutField) && Number.isFinite(usdIn) === false && Number.isFinite(coinsIn)) {
    // coins already set from explicit coin field — ignore payout
  }

  // Bare amount/reward is ALWAYS coins
  if (!Number.isFinite(coinsIn) && Number.isFinite(ambiguous)) {
    coinsIn = ambiguous;
  }

  // Contamination: identical (or near-identical) value appears in both a coin
  // field and a USD field → prefer coins, drop the USD reading.
  if (
    Number.isFinite(coinsIn) &&
    Number.isFinite(usdIn) &&
    Math.abs(usdIn - coinsIn) < 1e-6
  ) {
    usdIn = NaN;
  }

  let coins;
  let payoutUsd;

  if (Number.isFinite(usdIn)) {
    // USD is authoritative → Layer 2: 450 user coins per $1 advertiser USD
    payoutUsd = usdIn;
    coins = Math.round(Math.abs(usdIn) * USER_COINS_PER_USD);
    if (usdIn < 0) coins = -coins;
  } else if (Number.isFinite(coinsIn)) {
    // Coins only → derive USD so ratio matches unified rate
    coins = coinsIn;
    payoutUsd = coinsIn / USER_COINS_PER_USD;
  } else {
    coins = 0;
    payoutUsd = 0;
  }

  return { coins, payoutUsd };
}

function parseProviderPayload(providerKey, q) {
  const provider = normalizeProvider(providerKey || q.provider || q.network || q.source);
  let userId = str(
    q.user_id || q.userId || q.userid || q.uid || q.subid || q.sub_id || q.sub1 ||
    q.player_id || q.playerId || q.external_user_id || q.sid,
    80
  );
  if (userId.indexOf('{') !== -1 || userId.indexOf('}') !== -1 || userId.indexOf('%7B') !== -1) {
    userId = '';
  }

  let transId = str(
    q.trans_id || q.transid || q.transaction_id || q.txid || q.tx_id ||
    q.event_id || q.conversion_id || q.oid,
    160
  );
  if (isDummyTransId(transId)) transId = '';

  const offerId = (() => {
    const v = q.offer_id || q.offerid || q.offerId || q.campaign_id || q.campid || q.ad_id || q.goal_id;
    if (v == null || String(v) === '') return null;
    const s = str(v, 120);
    if (s.indexOf('{') !== -1 || s.indexOf('}') !== -1) return null;
    return s;
  })();

  let offerName = str(
    q.offer_name || q.offername || q.offerName || q.campaign_name || q.offer || q.goal_name || q.ad_name,
    200
  ) || 'Offer Completed';
  if (offerName.indexOf('{') !== -1 || offerName.indexOf('}') !== -1) {
    offerName = 'Offer Completed';
  }

  const { coins, payoutUsd } = normalizeMoneyFields(q);

  const statusRaw = str(q.status || q.event || q.type || q.action || 'completed').toLowerCase();
  const statusClean =
    !statusRaw || statusRaw.indexOf('{') !== -1 || statusRaw.indexOf('}') !== -1
      ? 'completed'
      : statusRaw;

  const isReversal =
    statusClean.includes('charge') ||
    statusClean.includes('revers') ||
    statusClean.includes('reject') ||
    statusClean === '0' ||
    statusClean === '2' ||
    statusClean === 'failed' ||
    statusClean === 'denied' ||
    statusClean === 'chargeback' ||
    payoutUsd < 0 ||
    coins < 0;

  const coinsAbs = Math.abs(Math.floor(coins));
  const payoutAbs = Math.abs(payoutUsd);

  // Stable fallback — no time component so identical replays collide
  if (!transId) {
    transId = buildFallbackTransId(
      provider,
      userId,
      offerId,
      offerName,
      isReversal ? -coinsAbs : coinsAbs
    );
  }

  return {
    provider,
    user_id: userId,
    trans_id: transId,
    offer_id: offerId,
    offer_name: offerName,
    payout_usd: payoutAbs,
    coins_awarded: coinsAbs,
    is_reversal: isReversal,
    status: isReversal ? 'reversed' : 'completed',
    raw: q
  };
}

function isDummyTransId(tid) {
  const s = str(tid, 160).toLowerCase();
  if (!s) return true;
  if (s.indexOf('{') !== -1 || s.indexOf('}') !== -1) return true;
  if (/^(null|undefined|none|n\/a|na|test|dummy|0|-)$/i.test(s)) return true;
  return false;
}

/**
 * Stable fallback trans_id (no time bucket).
 * Same provider+user+offer+coins always maps to the same key → replays dedupe.
 */
function buildFallbackTransId(provider, userId, offerId, offerName, coinsSigned) {
  const raw = [
    str(provider, 40),
    str(userId, 80),
    str(offerId, 80) || '-',
    str(offerName, 80) || '-',
    String(coinsSigned)
  ].join('|');
  const hash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return 'fb_' + hash;
}

function verifySharedSecret(q, envName) {
  if (!envName) {
    return assertPostbackSecret('Unknown', q).ok;
  }
  const expected = process.env[envName];
  if (!expected) return false;
  const got = q.secret || q.key || q.token || q.password || q.pass || q.api_key || q.hash;
  return timingSafeEqualStr(got, expected);
}

async function matchesAutoHold(db, event) {
  const { data: rules, error } = await db
    .from('auto_hold_rules')
    .select('id, provider, offer_id, offer_name_keyword, hold_days, reason, is_active')
    .eq('is_active', true);
  if (error || !rules || !rules.length) return null;

  const prov = str(event.provider).toLowerCase();
  const oid = str(event.offer_id).toLowerCase();
  const oname = str(event.offer_name).toLowerCase();

  for (const r of rules) {
    const rp = str(r.provider || 'ALL').toLowerCase();
    if (rp !== 'all' && rp !== prov) continue;
    let matched = false;
    if (r.offer_id && oid && str(r.offer_id).toLowerCase() === oid) matched = true;
    if (r.offer_name_keyword && oname.includes(str(r.offer_name_keyword).toLowerCase())) matched = true;
    if (!r.offer_id && !r.offer_name_keyword) matched = true;
    if (matched) return r;
  }
  return null;
}

/**
 * Atomic coin delta only — service_role RPC.
 * Non-atomic read-modify-write fallback REMOVED (race-safe).
 */
async function applyCoinDelta(db, userId, delta) {
  const d = Math.trunc(Number(delta) || 0);
  if (!d) return { ok: true, coins: null, net_earned_coins: null, method: 'noop' };
  if (!userId) return { ok: false, coins: null, net_earned_coins: null, method: 'no_user' };

  try {
    const { data, error } = await db.rpc('apply_coin_delta', {
      p_user_id: userId,
      p_delta: d
    });
    if (!error) {
      const row = Array.isArray(data) ? data[0] : data;
      const newCoins = row && row.coins != null ? Number(row.coins) : null;
      const newNet = row && row.net_earned_coins != null ? Number(row.net_earned_coins) : null;
      return {
        ok: true,
        coins: newCoins,
        net_earned_coins: newNet,
        method: 'rpc'
      };
    }
    console.error('[apply_coin_delta rpc]', error.code || '', error.message || error);
    return {
      ok: false,
      coins: null,
      net_earned_coins: null,
      method: 'rpc_failed',
      error: error
    };
  } catch (e) {
    console.error('[apply_coin_delta rpc ex]', e && e.message);
    return {
      ok: false,
      coins: null,
      net_earned_coins: null,
      method: 'rpc_exception',
      error: e
    };
  }
}

/**
 * Repair/force net_earned_coins + level only (legacy helper kept for compatibility).
 * Not used by the primary credit path after the RMW removal.
 */
async function applyNetEarnedDeltaOnly(db, userId, delta) {
  const d = Math.trunc(Number(delta) || 0);
  if (!d || !userId) return { ok: false };
  try {
    const { data: prof, error } = await db
      .from('profiles')
      .select('net_earned_coins, lifetime_coins')
      .eq('id', userId)
      .maybeSingle();
    if (error) throw error;
    const curNet = Math.max(0, toNum(prof && prof.net_earned_coins, 0));
    const curLife = Math.max(0, toNum(prof && prof.lifetime_coins, 0));
    const nextNet = Math.max(0, curNet + d);
    const nextLevel = Math.floor(nextNet / 1000) + 1;
    const nextLife = d > 0 ? Math.max(curLife, nextNet) : curLife;
    const { error: upErr } = await db
      .from('profiles')
      .update({
        net_earned_coins: nextNet,
        lifetime_coins: nextLife,
        level: nextLevel
      })
      .eq('id', userId);
    if (upErr) throw upErr;
    return { ok: true, net_earned_coins: nextNet, level: nextLevel };
  } catch (e) {
    console.error('[applyNetEarnedDeltaOnly]', e && e.message);
    return { ok: false, error: e };
  }
}

async function insertLiveActivity(db, event, opts) {
  const coinsRaw = opts && opts.coins != null ? opts.coins : event.coins_awarded;
  const isRev = !!(opts && opts.reversal);
  let amount = isRev ? -Math.abs(Number(coinsRaw) || 0) : Math.abs(Number(coinsRaw) || 0);
  if (!amount) return false;

  const type = isRev ? 'offer_reversal' : 'offer_complete';
  const status = isRev ? 'Cashback' : 'Complete';
  const icon = isRev ? '↩' : '⚡';
  const transId = event.trans_id ? String(event.trans_id).trim() : null;
  const provider = event.provider ? String(event.provider).trim() : null;

  let username = null;
  try {
    if (event.user_id) {
      const { data: prof } = await db
        .from('profiles')
        .select('username')
        .eq('id', event.user_id)
        .maybeSingle();
      if (prof && prof.username && String(prof.username).trim()) {
        username = String(prof.username).trim();
      } else {
        username = 'User_' + String(event.user_id).replace(/-/g, '').slice(0, 8);
      }
    }
  } catch (_) {
    try {
      username = 'User_' + String(event.user_id || '').replace(/-/g, '').slice(0, 8);
    } catch (e2) {}
  }

  // Polarity-aware trans_id: reversals use ":rev" suffix so a prior credit row
  // with the same network trans_id never blocks the chargeback Live Feed row
  // (and never collides on a unique(trans_id) constraint if one exists).
  const storeTransId = transId
    ? (isRev ? (transId + ':rev') : transId)
    : null;

  if (storeTransId) {
    try {
      const { data: existing } = await db
        .from('live_activity')
        .select('id, type, status')
        .eq('trans_id', storeTransId)
        .limit(3);
      if (existing && existing.length) {
        if (isRev) {
          const hasRev = existing.some(function (r) {
            const t = String((r && r.type) || '').toLowerCase();
            const s = String((r && r.status) || '').toLowerCase();
            return (
              t.indexOf('revers') >= 0 ||
              s.indexOf('cashback') >= 0 ||
              s.indexOf('revers') >= 0
            );
          });
          if (hasRev) return true;
        } else {
          return true;
        }
      }
    } catch (_) {}
  }

  function clean(obj) {
    const out = {};
    Object.keys(obj).forEach(function (k) {
      if (obj[k] != null && obj[k] !== '') out[k] = obj[k];
    });
    return out;
  }

  const attempts = [
    clean({
      user_id: event.user_id,
      type: type,
      amount: amount,
      coins: amount,
      icon: icon,
      status: status,
      provider: provider,
      offer_name: event.offer_name || null,
      offer_id: event.offer_id || null,
      trans_id: storeTransId,
      username: username,
      message:
        (isRev ? '-' : '+') +
        Math.abs(amount) +
        ' coins from ' +
        (provider || 'Offerwall')
    }),
    clean({
      user_id: event.user_id,
      type: type,
      amount: amount,
      icon: icon,
      status: status,
      provider: provider,
      offer_name: event.offer_name || null,
      username: username,
      trans_id: storeTransId
    }),
    isRev
      ? clean({
          user_id: event.user_id,
          type: 'offer_reversal',
          amount: Math.abs(amount),
          coins: Math.abs(amount),
          icon: '↩',
          status: 'Cashback',
          provider: provider,
          offer_name: event.offer_name || null,
          username: username,
          trans_id: storeTransId
        })
      : null,
    clean({
      user_id: event.user_id,
      type: type,
      amount: isRev ? Math.abs(amount) : amount,
      status: status,
      provider: provider
    })
  ].filter(Boolean);

  for (let i = 0; i < attempts.length; i++) {
    try {
      const { data, error } = await db
        .from('live_activity')
        .insert(attempts[i])
        .select('id')
        .limit(1);
      if (!error && data && data.length) return true;
      if (error) {
        console.warn(
          '[live_activity] attempt',
          i + 1,
          error.message || error.code || JSON.stringify(error)
        );
      }
    } catch (e) {
      console.warn('[live_activity] attempt', i + 1, e && e.message);
    }
  }
  return false;
}

async function processPostbackEvent(event, opts) {
  const okBody = opts && opts.okBody != null ? opts.okBody : '1';
  const q = (event && event.raw) || {};

  const auth = assertPostbackSecret(event && event.provider, q);
  if (!auth.ok) {
    return { statusCode: 403, body: auth.body || 'Forbidden', detail: 'unauthorized' };
  }

  if (!event.user_id) {
    return { statusCode: 200, body: okBody, detail: 'missing_user_id' };
  }
  if (!isValidUuid(event.user_id)) {
    console.info('[postback] ignored invalid_or_placeholder_user_id', String(event.user_id).slice(0, 40));
    return { statusCode: 200, body: okBody, detail: 'invalid_or_placeholder_user_id' };
  }

  const db = getServiceDb();

  // CRITICAL: guarantee profiles row exists BEFORE any postbacks insert
  try {
    const { error: ensureErr } = await db.rpc('ensure_user_profile', { p_user_id: event.user_id });
    if (ensureErr) {
      console.warn('[postback] ensure_user_profile error', ensureErr.message || ensureErr.code || ensureErr);
      try {
        const fallbackName = 'User_' + String(event.user_id).replace(/-/g, '').slice(0, 8);
        const { error: upErr } = await db.from('profiles').upsert({
          id: event.user_id,
          username: fallbackName,
          coins: 0,
          level: 1
        }, { onConflict: 'id' });
        if (upErr) {
          console.error('[postback] profiles upsert fallback failed', upErr.message || upErr);
        }
      } catch (eUp) {
        console.error('[postback] profiles upsert fallback exception', eUp && eUp.message);
      }
    }
  } catch (eEnsure) {
    console.warn('[postback] ensure_user_profile exception', eEnsure && eEnsure.message);
    try {
      const fallbackName = 'User_' + String(event.user_id).replace(/-/g, '').slice(0, 8);
      await db.from('profiles').upsert({
        id: event.user_id,
        username: fallbackName,
        coins: 0,
        level: 1
      }, { onConflict: 'id' });
    } catch (eUp) {
      console.error('[postback] profiles upsert fallback failed', eUp && eUp.message);
    }
  }

  // If profile still missing, acknowledge 200 so networks do not endless-retry 500s
  try {
    const { data: profCheck, error: profCheckErr } = await db
      .from('profiles')
      .select('id')
      .eq('id', event.user_id)
      .maybeSingle();
    if (profCheckErr || !profCheck || !profCheck.id) {
      console.warn('[postback] profile_missing after ensure — no credit', event.user_id);
      return { statusCode: 200, body: okBody, detail: 'profile_missing' };
    }
  } catch (eProf) {
    console.warn('[postback] profile existence check failed', eProf && eProf.message);
    return { statusCode: 200, body: okBody, detail: 'profile_missing' };
  }

  // Ban enforcement — block BOTH credits and reversals for banned accounts (server-side only)
  try {
    const { data: banRow, error: banErr } = await db
      .from('profiles')
      .select('is_banned')
      .eq('id', event.user_id)
      .maybeSingle();
    if (!banErr && banRow && (banRow.is_banned === true || banRow.is_banned === 'true' || banRow.is_banned === 1)) {
      console.warn(
        '[postback] REJECT banned user — no postbacks insert / no coin delta',
        event.user_id,
        event.provider,
        event.trans_id
      );
      return { statusCode: 200, body: okBody, detail: 'banned' };
    }
  } catch (eBan) {
    // Fail-open on transient select error so legitimate traffic is not blocked
    console.warn('[postback] ban check exception (fail-open)', eBan && eBan.message);
  }

  const absCoins = Math.abs(Number(event.coins_awarded) || 0);
  const isReversalEvent = !!(
    event.is_reversal ||
    Number(event.coins_awarded) < 0 ||
    Number(event.payout_usd) < 0 ||
    /revers|chargeback|rejected/i.test(String(event.status || ''))
  );

  // Per-postback coin sanity cap (env override; default 50_000)
  const MAX_COINS_PER_POSTBACK = Math.max(
    0,
    Math.floor(Number(process.env.POSTBACK_MAX_COINS_PER_EVENT) || 50000)
  );
  // Cap applies to credits only — never drop legitimate reversals/chargebacks
  if (!isReversalEvent && MAX_COINS_PER_POSTBACK > 0 && absCoins > MAX_COINS_PER_POSTBACK) {
    console.warn(
      '[postback] REJECT coins_cap_exceeded',
      absCoins,
      '>',
      MAX_COINS_PER_POSTBACK,
      event.provider,
      event.user_id,
      event.trans_id
    );
    return { statusCode: 200, body: okBody, detail: 'coins_cap_exceeded' };
  }

  const signedCoins = isReversalEvent ? -absCoins : absCoins;
  const signedPayout = isReversalEvent
    ? -Math.abs(Number(event.payout_usd) || 0)
    : Math.abs(Number(event.payout_usd) || 0);

  // Auto-hold check (credits only)
  let holdRule = null;
  if (!isReversalEvent && absCoins > 0) {
    try {
      holdRule = await matchesAutoHold(db, event);
    } catch (e) {
      console.warn('[auto_hold]', e && e.message);
    }
  }

  // ── INSERT postbacks FIRST (atomic dedupe via direction-aware unique index) ──
  // Direction index allows one credit + one rev per (provider, trans_id).
  // 23505 = already processed → safe duplicate response, NO balance change.
  const pbStatus = isReversalEvent
    ? 'reversed'
    : (holdRule ? 'held' : (event.status || 'completed'));

  const insertPayload = {
    user_id: event.user_id,
    provider: event.provider,
    offer_id: event.offer_id,
    offer_name: event.offer_name,
    payout_usd: signedPayout,
    coins_awarded: signedCoins,
    trans_id: event.trans_id,
    status: pbStatus
  };

  let insertedId = null;
  const { data: insertedRows, error: pbErr } = await db
    .from('postbacks')
    .insert(insertPayload)
    .select('id')
    .limit(1);

  if (pbErr) {
    if (pbErr.code === '23505') {
      // Duplicate on direction-aware unique index (provider, trans_id, credit|rev).
      // If this is a REVERSAL and the index lacks a direction component, the
      // chargeback is silently dropped — surface a clear warning for operators.
      if (isReversalEvent) {
        console.warn(
          '[postbacks] 23505 on REVERSAL — chargeback may be blocked by unique index missing direction. provider=%s trans_id=%s user=%s',
          event.provider,
          event.trans_id,
          event.user_id
        );
      }
      return { statusCode: 200, body: okBody, detail: 'duplicate' };
    }
    console.error('[postbacks insert]', pbErr.code || '', pbErr.message || pbErr);
    return {
      statusCode: 500,
      body: okBody,
      detail: 'postbacks_insert_failed',
      error: (pbErr.message || String(pbErr.code) || 'insert_failed')
    };
  }

  if (insertedRows && insertedRows.length && insertedRows[0].id) {
    insertedId = insertedRows[0].id;
  }

  // Optional ledger (best-effort, never blocks)
  try {
    await db.from('postback_ledger').insert({
      user_id: event.user_id,
      provider: event.provider,
      trans_id: event.trans_id,
      offer_id: event.offer_id,
      offer_name: event.offer_name,
      coins_delta: signedCoins,
      payout_usd: signedPayout,
      status: pbStatus,
      direction: isReversalEvent ? 'reversal' : 'credit'
    });
  } catch (_) {}

  // ── BALANCE ONLY AFTER successful postbacks insert ───────────────────────
  let balanceOk = true;
  let balanceDetail = 'ok';

  if (isReversalEvent) {
    if (!absCoins) {
      balanceDetail = 'zero_coins_reversal';
    } else {
      const claw = -absCoins;
      const bal = await applyCoinDelta(db, event.user_id, claw);
      balanceOk = !!(bal && bal.ok);
      if (!balanceOk) {
        console.error('[reversal] coin clawback failed', event.user_id, claw, bal && bal.method);
        // Compensation: remove the just-inserted row so provider retry is not blocked
        if (insertedId) {
          try {
            await db.from('postbacks').delete().eq('id', insertedId);
            console.warn('[reversal] rolled back postbacks row', insertedId);
          } catch (eDel) {
            console.error('[reversal] rollback delete failed', eDel && eDel.message);
          }
        }
        balanceDetail = 'reversed_balance_failed';
      } else {
        balanceDetail = 'reversed';
      }
    }

    if (absCoins && balanceOk) {
      // user_notifications drives Personal drawer + floating toast + chargeback sound.
      // Supabase-js returns { error } — it does NOT throw — so we must check error
      // and retry with schema-safe variants (negative coins CHECK, unique trans_id, etc.).
      try {
        const notifTitle = event.offer_name || 'Offer reversed';
        const notifMsg =
          (event.offer_name || 'Offer') +
          ' (' +
          (event.provider || 'Offerwall') +
          ') reversed -' +
          absCoins +
          ' coins';
        const baseTid = event.trans_id ? String(event.trans_id).trim() : '';
        const revTid = baseTid ? baseTid + ':rev' : null;
        // Mirror the WORKING credit insert shape (same columns). Prefer type values
        // the table already accepts (offer_complete may be the only enum value).
        // Client detects chargeback via negative coins + "reversed"/"cashback" in message/title.
        const creditShape = function (typeVal, coinsVal, tidVal) {
          return {
            user_id: event.user_id,
            title: notifTitle,
            message: notifMsg,
            type: typeVal,
            coins: coinsVal,
            provider: event.provider || null,
            offer_name: event.offer_name || null,
            trans_id: tidVal
          };
        };
        // Polarity-aware unique index: (user_id, trans_id, type) — credit + reversal
        // may share the same network trans_id when type differs.
        const attempts = [
          // Preferred: offer_reversal + negative coins + original network trans_id
          creditShape('offer_reversal', -absCoins, baseTid || null),
          creditShape('offer_reversal', -absCoins, revTid || null),
          creditShape('offer_reversed', -absCoins, baseTid || null),
          creditShape('chargeback', -absCoins, baseTid || null),
          // Absolute coins if CHECK (coins >= 0)
          creditShape('offer_reversal', absCoins, baseTid || null),
          creditShape('offer_reversal', absCoins, revTid || null),
          // Fallback type offer_complete with reverse message (client still detects via message/coins)
          creditShape('offer_complete', -absCoins, revTid || baseTid || null),
          creditShape('offer_complete', absCoins, revTid || null),
          {
            user_id: event.user_id,
            title: notifTitle,
            message: notifMsg,
            type: 'offer_reversal',
            coins: -absCoins
          },
          {
            user_id: event.user_id,
            title: notifTitle,
            message: notifMsg,
            type: 'offer_reversal',
            coins: absCoins
          }
        ];
        let notifOk = false;
        for (let ai = 0; ai < attempts.length; ai++) {
          try {
            const payload = attempts[ai];
            // Drop null/empty optional fields
            Object.keys(payload).forEach(function (k) {
              if (payload[k] == null || payload[k] === '') delete payload[k];
            });
            const { data: nData, error: nErr } = await db
              .from('user_notifications')
              .insert(payload)
              .select('id')
              .limit(1);
            if (!nErr && nData && nData.length) {
              notifOk = true;
              break;
            }
            if (nErr) {
              console.error(
                '[reversal notif] attempt',
                ai + 1,
                nErr.code || '',
                nErr.message || nErr,
                nErr.details || ''
              );
              // Unique violation on this variant — try next
              if (nErr.code === '23505') continue;
            }
          } catch (eAtt) {
            console.error('[reversal notif] attempt', ai + 1, 'ex', eAtt && eAtt.message);
          }
        }
        if (!notifOk) {
          console.error(
            '[reversal notif] ALL attempts failed',
            event.user_id,
            event.provider,
            event.trans_id,
            absCoins
          );
        }
      } catch (e) {
        console.error('[reversal notif] outer', e && e.message);
      }
      // Explicit Live Feed row for chargebacks (DB trigger may only emit credits)
      try {
        await insertLiveActivity(db, event, { reversal: true, coins: absCoins });
      } catch (eLa) {
        console.warn('[reversal live_activity]', eLa && eLa.message);
      }
    }

    return {
      statusCode: balanceOk ? 200 : 500,
      body: okBody,
      detail: balanceDetail || (balanceOk ? 'reversed' : 'reversed_balance_failed')
    };
  }

  // ── Credit path ──────────────────────────────────────────────────────────
  if (absCoins <= 0) {
    return { statusCode: 200, body: okBody, detail: 'zero_coins_logged' };
  }

  if (holdRule) {
    const holdDays = Math.max(0, toNum(holdRule.hold_days, 30));
    const releaseAt = holdDays > 0 ? new Date(Date.now() + holdDays * 86400000).toISOString() : null;
    try {
      await db.from('offer_holds').insert({
        user_id: event.user_id,
        provider: event.provider,
        offer_id: event.offer_id,
        offer_name: event.offer_name,
        coins: absCoins,
        status: 'ON_HOLD',
        hold_days: holdDays,
        release_at: releaseAt,
        reason: holdRule.reason || ('Auto-hold (' + holdDays + 'd)'),
        trans_id: event.trans_id
      });
    } catch (e2) {
      console.error('[offer_holds]', e2 && e2.message);
    }
    try {
      await db.from('user_notifications').insert({
        user_id: event.user_id,
        title: 'Offer On Hold',
        message:
          event.offer_name +
          ' · ' +
          absCoins +
          ' coins held' +
          (holdDays ? ' for ' + holdDays + ' days' : ''),
        type: 'offer_hold',
        coins: absCoins
      });
    } catch (e) {
      console.warn('[notif hold]', e && e.message);
    }
    return { statusCode: 200, body: okBody, detail: 'held' };
  }

  // Credit coins only after successful insert and not held
  const credit = await applyCoinDelta(db, event.user_id, absCoins);
  balanceOk = !!(credit && credit.ok);
  if (!balanceOk) {
    console.error('[profiles credit] failed', event.user_id, absCoins, credit && credit.method);
    // Compensation: delete the postbacks row so a retry can succeed
    if (insertedId) {
      try {
        await db.from('postbacks').delete().eq('id', insertedId);
        console.warn('[credit] rolled back postbacks row', insertedId);
      } catch (eDel) {
        console.error('[credit] rollback delete failed', eDel && eDel.message);
      }
    }
    balanceDetail = 'credited_balance_failed';
  } else {
    balanceDetail = 'credited';
  }

  if (balanceOk) {
    // Mirror reversal reliability: check insert error (Supabase does not throw)
    try {
      const creditNotif = {
        user_id: event.user_id,
        title: event.offer_name || 'Offer Completed',
        message:
          '+' +
          absCoins +
          ' coins from ' +
          (event.provider || 'Offerwall') +
          (event.offer_name ? ' · ' + event.offer_name : ''),
        type: 'offer_complete',
        coins: absCoins,
        provider: event.provider || null,
        offer_name: event.offer_name || null,
        trans_id: event.trans_id || null
      };
      Object.keys(creditNotif).forEach(function (k) {
        if (creditNotif[k] == null || creditNotif[k] === '') delete creditNotif[k];
      });
      const { data: cnData, error: cnErr } = await db
        .from('user_notifications')
        .insert(creditNotif)
        .select('id')
        .limit(1);
      if (cnErr) {
        console.error('[user_notifications credit]', cnErr.code || '', cnErr.message || cnErr);
        // Retry without optional cols if unique/constraint failed
        try {
          const { error: cnErr2 } = await db.from('user_notifications').insert({
            user_id: event.user_id,
            title: creditNotif.title,
            message: creditNotif.message,
            type: 'offer_complete',
            coins: absCoins
          });
          if (cnErr2) console.error('[user_notifications credit retry]', cnErr2.message || cnErr2);
        } catch (e2) {
          console.error('[user_notifications credit retry ex]', e2 && e2.message);
        }
      } else if (!cnData || !cnData.length) {
        console.warn('[user_notifications credit] empty result');
      }
    } catch (e) {
      console.error('[user_notifications credit] outer', e && e.message);
    }

    // Explicit Live Feed row for credits (same as reversals). Do not rely only on DB trigger —
    // missing trigger/RLS caused subsequent credits to update profiles/postbacks but skip Live Feed.
    try {
      await insertLiveActivity(db, event, { reversal: false, coins: absCoins });
    } catch (eLa) {
      console.warn('[credit live_activity]', eLa && eLa.message);
    }
  }

  return {
    statusCode: balanceOk ? 200 : 500,
    body: okBody,
    detail: balanceDetail || (balanceOk ? 'credited' : 'credited_balance_failed')
  };
}

module.exports = {
  parseProviderPayload,
  processPostbackEvent,
  verifySharedSecret,
  assertPostbackSecret,
  normalizeProvider,
  normalizeMoneyFields,
  isValidUuid,
  buildFallbackTransId,
  OFFERWALL_USER_COINS_PER_USD,
  USER_COINS_PER_USD,
  COINS_PER_USD: OFFERWALL_USER_COINS_PER_USD
};
