import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'fs';
import { URL } from 'url';

// ── Config laden ───────────────────────────────────────────────────────────────
const config = JSON.parse(readFileSync(new URL('./crawler.config.json', import.meta.url)));
const { startUrl, maxPages, timeout, consentSelector } = config;
const targetHostname = new URL(startUrl).hostname;

// ── Consent-Selector-Kandidaten ────────────────────────────────────────────────
const CONSENT_SELECTORS = [
  // Cookiebot
  '#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll',
  // Usercentrics
  '[data-testid="uc-accept-all-button"]',
  'button[data-action="acceptAll"]',
  // OneTrust
  '#onetrust-accept-btn-handler',
  '.onetrust-accept-btn-handler',
  // Generisch (deutsche Texte)
  'button:has-text("Alle akzeptieren")',
  'button:has-text("Akzeptieren")',
  'button:has-text("Zustimmen")',
  'button:has-text("Einverstanden")',
  'button:has-text("Cookies akzeptieren")',
  'a:has-text("Alle akzeptieren")',
  'a:has-text("Akzeptieren")',
];

// ── URL-Normalisierung ─────────────────────────────────────────────────────────
function normalizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    // Bekannte Tracking-Query-Params entfernen
    for (const p of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'fbclid', 'gclid']) {
      u.searchParams.delete(p);
    }
    // Trailing slash normalisieren: Pfad ohne Trailing Slash (außer Root)
    if (u.pathname !== '/' && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch {
    return null;
  }
}

// ── Interne Links einer Seite extrahieren ─────────────────────────────────────
async function extractInternalLinks(page) {
  const hrefs = await page.$$eval('a[href]', (links) => links.map((a) => a.href));
  const internal = new Set();
  for (const href of hrefs) {
    const normalized = normalizeUrl(href);
    if (!normalized) continue;
    const u = new URL(normalized);
    if (u.hostname === targetHostname) {
      internal.add(normalized);
    }
  }
  return internal;
}

// ── Consent-Button klicken ─────────────────────────────────────────────────────
async function clickConsent(page, selector) {
  const candidates = selector === 'auto' ? CONSENT_SELECTORS : [selector];
  for (const sel of candidates) {
    try {
      const el = page.locator(sel).first();
      if (await el.isVisible({ timeout: 2000 })) {
        await el.click();
        return sel;
      }
    } catch {
      // nicht gefunden, nächsten probieren
    }
  }
  return null;
}

// ── Third-Party-Erkennung ──────────────────────────────────────────────────────
function isThirdParty(cookie) {
  const cookieDomain = cookie.domain.replace(/^\./, '');
  return cookieDomain !== targetHostname && !targetHostname.endsWith(`.${cookieDomain}`);
}

// ── Cookies einer Seite für einen Pass erfassen ────────────────────────────────
async function collectCookiesForUrl(browser, url, pass) {
  const context = await browser.newContext();
  const page = await context.newPage();
  let consentButtonUsed = null;
  let links = new Set();
  let cookieList = [];
  let errorMsg = null;

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout });

    if (pass === 'A') {
      links = await extractInternalLinks(page);
    }

    if (pass === 'B') {
      const found = await clickConsent(page, consentSelector);
      consentButtonUsed = found;
      if (!found) {
        console.warn(`  [WARN] Kein Consent-Button gefunden auf: ${url}`);
      } else {
        await page.waitForLoadState('networkidle', { timeout }).catch(() => {});
      }
    }

    cookieList = await context.cookies();
  } catch (err) {
    errorMsg = err.message;
  } finally {
    await context.close();
  }

  return { cookies: cookieList, links, error: errorMsg, consentButtonUsed };
}

// ── Hauptprogramm ──────────────────────────────────────────────────────────────
async function run() {
  console.log(`Cookie-Crawler gestartet: ${startUrl} (max. ${maxPages} Seiten)`);

  const browser = await chromium.launch({ headless: true });

  // ── Pass A: Links crawlen + pre-consent Cookies ────────────────────────────
  console.log('\n[Pass A] Pre-Consent-Crawl …');
  const visited = new Set();
  const queue = [normalizeUrl(startUrl)];
  const passAResults = new Map(); // url → { cookies, error }

  while (queue.length > 0 && visited.size < maxPages) {
    const url = queue.shift();
    if (visited.has(url)) continue;
    visited.add(url);

    console.log(`  [A] (${visited.size}/${maxPages}) ${url}`);
    const { cookies, links, error } = await collectCookiesForUrl(browser, url, 'A');
    passAResults.set(url, { cookies, error });

    if (!error) {
      for (const link of links) {
        const normalized = normalizeUrl(link);
        if (normalized && !visited.has(normalized) && !queue.includes(normalized)) {
          queue.push(normalized);
        }
      }
    }
  }

  // ── Pass B: post-consent Cookies für dieselbe URL-Liste ────────────────────
  console.log('\n[Pass B] Post-Consent-Crawl …');
  const passBResults = new Map(); // url → { cookies, error, consentButtonUsed }

  for (const url of visited) {
    console.log(`  [B] ${url}`);
    const result = await collectCookiesForUrl(browser, url, 'B');
    passBResults.set(url, result);
  }

  await browser.close();

  // ── Report aufbauen ────────────────────────────────────────────────────────
  console.log('\nReport wird erstellt …');
  const report = [];

  for (const url of visited) {
    const a = passAResults.get(url);
    const b = passBResults.get(url);

    if (a.error) {
      report.push({ url, status: 'error', error: a.error });
      continue;
    }

    const preCookies = a.cookies;
    const postCookies = b?.error ? [] : (b?.cookies ?? []);

    // Cookies als Schlüssel: name + domain
    const preKeys = new Set(preCookies.map((c) => `${c.name}|${c.domain}`));
    const postKeys = new Set(postCookies.map((c) => `${c.name}|${c.domain}`));

    const consentTriggered = postCookies.filter((c) => !preKeys.has(`${c.name}|${c.domain}`));
    const preConsentViolations = preCookies.filter((c) => isThirdParty(c));

    const cookieEntry = (c) => ({
      name: c.name,
      domain: c.domain,
      path: c.path,
      expires: c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      sameSite: c.sameSite,
      isThirdParty: isThirdParty(c),
    });

    report.push({
      url,
      status: 'ok',
      consentButtonFound: b?.consentButtonUsed ?? null,
      pre_consent: preCookies.map(cookieEntry),
      post_consent: postCookies.map(cookieEntry),
      consent_triggered: consentTriggered.map(cookieEntry),
      pre_consent_violations: preConsentViolations.map(cookieEntry),
    });
  }

  const output = {
    meta: {
      startUrl,
      targetHostname,
      crawledAt: new Date().toISOString(),
      pagesVisited: visited.size,
    },
    pages: report,
  };

  writeFileSync(
    new URL('./cookies-report.json', import.meta.url),
    JSON.stringify(output, null, 2),
  );

  const violations = report.filter((r) => r.status === 'ok' && r.pre_consent_violations?.length > 0);
  console.log(`\nFertig! ${visited.size} Seiten gecrawlt.`);
  console.log(`Seiten mit Pre-Consent-Violations: ${violations.length}`);
  console.log('Report gespeichert: cookies-report.json');
}

run().catch((err) => {
  console.error('Fehler:', err);
  process.exit(1);
});
