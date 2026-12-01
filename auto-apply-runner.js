/**
 * Auto-Apply Runner — drives the existing console auto-apply scripts with Playwright,
 * so no more F12 + paste: it injects indeed-auto-apply.js / wellfound-auto-apply.js
 * into the page automatically on every load (that IS the "paste again" step).
 *
 * Usage:
 *   node auto-apply-runner.js indeed login      one-time: visible Chrome opens — log in manually, then close the window
 *   node auto-apply-runner.js indeed            dry run: fills everything, never submits
 *   node auto-apply-runner.js indeed --live     applies for real
 *   node auto-apply-runner.js wellfound [login|--live]
 *
 * Each run picks a random target of 10–25 applications (2 sites ≈ 20–50/day),
 * keeps Chrome visible for manual runs, and stops after the target or 100 minutes.
 */
const path = require('path');
const fs = require('fs');
const { CV, geminiKey, resumePath: RESUME_PATH } = require('./config'); // personal data from .env
const { minimizeBrowserWindows, hideBrowserWindows, SHOW_FLAG } = require('./window-utils');
const { captureExternalUrl } = require('./external-apply'); // capture external URLs, then continue with Easy Apply
const { sendExternalSites } = require('./send-external-sites');
// stealth patches the fingerprint leaks reCAPTCHA uses to flag automation; falls back to plain playwright
let chromium;
try {
  const { addExtra } = require('playwright-extra');
  chromium = addExtra(require('playwright-core').chromium);
  chromium.use(require('puppeteer-extra-plugin-stealth')());
} catch (e) {
  ({ chromium } = require('playwright-core'));
}

// Page reloads (naukri clicking "Next") race the stealth plugin's CDP session and throw
// async rejections outside any await — swallow them so a normal navigation can't kill the run.
process.on('unhandledRejection', (e) => console.log(`[${new Date().toLocaleString()}] unhandledRejection (ignored): ${String(e && e.message || e).split('\n')[0]}`));
process.on('uncaughtException', (e) => console.log(`[${new Date().toLocaleString()}] uncaughtException (ignored): ${String(e && e.message || e).split('\n')[0]}`));

const SITE_ARG = process.argv[2];
const LOGIN_MODE = process.argv.includes('login');
const LIVE = process.argv.includes('--live');
// --scheduled marks a run started by Task Scheduler rather than by hand. Such runs
// wait a random 0-14 minutes before starting and refuse to run outside daytime hours,
// because a burst of applications at exactly HH:00:00, around the clock, is the most
// obviously non-human thing an hourly job can do.
const SCHEDULED = process.argv.includes('--scheduled');
const ACTIVE_FROM = 9;   // 09:00
const ACTIVE_UNTIL = 23; // 23:00 (exclusive)
// Manual runs are visible by default. Scheduled/background runs stay hidden;
// --hide forces hidden mode and --minimize keeps Chrome in the taskbar.
const HIDE_WINDOW = process.argv.includes('--hide');
const MINIMIZE_ONLY = process.argv.includes('--minimize');
const SHOW_WINDOW = process.argv.includes('--show') || LOGIN_MODE || (!SCHEDULED && !HIDE_WINDOW && !MINIMIZE_ONLY);

const SITES = {
  indeed: {
    script: 'indeed-auto-apply.js',
    profile: '.indeed-chrome-profile',
    searches: [
      'https://in.indeed.com/jobs?q=software+engineer&l=Your City%2C+Maharashtra',
    ],
    loginUrl: 'https://in.indeed.com/account/login',
    injectOn: (url) => /indeed\./.test(url),
    // count both real submits and dry-run "would submit" so pacing works in both modes
    submittedRe: /application submitted|would click: "Submit/i,
    storeKey: 'autoApply', // localStorage key the console script uses (seen jobs + submit count)
    dailyCap: 30,
    perRun: 30,
    emailExternalSites: true,
  },
  wellfound: {
    script: 'wellfound-auto-apply.js',
    profile: '.wellfound-chrome-profile',
    // /jobs alone dead-ends at 19 listings; the role pages carry the real inventory
    // (measured 2026-08-12). Same list the console script walks internally.
    searches: [
      'https://wellfound.com/jobs',
      'https://wellfound.com/role/l/software-engineer/india',
      'https://wellfound.com/role/r/software-engineer',
      'https://wellfound.com/role/r/backend-engineer',
      'https://wellfound.com/role/r/full-stack-engineer',
      'https://wellfound.com/role/r/frontend-engineer',
      'https://wellfound.com/role/r/mobile-engineer',
    ],
    loginUrl: 'https://wellfound.com/login',
    // Wellfound's own record of what was submitted. Checked after every live apply:
    // the in-page "Applied" stamp only reflects the DOM the apply flow just touched,
    // so it cannot tell a real submission from one that looked fine and never
    // registered. /jobs/applied redirects here.
    appliedListUrl: 'https://wellfound.com/jobs/applications',
    injectOn: (url) => /wellfound\.com/.test(url),
    submittedRe: /application sent|DRY_RUN — would click/i,
    // The wellfound script manages its own per-day seen-list under its own key
    // (wfAutoApplySeen), so the runner has no key to reset here.
    storeKey: null,
    dailyCap: 50,
    perRun: 10, // 10 per hourly run; the 50/day cap still decides when the day ends
  },
  naukri: {
    script: 'naukri-auto-apply.js',
    // Use the same persisted login as Naukri profile refresh. This avoids showing a
    // Login button again after the one-time login has already been completed.
    profile: '.naukri-chrome-profile',
    searches: [
      'https://www.naukri.com/full-stack-developer-jobs-in-your-city',
    ],
    loginUrl: 'https://www.naukri.com/nlogin/login',
    // inject only on search pages (…-jobs…), never into the job popup the script drives itself
    injectOn: (url) => /naukri\.com\/[^?]*-jobs/.test(url),
    submittedRe: /✅ applied|DRY_RUN — would click/,
    storeKey: 'autoApplyNaukri',
    dailyCap: 30,
    perRun: 30, // up to 30 submitted applications per command and per day
    roleLimit: 30,
    emailExternalSites: true,
    // ~85-90% of Naukri dev listings are "Apply on company site" — follow them
    // onto the employer's own form instead of skipping them.
    externalApply: true,
  },
};

