/**
 * Naukri Profile Refresh — toggles a trailing "." on the resume headline
 * so the profile counts as "updated" every run.
 *
 * Hourly:  Windows Task Scheduler runs:  node naukri-profile-refresh.js   (off-screen Chrome)
 * Debug:   node naukri-profile-refresh.js login                           (visible Chrome window)
 *
 * Login is automatic: if the Naukri session is gone, it signs in with the
 * Google account below. State lives in the headline itself — trailing dots
 * cycle each run: "" → "." → ".." → "" → ...
 *
 * Also re-uploads the resume PDF whenever the "Uploaded on" date shown on
 * the profile is not today's date.
 */
const { chromium } = require("playwright-core");
const path = require("path");
const fs = require("fs");
const { naukriProfileUrl, resumePath } = require("./config"); // profile URL and resume come from .env, never hard-coded
const { nextHeadline, uploadedToday } = require("./naukri-helpers");
const {
  minimizeBrowserWindows,
  hideBrowserWindows,
  SHOW_FLAG,
} = require("./window-utils");

const PROFILE_URL = naukriProfileUrl;
const LOGIN_URL = `https://www.naukri.com/nlogin/login?URL=${PROFILE_URL}`;

const PROFILE_DIR = path.join(__dirname, ".naukri-chrome-profile");
const LOG_FILE = path.join(__dirname, "naukri-refresh.log");
const ERROR_SHOT = path.join(__dirname, "naukri-refresh-error.png");
const RESUME_PATH = resumePath; // set RESUME_FILE in .env to change which PDF is uploaded
const LOGIN_MODE = process.argv[2] === "login";
// Re-upload the CV even when the profile already shows today's date — needed when
// you swap in a different PDF, since the date check alone would skip it.
const FORCE_CV = process.argv.includes("--force-cv");
// Hidden by default so an hourly run never flashes a window; --minimize keeps it in
// the taskbar, --show leaves it on screen. `node show-windows.js refresh` brings it back.
const HIDE_WINDOW = process.argv.includes("--hide");
const MINIMIZE_ONLY = process.argv.includes("--minimize");
const SHOW_WINDOW = process.argv.includes("--show") || (!HIDE_WINDOW && !MINIMIZE_ONLY) || LOGIN_MODE;

const log = (msg) => {
  const line = `[${new Date().toLocaleString()}] ${msg}`;
  console.log(line);
  fs.appendFileSync(LOG_FILE, line + "\n");
};

const onProfile = (url) => url.pathname.startsWith("/mnjuser");

async function manualLogin(ctx, page) {
  log("Session expired — Google login must be completed manually.");
  await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 60000 });

  const googleBtn = page
    .locator('.socialbtn.google, [class*="socialbtn"][class*="google"]')
    .first();
  await googleBtn.waitFor({ timeout: 20000 }).catch(() => {});
  if (await googleBtn.isVisible().catch(() => false)) await googleBtn.click();

  log("Complete Google sign-in, CAPTCHA, and any 2-step prompt in Chrome.");
  log("After your account avatar/profile replaces the Login button, CLOSE the window once.");
  await new Promise((resolve) => ctx.once("close", resolve));
  log("Login window closed — persistent Naukri session saved.");
}

if (!fs.existsSync(path.join(__dirname, ".env"))) {
  console.error("[config] .env missing — copy .env.example to .env and fill it in.");
  process.exit(1);
}
if (!fs.existsSync(RESUME_PATH)) {
  console.error(`[config] resume file missing: ${RESUME_PATH}`);
  process.exit(1);
}

