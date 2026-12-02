import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ROLES, RoleRouter } from '../../src/index.mjs';

test('routes all supported roles with deterministic preferences and allowlists', () => {
  const router = new RoleRouter({
    models: ['alpha', 'beta', 'gamma'],
    policies: {
      planner: { allowedModels: ['gamma', 'beta', 'unknown'], preferredModels: ['unknown', 'gamma'] },
      gate: { allowedModels: ['gamma', 'beta'], preferredModels: ['alpha'] },
    },
  });
  assert.deepEqual(ROLES.map(role => router.route(role).model), ['alpha', 'gamma', 'beta', 'alpha', 'alpha', 'alpha']);
  assert.deepEqual(router.route('planner'), router.route('planner'));
});

test('enforces reviewer separation in either execution order', () => {
  const router = new RoleRouter({
    models: ['alpha', 'beta'],
    policies: { reviewer: { preferredModels: ['alpha'] } },
  });
  assert.deepEqual(router.route('reviewer', { work: 'alpha' }), { model: 'beta' });
  assert.deepEqual(router.route('work', { reviewer: 'alpha' }), { model: 'beta' });
  assert.deepEqual(router.route('reviewer', { work: 'beta' }), { model: 'alpha' });
});

test('an earlier role leaves the only viable model for a later strictly separated role', () => {
  const router = new RoleRouter({
    models: ['alpha', 'beta', 'gamma'],
    policies: {
      work: { preferredModels: ['alpha'] },
      reviewer: { allowedModels: ['alpha', 'gamma'], avoidSameModelAs: ['work', 'check'] },
    },
  });
  const work = router.route('work', { check: 'gamma' });
  assert.deepEqual(work, { model: 'beta' });
  assert.deepEqual(router.route('reviewer', { check: 'gamma', work: work.model }), { model: 'alpha' });
  assert.deepEqual(router.route('work'), { model: 'alpha' });
});

test('reports strict conflicts and emits explicit warnings for relaxed fallback', () => {
  const strict = new RoleRouter({ models: ['alpha'] });
  const relaxed = new RoleRouter({ models: ['alpha'], policies: { reviewer: { strict: false } } });
  assert.equal(strict.route('reviewer', { work: 'alpha' }).model, null);
  assert.equal(strict.route('reviewer', { work: 'alpha' }).violation.code, 'MODEL_SEPARATION');
  const result = relaxed.route('work', { reviewer: 'alpha' });
  assert.equal(result.model, 'alpha');
  assert.equal(result.warning.code, 'MODEL_SEPARATION');
});

test('preserves a joint assignment for strictly separated later roles', () => {
  const router = new RoleRouter({
    models: ['alpha', 'beta', 'gamma'],
    policies: {
      check: { allowedModels: ['alpha', 'beta'], avoidSameModelAs: ['work'] },
      reviewer: { allowedModels: ['alpha', 'beta'], avoidSameModelAs: ['work', 'check'] },
    },
  });
  const work = router.route('work');
  assert.deepEqual(work, { model: 'gamma' });
  const check = router.route('check', { work: work.model });
  assert.deepEqual(check, { model: 'alpha' });
  assert.deepEqual(router.route('reviewer', { work: work.model, check: check.model }), { model: 'beta' });
});

test('relaxed fallback still honors applicable strict exclusions and the global allowlist', () => {
  const router = new RoleRouter({
    models: ['alpha', 'beta'],
    policies: {
      check: { avoidSameModelAs: ['work'] },
      reviewer: { avoidSameModelAs: ['work'], strict: false },
      gate: { allowedModels: ['outside'] },
    },
  });
  const routed = router.route('work', { check: 'alpha', reviewer: 'beta' });
  assert.equal(routed.model, 'beta');
  assert.equal(routed.warning.code, 'MODEL_SEPARATION');
  assert.equal(router.route('gate').violation.code, 'NO_ALLOWED_MODEL');
  assert.throws(() => router.route('unknown'), /Unknown role/);
});
