export interface ParsedM3uEntry {
  name: string;
  url: string;
  logo: string;
  group: string;
  tvgId: string;
  userAgent: string;
  referrer: string;
}

const attr = (line: string, k: string): string => {
  const m = line.match(new RegExp(`${k}="([^"]*)"`, 'i'));
  return m ? m[1].trim() : '';
};

export const normName = (s: string): string =>
  String(s || '')
    .toLowerCase()
    .replace(/\b(hd|fhd|uhd|4k|sd|hevc|tv|live|ch)\b/g, '')
    .replace(/[^a-z0-9\u0980-\u09ff]+/g, ' ')
    .trim();

function cleanStreamUrl(rawUrl: string): string {
  let s = String(rawUrl || '').trim().replace(/#.*$/, '').trim();
  // Strip bogus domain-only userinfo tags like https://example.vercel.app@stream.host/...
  s = s.replace(/^(https?:\/\/)[^/@\s:]+\.[^/@\s:]+@/i, '$1');
  return s;
}

function recoverSlugName(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const segs = u.pathname.split('/').filter(Boolean);
    for (let i = segs.length - 1; i >= 0; i--) {
      const seg = segs[i];
      if (!/^(index|playlist|master|mono|chunks|chunklist|tracks-v\d+a?\d*|hls|live|stream|out|v\d+).*$/i.test(seg) && !/^[a-z0-9]{16,}$/i.test(seg)) {
        return decodeURIComponent(seg).replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_-]+/g, ' ').trim();
      }
    }
  } catch {
    // ignore malformed URL
  }
  return 'Unnamed';
}

/**
 * Parses an M3U / M3U8 playlist into structured channel entries.
 * Supports quoted attributes, #EXTVLCOPT User-Agent/Referrer, normalizes URL fragments/artifacts,
 * and filters out non-HTTP(S) schemes.
 */
export function parseM3u(text: string): ParsedM3uEntry[] {
  const out: ParsedM3uEntry[] = [];
  let cur: Omit<ParsedM3uEntry, 'url'> | null = null;

  for (const raw of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF')) {
      const lastQuote = line.lastIndexOf('"');
      const comma = line.indexOf(',', lastQuote > 0 ? lastQuote : 0);
      let rawTitle = comma >= 0 ? line.slice(comma + 1).trim() : '';
      let tvgName = attr(line, 'tvg-name');
      let userAgent = attr(line, 'http-user-agent');
      const referrer = attr(line, 'http-referrer');

      if (/^#EXTVLCOPT:http-user-agent=/i.test(rawTitle)) {
        if (!userAgent) userAgent = rawTitle.replace(/^#EXTVLCOPT:http-user-agent=/i, '').trim();
        rawTitle = '';
      } else if (/^#https?:\/\//i.test(rawTitle)) {
        rawTitle = '';
      }
      if (/^#EXTVLCOPT:http-user-agent=/i.test(tvgName)) {
        if (!userAgent) userAgent = tvgName.replace(/^#EXTVLCOPT:http-user-agent=/i, '').trim();
        tvgName = '';
      } else if (/^#https?:\/\//i.test(tvgName)) {
        tvgName = '';
      }

      cur = {
        name: rawTitle || tvgName || 'Unnamed',
        logo: attr(line, 'tvg-logo'),
        group: attr(line, 'group-title'),
        tvgId: attr(line, 'tvg-id'),
        userAgent,
        referrer,
      };
    } else if (/^#EXTVLCOPT:/i.test(line) && cur) {
      const ua = line.match(/http-user-agent=(.+)$/i);
      if (ua) cur.userAgent = ua[1].trim();
      const rf = line.match(/http-referrer=(.+)$/i);
      if (rf) cur.referrer = rf[1].trim();
    } else if (line.startsWith('#')) {
      continue;
    } else if (/^https?:\/\//i.test(line)) {
      const url = cleanStreamUrl(line);
      if (!url) {
        cur = null;
        continue;
      }
      const base = cur || {
        name: 'Unnamed',
        logo: '',
        group: '',
        tvgId: '',
        userAgent: '',
        referrer: '',
      };
      if (base.name === 'Unnamed' || base.name.startsWith('#')) {
        base.name = recoverSlugName(url);
      }
      out.push({ ...base, url });
      cur = null;
    }
  }

  return out;
}