(async () => {
  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    channel: "chrome",
    headless: false, // naukri's Akamai bot-check blocks headless; minimised headed instead
    viewport: { width: 1440, height: 1000 },
    // --window-position pins an on-screen origin; the profile still carries the old
    // -32000 bounds, which would otherwise make a restored window invisible.
    args: [
      "--start-maximized",
      "--window-size=1440,1000",
      "--disable-blink-features=AutomationControlled",
      // Hidden runs launch off-screen so the window never appears at all: hiding can
      // only happen after the window exists, which showed up as a 1-3s flash of
      // "about:blank - Google Chrome" on every hourly run. --show/--minimize/login
      // need a real on-screen origin instead, and show-windows.js moves a hidden
      // window back into view before showing it.
      !HIDE_WINDOW && (SHOW_WINDOW || MINIMIZE_ONLY || LOGIN_MODE)
        ? "--window-position=0,0"
        : "--window-position=-32000,-32000",
    ],
  });
  // Hidden rather than parked at -32000,-32000: off-screen made the taskbar button
  // useless, because "restoring" put the window back where no monitor reaches.
  // Pass --show to keep it on screen, --minimize to leave it in the taskbar.
  //
  // Swept on a timer, not hidden once: Chrome can take longer than a single delay to
  // put its window up, and the Google sign-in opens a further window part-way through
  // a run — either of those would otherwise sit visible for the rest of the run.
  // Paused while show-windows.js has set its flag, so it never fights a window you
  // deliberately brought up.
  let hideTimer = null;
  if (!LOGIN_MODE && (HIDE_WINDOW || MINIMIZE_ONLY)) {
    const stow = MINIMIZE_ONLY ? minimizeBrowserWindows : hideBrowserWindows;
    const sweep = () => {
      if (fs.existsSync(SHOW_FLAG)) return;
      stow(PROFILE_DIR).catch(() => {});
    };
    setTimeout(sweep, 1200);
    hideTimer = setInterval(sweep, 3000);
    hideTimer.unref?.(); // never hold the process open on this alone
    ctx.once("close", () => clearInterval(hideTimer));
  }
  let page = ctx.pages()[0] || (await ctx.newPage());

  try {
    await page.goto(LOGIN_MODE ? LOGIN_URL : PROFILE_URL, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });

    if (LOGIN_MODE) {
      await manualLogin(ctx, page);
      return;
    }

    if (!onProfile(new URL(page.url()))) {
      throw new Error(
        'Naukri session expired. Run "node naukri-profile-refresh.js login" and complete Google sign-in manually.',
      );
    }
    // login may land on /mnjuser/homepage — make sure we're on the profile itself
    if (!/\/mnjuser\/profile/.test(page.url())) {
      await page.goto(PROFILE_URL, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
    }

    // Resume headline widget → pencil icon → textarea → save
    const editIcon = page.locator(
      '#lazyResumeHead span.edit.icon, [data-ga-track*="resumeHeadline"] .edit',
    );
    await editIcon.first().waitFor({ timeout: 30000 });
    await editIcon.first().click();

    const textarea = page.locator("#resumeHeadlineTxt");
    await textarea.waitFor({ timeout: 15000 });
    const current = (await textarea.inputValue()).trimEnd();
    const dots = current.length - current.replace(/\.+$/, "").length;
    const updated = nextHeadline(current);

    await textarea.fill(updated);
    await page
      .getByRole("button", { name: /^save$/i })
      .first()
      .click();
    await textarea.waitFor({ state: "hidden", timeout: 15000 });

    // modal closing isn't proof the save stuck — reload from the server and re-read
    await page.goto(PROFILE_URL, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
    await editIcon.first().waitFor({ timeout: 30000 });
    await editIcon.first().click();
    await textarea.waitFor({ timeout: 15000 });
    const saved = (await textarea.inputValue()).trimEnd();
    if (saved !== updated) {
      throw new Error(
        `save did not stick — server headline is "${saved.slice(0, 60)}", expected "${updated.slice(0, 60)}"`,
      );
    }

    const dotMsg = dots >= 2 ? "dots cleared" : `dot ${dots + 1} added`;

    // ---- resume re-upload: only when the profile's "Uploaded on" date isn't today ----
    let cvMsg = "cv up-to-date";
    // Read the whole page and parse the date right after "Uploaded on" — scoping to
    // one element was unreliable, and testing today's date against the surrounding
    // block matched the profile's "last updated" date (which this very script sets
    // to today), so the re-upload never fired.
    // The resume widget renders after domcontentloaded, so wait for it to appear
    // before reading — reading straight after the reload returned a page with no
    // "Uploaded on" text at all and failed verification on a good upload.
    const pageText = async () => {
      await page
        .getByText(/Uploaded on/i)
        .first()
        .waitFor({ timeout: 30000 })
        .catch(() => {});
      return page
        .locator("body")
        .innerText({ timeout: 30000 })
        .catch(() => "");
    };
    if (FORCE_CV || !uploadedToday(await pageText())) {
      if (!fs.existsSync(RESUME_PATH))
        throw new Error(`resume file missing: ${RESUME_PATH}`);
      await page
        .locator('#attachCV, input[type="file"]')
        .first()
        .setInputFiles(RESUME_PATH);
      // verify from the server: reload and re-read the uploaded-on date. With
      // --force-cv the date is already today, so check the FILENAME instead —
      // that's the only proof the new PDF actually replaced the old one.
      await page.waitForTimeout(10000);
      await page.goto(PROFILE_URL, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
      const after = await pageText();
      // Match the full filename, not the stem: "Project Contributor" alone also matches the
      // OLD "Project Contributor Resume-1.pdf", so a failed upload would verify clean.
      // Naukri may append "-1" before the extension on re-upload, so allow that.
      const base = path.basename(RESUME_PATH);
      const stem = path.basename(RESUME_PATH, path.extname(RESUME_PATH));
      const nameRe = new RegExp(
        `${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(-\\d+)?\\${path.extname(RESUME_PATH)}`,
        "i",
      );
      const ok = FORCE_CV ? nameRe.test(after) : uploadedToday(after);
      if (!ok) {
        const shown = (/Uploaded on[^\n]*/i.exec(after) || [
          '(no "Uploaded on" text found)',
        ])[0];
        throw new Error(
          `cv upload did not stick — profile shows "${shown.slice(0, 80)}"`,
        );
      }
      cvMsg = `cv re-uploaded (verified: ${base})`;
    }

    log(
      `OK: headline ${dotMsg} (verified), ${cvMsg} → "${updated.slice(0, 60)}"`,
    );
  } catch (err) {
    const pages = ctx.pages();
    for (let i = 0; i < pages.length; i++) {
      await pages[i]
        .screenshot({ path: ERROR_SHOT.replace(".png", `-${i}.png`) })
        .catch(() => {});
    }
    log(
      `ERROR: ${err.message.split("\n")[0]} (screenshots: naukri-refresh-error-*.png)`,
    );
    process.exitCode = 1;
  } finally {
    await ctx.close();
  }
})();
