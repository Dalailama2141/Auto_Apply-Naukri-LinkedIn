/** node naukri-helpers.test.js — throws on the first failure, silent + exit 0 when green. */
const assert = require('assert');
const { nextHeadline, uploadedToday } = require('./naukri-helpers');

// dot cycle: "" → "." → ".." → "" and never a no-op (a no-op = Naukri sees no edit)
assert.strictEqual(nextHeadline('Full stack dev'), 'Full stack dev.');
assert.strictEqual(nextHeadline('Full stack dev.'), 'Full stack dev..');
assert.strictEqual(nextHeadline('Full stack dev..'), 'Full stack dev');
assert.strictEqual(nextHeadline('Full stack dev  '), 'Full stack dev.'); // trailing space
for (const h of ['', 'x', 'x.', 'x..', 'x...', 'Ends with a sentence.']) {
  assert.notStrictEqual(nextHeadline(h), h.trimEnd(), `no-op cycle for ${JSON.stringify(h)}`);
}

// uploaded-on parsing — the bug: today's date elsewhere on the page must NOT count
const now = new Date('2026-08-12T10:00:00');
assert.strictEqual(uploadedToday('Uploaded on Aug 12, 2026', now), true);
assert.strictEqual(uploadedToday('Uploaded on Aug 09, 2026', now), false);
assert.strictEqual(uploadedToday('Uploaded on Aug 9, 2026', now), false);
assert.strictEqual(uploadedToday('Uploaded on: August 12, 2026', now), true);
assert.strictEqual(
  uploadedToday('Profile last updated Aug 12, 2026\nResume\nUploaded on Aug 09, 2026', now),
  false,
  'a today date elsewhere on the page must not mask a stale resume'
);
assert.strictEqual(uploadedToday('Uploaded on', now), false); // unparseable → re-upload
assert.strictEqual(uploadedToday('', now), false);

// Naukri's query defines role/location; the browser script must not add another
// title keyword or blocklist filter.
const fs = require('fs');
const src = fs.readFileSync(require('path').join(__dirname, 'naukri-auto-apply.js'), 'utf8');
assert.ok(!/titleOk|TITLE_KEYWORDS|TITLE_BLOCKLIST/.test(src), 'Naukri results must not have extra title filters');
assert.ok(!/ensureRecommendedSort|Sort by|findVisibleText/.test(src), 'Naukri script must not change result sorting');

