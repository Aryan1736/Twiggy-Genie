import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogueCity, defaultDemoAddress, evalInput, profileInput, profilePatch, signupInput } from '../shared/http.ts';
import { readConfig } from '../server/config.ts';
import { restaurants } from '../scripts/load.ts';
import { testDatabaseTarget } from './test-database.ts';

const valid = { city: ' Bengaluru ', diet: 'veg', allergens: ['Peanuts', 'groundnuts', 'tree nuts'], budget: 0 };
test('normalizes catalogue cities and allergen aliases, and preserves budget zero', () => {
  assert.deepEqual(new Set(catalogueCity.options), new Set(restaurants.map(row => row.city)));
  assert.deepEqual(evalInput.parse(valid),
    { city: 'Bengaluru', diet: 'veg', allergens: ['peanut', 'tree_nut'], budget: 0 });
});

test('accepts all diets and an omitted budget', () => {
  for (const diet of ['veg', 'jain', 'eggetarian', 'nonveg']) {
    assert.deepEqual(evalInput.parse({ city: 'Pune', diet, allergens: [] }), { city: 'Pune', diet, allergens: [] });
  }
});

test('rejects invalid or unexpected evaluation fields', () => {
  for (const patch of [
    { city: 'London' }, { diet: 'pescatarian' }, { allergens: ['unknown'] },
    { allergens: 'egg' }, { budget: -1 }, { budget: 12.5 }, { budget: '40' },
    { budget: 2_147_483_648 }, { budget: null }, { user_id: 'other' },
    { address: 'unaccepted field' }, { allergens: undefined }
  ]) assert.equal(evalInput.safeParse({ ...valid, ...patch }).success, false);
});

test('validates profile coordinates and supports explicit clearing in a patch', () => {
  assert.deepEqual(profileInput.parse({ ...valid, address: ' Home ', coordinates: { lat: 0, lng: 0 } }).coordinates,
    { lat: 0, lng: 0 });
  assert.equal(profileInput.safeParse({ ...valid, coordinates: { lat: 1 } }).success, false);
  assert.equal(profilePatch.safeParse({ coordinates: { lat: 91, lng: 5 } }).success, false);
  assert.equal(profilePatch.safeParse({}).success, false);
  assert.deepEqual(profilePatch.parse({ address: null, budget: null, coordinates: null }),
    { address: null, budget: null, coordinates: null });
});

test('builds synthetic demo residence address for every supported city', () => {
  for (const city of catalogueCity.options) {
    assert.equal(defaultDemoAddress(city), `Demo Residence, ${city}`);
  }
});

test('enforces signup password length bounds (6 to 128 characters)', () => {
  const base = { email: 'user@example.test', profile: valid };
  assert.equal(signupInput.safeParse({ ...base, password: '12345' }).success, false);
  assert.equal(signupInput.safeParse({ ...base, password: '123456' }).success, true);
  assert.equal(signupInput.safeParse({ ...base, password: 'a'.repeat(128) }).success, true);
  assert.equal(signupInput.safeParse({ ...base, password: 'a'.repeat(129) }).success, false);
});

test('validates configuration without exposing supplied values', () => {
  const databaseUrl = 'postgresql://example:placeholder@localhost/catalogue';
  assert.equal(readConfig({ DATABASE_URL: databaseUrl }).PORT, 3000);
  assert.throws(() => readConfig({ DATABASE_URL: 'PRIVATE_VALUE' }), /^Error: Invalid configuration fields: DATABASE_URL$/);
  assert.throws(() => readConfig({ DATABASE_URL: databaseUrl, NODE_ENV: 'production' }), /APP_ORIGIN/);
  assert.throws(() => readConfig({ DATABASE_URL: databaseUrl, APP_ORIGIN: 'PRIVATE_VALUE' }), /^Error: Invalid configuration fields: APP_ORIGIN$/);
  for (const invalid of ['postgresql:catalogue', 'postgresql://localhost', databaseUrl + '?host=other']) {
    assert.throws(() => readConfig({ DATABASE_URL: invalid }), /DATABASE_URL/);
  }
});

test('isolates integration tests from configured pooled and direct application databases', () => {
  const pooled = 'postgresql://app@ep-sample-pooler.example.test/app?sslmode=require';
  const direct = 'postgresql://app@ep-sample.example.test/app';
  assert.throws(() => testDatabaseTarget({ DATABASE_URL: pooled, TEST_DATABASE_URL: direct }), /separate disposable database/);
  assert.throws(() => testDatabaseTarget({
    DATABASE_URL_UNPOOLED: direct, TEST_DATABASE_URL: 'postgres://other@ep-sample.example.test:5432/app?schema=test'
  }), /separate disposable database/);
  const local = testDatabaseTarget({
    DATABASE_URL: 'postgresql://localhost/app', TEST_DATABASE_URL: 'postgresql://127.0.0.1/disposable'
  });
  assert.equal(local.pathname, '/disposable');
});
