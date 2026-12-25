import test from 'node:test';
import assert from 'node:assert/strict';
import { checkClaudeCatalog } from '../src/claude-catalog.mjs';

test('validate aliases and actual per-model efforts separately, including missing metadata', () => {
  const catalog = [{value:'sonnet', supportedEffortLevels:['medium']}, {value:'haiku'}];
  const check = (model, effort) => checkClaudeCatalog(catalog, [model], [{model, effort}]);
  assert.deepEqual(check('sonnet','medium'), {models:'pass',effort:'pass'});
  assert.equal(check('sonnet','high').effort,'fail');
  assert.equal(check('opus','high').models,'fail');
  assert.equal(check('haiku',null).effort,'pass');
  assert.equal(check('haiku','low').effort,'unknown');
  assert.equal(checkClaudeCatalog(null, [], []).models,'unknown');
});
