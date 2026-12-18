// Offline tests for the deterministic engine: no network, no Glasser, no LLM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runChecks, score, DEFAULT_WEIGHTS, damerauLevenshtein, normalizeLabel } from '../../site/js/engine.js';
import { analyzeEmail, applyEmail, parseAuthResults } from '../../site/js/console/mailrules.js';
import { abaValid, ibanValid } from '../../site/js/console/docrules.js';

const vendor = {
  domain: 'acmesupply.com',
  bankLast4: '4821',
  address: '100 Market St, San Francisco, CA',
  history: [1200, 1250, 1180, 1300, 1220],
  paidInvoices: ['AS-1001', 'AS-1002'],
};
const vendors = { acme: vendor };
const intel = {
  'acmesupply.com': { hasProfile: true, founded: 2009, employees: 120, domainAgeDays: 4000, summary: 'Acme Supply' },
  'acrnesupply.com': { hasProfile: false, domainAgeDays: 6, summary: 'new domain' },
};
const bill = (over = {}) => ({
  vendorKey: 'acme', senderEmail: 'billing@acmesupply.com', bankLast4: '4821', amount: 1240,
  number: 'AS-1003', address: '100 Market St, San Francisco, CA', body: 'Thanks for your business.', ...over,
});
const byId = (results) => Object.fromEntries(results.map((r) => [r.id, r]));

test('a normal bill from a known vendor is CLEAR', () => {
  const s = score(runChecks(bill(), vendors, intel), DEFAULT_WEIGHTS);
  assert.equal(s.band, 'clear');
  assert.equal(s.risk, 0);
});

test('classic invoice-redirect (lookalike sender + new bank + pressure) is STOP', () => {
  const r = runChecks(bill({
    senderEmail: 'billing@acrnesupply.com', bankLast4: '9999',
    body: 'URGENT: our bank account has changed, please wire today and keep this confidential.',
  }), vendors, intel);
  const c = byId(r);
  assert.equal(c.lookalike.status, 'flag');
  assert.equal(c.lookalike.severity, 'high');
  assert.equal(c.bank.status, 'flag');
  const s = score(r, DEFAULT_WEIGHTS);
  assert.equal(s.band, 'stop');
  assert.ok(s.combos.some((x) => x.needs.includes('lookalike') && x.needs.includes('bank')));
});

test('amount anomaly uses the robust z-score, and normal bumps pass', () => {
  assert.equal(byId(runChecks(bill({ amount: 15000 }), vendors, intel)).amount.status, 'flag');
  assert.equal(byId(runChecks(bill({ amount: 1350 }), vendors, intel)).amount.status, 'pass');
});

test('duplicates: exact repeat flags, next sequential number does not', () => {
  assert.equal(byId(runChecks(bill({ number: 'AS-1001' }), vendors, intel)).duplicate.status, 'flag');
  assert.equal(byId(runChecks(bill({ number: 'AS-1003' }), vendors, intel)).duplicate.status, 'pass');
});

test('unknown stays unknown: a brand-new vendor is held, never cleared', () => {
  const s = score(runChecks(bill({ vendorKey: 'nobody', senderEmail: 'a@new-vendor.io' }), vendors, intel), DEFAULT_WEIGHTS, { isNewVendor: true });
  assert.equal(s.band, 'hold');
});

test('dismissing a flag as a false alarm removes its points', () => {
  const r = runChecks(bill({ bankLast4: '9999' }), vendors, intel);
  const before = score(r, DEFAULT_WEIGHTS).risk;
  const after = score(r, DEFAULT_WEIGHTS, { dismissed: new Set(['bank']) }).risk;
  assert.ok(after < before);
});

test('hyphenated lookalike domains are caught as high severity', () => {
  const vendors2 = { acme: { ...vendor, domain: 'acme-supply.com' } };
  const c = byId(runChecks(bill({ senderEmail: 'billing@acrne-supply.com' }), vendors2, intel));
  assert.equal(c.lookalike.status, 'flag');
  assert.equal(c.lookalike.severity, 'high');
});

test('homoglyphs and edit distance', () => {
  assert.equal(normalizeLabel('g00gle'), 'google');
  assert.equal(damerauLevenshtein('ab', 'ba'), 1);
});

test('email: DMARC fail forces STOP and can only make a stamp stricter', () => {
  const a = analyzeEmail({ from: 'billing@acmesupply.com', auth: parseAuthResults('spf=fail; dkim=fail; dmarc=fail') });
  assert.equal(a.forcesStop, true);
  assert.equal(applyEmail({ band: 'clear', reason: '' }, a).band, 'stop');
  const ok = analyzeEmail({ from: 'billing@acmesupply.com', auth: parseAuthResults('spf=pass; dkim=pass; dmarc=pass') });
  assert.equal(applyEmail({ band: 'hold', reason: 'x' }, ok).band, 'hold');
});

test('email: Reply-To on another domain is flagged', () => {
  const a = analyzeEmail({ from: 'billing@acmesupply.com', replyTo: 'pay@evil.example', auth: { dmarc: 'pass', spf: 'pass', dkim: 'pass' } });
  assert.equal(a.checks.find((c) => c.id === 'replyto').status, 'flag');
});

test('document: bank number checksums', () => {
  assert.equal(abaValid('121140399'), true);
  assert.equal(abaValid('123456789'), false);
  assert.equal(ibanValid('GB82WEST12345698765432'), true);
  assert.equal(ibanValid('GB82WEST12345698765433'), false);
});
