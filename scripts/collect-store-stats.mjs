// Collects App Store and Google Play download totals for Health Flare and
// Inner Flare and writes the public src/downloads.json the homepages fetch.
//
// Sources:
//   - App Store Connect Analytics Reports API (exact first-time download and
//     redownload counts, per day, via the "App Store Downloads" report).
//   - Google Play Console "Statistics" exports in the developer Cloud Storage
//     bucket (installs_<package>_<yyyyMM>_overview.csv, cumulative
//     "Total User Installs" column).
//
// Both stores lag by a few days, so this runs nightly from CI (see
// .github/workflows/store-stats.yml), not per page view.
//
// Credentials come from the environment and are optional per store, so the
// two stores can be wired up one at a time:
//   ASC_KEY_ID, ASC_ISSUER_ID, ASC_PRIVATE_KEY   App Store Connect API key
//   PLAY_STATS_SA_JSON, PLAY_STATS_BUCKET        Play Console stats bucket
//
// Run with --selftest to exercise the parsers and merge logic against
// scripts/fixtures/store-stats/*.csv without any network access.

import { createPrivateKey, createSign } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ASC_BASE = 'https://api.appstoreconnect.apple.com/v1';
const GCS_BASE = 'https://storage.googleapis.com/storage/v1';
const GCS_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_only';

// App identifiers, already public in the store links on the site.
const APPS = {
  healthflare: {
    name: 'Health Flare',
    iosId: '6803123766',
    androidPackage: 'org.healthflare.app.healthflare',
  },
  'inner-flare': {
    name: 'Inner Flare',
    iosId: '6810504084',
    androidPackage: 'org.healthflare.app.innerflare',
  },
};

const HISTORY_PATH = resolve(ROOT, 'scripts', 'store-stats-history.json');
const OUTPUT_PATH = resolve(ROOT, 'src', 'downloads.json');
const FIXTURES_PATH = resolve(ROOT, 'scripts', 'fixtures', 'store-stats');

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function normalizePem(pem) {
  // GitHub secrets keep real newlines, but env vars passed through other
  // paths often carry literal \n escapes.
  if (!pem.includes('\n')) pem = pem.replace(/\\n/g, '\n');
  return pem.trim();
}

// ES256 JWT signatures are 64 raw bytes (r || s), but Node's crypto produces
// DER-encoded ECDSA signatures, so convert before base64url-encoding.
function derToRawEs256(der) {
  const buf = Buffer.from(der);
  let pos = 0;
  const readLength = () => {
    let length = buf[pos++];
    if (length & 0x80) {
      const bytes = length & 0x7f;
      length = 0;
      for (let i = 0; i < bytes; i += 1) length = (length << 8) | buf[pos++];
    }
    return length;
  };
  if (buf[pos++] !== 0x30) throw new Error('unexpected signature format');
  readLength();
  const parts = [];
  for (let i = 0; i < 2; i += 1) {
    if (buf[pos++] !== 0x02) throw new Error('unexpected signature format');
    const length = readLength();
    parts.push(buf.subarray(pos, pos + length));
    pos += length;
  }
  const pad = (part) => {
    const trimmed = part.length > 32 ? part.subarray(part.length - 32) : part;
    const out = Buffer.alloc(32);
    trimmed.copy(out, 32 - trimmed.length);
    return out;
  };
  return Buffer.concat([pad(parts[0]), pad(parts[1])]);
}

function makeJwt({ header, payload, pem }) {
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const key = createPrivateKey(normalizePem(pem));
  const signature = createSign('SHA256').update(signingInput).sign(key);
  const raw = header.alg === 'ES256' ? derToRawEs256(signature) : signature;
  return `${signingInput}.${raw.toString('base64url')}`;
}

function appStoreConnectToken() {
  const { ASC_KEY_ID, ASC_ISSUER_ID, ASC_PRIVATE_KEY } = process.env;
  if (!ASC_KEY_ID || !ASC_ISSUER_ID || !ASC_PRIVATE_KEY) return null;
  const now = Math.floor(Date.now() / 1000);
  return makeJwt({
    header: { alg: 'ES256', kid: ASC_KEY_ID, typ: 'JWT' },
    payload: { iss: ASC_ISSUER_ID, iat: now, exp: now + 1200, aud: 'appstoreconnect-v1' },
    pem: ASC_PRIVATE_KEY,
  });
}