const runnerSrc = fs.readFileSync(require('path').join(__dirname, 'auto-apply-runner.js'), 'utf8');
const searchesMatch = /naukri:\s*\{[\s\S]*?searches:\s*(\[[\s\S]*?\n\s*\]),\s*\n\s*loginUrl/.exec(runnerSrc);
assert.ok(searchesMatch, 'Naukri role searches must be configured');
const searches = JSON.parse(searchesMatch[1].replace(/'/g, '"').replace(/,\s*\]$/, ']'));
assert.deepStrictEqual(searches, [
  'https://www.naukri.com/full-stack-developer-jobs-in-your-city',
], 'search only Full Stack Developer jobs in Your City with no additional URL filters');

const indeedSearchesMatch = /indeed:\s*\{[\s\S]*?searches:\s*(\[[\s\S]*?\n\s*\]),\s*\n\s*loginUrl/.exec(runnerSrc);
assert.ok(indeedSearchesMatch, 'Indeed search must be configured');
const indeedSearches = JSON.parse(indeedSearchesMatch[1].replace(/'/g, '"').replace(/,\s*\]$/, ']'));
assert.deepStrictEqual(indeedSearches, [
  'https://in.indeed.com/jobs?q=software+engineer&l=Your City%2C+Maharashtra',
], 'search only Software Engineer jobs in Your City without extra URL filters');

const indeedSrc = fs.readFileSync(require('path').join(__dirname, 'indeed-auto-apply.js'), 'utf8');
assert.ok(!/titleOk|TITLE_KEYWORDS|TITLE_BLOCKLIST/.test(indeedSrc), 'Indeed results must not have extra title filters');
assert.ok(/All jobs on this page were processed/.test(indeedSrc) && /nextBtn\.click\(\)/.test(indeedSrc),
  'Indeed must advance when the current page has no unvisited jobs');
assert.ok(/resultsReady = await waitFor/.test(indeedSrc), 'Indeed must wait for results after pagination');
assert.ok(/apply with indeed/i.test(indeedSrc) && /externalApplyText/.test(indeedSrc),
  'Indeed must prioritize Indeed Apply and detect company-site fallbacks');
assert.ok(/applyButtonText:\s*\/apply with indeed\/i/.test(indeedSrc) &&
  /function isEasilyApplyControl/.test(indeedSrc) &&
  /foundApplyBtn && !isEasilyApplyControl\(foundApplyBtn\)/.test(indeedSrc),
  'Indeed must ignore the exact Easily Apply control label');
assert.ok(/NO INDEED APPLY/.test(indeedSrc) && /noIndeedApply[\s\S]*?logExternalSite\(job, ''\)/.test(runnerSrc),
  'jobs without an Apply control must be listed in the external-sites CSV');
assert.ok(/logExternalSite\(pendingJob, url\)/.test(runnerSrc) && /await page\.close\(\)/.test(runnerSrc) &&
  /await inject\(searchPage, true\)/.test(runnerSrc),
  'Indeed company-site redirects must be recorded, closed, and followed by the next search job');
assert.ok(/isIndeedEasyApplyTab/.test(runnerSrc) && /if \(p !== mainPage && isApplyTab && !\(await isBusy\(p\)\)\)/.test(runnerSrc),
  'runner must close Indeed Easy Apply tabs after the form flow is idle');

const vm = require('vm');
const extractFunction = (source, name) => {
  const start = source.indexOf(`function ${name}(`);
  assert.notStrictEqual(start, -1, `${name} helper must exist`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`could not parse ${name}`);
};
const checkScreeningHelpers = (source, maxAge) => {
  const code = [
    extractFunction(source, 'postedAgeInDays'),
    extractFunction(source, 'minimumExperienceYears'),
    '({ postedAgeInDays, minimumExperienceYears })',
  ].join('\n');
  const helpers = vm.runInNewContext(code);
  assert.strictEqual(helpers.postedAgeInDays('Posted 3+ weeks ago'), 21);
  assert.strictEqual(helpers.postedAgeInDays('Posted 2 weeks ago'), 14);
  assert.strictEqual(helpers.postedAgeInDays('Posted 30+ days ago'), 30);
  assert.strictEqual(helpers.postedAgeInDays('Posted yesterday'), 1);
  assert.strictEqual(helpers.postedAgeInDays(''), null);
  assert.strictEqual(helpers.minimumExperienceYears('0-2 years of experience'), 0);
  assert.strictEqual(helpers.minimumExperienceYears('1-6 Yrs'), 1);
  assert.strictEqual(helpers.minimumExperienceYears('3+ Yrs'), 3);
  assert.strictEqual(helpers.minimumExperienceYears('1-3 years of experience'), 1);
  assert.strictEqual(helpers.minimumExperienceYears('3+ years of experience'), 3);
  assert.strictEqual(helpers.minimumExperienceYears('Experience: 3 to 5 years'), 3);
  assert.strictEqual(helpers.minimumExperienceYears('Experience not specified'), null);
  assert.ok(source.includes(`MAX_POST_AGE_DAYS: ${maxAge}`), `age cutoff must be ${maxAge} days`);
  assert.ok(/postedAge >= CONFIG\.MAX_POST_AGE_DAYS/.test(source), 'reject jobs at or beyond the age limit');
  assert.ok(/minimumYears > 2/.test(source), 'reject jobs requiring more than two years');
};
checkScreeningHelpers(src, 21);
checkScreeningHelpers(indeedSrc, 14);

const packageScripts = require('./package.json').scripts;
assert.ok(packageScripts.naukri.includes('--live'), 'npm run naukri must submit applications');
assert.ok(!packageScripts['naukri:dry'].includes('--live'), 'npm run naukri:dry must not submit applications');
assert.ok(packageScripts.indeed.includes('--live'), 'npm run indeed must submit applications');
assert.ok(!packageScripts['indeed:dry'].includes('--live'), 'npm run indeed:dry must not submit applications');

const externalCsv = fs.readFileSync(require('path').join(__dirname, 'external-sites.csv'), 'utf8')
  .replace(/^\uFEFF/, '');
const externalCsvHeader = externalCsv.split(/\r?\n/)[0];
assert.strictEqual(
  externalCsvHeader,
  '"Site","Title","Source Job Link","Company Apply URL"',
  'external URL CSV must omit timestamps and failure-status columns'
);

console.log('naukri-helpers: all checks passed');
