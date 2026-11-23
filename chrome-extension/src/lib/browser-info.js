// Browser identity detection from user agent strings and userAgentData.
// Pure helpers, unit-tested.

const UA_PATTERNS = [
  { name: 'Microsoft Edge', pattern: /Edg(?:e|A|iOS)?\/([\d.]+)/ },
  { name: 'Brave', pattern: /Brave\/([\d.]+)/ },
  { name: 'Opera', pattern: /OPR\/([\d.]+)/ },
  { name: 'Vivaldi', pattern: /Vivaldi\/([\d.]+)/ },
  { name: 'Google Chrome', pattern: /(?:Chrome|CriOS)\/([\d.]+)/ },
  { name: 'Firefox', pattern: /(?:Firefox|FxiOS)\/([\d.]+)/ },
  { name: 'Safari', pattern: /Version\/([\d.]+).*Safari/ },
];

const BRAND_NAMES = [
  { name: 'Microsoft Edge', match: /microsoft edge/i },
  { name: 'Brave', match: /brave/i },
  { name: 'Opera', match: /opera/i },
  { name: 'Google Chrome', match: /google chrome/i },
  { name: 'Chromium', match: /chromium/i },
];

/** Return {browser_name, browser_version} from userAgent + optional userAgentData. */
export function parseBrowserInfo(userAgent, userAgentData) {
  const ua = typeof userAgent === 'string' ? userAgent : '';

  let name = '';
  if (userAgentData && Array.isArray(userAgentData.brands)) {
    for (const entry of BRAND_NAMES) {
      if (userAgentData.brands.some((b) => b && entry.match.test(String(b.brand || '')))) {
        name = entry.name;
        break;
      }
    }
  }
  if (!name) {
    // Chromium-based browsers can be detected from the full UA even when
    // userAgentData only exposes "Chromium".
    for (const entry of UA_PATTERNS) {
      if (entry.pattern.test(ua)) {
        name = entry.name;
        break;
      }
    }
  }
  const pattern = UA_PATTERNS.find((entry) => entry.name === name) || UA_PATTERNS.find((entry) => entry.pattern.test(ua));
  const match = pattern ? pattern.pattern.exec(ua) : null;
  let version = match ? match[1] : '';
  if (!version && userAgentData && typeof userAgentData.uaFullVersion === 'string') {
    version = userAgentData.uaFullVersion;
  }
  if (!version && userAgentData && Array.isArray(userAgentData.brands)) {
    const full = userAgentData.brands.find((b) => b && /[\d.]+/.test(String(b.version || '')));
    if (full) version = full.version;
  }
  return { browser_name: name || 'Chrome', browser_version: version || '' };
}
