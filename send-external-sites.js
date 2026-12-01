const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const net = require("net");
const { spawn } = require("child_process");
const { chromium } = require("playwright-core");
const { externalSitesRecipient } = require("./config");

const ROOT = __dirname;
const CSV_FILE = path.join(ROOT, "external-sites.csv");
const SENT_FILE = path.join(ROOT, ".external-sites-sent.json");
const PROFILE_DIR = path.join(ROOT, ".gmail-chrome-profile");
const FORCE_SEND = process.argv.includes("--force");
const GMAIL_URL = "https://mail.google.com/mail/u/0/#inbox";

const log = (message) => console.log(`[${new Date().toLocaleString()}] [gmail] ${message}`);

function csvHash() {
  return crypto.createHash("sha256").update(fs.readFileSync(CSV_FILE)).digest("hex");
}

function alreadySent(hash) {
  try {
    const state = JSON.parse(fs.readFileSync(SENT_FILE, "utf8"));
    return state.hash === hash;
  } catch {
    return false;
  }
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
    process.env["PROGRAMFILES(X86)"] && path.join(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
  ].filter(Boolean);
  const chromePath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!chromePath) throw new Error("Google Chrome was not found. Install Chrome or set CHROME_PATH.");
  return chromePath;
}

async function getFreePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForChrome(port, chromeProcess) {
  const endpoint = `http://127.0.0.1:${port}/json/version`;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (chromeProcess.startupError) throw chromeProcess.startupError;
    if (chromeProcess.exitCode !== null) {
      throw new Error("Chrome closed before its browser connection was ready. Close any Chrome window using this Gmail profile and retry.");
    }
    try {
      const response = await fetch(endpoint);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error("Chrome did not expose its local browser connection. Close Chrome windows using this profile and retry.");
}

async function launchChrome() {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const port = await getFreePort();
  const chromeProcess = spawn(findChrome(), [
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
    `--user-data-dir=${PROFILE_DIR}`,
    "--no-first-run",
    "--no-default-browser-check",
    GMAIL_URL,
  ], { stdio: "ignore", windowsHide: false });
  chromeProcess.once("error", (error) => { chromeProcess.startupError = error; });

  try {
    await waitForChrome(port, chromeProcess);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    return { browser, chromeProcess };
  } catch (error) {
    if (chromeProcess.exitCode === null) chromeProcess.kill();
    throw error;
  }
}

async function sendExternalSites() {
  if (!fs.existsSync(CSV_FILE)) {
    log(`No ${path.basename(CSV_FILE)} yet; nothing to send.`);
    return false;
  }

  const hash = csvHash();
  if (!FORCE_SEND && alreadySent(hash)) {
    log("External CSV is unchanged since the last successful Gmail send.");
    return false;
  }

  let browser;
  let chromeProcess;
  try {
    ({ browser, chromeProcess } = await launchChrome());
    const context = browser.contexts()[0];
    const page = context.pages()[0] || await context.newPage();
    await page.goto(GMAIL_URL, { waitUntil: "domcontentloaded", timeout: 60000 });

    const compose = page.locator('button[aria-label*="Compose" i], div[role="button"][gh="cm"], a[role="button"][aria-label*="Compose" i]').first();
    log("If prompted, sign in manually in the Chrome window. The session will be reused on future runs.");
    await compose.waitFor({ state: "visible", timeout: 300000 });
    await compose.click();

    const dialog = page.locator('[role="dialog"]').filter({ has: page.locator('[name="to"]') }).first();
    await dialog.waitFor({ state: "visible", timeout: 30000 });
    const to = dialog.locator('input[name="to"]:visible, textarea[name="to"]:visible, input[aria-label*="To" i]:visible, input[placeholder*="Recipients" i]:visible').first();
    await to.waitFor({ state: "visible", timeout: 10000 });
    await to.fill(externalSitesRecipient);
    await to.press("Enter");
    await dialog.locator('input[name="subjectbox"], input[placeholder*="Subject" i]').first().fill(`External job sites - ${new Date().toLocaleDateString()}`);

    const body = dialog.locator('[role="textbox"][aria-label*="Message Body" i], div[contenteditable="true"][role="textbox"]').first();
    await body.fill("Please find the external job sites collected by the automation in the attached CSV.");

    await dialog.locator('input[type="file"], input[name="Filedata"]').first().setInputFiles(CSV_FILE);
    await page.getByText(path.basename(CSV_FILE), { exact: true }).last().waitFor({ state: "visible", timeout: 60000 });

    const send = dialog.locator('div[role="button"][aria-label*="Send" i], div[role="button"][data-tooltip*="Send" i]').first();
    await send.waitFor({ state: "visible", timeout: 10000 });
    await send.click();
    await page.getByText(/Message sent/i).waitFor({ state: "visible", timeout: 30000 });

    fs.writeFileSync(SENT_FILE, JSON.stringify({ hash, sentAt: new Date().toISOString(), recipient: externalSitesRecipient }, null, 2));
    log(`Sent ${path.basename(CSV_FILE)} to ${externalSitesRecipient}.`);
    return true;
  } catch (error) {
    log(`Gmail browser send failed: ${String(error.message || error).split("\n")[0]}`);
    throw error;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (chromeProcess && chromeProcess.exitCode === null) chromeProcess.kill();
  }
}

if (require.main === module) {
  sendExternalSites().catch(() => {
    process.exitCode = 1;
  });
}

module.exports = { sendExternalSites };