const site = SITES[SITE_ARG];
if (!site) {
  console.log('Usage: node auto-apply-runner.js <indeed|wellfound|naukri> [login|--live] [--show|--hide|--minimize] [--scheduled]');
  process.exit(1);
}

// Hard daily cap per site, tracked across runs in a state file — multiple logons in
// one day resume the count instead of restarting it, and stop dead at the cap.
const DAILY_CAP = site.dailyCap || 50;
const STATE_FILE = path.join(__dirname, `apply-state-${SITE_ARG}.json`);
const todayKey = new Date().toDateString();
let dayState = { date: todayKey, count: 0, roleIndex: 0, roleCount: 0 };
try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8').replace(/^﻿/, ''));
  dayState = {
    date: todayKey,
    count: saved.date === todayKey ? saved.count || 0 : 0,
    roleIndex: Number.isInteger(saved.roleIndex) ? saved.roleIndex : 0,
    roleCount: Number.isInteger(saved.roleCount) ? saved.roleCount : 0,
  };
} catch (e) {}
const saveDayState = () => { try { fs.writeFileSync(STATE_FILE, JSON.stringify(dayState)); } catch (e) {} };
const bumpDayCount = () => { dayState.count++; saveDayState(); };
// per-run target (site.perRun) capped by whatever is left of the daily allowance
const TARGET = Math.min(site.perRun || DAILY_CAP, DAILY_CAP - dayState.count);
// The injected browser counter is cumulative for the day; freeze its threshold for this run.
const INJECTION_LIMIT = site.storeKey ? dayState.count + TARGET : TARGET;
const MAX_RUNTIME_MS = 100 * 60 * 1000;
const MAX_RESTARTS = 8; // browser gets closed and reopened this many times before giving up
const IDLE_ROTATE_MS = 4 * 60 * 1000;

const log = (msg) => console.log(`[${new Date().toLocaleString()}] [${SITE_ARG}] ${msg}`);

// ======== CSV log of every submitted application (created once, appended forever) ========
const CSV_FILE = path.join(__dirname, 'applications.csv');
const EXTERNAL_CSV_FILE = path.join(__dirname, 'external-sites.csv');
const SKILLS = ['JavaScript', 'TypeScript', 'Python', 'Java', 'React', 'Next.js', 'React Native', 'Node.js',
  'Express', 'FastAPI', 'MongoDB', 'PostgreSQL', 'Redis', 'GraphQL', 'WebSockets', 'Docker', 'Kubernetes',
  'GCP', 'AWS', 'CI/CD', 'LangChain', 'LangGraph', 'RAG', 'LLM', 'GenAI', 'Machine Learning', 'MCP', 'Pinecone', 'FAISS'];
const matchSkills = (t) => { const l = t.toLowerCase(); return SKILLS.filter((s) => l.includes(s.toLowerCase())).join('; '); };
const csvRow = (vals) => vals.map((v) => '"' + String(v || '').replace(/"/g, '""').replace(/\s+/g, ' ').trim() + '"').join(',') + '\n';
const EXTERNAL_CSV_HEADERS = ['Site', 'Title', 'Source Job Link', 'Company Apply URL'];
function parseCsvRow(line) {
  const fields = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && quoted && line[i + 1] === '"') {
      field += '"';
      i++;
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      fields.push(field);
      field = '';
    } else {
      field += ch;
    }
  }
  fields.push(field);
  return fields;
}

