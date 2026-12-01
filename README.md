# Auto-Apply

Local Playwright automation for **Naukri** and **Indeed**, Naukri profile
refresh, and emailing captured company-site job links through **Gmail**.
Personal details are loaded from `.env`.

## Quick commands

Run these from the project folder:

| Task | Command |
|---|---|
| Refresh Naukri profile | `npm run refresh` |
| Sign in to Naukri auto-apply | `npm run login:naukri` |
| Sign in to Indeed | `npm run login:indeed` |
| Apply on Naukri (live) | `npm run naukri` |
| Preview Naukri applications | `npm run naukri:dry` |
| Apply on Indeed (live) | `npm run indeed` |
| Preview Indeed applications | `npm run indeed:dry` |
| Send changed external-jobs CSV with Gmail | `npm run mail:external-sites` |
| Force-send the CSV with Gmail | `npm run mail:send` |
| Check configuration and Naukri session | `node check-setup.js` |
| Check configuration without opening browsers | `node check-setup.js --quick` |

The `naukri` and `indeed` commands are **live**. The `:dry` commands fill the
application flow without submitting. Each platform is limited to 30 applications
per command and 30 per day. Daily counts persist in `apply-state-naukri.json`
and `apply-state-indeed.json`.

## Setup

Requirements: Windows 10/11, Node.js 18+, Google Chrome, and accounts on the
platforms you plan to use.

```powershell
$repoUrl = "https://github.com/<owner>/<repository>.git"
$repoFolder = "job-search-automation"
git clone $repoUrl $repoFolder
Set-Location $repoFolder
npm install
copy .env.example .env
```

Edit `.env` and replace every example value with your own details. Set
`GOOGLE_EMAIL`, `JOB_SEARCH_LOCATION`, `LOCATION`, `NAUKRI_PROFILE_URL`,
`RESUME_FILE`, and `EXTERNAL_SITES_EMAIL`. The `.env` file is git-ignored; do
not share it. The optional `GEMINI_KEY` is used for unmatched application
questions.

### Sign in

Run each login command once. A visible Chrome window opens; complete any login,
CAPTCHA, or verification prompt, then close the window to save the session.

```powershell
npm run login:naukri
npm run login:indeed
```

Naukri profile refresh uses the same saved Naukri session:

```powershell
npm run login
npm run refresh
```

The refresh command cycles the trailing punctuation in the resume headline and
re-uploads the configured resume when its profile upload date is not today.
Use `node naukri-profile-refresh.js --force-cv` to force a resume upload.

## Job application behavior

Both platforms use `JOB_SEARCH_LOCATION` from `.env` and save successful live
applications to `applications.csv`.

- **Naukri** searches Full Stack Developer roles. It skips jobs posted 21 or
  more days ago, jobs requiring over 2 years of experience, and jobs already
  applied to. It advances through result pages. Company-site Apply links are
  opened to capture their destination; those external forms are not submitted.
- **Indeed** searches Software Engineer roles. It skips jobs posted 14 or more
  days ago and advances through result pages. It uses Indeed Apply when
  available. Company-site Apply links are captured but not submitted; when no
  Apply control is available, the job URL is recorded instead.
- Listings without readable posting age or experience details are not rejected
  solely because that information is missing.

Captured external links are stored in `external-sites.csv` with the platform,
job title, source job link, and company Apply URL. Naukri and Indeed runs
automatically attempt to email this file to `EXTERNAL_SITES_EMAIL` using Gmail.
Gmail opens in a visible Chrome window and uses the persistent
`.gmail-chrome-profile` session; sign in manually if prompted.

`npm run mail:external-sites` sends the CSV only if it has changed since the
last successful send. `npm run mail:send` forces a send even if the CSV has
already been sent. Both commands do nothing if `external-sites.csv` does not
exist yet.

## Naukri profile refresh

`npm run refresh` runs the profile refresh once. To register the repository's
hourly Naukri refresh and auto-apply tasks in Windows Task Scheduler, use
`setup-schedule.ps1`. Scheduled auto-apply runs are live, hidden, limited to
30 applications per day, and restricted to 09:00–23:00.

## Logs and generated files

| File | Purpose |
|---|---|
| `applications.csv` | Live Indeed and Naukri applications |
| `external-sites.csv` | Captured company-site job links emailed by Gmail |
| `naukri-refresh.log` | Naukri profile-refresh history |
| `apply-state-naukri.json` / `apply-state-indeed.json` | Daily application counts |
| `.naukri-chrome-profile/` / `.indeed-chrome-profile/` | Saved platform sessions |
| `.gmail-chrome-profile/` | Saved Gmail session |

Generated files, browser profiles, credentials, and personal documents are
git-ignored.

## Disclaimer

Automating job applications may violate platform terms of service or result in
account restrictions. Review dry runs and use these tools at your own risk.
