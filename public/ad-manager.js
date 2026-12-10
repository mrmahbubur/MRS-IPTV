/**
 * M R S IPTV - Free-Only Monetag Ad Manager (ad-manager.js)
 * Loads Monetag banners, sticky mobile banner (when Monetag regular ads are enabled),
 * EU/UK consent banner, Monetag scripts (ONLY when showRegularAds === true),
 * safe popunder capping, and batched analytics ONLY when MRS_ADS.state() === "free".
 */
(function (win, doc) {
  'use strict';

  var NS = 'mrs_ads_';
  var CONSENT_KEY = NS + 'consent_v1';
  var VISITS_KEY = NS + 'visits';
  var POP_HIST_KEY = NS + 'pop_hist';
  var INTERSTITIAL_HIST_KEY = NS + 'interstitial_hist';
  var PUSH_NO_UNTIL_KEY = NS + 'push_no_until';
  var STICKY_CLOSED_KEY = NS + 'sticky_closed_session';
  var STICKY_IDX_KEY = NS + 'sticky_idx';
  var BLOCKER_NOTICE_COUNT_KEY = NS + 'blocker_notice_visits';

  var eventQueue = [];
  var flushTimer = null;
  var pushTimer = null;
  var managerBootedForFree = false;
  var popunderHandlerBound = false;
  var sessionPopNetworkUsed = false;
  var activeConfigFetch = null;

  var serverFormatConfig = {
    formats: {
      banner: true,
      sticky: true,
      popunder: false,
      interstitial: true,
      push: false
    },
    testMode: false,
    daily: {
      requiredAdsPerDay: 1,
      dayTimezone: 'Asia/Dhaka',
      dayStartHour: 4,
      minWatchMs: 10000,
      preloadTimeoutMs: 4000,
      secondAdMinViewMinutes: 30,
      adFailureMode: 'allowOnce'
    },
    monetag: {
      verificationId: 'fa9656182dbc7301dcd9a2326441dcf3',
      vignetteZoneId: '11242067',
      interstitialZoneId: '11242067',
      popunderZoneId: '11226634',
      showRegularAds: true,
      rewardedEnabled: false,
      rewardedShowFn: null,
      rewardedZoneId: null,
      rewardedUrl: null,
      zones: null,
      caps: {
        popunderCooldownMs: 1800000,
        popunderMaxPerDay: 3,
        interstitialCooldownMs: 180000,
        interstitialMaxPerDay: 12,
        pushDelayMs: 60000,
        pushMinVisits: 2,
        pushDeclineDays: 30,
        emptySlotCollapseMs: 4000
      }
    },
    rewards: {
      durationMinutes: 60,
      minWatchMs: 15000,
      cooldownMinutes: 180,
      maxPerDevicePerDay: 3,
      unlocksVipChannels: true,
      countsTowardDailyPass: true,
      anyRewardedAvailable: false
    }
  };

  var EU_UK_TIMEZONES = [
    'Europe/London', 'Europe/Dublin', 'Europe/Paris', 'Europe/Berlin', 'Europe/Madrid',
    'Europe/Rome', 'Europe/Amsterdam', 'Europe/Brussels', 'Europe/Vienna', 'Europe/Zurich',
    'Europe/Stockholm', 'Europe/Oslo', 'Europe/Copenhagen', 'Europe/Helsinki', 'Europe/Warsaw',
    'Europe/Prague', 'Europe/Lisbon', 'Europe/Athens', 'Europe/Bucharest', 'Europe/Budapest',
    'Europe/Sofia', 'Europe/Zagreb', 'Europe/Bratislava', 'Europe/Ljubljana', 'Europe/Tallinn',
    'Europe/Riga', 'Europe/Vilnius', 'Europe/Luxembourg', 'Europe/Malta', 'Europe/Nicosia',
    'Atlantic/Reykjavik'
  ];

  function lsGet(k) {
    try { return win.localStorage ? win.localStorage.getItem(k) : null; } catch (e) { return null; }
  }
  function lsSet(k, v) {
    try { if (win.localStorage) win.localStorage.setItem(k, v); } catch (e) {}
  }

  function parseTimestampMs(tsOrIso) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.parseTimestampMs === 'function') {
      return Number(win.MRS_ENTITLEMENT.parseTimestampMs(tsOrIso));
    }
    if (tsOrIso === null || tsOrIso === undefined || tsOrIso === '') return NaN;
    if (typeof tsOrIso === 'number') {
      return !isNaN(tsOrIso) && Number.isFinite(tsOrIso) ? tsOrIso : NaN;
    }
    if (tsOrIso instanceof Date) {
      var dms = tsOrIso.getTime();
      return !isNaN(dms) && Number.isFinite(dms) ? dms : NaN;
    }
    if (typeof tsOrIso === 'string') {
      var trimmed = tsOrIso.trim();
      if (!trimmed) return NaN;
      var parsed = /^\d{10,16}$/.test(trimmed) ? parseInt(trimmed, 10) : Date.parse(trimmed);
      return !isNaN(parsed) && Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
  }

  function getRemainingTimestampSeconds(tsOrIso, nowMs) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.getRemainingTimestampSeconds === 'function') {
      var val = Number(win.MRS_ENTITLEMENT.getRemainingTimestampSeconds(tsOrIso, nowMs));
      return !isNaN(val) && Number.isFinite(val) ? Math.max(0, val) : 0;
    }
    var targetMs = parseTimestampMs(tsOrIso);
    if (isNaN(targetMs) || !Number.isFinite(targetMs)) return 0;
    var refNow = typeof nowMs === 'number' && !isNaN(nowMs) && Number.isFinite(nowMs) ? nowMs : Date.now();
    var diffMs = targetMs - refNow;
    return diffMs > 0 ? Math.floor(diffMs / 1000) : 0;
  }

  function isTimestampExpired(tsOrIso, nowMs) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.isTimestampExpired === 'function') {
      return Boolean(win.MRS_ENTITLEMENT.isTimestampExpired(tsOrIso, nowMs));
    }
    var parsed = parseTimestampMs(tsOrIso);
    if (isNaN(parsed) || !Number.isFinite(parsed)) return false;
    var refNow = typeof nowMs === 'number' && !isNaN(nowMs) && Number.isFinite(nowMs) ? nowMs : Date.now();
    return parsed <= refNow;
  }

  function isFreeState() {
    return Boolean(win.MRS_ADS && typeof win.MRS_ADS.state === 'function' && win.MRS_ADS.state() === 'free');
  }

  function getUserTier() {
    if (win.MRS_ADS && typeof win.MRS_ADS.tier === 'function') {
      return win.MRS_ADS.tier();
    }
    if (!isFreeState()) return 'pending';
    try {
      var rawDaily = lsGet('mrs_daily_pass');
      if (rawDaily) {
        var parsedDaily = JSON.parse(rawDaily);
        if (parsedDaily && typeof parsedDaily === 'object') {
          var expMs = parseTimestampMs(parsedDaily.expiresAt || parsedDaily.dayEndAt);
          var notExpired = isNaN(expMs) || expMs > Date.now();
          if (notExpired && (parsedDaily.tier === 'daily' || (parsedDaily.passToken && Number(parsedDaily.adsDone || 0) >= Number(parsedDaily.adsRequired || 1)))) {
            return 'daily';
          }
        }
      }
    } catch (e) {}
    return 'none';
  }

  function areExtraFormatsSuppressed() {
    if (win.MRS_ADS && typeof win.MRS_ADS.tier === 'function') {
      var t = win.MRS_ADS.tier();
      return t === 'pending' || t === 'vip' || t === 'reward' || t === 'daily' || t === 'none';
    }
    var tier = getUserTier();
    return tier === 'pending' || tier === 'vip' || tier === 'reward' || tier === 'daily';
  }

  function isNativeWebView() {
    try {
      var ua = (win.navigator && win.navigator.userAgent) || '';
      if (/wv\)/i.test(ua) || /\bAndroid\b.*\bVersion\/[\d.]+\b/i.test(ua)) return true;
      if (/(iPhone|iPod|iPad)/i.test(ua) && /AppleWebKit/i.test(ua) && !/(?:Safari|CriOS|FxiOS|EdgiOS|OPiOS)\//i.test(ua)) return true;
      if (win.webkit && win.webkit.messageHandlers) return true;
      if (win.ReactNativeWebView || win.AndroidInterface || win.__MRS_NATIVE_WEBVIEW) return true;
    } catch (e) {}
    return false;
  }

  function normalizeExclusionList(raw, preserveCase) {
    var list = [];
    if (Array.isArray(raw)) {
      list = raw;
    } else if (typeof raw === 'string' && raw.trim()) {
      list = raw.split(',');
    } else {
      return [];
    }
    var out = [];
    var seen = {};
    for (var i = 0; i < list.length; i++) {
      var item = String(list[i] === undefined || list[i] === null ? '' : list[i]).trim();
      if (!preserveCase) item = item.toLowerCase();
      if (!item || Object.prototype.hasOwnProperty.call(seen, item)) continue;
      seen[item] = true;
      out.push(item);
    }
    return out;
  }

  function getExclusionConfig() {
    var cfg = (win.MRS_ADS_CONFIG && typeof win.MRS_ADS_CONFIG === 'object') ? win.MRS_ADS_CONFIG : {};
    var ex = (cfg.exclusions && typeof cfg.exclusions === 'object' && !Array.isArray(cfg.exclusions)) ? cfg.exclusions : {};

    var rawViews = Array.isArray(ex.views) || typeof ex.views === 'string'
      ? ex.views
      : (Array.isArray(cfg.excludedViews) || typeof cfg.excludedViews === 'string' ? cfg.excludedViews : []);

    var rawPages = Array.isArray(ex.pages) || typeof ex.pages === 'string'
      ? ex.pages
      : (Array.isArray(ex.paths) || typeof ex.paths === 'string'
        ? ex.paths
        : (Array.isArray(cfg.excludedPages) || typeof cfg.excludedPages === 'string'
          ? cfg.excludedPages
          : (Array.isArray(cfg.excludedPaths) || typeof cfg.excludedPaths === 'string' ? cfg.excludedPaths : [])));

    var rawHashes = Array.isArray(ex.hashes) || typeof ex.hashes === 'string'
      ? ex.hashes
      : (Array.isArray(cfg.excludedHashes) || typeof cfg.excludedHashes === 'string' ? cfg.excludedHashes : []);

    var rawQueryParams = Array.isArray(ex.queryParams) || typeof ex.queryParams === 'string'
      ? ex.queryParams
      : (Array.isArray(cfg.excludedQueryParams) || typeof cfg.excludedQueryParams === 'string' ? cfg.excludedQueryParams : []);

    var rawSelectors = Array.isArray(ex.selectors) || typeof ex.selectors === 'string'
      ? ex.selectors
      : (Array.isArray(cfg.excludedSelectors) || typeof cfg.excludedSelectors === 'string' ? cfg.excludedSelectors : []);

    var modalOpen = typeof ex.modalOpen === 'boolean'
      ? ex.modalOpen
      : (typeof cfg.excludeWhenModalOpen === 'boolean' ? cfg.excludeWhenModalOpen : true);

    var playerActive = typeof ex.playerActive === 'boolean'
      ? ex.playerActive
      : (typeof cfg.excludeWhenPlayerActive === 'boolean' ? cfg.excludeWhenPlayerActive : true);

    return {
      views: normalizeExclusionList(rawViews, false),
      pages: normalizeExclusionList(rawPages, false),
      hashes: normalizeExclusionList(rawHashes, false),
      queryParams: normalizeExclusionList(rawQueryParams, false),
      selectors: normalizeExclusionList(rawSelectors, true),
      modalOpen: modalOpen,
      playerActive: playerActive
    };
  }

  function matchesWildcardPattern(target, pattern) {
    if (!pattern) return false;
    var parts = pattern.split('*');
    if (parts.length === 1) return target === pattern;
    var pos = 0;
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (i === 0 && part !== '') {
        if (target.indexOf(part) !== 0) return false;
        pos = part.length;
        continue;
      }
      if (i === parts.length - 1 && part !== '') {
        var idxEnd = target.lastIndexOf(part);
        return idxEnd !== -1 && idxEnd >= pos && (idxEnd + part.length === target.length);
      }
      if (part !== '') {
        var found = target.indexOf(part, pos);
        if (found === -1) return false;
        pos = found + part.length;
      }
    }
    return true;
  }

  function normalizePathname(rawPath) {
    var p = String(rawPath || '/').toLowerCase().trim();
    var qIdx = p.indexOf('?');
    if (qIdx !== -1) p = p.slice(0, qIdx);
    var hIdx = p.indexOf('#');
    if (hIdx !== -1) p = p.slice(0, hIdx);
    if (!p) return '/';
    if (p.charAt(0) !== '/') p = '/' + p;
    if (p.length > 1 && p.charAt(p.length - 1) === '/') {
      p = p.replace(/\/+$/, '') || '/';
    }
    return p;
  }

  function matchesPageRule(pathname, pattern) {
    var normPath = normalizePathname(pathname);
    var normPattern = String(pattern || '').toLowerCase().trim();
    if (!normPattern) return false;

    if (normPattern.indexOf('*') !== -1) {
      var wildPat = normPattern.charAt(0) === '/' ? normPattern : ('*' + normPattern + '*');
      return matchesWildcardPattern(normPath, wildPat);
    }

    if (normPattern.charAt(0) === '/') {
      var cleanPat = normPattern.length > 1 ? normPattern.replace(/\/+$/, '') : '/';
      if (cleanPat === '/') return normPath === '/';
      if (normPath === cleanPat) return true;
      if (normPath.indexOf(cleanPat + '/') === 0) return true;
      if (normPath.indexOf('/' + cleanPat.slice(1) + '/') !== -1) return true;
      if (normPath.length > cleanPat.length && normPath.slice(-cleanPat.length) === cleanPat) {
        return true;
      }
      return false;
    }

    return normPath.indexOf(normPattern) !== -1;
  }

  function matchesViewRule(attrView, hash, pattern) {
    var normAttr = String(attrView || '').toLowerCase().trim();
    var normHash = String(hash || '').toLowerCase().trim();
    var hashClean = normHash.replace(/^#\/?/, '');
    var hashBase = hashClean.split('?')[0];
    var normPattern = String(pattern || '').toLowerCase().trim();
    if (!normPattern) return false;

    if (normPattern.indexOf('*') !== -1) {
      return (
        (normAttr && matchesWildcardPattern(normAttr, normPattern)) ||
        (hashBase && matchesWildcardPattern(hashBase, normPattern))
      );
    }

    if (normAttr) {
      if (
        normAttr === normPattern ||
        normAttr.indexOf(normPattern + ':') === 0 ||
        normAttr.indexOf(normPattern + '/') === 0
      ) {
        return true;
      }
    }

    if (hashClean) {
      if (
        hashBase === normPattern ||
        hashBase.indexOf(normPattern + '/') === 0 ||
        hashBase.indexOf(normPattern + ':') === 0 ||
        hashBase.indexOf('/' + normPattern + '/') !== -1 ||
        (hashBase.length > normPattern.length && hashBase.slice(-(normPattern.length + 1)) === ('/' + normPattern))
      ) {
        return true;
      }
    }

    return false;
  }

  function matchesHashRule(hash, pattern) {
    var normHash = String(hash || '').toLowerCase().trim();
    if (!normHash) return false;
    var hashClean = normHash.replace(/^#\/?/, '');
    var hashBase = hashClean.split('?')[0];
    var normPattern = String(pattern || '').toLowerCase().trim().replace(/^#\/?/, '');
    if (!normPattern) return false;

    if (normPattern.indexOf('*') !== -1) {
      return matchesWildcardPattern(hashClean, normPattern) || matchesWildcardPattern(hashBase, normPattern);
    }
    return (
      hashBase === normPattern ||
      hashClean === normPattern ||
      hashClean.indexOf(normPattern + '/') === 0 ||
      hashClean.indexOf(normPattern + '?') === 0
    );
  }

  function matchesQueryParamRule(search, pattern) {
    var normSearch = String(search || '').trim();
    var normPattern = String(pattern || '').toLowerCase().trim();
    if (!normSearch || !normPattern) return false;

    var eqIdx = normPattern.indexOf('=');
    var expectedKey = eqIdx === -1 ? normPattern : normPattern.slice(0, eqIdx).trim();
    var expectedVal = eqIdx === -1 ? null : normPattern.slice(eqIdx + 1).trim();
    if (!expectedKey) return false;

    var pairs = normSearch.replace(/^\?/, '').split('&');
    for (var i = 0; i < pairs.length; i++) {
      if (!pairs[i]) continue;
      var parts = pairs[i].split('=');
      var k = parts[0];
      var v = parts.length > 1 ? parts.slice(1).join('=') : '';
      try { k = decodeURIComponent(k.replace(/\+/g, ' ')); } catch (e1) {}
      try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e2) {}
      var normK = String(k || '').toLowerCase().trim();
      var normV = String(v || '').toLowerCase().trim();
      if (normK !== expectedKey) continue;
      if (expectedVal === null) return true;
      if (expectedVal.indexOf('*') !== -1) {
        if (matchesWildcardPattern(normV, expectedVal)) return true;
      } else if (normV === expectedVal) {
        return true;
      }
    }
    return false;
  }

  function isExcludedPageOrContext(overrideContext) {
    try {
      var ctx = (overrideContext && typeof overrideContext === 'object') ? overrideContext : {};
      var path = ctx.path !== undefined
        ? String(ctx.path)
        : (win.location && win.location.pathname ? win.location.pathname : '/');
      var hash = ctx.hash !== undefined
        ? String(ctx.hash)
        : (win.location && win.location.hash ? win.location.hash : '');
      var search = ctx.search !== undefined
        ? String(ctx.search)
        : (win.location && win.location.search ? win.location.search : '');
      var attrView = ctx.view !== undefined
        ? String(ctx.view)
        : (doc.documentElement && doc.documentElement.getAttribute('data-mrs-view') || '');

      var exCfg = getExclusionConfig();

      for (var i = 0; i < exCfg.views.length; i++) {
        if (matchesViewRule(attrView, hash, exCfg.views[i])) {
          return true;
        }
      }
      for (var j = 0; j < exCfg.pages.length; j++) {
        if (matchesPageRule(path, exCfg.pages[j])) {
          return true;
        }
      }
      for (var h = 0; h < exCfg.hashes.length; h++) {
        if (matchesHashRule(hash, exCfg.hashes[h])) {
          return true;
        }
      }
      for (var q = 0; q < exCfg.queryParams.length; q++) {
        if (matchesQueryParamRule(search, exCfg.queryParams[q])) {
          return true;
        }
      }
      if (exCfg.selectors.length > 0 && doc.querySelector) {
        for (var s = 0; s < exCfg.selectors.length; s++) {
          try {
            if (doc.querySelector(exCfg.selectors[s])) {
              return true;
            }
          } catch (selErr) {}
        }
      }
      if (exCfg.modalOpen && doc.documentElement && doc.documentElement.getAttribute('data-mrs-modal-open') === '1') {
        return true;
      }
    } catch (e) {}
    return false;
  }

  function isPlayerActive() {
    try {
      var exCfg = getExclusionConfig();
      if (!exCfg.playerActive) return false;
      return Boolean(doc.documentElement && doc.documentElement.getAttribute('data-mrs-player-active') === '1');
    } catch (e) {
      return false;
    }
  }

  function isEuOrUkVisitor() {
    try {
      var tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
      if (EU_UK_TIMEZONES.indexOf(tz) !== -1) return true;
      var lang = (win.navigator.language || '').toLowerCase();
      if (/-(gb|de|fr|es|it|nl|se|pl|pt|ie|at|be|dk|fi|gr|cz|hu|ro|bg|hr|sk|si|ee|lv|lt|lu|mt|cy)$/i.test(lang)) {
        return true;
      }
    } catch (e) {}
    return false;
  }

  function getConsentStatus() {
    var raw = lsGet(CONSENT_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  function hasAdConsent() {
    if (!isEuOrUkVisitor()) return true;
    var consent = getConsentStatus();
    if (!consent) return false;
    return consent.choice === 'accept';
  }

  function isMonetagRegularAllowed() {
    var cfg = win.MRS_ADS_CONFIG || {};
    return Boolean(
      (serverFormatConfig.monetag && serverFormatConfig.monetag.showRegularAds) ||
      (cfg.monetag && cfg.monetag.showRegularAds)
    );
  }

  function sanitizeZoneIdStr(rawZoneId) {
    if (typeof rawZoneId !== 'string') return null;
    var trimmed = rawZoneId.trim();
    return /^[A-Za-z0-9_-]{1,32}$/.test(trimmed) ? trimmed : null;
  }

  function isApprovedMonetagHost(rawHost) {
    if (typeof rawHost !== 'string') return false;
    var host = rawHost.trim().toLowerCase();
    if (!host || host.length > 253) return false;
    if (host.charAt(0) === '.' || host.slice(-1) === '.' || host.indexOf('..') !== -1) return false;
    if (/[^a-z0-9.-]/.test(host)) return false;
    var labels = host.split('.');
    if (labels.length < 2) return false;
    for (var i = 0; i < labels.length; i++) {
      var lbl = labels[i];
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(lbl)) return false;
      if (lbl.indexOf('xn--') === 0) return false;
    }
    return (
      host === 'uplcm.com' ||
      host.slice(-10) === '.uplcm.com' ||
      host === 'monetag.com' ||
      host.slice(-12) === '.monetag.com'
    );
  }

  function hasUnsafePathSegments(rawPath) {
    if (!rawPath) return false;
    if (rawPath.indexOf('//') !== -1 || rawPath.indexOf('\\') !== -1) return true;
    if (/[()!;@?#|$*+,[\]^{}]/.test(rawPath)) return true;
    if (/%(?:0[0-9a-f]|1[0-9a-f]|7f|20|21|22|23|24|25|26|27|28|29|2a|2b|2c|2e|2f|3a|3b|3c|3e|3f|40|5b|5c|5d|5e|60|7b|7c|7d|7e|[89a-f][0-9a-f]|u[0-9a-f]{4})/i.test(rawPath)) return true;
    var segments = rawPath.split('/');
    for (var i = 0; i < segments.length; i++) {
      var seg = segments[i];
      if (seg === '.' || seg === '..') return true;
      if (!/^[A-Za-z0-9._~-]{0,128}$/.test(seg)) return true;
      try {
        var decoded = decodeURIComponent(seg);
        if (decoded === '.' || decoded === '..' || decoded.indexOf('/') !== -1 || decoded.indexOf('\\') !== -1) {
          return true;
        }
        if (!/^[A-Za-z0-9._~-]{0,128}$/.test(decoded)) {
          return true;
        }
        if (/[\u0000-\u001F\u007F-\u009F<>`'"\s()!;@?#|$*+,[\]^{}]/.test(decoded)) {
          return true;
        }
      } catch (e) {
        return true;
      }
    }
    return false;
  }

  function isSafeHttpsAdUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return false;
    var trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 512) return false;
    if (/[\s\\<>`'"@#;|$*+,()![\]^{}\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/.test(trimmed)) return false;
    if (/[^\x21-\x7E]/.test(trimmed)) return false;
    if (/%(?:0[0-9a-f]|1[0-9a-f]|7f|20|21|22|23|24|25|26|27|28|29|2a|2b|2c|2e|2f|3a|3b|3c|3d|3e|3f|40|5b|5c|5d|5e|60|7b|7c|7d|7e|[89a-f][0-9a-f]|u[0-9a-f]{4})/i.test(trimmed)) return false;
    if (!/^https:\/\//i.test(trimmed)) return false;

    var afterScheme = trimmed.slice(8);
    var boundaryIdx = afterScheme.search(/[/?#]/);
    var rawAuthority = boundaryIdx === -1 ? afterScheme : afterScheme.slice(0, boundaryIdx);
    var rawPathOnly = (boundaryIdx === -1 ? '' : afterScheme.slice(boundaryIdx)).split(/[?#]/)[0];
    if (!rawAuthority || /[@:\\/%;]/.test(rawAuthority)) return false;
    if (!isApprovedMonetagHost(rawAuthority)) return false;
    if (!rawPathOnly || rawPathOnly === '/' || hasUnsafePathSegments(rawPathOnly)) return false;

    if (typeof win.URL === 'function') {
      try {
        var parsed = new win.URL(trimmed);
        if (parsed.protocol !== 'https:') return false;
        if (parsed.username || parsed.password || parsed.port) return false;
        if (parsed.hash) return false;
        if (!isApprovedMonetagHost(parsed.hostname)) return false;
        if (!parsed.pathname || parsed.pathname === '/' || hasUnsafePathSegments(parsed.pathname)) return false;
        if (parsed.search && !/^\?[A-Za-z0-9._~=&-]{1,128}$/.test(parsed.search)) return false;
        return true;
      } catch (e) {
        return false;
      }
    }
    return true;
  }

  function normalizeSafeHttpsAdUrl(rawUrl) {
    if (!isSafeHttpsAdUrl(rawUrl)) return null;
    var trimmed = String(rawUrl).trim();
    if (typeof win.URL === 'function') {
      try {
        return new win.URL(trimmed).href;
      } catch (e) {}
    }
    return trimmed;
  }

  function sanitizeAndDedupeMonetagZones(rawZones) {
    if (!Array.isArray(rawZones)) return [];
    var seenZoneIds = {};
    var safeZones = [];
    for (var i = 0; i < rawZones.length; i++) {
      var z = rawZones[i];
      if (!z || typeof z !== 'object') continue;
      var zId = sanitizeZoneIdStr(z.zoneId);
      var zUrl = normalizeSafeHttpsAdUrl(z.url);
      if (!zId || !zUrl || Object.prototype.hasOwnProperty.call(seenZoneIds, zId)) continue;
      seenZoneIds[zId] = true;
      var cleanId = sanitizeZoneIdStr(z.id) || ('uplcm-' + zId);
      var cleanLabel = typeof z.label === 'string'
        ? z.label.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '').trim().slice(0, 120)
        : '';
      safeZones.push({
        id: cleanId,
        zoneId: zId,
        url: zUrl,
        format: z.format === 'interstitial' ? 'interstitial' : 'banner',
        label: cleanLabel || undefined
      });
    }
    return safeZones;
  }

  function getEffectiveCaps() {
    var cfg = win.MRS_ADS_CONFIG || {};
    return Object.assign({}, cfg.caps || {}, (serverFormatConfig.monetag && serverFormatConfig.monetag.caps) || {});
  }

  function canShowNetworkInterstitial(caps) {
    var effectiveCaps = caps || getEffectiveCaps();
    var maxPerDay = typeof effectiveCaps.interstitialMaxPerDay === 'number'
      ? Math.max(0, effectiveCaps.interstitialMaxPerDay)
      : 12;
    if (maxPerDay === 0) return false;

    var cooldown = typeof effectiveCaps.interstitialCooldownMs === 'number'
      ? Math.max(15000, effectiveCaps.interstitialCooldownMs)
      : 180000;
    var now = Date.now();
    var today = new Date(now).toISOString().slice(0, 10);
    var hist = { day: today, count: 0, lastAt: 0 };
    try {
      var raw = lsGet(INTERSTITIAL_HIST_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.day === today) hist = parsed;
      }
    } catch (e) {}
    if (Number(hist.count || 0) >= maxPerDay) return false;
    var lastAtMs = parseTimestampMs(hist.lastAt);
    if (!isNaN(lastAtMs) && lastAtMs > 0 && !isTimestampExpired(lastAtMs + cooldown, now)) return false;
    return true;
  }

  function markNetworkInterstitialShown() {
    var now = Date.now();
    var today = new Date(now).toISOString().slice(0, 10);
    var hist = { day: today, count: 0, lastAt: 0 };
    try {
      var raw = lsGet(INTERSTITIAL_HIST_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && parsed.day === today) hist = parsed;
      }
    } catch (e) {}
    hist.count = Number(hist.count || 0) + 1;
    hist.lastAt = now;
    lsSet(INTERSTITIAL_HIST_KEY, JSON.stringify(hist));
  }

  function enqueueAdEvent(ev) {
    if (!isFreeState() || !ev) return;
    eventQueue.push({
      eventType: ev.eventType === 'click' ? 'click' : 'view',
      format: String(ev.format || 'banner').slice(0, 32),
      placement: String(ev.placement || 'general').slice(0, 64),
      offerId: String(ev.offerId || ev.zoneId || 'unknown').slice(0, 64),
      network: String(ev.network || 'Monetag Direct').slice(0, 40),
      ts: Date.now()
    });
    if (eventQueue.length >= 10) {
      flushAdEvents(false);
    } else if (!flushTimer) {
      flushTimer = setTimeout(function () {
        flushAdEvents(false);
      }, 4000);
    }
  }

  function flushAdEvents(useBeacon) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!isFreeState() || eventQueue.length === 0) {
      eventQueue = [];
      return;
    }
    var batch = eventQueue.splice(0, 25);
    var cfg = win.MRS_ADS_CONFIG || {};
    var endpoint = (cfg.apiBaseUrl || '') + '/api/ads/event';
    var payload = JSON.stringify({ events: batch });

    try {
      if (useBeacon && win.navigator && typeof win.navigator.sendBeacon === 'function') {
        var blob = new Blob([payload], { type: 'application/json' });
        win.navigator.sendBeacon(endpoint, blob);
        return;
      }
      fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: true
      }).catch(function () {});
    } catch (e) {}
  }

  var ALLOWED_EXTERNAL_SCRIPT_ATTRS = {
    'data-zone': 1,
    'data-cfasync': 1,
    'crossorigin': 1,
    'referrerpolicy': 1,
    'type': 1,
    'charset': 1,
    'async': 1,
    'defer': 1
  };
  var ALLOWED_SCRIPT_TYPES = { '': 1, 'text/javascript': 1, 'application/javascript': 1 };
  var ALLOWED_CROSSORIGIN = { '': 1, 'anonymous': 1, 'use-credentials': 1 };
  var ALLOWED_REFERRER_POLICY = {
    'no-referrer': 1,
    'no-referrer-when-downgrade': 1,
    'origin': 1,
    'strict-origin': 1,
    'strict-origin-when-downgrade': 1,
    'same-origin': 1
  };

  function sanitizeExternalScriptAttributes(attrs) {
    var clean = {};
    if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return clean;
    var keys = Object.keys(attrs);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var lowerKey = String(k || '').trim().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(ALLOWED_EXTERNAL_SCRIPT_ATTRS, lowerKey)) continue;
      var rawVal = attrs[k];
      if (
        typeof rawVal !== 'string' &&
        typeof rawVal !== 'boolean' &&
        (typeof rawVal !== 'number' || !isFinite(rawVal))
      ) {
        continue;
      }
      var strVal = String(rawVal).trim();
      if (/[<>`"'\r\n\u0000-\u001F\u007F]/.test(strVal)) continue;

      if (lowerKey === 'data-zone') {
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(strVal)) continue;
        clean[lowerKey] = strVal;
      } else if (lowerKey === 'data-cfasync') {
        var cfNorm = strVal.toLowerCase();
        if (cfNorm !== 'true' && cfNorm !== 'false') continue;
        clean[lowerKey] = cfNorm;
      } else if (lowerKey === 'type') {
        var typeNorm = strVal.toLowerCase();
        if (!Object.prototype.hasOwnProperty.call(ALLOWED_SCRIPT_TYPES, typeNorm) || !typeNorm) continue;
        clean[lowerKey] = typeNorm;
      } else if (lowerKey === 'crossorigin') {
        var coNorm = strVal.toLowerCase();
        if (!Object.prototype.hasOwnProperty.call(ALLOWED_CROSSORIGIN, coNorm)) continue;
        clean[lowerKey] = coNorm;
      } else if (lowerKey === 'referrerpolicy') {
        var rpNorm = strVal.toLowerCase();
        if (!Object.prototype.hasOwnProperty.call(ALLOWED_REFERRER_POLICY, rpNorm)) continue;
        clean[lowerKey] = rpNorm;
      } else if (lowerKey === 'charset') {
        if (!/^[a-z0-9_-]{2,20}$/i.test(strVal)) continue;
        clean[lowerKey] = strVal.toLowerCase();
      } else if (lowerKey === 'async' || lowerKey === 'defer') {
        var boolNorm = strVal.toLowerCase();
        if (boolNorm !== '' && boolNorm !== 'true' && boolNorm !== lowerKey) continue;
        clean[lowerKey] = boolNorm || '';
      }
    }
    return clean;
  }

  function hasExistingExternalScript(src) {
    try {
      var list = doc.querySelectorAll ? doc.querySelectorAll('script[src]') : [];
      for (var i = 0; i < list.length; i++) {
        var existingSrc = list[i] && (list[i].src || (list[i].getAttribute && list[i].getAttribute('src')));
        if (existingSrc === src) return true;
      }
    } catch (e) {}
    return false;
  }

  function injectExternalScript(src, attrs) {
    if (!isFreeState() || !hasAdConsent() || !src || !isSafeHttpsAdUrl(src)) return null;
    if (hasExistingExternalScript(src)) return null;
    var s = doc.createElement('script');
    s.src = src;
    s.async = true;
    s.setAttribute('data-mrs-ad-injected', '1');
    s.setAttribute('data-mrs-ad-approved', '1');
    s.setAttribute('referrerpolicy', 'strict-origin-when-downgrade');
    var cleanAttrs = sanitizeExternalScriptAttributes(attrs);
    Object.keys(cleanAttrs).forEach(function (attrName) {
      s.setAttribute(attrName, cleanAttrs[attrName]);
    });
    s.onerror = function () { /* silently ignore blocked networks */ };
    var parent = doc.body || doc.head || doc.documentElement;
    if (parent) parent.appendChild(s);
    if (win.MRS_ADS && win.MRS_ADS._trackLoadedScript) {
      win.MRS_ADS._trackLoadedScript(src);
    }
    return s;
  }

  function isSafeInlineAdSnippet(code) {
    if (typeof code !== 'string') return false;
    var trimmed = code.trim();
    if (!trimmed || trimmed.length > 4096) return false;
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/.test(trimmed)) {
      return false;
    }
    if (/(?:&#(?:x[0-9a-f]+|\d+);|&(?:colon|tab|newline);|\\(?:x[0-9a-f]{2}|u[0-9a-f]{4}|u\{[0-9a-f]+\}|[0-7]{1,3})|<!--|-->)/i.test(trimmed)) {
      return false;
    }
    var disallowed = [
      /\b(?:javascript|vbscript)\s*:/i,
      /\bdata\s*:\s*(?:text\/html|application\/|image\/svg)/i,
      /\bblob\s*:/i,
      /<\/?[a-z!?/]/i,
      /\bon[a-z]{2,}\s*=/i,
      /\$\{/,
      /\[\s*['"`]/,
      /\b(?:eval|Function|AsyncFunction|GeneratorFunction|AsyncGeneratorFunction|execScript|setTimeout|setInterval|setImmediate|importScripts)\s*(?:\(|`|\b)/,
      /\bnew\s+(?:Function|Proxy|WebSocket|Worker|SharedWorker|BroadcastChannel|EventSource|XMLHttpRequest|ActiveXObject|DOMParser|XMLSerializer)\b/i,
      /\b(?:Reflect|Proxy|DOMParser|XMLSerializer|ShadowRoot|MutationObserver|WebAssembly|trustedTypes|customElements)\b/,
      /\bimport\s*(?:\(|['"`])/i,
      /(?:^|[^\w$])(?:__proto__|prototype|constructor|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__)\b/,
      /\bString\s*\.\s*(?:fromCharCode|fromCodePoint)\b/,
      /\b(?:atob|unescape|decodeURI|decodeURIComponent)\s*\(/,
      /\b(?:fetch|fetchLater|XMLHttpRequest|sendBeacon|EventSource|WebSocket)\b/,
      /\b(?:window|self|top|parent|frames|globalThis|document|localStorage|sessionStorage|indexedDB|caches|cookieStore|navigator|history)\s*(?:\[|\.)/,
      /\blocation\s*(?:\[|\.\s*(?:assign|replace|reload|href))/,
      /\b(?:innerHTML|outerHTML|insertAdjacentHTML|srcdoc|cookie)\s*(?:=|\+=)/,
      /\blocation\s*(?:=|\+=)/,
      /\b(?:localStorage|sessionStorage|indexedDB|cookieStore)\b/i,
      /\bwith\s*\(/
    ];
    for (var i = 0; i < disallowed.length; i++) {
      if (disallowed[i].test(trimmed)) return false;
    }
    return true;
  }

  function injectInlineSnippet(code, id) {
    if (!isFreeState() || !hasAdConsent() || !isSafeInlineAdSnippet(code)) return null;
    if (id !== undefined && id !== null) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
      if (doc.getElementById(id)) return null;
    }
    var s = doc.createElement('script');
    if (id) s.id = id;
    s.type = 'text/javascript';
    s.setAttribute('data-mrs-ad-injected', '1');
    s.setAttribute('data-mrs-ad-approved', '1');
    s.textContent = code.trim();
    var parent = doc.body || doc.head || doc.documentElement;
    if (parent) parent.appendChild(s);
    return s;
  }

  function teardownAllAdsUi() {
    managerBootedForFree = false;
    if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    eventQueue = [];
    var idsToRemove = [
      'mrs-sticky-mobile-ad',
      'mrs-consent-banner',
      'mrs-push-preprompt',
      'mrs-reward-verify-modal',
      'mrs-monetag-interstitial',
      'mrs-popunder-script',
      'monetag-midnight-vignette',
      'monetag-tag-script'
    ];
    for (var i = 0; i < idsToRemove.length; i++) {
      var el = doc.getElementById(idsToRemove[i]);
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }
    try {
      var injectedNodes = doc.querySelectorAll([
        '[data-zone]',
        '[data-ad-zone]',
        '[data-monetag]',
        '[data-monetag-zone]',
        '[data-interstitial]',
        '[data-popunder]',
        'ins[data-zone]',
        'script[data-mrs-ad-injected="1"]',
        'script[data-zone]',
        'script[src*="uplcm.com"]',
        'script[src*="monetag"]',
        'script[src*="5gvci.com"]',
        'script[src*="quge5.com"]',
        'script[src*="n6wxm.com"]',
        'script[src*="al5sm.com"]',
        'script[src*="whomeehe.com"]',
        'script[src*="acscdn.com"]',
        'script[src*="tzegilo.com"]',
        'script[src*="madurird.com"]',
        'script[src*="otieu.com"]',
        'script[src*="nap5k.com"]',
        'script[src*="gloaphoo.net"]',
        'script[src*="dolohen.com"]',
        'script[src*="rtmark.net"]',
        'script[src*="ekelza.com"]',
        'script[src*="onclickalgo.com"]',
        'script[src*="propu.sh"]',
        'script[src*="pushub.net"]',
        'script[src*="propellerads"]',
        'script[src*="onclkds"]',
        'iframe[data-mrs-ad-frame="1"]',
        'iframe[src*="uplcm.com"]',
        'iframe[src*="monetag"]',
        'iframe[src*="5gvci.com"]',
        'iframe[src*="quge5.com"]',
        'iframe[src*="n6wxm.com"]',
        'iframe[src*="al5sm.com"]',
        'iframe[src*="whomeehe.com"]',
        'iframe[src*="acscdn.com"]',
        'iframe[src*="tzegilo.com"]',
        'iframe[src*="madurird.com"]',
        'iframe[src*="otieu.com"]',
        'iframe[src*="nap5k.com"]',
        'iframe[src*="gloaphoo.net"]',
        'iframe[src*="dolohen.com"]',
        'iframe[src*="rtmark.net"]',
        'iframe[src*="ekelza.com"]',
        'iframe[src*="onclickalgo.com"]',
        'iframe[src*="propu.sh"]',
        'iframe[src*="pushub.net"]',
        'iframe[src*="propellerads"]',
        'iframe[src*="onclkds"]',
        'iframe[id*="monetag"]',
        'iframe[class*="monetag"]',
        'iframe[id*="vignette"]',
        'iframe[id*="interstitial"]',
        'iframe[id*="popunder"]',
        'div[id*="monetag"]',
        'div[class*="monetag"]',
        'aside[id*="monetag"]',
        'aside[class*="monetag"]',
        'section[id*="monetag"]',
        'section[class*="monetag"]',
        'dialog[id*="monetag"]',
        'dialog[class*="monetag"]',
        'div[id*="vignette"]',
        'div[class*="vignette"]',
        'aside[id*="vignette"]',
        'aside[class*="vignette"]',
        'section[id*="vignette"]',
        'section[class*="vignette"]',
        'div[id*="interstitial"]',
        'div[class*="interstitial"]',
        'aside[id*="interstitial"]',
        'aside[class*="interstitial"]',
        'section[id*="interstitial"]',
        'section[class*="interstitial"]',
        'div[id*="popunder"]',
        'div[class*="popunder"]',
        'aside[id*="popunder"]',
        'aside[class*="popunder"]',
        'section[id*="popunder"]',
        'section[class*="popunder"]'
      ].join(','));
      for (var j = 0; j < injectedNodes.length; j++) {
        if (injectedNodes[j] && injectedNodes[j].parentNode) {
          injectedNodes[j].parentNode.removeChild(injectedNodes[j]);
        }
      }
    } catch (e) {}
  }

  function renderConsentBanner(forceOpen) {
    if (!isFreeState()) return;
    if (!forceOpen && (!isEuOrUkVisitor() || getConsentStatus() !== null)) return;
    if (doc.getElementById('mrs-consent-banner')) return;

    var bar = doc.createElement('div');
    bar.id = 'mrs-consent-banner';
    bar.setAttribute('role', 'dialog');
    bar.setAttribute('aria-label', 'Ad and Privacy Settings');
    bar.style.cssText = 'position:fixed;bottom:16px;left:16px;right:16px;max-width:560px;margin:0 auto;z-index:9990;background:#0c1228;color:#e2e8f0;border:1px solid rgba(56,189,248,0.45);border-radius:14px;padding:14px 16px;box-shadow:0 16px 40px rgba(0,0,0,0.75);font-family:inherit;font-size:12px;';

    bar.innerHTML = [
      '<div style="font-weight:800;font-size:13px;color:#fff;margin-bottom:4px;">Ad &amp; Privacy Settings</div>',
      '<div style="color:#cbd5e1;line-height:1.45;margin-bottom:10px;">M R S IPTV is free thanks to Monetag advertising. Choose whether to allow Monetag cookies &amp; personalized ads in Free Mode (VIP members never see ads).</div>',
      '<div id="mrs-consent-manage-panel" style="display:none;background:rgba(255,255,255,0.04);padding:8px 10px;border-radius:8px;margin-bottom:10px;">',
      '  <label style="display:flex;align-items:center;gap:8px;cursor:pointer;"><input type="checkbox" id="mrs-consent-chk-ads" checked /> <span>Allow Monetag Ads</span></label>',
      '</div>',
      '<div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;">',
      '  <button type="button" id="mrs-consent-manage" style="min-height:36px;padding:6px 12px;border-radius:8px;background:rgba(255,255,255,0.08);color:#fff;border:1px solid rgba(255,255,255,0.2);font-weight:700;cursor:pointer;">Manage</button>',
      '  <button type="button" id="mrs-consent-reject" style="min-height:36px;padding:6px 12px;border-radius:8px;background:rgba(255,255,255,0.08);color:#e2e8f0;border:1px solid rgba(255,255,255,0.2);font-weight:700;cursor:pointer;">Reject</button>',
      '  <button type="button" id="mrs-consent-accept" style="min-height:36px;padding:6px 14px;border-radius:8px;background:#f5b301;color:#050816;border:none;font-weight:800;cursor:pointer;">Accept</button>',
      '</div>'
    ].join('');

    doc.body.appendChild(bar);

    var closeBar = function (choice) {
      lsSet(CONSENT_KEY, JSON.stringify({ choice: choice, updatedAt: new Date().toISOString() }));
      if (bar.parentNode) bar.parentNode.removeChild(bar);
      if (choice === 'accept') {
        bootFreeAds();
      } else {
        var sticky = doc.getElementById('mrs-sticky-mobile-ad');
        if (sticky && sticky.parentNode) sticky.parentNode.removeChild(sticky);
      }
      try {
        win.dispatchEvent(new CustomEvent('mrs_ads_consent_changed', { detail: { choice: choice } }));
      } catch (e) {}
    };

    var acceptBtn = doc.getElementById('mrs-consent-accept');
    var rejectBtn = doc.getElementById('mrs-consent-reject');
    var manageBtn = doc.getElementById('mrs-consent-manage');
    var managePanel = doc.getElementById('mrs-consent-manage-panel');

    if (acceptBtn) acceptBtn.onclick = function () {
      var chk = doc.getElementById('mrs-consent-chk-ads');
      var choice = (!chk || chk.checked) ? 'accept' : 'reject';
      closeBar(choice);
    };
    if (rejectBtn) rejectBtn.onclick = function () { closeBar('reject'); };
    if (manageBtn && managePanel) manageBtn.onclick = function () {
      managePanel.style.display = managePanel.style.display === 'none' ? 'block' : 'none';
    };
  }

  function setupSafePopunderCap() {
    if (popunderHandlerBound || !isFreeState() || !hasAdConsent()) return;
    if (areExtraFormatsSuppressed() || isNativeWebView() || !serverFormatConfig.formats.popunder) return;

    var cfg = win.MRS_ADS_CONFIG || {};
    var rawPopSnippet = isMonetagRegularAllowed() && cfg.monetag && cfg.monetag.popunder
      ? (cfg.monetag.popunder.scriptSrc || cfg.monetag.popunder.inlineSnippet)
      : null;
    var popSnippet = typeof rawPopSnippet === 'string' ? rawPopSnippet.trim() : '';

    // Only bind if that network's showRegularAds is true and an explicit popunder script exists
    if (!popSnippet) return;

    popunderHandlerBound = true;
    doc.addEventListener('click', function (e) {
      if (!isFreeState() || !hasAdConsent() || isExcludedPageOrContext() || isPlayerActive() || sessionPopNetworkUsed) {
        return;
      }
      var target = e && e.target;
      if (!target || !target.closest) return;
      if (target.closest('button, [role="button"], .player-ctrl-btn, video, [data-player-control], form, input, select, a[href], [data-channel-card]')) {
        return;
      }

      var now = Date.now();
      var caps = Object.assign({}, cfg.caps || {}, (serverFormatConfig.monetag && serverFormatConfig.monetag.caps) || {});
      var cooldown = caps.popunderCooldownMs || 1800000;
      var maxPerDay = typeof caps.popunderMaxPerDay === 'number' ? caps.popunderMaxPerDay : 3;

      var hist = { day: new Date().toISOString().slice(0, 10), count: 0, lastAt: 0 };
      try {
        var raw = lsGet(POP_HIST_KEY);
        if (raw) {
          var parsed = JSON.parse(raw);
          if (parsed && parsed.day === hist.day) hist = parsed;
        }
      } catch (err) {}

      var lastPopMs = parseTimestampMs(hist.lastAt);
      if (hist.count >= maxPerDay || (!isNaN(lastPopMs) && lastPopMs > 0 && !isTimestampExpired(lastPopMs + cooldown, now))) return;

      sessionPopNetworkUsed = true;
      hist.count += 1;
      hist.lastAt = now;
      lsSet(POP_HIST_KEY, JSON.stringify(hist));

      var popCfg = isMonetagRegularAllowed() && cfg.monetag ? cfg.monetag.popunder : null;
      if (/^(?:https?:)?\/\//i.test(popSnippet)) {
        injectExternalScript(popSnippet, popCfg && popCfg.attrs ? popCfg.attrs : undefined);
      } else {
        injectInlineSnippet(popSnippet, 'mrs-popunder-script');
      }
      enqueueAdEvent({ eventType: 'view', format: 'popunder', placement: 'page-body', offerId: 'popunder-cap' });
    }, { passive: true });
  }

  function pickStickyMonetagZone() {
    var cfg = win.MRS_ADS_CONFIG || {};
    var serverZones = serverFormatConfig.monetag && Array.isArray(serverFormatConfig.monetag.zones)
      ? sanitizeAndDedupeMonetagZones(serverFormatConfig.monetag.zones)
      : [];
    var staticZones = cfg.monetag && Array.isArray(cfg.monetag.directZones)
      ? sanitizeAndDedupeMonetagZones(cfg.monetag.directZones)
      : [];
    var zoneList = serverZones.length > 0 ? serverZones : staticZones;
    if (isMonetagRegularAllowed() && zoneList.length > 0) {
      var idx = 0;
      try {
        var rawIdx = lsGet(STICKY_IDX_KEY);
        var parsedIdx = rawIdx !== null ? parseInt(rawIdx, 10) : 0;
        if (!isNaN(parsedIdx) && parsedIdx >= 0) {
          idx = parsedIdx % zoneList.length;
        }
        lsSet(STICKY_IDX_KEY, String((idx + 1) % zoneList.length));
      } catch (e) {
        idx = 0;
      }
      var z = zoneList[idx];
      return {
        offerId: z.zoneId,
        label: z.label,
        network: 'Monetag Direct',
        url: z.url
      };
    }
    return null;
  }

  function renderStickyMobileBanner() {
    var ex = doc.getElementById('mrs-sticky-mobile-ad');
    if (ex && ex.parentNode) ex.parentNode.removeChild(ex);
    // Per policy: tier 'daily' disables sticky/popunder/interstitial/push; tier 'none' sees only the gate ad; vip/reward sees zero ads.
    if (!isFreeState() || !hasAdConsent() || areExtraFormatsSuppressed()) return;
    if (!serverFormatConfig.formats.sticky || !isMonetagRegularAllowed() || isPlayerActive() || isExcludedPageOrContext()) return;
    if ((win.innerWidth || 1024) >= 1024) return;
    try {
      if (win.sessionStorage && win.sessionStorage.getItem(STICKY_CLOSED_KEY) === '1') return;
    } catch (e) {}

    var item = pickStickyMonetagZone();
    if (!item || !item.url) return;

    var wrap = doc.createElement('div');
    wrap.id = 'mrs-sticky-mobile-ad';
    wrap.className = 'ad-slot ad-sticky-banner';
    wrap.style.cssText = 'position:fixed;bottom:64px;left:8px;right:8px;z-index:9940;height:52px;background:#0e131f;border:1px solid rgba(245,179,1,0.45);border-radius:10px;padding:6px 10px;display:flex;align-items:center;justify-content:space-between;gap:8px;box-shadow:0 8px 24px rgba(0,0,0,0.75);overflow:hidden;';

    var link = doc.createElement('a');
    link.setAttribute('href', item.url);
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'nofollow noopener noreferrer');
    link.setAttribute('data-ad-link', 'true');
    link.style.cssText = 'display:flex;align-items:center;gap:8px;min-width:0;flex:1;text-decoration:none;color:#ffffff;font-size:12px;font-weight:700;';

    var tag = doc.createElement('span');
    tag.className = 'ad-label';
    tag.textContent = 'Ad · Monetag';
    tag.style.cssText = 'font-size:10px;font-weight:800;text-transform:uppercase;color:#f5b301;background:rgba(245,179,1,0.12);padding:2px 6px;border-radius:4px;flex-shrink:0;';

    var label = doc.createElement('span');
    label.textContent = item.label || 'Sponsored Stream Partner';
    label.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';

    link.appendChild(tag);
    link.appendChild(label);
    link.addEventListener('click', function () {
      enqueueAdEvent({
        eventType: 'click',
        format: 'sticky',
        placement: 'mobile-sticky',
        offerId: item.offerId,
        network: 'Monetag'
      });
    });

    var closeBtn = doc.createElement('button');
    closeBtn.setAttribute('type', 'button');
    closeBtn.setAttribute('aria-label', 'Close ad');
    closeBtn.textContent = '×';
    closeBtn.style.cssText = 'width:32px;height:32px;border-radius:6px;background:rgba(255,255,255,0.08);color:#cbd5e1;border:none;font-size:16px;font-weight:700;cursor:pointer;flex-shrink:0;';
    closeBtn.addEventListener('click', function () {
      try {
        if (win.sessionStorage) win.sessionStorage.setItem(STICKY_CLOSED_KEY, '1');
      } catch (e) {}
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
    });

    wrap.appendChild(link);
    wrap.appendChild(closeBtn);
    doc.body.appendChild(wrap);

    enqueueAdEvent({
      eventType: 'view',
      format: 'sticky',
      placement: 'mobile-sticky',
      offerId: item.offerId,
      network: 'Monetag'
    });
  }

  function schedulePushPrePrompt() {
    if (!isFreeState() || !hasAdConsent() || !serverFormatConfig.formats.push) return;
    var activeTier = getUserTier();
    if (activeTier === 'pending' || activeTier === 'vip' || activeTier === 'reward' || activeTier === 'daily') return;
    if (!isMonetagRegularAllowed()) return;
    if (isNativeWebView() || !('Notification' in win)) return;
    if (win.Notification.permission !== 'default') return;

    var cfg = win.MRS_ADS_CONFIG || {};
    var caps = Object.assign({}, cfg.caps || {}, (serverFormatConfig.monetag && serverFormatConfig.monetag.caps) || {});
    var noUntilMs = parseTimestampMs(lsGet(PUSH_NO_UNTIL_KEY));
    if (!isNaN(noUntilMs) && noUntilMs > 0 && !isTimestampExpired(noUntilMs)) return;

    var visits = parseInt(lsGet(VISITS_KEY) || '1', 10) || 1;
    var showPrePrompt = function () {
      if (!isFreeState() || isExcludedPageOrContext() || isPlayerActive()) return;
      if (doc.getElementById('mrs-push-preprompt')) return;

      var box = doc.createElement('div');
      box.id = 'mrs-push-preprompt';
      box.style.cssText = 'position:fixed;top:76px;right:16px;max-width:340px;z-index:9980;background:#0c1228;color:#fff;border:1px solid rgba(245,179,1,0.45);border-radius:12px;padding:12px 14px;box-shadow:0 16px 36px rgba(0,0,0,0.8);font-size:12px;';
      box.innerHTML = [
        '<div style="font-weight:800;margin-bottom:4px;">Match Alerts &amp; Free Stream Notices</div>',
        '<div style="color:#cbd5e1;line-height:1.4;margin-bottom:10px;">Receive live sports kick-off reminders in Free Mode. VIP members never receive push promos.</div>',
        '<div style="display:flex;gap:8px;justify-content:flex-end;">',
        '  <button type="button" id="mrs-push-no" style="min-height:36px;padding:6px 12px;border-radius:8px;background:rgba(255,255,255,0.08);color:#cbd5e1;border:none;font-weight:700;cursor:pointer;">No thanks</button>',
        '  <button type="button" id="mrs-push-yes" style="min-height:36px;padding:6px 12px;border-radius:8px;background:#f5b301;color:#050816;border:none;font-weight:800;cursor:pointer;">Allow</button>',
        '</div>'
      ].join('');
      doc.body.appendChild(box);

      doc.getElementById('mrs-push-no').onclick = function () {
        var daysMs = (caps.pushDeclineDays || 30) * 86400000;
        lsSet(PUSH_NO_UNTIL_KEY, String(Date.now() + daysMs));
        if (box.parentNode) box.parentNode.removeChild(box);
      };
      doc.getElementById('mrs-push-yes').onclick = function () {
        if (box.parentNode) box.parentNode.removeChild(box);
        if (win.Notification && win.Notification.requestPermission) {
          win.Notification.requestPermission().then(function (perm) {
            if (perm === 'granted' && cfg.monetag && cfg.monetag.push && cfg.monetag.push.workerPath && win.navigator.serviceWorker) {
              win.navigator.serviceWorker.register(cfg.monetag.push.workerPath).catch(function () {});
            }
          }).catch(function () {});
        }
      };
    };

    var pushDelayMs = typeof caps.pushDelayMs === 'number' && caps.pushDelayMs > 0 ? caps.pushDelayMs : 60000;
    var pushMinVisits = typeof caps.pushMinVisits === 'number' && caps.pushMinVisits >= 1 ? caps.pushMinVisits : 2;
    if (visits < pushMinVisits) return;
    pushTimer = setTimeout(showPrePrompt, Math.min(3500, pushDelayMs));
  }

  function monitorEmptyDynamicSlots() {
    var cfg = win.MRS_ADS_CONFIG || {};
    var serverCaps = (serverFormatConfig.monetag && serverFormatConfig.monetag.caps) || {};
    var waitMs = serverCaps.emptySlotCollapseMs || (cfg.caps && cfg.caps.emptySlotCollapseMs) || 4000;
    setTimeout(function () {
      if (!isFreeState()) return;
      var slots = doc.querySelectorAll('.ad-slot[data-dynamic-slot="1"]');
      for (var i = 0; i < slots.length; i++) {
        var el = slots[i];
        if (!el) continue;
        var hasContent = el.children.length > 0 && el.innerText.trim().length > 0;
        if (!hasContent) {
          el.style.display = 'none';
          var seenVisits = parseInt(lsGet(BLOCKER_NOTICE_COUNT_KEY) || '0', 10) || 0;
          if (seenVisits % 5 === 0) {
            lsSet(BLOCKER_NOTICE_COUNT_KEY, String(seenVisits + 1));
          }
        }
      }
    }, waitMs);
  }

  function loadConfiguredNetworkScripts() {
    if (!isFreeState() || !hasAdConsent() || isExcludedPageOrContext() || areExtraFormatsSuppressed()) return;

    var cfg = win.MRS_ADS_CONFIG || {};
    var formats = serverFormatConfig.formats || {};
    var caps = getEffectiveCaps();

    // Monetag Vignette / Interstitial ONLY when monetag.showRegularAds === true and within cooldown + daily cap
    var serverInterstitial = serverFormatConfig.monetag && serverFormatConfig.monetag.interstitial;
    var staticInterstitial = cfg.monetag && (cfg.monetag.interstitial || cfg.monetag.vignette);
    var interstitialCfg = staticInterstitial || serverInterstitial || null;
    if (
      isMonetagRegularAllowed() &&
      formats.interstitial &&
      !isPlayerActive() &&
      interstitialCfg &&
      canShowNetworkInterstitial(caps)
    ) {
      var activeInterstitialZone =
        (serverFormatConfig.monetag && (serverFormatConfig.monetag.interstitialZoneId || (serverInterstitial && serverInterstitial.zoneId) || serverFormatConfig.monetag.vignetteZoneId)) ||
        interstitialCfg.zoneId;
      var injected = null;
      if (interstitialCfg.scriptSrc) {
        var scriptAttrs = Object.assign({}, interstitialCfg.attrs || {}, {
          'data-zone': activeInterstitialZone
        });
        injected = injectExternalScript(interstitialCfg.scriptSrc, scriptAttrs);
      } else if (interstitialCfg.inlineSnippet) {
        injected = injectInlineSnippet(interstitialCfg.inlineSnippet, 'mrs-monetag-interstitial');
      }
      if (injected) {
        markNetworkInterstitialShown();
        enqueueAdEvent({
          eventType: 'view',
          format: 'interstitial',
          placement: 'network-interstitial',
          offerId: activeInterstitialZone,
          network: 'Monetag Direct'
        });
      }
    }
  }

  function syncCentralizedMonetagMetadata() {
    try {
      var m = serverFormatConfig.monetag || {};
      var cleanVerificationId =
        typeof m.verificationId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(m.verificationId.trim())
          ? m.verificationId.trim()
          : null;
      if (cleanVerificationId) {
        m.verificationId = cleanVerificationId;
      }
      if (cleanVerificationId && doc && doc.querySelector) {
        var meta = doc.querySelector('meta[name="monetag"]');
        if (meta && meta.getAttribute('content') !== cleanVerificationId) {
          meta.setAttribute('content', cleanVerificationId);
        }
      }
      if (win.MRS_ADS_CONFIG && win.MRS_ADS_CONFIG.monetag) {
        if (cleanVerificationId) {
          win.MRS_ADS_CONFIG.monetag.verificationId = cleanVerificationId;
          if (win.MRS_ADS_CONFIG.publisherMeta) {
            win.MRS_ADS_CONFIG.publisherMeta.monetag = cleanVerificationId;
          }
        }
        var cleanVigZone = m.vignette && sanitizeZoneIdStr(m.vignette.zoneId);
        var cleanVigUrl = m.vignette && normalizeSafeHttpsAdUrl(m.vignette.url);
        if (cleanVigZone && cleanVigUrl && win.MRS_ADS_CONFIG.monetag.vignette) {
          win.MRS_ADS_CONFIG.monetag.vignette.zoneId = cleanVigZone;
          win.MRS_ADS_CONFIG.monetag.vignette.url = cleanVigUrl;
        }
        var cleanIntZone = m.interstitial && sanitizeZoneIdStr(m.interstitial.zoneId);
        var cleanIntUrl = m.interstitial && normalizeSafeHttpsAdUrl(m.interstitial.url);
        if (cleanIntZone && cleanIntUrl && win.MRS_ADS_CONFIG.monetag.interstitial) {
          win.MRS_ADS_CONFIG.monetag.interstitial.zoneId = cleanIntZone;
          win.MRS_ADS_CONFIG.monetag.interstitial.url = cleanIntUrl;
        }
        var cleanPopZone = m.popunder && sanitizeZoneIdStr(m.popunder.zoneId);
        var cleanPopUrl = m.popunder && normalizeSafeHttpsAdUrl(m.popunder.url);
        if (cleanPopZone && cleanPopUrl && win.MRS_ADS_CONFIG.monetag.popunder) {
          win.MRS_ADS_CONFIG.monetag.popunder.zoneId = cleanPopZone;
          win.MRS_ADS_CONFIG.monetag.popunder.directZoneUrl = cleanPopUrl;
        }
        var cleanRewardUrl = normalizeSafeHttpsAdUrl(m.rewardedUrl);
        if (m._hasRewardedUrl || m.rewardedUrl !== undefined) {
          m.rewardedUrl = cleanRewardUrl;
          if (win.MRS_ADS_CONFIG.monetag.rewarded) {
            win.MRS_ADS_CONFIG.monetag.rewarded.url = cleanRewardUrl;
            win.MRS_ADS_CONFIG.monetag.rewarded.directZoneUrl = cleanRewardUrl;
          }
        }
        var cleanRewardZone = sanitizeZoneIdStr(m.rewardedZoneId);
        if (m._hasRewardedZoneId || m.rewardedZoneId !== undefined) {
          m.rewardedZoneId = cleanRewardZone;
          if (win.MRS_ADS_CONFIG.monetag.rewarded) {
            win.MRS_ADS_CONFIG.monetag.rewarded.zoneId = cleanRewardZone;
          }
        }
        if (m._hasRewardedShowFn && win.MRS_ADS_CONFIG.monetag.rewarded) {
          win.MRS_ADS_CONFIG.monetag.rewarded.showFn = m.rewardedShowFn || null;
        }
        if (m._hasRewardedEnabled && win.MRS_ADS_CONFIG.monetag.rewarded) {
          win.MRS_ADS_CONFIG.monetag.rewarded.enabled = Boolean(m.rewardedEnabled);
        }
        if (Array.isArray(m.zones)) {
          var safeZones = sanitizeAndDedupeMonetagZones(m.zones);
          m.zones = safeZones;
          if (safeZones.length > 0) {
            win.MRS_ADS_CONFIG.monetag.directZones = safeZones;
          }
        }
        if (m.caps) {
          win.MRS_ADS_CONFIG.caps = Object.assign({}, win.MRS_ADS_CONFIG.caps || {}, m.caps);
        }
      }
    } catch (e) {}
  }

  function applyServerAdConfigPayload(json) {
    var data = json && json.data ? json.data : json;
    if (data && data.formats) {
      serverFormatConfig.formats = Object.assign({}, serverFormatConfig.formats, data.formats);
    }
    serverFormatConfig.testMode = false;
    if (data && data.daily) {
      serverFormatConfig.daily = Object.assign({}, serverFormatConfig.daily || {}, data.daily);
    }
    if (data && data.monetag) {
      serverFormatConfig.monetag = Object.assign({}, serverFormatConfig.monetag, data.monetag, {
        _hasRewardedUrl: Object.prototype.hasOwnProperty.call(data.monetag, 'rewardedUrl'),
        _hasRewardedZoneId: Object.prototype.hasOwnProperty.call(data.monetag, 'rewardedZoneId'),
        _hasRewardedShowFn: Object.prototype.hasOwnProperty.call(data.monetag, 'rewardedShowFn'),
        _hasRewardedEnabled: Object.prototype.hasOwnProperty.call(data.monetag, 'rewardedEnabled'),
        caps: Object.assign({}, serverFormatConfig.monetag.caps || {}, data.monetag.caps || {})
      });
    }
    if (data && data.rewards) {
      serverFormatConfig.rewards = Object.assign({}, serverFormatConfig.rewards, data.rewards);
    }
    syncCentralizedMonetagMetadata();
    if (serverFormatConfig.monetag) {
      delete serverFormatConfig.monetag._hasRewardedUrl;
      delete serverFormatConfig.monetag._hasRewardedZoneId;
      delete serverFormatConfig.monetag._hasRewardedShowFn;
      delete serverFormatConfig.monetag._hasRewardedEnabled;
    }
    win.__MRS_ADS_SERVER_CONFIG = serverFormatConfig;
    try {
      win.dispatchEvent(new CustomEvent('mrs_ads_config_loaded', { detail: serverFormatConfig }));
    } catch (e) {}
    return serverFormatConfig;
  }

  function fetchDynamicAdConfig() {
    if (activeConfigFetch) return activeConfigFetch;
    var cfg = win.MRS_ADS_CONFIG || {};
    var endpoint = (cfg.apiBaseUrl || '') + '/api/ads/config';
    activeConfigFetch = fetch(endpoint, { method: 'GET', credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (json) {
        if (json) return applyServerAdConfigPayload(json);
        return serverFormatConfig;
      })
      .catch(function () { return serverFormatConfig; })
      .finally(function () {
        activeConfigFetch = null;
      });
    return activeConfigFetch;
  }

  function bootFreeAds() {
    if (!isFreeState()) {
      teardownAllAdsUi();
      return;
    }

    if (managerBootedForFree) return;
    managerBootedForFree = true;

    var prevVisits = parseInt(lsGet(VISITS_KEY) || '0', 10) || 0;
    lsSet(VISITS_KEY, String(prevVisits + 1));

    fetchDynamicAdConfig().finally(function () {
      if (!isFreeState()) {
        teardownAllAdsUi();
        return;
      }
      renderConsentBanner(false);
      if (hasAdConsent()) {
        loadConfiguredNetworkScripts();
        setupSafePopunderCap();
        renderStickyMobileBanner();
        schedulePushPrePrompt();
        monitorEmptyDynamicSlots();
      }
    });
  }

  win.MRS_ADS_REFRESH_CONFIG = function () {
    return fetchDynamicAdConfig();
  };

  win.MRS_ADS_OPEN_CONSENT = function () {
    if (!isFreeState()) return;
    renderConsentBanner(true);
  };

  win.MRS_ADS_IS_EXCLUDED = isExcludedPageOrContext;

  win.MRS_ADS_GET_EXCLUSIONS = getExclusionConfig;

  win.MRS_ADS_PICK_BANNER_ZONE = pickStickyMonetagZone;

  win.MRS_ADS_TRACK_EVENT = enqueueAdEvent;

  function syncExcludedContextUi() {
    if (!isFreeState() || isExcludedPageOrContext() || isPlayerActive()) {
      var stickyEl = doc.getElementById('mrs-sticky-mobile-ad');
      if (stickyEl && stickyEl.parentNode) stickyEl.parentNode.removeChild(stickyEl);
      var pushEl = doc.getElementById('mrs-push-preprompt');
      if (pushEl && pushEl.parentNode) pushEl.parentNode.removeChild(pushEl);
      return;
    }
    if (hasAdConsent() && !areExtraFormatsSuppressed()) {
      renderStickyMobileBanner();
    }
  }

  win.addEventListener('mrs_ads_view_change', syncExcludedContextUi);
  win.addEventListener('hashchange', syncExcludedContextUi);
  win.addEventListener('popstate', syncExcludedContextUi);
  win.addEventListener('mrs_ads_config_loaded', syncExcludedContextUi);

  win.addEventListener('mrs_daily_pass_updated', function () {
    if (areExtraFormatsSuppressed()) {
      var stickyEl = doc.getElementById('mrs-sticky-mobile-ad');
      if (stickyEl && stickyEl.parentNode) stickyEl.parentNode.removeChild(stickyEl);
      var pushEl = doc.getElementById('mrs-push-preprompt');
      if (pushEl && pushEl.parentNode) pushEl.parentNode.removeChild(pushEl);
      if (pushTimer) {
        clearTimeout(pushTimer);
        pushTimer = null;
      }
    }
  });

  win.addEventListener('mrs_ads_state_change', function (e) {
    var next = e && e.detail ? e.detail.state : (win.MRS_ADS && win.MRS_ADS.state());
    if (next === 'free') {
      bootFreeAds();
    } else {
      teardownAllAdsUi();
    }
  });

  win.addEventListener('pagehide', function () {
    flushAdEvents(true);
  });

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', function () {
      if (isFreeState()) bootFreeAds();
      else teardownAllAdsUi();
    });
  } else {
    if (isFreeState()) bootFreeAds();
    else teardownAllAdsUi();
  }
})(window, document);