function ensureExternalCsvSchema() {
  if (!fs.existsSync(EXTERNAL_CSV_FILE)) {
    fs.writeFileSync(EXTERNAL_CSV_FILE, '\ufeff' + csvRow(EXTERNAL_CSV_HEADERS));
    return;
  }

  const content = fs.readFileSync(EXTERNAL_CSV_FILE, 'utf8').replace(/^\ufeff/, '');
  const lines = content.split(/\r?\n/).filter(Boolean);
  if (!lines.length) {
    fs.writeFileSync(EXTERNAL_CSV_FILE, '\ufeff' + csvRow(EXTERNAL_CSV_HEADERS));
    return;
  }

  const first = parseCsvRow(lines[0]);
  if (EXTERNAL_CSV_HEADERS.every((header, i) => first[i] === header)) return;

  const hasOldHeader = first[0] === 'Date' && first[1] === 'Site';
  const dataLines = hasOldHeader ? lines.slice(1) : lines;
  const migrated = dataLines.map((line) => {
    const fields = parseCsvRow(line);
    if (fields.length < 5) throw new Error('Cannot migrate malformed external-sites.csv row.');
    const [dateOrSite, siteOrTitle, titleOrSource, sourceOrExternal, externalOrStatus, status] = fields;
    if (hasOldHeader || /^\d{1,2}\/\d{1,2}\/\d{4}/.test(dateOrSite)) {
      const sourceUrl = sourceOrExternal;
      const oldExternalUrl = externalOrStatus;
      const failedCapture = /capture failed|no company-site button found/i.test(status || '');
      const companyUrl = failedCapture || oldExternalUrl === sourceUrl ? '' : oldExternalUrl;
      return csvRow([siteOrTitle, titleOrSource, sourceUrl, companyUrl]);
    }
    return csvRow([dateOrSite, siteOrTitle, titleOrSource, sourceOrExternal]);
  }).join('');

  fs.writeFileSync(EXTERNAL_CSV_FILE, '\ufeff' + csvRow(EXTERNAL_CSV_HEADERS) + migrated);
}

function logExternalSite(job, externalUrl) {
  ensureExternalCsvSchema();
  const sourceLink = /^https?:\/\//i.test(job.href || job.link || '') ? (job.href || job.link) : '';
  const companyUrl = /^https?:\/\//i.test(externalUrl || '') ? externalUrl : '';
  const rows = fs.readFileSync(EXTERNAL_CSV_FILE, 'utf8').replace(/^\ufeff/, '').split(/\r?\n/).filter(Boolean);
  const duplicate = rows.slice(1).some((line) => {
    const row = parseCsvRow(line);
    return (sourceLink && row[2] === sourceLink) || (companyUrl && row[3] === companyUrl);
  });
  if (duplicate) return;
  fs.appendFileSync(EXTERNAL_CSV_FILE, csvRow([SITE_ARG, job.title, sourceLink, companyUrl]));
}

function logApplication(job) {
  // one-time migration: archive a CSV written before the Job Link column existed
  // Also re-archive when the Verified column was added, so older rows (which carry
  // no verification status) are not silently read as unverified.
  if (fs.existsSync(CSV_FILE)) {
    const header = fs.readFileSync(CSV_FILE, 'utf8').split('\n')[0];
    if (!header.includes('Job Link') || !header.includes('Verified')) {
      fs.renameSync(CSV_FILE, path.join(__dirname, 'applications-old.csv'));
    }
  }
  if (!fs.existsSync(CSV_FILE)) {
    // ﻿ BOM so Excel renders ₹/– correctly
    fs.writeFileSync(CSV_FILE, '﻿' + csvRow(['Date', 'Site', 'Role', 'Company', 'CTC/Salary', 'Skills', 'Job Link', 'Verified', 'Job Description']));
  }
  fs.appendFileSync(CSV_FILE, csvRow([new Date().toLocaleString(), SITE_ARG, job.title, job.company, job.salary, job.skills, job.link, job.verified || 'n/a', job.jd]));
}

// Patch the console script: our DRY_RUN flag, our per-run target, and a busy-guard
// so a second injection while one is still running becomes a no-op.
// The job set lives HERE, in Node, not in the page: wellfound's role/job pages do not
// share localStorage with the /jobs feed across navigations (measured 2026-08-12 — the
// stored list kept resetting to 1), so the script re-opened the same job every cycle.
const seenJobs = new Set(); // /jobs/<id>-slug of every job already opened this run
function buildInjection(extraConfig = {}) {
  const raw = fs
    .readFileSync(path.join(__dirname, site.script), 'utf8')
    .replace(/DRY_RUN: true/, `DRY_RUN: ${!LIVE}`)
    .replace(/MAX_APPLICATIONS: \d+/, `MAX_APPLICATIONS: ${INJECTION_LIMIT}`);
  // the console script reads its personal data from window.__APPLY_CONFIG (from .env),
  // so no PII lives in the injected script itself
  return `(async () => {
    if (window.__aaBusy) return; window.__aaBusy = true;
    window.__APPLY_CONFIG = ${JSON.stringify({ CV, geminiKey, seen: [...seenJobs], ...extraConfig })};
    try { await ${raw}
    } finally { window.__aaBusy = false; }
  })()`;
}