async function googleStorageToken() {
  const { PLAY_STATS_SA_JSON } = process.env;
  if (!PLAY_STATS_SA_JSON) return null;
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(PLAY_STATS_SA_JSON);
  } catch {
    throw new Error('PLAY_STATS_SA_JSON is not valid JSON');
  }
  const now = Math.floor(Date.now() / 1000);
  const assertion = makeJwt({
    header: { alg: 'RS256', typ: 'JWT' },
    payload: {
      iss: serviceAccount.client_email,
      scope: GCS_SCOPE,
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    },
    pem: serviceAccount.private_key,
  });
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!response.ok) {
    throw new Error(`Google token exchange failed: ${response.status} ${await response.text()}`);
  }
  const body = await response.json();
  return body.access_token;
}

async function api(url, token, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) },
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`GET ${url} failed: ${response.status} ${detail.slice(0, 400)}`);
  }
  return response.json();
}

// Follows JSON:API `links.next` pagination until all pages are collected.
async function apiAll(path, token) {
  const items = [];
  let url = `${ASC_BASE}${path}`;
  while (url) {
    const page = await api(url, token);
    items.push(...(page.data || []));
    url = page.links && page.links.next;
  }
  return items;
}

// `token` is only sent for Google Cloud Storage downloads: the mediaLink
// URLs returned by the bucket listing require the caller's OAuth token.
// App Store Connect segment URLs are pre-signed and need no auth header.
// Play's stats exports are UTF-16LE with an FF FE BOM, not UTF-8; decoding
// them as UTF-8 turns every header byte pair into garbage. Apple's report
// segments are plain UTF-8. Detect by BOM so both decode correctly.
function decodeText(buffer) {
  if (buffer.length > 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString('utf16le');
  }
  if (buffer.length > 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const swapped = Buffer.from(buffer);
    for (let i = 2; i + 1 < swapped.length; i += 2) {
      const byte = swapped[i];
      swapped[i] = swapped[i + 1];
      swapped[i + 1] = byte;
    }
    return swapped.subarray(2).toString('utf16le');
  }
  return buffer.toString('utf8');
}

async function downloadBytes(url, token) {
  const response = await fetch(url, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) throw new Error(`download ${url} failed: ${response.status}`);
  let buffer = Buffer.from(await response.arrayBuffer());
  // Store report segments are gzipped; detect by magic bytes rather than
  // trusting the content type.
  if (buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    buffer = gunzipSync(buffer);
  }
  return decodeText(buffer);
}

// Minimal CSV parser (quoted fields, CRLF tolerant). Neither store escapes
// anything exotic, but quoted fields with commas do occur.
function parseCsv(text, delimiter) {
  // Some exports carry a UTF-8 BOM; without stripping it the first header
  // column reads as "\uFEFFDate" and every lookup by name fails.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // Apple's App Downloads reports are tab-delimited despite the .csv name;
  // detect the delimiter from the header line when not told outright.
  const sep = delimiter
    || (text.split(/\r?\n/, 1)[0].includes('\t') ? '\t' : ',');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === sep) {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((value) => value.trim() !== ''));
}

function columnIndex(headerRow, name) {
  const index = headerRow.findIndex(
    (value) => value.trim().toLowerCase() === name.toLowerCase(),
  );
  if (index === -1) throw new Error(`expected CSV column "${name}", found [${headerRow.join(', ')}]`);
  return index;
}

// ---------------------------------------------------------------------------
// App Store Connect: Analytics Reports API
// ---------------------------------------------------------------------------

// Apple's daily report instances get re-issued with corrections, so per date
// the newest processingDate wins; history.dates keeps the source so the
// comparison is explicit.
function mergeAppleDates(history, perDate, processingDate) {
  let changed = false;
  for (const [date, count] of Object.entries(perDate)) {
    const existing = history.dates[date];
    if (!existing || existing.processingDate <= processingDate) {
      history.dates[date] = { count, processingDate };
      changed = true;
    }
  }
  return changed;
}

