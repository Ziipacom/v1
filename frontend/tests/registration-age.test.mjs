import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const exports = {};
const source = readFileSync(new URL('../lib/registration-age.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
vm.runInNewContext(compiled.outputText, { exports, Date });
const { checkBirthday, parseRegistrationRequirements } = exports;

test('birthdays use exact dates and the server-advertised minimum age', () => {
  const today = new Date('2026-12-11T15:00:00Z');
  assert.equal(checkBirthday('2013-12-11', 13, today), 'eligible');
  assert.equal(checkBirthday('2013-12-12', 13, today), 'ineligible');
  assert.equal(checkBirthday('2008-12-11', 18, today), 'eligible');
  assert.equal(checkBirthday('2008-12-12', 18, today), 'ineligible');
  for (const malformed of [null, '', '0000-01-01', '2012-02-30', '2012-2-09', '2026-12-12']) {
    assert.equal(checkBirthday(malformed, 13, today), 'invalid');
  }
});

test('registration does not fall back when the policy contract is unsupported', () => {
  const verified = { contract: 'eligibility-v2', policy_version: '2026-12-11', minimum_age: 13 };
  assert.equal(parseRegistrationRequirements(verified).minimum_age, 13);
  for (const invalid of [null, {}, { ...verified, minimum_age: 0 }, { ...verified, contract: 'legacy' }]) {
    assert.throws(() => parseRegistrationRequirements(invalid), /temporarily unavailable/);
  }
});
