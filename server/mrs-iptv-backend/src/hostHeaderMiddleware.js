import {
  validateHostHeaders,
  parseSafeHttpHostHeader,
  parseSafeForwardedHostHeader,
} from './config.js';

export {
  validateHostHeaders,
  parseSafeHttpHostHeader,
  parseSafeForwardedHostHeader,
};

/**
 * Shared Express middleware factory enforcing strict Host & X-Forwarded-Host validation
 * (blocks malformed hosts, CRLF/control chars, path/userinfo tricks, and duplicate wire headers).
 */
export function createHostHeaderValidationMiddleware({ onReject } = {}) {
  return function hostHeaderValidationMiddleware(req, res, next) {
    const hostCheck = validateHostHeaders(
      req?.headers?.host,
      req?.headers?.['x-forwarded-host'],
      req?.rawHeaders
    );

    if (!hostCheck.ok) {
      if (typeof onReject === 'function') {
        return onReject(req, res, hostCheck);
      }
      return res.status(400).json({
        error: {
          code: 'bad_header',
          header: hostCheck.header,
          message: hostCheck.message,
        },
      });
    }

    req.validatedHost = hostCheck.host;
    req.validatedForwardedHost = hostCheck.forwardedHost;
    return next();
  };
}
