import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preferenceRequest } from '../server/genie/language.ts';
import { extractPreferences, rankByPreferences } from '../server/genie/preferences.ts';

test('preference counts are per order, with recency breaking frequency ties', () => {
  const order = (date: number, cuisine: string, ...ids: string[]) =>
    ({ created_at: new Date(date), cuisine, items: ids.map(dish_id => ({ dish_id })) });
  const memory = extractPreferences([
    order(4, 'South Indian', 'D0004', 'D0004'),
    order(1, 'North Indian', 'D0001'),
    order(2, 'north-indian', 'D0001', 'D0002'),
    order(3, 'Chinese', 'D0003')
  ]);
  assert.deepEqual([...memory.dishes], [
    ['D0004', { count: 1, recent: 4 }], ['D0001', { count: 2, recent: 2 }],
    ['D0002', { count: 1, recent: 2 }], ['D0003', { count: 1, recent: 3 }]
  ]);
  assert.deepEqual(memory.cuisines.get('north indian'), { count: 2, recent: 2 });

  const options = [
    { id: 'D0100', cuisine: 'Neither' }, { id: 'D0101', cuisine: 'Chinese' },
    { id: 'D0102', cuisine: 'South Indian' }, { id: 'D0103', cuisine: 'North Indian' },
    { id: 'D0002', cuisine: 'North Indian' }, { id: 'D0003', cuisine: 'Chinese' },
    { id: 'D0004', cuisine: 'South Indian' }, { id: 'D0001', cuisine: 'North Indian' },
    { id: 'D0104', cuisine: 'North Indian' }
  ];
  assert.deepEqual(rankByPreferences(options, memory).map(row => row.dish.id),
    ['D0001', 'D0004', 'D0003', 'D0002', 'D0103', 'D0104', 'D0102', 'D0101', 'D0100']);
  assert.deepEqual(rankByPreferences(options, extractPreferences([])).map(row => row.dish), options);
});

test('memory routing accepts broad reads and leaves specific or unsupported requests to existing discovery', () => {
  for (const prompt of ['What should I eat?', 'Suggest something nice', 'Recommend a vegetarian dish under ₹200',
    'Recommend something Jain no dairy in 25 minutes']) {
    assert.equal(preferenceRequest(prompt)?.explicit, false, prompt);
  }
  assert.equal(preferenceRequest('Recommend based on my order history')?.explicit, true);
  assert.equal(preferenceRequest('Recommend based on my past orders without peanuts under ₹220 in 45 minutes')?.explicit, true);
  assert.deepEqual(preferenceRequest('Suggest dinner based on my past orders without dairy'), { explicit: true, category: 'meal' });
  for (const prompt of ['Suggest dinner', 'Suggest dosa based on my past orders', 'Suggest Chinese food',
    'Suggest something from Dosa Junction', 'Recommend something without sesame', 'Add what I usually order',
    'Order something nice', 'Recommend something under 500 under 300']) {
    assert.equal(preferenceRequest(prompt), undefined, prompt);
  }
});