// Sums the report's daily Counts rows into { date: downloads } pairs.
// "Download" is a first-time download, "Redownload" is someone getting the
// app again on a new or restored device; both are "people got the app".
// Updates are excluded so the counter tracks acquisitions, not version churn.
function parseAppleDownloads(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) throw new Error('Apple downloads report has no data rows');
  const header = rows[0];
  const dateCol = columnIndex(header, 'Date');
  const typeCol = columnIndex(header, 'Download Type');
  const countCol = columnIndex(header, 'Counts');
  if (process.env.STATS_DEBUG) {
    // Raw dump of the first rows: the previous run parsed the report without
    // error and still produced zero dates, so the rows themselves go in the
    // log before guessing at another filter fix.
    csvText.split(/\r?\n/).filter(Boolean).slice(0, 5).forEach((line) => console.log(`  apple row: ${line}`));
  }
  const perDate = {};
  let skippedType = 0;
  let skippedValue = 0;
  for (const row of rows.slice(1)) {
    // The report writes "First-time download" where the docs say "Download";
    // match on the word, not the docs' exact spelling. "Update" rows are
    // excluded so the counter tracks acquisitions, not version churn.
    const downloadType = (row[typeCol] || '').trim().toLowerCase();
    if (downloadType !== 'download' && downloadType !== 'first-time download' && downloadType !== 'redownload') {
      skippedType += 1;
      continue;
    }
    const date = (row[dateCol] || '').trim().slice(0, 10);
    const count = Number.parseInt(row[countCol], 10);
    if (!date || !Number.isFinite(count)) {
      skippedValue += 1;
      continue;
    }
    perDate[date] = (perDate[date] || 0) + count;
  }
  if (process.env.STATS_DEBUG) {
    const dates = Object.keys(perDate).length;
    const total = Object.values(perDate).reduce((sum, c) => sum + c, 0);
    console.log(`  apple parsed ${rows.length - 1} data row(s): ${dates} date(s), total ${total}; skipped ${skippedType} non-download row(s), ${skippedValue} bad-value row(s)`);
  }
  return perDate;
}

function pickDownloadsReport(reports) {
  const commerce = reports.filter((r) => {
    const attributes = r.attributes || {};
    // The API returns "COMMERCE" for App Store Commerce reports (the
    // APP_STORE_COMMERCE spelling appears only in the docs).
    const isCommerce = attributes.category === 'COMMERCE' || attributes.category === 'APP_STORE_COMMERCE';
    return isCommerce && /download/i.test(attributes.name || '');
  });
  // Standard report preferred over Detailed (smaller, no per-user privacy
  // measures needed for a public counter).
  commerce.sort((a, b) => {
    const detailed = (r) => /detailed/i.test(r.attributes.name || '');
    return Number(detailed(a)) - Number(detailed(b));
  });
  return commerce[0] || null;
}