(async () => {
  if (SCHEDULED && !LOGIN_MODE) {
    const hour = new Date().getHours();
    if (hour < ACTIVE_FROM || hour >= ACTIVE_UNTIL) {
      log(`Outside active hours (${ACTIVE_FROM}:00-${ACTIVE_UNTIL}:00) — skipping this run.`);
      return;
    }
    const jitterMs = Math.floor(Math.random() * 14 * 60 * 1000);
    log(`Scheduled run: waiting ${Math.round(jitterMs / 60000)} min before starting.`);
    await new Promise((r) => setTimeout(r, jitterMs));
  }
  if (!LOGIN_MODE && TARGET <= 0) {
    log(`Daily cap of ${DAILY_CAP} applications already reached (${dayState.count} today) — exiting.`);
    if (site.emailExternalSites) {
      try { await sendExternalSites(); }
      catch (e) { log('External URL CSV / Gmail failed: ' + e.message); }
    }
    return;
  }
  const launch = () => chromium.launchPersistentContext(path.join(__dirname, site.profile), {
    channel: 'chrome',
    headless: false, // bot checks block headless; headed + minimised instead (same trick as naukri refresh)
    viewport: { width: 1440, height: 1000 },
    args: [
      '--start-maximized',
      '--window-size=1440,1000',
      '--disable-blink-features=AutomationControlled',
      '--disable-backgrounding-occluded-windows', // keep timers full-speed while minimised
      '--disable-renderer-backgrounding',
      '--disable-popup-blocking', // naukri script opens each job in a popup it controls
      // A hidden run launches off-screen, because hiding can only happen once the
      // window exists — measured as a 1-3s flash of "about:blank - Google Chrome"
      // before the hide landed. --show and --minimize need a real on-screen origin
      // (Chrome otherwise reuses the old -32000 bounds saved in the profile).
      // show-windows.js moves a hidden window back into view before showing it.
      !HIDE_WINDOW && (SHOW_WINDOW || MINIMIZE_ONLY || LOGIN_MODE)
        ? '--window-position=0,0'
        : '--window-position=-32000,-32000',
    ],
  });

  // The window used to be parked at -32000,-32000. That hid it, but its taskbar
  // button then "restored" it to coordinates no monitor covers, so the run could
  // never be watched. Minimise instead: same out-of-the-way behaviour, but one
  // click on the taskbar brings it up. Pass --show to leave it on screen.
  // Hiding once at launch was not enough: the naukri script opens a job popup per job,
  // external applies open their own tabs, and each new window appears on screen. Sweep
  // continuously instead, so a run genuinely stays out of sight.
  //
  // The sweep is paused while show-windows.js has set its flag, so bringing the browser
  // up to watch it does not turn into a fight with a timer.
  let sweepTimer = null;
  const tuckAway = async (ctx) => {
    if (LOGIN_MODE || SHOW_WINDOW) return;
    const stow = MINIMIZE_ONLY ? minimizeBrowserWindows : hideBrowserWindows;
    const dir = path.join(__dirname, site.profile);
    const sweep = async () => {
      if (fs.existsSync(SHOW_FLAG)) return; // user asked to see it
      await stow(dir).catch(() => {});
    };
    await new Promise((r) => setTimeout(r, 1200)); // let the window actually exist
    await sweep();
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = setInterval(() => { sweep(); }, 4000);
    sweepTimer.unref?.();
    ctx.once('close', () => { if (sweepTimer) clearInterval(sweepTimer); });
  };

  if (LOGIN_MODE) {
    const ctx = await launch();
    const mainPage = ctx.pages()[0] || (await ctx.newPage());
    await mainPage.goto(site.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    log(`Chrome is open — complete login, CAPTCHA, and 2-step verification for ${SITE_ARG}.`);
    log('Keep it open until the account/profile replaces the Login button, then CLOSE the window.');
    log('The session is saved in the persistent profile and reused on later runs.');
    await new Promise((res) => ctx.on('close', res));
    log('Login window closed. Session saved. Now test with: node auto-apply-runner.js ' + SITE_ARG);
    return;
  }

  log(`Starting. mode=${LIVE ? 'LIVE' : 'DRY RUN'} target=${TARGET} applications, max ${MAX_RUNTIME_MS / 60000} min`);
  const deadline = Date.now() + MAX_RUNTIME_MS;
  let submitted = 0;
  let lastActivity = Date.now();
  let searchIdx = SITE_ARG === 'naukri' ? dayState.roleIndex : 0;
  let roleApplied = SITE_ARG === 'naukri' ? dayState.roleCount : 0;
  if (SITE_ARG === 'naukri' && searchIdx >= site.searches.length) {
    searchIdx = 0;
    roleApplied = 0;
  }
  let pendingJob = null; // details of the job currently being applied to, for the CSV
  const externalQueue = [];              // "Apply on company site" jobs, handled in Node
  const externalRetryAt = new Map();
  // Tabs opened purely to read the site's applied-list. They are on the same origin as
  // the feed, so without this the supervisor would inject the apply script into them.
  const VERIFY_PAGES = new Set();
  const externalSeen = new Set();
  const extStats = { applied: 0, skipped: 0, failed: 0 };
  let searchExhausted = false;

  const isBusy = (p) => p.evaluate('!!window.__aaBusy').catch(() => false);

  async function drainExternalQueue(context) {
    while (site.externalApply && externalQueue.length && Date.now() < deadline) {
      const job = externalQueue[0];
      if (Date.now() < (externalRetryAt.get(job.href) || 0)) return;
      log(`🔗 external: ${job.title}`);
      let res;
      try {
        res = await captureExternalUrl(context, job);
      } catch (e) {
        externalRetryAt.set(job.href, Date.now() + 15000);
        log(`   URL capture will retry: ${String(e.message || e).split('\n')[0]}`);
        return;
      }
      let host = '';
      try { host = new URL(res.externalUrl).hostname.toLowerCase(); } catch (e) {}
      if (!host || /(^|\.)naukri\.com$/.test(host)) {
        externalRetryAt.set(job.href, Date.now() + 30000);
        log('   company URL not resolved yet; will retry.');
        return;
      }

      externalQueue.shift();
      externalRetryAt.delete(job.href);
      lastActivity = Date.now();
      try {
        logExternalSite(job, res.externalUrl);
      } catch (e) {
        log('External URL CSV write failed: ' + e.message);
      }
      log(`   recorded company URL: ${res.externalUrl}`);
      extStats.skipped++;
    }
  }

  /**
   * Look the job up in the site's own applied-list after submitting it.
   * Returns 'verified' | 'missing' | 'unknown' ('unknown' when the check itself could
   * not run, which must never be reported as a failed application).
   * Opens its own tab, registered in VERIFY_PAGES so the apply script is not injected
   * into it, and always closes it.
   */
  /**
   * Every /jobs/<id>-slug currently listed on the site's applied page.
   * Best-effort: an empty list simply means no seeding, never a failed run.
   */
  async function collectAppliedSlugs(context) {
    if (!site.appliedListUrl || !context) return [];
    let page;
    try {
      page = await context.newPage();
      VERIFY_PAGES.add(page);
      await page.goto(site.appliedListUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForFunction(
        () => /Ongoing|Archived|No applications/i.test(document.body.innerText),
        { timeout: 30000 }
      ).catch(() => {});
      await page.waitForTimeout(2500);
      // Applied rows link as /jobs/applications/<applicationId>-<jobId>; the job id is
      // the second number. An earlier version matched /jobs/<digits>, which never fires
      // on this page and silently seeded nothing.
      return await page.evaluate(() =>
        [...new Set([...document.querySelectorAll('a[href*="/jobs/applications/"]')]
          .map((a) => (a.getAttribute('href') || '').match(/\/jobs\/applications\/\d+-(\d+)/))
          .filter(Boolean).map((m) => '/jobs/' + m[1]))]
      );
    } catch (e) {
      log(`  (could not read applied list: ${String(e.message || e).split(String.fromCharCode(10))[0].slice(0, 80)})`);
      return [];
    } finally {
      if (page) { VERIFY_PAGES.delete(page); await page.close().catch(() => {}); }
    }
  }

  async function verifyInAppliedList(job, context) {
    if (!site.appliedListUrl || !job || !context) return 'unknown';
    let page;
    try {
      // The browser context is taken from the caller's page: `ctx` is created inside
      // session() and is not in scope here, which made every verification throw
      // "ctx is not defined" and report a real application as unverified.
      page = await context.newPage();
      VERIFY_PAGES.add(page);
      await page.goto(site.appliedListUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
      // the list is client-rendered; wait for a row to exist rather than a fixed sleep
      await page.waitForFunction(
        () => /Ongoing|Archived|No applications/i.test(document.body.innerText),
        { timeout: 30000 }
      ).catch(() => {});
      await page.waitForTimeout(2500);
      const id = ((job.link || '').match(/\/jobs\/(\d+)/) || [])[1] || '';
      const company = (job.company || '').trim();
      return await page.evaluate(([id, company]) => {
        const html = document.body.innerHTML;
        const text = document.body.innerText;
        if (!/Ongoing|Archived|No applications/i.test(text)) return 'unknown'; // page never rendered
        // The job id is the strongest signal; the company name is the fallback for
        // rows that link by slug only.
        if (id && html.includes(id)) return 'verified';
        // Plain substring match: a company name is literal text, and building a
        // regex from it only invited escaping bugs.
        if (company.length > 2 && text.toLowerCase().includes(company.toLowerCase())) return 'verified';
        if (!id && !company) return 'unknown'; // nothing to match on
        return 'missing';
      }, [id, company]);
    } catch (e) {
      // Say why. A bare "unavailable" gave no way to tell a slow page from a tab that
      // had been closed out from under the check.
      log(`  (verification error: ${String(e.message || e).split('\n')[0].slice(0, 90)})`);
      return 'unknown';
    } finally {
      if (page) { VERIFY_PAGES.delete(page); await page.close().catch(() => {}); }
    }
  }

  // Every full navigation wipes window.__aaBusy, so a page that keeps navigating
  // (role/* search pages navigate on every job click) used to get a fresh script
  // injected each time — four instances raced, and the human-pace delay vanished.
  // Throttle repeated injections per tab; separate tabs (e.g. Indeed SmartApply)
  // must not suppress each other's first injection.
  const lastInject = new WeakMap();
  const redirectCaptures = new WeakSet();
  const inject = async (page, force = false) => {
    if (!force && Date.now() - (lastInject.get(page) || 0) < 20000) return;
    lastInject.set(page, Date.now());
    const config = SITE_ARG === 'naukri'
      ? { roleApplied, roleMaxApplications: site.roleLimit }
      : {};
    await page.evaluate(buildInjection(config)).catch(() => {}); // navigation mid-run is normal
  };

  function wire(page) {
    // Clicking Indeed Apply or an external handoff can open a company-domain tab.
    // Record that redirect once, close it, and leave the search page running.
    const captureRedirect = async () => {
      if (SITE_ARG !== 'indeed' || !pendingJob || redirectCaptures.has(page)) return;
      redirectCaptures.add(page);
      try {
        await new Promise((r) => setTimeout(r, 2500));
        const url = page.url();
        if (!/^https?:\/\//i.test(url)) return;
        let host = '';
        try { host = new URL(url).hostname.toLowerCase(); } catch { return; }
        if (/(^|\.)indeed\.com$/.test(host) || host === 'smartapply.indeed.com') return;
        if (/(^|\.)google\.com$/.test(host) || /(^|\.)accounts\.google/.test(host)) return;
        try { logExternalSite(pendingJob, url); }
        catch (e) { log('External URL CSV write failed: ' + e.message); }
        log(`   skipped external: ${url}`);
        extStats.skipped++;
        pendingJob = null;
        const isMainSearchPage = page.context().pages()[0] === page;
        if (isMainSearchPage) {
          await page.goto(site.searches[searchIdx], { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        } else {
          await page.close().catch(() => {});
          const searchPage = page.context().pages()[0];
          if (searchPage && site.injectOn(searchPage.url())) {
            const resumeDeadline = Date.now() + 10000;
            while (Date.now() < resumeDeadline && await isBusy(searchPage)) {
              await new Promise((r) => setTimeout(r, 250));
            }
            if (!(await isBusy(searchPage))) await inject(searchPage, true);
          }
        }
      } finally {
        redirectCaptures.delete(page);
      }
    };
    page.on('domcontentloaded', captureRedirect);

    page.on('console', (msg) => {
      const text = msg.text();
      if (!/auto-apply/.test(text)) return;
      lastActivity = Date.now();
      const clean = text.replace(/%c\[auto-apply\]\s*\S*/, '').trim();
      log('  ' + clean.slice(0, 160));
      if ((SITE_ARG === 'naukri' || SITE_ARG === 'indeed') && /^No more pages\./.test(clean)) {
        searchExhausted = true;
      }
      if (SITE_ARG === 'naukri' && /^ROLE_LIMIT_REACHED$/.test(clean)) {
        searchExhausted = true;
      }

      // snapshot the wizard whenever it can't proceed, so the blocking field is visible
      if (/no Continue\/Submit button found|no Send button found/.test(clean)) {
        page.screenshot({ path: path.join(__dirname, `blocked-step-${SITE_ARG}.png`) }).catch(() => {});
      }

      // "▶ Applying: <title> @ <company>" (wellfound) / "▶ Opening: <title>" (indeed)
      const m = clean.match(/▶ (?:Applying|Opening)[^:]*: (.+)/);
      if (m) {
        const [main, link, cardSalary] = m[1].split(' | ');
        const atParts = main.split(' @ ');
        const company = atParts.length > 1 ? atParts.pop() : ''; // company is after the LAST ' @ ' — titles may contain '@'
        const title = atParts.join(' @ ');
        // Key on the numeric job id alone. Keying on the full slug meant an id seeded
        // from the applied list (/jobs/4662968) never matched a feed link
        // (/jobs/4662968-software-engineer), so seeding had no effect.
        const idm = (link || main).match(/\/jobs\/(\d+)/);
        const slug = idm ? '/jobs/' + idm[1] : undefined;
        if (slug) seenJobs.add(slug); // page storage is wiped across navigations; Node keeps it
        pendingJob = { title: title.trim(), company: (company || '').replace(/^\?$/, '').trim(), link: (link || '').trim(), salary: (cardSalary || '').trim(), skills: '', jd: '' };
        // scrape details once the job pane/description has rendered
        setTimeout(() => {
          page.evaluate(() => {
            const q = (s) => document.querySelector(s)?.textContent?.trim() || '';
            return {
              company: (document.body.innerText.match(/Apply to (.{2,60})/) || [])[1]?.trim() ||
                q('[data-testid="inlineHeader-companyName"]') || q('[data-company-name]') || q('a[href^="/company/"]'),
              salary: q('#salaryInfoAndJobType') || q('[data-testid*="salary" i]') ||
                (document.body.innerText.match(/(?:₹|\$)\s?[\d,.]+(?:\s?-\s?(?:₹|\$)?[\d,.]+)?[^\n]{0,30}/) || [''])[0],
              jd: (q('#jobDescriptionText') || q('[class*="jobDescription" i]') || q('[class*="description" i]')).slice(0, 1200),
            };
          }).then((d) => {
            if (!d || !pendingJob) return;
            pendingJob.company = pendingJob.company || d.company;
            pendingJob.salary = pendingJob.salary || d.salary;
            pendingJob.jd = d.jd;
            pendingJob.skills = matchSkills(pendingJob.title + ' ' + d.jd);
          }).catch(() => {});
        }, SITE_ARG === 'indeed' ? 6000 : 2000); // indeed pane loads slower; wellfound modal closes fast
      }

      // "🔗 EXTERNAL | <title> | <href>" — record it and skip the company form,
      // while the in-page script continues searching for Easy Apply jobs.
      const ext = clean.match(/🔗 EXTERNAL \| (.+) \| (\S+)/);
      if (ext && !externalSeen.has(ext[2])) {
        externalSeen.add(ext[2]);
        externalQueue.push({ title: ext[1].trim(), href: ext[2].trim() });
      }

      const noIndeedApply = clean.match(/📄 NO INDEED APPLY \| (.+) \| (\S+)/);
      if (SITE_ARG === 'indeed' && noIndeedApply) {
        const job = { title: noIndeedApply[1].trim(), href: noIndeedApply[2].trim() };
        try {
          logExternalSite(job, '');
          log(`   recorded Indeed job URL: ${job.href}`);
        } catch (e) {
          log('Indeed job URL CSV write failed: ' + e.message);
        }
      }

      if (site.submittedRe.test(text)) {
        submitted++;
        if (SITE_ARG === 'naukri') {
          roleApplied++;
          if (LIVE) {
            dayState.roleIndex = searchIdx;
            dayState.roleCount = roleApplied;
            saveDayState();
          }
          if (roleApplied >= site.roleLimit) {
            log(`${site.roleLimit} applications reached for this role; switching to the next role.`);
            searchExhausted = true;
          }
        }
        log(`==> ${submitted}/${TARGET} this run (${dayState.count + (LIVE ? 1 : 0)}/${DAILY_CAP} today)`);
        if (LIVE) { // dry runs don't pollute the CSV or the daily count
          bumpDayCount();
          const job = pendingJob || { title: 'unknown' };
          // Verify against the site's own applied-list before writing the CSV row, so
          // the CSV records what actually registered rather than what we hoped did.
          verifyInAppliedList(job, page.context()).then((v) => {
            job.verified = v;
            if (v === 'verified') log(`  ✔ verified — job is in ${SITE_ARG}'s applied list`);
            else if (v === 'missing') log(`  ❌ NOT in ${SITE_ARG}'s applied list — the submission did not register`);
            else log('  ? verification unavailable — CSV row marked unverified');
            try { logApplication(job); } catch (e) { log('CSV write failed: ' + e.message); }
          });
        }
        pendingJob = null;
      }
    });
    page.on('load', async () => {
      if (VERIFY_PAGES.has(page)) return; // verification tab: same origin, must stay untouched
      if (!site.injectOn(page.url())) return;
      lastActivity = Date.now();
      // daily reset of the console script's submit counter (persists in localStorage)
      if (site.storeKey) {
        await page.evaluate(([key, today]) => {
          try {
            const s = JSON.parse(localStorage.getItem(key) || '{}');
            if (s.day !== today) {
              s.day = today; s.submitted = 0; s.applied = 0;
              s.seen = (s.seen || []).slice(-2000);
              s.seenDry = (s.seenDry || []).slice(-2000); // dry runs keep their own list
              localStorage.setItem(key, JSON.stringify(s));
            }
          } catch (e) {}
        }, [site.storeKey, new Date().toDateString()]).catch(() => {});
      }
      await inject(page, true);
    });
  }

  // One browser session. Returns as soon as it stops making progress (searches
  // exhausted, page wedged, crash) — the caller then closes and reopens the browser.
  async function session() {
  const ctx = await launch();
  await tuckAway(ctx);

  // Seed the seen-list from the site's own applied list. The in-page list lives in
  // localStorage that wellfound's role/job pages do not share across navigations, and
  // Node's copy resets whenever the browser is reopened — so a restarted run walked
  // straight back into jobs it had already applied to (observed re-opening the Edmo
  // job it applied to 20 minutes earlier). Those cost a full cycle each and produce
  // no application, which then trips the "3 fruitless cycles" restart, which resets
  // the list again. Seeding from the authoritative list breaks that loop.
  if (site.appliedListUrl && !LOGIN_MODE) {
    const before = seenJobs.size;
    const found = await collectAppliedSlugs(ctx);
    for (const slug of found) seenJobs.add(slug);
    if (seenJobs.size > before) log(`Seeded ${seenJobs.size - before} already-applied jobs from ${site.appliedListUrl}`);
  }
  const mainPage = ctx.pages()[0] || (await ctx.newPage());
  searchIdx = 0;
  lastActivity = Date.now();
  let fruitless = 0;            // consecutive script cycles that applied to nothing
  let submittedAtCycle = submitted;
  try {
  ctx.pages().forEach(wire);
  ctx.on('page', wire);

  await mainPage.goto(site.searches[searchIdx], { waitUntil: 'domcontentloaded', timeout: 60000 });
  // not logged in? every flow needs a session — bail with a clear message
  await mainPage.waitForTimeout(8000);
  const bodyText = await mainPage.evaluate('document.body.innerText.slice(0, 3000)').catch(() => '');
  if (/sign in|log in to continue|create an account|verify you are human/i.test(bodyText) && !/sign out/i.test(bodyText)) {
    log('WARNING: page looks logged-out or bot-checked. If runs keep finding 0 jobs, run: node auto-apply-runner.js ' + SITE_ARG + ' login');
  }
  await inject(mainPage);

  // Supervisor: re-inject the search tab when idle, close finished form tabs,
  // rotate searches on inactivity, stop on target/time.
  while (submitted < TARGET && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, SITE_ARG === 'naukri' || SITE_ARG === 'indeed' ? 5000 : 45000));

    const pages = ctx.pages();
    let anyBusy = false;
    for (const p of pages) {
      // A verification tab is same-origin with the feed, so both close-rules below
      // match it. Closing it mid-check made verifyInAppliedList() throw and report
      // "verification unavailable" for an application that had in fact registered.
      if (VERIFY_PAGES.has(p)) continue;
      if (await isBusy(p)) anyBusy = true;
      // Close an Indeed Easy Apply tab only after its injected form flow has ended.
      const url = p.url();
      const isIndeedEasyApplyTab = SITE_ARG === 'indeed' &&
        (/smartapply\.indeed\.com/i.test(url) || /indeedapply|\/apply(?:\/|[?#]|$)/i.test(url));
      const isApplyTab = isIndeedEasyApplyTab || /smartapply|\/apply/i.test(url);
      if (p !== mainPage && isApplyTab && !(await isBusy(p))) {
        await p.close().catch(() => {});
      }
      // live mode: after submit the form tab returns to search — close that duplicate search tab
      if (p !== mainPage && site.injectOn(p.url()) && !/smartapply|\/apply/.test(p.url()) && !(await isBusy(p))) {
        await p.close().catch(() => {});
      }
    }

    // Capture external handoffs, but never fill or submit company-site forms.
    // never drive the browser at the same time.
    if (!anyBusy) await drainExternalQueue(ctx);

    if (!anyBusy) {
      if (searchExhausted || Date.now() - lastActivity > IDLE_ROTATE_MS) {
        searchExhausted = false;
        searchIdx++;
        if (SITE_ARG === 'naukri') {
          roleApplied = 0;
          if (searchIdx >= site.searches.length) {
            searchIdx = 0;
            if (LIVE) {
              dayState.roleIndex = 0;
              dayState.roleCount = 0;
              saveDayState();
            }
            log('All Naukri role searches exhausted for this sequence.');
            break;
          }
          if (LIVE) {
            dayState.roleIndex = searchIdx;
            dayState.roleCount = 0;
            saveDayState();
          }
        } else if (searchIdx >= site.searches.length) {
          log('All searches exhausted for today.');
          break;
        }
        log(`Rotating to next search: ${site.searches[searchIdx]}`);
        lastActivity = Date.now();
        await mainPage.goto(site.searches[searchIdx], { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      } else {
        // Re-injecting forever in a wedged browser looks like progress but isn't:
        // a bot-check, a dead SPA or a stale session produce the same "script ran,
        // applied nothing" cycle every time. After 3 fruitless cycles, hand back to
        // the caller so the browser is closed and reopened fresh.
        if (submitted === submittedAtCycle) {
          if (++fruitless >= 3) {
            log('No applications in 3 script cycles — closing the browser and reopening.');
            return;
          }
        } else { fruitless = 0; submittedAtCycle = submitted; }
        await inject(mainPage); // continue with next job on this page
      }
    }
  }
  } finally {
    if (site.externalApply && externalQueue.length) {
      while (Date.now() < deadline && await isBusy(mainPage)) {
        await new Promise((r) => setTimeout(r, 500));
      }
      externalRetryAt.clear();
      await drainExternalQueue(ctx);
    }
    await ctx.close().catch(() => {});
  }
  }

  // Close-and-reopen loop: a session that ends early (feed exhausted, tab wedged,
  // browser crash) costs a fresh browser, not the run. `submitted` and `deadline`
  // live outside, so restarts resume toward the same 30 rather than starting over.
  for (let attempt = 1; submitted < TARGET && Date.now() < deadline; attempt++) {
    if (attempt > 1) log(`↻ Reopening browser (attempt ${attempt}/${MAX_RESTARTS}) — ${submitted}/${TARGET} done so far`);
    try {
      await session();
    } catch (e) {
      const msg = String(e && e.message || e).split('\n')[0];
      log('session ended with an error: ' + msg);
      // A previous Chrome still holding the profile is a wait-it-out problem, not a
      // dead run — don't spend one of the 8 restarts (and 8 of them burned in 2 min).
      if (/already in use|Opening in existing browser/i.test(msg)) {
        attempt--;
        log('profile still locked by another Chrome — waiting 30s');
        await new Promise((r) => setTimeout(r, 30000));
        continue;
      }
    }
    if (submitted >= TARGET || Date.now() >= deadline) break;
    if (attempt >= MAX_RESTARTS) { log(`Stopping after ${MAX_RESTARTS} browser restarts — no more jobs to apply to.`); break; }
    await new Promise((r) => setTimeout(r, 15000)); // let the profile lock clear before relaunching
  }

  if (site.externalApply && externalQueue.length && Date.now() < deadline) {
    let captureContext;
    try {
      captureContext = await launch();
      externalRetryAt.clear();
      await drainExternalQueue(captureContext);
    } catch (e) {
      log('Could not finish capturing company-site URLs: ' + String(e.message || e).split('\n')[0]);
    } finally {
      if (captureContext) await captureContext.close().catch(() => {});
    }
  }

  if (site.emailExternalSites) {
    log('Run complete; sending the external job URL list to the configured Gmail recipient.');
    try { await sendExternalSites(); }
    catch (e) { log('External URL CSV / Gmail failed: ' + e.message); }
  }
  log(`Finished: ${submitted}/${TARGET} applications ${LIVE ? 'submitted' : 'simulated (dry run)'}.`);
  if (site.externalApply) {
    log(`External (company site): ${extStats.applied} applied, ${extStats.skipped} skipped (account required / not a form), ` +
        `${extStats.failed} failed, ${externalQueue.length} left in queue.`);
  }
})().catch((e) => { log('FATAL: ' + e.message.split('\n')[0]); process.exit(1); });
