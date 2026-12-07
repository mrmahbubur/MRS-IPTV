/**
 * M R S IPTV - Official Rewarded Ad Flow (rewardAds.js)
 * Coordinates "Watch a short ad to unlock 1 hour of VIP (free)".
 * Server controls nonces, minWatchMs, cooldowns, caps, and HMAC reward1h tokens.
 */
(function (win, doc) {
  'use strict';

  var ENTITLE_KEY = 'mrs_vip_entitlement';
  var HINT_KEY = 'mrs_vip_ads_hint';
  var JUST_UNLOCKED_KEY = 'mrs_reward_just_unlocked';
  var COOLDOWN_UNTIL_KEY = 'mrs_reward_cooldown_until';
  var EXPIRED_NOTICE_PENDING_KEY = 'mrs_reward_expired_notice_pending';
  var EXPIRED_NOTICE_KEY = 'mrs_ads_expired_notice';
  var REVOKED_KEY = 'mrs_reward_revoked';
  var SPONSOR_REWARD_KEY = 'mrs_sponsor_reward_state';
  var DAILY_PASS_KEY = 'mrs_daily_pass';
  var ADFREE_KEY = 'shahintv_adfree_activation';
  var DEVICE_KEY_PRIMARY = 'mrs_device_id';
  var DEVICE_KEY_LEGACY = 'shahintv_device_id';
  var VERIFY_MODAL_ID = 'mrs-reward-verify-modal';

  var expiryTimer = null;
  var sweepTimer = null;
  var activeWatchPromise = null;

  function lsGet(k) {
    try { return win.localStorage ? win.localStorage.getItem(k) : null; } catch (e) { return null; }
  }
  function lsSet(k, v) {
    try { if (win.localStorage) win.localStorage.setItem(k, v); } catch (e) {}
  }
  function lsRemove(k) {
    try { if (win.localStorage) win.localStorage.removeItem(k); } catch (e) {}
  }

  function getApiBase() {
    var cfg = win.MRS_ADS_CONFIG || {};
    return (cfg.apiBaseUrl || '').replace(/\/+$/, '');
  }

  var FORBIDDEN_FN_SEGMENTS = {
    '__proto__': 1, '__defineGetter__': 1, '__defineSetter__': 1, '__lookupGetter__': 1,
    '__lookupSetter__': 1, '__dirname': 1, '__filename': 1,
    'prototype': 1, 'constructor': 1, 'toString': 1, 'valueOf': 1,
    'hasOwnProperty': 1, 'isPrototypeOf': 1, 'propertyIsEnumerable': 1, 'toLocaleString': 1,
    'eval': 1, 'Function': 1, 'AsyncFunction': 1, 'GeneratorFunction': 1, 'AsyncGeneratorFunction': 1,
    'Object': 1, 'Array': 1, 'Proxy': 1, 'Reflect': 1, 'Symbol': 1, 'BigInt': 1,
    'String': 1, 'Number': 1, 'Boolean': 1, 'Promise': 1, 'RegExp': 1, 'Error': 1, 'JSON': 1,
    'WeakRef': 1, 'FinalizationRegistry': 1,
    'setTimeout': 1, 'setInterval': 1, 'setImmediate': 1, 'clearTimeout': 1, 'clearInterval': 1, 'clearImmediate': 1,
    'requestAnimationFrame': 1, 'cancelAnimationFrame': 1, 'requestIdleCallback': 1, 'cancelIdleCallback': 1, 'queueMicrotask': 1,
    'execScript': 1, 'alert': 1, 'confirm': 1, 'prompt': 1, 'print': 1, 'focus': 1, 'blur': 1, 'find': 1, 'stop': 1,
    'fetch': 1, 'XMLHttpRequest': 1, 'sendBeacon': 1, 'EventSource': 1, 'RTCPeerConnection': 1, 'WebTransport': 1,
    'Request': 1, 'Response': 1, 'Headers': 1, 'URL': 1, 'URLSearchParams': 1,
    'Blob': 1, 'File': 1, 'FileReader': 1, 'FormData': 1, 'atob': 1, 'btoa': 1,
    'open': 1, 'close': 1, 'opener': 1, 'frameElement': 1,
    'location': 1, 'assign': 1, 'replace': 1, 'reload': 1, 'href': 1, 'origin': 1,
    'document': 1, 'documentElement': 1, 'body': 1, 'head': 1, 'scripts': 1, 'styleSheets': 1,
    'domain': 1, 'referrer': 1, 'cookie': 1, 'cookieStore': 1, 'caches': 1,
    'createElement': 1, 'createRange': 1, 'createContextualFragment': 1,
    'innerHTML': 1, 'outerHTML': 1, 'insertAdjacentHTML': 1, 'write': 1, 'writeln': 1, 'append': 1, 'appendChild': 1,
    'src': 1, 'srcdoc': 1, 'addEventListener': 1, 'removeEventListener': 1, 'dispatchEvent': 1,
    'window': 1, 'self': 1, 'top': 1, 'parent': 1, 'frames': 1, 'globalThis': 1, 'global': 1,
    'navigator': 1, 'serviceWorker': 1, 'ServiceWorker': 1, 'Notification': 1, 'Permissions': 1,
    'clipboard': 1, 'Clipboard': 1, 'geolocation': 1, 'credentials': 1,
    'localStorage': 1, 'sessionStorage': 1, 'indexedDB': 1, 'history': 1, 'pushState': 1, 'replaceState': 1,
    'crypto': 1, 'postMessage': 1, 'importScripts': 1,
    'WebSocket': 1, 'Worker': 1, 'SharedWorker': 1, 'BroadcastChannel': 1, 'MessageChannel': 1, 'MessagePort': 1,
    'defineProperty': 1, 'defineProperties': 1, 'getOwnPropertyDescriptor': 1, 'getPrototypeOf': 1, 'setPrototypeOf': 1,
    'freeze': 1, 'seal': 1, 'parse': 1, 'stringify': 1, 'Buffer': 1, 'process': 1, 'require': 1, 'module': 1, 'exports': 1,
    'caller': 1, 'callee': 1, 'arguments': 1, 'apply': 1, 'call': 1, 'bind': 1, 'name': 1, 'length': 1,
    'escape': 1, 'unescape': 1, 'encodeURI': 1, 'encodeURIComponent': 1, 'decodeURI': 1, 'decodeURIComponent': 1,
    'isFinite': 1, 'isNaN': 1, 'parseFloat': 1, 'parseInt': 1, 'structuredClone': 1, 'reportError': 1,
    'fetchLater': 1, 'openDatabase': 1, 'getComputedStyle': 1, 'matchMedia': 1, 'getSelection': 1,
    'scrollTo': 1, 'scrollBy': 1, 'moveTo': 1, 'resizeTo': 1, 'trustedTypes': 1, 'customElements': 1,
    'performance': 1, 'Intl': 1, 'WebAssembly': 1, 'Atomics': 1, 'SharedArrayBuffer': 1, 'ArrayBuffer': 1,
    'DataView': 1, 'WeakMap': 1, 'WeakSet': 1, 'Map': 1, 'Set': 1, 'Date': 1, 'Math': 1,
    'ShadowRoot': 1, 'MutationObserver': 1, 'ResizeObserver': 1, 'IntersectionObserver': 1, 'PerformanceObserver': 1,
    'DOMParser': 1, 'XMLSerializer': 1, 'Range': 1, 'Selection': 1, 'subtle': 1, 'inspect': 1
  };
  var FORBIDDEN_FN_LOWER = {};
  (function () {
    var k;
    for (k in FORBIDDEN_FN_SEGMENTS) {
      if (Object.prototype.hasOwnProperty.call(FORBIDDEN_FN_SEGMENTS, k)) {
        FORBIDDEN_FN_LOWER[k.toLowerCase()] = 1;
      }
    }
    var kw = [
      'this', 'super', 'class', 'import', 'export', 'await', 'async', 'delete', 'typeof', 'void',
      'new', 'in', 'instanceof', 'return', 'throw', 'try', 'catch', 'finally', 'with', 'yield',
      'let', 'const', 'var', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break',
      'continue', 'default', 'debugger', 'enum', 'extends', 'implements', 'interface', 'package',
      'private', 'protected', 'public', 'static', 'null', 'undefined', 'true', 'false'
    ];
    for (var j = 0; j < kw.length; j++) {
      FORBIDDEN_FN_LOWER[kw[j]] = 1;
    }
  })();
  var FN_SEGMENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,31}$/;

  function generateCryptoId() {
    var generated = '';
    var c = win.crypto || win.msCrypto;
    try {
      if (c && typeof c.getRandomValues === 'function') {
        var bytes = new Uint8Array(24);
        c.getRandomValues(bytes);
        for (var i = 0; i < bytes.length; i++) {
          generated += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
        }
        return generated;
      }
      if (c && typeof c.randomUUID === 'function') {
        return c.randomUUID().replace(/-/g, '');
      }
    } catch (e) {}
    // Fallback only if Web Crypto is completely unavailable in an ancient runtime
    var timeHex = Date.now().toString(16);
    var perfHex = (win.performance && typeof win.performance.now === 'function')
      ? Math.floor(win.performance.now() * 1000).toString(16)
      : '0';
    var pool = timeHex + '_' + perfHex + '_';
    while (pool.length < 32) {
      pool += Math.floor(Math.random() * 0xffffffff).toString(16);
    }
    return 'dev_' + pool.slice(0, 32);
  }

  function getDeviceId() {
    var existing = lsGet(DEVICE_KEY_PRIMARY);
    if (existing && /^[A-Za-z0-9_-]{16,128}$/.test(existing)) return existing;
    var legacy = lsGet(DEVICE_KEY_LEGACY);
    if (legacy && /^[A-Za-z0-9_-]{16,128}$/.test(legacy)) {
      lsSet(DEVICE_KEY_PRIMARY, legacy);
      return legacy;
    }
    var generated = generateCryptoId();
    lsSet(DEVICE_KEY_PRIMARY, generated);
    return generated;
  }

  function parseTimestampMs(tsOrIso) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.parseTimestampMs === 'function') {
      return win.MRS_ENTITLEMENT.parseTimestampMs(tsOrIso);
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
      var parsed = /^\d{10,16}$/.test(trimmed)
        ? parseInt(trimmed, 10)
        : Date.parse(trimmed);
      return !isNaN(parsed) && Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
  }

  function evaluateSessionExpiration(createdAt, options) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.evaluateSessionExpiration === 'function') {
      return win.MRS_ENTITLEMENT.evaluateSessionExpiration(createdAt, options);
    }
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
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.getRemainingTimestampSeconds === 'function') {
      return win.MRS_ENTITLEMENT.getRemainingTimestampSeconds(tsOrIso, nowMs);
    }
    var targetMs = parseTimestampMs(tsOrIso);
    if (isNaN(targetMs) || !Number.isFinite(targetMs)) return 0;
    var refNow = typeof nowMs === 'number' && !isNaN(nowMs) && Number.isFinite(nowMs) ? nowMs : Date.now();
    var diffMs = targetMs - refNow;
    if (diffMs <= 0) return 0;
    return Math.max(0, Math.floor(diffMs / 1000));
  }

  function isTimestampExpired(tsOrIso, nowMs) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.isTimestampExpired === 'function') {
      return win.MRS_ENTITLEMENT.isTimestampExpired(tsOrIso, nowMs);
    }
    var parsed = parseTimestampMs(tsOrIso);
    if (isNaN(parsed) || !Number.isFinite(parsed)) return false;
    var refNow = typeof nowMs === 'number' && !isNaN(nowMs) ? nowMs : Date.now();
    return parsed <= refNow;
  }

  function validateSessionStatus(session, options) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.validateSessionStatus === 'function') {
      return win.MRS_ENTITLEMENT.validateSessionStatus(session, options);
    }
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
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.evaluatePassExpiration === 'function') {
      return win.MRS_ENTITLEMENT.evaluatePassExpiration(record, options);
    }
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
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.isDailyPassExpired === 'function') {
      return win.MRS_ENTITLEMENT.isDailyPassExpired(pass, nowMs, options);
    }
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
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.isRejectedLegacyRewardCode === 'function') {
      return win.MRS_ENTITLEMENT.isRejectedLegacyRewardCode(code);
    }
    return String(code || '').trim().toUpperCase() === 'SPONSOR_REWARD_VIP';
  }

  function isRewardAdFreeCode(code) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.isRewardAdFreeCode === 'function') {
      return win.MRS_ENTITLEMENT.isRewardAdFreeCode(code);
    }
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

  function isRewardEntitlement(ent) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.isRewardEntitlement === 'function') {
      return win.MRS_ENTITLEMENT.isRewardEntitlement(ent);
    }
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
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.validateEntitlementRecord === 'function') {
      return win.MRS_ENTITLEMENT.validateEntitlementRecord(ent, opts);
    }
    var options = opts || {};
    var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
    if (!ent || typeof ent !== 'object' || Array.isArray(ent)) {
      return { valid: false, reason: 'malformed', isReward: false, isPaidVip: false, expiresAt: null };
    }
    var isReward = Boolean(isRewardEntitlement(ent));
    if (isRejectedLegacyRewardCode(ent.code)) {
      return { valid: false, reason: 'legacy_rejected', isReward: true, isPaidVip: false, expiresAt: null };
    }
    var passEval = evaluatePassExpiration(ent, { nowMs: nowMs, expiryFields: ['expiresAt'] });
    var expVal = (passEval && passEval.expiresAtRaw) || null;
    if (passEval && passEval.revoked) {
      return { valid: false, reason: 'revoked', isReward: isReward, isPaidVip: false, expiresAt: expVal };
    }
    if (passEval && passEval.status === 'expired') {
      return { valid: false, reason: 'expired', isReward: isReward, isPaidVip: false, expiresAt: expVal };
    }
    var isDeviceRevoked = typeof options.deviceRevoked === 'boolean'
      ? options.deviceRevoked
      : (lsGet(REVOKED_KEY) === '1');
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
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.validateSponsorRewardRecord === 'function') {
      return win.MRS_ENTITLEMENT.validateSponsorRewardRecord(sr, opts);
    }
    var options = opts || {};
    var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
    if (!sr || typeof sr !== 'object' || Array.isArray(sr)) {
      return { valid: false, pending: false, reason: 'malformed', expiresAt: null };
    }
    if (isRejectedLegacyRewardCode(sr.code)) {
      return { valid: false, pending: false, reason: 'legacy_rejected', expiresAt: null };
    }
    var passEval = evaluatePassExpiration(sr, { nowMs: nowMs, expiryFields: ['expiresAt', 'expiryDate'] });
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
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.validateAdFreeActivationRecord === 'function') {
      return win.MRS_ENTITLEMENT.validateAdFreeActivationRecord(af, opts);
    }
    var options = opts || {};
    var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
    if (!af || typeof af !== 'object' || Array.isArray(af)) {
      return { valid: false, isRewardCode: false, reason: 'malformed', expiresAt: null };
    }
    var afCode = String(af.code || '').trim().toUpperCase();
    var isRewardCode = Boolean(isRewardAdFreeCode(afCode));
    if (isRejectedLegacyRewardCode(afCode)) {
      return { valid: false, isRewardCode: true, reason: 'legacy_rejected', expiresAt: null };
    }
    var passEval = evaluatePassExpiration(af, { nowMs: nowMs, expiryFields: ['expiryDate', 'expiresAt'] });
    var expRaw = (passEval && passEval.expiresAtRaw) || null;
    if (passEval && passEval.revoked) {
      return { valid: false, isRewardCode: isRewardCode, reason: 'revoked', expiresAt: expRaw };
    }
    if (passEval && passEval.status === 'expired') {
      return { valid: false, isRewardCode: isRewardCode, reason: 'expired', expiresAt: expRaw };
    }
    var isDeviceRevoked = typeof options.deviceRevoked === 'boolean'
      ? options.deviceRevoked
      : (lsGet(REVOKED_KEY) === '1');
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

  function validateRewardAd(payload, opts) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.validateRewardAd === 'function') {
      return win.MRS_ENTITLEMENT.validateRewardAd(payload, opts);
    }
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
      if (!sanitizeZoneIdStr(payload.zoneId)) {
        return { valid: false, reason: 'invalid_zone_id', normalizedUrl: null };
      }
    }
    var normalizedUrl = null;
    if (payload.rewardUrl !== undefined && payload.rewardUrl !== null && payload.rewardUrl !== '') {
      normalizedUrl = normalizeSafeMonetagRewardUrl(payload.rewardUrl);
      if (!normalizedUrl) {
        return { valid: false, reason: 'unsafe_reward_url', normalizedUrl: null };
      }
    } else if (options.requireUrl) {
      return { valid: false, reason: 'missing_reward_url', normalizedUrl: null };
    }
    return { valid: true, reason: null, normalizedUrl: normalizedUrl };
  }

  function clearExpiryTimer() {
    if (expiryTimer) {
      try { clearTimeout(expiryTimer); } catch (e) {}
      expiryTimer = null;
    }
  }

  function cleanupRewardSession(opts) {
    clearExpiryTimer();
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.cleanupSession === 'function') {
      return win.MRS_ENTITLEMENT.cleanupSession(opts);
    }
    var options = opts || {};
    var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
    var clearedKeys = [];
    var isRevoked = lsGet(REVOKED_KEY) === '1';

    if (!options.keepJustUnlocked && lsGet(JUST_UNLOCKED_KEY) !== null) {
      lsRemove(JUST_UNLOCKED_KEY);
      clearedKeys.push(JUST_UNLOCKED_KEY);
    }
    if ((options.clearExpiredNotice || isRevoked) && lsGet(EXPIRED_NOTICE_PENDING_KEY) !== null) {
      lsRemove(EXPIRED_NOTICE_PENDING_KEY);
      clearedKeys.push(EXPIRED_NOTICE_PENDING_KEY);
    }
    if (options.clearAdExpiredNotice && lsGet(EXPIRED_NOTICE_KEY) !== null) {
      lsRemove(EXPIRED_NOTICE_KEY);
      clearedKeys.push(EXPIRED_NOTICE_KEY);
    }
    var cooldownRaw = lsGet(COOLDOWN_UNTIL_KEY);
    if (cooldownRaw !== null) {
      var cdMs = parseTimestampMs(cooldownRaw);
      if (options.clearCooldown || isNaN(cdMs) || isTimestampExpired(cdMs, nowMs)) {
        lsRemove(COOLDOWN_UNTIL_KEY);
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
    return {
      cleanedCount: clearedKeys.length,
      clearedKeys: clearedKeys
    };
  }

  function getSavedEntitlement() {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.getSavedEntitlement === 'function') {
      return win.MRS_ENTITLEMENT.getSavedEntitlement();
    }
    var raw = lsGet(ENTITLE_KEY);
    if (!raw) return null;
    try {
      var parsed = JSON.parse(raw);
      var check = validateEntitlementRecord(parsed, { allowMissingToken: false });
      return check && check.valid ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  function isPaidVipEntitlement(ent) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.isPaidVipEntitlement === 'function') {
      return win.MRS_ENTITLEMENT.isPaidVipEntitlement(ent);
    }
    var check = validateEntitlementRecord(ent, { allowMissingToken: false });
    return Boolean(check && check.valid && check.isPaidVip);
  }

  function purgeRewardAdFreeRecord(opts) {
    var options = opts || {};
    var adFreeRaw = lsGet(ADFREE_KEY);
    if (!adFreeRaw) return false;
    if (options.removeAll) {
      lsRemove(ADFREE_KEY);
      return true;
    }
    try {
      var parsedAf = JSON.parse(adFreeRaw);
      if (options.rewardOnly) {
        var afCode = String((parsedAf && parsedAf.code) || '').trim().toUpperCase();
        if (!parsedAf || isRewardAdFreeCode(afCode)) {
          lsRemove(ADFREE_KEY);
          return true;
        }
        return false;
      }
      var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
      var afCheck = validateAdFreeActivationRecord(parsedAf, {
        nowMs: nowMs,
        deviceRevoked: Boolean(options.deviceRevoked)
      });
      if (!afCheck || (!afCheck.valid && (afCheck.isRewardCode || afCheck.reason === 'legacy_rejected' || afCheck.reason === 'malformed'))) {
        lsRemove(ADFREE_KEY);
        return true;
      }
      return false;
    } catch (e) {
      lsRemove(ADFREE_KEY);
      return true;
    }
  }

  function clearRevokedRewardCredentials() {
    clearExpiryTimer();
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.clearStale === 'function') {
      win.MRS_ENTITLEMENT.clearStale(false, { preservePaidVip: true, revoked: true });
      return;
    }
    var ent = null;
    try {
      var rawEnt = lsGet(ENTITLE_KEY);
      if (rawEnt) ent = JSON.parse(rawEnt);
    } catch (e) {}
    var hasPaidVip = isPaidVipEntitlement(ent);
    if (!hasPaidVip) {
      lsRemove(ENTITLE_KEY);
      lsRemove(HINT_KEY);
      lsRemove(DAILY_PASS_KEY);
    }
    cleanupRewardSession({ clearExpiredNotice: true, closeModal: true });
    lsRemove(SPONSOR_REWARD_KEY);
    purgeRewardAdFreeRecord({
      removeAll: !hasPaidVip,
      rewardOnly: hasPaidVip
    });
    if (!hasPaidVip) {
      try {
        if (doc && typeof doc.cookie === 'string') {
          doc.cookie = 'mrs_vip_active=; max-age=0; path=/; SameSite=Lax';
        }
      } catch (e) {}
      if (win.__MRS_IS_VIP === true) {
        win.__MRS_IS_VIP = false;
      }
    }
  }

  function cleanupExpiredOrRevokedRewardCredentials(opts) {
    if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.cleanup === 'function') {
      return win.MRS_ENTITLEMENT.cleanup(opts);
    }
    var options = opts || {};
    var nowMs = typeof options.nowMs === 'number' && !isNaN(options.nowMs) ? options.nowMs : Date.now();
    var isDeviceRevoked = lsGet(REVOKED_KEY) === '1';
    var cleaned = 0;

    if (isDeviceRevoked) {
      clearRevokedRewardCredentials();
      return 1;
    }

    var rawEnt = lsGet(ENTITLE_KEY);
    if (rawEnt) {
      try {
        var ent = JSON.parse(rawEnt);
        if (!ent || typeof ent !== 'object') {
          lsRemove(ENTITLE_KEY);
          cleaned += 1;
        } else if (isRewardEntitlement(ent)) {
          var entCheck = validateEntitlementRecord(ent, { nowMs: nowMs, allowMissingToken: true, deviceRevoked: false });
          if (!entCheck.valid) {
            lsRemove(ENTITLE_KEY);
            lsRemove(HINT_KEY);
            lsRemove(JUST_UNLOCKED_KEY);
            clearExpiryTimer();
            try {
              if (doc && typeof doc.cookie === 'string') {
                doc.cookie = 'mrs_vip_active=; max-age=0; path=/; SameSite=Lax';
              }
            } catch (e) {}
            if (win.__MRS_IS_VIP === true && win.MRS_AD_STATE !== 'vip') {
              win.__MRS_IS_VIP = false;
            }
            cleaned += 1;
          }
        }
      } catch (e) {
        lsRemove(ENTITLE_KEY);
        cleaned += 1;
      }
    }

    var hintRaw = lsGet(HINT_KEY);
    if (hintRaw && !lsGet(ENTITLE_KEY)) {
      try {
        var parsedHint = JSON.parse(hintRaw);
        var hintEval = evaluatePassExpiration(parsedHint, {
          nowMs: nowMs,
          expiryFields: ['expiresAt'],
          requireExpiry: true
        });
        if (!hintEval || !hintEval.valid) {
          lsRemove(HINT_KEY);
          cleaned += 1;
        }
      } catch (e) {
        lsRemove(HINT_KEY);
        cleaned += 1;
      }
    }

    if (purgeRewardAdFreeRecord({ nowMs: nowMs, deviceRevoked: isDeviceRevoked })) {
      cleaned += 1;
    }

    var sponsorRaw = lsGet(SPONSOR_REWARD_KEY);
    if (sponsorRaw) {
      try {
        var parsedSr = JSON.parse(sponsorRaw);
        var srCheck = validateSponsorRewardRecord(parsedSr, { nowMs: nowMs });
        if (!srCheck.valid) {
          lsRemove(SPONSOR_REWARD_KEY);
          cleaned += 1;
        }
      } catch (e) {
        lsRemove(SPONSOR_REWARD_KEY);
        cleaned += 1;
      }
    }

    var dailyRaw = lsGet(DAILY_PASS_KEY);
    if (dailyRaw) {
      try {
        var parsedDaily = JSON.parse(dailyRaw);
        if (!parsedDaily || isDailyPassExpired(parsedDaily, nowMs)) {
          lsRemove(DAILY_PASS_KEY);
          cleaned += 1;
        }
      } catch (e) {
        lsRemove(DAILY_PASS_KEY);
        cleaned += 1;
      }
    }

    var sessionSweep = cleanupRewardSession({
      nowMs: nowMs,
      keepJustUnlocked: Boolean(lsGet(ENTITLE_KEY)),
      clearExpiredNotice: Boolean(isPaidVipEntitlement(getSavedEntitlement())),
      closeModal: false
    });
    if (sessionSweep && typeof sessionSweep.cleanedCount === 'number') {
      cleaned += sessionSweep.cleanedCount;
    }
    return cleaned;
  }

  function isValidShowFnName(fnName) {
    if (typeof fnName !== 'string') return false;
    var trimmed = fnName.trim();
    if (!trimmed || trimmed.length > 64) return false;
    var parts = trimmed.split('.');
    if (parts.length < 1 || parts.length > 4) return false;
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!FN_SEGMENT_RE.test(seg)) return false;
      if (/^[_$]+$/.test(seg)) return false;
      if (/^__.*__$/.test(seg)) return false;
      if (Object.prototype.hasOwnProperty.call(FORBIDDEN_FN_SEGMENTS, seg)) return false;
      if (Object.prototype.hasOwnProperty.call(FORBIDDEN_FN_LOWER, seg.toLowerCase())) return false;
    }
    return true;
  }

  function resolveGlobalShowFn(fnName) {
    if (!isValidShowFnName(fnName)) return null;
    var parts = fnName.trim().split('.');
    var parent = null;
    var cur = win;
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!cur || (typeof cur !== 'object' && typeof cur !== 'function')) return null;
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return null;
      var desc = Object.getOwnPropertyDescriptor(cur, seg);
      if (!desc || !Object.prototype.hasOwnProperty.call(desc, 'value') || typeof desc.get === 'function' || typeof desc.set === 'function') {
        return null;
      }
      parent = cur;
      cur = desc.value;
      if (
        cur === win ||
        cur === doc ||
        (win.Node && cur instanceof win.Node) ||
        (win.Location && cur instanceof win.Location) ||
        (win.History && cur instanceof win.History) ||
        (win.Storage && cur instanceof win.Storage) ||
        (win.Navigator && cur instanceof win.Navigator)
      ) {
        return null;
      }
    }
    if (typeof cur !== 'function') return null;
    try {
      var fnSrc = Function.prototype.toString.call(cur);
      if (fnSrc.indexOf('[native code]') !== -1) return null;
    } catch (e) {
      return null;
    }
    return parent && parent !== win ? cur.bind(parent) : cur;
  }

  function isVipOrLockedState() {
    if (win.MRS_ADS && typeof win.MRS_ADS.isVip === 'function' && win.MRS_ADS.isVip()) return true;
    var gateState = (win.MRS_ADS && win.MRS_ADS.state && win.MRS_ADS.state()) || win.MRS_AD_STATE || 'pending';
    if (gateState !== 'free') return true;
    try {
      if (doc && doc.documentElement && typeof doc.documentElement.getAttribute === 'function') {
        var domAttrState = doc.documentElement.getAttribute('data-mrs-ad-state');
        if (domAttrState && domAttrState !== 'free') return true;
      }
    } catch (e) {}
    if (win.__MRS_IS_VIP === true) return true;
    try {
      if (doc && typeof doc.cookie === 'string' && /(?:^|;\s*)mrs_vip_active=1(?:;|$)/.test(doc.cookie)) {
        return true;
      }
    } catch (e) {}
    var rawEnt = lsGet(ENTITLE_KEY);
    if (rawEnt) {
      try {
        var ent = JSON.parse(rawEnt);
        var entCheck = validateEntitlementRecord(ent, { allowMissingToken: false });
        if (entCheck && entCheck.valid) {
          return true;
        }
        if (
          entCheck &&
          entCheck.reason === 'expired' &&
          ent &&
          ent.active !== false &&
          ent.revoked !== true &&
          typeof ent.token === 'string' &&
          ent.token.trim().length > 0
        ) {
          var hintRaw = lsGet(HINT_KEY);
          if (hintRaw) {
            try {
              var hintParsed = JSON.parse(hintRaw);
              var hintEval2 = evaluatePassExpiration(hintParsed, {
                expiryFields: ['expiresAt'],
                requireExpiry: true
              });
              if (hintEval2 && hintEval2.valid) return true;
            } catch (e) {}
          }
        }
      } catch (e) {}
    }
    var sponsorRaw = lsGet(SPONSOR_REWARD_KEY);
    if (sponsorRaw && lsGet(REVOKED_KEY) !== '1') {
      try {
        var parsedSr = JSON.parse(sponsorRaw);
        var srCheck = validateSponsorRewardRecord(parsedSr, { requireActiveFlag: true });
        if (srCheck && srCheck.valid) {
          return true;
        }
      } catch (e) {}
    }
    var adFreeRaw = lsGet(ADFREE_KEY);
    if (adFreeRaw) {
      try {
        var parsedAdFree = JSON.parse(adFreeRaw);
        var storedDev = lsGet(DEVICE_KEY_PRIMARY) || lsGet(DEVICE_KEY_LEGACY);
        var afCheck = validateAdFreeActivationRecord(parsedAdFree, {
          deviceId: storedDev,
          requireActiveState: true
        });
        if (afCheck && afCheck.valid) {
          return true;
        }
      } catch (e) {}
    }
    return false;
  }

  function hasOwn(obj, key) {
    return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key);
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

  function isSafeMonetagRewardUrl(rawUrl) {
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
        var u = new win.URL(trimmed);
        if (u.protocol !== 'https:' || u.username || u.password || u.port || u.hash) return false;
        if (!isApprovedMonetagHost(u.hostname)) return false;
        if (!u.pathname || u.pathname === '/' || hasUnsafePathSegments(u.pathname)) return false;
        if (u.search && !/^\?[A-Za-z0-9._~=&-]{1,128}$/.test(u.search)) return false;
        return true;
      } catch (e) {
        return false;
      }
    }
    return true;
  }

  function normalizeSafeMonetagRewardUrl(rawUrl) {
    if (!isSafeMonetagRewardUrl(rawUrl)) return null;
    var safeTrimmed = String(rawUrl).trim();
    if (typeof win.URL === 'function') {
      try {
        return new win.URL(safeTrimmed).href;
      } catch (e) {}
    }
    return safeTrimmed;
  }

  function sanitizeZoneIdStr(rawZoneId) {
    if (typeof rawZoneId !== 'string') return null;
    var trimmed = rawZoneId.trim();
    return /^[A-Za-z0-9_-]{1,32}$/.test(trimmed) ? trimmed : null;
  }

  function findZoneUrlById(zoneId, zones) {
    var cleanId = sanitizeZoneIdStr(zoneId);
    if (!cleanId || !Array.isArray(zones)) return null;
    for (var i = 0; i < zones.length; i++) {
      var z = zones[i];
      if (z && sanitizeZoneIdStr(z.zoneId) === cleanId) {
        var normalized = normalizeSafeMonetagRewardUrl(z.url);
        if (normalized) return normalized;
      }
    }
    return null;
  }

  function resolveMonetagZoneUrlFromPools(zoneId, serverZones, staticZones) {
    var cleanId = sanitizeZoneIdStr(zoneId);
    if (!cleanId) return null;
    return (
      findZoneUrlById(cleanId, serverZones) ||
      findZoneUrlById(cleanId, staticZones) ||
      ('https://uplcm.com/4/' + cleanId)
    );
  }

  function resolveRewardZoneUrl(sessionRewardUrl) {
    var serverCfg = win.__MRS_ADS_SERVER_CONFIG || {};
    var staticCfg = win.MRS_ADS_CONFIG || {};
    var monetagStatic = staticCfg.monetag || {};
    var monetagServer = serverCfg.monetag || {};
    var staticRewarded = monetagStatic.rewarded || {};

    var hasServerUrl = hasOwn(monetagServer, 'rewardedUrl');
    var hasServerZoneId = hasOwn(monetagServer, 'rewardedZoneId');

    var staticZoneId = sanitizeZoneIdStr(staticRewarded.zoneId);
    var effectiveZoneId = hasServerZoneId
      ? sanitizeZoneIdStr(monetagServer.rewardedZoneId)
      : staticZoneId;

    var serverChangedZoneOnly =
      !hasServerUrl &&
      hasServerZoneId &&
      Boolean(effectiveZoneId) &&
      effectiveZoneId !== staticZoneId;

    var effectiveUrl = hasServerUrl
      ? normalizeSafeMonetagRewardUrl(monetagServer.rewardedUrl)
      : serverChangedZoneOnly
        ? null
        : (normalizeSafeMonetagRewardUrl(staticRewarded.url) || normalizeSafeMonetagRewardUrl(staticRewarded.directZoneUrl));

    var resolvedZoneById = resolveMonetagZoneUrlFromPools(
      effectiveZoneId,
      monetagServer.zones,
      monetagStatic.directZones
    );

    var serverIntId = sanitizeZoneIdStr(monetagServer.interstitialZoneId || (monetagServer.interstitial && monetagServer.interstitial.zoneId));
    var staticIntId = sanitizeZoneIdStr(monetagStatic.interstitial && monetagStatic.interstitial.zoneId);
    var interstitialFallback =
      (serverIntId ? resolveMonetagZoneUrlFromPools(serverIntId, monetagServer.zones, monetagStatic.directZones) : null) ||
      (!serverIntId && staticIntId ? (normalizeSafeMonetagRewardUrl(monetagStatic.interstitial && monetagStatic.interstitial.url) || resolveMonetagZoneUrlFromPools(staticIntId, monetagServer.zones, monetagStatic.directZones)) : null) ||
      (monetagStatic.interstitial && monetagStatic.interstitial.url);

    var candidates = [
      sessionRewardUrl,
      effectiveUrl,
      resolvedZoneById,
      interstitialFallback,
      monetagServer.zones && monetagServer.zones[0] && monetagServer.zones[0].url,
      monetagStatic.directZones && monetagStatic.directZones[0] && monetagStatic.directZones[0].url,
      'https://uplcm.com/4/11226634'
    ];
    for (var i = 0; i < candidates.length; i++) {
      var normalized = normalizeSafeMonetagRewardUrl(candidates[i]);
      if (normalized) return normalized;
    }
    return null;
  }

  function getRuntimeState() {
    var vipActive = isVipOrLockedState();
    var serverCfg = win.__MRS_ADS_SERVER_CONFIG || {};
    var staticCfg = win.MRS_ADS_CONFIG || {};

    var monetagServer = serverCfg.monetag || {};
    var monetagCfg = staticCfg.monetag && staticCfg.monetag.rewarded ? staticCfg.monetag.rewarded : {};
    var hasServerShowFn = hasOwn(monetagServer, 'rewardedShowFn');
    var hasServerUrl = hasOwn(monetagServer, 'rewardedUrl');
    var hasServerZoneId = hasOwn(monetagServer, 'rewardedZoneId');

    var serverShowFnStr = typeof monetagServer.rewardedShowFn === 'string' && monetagServer.rewardedShowFn.trim()
      ? monetagServer.rewardedShowFn.trim()
      : '';
    var staticShowFnStr = typeof monetagCfg.showFn === 'string' && monetagCfg.showFn.trim()
      ? monetagCfg.showFn.trim()
      : '';
    var hasConfiguredShowFn = hasServerShowFn
      ? Boolean(serverShowFnStr)
      : (typeof monetagCfg.showFn === 'function' || Boolean(staticShowFnStr));

    var resolvedShowFn = vipActive
      ? null
      : hasServerShowFn
        ? (serverShowFnStr ? resolveGlobalShowFn(serverShowFnStr) : null)
        : (typeof monetagCfg.showFn === 'function'
          ? monetagCfg.showFn
          : typeof monetagCfg.showFn === 'string'
            ? resolveGlobalShowFn(monetagCfg.showFn)
            : null);

    var safeServerRewardUrl = normalizeSafeMonetagRewardUrl(monetagServer.rewardedUrl);
    var safeServerRewardZone = sanitizeZoneIdStr(monetagServer.rewardedZoneId);
    var safeStaticRewardUrl = normalizeSafeMonetagRewardUrl(monetagCfg.url) || normalizeSafeMonetagRewardUrl(monetagCfg.directZoneUrl);
    var safeStaticRewardZone = sanitizeZoneIdStr(monetagCfg.zoneId);

    var effectiveRewardUrl = hasServerUrl ? safeServerRewardUrl : safeStaticRewardUrl;
    var effectiveRewardZone = hasServerZoneId ? safeServerRewardZone : safeStaticRewardZone;
    var hasDirectZonesFallback = Boolean(
      (staticCfg.monetag && Array.isArray(staticCfg.monetag.directZones) && staticCfg.monetag.directZones.length > 0) ||
      (Array.isArray(monetagServer.zones) && monetagServer.zones.length > 0)
    );

    var monetagAvailable = !vipActive && Boolean(
      monetagServer.rewardedEnabled ||
      safeServerRewardUrl ||
      safeServerRewardZone ||
      (serverCfg.rewards && serverCfg.rewards.anyRewardedAvailable) ||
      (monetagCfg.enabled && (resolvedShowFn || monetagCfg.snippet || effectiveRewardUrl || effectiveRewardZone || hasDirectZonesFallback))
    );

    return {
      vipActive: vipActive,
      testMode: false,
      monetagAvailable: monetagAvailable,
      anyAvailable: monetagAvailable,
      monetagCfg: monetagCfg,
      hasConfiguredShowFn: hasConfiguredShowFn,
      resolvedShowFn: resolvedShowFn
    };
  }

  function getCooldownRemainingMinutes() {
    var raw = lsGet(COOLDOWN_UNTIL_KEY);
    if (!raw) return 0;
    var remSec = getRemainingTimestampSeconds(raw);
    if (remSec <= 0) {
      lsRemove(COOLDOWN_UNTIL_KEY);
      return 0;
    }
    return Math.max(1, Math.ceil(remSec / 60));
  }

  function isAvailable() {
    if (isVipOrLockedState()) {
      return { available: false, reason: 'vip_active', cooldownMinutes: 0 };
    }
    if (lsGet(REVOKED_KEY) === '1') {
      return { available: false, reason: 'device_revoked', cooldownMinutes: 0 };
    }
    var rt = getRuntimeState();
    var cooldownMinutes = getCooldownRemainingMinutes();
    if (!rt.anyAvailable) {
      return { available: false, reason: 'no_rewarded_network', cooldownMinutes: cooldownMinutes };
    }
    return {
      available: true,
      testMode: false,
      network: 'monetag',
      cooldownMinutes: cooldownMinutes
    };
  }

  /**
   * Opens the real Monetag sponsor ad URL in a new tab and ties countdown
   * verification to actual sponsor link engagement before claiming 1-hour VIP.
   */
  function runMonetagSponsorWatch(rewardUrl, minWatchMs) {
    return new Promise(function (resolve, reject) {
      var waitSec = Math.max(1, Math.ceil((minWatchMs || 15000) / 1000));
      var remaining = waitSec;
      var settled = false;

      var existing = doc.getElementById('mrs-reward-verify-modal');
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

      var openedWin = null;
      try {
        if (typeof win.open === 'function') {
          openedWin = win.open(rewardUrl, '_blank', 'noopener,noreferrer');
        }
      } catch (e) {
        openedWin = null;
      }
      var sponsorEngaged = Boolean(openedWin && !openedWin.closed);

      var overlay = doc.createElement('div');
      overlay.id = 'mrs-reward-verify-modal';
      overlay.setAttribute('data-mrs-ad-gate', '1');
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.setAttribute('aria-label', 'Monetag Sponsor Ad for 1-Hour Free VIP');
      overlay.style.cssText = 'position:fixed;inset:0;z-index:10050;background:rgba(5,8,22,0.94);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:16px;font-family:inherit;';

      overlay.innerHTML = [
        '<div style="width:100%;max-width:440px;background:#0e131f;border:1px solid rgba(245,179,1,0.55);border-radius:16px;padding:20px;color:#fff;box-shadow:0 24px 60px rgba(0,0,0,0.85);">',
        '  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px;">',
        '    <span style="font-size:10px;font-weight:900;letter-spacing:0.08em;text-transform:uppercase;color:#050816;background:#f5b301;padding:3px 8px;border-radius:6px;">Monetag Sponsor · 1-Hour Free VIP</span>',
        '    <button type="button" id="mrs-reward-cancel" style="min-height:34px;padding:4px 10px;border-radius:8px;background:rgba(255,255,255,0.08);color:#cbd5e1;border:1px solid rgba(255,255,255,0.15);font-size:11px;font-weight:700;cursor:pointer;">Cancel</button>',
        '  </div>',
        '  <div style="background:#050816;border:1px solid rgba(56,189,248,0.35);border-radius:12px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:18px;margin-bottom:14px;">',
        '    <div id="mrs-reward-status-title" style="font-size:13px;font-weight:800;color:#fbbf24;margin-bottom:6px;">' + (sponsorEngaged ? 'Monetag Partner Ad Opened' : 'Open Monetag Sponsor Ad to Start') + '</div>',
        '    <div id="mrs-reward-status-desc" style="font-size:12px;color:#cbd5e1;margin-bottom:12px;">' + (sponsorEngaged ? 'Keep this page open while verification completes to unlock 60 minutes of ad-free VIP.' : 'Your browser blocked the new tab. Click the sponsor link below to open it and start the verification timer.') + '</div>',
        '    <div id="mrs-reward-timer" style="font-family:monospace;font-size:26px;font-weight:900;color:#38bdf8;margin-bottom:12px;">' + remaining + 's</div>',
        '    <a id="mrs-reward-open-link" href="#" target="_blank" rel="nofollow noopener noreferrer" data-ad-link="true" style="display:inline-flex;align-items:center;justify-content:center;min-height:36px;padding:6px 14px;border-radius:8px;background:rgba(245,179,1,0.16);border:1px solid rgba(245,179,1,0.45);color:#fde68a;font-size:11px;font-weight:800;text-decoration:none;">Open Sponsor Ad Tab</a>',
        '  </div>',
        '  <div style="font-size:11px;color:#94a3b8;text-align:center;">Closing early grants nothing. Wait for completion to unlock 1 hour of zero-ad VIP.</div>',
        '</div>'
      ].join('');

      doc.body.appendChild(overlay);

      var timerId = null;
      var cleanup = function () {
        if (timerId) { clearInterval(timerId); timerId = null; }
        if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
      };

      var startCountdown = function () {
        if (timerId || settled) return;
        timerId = setInterval(function () {
          remaining -= 1;
          var timerEl = doc.getElementById('mrs-reward-timer');
          if (timerEl) timerEl.textContent = Math.max(0, remaining) + 's';
          if (remaining <= 0) {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({ completed: true, url: rewardUrl });
          }
        }, 1000);
      };

      var openLink = doc.getElementById('mrs-reward-open-link');
      if (openLink) {
        if (typeof openLink.setAttribute === 'function') {
          openLink.setAttribute('href', rewardUrl);
        }
        openLink.onclick = function () {
          if (settled) return;
          if (!sponsorEngaged) {
            sponsorEngaged = true;
            var titleEl = doc.getElementById('mrs-reward-status-title');
            var descEl = doc.getElementById('mrs-reward-status-desc');
            if (titleEl) titleEl.textContent = 'Monetag Partner Ad Opened';
            if (descEl) descEl.textContent = 'Keep this page open while verification completes to unlock 60 minutes of ad-free VIP.';
            startCountdown();
          }
        };
      }

      var cancelBtn = doc.getElementById('mrs-reward-cancel');
      if (cancelBtn) {
        cancelBtn.onclick = function () {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error('Rewarded ad closed before completion. No VIP time granted.'));
        };
      }

      if (sponsorEngaged) {
        startCountdown();
      }
    });
  }

  function runOfficialNetworkReward(network, minWatchMs, sessionRewardUrl) {
    if (isVipOrLockedState()) {
      return Promise.reject(new Error('VIP is already active.'));
    }

    var netCheck = validateRewardAd({
      network: network,
      minWatchMs: minWatchMs,
      rewardUrl: sessionRewardUrl
    }, { skipNonce: true });
    if (!netCheck.valid) {
      if (netCheck.reason === 'unsupported_network' || netCheck.reason === 'missing_network') {
        return Promise.reject(new Error('Unsupported reward network: ' + network));
      }
      if (netCheck.reason === 'unsafe_reward_url') {
        return Promise.reject(new Error('Rewarded ad destination failed security validation.'));
      }
      return Promise.reject(new Error('Invalid rewarded ad configuration (' + netCheck.reason + ').'));
    }

    var rt = getRuntimeState();
    var netCfg = rt.monetagCfg;
    var serverCfg = win.__MRS_ADS_SERVER_CONFIG || {};
    var isEnabled = Boolean(
      rt.monetagAvailable ||
      netCfg.enabled ||
      (serverCfg.monetag && serverCfg.monetag.rewardedEnabled) ||
      (serverCfg.rewards && serverCfg.rewards.anyRewardedAvailable)
    );
    if (!isEnabled) {
      return Promise.reject(new Error('Rewarded ad format is disabled for ' + network + '.'));
    }

    var showFn = rt.resolvedShowFn;
    if (rt.hasConfiguredShowFn) {
      if (typeof showFn !== 'function') {
        return Promise.reject(new Error('Official rewarded completion handler is not configured.'));
      }
      return new Promise(function (resolve, reject) {
        var settled = false;
        var finishOk = function () {
          if (settled) return;
          settled = true;
          resolve({ completed: true });
        };
        var finishErr = function (err) {
          if (settled) return;
          settled = true;
          reject(err instanceof Error ? err : new Error(String(err || 'Rewarded ad closed or failed.')));
        };
        try {
          var maybePromise = showFn(finishOk, finishErr);
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise.then(finishOk).catch(function (err) {
              finishErr(err instanceof Error ? err : new Error('Rewarded ad was not completed.'));
            });
          }
        } catch (err) {
          finishErr(err instanceof Error ? err : new Error('Rewarded ad SDK error.'));
        }
      });
    }

    var rewardUrl = resolveRewardZoneUrl(netCheck.normalizedUrl || sessionRewardUrl);
    if (!rewardUrl || !isSafeMonetagRewardUrl(rewardUrl)) {
      return Promise.reject(new Error('Official rewarded completion handler is not configured.'));
    }
    return runMonetagSponsorWatch(rewardUrl, minWatchMs);
  }

  function startAndWatch(preferredNetwork) {
    if (activeWatchPromise) return activeWatchPromise;

    var availability = isAvailable();
    if (!availability.available) {
      var unavailErr = new Error(
        availability.reason === 'vip_active'
          ? 'VIP is already active.'
          : availability.reason === 'device_revoked'
            ? 'Reward access for this device has been revoked due to policy limits.'
            : 'Rewarded video is currently unavailable.'
      );
      unavailErr.code = availability.reason;
      return Promise.reject(unavailErr);
    }

    var base = getApiBase();
    var deviceId = getDeviceId();
    var network = preferredNetwork || availability.network || 'monetag';

    activeWatchPromise = fetch(base + '/api/rewards/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ deviceId: deviceId, network: network })
    })
      .then(function (r) {
        return r.json().catch(function () { return null; }).then(function (json) {
          return { ok: r.ok, status: r.status, json: json };
        });
      })
      .then(function (res) {
        var errObj = res.json && res.json.error;
        if (!res.ok || !res.json || !res.json.ok || !res.json.data) {
          if (errObj && errObj.code === 'device_revoked') {
            lsSet(REVOKED_KEY, '1');
            clearRevokedRewardCredentials();
          }
          if (errObj && errObj.availableAt) {
            var availMs = parseTimestampMs(errObj.availableAt);
            if (!isNaN(availMs)) lsSet(COOLDOWN_UNTIL_KEY, String(availMs));
          }
          var startErr = new Error((errObj && errObj.message) || 'Could not start rewarded ad session.');
          if (errObj && errObj.code) startErr.code = errObj.code;
          throw startErr;
        }

        var session = res.json.data;
        var resolvedNet = session.network || network;
        var sessionCheck = validateRewardAd({
          network: resolvedNet,
          nonce: session.nonce,
          minWatchMs: session.minWatchMs,
          rewardUrl: session.rewardUrl,
          zoneId: session.zoneId
        }, { requireWatchMs: true });
        if (!sessionCheck.valid) {
          var invalidSessErr = new Error('Server returned an invalid rewarded ad session (' + sessionCheck.reason + ').');
          invalidSessErr.code = 'invalid_reward_session';
          throw invalidSessErr;
        }
        return runOfficialNetworkReward(resolvedNet, session.minWatchMs, sessionCheck.normalizedUrl || session.rewardUrl).then(function () {
          if (isVipOrLockedState()) {
            throw new Error('VIP is already active.');
          }
          return fetch(base + '/api/rewards/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ nonce: session.nonce, deviceId: deviceId })
          }).then(function (cr) {
            return cr.json().catch(function () { return null; }).then(function (cjson) {
              if (!cr.ok || !cjson || !cjson.ok || !cjson.data || !cjson.data.token) {
                var cErr = cjson && cjson.error;
                if (cErr && cErr.code === 'device_revoked') {
                  lsSet(REVOKED_KEY, '1');
                  clearRevokedRewardCredentials();
                }
                var claimErr = new Error((cErr && cErr.message) || 'Failed to claim 1-hour VIP reward.');
                if (cErr && cErr.code) claimErr.code = cErr.code;
                throw claimErr;
              }
              return cjson.data;
            });
          });
        });
      })
      .then(function (claimData) {
        lsRemove(REVOKED_KEY);
        var entitlement = {
          active: true,
          kind: 'reward',
          token: claimData.token,
          plan: claimData.plan || 'reward1h',
          planLabel: '1-Hour Free VIP (Reward)',
          months: 0,
          durationDays: 0,
          activatedAt: claimData.grantedAt || new Date().toISOString(),
          expiresAt: claimData.expiresAt,
          network: claimData.network || network
        };
        lsSet(ENTITLE_KEY, JSON.stringify(entitlement));
        if (claimData.expiresAt) {
          lsSet(HINT_KEY, JSON.stringify({ expiresAt: claimData.expiresAt }));
        }
        var adFreePayload = {
          isActive: true,
          isAdFree: true,
          code: 'REWARD_1H_VIP',
          deviceId: deviceId,
          activatedAt: entitlement.activatedAt,
          expiryDate: claimData.expiresAt,
          durationMonths: 0
        };
        lsSet('shahintv_adfree_activation', JSON.stringify(adFreePayload));
        lsSet(JUST_UNLOCKED_KEY, '1');
        lsRemove(EXPIRED_NOTICE_PENDING_KEY);
        if (claimData.dailyToken) {
          var sCfg = win.__MRS_ADS_SERVER_CONFIG || {};
          var stCfg = win.MRS_ADS_CONFIG || {};
          var prevDaily = {};
          try {
            var rawDailyPrev = lsGet('mrs_daily_pass');
            if (rawDailyPrev) prevDaily = JSON.parse(rawDailyPrev) || {};
          } catch (e) {}
          var reqAds = claimData.dailyAdsRequired || (sCfg.daily && sCfg.daily.requiredAdsPerDay) || (stCfg.daily && stCfg.daily.requiredAdsPerDay) || 1;
          var failMode = claimData.adFailureMode || (sCfg.daily && sCfg.daily.adFailureMode) || (stCfg.daily && stCfg.daily.adFailureMode) || prevDaily.adFailureMode || 'allowOnce';
          var dailyPayload = {
            passToken: claimData.dailyToken,
            expiresAt: claimData.dailyExpiresAt || claimData.expiresAt,
            day: claimData.dailyDay || prevDaily.day || undefined,
            dayEndAt: claimData.dailyExpiresAt || prevDaily.dayEndAt || null,
            nextGateAt: null,
            tier: 'daily',
            adsDone: reqAds,
            adsRequired: reqAds,
            adFailureMode: failMode === 'requireVip' ? 'requireVip' : 'allowOnce',
            failAllowAvailable: typeof prevDaily.failAllowAvailable === 'boolean' ? prevDaily.failAllowAvailable : true,
            stage1SessionMarker: null,
            updatedAt: new Date().toISOString()
          };
          lsSet('mrs_daily_pass', JSON.stringify(dailyPayload));
          try {
            win.dispatchEvent(new CustomEvent('mrs_daily_pass_updated', { detail: dailyPayload }));
          } catch (e) {}
        }
        try {
          win.dispatchEvent(new CustomEvent('shahintv_adfree_updated', { detail: adFreePayload }));
        } catch (e) {}

        if (win.MRS_ADS && typeof win.MRS_ADS.enterVipMode === 'function') {
          win.MRS_ADS.enterVipMode(claimData.expiresAt);
        }
        return entitlement;
      })
      .finally(function () {
        activeWatchPromise = null;
      });

    return activeWatchPromise;
  }

  function refreshStatus() {
    if (isVipOrLockedState()) {
      var vipPayload = { eligible: false, reason: 'vip_active', activeVip: true, cooldownMinutes: 0 };
      try {
        win.dispatchEvent(new CustomEvent('mrs_reward_status_updated', { detail: vipPayload }));
      } catch (e) {}
      return Promise.resolve(vipPayload);
    }
    var base = getApiBase();
    var deviceId = getDeviceId();
    return fetch(base + '/api/rewards/status?deviceId=' + encodeURIComponent(deviceId), {
      method: 'GET',
      credentials: 'same-origin'
    })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (json) {
        var data = json && json.data ? json.data : null;
        if (!data) return null;
        if (data.blacklisted === true || data.reason === 'device_revoked') {
          lsSet(REVOKED_KEY, '1');
          clearRevokedRewardCredentials();
        } else if (data.blacklisted === false && data.reason !== 'device_revoked') {
          lsRemove(REVOKED_KEY);
        }
        if (data.availableAt) {
          var availMs = parseTimestampMs(data.availableAt);
          if (!isNaN(availMs) && !isTimestampExpired(availMs)) {
            lsSet(COOLDOWN_UNTIL_KEY, String(availMs));
          }
        } else if (data.cooldownMinutes === 0) {
          lsRemove(COOLDOWN_UNTIL_KEY);
        }
        try {
          win.dispatchEvent(new CustomEvent('mrs_reward_status_updated', { detail: data }));
        } catch (e) {}
        return data;
      })
      .catch(function () { return null; });
  }

  function scheduleExpiryCheck() {
    clearExpiryTimer();
    var ent = getSavedEntitlement();
    if (!ent || !ent.token || !ent.expiresAt) return;
    if (!isRewardEntitlement(ent)) return;

    var remSec = getRemainingTimestampSeconds(ent.expiresAt);
    var delay = remSec > 0
      ? (remSec * 1000 + 1500)
      : (isTimestampExpired(ent.expiresAt) ? 1000 : 5000);

    expiryTimer = setTimeout(function () {
      expiryTimer = null;
      if (win.MRS_ADS && typeof win.MRS_ADS.refresh === 'function') {
        win.MRS_ADS.refresh().then(function (nextState) {
          if (nextState === 'free') {
            var cooldownMins = ((win.__MRS_ADS_SERVER_CONFIG && win.__MRS_ADS_SERVER_CONFIG.rewards && win.__MRS_ADS_SERVER_CONFIG.rewards.cooldownMinutes) || 180);
            lsSet(COOLDOWN_UNTIL_KEY, String(Date.now() + cooldownMins * 60000));
            lsSet(EXPIRED_NOTICE_PENDING_KEY, String(cooldownMins));
            try {
              win.dispatchEvent(new CustomEvent('mrs_reward_expired_once', {
                detail: { cooldownMinutes: cooldownMins }
              }));
            } catch (e) {}
          }
        });
      }
    }, Math.min(delay, 2147483647));
    if (expiryTimer && typeof expiryTimer.unref === 'function') {
      try { expiryTimer.unref(); } catch (e) {}
    }
  }

  function hasPendingLifecycleArtifacts() {
    return Boolean(
      lsGet(ENTITLE_KEY) ||
      lsGet(HINT_KEY) ||
      lsGet(SPONSOR_REWARD_KEY) ||
      lsGet(DAILY_PASS_KEY) ||
      lsGet(ADFREE_KEY) ||
      lsGet(COOLDOWN_UNTIL_KEY) ||
      lsGet(JUST_UNLOCKED_KEY)
    );
  }

  function runAutomatedRewardLifecycle() {
    cleanupExpiredOrRevokedRewardCredentials();
    scheduleExpiryCheck();
  }

  if (win.MRS_ENTITLEMENT && typeof win.MRS_ENTITLEMENT.registerSessionCleanupHook === 'function') {
    win.MRS_ENTITLEMENT.registerSessionCleanupHook(clearExpiryTimer);
  }

  win.MRS_REWARD_ADS = {
    isAvailable: isAvailable,
    startAndWatch: startAndWatch,
    refreshStatus: refreshStatus,
    getCooldownRemainingMinutes: getCooldownRemainingMinutes,
    scheduleExpiryCheck: scheduleExpiryCheck,
    cleanupCredentials: cleanupExpiredOrRevokedRewardCredentials,
    cleanupSession: cleanupRewardSession,
    parseTimestampMs: parseTimestampMs,
    getRemainingTimestampSeconds: getRemainingTimestampSeconds,
    isTimestampExpired: isTimestampExpired,
    evaluateSessionExpiration: evaluateSessionExpiration,
    validateSessionStatus: validateSessionStatus,
    evaluatePassExpiration: evaluatePassExpiration,
    isDailyPassExpired: isDailyPassExpired,
    validateRewardAd: validateRewardAd,
    validateEntitlementRecord: validateEntitlementRecord
  };

  cleanupExpiredOrRevokedRewardCredentials();
  if (doc.readyState === 'loading' && typeof doc.addEventListener === 'function') {
    doc.addEventListener('DOMContentLoaded', runAutomatedRewardLifecycle);
  } else {
    scheduleExpiryCheck();
  }
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', function () {
      if (!doc.visibilityState || doc.visibilityState === 'visible') {
        runAutomatedRewardLifecycle();
      }
    });
  }
  if (typeof win.addEventListener === 'function') {
    win.addEventListener('mrs_ads_state_change', runAutomatedRewardLifecycle);
    win.addEventListener('mrs_reward_revoked', runAutomatedRewardLifecycle);
    win.addEventListener('focus', runAutomatedRewardLifecycle);
    win.addEventListener('pageshow', runAutomatedRewardLifecycle);
    win.addEventListener('storage', function (ev) {
      if (
        !ev ||
        !ev.key ||
        ev.key === REVOKED_KEY ||
        ev.key === ENTITLE_KEY ||
        ev.key === ADFREE_KEY ||
        ev.key === SPONSOR_REWARD_KEY ||
        ev.key === DAILY_PASS_KEY
      ) {
        runAutomatedRewardLifecycle();
      }
    });
  }
  if (typeof win.setInterval === 'function') {
    sweepTimer = win.setInterval(function () {
      if (hasPendingLifecycleArtifacts()) {
        runAutomatedRewardLifecycle();
      }
    }, 60000);
    if (sweepTimer && typeof sweepTimer.unref === 'function') {
      try { sweepTimer.unref(); } catch (e) {}
    }
  }
})(window, document);