async function collectApple(app, token, history) {
  // An ONGOING request generates fresh reports daily. It is created once
  // (which needs an Admin role key) and reused forever after. The request
  // id is cached in history so the nightly runs work with a least-privilege
  // Sales and Reports key: that role can list and download reports for a
  // known request but cannot discover or manage report requests.
  let requestId = history.requestId || null;
  let reports = null;
  if (requestId) {
    try {
      reports = await apiAll(`/analyticsReportRequests/${requestId}/reports?limit=200`, token);
    } catch (error) {
      console.log(`  cached report request unreadable (${String(error.message).slice(0, 120)}); rediscovering`);
      reports = null;
    }
  }
  if (!reports) {
    const requests = await apiAll(`/apps/${app.iosId}/analyticsReportRequests?limit=200`, token);
    let request = requests.find((r) => (r.attributes || {}).accessType === 'ONGOING');
    if (!request) {
      const created = await fetch(`${ASC_BASE}/analyticsReportRequests`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          data: {
            type: 'analyticsReportRequests',
            attributes: { accessType: 'ONGOING' },
            relationships: { app: { data: { type: 'apps', id: app.iosId } } },
          },
        }),
      });
      if (!created.ok) {
        throw new Error(`could not create analytics report request: ${created.status} ${await created.text()}`);
      }
      const body = await created.json();
      request = body.data;
      console.log(`  created ONGOING report request ${request.id} (first reports generate in 1-2 days)`);
    }
    requestId = request.id;
    reports = await apiAll(`/analyticsReportRequests/${requestId}/reports?limit=200`, token);
  }
  history.requestId = requestId;

  if (process.env.STATS_DEBUG) {
    console.log(`  ${reports.length} report(s): ${reports.map((r) => `${r.attributes.name} [${r.attributes.category}]`).join('; ') || 'none'}`);
    // Informational only; not all key roles can read the request itself.
    try {
      const info = await api(`${ASC_BASE}/analyticsReportRequests/${requestId}`, token);
      console.log(`  request state: ${JSON.stringify(info.data.attributes)}`);
    } catch (error) {
      console.log(`  request info unavailable: ${String(error.message).slice(0, 120)}`);
    }
  }
  const report = pickDownloadsReport(reports);
  if (!report) {
    console.log('  no App Store Downloads report generated yet; skipping iOS this run');
    return history;
  }

  const instances = await apiAll(`/analyticsReports/${report.id}/instances?limit=200&filter[granularity]=DAILY`, token);
  console.log(`  report: ${report.attributes.name} [${report.attributes.category}], ${instances.length} daily instance(s)`);
  const processed = new Set(history.processedInstances || []);
  let downloaded = 0;
  for (const instance of instances) {
    if (processed.has(instance.id)) continue;
    const processingDate = (instance.attributes || {}).processingDate;
    const segments = await apiAll(`/analyticsReportInstances/${instance.id}/segments?limit=200`, token);
    if (process.env.STATS_DEBUG) {
      console.log(`  instance ${instance.id}: ${segments.length} segment(s)`);
    }
    const perDate = {};
    for (const segment of segments) {
      const url = (segment.attributes || {}).url;
      if (!url) continue;
      const csv = await downloadBytes(url);
      Object.assign(perDate, mergePerDate(perDate, parseAppleDownloads(csv)));
      downloaded += 1;
    }
    mergeAppleDates(history, perDate, processingDate);
    // Only remember the instance once it yielded dates: the 2026-12-08 runs
    // parsed every instance to zero dates (tab-delimited report, comma
    // parser) and marked them done, so no later run ever retried them and
    // iOS stayed null with no new segments to learn from. Empty instances
    // are a handful of small files; re-downloading them nightly is free.
    if (Object.keys(perDate).length > 0) processed.add(instance.id);
  }
  history.processedInstances = [...processed];
  if (downloaded > 0) console.log(`  processed ${downloaded} new report segment(s)`);
  return history;
}

function mergePerDate(target, source) {
  for (const [date, count] of Object.entries(source)) {
    target[date] = (target[date] || 0) + count;
  }
  return target;
}

function appleTotal(history) {
  const dates = Object.values(history.dates || {});
  if (!dates.length) return null;
  const total = dates.reduce((sum, entry) => sum + entry.count, 0);
  return total > 0 ? total : null;
}

// ---------------------------------------------------------------------------
// Google Play: statistics exports in the developer Cloud Storage bucket
// ---------------------------------------------------------------------------

