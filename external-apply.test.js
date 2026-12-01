/**
 * node external-apply.test.js
 * Pure-logic checks for ATS classification, answer mapping, submit detection,
 * and application success detection.
 */
const assert = require('assert');
const { atsKind, answerFor, SUCCESS_RE, SUBMIT_RE } = require('./external-apply');

// ---- ATS classification: account-required portals must never be attempted ----
for (const url of [
  'https://acme.wd1.myworkdayjobs.com/en-US/careers/job/Engineer',
  'https://acme.taleo.net/careersection/jobdetail.ftl',
  'https://careers.icims.com/jobs/1234',
  'https://performancemanager.successfactors.eu/apply',
]) assert.strictEqual(atsKind(url), 'account', `must skip account portal: ${url}`);

for (const url of [
  'https://boards.greenhouse.io/acme/jobs/4001',
  'https://jobs.lever.co/acme/abc-123/apply',
  'https://acme.freshteam.com/jobs/xyz',
  'https://acme.keka.com/careers/jobdetails/1',
  'https://careers.acme.com/apply',
]) assert.strictEqual(atsKind(url), 'form', `must attempt real form: ${url}`);

assert.strictEqual(atsKind('https://www.linkedin.com/jobs/view/123'), 'deadend');
assert.strictEqual(atsKind('about:blank'), 'unknown');

// ---- answer bank ----
const CV = {
  name: 'Taylor Morgan', email: 'taylor@example.com', phone: '0000000000', location: 'Example City',
  currentRole: 'Software Engineer', company: 'Acme', noticePeriod: '15 days',
  currentCTC: '10', expectedCTC: '20', linkedin: 'li/x', github: 'gh/x', portfolio: 'p.dev',
  education: 'B.Tech', skills: 'React, Node', workAuth: 'Indian citizen', relocate: 'Yes',
  remoteOk: 'Yes', yearsOfExperience: '2', dob: '07/12/2003', gender: 'Male', highlights: ['Shipped X'],
};
assert.strictEqual(answerFor('First Name', CV), 'Taylor');
assert.strictEqual(answerFor('Last Name', CV), 'Morgan');
assert.strictEqual(answerFor('Full Name', CV), 'Taylor Morgan');
// "Email address" must not fall through to the location/address answer
assert.strictEqual(answerFor('Email address *', CV), 'taylor@example.com');
assert.strictEqual(answerFor('Current CTC (LPA)', CV), '10');
assert.strictEqual(answerFor('Expected CTC', CV), '20');
assert.strictEqual(answerFor('Notice period', CV), '15 days');
assert.strictEqual(answerFor('LinkedIn Profile URL', CV), 'li/x');
assert.strictEqual(answerFor('Total years of experience', CV), '2');
assert.strictEqual(answerFor('Current city', CV), 'Example City');
assert.ok(answerFor('Why do you want to join us?', CV).includes('Taylor Morgan'));
assert.strictEqual(answerFor('Favourite colour', CV), '', 'unknown fields stay empty, never guessed');

// ---- submit / success matching ----
for (const t of ['Submit', 'Submit Application', 'Apply Now', 'Send Application'])
  assert.ok(SUBMIT_RE.test(t), `should be a submit button: ${t}`);
for (const t of ['Back', 'Save draft', 'Cancel', 'Apply filters'])
  assert.ok(!SUBMIT_RE.test(t), `must NOT be treated as submit: ${t}`);

for (const t of ['Thank you for applying!', 'Your application has been received.', 'We have received your application'])
  assert.ok(SUCCESS_RE.test(t), `should confirm success: ${t}`);
for (const t of ['Please fill all required fields', 'Application form', 'Error submitting'])
  assert.ok(!SUCCESS_RE.test(t), `must NOT read as success: ${t}`);

console.log('external-apply: pure checks passed');
