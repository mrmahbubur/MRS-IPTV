# Changelog

All notable security, architecture, and ad-policy updates to M R S IPTV are documented in this file.

## [2026-12-17] — App Store Migration, Cloud Deployment & Channel Pipeline Updates
### App Store & Deployment
- Updated official MRS App Store link and Android/TV APK download URLs to `https://apps-store-gamma.vercel.app/` across `src/components/Sidebar.tsx` and `/api/apps-store`.
- Optimized Cloud Run / serverless cold-start footprint with lazy `geoip-lite` loading, deferred boot maintenance, event-loop yields during M3U aggregation, and a 5-minute Gemini 429 quota circuit-breaker.
- Configured Vercel Services routing (`vercel.json`, `services/api/`) and refreshed `public/sitemap.xml`.

## [2026-11-29] — Security Hardening, Structure & Monetag-Only Policy
### Security Hardening
- Enabled Helmet HTTP security headers alongside custom CSP, HSTS, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, and `X-Frame-Options: SAMEORIGIN` in `server.ts`.
- Enforced strict CORS allowlist (`SITE_ORIGINS`, same-host origin, and local dev origins) across `/api/*` endpoints.
- Added SSRF DNS-rebinding & redirect-hop protection (`validateSsrfTargetAsync` / `safeFetchWithSsrfGuard`) to `/api/stream/pre-probe`, `/api/logo-proxy`, `/api/ai/chat` M3U inspection, and `/api/m3u-doctor/*`.
- Restricted `/api/logo-proxy` responses to verified raster image MIME types and a 2 MB size cap.
- Removed hardcoded fallback token from `server/m3uDoctor.ts` (now uses `backendConfig.adminToken`), disabled URL query-string admin token auth, and enforced strict `data/` directory path confinement on local M3U source loading.
- Added rate limiting (`sensitiveAuthLimiter`), input bounds, email/mobile/package validation, HTML escaping for notification emails, and HTTPS-conditional `Secure` cookie attributes on `/api/payment-request`, `/api/activate-code`, and `/api/verify-code`.
- Redacted raw `recentEvents` from unauthenticated `/api/security/status` responses and standardized generic `500` error responses.

### Project Structure & SEO
- Added `public/robots.txt` and `public/sitemap.xml` without listing private or admin paths.
- Added `CHANGELOG.md` and synchronized `.env.example`, `render.yaml`, and `README.md`.

### Ad Monetization Policy
- Enforced Monetag as the sole advertising network (`public/ad-gate.js`, `public/ads.config.js`, `public/ad-manager.js`, `server/adsRouter.ts`), removing all legacy ad networks, affiliate redirects, and unused domains.
- Enforced fail-closed VIP ad gating via `/api/status` and `enterVipMode()` push worker unregistration.