// The overview CSV carries a cumulative "Total User Installs" column, but the
// 2026-12-08 dump showed it is genuinely 0 on every row while devices are
// clearly installed (Active Device Installs 13-19), so it can never carry the
// counter. When it is dead, sum "Daily Device Installs" instead: the monthly
// overview files cover disjoint date ranges, so the sum across all of them is
// "devices that ever installed", which matches the Apple counter's semantics.
function parsePlayInstalls(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) throw new Error('Play installs report has no data rows');
  const header = rows[0];
  const dateCol = columnIndex(header, 'Date');
  const dataRows = rows.slice(1).map((row) => ({
    date: (row[dateCol] || '').trim().slice(0, 10),
    row,
  }));
  const totalUserInstalls = header.findIndex(
    (value) => value.trim().toLowerCase() === 'total user installs',
  );
  const dailyInstalls = header.findIndex(
    (value) => value.trim().toLowerCase() === 'daily device installs',
  );
  if (totalUserInstalls === -1 && dailyInstalls === -1) {
    throw new Error(`expected a "Total User Installs" or "Daily Device Installs" column, found [${header.join(', ')}]`);
  }
  let newest = null;
  let cumulative = 0;
  let dailySum = 0;
  for (const entry of dataRows) {
    if (totalUserInstalls !== -1) {
      const count = Number.parseInt(entry.row[totalUserInstalls], 10);
      if (Number.isFinite(count) && count > cumulative) cumulative = count;
    }
    if (dailyInstalls !== -1) {
      const count = Number.parseInt(entry.row[dailyInstalls], 10);
      if (Number.isFinite(count)) dailySum += count;
    }
    if (!newest || entry.date > newest) newest = entry.date;
  }
  return { asOf: newest, cumulative, dailySum };
}

async function collectPlay(app, token, bucket, history) {
  const list = await api(
    `${GCS_BASE}/b/${encodeURIComponent(bucket)}/o?prefix=${encodeURIComponent('stats/installs/')}&maxResults=1000`,
    token,
  );
  const items = list.items || [];
  if (process.env.STATS_DEBUG) {
    const names = items.map((item) => decodeURIComponent(item.name)).filter((name) => name.includes(app.androidPackage));
    console.log(`  ${items.length} object(s) in stats/installs/, ${names.length} for this app:`);
    names.slice(0, 12).forEach((name) => console.log(`    ${name}`));
    if (names.length > 12) console.log(`    ... and ${names.length - 12} more`);
  }
  const pattern = new RegExp(`^stats/installs/installs_${app.androidPackage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_(\\d{6})_overview\\.csv$`);
  const monthly = items
    .map((item) => ({ name: decodeURIComponent(item.name), mediaLink: item.mediaLink }))
    .filter((item) => pattern.test(item.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!monthly.length) {
    console.log(`  no installs exports for ${app.androidPackage} yet; skipping Android this run`);
    return history;
  }
  // Accumulate per-month sums into history instead of recomputing a total
  // from the bucket each run: Google does not document a retention period
  // for these files (and has deleted other report types before), so a pruned
  // month must not shrink the public counter. Months still present are
  // refreshed each run, which also picks up Play's late corrections to the
  // previous month; months that vanish keep their recorded sum.
  const months = history.months || {};
  for (const file of monthly) {
    const csv = await downloadBytes(file.mediaLink, token);
    const parsed = parsePlayInstalls(csv);
    if (process.env.STATS_DEBUG) {
      console.log(`  --- ${file.name} ---`);
      csv.split('\n').filter(Boolean).forEach((line) => console.log(`  ${line}`));
      console.log(`  parsed cumulative=${parsed.cumulative} dailySum=${parsed.dailySum} asOf=${parsed.asOf}`);
    }
    const monthKey = file.name.match(/_(\d{6})_overview\.csv$/)[1];
    months[monthKey] = {
      dailySum: parsed.dailySum,
      cumulative: parsed.cumulative,
      asOf: parsed.asOf,
    };
  }
  history.months = months;
  const totals = playTotalsFromMonths(months);
  history.totalUserInstalls = totals.total;
  history.androidMetric = totals.metric;
  history.asOf = totals.asOf;
  return history;
}

// Pure helper so selftest can exercise the accumulation without network.
function playTotalsFromMonths(months) {
  let cumulative = 0;
  let dailySum = 0;
  let asOf = null;
  for (const month of Object.values(months)) {
    if (month.cumulative > cumulative) cumulative = month.cumulative;
    dailySum += month.dailySum;
    // (a bare > null coerces the string to NaN and never fires)
    if (!asOf || (month.asOf && month.asOf > asOf)) asOf = month.asOf;
  }
  // "Total User Installs" is preferred when the store actually populates it;
  // the summed daily installs are the fallback because the cumulative column
  // reads 0 in these exports.
  return {
    total: cumulative > 0 ? cumulative : dailySum,
    metric: cumulative > 0 ? 'total-user-installs' : 'summed-daily-device-installs',
    asOf,
  };
}

// ---------------------------------------------------------------------------
// History + public output
// ---------------------------------------------------------------------------

function loadHistory() {
  if (!existsSync(HISTORY_PATH)) return { apps: {} };
  return JSON.parse(readFileSync(HISTORY_PATH, 'utf8'));
}

function saveHistory(history) {
  mkdirSync(dirname(HISTORY_PATH), { recursive: true });
  writeFileSync(HISTORY_PATH, `${JSON.stringify(history, null, 2)}\n`);
}

function writeOutput(history, generatedAt) {
  const apps = {};
  for (const [slug, app] of Object.entries(APPS)) {
    const record = history.apps[slug] || {};
    apps[slug] = {
      name: app.name,
      ios: record.ios ? appleTotal(record.ios) : null,
      android: record.android && record.android.totalUserInstalls > 0 ? record.android.totalUserInstalls : null,
    };
  }
  const output = {
    generatedAt,
    apps,
    source: 'App Store Connect and Google Play Console reporting. The apps themselves collect nothing.',
  };
  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  writeFileSync(OUTPUT_PATH, `${JSON.stringify(output, null, 2)}\n`);
  return output;
}

// ---------------------------------------------------------------------------
// Offline self-test against fixtures
// ---------------------------------------------------------------------------

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`selftest failed: ${label}: expected ${expected}, got ${actual}`);
  }
}

