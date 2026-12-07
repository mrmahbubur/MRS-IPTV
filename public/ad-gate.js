/**
 * M R S IPTV - Central Ad Gate (ad-gate.js)
 * Loaded synchronously FIRST in <head>.
 * Guarantees zero ad visibility, zero ad script execution, and fail-closed VIP protection.
 */
(function (win, doc) {
  'use strict';

  var ENTITLE_KEY = 'mrs_vip_entitlement';
  var HINT_KEY = 'mrs_vip_ads_hint';
  var EXPIRED_NOTICE_KEY = 'mrs_ads_expired_notice';
  var REWARD_EXPIRED_NOTICE_PENDING_KEY = 'mrs_reward_expired_notice_pending';
  var REVOKED_KEY = 'mrs_reward_revoked';
  var JUST_UNLOCKED_KEY = 'mrs_reward_just_unlocked';
  var COOLDOWN_UNTIL_KEY = 'mrs_reward_cooldown_until';
  var SPONSOR_REWARD_KEY = 'mrs_sponsor_reward_state';
  var DAILY_PASS_KEY = 'mrs_daily_pass';
  var ADFREE_KEY = 'shahintv_adfree_activation';
  var DEVICE_KEY_PRIMARY = 'mrs_device_id';
  var DEVICE_KEY_LEGACY = 'shahintv_device_id';
  var VERIFY_MODAL_ID = 'mrs-reward-verify-modal';
  var STATUS_TIMEOUT_MS = 3000;
  var RETRY_INTERVAL_MS = 10000;
  var RETRY_MAX_MS = 120000;

  var preExistingEntitlement = (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT === 'object') ? win.MRS_ENTITLEMENT : null;
  var customEntitlementOverrides = {};
  var entitlementDispatchers = {};
  var sessionCleanupHooks = [];

  var AD_HOST_MARKERS = [
    'uplcm.com',
    'monetag',
    '5gvci.com',
    'quge5.com',
    'n6wxm.com',
    'al5sm.com',
    'whomeehe.com',
    'acscdn.com',
    'tzegilo.com',
    'madurird.com',
    'otieu.com',
    'nap5k.com',
    'gloaphoo.net',
    'dolohen.com',
    'groleet.com',
    'ousness.com',
    'grookilte.com',
    'zuphaims.com',
    'thubanoa.com',
    'izcle.com',
    'kulroak.com',
    'rtmark.net',
    'ekelza.com',
    'onclickalgo.com',
    'propu.sh',
    'pushub.net',
    'propellerads',
    'onclkds'
  ];

  var retryTimer = null;
  var retryStartedAt = 0;
  var checkInFlight = null;
  var verifiedServerTier = null;
  var debugMeta = {
    initializedAt: new Date().toISOString(),
    lastStatusCode: null,
    lastStatusAt: null,
    lastError: null,
    retryCount: 0,
    usedFailClosedHint: false,
    loadedAdScripts: []
  };

  function safeStorageGet(key) {
    try {
      return win.localStorage ? win.localStorage.getItem(key) : null;
    } catch (e) {
      return null;
    }
  }

  function safeStorageSet(key, val) {
    try {
      if (win.localStorage) win.localStorage.setItem(key, val);
    } catch (e) {}
  }

  function safeStorageRemove(key) {
    try {
      if (win.localStorage) win.localStorage.removeItem(key);
    } catch (e) {}
  }

  function getApiBaseUrl() {
    try {
      if (win.MRS_ADS_CONFIG && typeof win.MRS_ADS_CONFIG.apiBaseUrl === 'string') {
        return win.MRS_ADS_CONFIG.apiBaseUrl.replace(/\/+$/, '');
      }
      if (typeof win.__MRS_API_BASE_URL === 'string') {
        return win.__MRS_API_BASE_URL.replace(/\/+$/, '');
      }
    } catch (e) {}
    return '';
  }

  function parseTimestampMs(tsOrIso) {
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
      var parsed = /^\d{10,16}$/.test(trimmed)
        ? parseInt(trimmed, 10)
        : Date.parse(trimmed);
      return !isNaN(parsed) && Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
  }

  function evaluateSessionExpiration(createdAt, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var safeNowMs = typeof opts.nowMs === 'number' && !isNaN(opts.nowMs) && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    var rawMaxAge = Number(opts.maxAgeMs);
    var maxAgeMs = !isNaN(rawMaxAge) && Number.isFinite(rawMaxAge) && rawMaxAge >= 0 ? rawMaxAge : (10 * 60 * 1000);
    var requirePositiveTimestamp = Boolean(opts.requirePositiveTimestamp);
    var expiredStatus = String(opts.expiredStatus || 'expired').trim().toLowerCase();
    var normalizedStatus = typeof opts.status === 'string' ? opts.status.trim().toLowerCase() : '';
    var terminalStatuses = Array.isArray(opts.terminalStatuses)
      ? opts.terminalStatuses.map(function (s) { return String(s).trim().toLowerCase(); })
      : ['completed', 'claimed'];
    var activeStatuses = Array.isArray(opts.activeStatuses)
      ? opts.activeStatuses.map(function (s) { return String(s).trim().toLowerCase(); })
      : null;

    var rawCreatedMs = parseTimestampMs(createdAt);
    var hasValidCreated = !isNaN(rawCreatedMs) && Number.isFinite(rawCreatedMs) && (!requirePositiveTimestamp || rawCreatedMs > 0);
    var createdMs = hasValidCreated ? rawCreatedMs : NaN;
    var elapsedMs = hasValidCreated ? (safeNowMs - createdMs) : NaN;
    var expiresAtMs = hasValidCreated ? (createdMs + maxAgeMs) : NaN;
    var isExpiredStatus = Boolean(normalizedStatus && normalizedStatus === expiredStatus);
    var isTerminalDone = Boolean(normalizedStatus && terminalStatuses.indexOf(normalizedStatus) !== -1);
    var isStale = !hasValidCreated || elapsedMs > maxAgeMs;
    var isActiveStatus = !activeStatuses || (normalizedStatus !== '' && activeStatuses.indexOf(normalizedStatus) !== -1);
    var shouldInvalidate = !isExpiredStatus && !isTerminalDone && isStale && isActiveStatus;
    var expired = isExpiredStatus || (!isTerminalDone && isStale);

    return {
      expired: expired,
      isStale: isStale,
      isExpiredStatus: isExpiredStatus,
      shouldInvalidate: shouldInvalidate,
      createdMs: createdMs,
      elapsedMs: elapsedMs,
      expiresAtMs: expiresAtMs
    };
  }

  function getRemainingTimestampSeconds(tsOrIso, nowMs) {
    var targetMs = parseTimestampMs(tsOrIso);
    if (isNaN(targetMs) || !Number.isFinite(targetMs)) return 0;
    var refNow = typeof nowMs === 'number' && !isNaN(nowMs) && Number.isFinite(nowMs) ? nowMs : Date.now();
    var diffMs = targetMs - refNow;
    if (diffMs <= 0) return 0;
    return Math.max(0, Math.floor(diffMs / 1000));
  }

  function isTimestampExpired(tsOrIso, nowMs) {
    var parsed = parseTimestampMs(tsOrIso);
    if (isNaN(parsed) || !Number.isFinite(parsed)) return false;
    var refNow = typeof nowMs === 'number' && !isNaN(nowMs) ? nowMs : Date.now();
    return parsed <= refNow;
  }

  function validateSessionStatus(session, options) {
    var opts = options && typeof options === 'object' ? options : {};
    if (!session || typeof session !== 'object') {
      return {
        status: '',
        isAlreadyUsed: false,
        isExpired: false,
        isExpiredStatus: false,
        isStale: false,
        shouldInvalidate: false,
        valid: false,
        createdMs: NaN,
        elapsedMs: NaN,
        expiresAtMs: NaN
      };
    }
    var normalizedStatus = typeof session.status === 'string' ? session.status.trim().toLowerCase() : '';
    var terminalStatuses = Array.isArray(opts.terminalStatuses)
      ? opts.terminalStatuses.map(function (s) { return String(s).trim().toLowerCase(); })
      : ['completed', 'claimed'];
    var activeStatuses = Array.isArray(opts.activeStatuses)
      ? opts.activeStatuses.map(function (s) { return String(s).trim().toLowerCase(); })
      : ['started', 'verified'];
    var createdAt = session.created_at !== undefined ? session.created_at : session.createdAt;
    var evalOpts = {};
    for (var k in opts) {
      if (Object.prototype.hasOwnProperty.call(opts, k)) evalOpts[k] = opts[k];
    }
    evalOpts.status = normalizedStatus;
    evalOpts.activeStatuses = activeStatuses;
    evalOpts.terminalStatuses = terminalStatuses;
    var evaluation = evaluateSessionExpiration(createdAt, evalOpts);
    var isAlreadyUsed = Boolean(normalizedStatus && terminalStatuses.indexOf(normalizedStatus) !== -1);
    var isActiveStatus = !activeStatuses || (normalizedStatus !== '' && activeStatuses.indexOf(normalizedStatus) !== -1);
    var valid = !isAlreadyUsed && !evaluation.expired && isActiveStatus;
    return {
      status: normalizedStatus,
      isAlreadyUsed: isAlreadyUsed,
      isExpired: evaluation.expired,
      isExpiredStatus: evaluation.isExpiredStatus,
      isStale: evaluation.isStale,
      shouldInvalidate: evaluation.shouldInvalidate,
      valid: valid,
      createdMs: evaluation.createdMs,
      elapsedMs: evaluation.elapsedMs,
      expiresAtMs: evaluation.expiresAtMs
    };
  }

  function evaluatePassExpiration(record, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var safeNowMs = typeof opts.nowMs === 'number' && !isNaN(opts.nowMs) && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      return {
        valid: false,
        expired: false,
        revoked: false,
        inactive: false,
        missingExpiry: true,
        invalidExpiry: false,
        status: '',
        expiresAtRaw: null,
        expiresAtMs: NaN,
        remainingSeconds: 0,
        reason: 'malformed'
      };
    }
    var rawStatus = record.status !== undefined ? record.status : record.rewardStatus;
    var status = typeof rawStatus === 'string' ? rawStatus.trim().toLowerCase() : '';
    var expiryFields = Array.isArray(opts.expiryFields)
      ? opts.expiryFields
      : ['expiresAt', 'expiryDate', 'dayEndAt', 'expires_at', 'ends_at', 'pass_expires_at'];
    var expiresAtRaw = null;
    for (var i = 0; i < expiryFields.length; i++) {
      var val = record[expiryFields[i]];
      if (val !== undefined && val !== null && val !== '') {
        expiresAtRaw = val;
        break;
      }
    }
    var parsedExpMs = expiresAtRaw !== null ? parseTimestampMs(expiresAtRaw) : NaN;
    var hasParsedExp = !isNaN(parsedExpMs) && Number.isFinite(parsedExpMs);
    var remainingSeconds = hasParsedExp ? getRemainingTimestampSeconds(parsedExpMs, safeNowMs) : 0;

    if (
      record.revoked === true ||
      Boolean(record.revoked_at) ||
      status === 'revoked' ||
      (!opts.ignoreActiveFalse && (record.active === false || record.isActive === false))
    ) {
      return {
        valid: false,
        expired: false,
        revoked: true,
        inactive: false,
        missingExpiry: expiresAtRaw === null,
        invalidExpiry: expiresAtRaw !== null && !hasParsedExp,
        status: status,
        expiresAtRaw: expiresAtRaw,
        expiresAtMs: parsedExpMs,
        remainingSeconds: 0,
        reason: 'revoked'
      };
    }
    if (status === 'expired') {
      return {
        valid: false,
        expired: true,
        revoked: false,
        inactive: false,
        missingExpiry: expiresAtRaw === null,
        invalidExpiry: expiresAtRaw !== null && !hasParsedExp,
        status: status,
        expiresAtRaw: expiresAtRaw,
        expiresAtMs: parsedExpMs,
        remainingSeconds: 0,
        reason: 'expired'
      };
    }
    if (expiresAtRaw === null) {
      if (opts.requireExpiry) {
        return {
          valid: false,
          expired: Boolean(opts.treatMissingAsExpired),
          revoked: false,
          inactive: !opts.treatMissingAsExpired,
          missingExpiry: true,
          invalidExpiry: false,
          status: status,
          expiresAtRaw: null,
          expiresAtMs: NaN,
          remainingSeconds: 0,
          reason: opts.treatMissingAsExpired ? 'expired' : 'missing_expiry'
        };
      }
      return {
        valid: true,
        expired: false,
        revoked: false,
        inactive: false,
        missingExpiry: true,
        invalidExpiry: false,
        status: status,
        expiresAtRaw: null,
        expiresAtMs: NaN,
        remainingSeconds: 0,
        reason: null
      };
    }
    if (!hasParsedExp || (opts.requirePositiveExpiry && parsedExpMs <= 0)) {
      return {
        valid: false,
        expired: Boolean(opts.treatInvalidAsExpired),
        revoked: false,
        inactive: !opts.treatInvalidAsExpired,
        missingExpiry: false,
        invalidExpiry: true,
        status: status,
        expiresAtRaw: expiresAtRaw,
        expiresAtMs: NaN,
        remainingSeconds: 0,
        reason: opts.treatInvalidAsExpired ? 'expired' : 'invalid_expiry'
      };
    }
    if (isTimestampExpired(parsedExpMs, safeNowMs)) {
      return {
        valid: false,
        expired: true,
        revoked: false,
        inactive: false,
        missingExpiry: false,
        invalidExpiry: false,
        status: status,
        expiresAtRaw: expiresAtRaw,
        expiresAtMs: parsedExpMs,
        remainingSeconds: 0,
        reason: 'expired'
      };
    }
    return {
      valid: true,
      expired: false,
      revoked: false,
      inactive: false,
      missingExpiry: false,
      invalidExpiry: false,
      status: status,
      expiresAtRaw: expiresAtRaw,
      expiresAtMs: parsedExpMs,
      remainingSeconds: remainingSeconds,
      reason: null
    };
  }

  function isDailyPassExpired(pass, nowMs, options) {
    var opts = options && typeof options === 'object' ? options : {};
    var safeNowMs = typeof nowMs === 'number' && !isNaN(nowMs) && Number.isFinite(nowMs) ? nowMs : Date.now();
    if (!pass || typeof pass !== 'object' || Array.isArray(pass)) {
      return true;
    }
    var evalRes = evaluatePassExpiration(pass, {
      nowMs: safeNowMs,
      ignoreActiveFalse: true,
      expiryFields: ['expiresAt', 'dayEndAt', 'pass_expires_at'],
      requireExpiry: Boolean(opts.requireExpiry),
      treatMissingAsExpired: Boolean(opts.requireExpiry),
      requirePositiveExpiry: pass.pass_expires_at !== undefined && pass.pass_expires_at !== null,
      treatInvalidAsExpired: Boolean(opts.requireExpiry || pass.pass_expires_at !== undefined)
    });
    if (!evalRes.valid) return true;
    if (pass.expiresAt && isTimestampExpired(pass.expiresAt, safeNowMs)) return true;
    if (pass.dayEndAt && isTimestampExpired(pass.dayEndAt, safeNowMs)) return true;
    if (
      pass.pass_expires_at !== undefined &&
      pass.pass_expires_at !== null &&
      (Number(pass.pass_expires_at) <= 0 || isTimestampExpired(Number(pass.pass_expires_at), safeNowMs))
    ) {
      return true;
    }
    return false;
  }

  function isRejectedLegacyRewardCode(code) {
    return String(code || '').trim().toUpperCase() === 'SPONSOR_REWARD_VIP';
  }

  function isRewardAdFreeCode(code) {
    var upper = String(code || '').trim().toUpperCase();
    return (
      !upper ||
      upper === 'REWARD_1H_VIP' ||
      upper === 'SPONSOR_REWARD_1H' ||
      upper === 'SPONSOR_REWARD_ACTIVE' ||
      upper === 'SPONSOR_REWARD_VIP' ||
      upper.indexOf('MONETAG_REWARD_') === 0
    );
  }

  function isRewardEntitlementRecord(ent) {
    if (!ent || typeof ent !== 'object') return false;
    var kind = String(ent.kind || '').trim().toLowerCase();
    var plan = String(ent.plan || '').trim().toLowerCase();
    return (
      kind === 'reward' ||
      kind === 'sponsor_reward' ||
      plan === 'reward1h' ||
      plan === 'sponsor_reward'
    );
  }

  function validateEntitlementRecord(ent, opts) {
    var options = opts || {};
    var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
    if (!ent || typeof ent !== 'object' || Array.isArray(ent)) {
      return { valid: false, reason: 'malformed', isReward: false, isPaidVip: false, expiresAt: null };
    }
    var isReward = Boolean(callEntitlementHook('isRewardEntitlement', isRewardEntitlementRecord, [ent]));
    if (callEntitlementHook('isRejectedLegacyRewardCode', isRejectedLegacyRewardCode, [ent.code])) {
      return { valid: false, reason: 'legacy_rejected', isReward: true, isPaidVip: false, expiresAt: null };
    }
    var passEval = callEntitlementHook('evaluatePassExpiration', evaluatePassExpiration, [ent, {
      nowMs: nowMs,
      expiryFields: ['expiresAt']
    }]);
    var expVal = (passEval && passEval.expiresAtRaw) || null;
    if (passEval && passEval.revoked) {
      return { valid: false, reason: 'revoked', isReward: isReward, isPaidVip: false, expiresAt: expVal };
    }
    if (passEval && passEval.status === 'expired') {
      return { valid: false, reason: 'expired', isReward: isReward, isPaidVip: false, expiresAt: expVal };
    }
    var isDeviceRevoked = typeof options.deviceRevoked === 'boolean'
      ? options.deviceRevoked
      : (safeStorageGet(REVOKED_KEY) === '1');
    if (isDeviceRevoked && isReward) {
      return { valid: false, reason: 'device_revoked', isReward: true, isPaidVip: false, expiresAt: expVal };
    }
    if (!options.allowMissingToken && (typeof ent.token !== 'string' || !ent.token.trim())) {
      return { valid: false, reason: 'missing_token', isReward: isReward, isPaidVip: false, expiresAt: expVal };
    }
    if (!passEval || !passEval.valid) {
      return {
        valid: false,
        reason: (passEval && (passEval.expired ? 'expired' : passEval.reason)) || 'expired',
        isReward: isReward,
        isPaidVip: false,
        expiresAt: expVal
      };
    }
    var entKind = String(ent.kind || '').trim().toLowerCase();
    var entTier = String(ent.tier || '').trim().toLowerCase();
    var entPlan = String(ent.plan || '').trim().toLowerCase();
    var isNonVipKind =
      Boolean(entKind && entKind !== 'vip') ||
      entTier === 'none' ||
      entTier === 'daily' ||
      entTier === 'free' ||
      entPlan === 'none' ||
      entPlan === 'daily' ||
      entPlan === 'free';
    var hasVipSignal =
      entKind === 'vip' ||
      Boolean(entPlan && !isNonVipKind) ||
      (typeof ent.token === 'string' && ent.token.trim().length > 0) ||
      ent.active === true;
    var isPaidVip = !isReward && !isNonVipKind && hasVipSignal;
    return {
      valid: isReward || isPaidVip,
      reason: (isReward || isPaidVip) ? null : 'unknown_plan',
      isReward: isReward,
      isPaidVip: isPaidVip,
      expiresAt: expVal
    };
  }

  function validateSponsorRewardRecord(sr, opts) {
    var options = opts || {};
    var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
    if (!sr || typeof sr !== 'object' || Array.isArray(sr)) {
      return { valid: false, pending: false, reason: 'malformed', expiresAt: null };
    }
    if (callEntitlementHook('isRejectedLegacyRewardCode', isRejectedLegacyRewardCode, [sr.code])) {
      return { valid: false, pending: false, reason: 'legacy_rejected', expiresAt: null };
    }
    var passEval = callEntitlementHook('evaluatePassExpiration', evaluatePassExpiration, [sr, {
      nowMs: nowMs,
      expiryFields: ['expiresAt', 'expiryDate']
    }]);
    var expRaw = (passEval && passEval.expiresAtRaw) || null;
    if (passEval && passEval.revoked) {
      return { valid: false, pending: false, reason: 'revoked', expiresAt: expRaw };
    }
    if (!passEval || !passEval.valid) {
      return {
        valid: false,
        pending: false,
        reason: (passEval && (passEval.expired ? 'expired' : passEval.reason)) || 'expired',
        expiresAt: expRaw
      };
    }
    if (passEval.status === 'pending' && typeof sr.token === 'string' && sr.token.trim()) {
      return { valid: true, pending: true, reason: null, expiresAt: expRaw };
    }
    var hasActiveFlag = sr.active === true || passEval.status === 'active' || passEval.status === 'verified' || passEval.status === 'claimed';
    if (options.requireActiveFlag && (!hasActiveFlag || !expRaw)) {
      return { valid: false, pending: false, reason: 'inactive', expiresAt: expRaw };
    }
    return { valid: true, pending: false, reason: null, expiresAt: expRaw };
  }

  function validateAdFreeActivationRecord(af, opts) {
    var options = opts || {};
    var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
    if (!af || typeof af !== 'object' || Array.isArray(af)) {
      return { valid: false, isRewardCode: false, reason: 'malformed', expiresAt: null };
    }
    var afCode = String(af.code || '').trim().toUpperCase();
    var isRewardCode = Boolean(callEntitlementHook('isRewardAdFreeCode', isRewardAdFreeCode, [afCode]));
    if (callEntitlementHook('isRejectedLegacyRewardCode', isRejectedLegacyRewardCode, [afCode])) {
      return { valid: false, isRewardCode: true, reason: 'legacy_rejected', expiresAt: null };
    }
    var passEval = callEntitlementHook('evaluatePassExpiration', evaluatePassExpiration, [af, {
      nowMs: nowMs,
      expiryFields: ['expiryDate', 'expiresAt']
    }]);
    var expRaw = (passEval && passEval.expiresAtRaw) || null;
    if (passEval && passEval.revoked) {
      return { valid: false, isRewardCode: isRewardCode, reason: 'revoked', expiresAt: expRaw };
    }
    if (passEval && passEval.status === 'expired') {
      return { valid: false, isRewardCode: isRewardCode, reason: 'expired', expiresAt: expRaw };
    }
    var isDeviceRevoked = typeof options.deviceRevoked === 'boolean'
      ? options.deviceRevoked
      : (safeStorageGet(REVOKED_KEY) === '1');
    if (isDeviceRevoked && isRewardCode) {
      return { valid: false, isRewardCode: isRewardCode, reason: 'device_revoked', expiresAt: expRaw };
    }
    if (options.deviceId && af.deviceId && String(af.deviceId) !== String(options.deviceId)) {
      return { valid: false, isRewardCode: isRewardCode, reason: 'device_mismatch', expiresAt: expRaw };
    }
    if (!passEval || !passEval.valid) {
      return {
        valid: false,
        isRewardCode: isRewardCode,
        reason: (passEval && (passEval.expired ? 'expired' : passEval.reason)) || 'expired',
        expiresAt: expRaw
      };
    }
    if (options.requireActiveState) {
      var hasActiveState =
        af.isActive === true ||
        af.isAdFree === true ||
        passEval.status === 'active' ||
        passEval.status === 'verified' ||
        passEval.status === 'claimed';
      if (!hasActiveState || !expRaw) {
        return { valid: false, isRewardCode: isRewardCode, reason: 'inactive', expiresAt: expRaw };
      }
    }
    return { valid: true, isRewardCode: isRewardCode, reason: null, expiresAt: expRaw };
  }

  function isValidRewardZoneId(rawZoneId) {
    return typeof rawZoneId === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(rawZoneId.trim());
  }

  function isSafeRewardUrlCandidate(rawUrl) {
    if (typeof rawUrl !== 'string') return false;
    var trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 512) return false;
    if (hasDangerousUrlScheme(trimmed)) return false;
    if (/[\s\\<>`'"@#;|$*+,()![\]^{}\u0000-\u001F\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/.test(trimmed)) return false;
    if (/[^\x21-\x7E]/.test(trimmed)) return false;
    if (!/^https:\/\//i.test(trimmed)) return false;
    if (typeof win.URL === 'function') {
      try {
        var u = new win.URL(trimmed);
        var host = String(u.hostname || '').toLowerCase().replace(/\.+$/, '');
        if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash) return false;
        if (
          host !== 'uplcm.com' &&
          host.slice(-10) !== '.uplcm.com' &&
          host !== 'monetag.com' &&
          host.slice(-12) !== '.monetag.com'
        ) {
          return false;
        }
        if (!u.pathname || u.pathname === '/' || u.pathname.indexOf('..') !== -1 || u.pathname.indexOf('//') !== -1) {
          return false;
        }
        if (u.search && !/^\?[A-Za-z0-9._~=&-]{1,128}$/.test(u.search)) return false;
        return true;
      } catch (e) {
        return false;
      }
    }
    return /^https:\/\/(?:[a-z0-9-]+\.)*(?:uplcm|monetag)\.com\/[^\s?#]+(?:\?[A-Za-z0-9._~=&-]{1,128})?$/i.test(trimmed);
  }

  function validateRewardAd(payload, opts) {
    var options = opts || {};
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { valid: false, reason: 'invalid_payload', normalizedUrl: null };
    }
    if (payload.network !== undefined && payload.network !== null && payload.network !== '') {
      if (String(payload.network).trim().toLowerCase() !== 'monetag') {
        return { valid: false, reason: 'unsupported_network', normalizedUrl: null };
      }
    } else if (options.requireNetwork !== false) {
      return { valid: false, reason: 'missing_network', normalizedUrl: null };
    }
    if (!options.skipNonce) {
      var nonce = typeof payload.nonce === 'string' ? payload.nonce.trim() : '';
      if (!/^[a-f0-9]{16,128}$/i.test(nonce)) {
        return { valid: false, reason: 'invalid_nonce', normalizedUrl: null };
      }
    }
    var minAllowed = typeof options.minAllowedWatchMs === 'number' && !isNaN(options.minAllowedWatchMs)
      ? Math.max(100, options.minAllowedWatchMs)
      : 100;
    if (payload.minWatchMs !== undefined && payload.minWatchMs !== null) {
      var watchMs = Number(payload.minWatchMs);
      if (typeof watchMs !== 'number' || isNaN(watchMs) || !isFinite(watchMs) || watchMs < minAllowed || watchMs > 600000) {
        return { valid: false, reason: 'invalid_watch_duration', normalizedUrl: null };
      }
    } else if (options.requireWatchMs) {
      return { valid: false, reason: 'missing_watch_duration', normalizedUrl: null };
    }
    if (payload.zoneId !== undefined && payload.zoneId !== null && payload.zoneId !== '') {
      if (!isValidRewardZoneId(payload.zoneId)) {
        return { valid: false, reason: 'invalid_zone_id', normalizedUrl: null };
      }
    }
    var normalizedUrl = null;
    if (payload.rewardUrl !== undefined && payload.rewardUrl !== null && payload.rewardUrl !== '') {
      if (!isSafeRewardUrlCandidate(payload.rewardUrl)) {
        return { valid: false, reason: 'unsafe_reward_url', normalizedUrl: null };
      }
      normalizedUrl = String(payload.rewardUrl).trim();
    } else if (options.requireUrl) {
      return { valid: false, reason: 'missing_reward_url', normalizedUrl: null };
    }
    return { valid: true, reason: null, normalizedUrl: normalizedUrl };
  }

  function isPaidVipEntitlementRecord(ent) {
    var res = callEntitlementHook('validateEntitlementRecord', validateEntitlementRecord, [ent, { allowMissingToken: false }]);
    return Boolean(res && res.valid && res.isPaidVip);
  }

  function getSavedEntitlement() {
    var raw = safeStorageGet(ENTITLE_KEY);
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      var check = callEntitlementHook('validateEntitlementRecord', validateEntitlementRecord, [parsed, { allowMissingToken: false }]);
      if (check && check.valid) {
        return parsed;
      }
    } catch (e) {}
    return null;
  }

  function getSavedExpiryHint() {
    var raw = safeStorageGet(HINT_KEY);
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      if (parsed && parsed.expiresAt) {
        var ms = parseTimestampMs(parsed.expiresAt);
        if (!isNaN(ms)) return { expiresAt: parsed.expiresAt, ms: ms };
      }
    } catch (e) {}
    return null;
  }

  function getDeviceIdSafe() {
    var primary = safeStorageGet(DEVICE_KEY_PRIMARY);
    if (primary && /^[A-Za-z0-9_-]{12,128}$/.test(primary)) return primary;
    var legacy = safeStorageGet(DEVICE_KEY_LEGACY);
    if (legacy && /^[A-Za-z0-9_-]{12,128}$/.test(legacy)) return legacy;
    return '';
  }

  function setVipCookie(active, expiresAt) {
    try {
      if (!active) {
        doc.cookie = 'mrs_vip_active=0; max-age=0; path=/; SameSite=Lax';
        return;
      }
      var maxAge = 2592000;
      if (expiresAt) {
        var diffSec = getRemainingTimestampSeconds(expiresAt);
        if (diffSec > 0) {
          maxAge = Math.max(60, Math.min(diffSec, 31536000));
        }
      }
      doc.cookie = 'mrs_vip_active=1; max-age=' + maxAge + '; path=/; SameSite=Lax';
    } catch (e) {}
  }

  function registerSessionCleanupHook(fn) {
    if (typeof fn !== 'function') return function () {};
    if (sessionCleanupHooks.indexOf(fn) === -1) {
      sessionCleanupHooks.push(fn);
    }
    return function () {
      var idx = sessionCleanupHooks.indexOf(fn);
      if (idx !== -1) sessionCleanupHooks.splice(idx, 1);
    };
  }

  function cleanupRewardSession(opts) {
    var options = opts || {};
    var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
    var clearedKeys = [];
    var isRevoked = safeStorageGet(REVOKED_KEY) === '1';

    if (!options.keepJustUnlocked && safeStorageGet(JUST_UNLOCKED_KEY) !== null) {
      safeStorageRemove(JUST_UNLOCKED_KEY);
      clearedKeys.push(JUST_UNLOCKED_KEY);
    }
    if ((options.clearExpiredNotice || isRevoked) && safeStorageGet(REWARD_EXPIRED_NOTICE_PENDING_KEY) !== null) {
      safeStorageRemove(REWARD_EXPIRED_NOTICE_PENDING_KEY);
      clearedKeys.push(REWARD_EXPIRED_NOTICE_PENDING_KEY);
    }
    if (options.clearAdExpiredNotice && safeStorageGet(EXPIRED_NOTICE_KEY) !== null) {
      safeStorageRemove(EXPIRED_NOTICE_KEY);
      clearedKeys.push(EXPIRED_NOTICE_KEY);
    }
    var rawCooldown = safeStorageGet(COOLDOWN_UNTIL_KEY);
    if (rawCooldown !== null) {
      var cdMs = parseTimestampMs(rawCooldown);
      if (options.clearCooldown || isNaN(cdMs) || isTimestampExpired(cdMs, nowMs)) {
        safeStorageRemove(COOLDOWN_UNTIL_KEY);
        clearedKeys.push(COOLDOWN_UNTIL_KEY);
      }
    }
    if (options.closeModal !== false && doc && typeof doc.getElementById === 'function') {
      try {
        var modal = doc.getElementById(VERIFY_MODAL_ID);
        if (modal && modal.parentNode) {
          modal.parentNode.removeChild(modal);
        }
      } catch (e) {}
    }
    for (var i = 0; i < sessionCleanupHooks.length; i++) {
      try {
        sessionCleanupHooks[i](options);
      } catch (e) {}
    }
    return {
      cleanedCount: clearedKeys.length,
      clearedKeys: clearedKeys
    };
  }

  function purgeRewardAdFreeRecord(opts) {
    var options = opts || {};
    var adFreeRaw = safeStorageGet(ADFREE_KEY);
    if (!adFreeRaw) return false;
    if (options.removeAll) {
      safeStorageRemove(ADFREE_KEY);
      return true;
    }
    try {
      var parsedAf = JSON.parse(adFreeRaw);
      if (options.rewardOnly) {
        var afCode = String((parsedAf && parsedAf.code) || '').trim().toUpperCase();
        if (!parsedAf || callEntitlementHook('isRewardAdFreeCode', isRewardAdFreeCode, [afCode])) {
          safeStorageRemove(ADFREE_KEY);
          return true;
        }
        return false;
      }
      var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
      var afCheck = callEntitlementHook('validateAdFreeActivationRecord', validateAdFreeActivationRecord, [parsedAf, {
        nowMs: nowMs,
        deviceRevoked: Boolean(options.deviceRevoked)
      }]);
      if (!afCheck || (!afCheck.valid && (afCheck.isRewardCode || afCheck.reason === 'legacy_rejected' || afCheck.reason === 'malformed'))) {
        safeStorageRemove(ADFREE_KEY);
        return true;
      }
      return false;
    } catch (e) {
      safeStorageRemove(ADFREE_KEY);
      return true;
    }
  }

  function clearStaleVipCredentials(markExpiredNotice, opts) {
    var options = opts || {};
    var keepPaidVip = Boolean(options.preservePaidVip);
    var existingEnt = null;
    try {
      var rawExisting = safeStorageGet(ENTITLE_KEY);
      if (rawExisting) existingEnt = JSON.parse(rawExisting);
    } catch (e) {}
    var hasValidPaidVip = keepPaidVip && Boolean(callEntitlementHook('isPaidVipEntitlement', isPaidVipEntitlementRecord, [existingEnt]));

    if (!hasValidPaidVip) {
      safeStorageRemove(ENTITLE_KEY);
      safeStorageRemove(HINT_KEY);
      setVipCookie(false);
      win.__MRS_IS_VIP = false;
    }

    purgeRewardAdFreeRecord({
      removeAll: !hasValidPaidVip,
      rewardOnly: hasValidPaidVip
    });

    safeStorageRemove(SPONSOR_REWARD_KEY);
    safeStorageRemove(DAILY_PASS_KEY);
    callEntitlementHook('cleanupSession', cleanupRewardSession, [{
      clearExpiredNotice: Boolean(options.revoked || hasValidPaidVip),
      closeModal: true
    }]);

    if (options.revoked) {
      safeStorageSet(REVOKED_KEY, '1');
      try {
        win.dispatchEvent(new CustomEvent('mrs_reward_revoked', {
          detail: { reason: options.reason || 'device_revoked' }
        }));
      } catch (e) {}
    }
    if (markExpiredNotice && !hasValidPaidVip) {
      safeStorageSet(EXPIRED_NOTICE_KEY, '1');
    }
  }

  function cleanupExpiredOrRevokedRewardCredentials(opts) {
    var options = opts || {};
    var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
    var isDeviceRevoked = safeStorageGet(REVOKED_KEY) === '1';
    var cleaned = 0;

    if (isDeviceRevoked) {
      var preEnt = null;
      try {
        var rawPre = safeStorageGet(ENTITLE_KEY);
        if (rawPre) preEnt = JSON.parse(rawPre);
      } catch (e) {}
      if (!callEntitlementHook('isPaidVipEntitlement', isPaidVipEntitlementRecord, [preEnt])) {
        if (safeStorageGet(ENTITLE_KEY) !== null) cleaned += 1;
        if (safeStorageGet(HINT_KEY) !== null) cleaned += 1;
        setVipCookie(false);
        win.__MRS_IS_VIP = false;
        safeStorageRemove(ENTITLE_KEY);
        safeStorageRemove(HINT_KEY);
      }
      if (safeStorageGet(SPONSOR_REWARD_KEY) !== null) cleaned += 1;
      if (safeStorageGet(DAILY_PASS_KEY) !== null) cleaned += 1;
      safeStorageRemove(SPONSOR_REWARD_KEY);
      safeStorageRemove(DAILY_PASS_KEY);
      var revokedSessionRes = callEntitlementHook('cleanupSession', cleanupRewardSession, [{
        nowMs: nowMs,
        clearExpiredNotice: true,
        closeModal: true
      }]);
      if (revokedSessionRes && typeof revokedSessionRes.cleanedCount === 'number') {
        cleaned += revokedSessionRes.cleanedCount;
      }
      if (purgeRewardAdFreeRecord({ rewardOnly: true })) {
        cleaned += 1;
      }
      return cleaned;
    }

    var rawEnt = safeStorageGet(ENTITLE_KEY);
    if (rawEnt) {
      try {
        var ent = JSON.parse(rawEnt);
        if (!ent || typeof ent !== 'object') {
          safeStorageRemove(ENTITLE_KEY);
          cleaned += 1;
        } else if (callEntitlementHook('isRewardEntitlement', isRewardEntitlementRecord, [ent])) {
          var entCheck = callEntitlementHook('validateEntitlementRecord', validateEntitlementRecord, [ent, {
            nowMs: nowMs,
            allowMissingToken: true,
            deviceRevoked: false
          }]);
          if (!entCheck || !entCheck.valid) {
            safeStorageRemove(ENTITLE_KEY);
            safeStorageRemove(HINT_KEY);
            safeStorageRemove(JUST_UNLOCKED_KEY);
            setVipCookie(false);
            if (win.MRS_AD_STATE === 'vip') {
              win.__MRS_IS_VIP = false;
            }
            cleaned += 1;
          }
        }
      } catch (e) {
        safeStorageRemove(ENTITLE_KEY);
        cleaned += 1;
      }
    }

    var rawHint = safeStorageGet(HINT_KEY);
    if (rawHint && !safeStorageGet(ENTITLE_KEY)) {
      try {
        var parsedHint = JSON.parse(rawHint);
        var hintEval = callEntitlementHook('evaluatePassExpiration', evaluatePassExpiration, [parsedHint, {
          nowMs: nowMs,
          expiryFields: ['expiresAt'],
          requireExpiry: true
        }]);
        if (!hintEval || !hintEval.valid) {
          safeStorageRemove(HINT_KEY);
          cleaned += 1;
        }
      } catch (e) {
        safeStorageRemove(HINT_KEY);
        cleaned += 1;
      }
    }

    if (purgeRewardAdFreeRecord({ nowMs: nowMs, deviceRevoked: isDeviceRevoked })) {
      cleaned += 1;
    }

    var rawSr = safeStorageGet(SPONSOR_REWARD_KEY);
    if (rawSr) {
      try {
        var sr = JSON.parse(rawSr);
        var srCheck = callEntitlementHook('validateSponsorRewardRecord', validateSponsorRewardRecord, [sr, { nowMs: nowMs }]);
        if (!srCheck || !srCheck.valid) {
          safeStorageRemove(SPONSOR_REWARD_KEY);
          cleaned += 1;
        }
      } catch (e) {
        safeStorageRemove(SPONSOR_REWARD_KEY);
        cleaned += 1;
      }
    }

    var rawDaily = safeStorageGet(DAILY_PASS_KEY);
    if (rawDaily) {
      try {
        var daily = JSON.parse(rawDaily);
        if (!daily || callEntitlementHook('isDailyPassExpired', isDailyPassExpired, [daily, nowMs])) {
          safeStorageRemove(DAILY_PASS_KEY);
          cleaned += 1;
        }
      } catch (e) {
        safeStorageRemove(DAILY_PASS_KEY);
        cleaned += 1;
      }
    }

    var activePaidVip = false;
    try {
      var curRawEnt = safeStorageGet(ENTITLE_KEY);
      if (curRawEnt) {
        activePaidVip = Boolean(callEntitlementHook('isPaidVipEntitlement', isPaidVipEntitlementRecord, [JSON.parse(curRawEnt)]));
      }
    } catch (e) {}

    var sessionSweep = callEntitlementHook('cleanupSession', cleanupRewardSession, [{
      nowMs: nowMs,
      keepJustUnlocked: Boolean(safeStorageGet(ENTITLE_KEY)),
      clearExpiredNotice: activePaidVip
    }]);
    if (sessionSweep && typeof sessionSweep.cleanedCount === 'number') {
      cleaned += sessionSweep.cleanedCount;
    }

    return cleaned;
  }

  function decodeHtmlEntitiesForScheme(input) {
    return String(input || '')
      .replace(/&#(\d{1,7});?/g, function (_m, dec) {
        var code = parseInt(dec, 10);
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      })
      .replace(/&#x([0-9a-f]{1,6});?/gi, function (_m, hex) {
        var code = parseInt(hex, 16);
        return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      })
      .replace(/&colon;/gi, ':')
      .replace(/&tab;/gi, '')
      .replace(/&newline;/gi, '');
  }

  function hasDangerousUrlScheme(url) {
    if (!url || typeof url !== 'string') return false;
    var stripRe = /[\u0000-\u0020\u007F-\u009F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\\]+/g;
    var candidate = decodeHtmlEntitiesForScheme(url).replace(stripRe, '');
    for (var pass = 0; pass < 2; pass++) {
      try {
        var decoded = decodeURIComponent(candidate);
        if (decoded === candidate) break;
        candidate = decodeHtmlEntitiesForScheme(decoded).replace(stripRe, '');
      } catch (e) {
        break;
      }
    }
    return /^(?:javascript|vbscript|data|blob|file):/i.test(candidate);
  }

  function isAdUrl(url) {
    if (!url || typeof url !== 'string') return false;
    var trimmed = url.trim();
    if (!trimmed) return false;
    if (hasDangerousUrlScheme(trimmed)) return true;
    var lower = trimmed.toLowerCase();
    var host = '';
    try {
      var candidate = lower.replace(/\\/g, '/');
      if (candidate.indexOf('//') === 0) {
        candidate = 'https:' + candidate;
      } else if (/^https?:(?!\/\/)/i.test(candidate)) {
        candidate = candidate.replace(/^(https?):/i, '$1://');
      }
      if (typeof win.URL === 'function' && /^https?:\/\//i.test(candidate)) {
        host = String(new win.URL(candidate).hostname || '').toLowerCase().replace(/\.+$/, '');
      }
    } catch (e) {}
    for (var i = 0; i < AD_HOST_MARKERS.length; i++) {
      var marker = AD_HOST_MARKERS[i].toLowerCase();
      if (host && (host === marker || host.slice(-(marker.length + 1)) === '.' + marker)) {
        return true;
      }
      if (lower.indexOf(marker) !== -1) return true;
    }
    if (lower.indexOf('/api/ads/redirect') !== -1) return true;
    return false;
  }

  function injectGateStyles() {
    if (doc.getElementById('mrs-ad-gate-style')) return;
    var css = [
      'html:not([data-mrs-ad-state="free"]) .ad-slot,',
      'html:not([data-mrs-ad-state="free"]) .ad-label,',
      'html:not([data-mrs-ad-state="free"]) [data-ad-slot],',
      'html:not([data-mrs-ad-state="free"]) [data-ad-link],',
      'html:not([data-mrs-ad-state="free"]) [data-zone],',
      'html:not([data-mrs-ad-state="free"]) [data-ad-zone],',
      'html:not([data-mrs-ad-state="free"]) [data-monetag],',
      'html:not([data-mrs-ad-state="free"]) [data-monetag-zone],',
      'html:not([data-mrs-ad-state="free"]) [data-interstitial],',
      'html:not([data-mrs-ad-state="free"]) [data-popunder],',
      'html:not([data-mrs-ad-state="free"]) ins[data-zone],',
      'html:not([data-mrs-ad-state="free"]) .ad-sticky-banner,',
      'html:not([data-mrs-ad-state="free"]) #mrs-sticky-mobile-ad,',
      'html:not([data-mrs-ad-state="free"]) #mrs-banner-slot,',
      'html:not([data-mrs-ad-state="free"]) #mrs-consent-banner,',
      'html:not([data-mrs-ad-state="free"]) #mrs-push-preprompt,',
      'html:not([data-mrs-ad-state="free"]) #mrs-reward-verify-modal,',
      'html:not([data-mrs-ad-state="free"]) #mrs-monetag-interstitial,',
      'html:not([data-mrs-ad-state="free"]) #mrs-popunder-script,',
      'html:not([data-mrs-ad-state="free"]) #monetag-midnight-vignette,',
      'html:not([data-mrs-ad-state="free"]) div[id*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) div[class*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) aside[id*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) aside[class*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) section[id*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) section[class*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) dialog[id*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) dialog[class*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) div[id*="vignette"],',
      'html:not([data-mrs-ad-state="free"]) div[class*="vignette"],',
      'html:not([data-mrs-ad-state="free"]) aside[id*="vignette"],',
      'html:not([data-mrs-ad-state="free"]) aside[class*="vignette"],',
      'html:not([data-mrs-ad-state="free"]) section[id*="vignette"],',
      'html:not([data-mrs-ad-state="free"]) section[class*="vignette"],',
      'html:not([data-mrs-ad-state="free"]) div[id*="interstitial"],',
      'html:not([data-mrs-ad-state="free"]) div[class*="interstitial"],',
      'html:not([data-mrs-ad-state="free"]) aside[id*="interstitial"],',
      'html:not([data-mrs-ad-state="free"]) aside[class*="interstitial"],',
      'html:not([data-mrs-ad-state="free"]) section[id*="interstitial"],',
      'html:not([data-mrs-ad-state="free"]) section[class*="interstitial"],',
      'html:not([data-mrs-ad-state="free"]) div[id*="popunder"],',
      'html:not([data-mrs-ad-state="free"]) div[class*="popunder"],',
      'html:not([data-mrs-ad-state="free"]) aside[id*="popunder"],',
      'html:not([data-mrs-ad-state="free"]) aside[class*="popunder"],',
      'html:not([data-mrs-ad-state="free"]) section[id*="popunder"],',
      'html:not([data-mrs-ad-state="free"]) section[class*="popunder"],',
      'html:not([data-mrs-ad-state="free"]) iframe[id*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) iframe[class*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) iframe[id*="vignette"],',
      'html:not([data-mrs-ad-state="free"]) iframe[id*="interstitial"],',
      'html:not([data-mrs-ad-state="free"]) iframe[id*="popunder"],',
      'html:not([data-mrs-ad-state="free"]) iframe[data-mrs-ad-frame="1"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="uplcm.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="monetag"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="5gvci.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="quge5.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="n6wxm.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="al5sm.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="whomeehe.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="acscdn.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="tzegilo.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="madurird.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="otieu.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="nap5k.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="gloaphoo.net"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="dolohen.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="rtmark.net"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="ekelza.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="onclickalgo.com"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="propu.sh"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="pushub.net"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="propellerads"],',
      'html:not([data-mrs-ad-state="free"]) iframe[src*="onclkds"],',
      'html:not([data-mrs-ad-state="free"]) .mrs-free-upsell {',
      '  display: none !important;',
      '  visibility: hidden !important;',
      '  height: 0 !important;',
      '  min-height: 0 !important;',
      '  margin: 0 !important;',
      '  padding: 0 !important;',
      '  overflow: hidden !important;',
      '  pointer-events: none !important;',
      '}',
      'html[data-mrs-ad-state="vip"] .ad-slot,',
      'html[data-mrs-ad-state="vip"] [data-zone],',
      'html[data-mrs-ad-state="vip"] [data-ad-zone],',
      'html[data-mrs-ad-state="vip"] [data-monetag],',
      'html[data-mrs-ad-state="vip"] [data-monetag-zone],',
      'html[data-mrs-ad-state="vip"] [data-interstitial],',
      'html[data-mrs-ad-state="vip"] [data-popunder],',
      'html[data-mrs-ad-state="vip"] [id*="vignette"],',
      'html[data-mrs-ad-state="vip"] [class*="vignette"],',
      'html[data-mrs-ad-state="vip"] [id*="interstitial"],',
      'html[data-mrs-ad-state="vip"] [class*="interstitial"],',
      'html[data-mrs-ad-state="vip"] [id*="popunder"],',
      'html[data-mrs-ad-state="vip"] [class*="popunder"],',
      'html[data-mrs-ad-state="vip"] [id*="monetag"],',
      'html[data-mrs-ad-state="vip"] [class*="monetag"],',
      'html[data-mrs-ad-state="pending"] .ad-slot,',
      'html[data-mrs-ad-state="pending"] [data-zone],',
      'html[data-mrs-ad-state="pending"] [data-ad-zone],',
      'html[data-mrs-ad-state="pending"] [data-monetag],',
      'html[data-mrs-ad-state="pending"] [data-monetag-zone],',
      'html[data-mrs-ad-state="pending"] [data-interstitial],',
      'html[data-mrs-ad-state="pending"] [data-popunder],',
      'html[data-mrs-ad-state="pending"] [id*="vignette"],',
      'html[data-mrs-ad-state="pending"] [class*="vignette"],',
      'html[data-mrs-ad-state="pending"] [id*="interstitial"],',
      'html[data-mrs-ad-state="pending"] [class*="interstitial"],',
      'html[data-mrs-ad-state="pending"] [id*="popunder"],',
      'html[data-mrs-ad-state="pending"] [class*="popunder"],',
      'html[data-mrs-ad-state="pending"] [id*="monetag"],',
      'html[data-mrs-ad-state="pending"] [class*="monetag"] {',
      '  display: none !important;',
      '}',
      'html[data-mrs-ad-state="free"] .ad-banner-desktop {',
      '  min-height: 90px;',
      '}',
      'html[data-mrs-ad-state="free"] .ad-banner-mobile {',
      '  min-height: 50px;',
      '}'
    ].join('\n');

    var style = doc.createElement('style');
    style.id = 'mrs-ad-gate-style';
    style.type = 'text/css';
    style.appendChild(doc.createTextNode(css));
    var target = doc.head || doc.documentElement;
    if (target) target.appendChild(style);
  }

  function getUserTier() {
    var st = win.MRS_AD_STATE || 'pending';
    if (st === 'pending') return 'pending';
    if (st === 'vip') {
      if (verifiedServerTier === 'reward') return 'reward';
      if (verifiedServerTier === 'vip') return 'vip';
      var activeEnt = callEntitlementHook('getSavedEntitlement', getSavedEntitlement, []);
      if (activeEnt && callEntitlementHook('isRewardEntitlement', isRewardEntitlementRecord, [activeEnt])) {
        return 'reward';
      }
      return 'vip';
    }
    try {
      var rawDaily = safeStorageGet(DAILY_PASS_KEY);
      if (rawDaily) {
        var parsedDaily = JSON.parse(rawDaily);
        if (parsedDaily && typeof parsedDaily === 'object' && !isDailyPassExpired(parsedDaily)) {
          var adsDone = Number(parsedDaily.adsDone || 0);
          var adsRequired = Math.max(1, Number(parsedDaily.adsRequired || 1));
          if (parsedDaily.tier === 'daily' || (parsedDaily.passToken && adsDone >= adsRequired)) {
            return 'daily';
          }
        }
      }
    } catch (e) {}
    return 'none';
  }

  function syncTierAttribute() {
    var tierVal = getUserTier();
    win.MRS_USER_TIER = tierVal;
    if (doc.documentElement) {
      doc.documentElement.setAttribute('data-mrs-tier', tierVal);
    }
    return tierVal;
  }

  function setAdState(nextState) {
    if (nextState !== 'pending' && nextState !== 'vip' && nextState !== 'free') {
      nextState = 'pending';
    }
    var prevState = win.MRS_AD_STATE;
    win.MRS_AD_STATE = nextState;
    win.__MRS_IS_VIP = nextState === 'vip';
    if (doc.documentElement) {
      doc.documentElement.setAttribute('data-mrs-ad-state', nextState);
    }
    if (nextState !== 'vip') {
      verifiedServerTier = null;
    }
    var nextTier = syncTierAttribute();
    if (nextState === 'vip') {
      purgeAdDomElements();
    }
    if (prevState !== nextState) {
      try {
        win.dispatchEvent(new CustomEvent('mrs_ads_state_change', {
          detail: { state: nextState, previousState: prevState, tier: nextTier }
        }));
      } catch (e) {}
    }
    return nextState;
  }

  function purgeAdDomElements() {
    try {
      var selectors = [
        '.ad-slot',
        '.ad-label',
        '[data-ad-slot]',
        '[data-zone]',
        '[data-ad-zone]',
        '[data-monetag]',
        '[data-monetag-zone]',
        '[data-interstitial]',
        '[data-popunder]',
        'ins[data-zone]',
        '.ad-sticky-banner',
        '#mrs-sticky-mobile-ad',
        '#mrs-consent-banner',
        '#mrs-push-preprompt',
        '#mrs-reward-verify-modal',
        '#mrs-monetag-interstitial',
        '#mrs-popunder-script',
        '#monetag-midnight-vignette',
        '#monetag-tag-script',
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
        'iframe[src*="uplcm.com"]',
        'iframe[src*="monetag"]',
        'iframe[src*="quge5.com"]',
        'iframe[src*="5gvci.com"]',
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
        'iframe[data-mrs-ad-frame="1"]',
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
        'section[class*="popunder"]',
        'a[data-ad-link]'
      ].join(',');

      var nodes = doc.querySelectorAll(selectors);
      for (var i = 0; i < nodes.length; i++) {
        if (nodes[i] && nodes[i].parentNode) {
          nodes[i].parentNode.removeChild(nodes[i]);
        }
      }
    } catch (e) {}
  }

  function clearAdFrequencyStorage() {
    try {
      if (!win.localStorage) return;
      var toRemove = [];
      for (var i = 0; i < win.localStorage.length; i++) {
        var key = win.localStorage.key(i);
        if (!key) continue;
        if (
          key.indexOf('mrs_ads_') === 0 ||
          key.indexOf('mrs_ad_') === 0 ||
          key.indexOf('mrs_iptv_ad_') === 0 ||
          key === 'mrs_last_interstitial_shown_at' ||
          key === 'mrs_interstitial_daily_hist' ||
          key === 'shahintv_last_interstitial'
        ) {
          if (key !== EXPIRED_NOTICE_KEY) {
            toRemove.push(key);
          }
        }
      }
      for (var j = 0; j < toRemove.length; j++) {
        win.localStorage.removeItem(toRemove[j]);
      }
    } catch (e) {}
  }

  function unregisterAdWorkersAndPush() {
    try {
      if (!('serviceWorker' in win.navigator) || !win.navigator.serviceWorker.getRegistrations) {
        return Promise.resolve();
      }
      return win.navigator.serviceWorker.getRegistrations().then(function (regs) {
        var tasks = [];
        for (var i = 0; i < regs.length; i++) {
          (function (reg) {
            if (!reg) return;
            try {
              if (reg.pushManager && reg.pushManager.getSubscription) {
                tasks.push(
                  reg.pushManager.getSubscription().then(function (sub) {
                    if (sub && sub.unsubscribe) {
                      return sub.unsubscribe().catch(function () {});
                    }
                  }).catch(function () {})
                );
              }
            } catch (e) {}

            var scriptUrl = '';
            try {
              scriptUrl =
                (reg.active && reg.active.scriptURL) ||
                (reg.waiting && reg.waiting.scriptURL) ||
                (reg.installing && reg.installing.scriptURL) ||
                '';
            } catch (e) {}

            var lowerUrl = scriptUrl.toLowerCase();
            var isAppShellSw =
              lowerUrl.indexOf('/sw.js') !== -1 ||
              lowerUrl.indexOf('/service-worker.js') !== -1;
            var looksLikeAdSw =
              !isAppShellSw ||
              lowerUrl.indexOf('monetag') !== -1 ||
              lowerUrl.indexOf('onesignal') !== -1 ||
              lowerUrl.indexOf('push') !== -1 ||
              lowerUrl.indexOf('5gvci') !== -1 ||
              lowerUrl.indexOf('otieu') !== -1 ||
              lowerUrl.indexOf('nap5k') !== -1 ||
              lowerUrl.indexOf('quge5') !== -1 ||
              lowerUrl.indexOf('al5sm') !== -1 ||
              lowerUrl.indexOf('n6wxm') !== -1 ||
              lowerUrl.indexOf('acscdn') !== -1 ||
              lowerUrl.indexOf('tzegilo') !== -1 ||
              lowerUrl.indexOf('madurird') !== -1 ||
              lowerUrl.indexOf('uplcm') !== -1 ||
              lowerUrl.indexOf('rtmark') !== -1 ||
              lowerUrl.indexOf('propu.sh') !== -1 ||
              lowerUrl.indexOf('pushub') !== -1 ||
              lowerUrl.indexOf('propeller') !== -1 ||
              lowerUrl.indexOf('onclkds') !== -1 ||
              lowerUrl.indexOf('sw__2__') !== -1;

            if (looksLikeAdSw) {
              tasks.push(reg.unregister().catch(function () {}));
            }
          })(regs[i]);
        }
        return Promise.all(tasks).catch(function () {});
      }).catch(function () {});
    } catch (e) {
      return Promise.resolve();
    }
  }

  function stopRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function schedulePendingRetry() {
    stopRetryTimer();
    if (!retryStartedAt) retryStartedAt = Date.now();
    if (isTimestampExpired(retryStartedAt + RETRY_MAX_MS)) {
      // Timed out retry window: stay fail-closed ('pending' => NO ads for this page view)
      return;
    }
    retryTimer = setTimeout(function () {
      debugMeta.retryCount += 1;
      verifyVipWithServer();
    }, RETRY_INTERVAL_MS);
  }

  function handleStatusFailureWithToken() {
    // Fail closed: NEVER show ads while a token exists and status check fails/times out.
    var hint = getSavedExpiryHint();
    if (hint && getRemainingTimestampSeconds(hint.ms) > 0) {
      debugMeta.usedFailClosedHint = true;
      return setAdState('vip');
    }
    setAdState('pending');
    schedulePendingRetry();
    return 'pending';
  }

  function verifyVipWithServer() {
    if (checkInFlight) return checkInFlight;

    callEntitlementHook('cleanup', cleanupExpiredOrRevokedRewardCredentials, []);
    var entitlement = callEntitlementHook('getSavedEntitlement', getSavedEntitlement, []);
    if (!entitlement || !entitlement.token) {
      stopRetryTimer();
      callEntitlementHook('clearStale', clearStaleVipCredentials, [false]);
      return Promise.resolve(setAdState('free'));
    }

    var controller = typeof win.AbortController === 'function' ? new win.AbortController() : null;
    var timeoutId = setTimeout(function () {
      if (controller) {
        try { controller.abort(); } catch (e) {}
      }
    }, STATUS_TIMEOUT_MS);

    var base = getApiBaseUrl();
    var deviceId = getDeviceIdSafe();
    var url = base + '/api/status' + (deviceId ? '?deviceId=' + encodeURIComponent(deviceId) : '');
    var headers = {
      Authorization: 'Bearer ' + entitlement.token
    };
    if (deviceId) headers['x-device-id'] = deviceId;

    checkInFlight = fetch(url, {
      method: 'GET',
      headers: headers,
      credentials: 'same-origin',
      signal: controller ? controller.signal : undefined
    })
      .then(function (res) {
        clearTimeout(timeoutId);
        debugMeta.lastStatusCode = res.status;
        debugMeta.lastStatusAt = new Date().toISOString();

        return res.json().catch(function () { return null; }).then(function (json) {
          var payload = (json && json.data) ? json.data : json;
          if (res.ok && payload && payload.active === true) {
            stopRetryTimer();
            retryStartedAt = 0;
            debugMeta.lastError = null;
            debugMeta.usedFailClosedHint = false;
            var expiresAt = payload.expiresAt || entitlement.expiresAt || null;
            if (expiresAt) {
              safeStorageSet(HINT_KEY, JSON.stringify({ expiresAt: expiresAt }));
            }
            var payloadTier = String(payload.tier || '').trim().toLowerCase();
            var payloadPlan = String(payload.plan || payload.planCode || '').trim().toLowerCase();
            if (payloadTier === 'reward' || payloadPlan === 'reward1h' || payloadPlan === 'sponsor_reward') {
              verifiedServerTier = 'reward';
            } else {
              verifiedServerTier = 'vip';
            }
            setVipCookie(true, expiresAt);
            return setAdState('vip');
          }

          // Server explicitly confirmed token is expired/invalid (401/403/404/410 or active === false)
          if (
            res.status === 401 ||
            res.status === 403 ||
            res.status === 404 ||
            res.status === 410 ||
            (payload && payload.active === false)
          ) {
            stopRetryTimer();
            retryStartedAt = 0;
            var errCode = (json && json.error && json.error.code) || (payload && payload.reason) || '';
            debugMeta.lastError = (json && json.error && json.error.message) || 'Plan expired or inactive';
            var isRewardEnt = Boolean(callEntitlementHook('isRewardEntitlement', isRewardEntitlementRecord, [entitlement]));
            callEntitlementHook('clearStale', clearStaleVipCredentials, [true, {
              revoked: errCode === 'device_revoked' || (res.status === 403 && isRewardEnt),
              reason: errCode || 'device_revoked',
            }]);
            return setAdState('free');
          }

          // 5xx or ambiguous server error: fail closed (NO ads)
          debugMeta.lastError = 'HTTP ' + res.status;
          return handleStatusFailureWithToken();
        });
      })
      .catch(function (err) {
        clearTimeout(timeoutId);
        debugMeta.lastError = (err && err.name === 'AbortError') ? 'status_timeout_3s' : ((err && err.message) || 'network_error');
        debugMeta.lastStatusAt = new Date().toISOString();
        return handleStatusFailureWithToken();
      })
      .finally(function () {
        checkInFlight = null;
      });

    return checkInFlight;
  }

  function installInteractionGuards() {
    // 1. Protect core UI controls from accidental popunder/click hijacking
    win.__MRS_UI_TOUCH_LOCKED = false;
    var unlockTimer = null;

    function lockUiTouch() {
      win.__MRS_UI_TOUCH_LOCKED = true;
      if (unlockTimer) clearTimeout(unlockTimer);
      unlockTimer = setTimeout(function () {
        win.__MRS_UI_TOUCH_LOCKED = false;
      }, 800);
    }

    function handleCoreUiInteraction(e) {
      var target = e && e.target;
      if (!target || !target.closest) return;
      if (
        target.closest(
          '[data-mrs-ad-gate="1"], [data-mrs-reward-trigger="1"], #mrs-reward-verify-modal, a[data-ad-link]'
        )
      ) {
        return;
      }
      var core = target.closest(
        'button, [data-player-control], .player-ctrl-btn, video, nav, [role="button"], [role="tab"], input, select, textarea, form, [data-channel-card], .channel-card, a:not([data-ad-link])'
      );
      if (core) lockUiTouch();
    }

    win.addEventListener('touchstart', handleCoreUiInteraction, { capture: true, passive: true });
    win.addEventListener('pointerdown', handleCoreUiInteraction, { capture: true, passive: true });
    win.addEventListener('click', handleCoreUiInteraction, { capture: true, passive: true });

    // 2. Guard window.open against dangerous schemes, ad popups when state !== 'free', or UI touch locked
    var origOpen = win.open;
    if (typeof origOpen === 'function') {
      win.open = function (url, target, features) {
        if (url && hasDangerousUrlScheme(String(url))) {
          return null;
        }
        var currentState = win.MRS_AD_STATE || 'pending';
        if (currentState !== 'free' && (!url || isAdUrl(String(url)))) {
          return null;
        }
        if (url && isAdUrl(String(url)) && win.__MRS_UI_TOUCH_LOCKED) {
          return null;
        }
        return origOpen.call(win, url, target, features);
      };
    }

    // 3. Guard dynamic DOM appends/inserts against third-party ad scripts/iframes/overlays unless state === 'free'
    function shouldBlockAdChild(child) {
      if (!child || !child.tagName) return false;
      var tag = String(child.tagName).toLowerCase();
      if (
        tag !== 'script' &&
        tag !== 'iframe' &&
        tag !== 'div' &&
        tag !== 'ins' &&
        tag !== 'aside' &&
        tag !== 'section' &&
        tag !== 'dialog' &&
        tag !== 'a'
      ) {
        return false;
      }
      var src = (child.src || (child.getAttribute && child.getAttribute('src')) || '');
      var href = (child.href || (child.getAttribute && child.getAttribute('href')) || '');
      var elId = (child.id || (child.getAttribute && child.getAttribute('id')) || '').toLowerCase();
      var elClass = (typeof child.className === 'string' ? child.className : (child.getAttribute && child.getAttribute('class')) || '').toLowerCase();
      var isGateApproved = child.getAttribute && child.getAttribute('data-mrs-ad-approved') === '1';
      var hasZoneAttr = Boolean(
        child.getAttribute &&
        (child.getAttribute('data-zone') ||
          child.getAttribute('data-ad-zone') ||
          child.getAttribute('data-monetag') ||
          child.getAttribute('data-monetag-zone') ||
          child.getAttribute('data-interstitial') ||
          child.getAttribute('data-popunder') ||
          child.getAttribute('data-ad-slot') ||
          child.getAttribute('data-ad-link'))
      );

      // Even in free mode, block unsafe schemes or inline event handlers on injected scripts/iframes/links
      if ((tag === 'script' || tag === 'iframe') && src && hasDangerousUrlScheme(String(src))) {
        return true;
      }
      if (tag === 'a' && href && hasDangerousUrlScheme(String(href)) && !(child.getAttribute && child.getAttribute('download') !== null && /^blob:/i.test(String(href).trim()))) {
        return true;
      }
      if (tag === 'script' && (isGateApproved || (child.getAttribute && child.getAttribute('data-mrs-ad-injected') === '1'))) {
        if (src && !/^https:\/\//i.test(String(src).trim())) {
          return true;
        }
        if (child.attributes) {
          for (var i = 0; i < child.attributes.length; i++) {
            var attrName = String(child.attributes[i].name || '').toLowerCase();
            if (attrName.indexOf('on') === 0 || attrName === 'srcdoc') {
              return true;
            }
          }
        }
      }

      var hasAdMarker =
        ((tag === 'script' || tag === 'iframe') && isAdUrl(src)) ||
        (tag === 'a' && isAdUrl(href)) ||
        hasZoneAttr ||
        (child.getAttribute && child.getAttribute('data-mrs-ad-injected') === '1') ||
        /(?:monetag|vignette|interstitial|popunder|ad-sticky-banner)/.test(elId) ||
        /(?:monetag|vignette|interstitial|popunder|ad-sticky-banner)/.test(elClass);

      var currentAdState = win.MRS_AD_STATE || 'pending';
      if (currentAdState !== 'free' && hasAdMarker) {
        return true;
      }
      if (currentAdState === 'vip' && (tag === 'script' || tag === 'iframe') && isAdUrl(src) && !isGateApproved) {
        return true;
      }
      return false;
    }

    if (win.Element && win.Element.prototype && win.Element.prototype.appendChild) {
      var origAppendChild = win.Element.prototype.appendChild;
      win.Element.prototype.appendChild = function (child) {
        if (shouldBlockAdChild(child)) return child;
        return origAppendChild.call(this, child);
      };
    }

    if (win.Element && win.Element.prototype && win.Element.prototype.insertBefore) {
      var origInsertBefore = win.Element.prototype.insertBefore;
      win.Element.prototype.insertBefore = function (child, refNode) {
        if (shouldBlockAdChild(child)) return child;
        return origInsertBefore.call(this, child, refNode);
      };
    }
  }

  // Initialize synchronously BEFORE DOM renders anything
  injectGateStyles();
  win.MRS_AD_STATE = 'pending';
  win.MRS_USER_TIER = 'pending';
  win.__MRS_IS_VIP = false;
  if (doc.documentElement) {
    doc.documentElement.setAttribute('data-mrs-ad-state', 'pending');
    doc.documentElement.setAttribute('data-mrs-tier', 'pending');
  }
  installInteractionGuards();

  // Public Gate API
  win.MRS_ADS = {
    state: function () {
      return win.MRS_AD_STATE || 'pending';
    },
    tier: function () {
      return syncTierAttribute();
    },
    isVip: function () {
      if (win.__MRS_IS_VIP === true || win.MRS_AD_STATE === 'vip') return true;
      try {
        if (doc && doc.documentElement && typeof doc.documentElement.getAttribute === 'function') {
          if (doc.documentElement.getAttribute('data-mrs-ad-state') === 'vip') return true;
        }
        if (doc && typeof doc.cookie === 'string' && /(?:^|;\s*)mrs_vip_active=1(?:;|$)/.test(doc.cookie)) {
          return true;
        }
      } catch (e) {}
      return false;
    },
    showGate: function (opts) {
      try {
        win.dispatchEvent(new CustomEvent('mrs_open_daily_gate', { detail: opts || {} }));
      } catch (e) {}
      return getUserTier();
    },
    showReward: function () {
      if (win.MRS_REWARD_ADS && typeof win.MRS_REWARD_ADS.watchAndUnlock === 'function') {
        return win.MRS_REWARD_ADS.watchAndUnlock();
      }
      try {
        win.dispatchEvent(new CustomEvent('mrs_open_reward_prompt', {}));
      } catch (e) {}
      return Promise.resolve(false);
    },
    refresh: function () {
      retryStartedAt = 0;
      return verifyVipWithServer();
    },
    cleanupRewardCredentials: function (opts) {
      return callEntitlementHook('cleanup', cleanupExpiredOrRevokedRewardCredentials, [opts]);
    },
    cleanupRewardSession: function (opts) {
      return callEntitlementHook('cleanupSession', cleanupRewardSession, [opts]);
    },
    enterVipMode: function (expiresAt, opts) {
      stopRetryTimer();
      retryStartedAt = 0;
      if (expiresAt) {
        safeStorageSet(HINT_KEY, JSON.stringify({ expiresAt: expiresAt }));
      }
      setVipCookie(true, expiresAt);
      callEntitlementHook('cleanupSession', cleanupRewardSession, [{
        keepJustUnlocked: Boolean(opts && opts.keepJustUnlocked),
        clearExpiredNotice: true,
        clearAdExpiredNotice: true,
        closeModal: true
      }]);
      clearAdFrequencyStorage();
      purgeAdDomElements();
      verifiedServerTier = (opts && opts.tier === 'reward') ? 'reward' : null;
      setAdState('vip');
      return unregisterAdWorkersAndPush().finally(function () {
        if ((!opts || !opts.noReload) && win.location && typeof win.location.reload === 'function') {
          try {
            win.location.reload();
          } catch (e) {}
        }
      });
    },
    debug: function () {
      var ent = callEntitlementHook('getSavedEntitlement', getSavedEntitlement, []);
      var hint = getSavedExpiryHint();
      return {
        state: win.MRS_AD_STATE || 'pending',
        tier: syncTierAttribute(),
        hasToken: Boolean(ent && ent.token),
        plan: ent ? ent.plan : null,
        hasExpiresHint: Boolean(hint),
        expiresAtHint: hint ? hint.expiresAt : null,
        lastStatusCode: debugMeta.lastStatusCode,
        lastStatusAt: debugMeta.lastStatusAt,
        lastError: debugMeta.lastError,
        retryCount: debugMeta.retryCount,
        usedFailClosedHint: debugMeta.usedFailClosedHint,
        loadedAdScripts: debugMeta.loadedAdScripts.slice()
      };
    },
    _trackLoadedScript: function (src) {
      if (src && debugMeta.loadedAdScripts.indexOf(src) === -1) {
        debugMeta.loadedAdScripts.push(src);
      }
    }
  };

  // Unified canonical Entitlement, Validation & Session Cleanup API (supports pre-load & runtime overrides)
  var defaultEntitlementApi = {
    parseTimestampMs: parseTimestampMs,
    getRemainingTimestampSeconds: getRemainingTimestampSeconds,
    evaluateSessionExpiration: evaluateSessionExpiration,
    validateSessionStatus: validateSessionStatus,
    evaluatePassExpiration: evaluatePassExpiration,
    isDailyPassExpired: isDailyPassExpired,
    isTimestampExpired: isTimestampExpired,
    isRewardEntitlement: isRewardEntitlementRecord,
    isPaidVipEntitlement: isPaidVipEntitlementRecord,
    isRewardAdFreeCode: isRewardAdFreeCode,
    isRejectedLegacyRewardCode: isRejectedLegacyRewardCode,
    validateEntitlementRecord: validateEntitlementRecord,
    validateSponsorRewardRecord: validateSponsorRewardRecord,
    validateAdFreeActivationRecord: validateAdFreeActivationRecord,
    validateRewardAd: validateRewardAd,
    getSavedEntitlement: getSavedEntitlement,
    cleanup: cleanupExpiredOrRevokedRewardCredentials,
    cleanupSession: cleanupRewardSession,
    clearStale: clearStaleVipCredentials,
    registerSessionCleanupHook: registerSessionCleanupHook
  };

  function captureEntitlementOverrides(source) {
    if (!source || typeof source !== 'object') return;
    for (var k in defaultEntitlementApi) {
      if (Object.prototype.hasOwnProperty.call(defaultEntitlementApi, k) && typeof source[k] === 'function') {
        if (source[k] !== entitlementDispatchers[k]) {
          customEntitlementOverrides[k] = source[k];
        }
      }
    }
  }

  function resolveEntitlementMethod(name, defaultFn) {
    var api = win.MRS_ENTITLEMENT;
    if (api && typeof api[name] === 'function' && api[name] !== entitlementDispatchers[name]) {
      return api[name];
    }
    if (typeof customEntitlementOverrides[name] === 'function') {
      return customEntitlementOverrides[name];
    }
    return defaultFn;
  }

  function callEntitlementHook(name, defaultFn, args) {
    var fn = resolveEntitlementMethod(name, defaultFn);
    if (typeof fn !== 'function') return undefined;
    return fn.apply(win.MRS_ENTITLEMENT || defaultEntitlementApi, args || []);
  }

  captureEntitlementOverrides(preExistingEntitlement);

  var entitlementApi = {
    defaults: defaultEntitlementApi,
    override: function (overrides) {
      captureEntitlementOverrides(overrides);
      return entitlementApi;
    },
    resetOverrides: function () {
      customEntitlementOverrides = {};
      for (var k in entitlementDispatchers) {
        if (Object.prototype.hasOwnProperty.call(entitlementDispatchers, k)) {
          entitlementApi[k] = entitlementDispatchers[k];
        }
      }
      return entitlementApi;
    }
  };

  for (var hookName in defaultEntitlementApi) {
    if (Object.prototype.hasOwnProperty.call(defaultEntitlementApi, hookName)) {
      (function (name, defFn) {
        entitlementDispatchers[name] = function () {
          var fn = typeof customEntitlementOverrides[name] === 'function' ? customEntitlementOverrides[name] : defFn;
          return fn.apply(entitlementApi, arguments);
        };
        entitlementApi[name] = entitlementDispatchers[name];
      })(hookName, defaultEntitlementApi[hookName]);
    }
  }

  win.MRS_ENTITLEMENT = entitlementApi;

  function handleLifecycleVisibilityOrFocus() {
    var cleaned = Number(callEntitlementHook('cleanup', cleanupExpiredOrRevokedRewardCredentials, []) || 0);
    if (cleaned > 0) {
      verifyVipWithServer();
    }
  }

  if (typeof win.addEventListener === 'function') {
    win.addEventListener('mrs_reward_revoked', function () {
      callEntitlementHook('cleanup', cleanupExpiredOrRevokedRewardCredentials, []);
      var currentEnt = callEntitlementHook('getSavedEntitlement', getSavedEntitlement, []);
      if (!currentEnt || !currentEnt.token) {
        setVipCookie(false);
        setAdState('free');
      }
    });
    win.addEventListener('mrs_daily_pass_updated', function () {
      syncTierAttribute();
    });
    win.addEventListener('storage', function (ev) {
      if (!ev || !ev.key || ev.key === REVOKED_KEY || ev.key === ENTITLE_KEY || ev.key === SPONSOR_REWARD_KEY || ev.key === ADFREE_KEY || ev.key === DAILY_PASS_KEY) {
        callEntitlementHook('cleanup', cleanupExpiredOrRevokedRewardCredentials, []);
        syncTierAttribute();
      }
    });
    win.addEventListener('focus', handleLifecycleVisibilityOrFocus);
    win.addEventListener('pageshow', handleLifecycleVisibilityOrFocus);
  }
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', function () {
      if (!doc.visibilityState || doc.visibilityState === 'visible') {
        handleLifecycleVisibilityOrFocus();
      }
    });
  }

  // Step 2C decision immediately: clean expired/revoked reward credentials, then check VIP status
  callEntitlementHook('cleanup', cleanupExpiredOrRevokedRewardCredentials, []);
  var initialEntitlement = callEntitlementHook('getSavedEntitlement', getSavedEntitlement, []);
  if (!initialEntitlement || !initialEntitlement.token) {
    setVipCookie(false);
    setAdState('free');
  } else {
    verifyVipWithServer();
  }
})(window, document);
