/* referral.js — Standalone 7% referral system (UI + ref capture)
   Commission is applied at DB level via SQL trigger — no changes to offers.js.
*/
(function () {
  'use strict';

  const REF_STORAGE_KEY = 'gollah_ref_code_v1';
  const REF_APPLIED_KEY = 'gollah_ref_applied_v1';


  /** Parse get_public_profiles RPC result → array of public profile objects */
  function parsePublicProfiles(data) {
    try {
      if (data == null) return [];
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch (e) { return []; }
      }
      if (Array.isArray(data)) return data;
      if (data && Array.isArray(data.profiles)) return data.profiles;
      if (data && Array.isArray(data.data)) return data.data;
      return [];
    } catch (e) { return []; }
  }

  async function fetchPublicProfilesByIds(ids) {
    var out = [];
    if (!window.db || !ids || !ids.length) return out;
    var uniq = [];
    var seen = {};
    ids.forEach(function (id) {
      var s = String(id || '').trim();
      if (!s || seen[s]) return;
      seen[s] = 1;
      uniq.push(s);
    });
    try {
      for (var i = 0; i < uniq.length; i += 200) {
        var chunk = uniq.slice(i, i + 200);
        try {
          var res = await db.rpc('get_public_profiles', { p_ids: chunk });
          if (res && !res.error) {
            parsePublicProfiles(res.data).forEach(function (row) {
              if (row && row.id) out.push(row);
            });
          }
        } catch (eC) {}
      }
    } catch (e) {}
    return out;
  }


  function getQueryRef() {
    try {
      const params = new URLSearchParams(window.location.search || '');
      const ref = (params.get('ref') || '').trim();
      if (ref && ref.length >= 8 && ref.length <= 64) return ref;
    } catch (e) {}
    return '';
  }

  function persistIncomingRef() {
    try {
      const ref = getQueryRef();
      if (!ref) return;
      // Never store self-ref if already logged in as that user
      try {
        if (typeof currentUser !== 'undefined' && currentUser && currentUser.id === ref) return;
      } catch (e) {}
      localStorage.setItem(REF_STORAGE_KEY, ref);
    } catch (e) {}
  }

  function getStoredRef() {
    try {
      return (localStorage.getItem(REF_STORAGE_KEY) || '').trim();
    } catch (e) { return ''; }
  }

  /** Link referred_by on profiles after signup (once). Clears pending ref key when bound. */
  async function applyReferralToProfile(userId) {
    if (!userId || !window.db) return false;
    try {
      if (localStorage.getItem(REF_APPLIED_KEY + '_' + userId) === '1') {
        try { localStorage.removeItem(REF_STORAGE_KEY); } catch (eC) {}
        return false;
      }
    } catch (e) {}
    const ref = getStoredRef();
    if (!ref || ref === userId) {
      if (ref === userId) {
        try { localStorage.removeItem(REF_STORAGE_KEY); } catch (eS) {}
      }
      return false;
    }
    var bound = false;
    try {
      // Own row only (profiles_select_own) — if already bound, stop
      try {
        const { data: row } = await db.from('profiles').select('id, referred_by').eq('id', userId).maybeSingle();
        if (row && row.referred_by) {
          try { localStorage.setItem(REF_APPLIED_KEY + '_' + userId, '1'); } catch (e) {}
          try { localStorage.removeItem(REF_STORAGE_KEY); } catch (e2) {}
          return false;
        }
      } catch (eOwn) {}

      // Server-side bind: validates referrer, self, circular — no cross-user client reads
      const { data, error } = await db.rpc('bind_referral', { p_ref: ref });
      if (error) {
        // Transient — keep pending ref for retry
        console.warn('[referral] bind_referral', error.message || error);
        return false;
      }
      var res = data;
      if (typeof res === 'string') {
        try { res = JSON.parse(res); } catch (eJ) { res = null; }
      }
      // Accept ok:true or boolean true; treat already_bound / invalid as terminal clear
      if (res === true || (res && res.ok === true)) {
        bound = true;
      } else if (res && (res.error === 'already_bound' || res.error === 'invalid_ref' || res.error === 'self' || res.error === 'circular' || res.ok === false)) {
        var errCode = String(res.error || '');
        if (errCode === 'already_bound') {
          try { localStorage.setItem(REF_APPLIED_KEY + '_' + userId, '1'); } catch (e) {}
        }
        if (errCode === 'invalid_ref' || errCode === 'self' || errCode === 'circular') {
          try { localStorage.removeItem(REF_STORAGE_KEY); } catch (eDrop) {}
        }
        if (errCode === 'already_bound') {
          try { localStorage.removeItem(REF_STORAGE_KEY); } catch (e2) {}
        }
        return false;
      } else if (!error && data != null && res == null) {
        // Some deployments return void/null on success
        bound = true;
      }

      if (bound) {
        try { localStorage.setItem(REF_APPLIED_KEY + '_' + userId, '1'); } catch (e) {}
        try { localStorage.removeItem(REF_STORAGE_KEY); } catch (e2) {}
      }
    } catch (e) {}
    if (bound) {
      try { await refreshReferralProfileStats(userId); } catch (eR) {}
      try {
        if (typeof softRefreshActiveProfileView === 'function') softRefreshActiveProfileView();
        else if (typeof refreshProfileInPlaceOnly === 'function') refreshProfileInPlaceOnly();
        else if (typeof currentTab !== 'undefined' && currentTab === 'profile' && typeof renderProfile === 'function') renderProfile();
      } catch (eUi) {}
    }
    return bound;
  }

  /**
   * Canonical referral stats for Profile boxes + Referrals modal (same queries).
   * Returns { referrerLabel, usersReferred, totalEarnings, active, rows }
   */
  async function refreshReferralProfileStats(userId) {
    var out = { referrerLabel: '—', usersReferred: 0, totalEarnings: 0, active: 0, rows: [] };
    if (!window.db || !userId) {
      try {
        window.__gollahReferrerLabel = out.referrerLabel;
        window.__gollahReferralEarnings = 0;
        window.__gollahUsersReferred = 0;
      } catch (e0) {}
      return out;
    }
    try {
      // Who referred ME
      const { data: me } = await db.from('profiles').select('referred_by').eq('id', userId).maybeSingle();
      var rid = me && me.referred_by ? String(me.referred_by) : '';
      if (rid) {
        out.referrerLabel = rid.length > 10 ? (rid.slice(0, 8) + '...') : rid;
        try {
          var pubs = await fetchPublicProfilesByIds([rid]);
          if (pubs && pubs[0] && pubs[0].username && String(pubs[0].username).trim()) {
            out.referrerLabel = String(pubs[0].username).trim();
          }
        } catch (eN) {}
      }
    } catch (e1) {}
    try {
      const inv = await db.from('profiles').select('id', { count: 'exact', head: true }).eq('referred_by', userId);
      if (inv && typeof inv.count === 'number') out.usersReferred = inv.count;
    } catch (e2) {}
    try {
      const { data: earnRows } = await db.from('referral_earnings').select('coins, referred_user_id').eq('referrer_id', userId);
      var activeSet = {};
      (earnRows || []).forEach(function (r) {
        out.totalEarnings += Number(r.coins) || 0;
        if (r.referred_user_id) activeSet[String(r.referred_user_id)] = 1;
      });
      out.active = Object.keys(activeSet).length;
    } catch (e3) {}
    try {
      window.__gollahReferrerLabel = out.referrerLabel;
      window.__gollahReferralEarnings = out.totalEarnings;
      window.__gollahUsersReferred = out.usersReferred;
      var el1 = document.getElementById('profile-stat-referrer');
      var el2 = document.getElementById('profile-stat-ref-earn');
      var el3 = document.getElementById('profile-stat-ref-users');
      if (el1) el1.textContent = out.referrerLabel;
      if (el2) el2.textContent = Number(out.totalEarnings).toLocaleString();
      if (el3) el3.textContent = Number(out.usersReferred).toLocaleString();
    } catch (eFill) {}
    return out;
  }

  function getCurrentUserId() {
    try {
      if (typeof currentUser !== 'undefined' && currentUser && currentUser.id) return currentUser.id;
    } catch (e) {}
    return null;
  }

  function getReferralLink(userId) {
    const id = userId || getCurrentUserId() || '';
    var base = 'https://gollah.top';
    try {
      if (typeof location !== 'undefined' && location.origin && /^https?:/i.test(location.origin)) {
        base = location.origin;
      }
    } catch (eB) {}
    return base.replace(/\/$/, '') + '/?ref=' + encodeURIComponent(id);
  }

  var REFERRAL_SWR_PREFIX = 'gollah_referral_swr_v1_';
  var __referralSwrMem = Object.create(null);

  function referralSwrKey(uid) {
    return REFERRAL_SWR_PREFIX + String(uid || '');
  }
  function readReferralSwr(uid) {
    if (!uid) return null;
    try {
      if (__referralSwrMem[uid]) return __referralSwrMem[uid];
    } catch (e0) {}
    try {
      var raw = localStorage.getItem(referralSwrKey(uid));
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || typeof o !== 'object') return null;
      __referralSwrMem[uid] = o;
      return o;
    } catch (e) { return null; }
  }
  function writeReferralSwr(uid, stats) {
    if (!uid || !stats) return;
    try {
      var payload = {
        invited: Number(stats.invited) || 0,
        active: Number(stats.active) || 0,
        totalCoins: Number(stats.totalCoins) || 0,
        rows: Array.isArray(stats.rows) ? stats.rows : [],
        ts: Date.now()
      };
      __referralSwrMem[uid] = payload;
      localStorage.setItem(referralSwrKey(uid), JSON.stringify(payload));
    } catch (e) {}
  }
  function clearReferralSwr(uid) {
    try {
      if (uid) {
        delete __referralSwrMem[uid];
        localStorage.removeItem(referralSwrKey(uid));
      } else {
        __referralSwrMem = Object.create(null);
        var kill = [];
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i) || '';
          if (k.indexOf(REFERRAL_SWR_PREFIX) === 0) kill.push(k);
        }
        kill.forEach(function (k) { try { localStorage.removeItem(k); } catch (e2) {} });
      }
    } catch (e) {}
  }
  try { window.clearReferralSwr = clearReferralSwr; } catch (eW) {}


  function isReferralDrawerOpen() {
    const m = document.getElementById('referral-modal');
    return !!(m && (m.classList.contains('wizard-panel-open') || m.classList.contains('notif-dropdown-open')) && !m.classList.contains('hidden'));
  }

  function closeReferralModal() {
    const m = document.getElementById('referral-modal');
    if (!m) return;
    m.classList.remove('wizard-panel-open', 'notif-dropdown-open');
    m.classList.add('hidden');
    try {
      m.style.display = 'none';
      m.style.pointerEvents = 'none';
    } catch (e) {}
  }

  function closeReferralOrGoBack(e) {
    try {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
    } catch (e0) {}
    closeReferralModal();
    try {
      if (typeof toggleProfileDropdown === 'function') {
        // Re-open profile dropdown cleanly
        const dd = document.getElementById('profile-dropdown');
        if (dd && (dd.classList.contains('hidden') || dd.style.display === 'none')) {
          toggleProfileDropdown();
        }
      }
    } catch (e1) {}
  }

  async function fetchReferralStats(userId) {
    const empty = { invited: 0, active: 0, totalCoins: 0, rows: [] };
    if (!window.db || !userId) return empty;
    try {
      // Earnings are owned by referrer — safe under RLS. Profile rows of referred users
      // are resolved via get_public_profiles (no cross-user profiles SELECT).
      var earnRes = await db
        .from('referral_earnings')
        .select('referred_user_id, coins, created_at')
        .eq('referrer_id', userId)
        .order('created_at', { ascending: false })
        .limit(500);
      if (earnRes && earnRes.error) return empty;

      let commissionMap = {};
      let totalCoins = 0;
      let idSet = {};
      (earnRes.data || []).forEach(function (c) {
        const k = String(c.referred_user_id || '');
        const n = Number(c.coins) || 0;
        totalCoins += n;
        if (k) {
          commissionMap[k] = (commissionMap[k] || 0) + n;
          idSet[k] = 1;
        }
      });

      // Optional: own-row invite count (profiles_select_own cannot see others)
      var invitedCount = Object.keys(idSet).length;
      try {
        const inv = await db.from('profiles').select('id', { count: 'exact', head: true }).eq('referred_by', userId);
        if (inv && typeof inv.count === 'number' && inv.count > invitedCount) invitedCount = inv.count;
      } catch (eInv) {}

      var pubs = await fetchPublicProfilesByIds(Object.keys(idSet));
      var byId = {};
      (pubs || []).forEach(function (p) {
        if (p && p.id) byId[String(p.id)] = p;
      });

      let active = 0;
      const activeSeen = {};
      Object.keys(commissionMap).forEach(function (k) {
        if (commissionMap[k] > 0) activeSeen[k] = 1;
      });
      const rows = Object.keys(idSet).map(function (id) {
        const pr = byId[id] || {};
        const earned = commissionMap[id] || 0;
        const net = Number(pr.net_earned_coins) || 0;
        if (earned > 0 || net > 0) activeSeen[id] = 1;
        return {
          id: id,
          username: pr.username || 'User',
          avatar_url: pr.avatar_url || 'assets/avatars/01 (1).png',
          commission: earned,
          joined: pr.created_at || null
        };
      });
      active = Object.keys(activeSeen).length;

      try {
        window.__gollahUsersReferred = invitedCount;
        window.__gollahReferralEarnings = totalCoins;
        var el2 = document.getElementById('profile-stat-ref-earn');
        var el3 = document.getElementById('profile-stat-ref-users');
        if (el2) el2.textContent = Number(totalCoins).toLocaleString();
        if (el3) el3.textContent = Number(invitedCount).toLocaleString();
      } catch (eSync) {}

      var out = { invited: invitedCount, active: active, totalCoins: totalCoins, rows: rows };
      try { writeReferralSwr(userId, out); } catch (eW) {}
      return out;
    } catch (e) {
      return empty;
    }
  }

  function formatJoined(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      return d.toLocaleDateString();
    } catch (e) { return ''; }
  }

  function paintReferralModalShell(userId, stats) {
    const body = document.getElementById('referral-modal-body');
    if (!body) return;
    const link = getReferralLink(userId);
    stats = stats || { invited: 0, active: 0, totalCoins: 0, rows: [] };
    var hasRows = stats.rows && stats.rows.length;
    var rowsHtml = hasRows
      ? stats.rows.map(function (r) {
          return (
            '<div class="flex items-center gap-3 bg-[#151A23] border border-[#2A3344] rounded-xl px-3 py-2.5">' +
              '<img src="' + String(r.avatar_url || '').replace(/"/g, '') + '" class="w-8 h-8 rounded-full object-cover bg-[#2A3344]" onerror="this.src=\'assets/avatars/01 (1).png\'" />' +
              '<div class="min-w-0 flex-1">' +
                '<div class="text-[13px] font-semibold text-white truncate">' + String(r.username || 'User').replace(/</g, '&lt;') + '</div>' +
                '<div class="text-[10px] text-slate-500">Joined ' + formatJoined(r.joined) + '</div>' +
              '</div>' +
              '<div class="text-[12px] font-bold text-[#00d672] tabular-nums">+' + Number(r.commission || 0).toLocaleString() + '</div>' +
            '</div>'
          );
        }).join('')
      : (stats._pending
          ? '<p class="text-[12px] text-slate-500 text-center py-4">Updating referrals…</p>'
          : '<p class="text-[12px] text-slate-500 text-center py-4">No referrals yet. Share your link to start earning.</p>');

    body.innerHTML =
      '<div class="bg-[#151A23] border border-[#2A3344] rounded-xl p-3.5 flex flex-col gap-2">' +
        '<label class="text-[11px] font-bold text-slate-400 uppercase tracking-wide">Your referral link</label>' +
        '<div class="flex items-center gap-2">' +
          '<input id="referral-link-input" type="text" readonly value="' + link.replace(/"/g, '&quot;') + '" class="flex-1 min-w-0 bg-[#0D1117] border border-[#2A3344] rounded-lg px-3 py-2 text-[11px] text-slate-200 font-mono" />' +
          '<button type="button" id="referral-copy-btn" class="shrink-0 bg-[#00d672] hover:bg-[#00be64] text-black font-bold text-[12px] px-3.5 py-2 rounded-lg transition">Copy</button>' +
        '</div>' +
        '<p class="text-[11px] text-emerald-400/90 font-semibold">Earn 7% lifetime commission whenever your referrals complete offers!</p>' +
      '</div>' +
      '<div class="grid grid-cols-3 gap-2">' +
        '<div class="bg-[#151A23] border border-[#2A3344] rounded-xl p-3 text-center">' +
          '<div class="text-[10px] text-slate-500 font-semibold mb-1">Invited</div>' +
          '<div id="referral-stat-invited" class="text-[16px] font-black text-white">' + (stats._pending && !hasRows ? '—' : Number(stats.invited || 0)) + '</div>' +
        '</div>' +
        '<div class="bg-[#151A23] border border-[#2A3344] rounded-xl p-3 text-center">' +
          '<div class="text-[10px] text-slate-500 font-semibold mb-1">Active</div>' +
          '<div id="referral-stat-active" class="text-[16px] font-black text-white">' + (stats._pending && !hasRows ? '—' : Number(stats.active || 0)) + '</div>' +
        '</div>' +
        '<div class="bg-[#151A23] border border-[#2A3344] rounded-xl p-3 text-center">' +
          '<div class="text-[10px] text-slate-500 font-semibold mb-1">Earned</div>' +
          '<div id="referral-stat-earned" class="text-[16px] font-black text-[#00d672]">' + (stats._pending && !hasRows ? '—' : Number(stats.totalCoins || 0).toLocaleString()) + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="flex flex-col gap-2">' +
        '<div class="text-[12px] font-bold text-slate-300">Your referrals</div>' +
        '<div id="referral-list-host" class="flex flex-col gap-2 max-h-[220px] overflow-y-auto custom-scroll">' + rowsHtml + '</div>' +
      '</div>';

    const copyBtn = document.getElementById('referral-copy-btn');
    const input = document.getElementById('referral-link-input');
    if (copyBtn && input) {
      copyBtn.onclick = function () {
        try {
          input.select();
          input.setSelectionRange(0, 999);
          navigator.clipboard.writeText(input.value).then(function () {
            copyBtn.textContent = 'Copied!';
            setTimeout(function () { copyBtn.textContent = 'Copy'; }, 1500);
          }).catch(function () {
            document.execCommand('copy');
            copyBtn.textContent = 'Copied!';
            setTimeout(function () { copyBtn.textContent = 'Copy'; }, 1500);
          });
        } catch (e) {}
      };
    }
    if (window.lucide) try { lucide.createIcons(); } catch (e) {}
  }

  async function renderReferralModalBody() {
    const body = document.getElementById('referral-modal-body');
    if (!body) return;
    const userId = getCurrentUserId();
    if (!userId) {
      body.innerHTML = '<p class="text-[13px] text-slate-400 text-center py-8">Please log in to view referrals.</p>';
      return;
    }
    // Instant: link + cached stats (or skeleton) — never full-body Loading…
    var cached = null;
    try { cached = readReferralSwr(userId); } catch (eC) {}
    if (cached) {
      paintReferralModalShell(userId, cached);
    } else {
      paintReferralModalShell(userId, { invited: 0, active: 0, totalCoins: 0, rows: [], _pending: true });
    }
    // Silent background refresh
    try {
      var fresh = await fetchReferralStats(userId);
      if (!isReferralDrawerOpen()) return;
      paintReferralModalShell(userId, fresh);
    } catch (eF) {}
  }


  function prefetchReferralStatsIdle() {
    try {
      var uid = getCurrentUserId();
      if (!uid || !window.db) return;
      fetchReferralStats(uid).catch(function () {});
    } catch (e) {}
  }
  try { window.prefetchReferralStatsIdle = prefetchReferralStatsIdle; } catch (ePf) {}

  function openReferralModal() {
    try {
      if (typeof currentUser === 'undefined' || !currentUser) {
        if (typeof openAuthModal === 'function') openAuthModal(false);
        else if (typeof requireLogin === 'function') requireLogin('Please login to view referrals.');
        return;
      }
    } catch (e) {
      if (typeof openAuthModal === 'function') openAuthModal(false);
      return;
    }
    // Mutual exclusivity with other right drawers
    try {
      const pd = document.getElementById('profile-dropdown');
      if (pd) {
        pd.classList.add('hidden');
        pd.style.display = 'none';
      }
    } catch (ePd) {}
    try {
      const notif = document.getElementById('notifications-modal');
      if (notif) {
        notif.classList.remove('notif-dropdown-open', 'notif-drawer-open', 'wizard-panel-open');
        notif.classList.add('hidden');
        notif.style.display = 'none';
        notif.style.pointerEvents = 'none';
      }
    } catch (eN) {}
    try {
      if (typeof closeDailyClaimModal === 'function') closeDailyClaimModal();
    } catch (eD) {}

    const m = document.getElementById('referral-modal');
    if (!m) return;
    m.classList.remove('hidden');
    m.style.display = 'flex';
    m.style.pointerEvents = 'auto';
    void m.offsetWidth;
    m.classList.add('wizard-panel-open');
    try { window.__gollahReferralOpenedAt = Date.now(); } catch (eOpen) {}
    renderReferralModalBody();
    if (window.lucide) try { lucide.createIcons(); } catch (e) {}
  }

  // Apply referral after login/signup settles
  function watchApplyReferral() {
    setInterval(function () {
      try {
        if (typeof currentUser !== 'undefined' && currentUser && currentUser.id) {
          applyReferralToProfile(currentUser.id);
        }
      } catch (e) {}
    }, 4000);
    setTimeout(function () {
      try {
        if (typeof currentUser !== 'undefined' && currentUser && currentUser.id) {
          applyReferralToProfile(currentUser.id);
        }
      } catch (e) {}
    }, 1500);
    setTimeout(function () {
      try {
        if (typeof currentUser !== 'undefined' && currentUser && currentUser.id) {
          applyReferralToProfile(currentUser.id);
        }
      } catch (e) {}
    }, 5000);
  }

  function initReferralModule() {
    persistIncomingRef();
    watchApplyReferral();
    // Outside-click closes referral drawer (same pattern as daily claim; 250ms open guard)
    document.addEventListener('click', function (ev) {
      try {
        if (!isReferralDrawerOpen()) return;
        // Mobile full-page mode: never close on outside tap/scroll (≤768px)
        if (typeof window !== 'undefined' && window.innerWidth <= 768) return;
        if (window.__gollahReferralOpenedAt && (Date.now() - window.__gollahReferralOpenedAt) < 250) return;
        const m = document.getElementById('referral-modal');
        if (!m) return;
        if (m.contains(ev.target)) return;
        const t = ev.target;
        if (t.closest && (
          t.closest('#dropdown-referral-btn') ||
          t.closest('[onclick*="openReferralModal"]') ||
          t.closest('#referralBackBtn')
        )) return;
        closeReferralModal();
      } catch (eOut) {}
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isReferralDrawerOpen()) closeReferralModal();
    });
    window.openReferralModal = openReferralModal;
    window.closeReferralModal = closeReferralModal;
    window.closeReferralOrGoBack = closeReferralOrGoBack;
    window.GollahReferral = {
      openReferralModal: openReferralModal,
      closeReferralModal: closeReferralModal,
      getReferralLink: getReferralLink,
      getStoredRef: getStoredRef,
      applyReferralToProfile: applyReferralToProfile,
      refreshReferralProfileStats: refreshReferralProfileStats,
      fetchReferralStats: fetchReferralStats
    };
    try { window.refreshReferralProfileStats = refreshReferralProfileStats; } catch (eW) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initReferralModule);
  } else {
    initReferralModule();
  }
})();