function selftest() {
  // Fixtures are read as buffers and run through the same decodeText the
  // downloads use, so an encoding regression fails here, not in production.
  const appleCsv = decodeText(readFileSync(resolve(FIXTURES_PATH, 'app-store-downloads.csv')));
  const perDate = parseAppleDownloads(appleCsv);
  assertEqual(Object.keys(perDate).length, 3, 'apple fixture dates');
  assertEqual(perDate['2026-08-12'], 45, 'apple fixture 2026-08-12 downloads');
  assertEqual(perDate['2026-08-13'], 15, 'apple fixture 2026-08-13 downloads');
  assertEqual(perDate['2026-08-14'], 1, 'apple fixture first-time download row');

  const history = { dates: {}, processedInstances: [] };
  mergeAppleDates(history, perDate, '2026-08-14');
  mergeAppleDates(history, { '2026-08-13': 18 }, '2026-08-15');
  assertEqual(history.dates['2026-08-13'].count, 18, 'newer processingDate wins');
  mergeAppleDates(history, { '2026-08-13': 10 }, '2026-08-14');
  assertEqual(history.dates['2026-08-13'].count, 18, 'older processingDate ignored');
  assertEqual(appleTotal(history), 45 + 18 + 1, 'apple total sums dates');

  const playCsv = decodeText(readFileSync(resolve(FIXTURES_PATH, 'play-installs-overview.csv')));
  const play = parsePlayInstalls(playCsv);
  assertEqual(play.asOf, '2026-11-28', 'play fixture newest date');
  assertEqual(play.cumulative, 1234, 'play fixture cumulative total');
  assertEqual(play.dailySum, 26, 'play fixture summed daily installs');

  const playLegacyCsv = decodeText(readFileSync(resolve(FIXTURES_PATH, 'play-installs-legacy.csv')));
  const playLegacy = parsePlayInstalls(playLegacyCsv);
  assertEqual(playLegacy.cumulative, 0, 'legacy play fixture has no cumulative column');
  assertEqual(playLegacy.dailySum, 30, 'legacy play fixture summed installs');

  // Accumulation: a pruned month must not shrink the counter; the cumulative
  // column stays preferred the moment Play populates it.
  const months = {
    '202608': { dailySum: 1, cumulative: 0, asOf: '2026-08-31' },
    '202609': { dailySum: 9, cumulative: 0, asOf: '2026-09-30' },
    '202612': { dailySum: 3, cumulative: 0, asOf: '2026-12-04' },
  };
  const emptyColumns = playTotalsFromMonths(months);
  assertEqual(emptyColumns.total, 13, 'accumulated total sums stored months');
  assertEqual(emptyColumns.metric, 'summed-daily-device-installs', 'metric with dead cumulative column');
  assertEqual(emptyColumns.asOf, '2026-12-04', 'accumulated asOf is newest month');
  months['202610'] = { dailySum: 5, cumulative: 500, asOf: '2026-10-31' };
  assertEqual(playTotalsFromMonths(months).total, 500, 'populated cumulative column wins');
  assertEqual(playTotalsFromMonths(months).metric, 'total-user-installs', 'metric switches to cumulative');
  const summedOnly = playTotalsFromMonths({
    '202608': { dailySum: 1, cumulative: 0, asOf: '2026-08-31' },
    '202612': { dailySum: 3, cumulative: 0, asOf: '2026-12-04' },
  });
  assertEqual(summedOnly.total, 4, 'fallback sums only recorded months');

  console.log('selftest passed');
}

// ---------------------------------------------------------------------------
// Manual Apple backfill (ONE_TIME_SNAPSHOT)
//
// The nightly ONGOING request only covers data from its creation date, and
// report instances disappear from Apple's side after ~35 days. A
// ONE_TIME_SNAPSHOT request is the documented way to get "as far back as is
// available". Two steps, because Apple takes 1-2 days to generate the
// reports:
//
//   node scripts/collect-store-stats.mjs --apple-snapshot   # create, then wait
//   node scripts/collect-store-stats.mjs --apple-ingest      # merge into history
//
// Both need the same ASC_* env vars as the nightly run; the snapshot creation
// additionally needs an Admin-role key (the nightly Sales and Reports key
// cannot create requests). --apple-ingest merges per-date counts into
// store-stats-history.json; commit the result and the next run (or Pages
// deploy) publishes it. Never rewrites a date the ONGOING path recorded
// unless the snapshot's processingDate is newer, so it can only add detail.
// ---------------------------------------------------------------------------

async function appleSnapshot(app, token) {
  const created = await fetch(`${ASC_BASE}/analyticsReportRequests`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      data: {
        type: 'analyticsReportRequests',
        attributes: { accessType: 'ONE_TIME_SNAPSHOT' },
        relationships: { app: { data: { type: 'apps', id: app.iosId } } },
      },
    }),
  });
  // Apple answers a duplicate snapshot with 409 "You already have such an
  // entity" -- if so the app's existing requests are listed instead.
  if (created.status === 409) {
    const requests = await apiAll(`/apps/${app.iosId}/analyticsReportRequests?limit=200`, token);
    const snapshot = requests.find((r) => (r.attributes || {}).accessType === 'ONE_TIME_SNAPSHOT');
    if (!snapshot) throw new Error('snapshot creation returned 409 but no snapshot request is listed');
    return snapshot.id;
  }
  if (!created.ok) {
    throw new Error(`could not create ONE_TIME_SNAPSHOT request: ${created.status} ${await created.text()}`);
  }
  const body = await created.json();
  return body.data.id;
}

async function appleIngest(app, token, requestId, iosRecord) {
  const reports = await apiAll(`/analyticsReportRequests/${requestId}/reports?limit=200`, token);
  console.log(`  ${reports.length} report(s): ${reports.map((r) => `${r.attributes.name} [${r.attributes.category}]`).join('; ') || 'none'}`);
  const report = pickDownloadsReport(reports);
  if (!report) {
    console.log('  no App Downloads report in the snapshot yet; try again later');
    return iosRecord;
  }
  const instances = await apiAll(`/analyticsReports/${report.id}/instances?limit=200&filter[granularity]=DAILY`, token);
  console.log(`  report: ${report.attributes.name} [${report.attributes.category}], ${instances.length} daily instance(s)`);
  const perDate = {};
  let downloaded = 0;
  for (const instance of instances) {
    const processingDate = (instance.attributes || {}).processingDate;
    const segments = await apiAll(`/analyticsReportInstances/${instance.id}/segments?limit=200`, token);
    for (const segment of segments) {
      const url = (segment.attributes || {}).url;
      if (!url) continue;
      const csv = await downloadBytes(url);
      Object.assign(perDate, mergePerDate(perDate, parseAppleDownloads(csv)));
      downloaded += 1;
    }
    // The snapshot's own processingDate represents this pull; reuses the same
    // newest-wins merge as the nightly path.
    mergeAppleDates(iosRecord, perDate, processingDate);
  }
  console.log(`  merged ${Object.keys(perDate).length} date(s) from ${downloaded} segment(s); iOS total now ${appleTotal(iosRecord)}`);
  return iosRecord;
}

async function appleManualMode(mode) {
  const ascToken = appStoreConnectToken();
  if (!ascToken) {
    console.error('--apple-snapshot/--apple-ingest need ASC_KEY_ID, ASC_ISSUER_ID and ASC_PRIVATE_KEY.');
    process.exit(1);
  }
  const history = loadHistory();
  history.apps = history.apps || {};
  for (const [slug, app] of Object.entries(APPS)) {
    console.log(`${app.name}: ${mode === 'snapshot' ? 'creating ONE_TIME_SNAPSHOT request...' : 'ingesting snapshot reports...'}`);
    history.apps[slug] = history.apps[slug] || {};
    history.apps[slug].ios = history.apps[slug].ios || { dates: {}, processedInstances: [] };
    const ios = history.apps[slug].ios;
    if (mode === 'snapshot') {
      ios.snapshotRequestId = await appleSnapshot(app, ascToken);
      console.log(`  snapshot request ${ios.snapshotRequestId} (reports generate in 1-2 days; then run --apple-ingest)`);
    } else {
      const requestId = ios.snapshotRequestId;
      if (!requestId) {
        console.log('  no snapshotRequestId recorded for this app; run --apple-snapshot first');
        continue;
      }
      await appleIngest(app, ascToken, requestId, ios);
    }
  }
  saveHistory(history);
  if (mode === 'ingest') {
    const output = writeOutput(history, new Date().toISOString());
    console.log(JSON.stringify(output, null, 2));
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (process.argv.includes('--selftest')) {
    selftest();
    return;
  }
  if (process.argv.includes('--apple-snapshot')) {
    await appleManualMode('snapshot');
    return;
  }
  if (process.argv.includes('--apple-ingest')) {
    await appleManualMode('ingest');
    return;
  }

  const ascToken = appStoreConnectToken();
  const storageToken = await googleStorageToken().catch((error) => {
    throw error;
  });
  if (!ascToken && !storageToken) {
    console.error(
      'No store credentials found. Set ASC_KEY_ID/ASC_ISSUER_ID/ASC_PRIVATE_KEY ' +
        'for App Store Connect and/or PLAY_STATS_SA_JSON/PLAY_STATS_BUCKET for Google Play.',
    );
    process.exit(1);
  }
  const bucket = process.env.PLAY_STATS_BUCKET;

  const history = loadHistory();
  history.apps = history.apps || {};
  const generatedAt = new Date().toISOString();

  for (const [slug, app] of Object.entries(APPS)) {
    history.apps[slug] = history.apps[slug] || {};

    if (ascToken) {
      console.log(`${app.name}: App Store Connect downloads...`);
      history.apps[slug].ios = await collectApple(app, ascToken, history.apps[slug].ios || { dates: {}, processedInstances: [] });
    } else if (process.env.ASC_KEY_ID) {
      console.log(`${app.name}: incomplete App Store Connect credentials, skipping iOS`);
    }
    if (storageToken && bucket) {
      console.log(`${app.name}: Google Play installs...`);
      history.apps[slug].android = await collectPlay(app, storageToken, bucket, history.apps[slug].android || {});
    } else if (storageToken) {
      console.log(`${app.name}: PLAY_STATS_BUCKET not set, skipping Android`);
    }
  }

  saveHistory(history);
  const output = writeOutput(history, generatedAt);
  console.log(JSON.stringify(output, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
