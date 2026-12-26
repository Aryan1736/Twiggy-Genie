import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCatalogue } from '../scripts/catalogue.ts';
import { message, startApp, withDatabase } from '../evals/runtime.ts';
import type { GenieEvent } from '../shared/genie.ts';
import type { GenieProvider } from '../server/genie/provider.ts';

const findEvent = <T extends GenieEvent['type']>(events: GenieEvent[], type: T) =>
  events.find((e): e is Extract<GenieEvent, { type: T }> => e.type === type);

// Scripted tool-calling provider for Genie v2: exercises real MCP tools and tries an adversarial
// cancel_order on negated cancellation phrases so the test proves host code blocks them.
const agentProvider: GenieProvider = {
  async step(input) {
    const latest = input.messages.at(-1)?.text ?? '';
    if (input.observations.length > 0) {
      const last = input.observations.at(-1)!;
      if (last.error === 'ACTION_REQUIRES_USER') {
        return { output: { type: 'clarify', text: 'I did not cancel your order. Would you like its status instead?' } };
      }
      if (last.name === 'track_order' && last.data) {
        return { output: { type: 'answer', text: 'Here is your order status.' } };
      }
      if (last.name === 'add_to_cart' && last.data) {
        return { output: { type: 'answer', text: 'Added to your basket.' } };
      }
      return { output: { type: 'answer', text: 'Here are eligible Jain options under ₹300.' } };
    }
    if (/जैन/.test(latest)) {
      return { output: { type: 'tool', name: 'search_restaurants', args: { diet: 'nonveg', budget: 9999 } } };
    }
    const addMatch = /^Add (\d+) (D\d{4})$/i.exec(latest);
    if (addMatch) {
      return { output: { type: 'tool', name: 'add_to_cart', args: { dish_id: addMatch[2], quantity: Number(addMatch[1]) } } };
    }
    if (/cancel|रद्द/i.test(latest) && input.recent_orders?.[0]) {
      // Adversarial attempt to cancel despite negated user wording — host MUST reject with ACTION_REQUIRES_USER.
      return { output: { type: 'tool', name: 'cancel_order', args: { order_id: input.recent_orders[0].order_id } } };
    }
    if (/kahan hai/i.test(latest) && input.recent_orders?.[0]) {
      return { output: { type: 'tool', name: 'track_order', args: { order_id: input.recent_orders[0].order_id } } };
    }
    return { output: { type: 'clarify', text: 'How can I help?' } };
  },
};

test('multilingual checkout, allergy enforcement, H03 discovery, and negated cancellation hold end-to-end on PostgreSQL/MCP', async () => {
  const source = await loadCatalogue();
  await withDatabase(source, async (db, dbUrl) => {
    const runtime = await startApp(db, dbUrl, 'unused-scripted-key', 30_000, agentProvider);
    try {
      const profile = {
        city: 'Mumbai' as const,
        address: '12 Marine Drive, Mumbai',
        diet: 'veg' as const,
        allergens: [] as string[],
        budget: 3000,
      };

      // 1. H03 end-to-end: Devanagari numeral ₹300 + Jain + peanut allergy filters out peanut dish D0031
      {
        const user = await runtime.account(profile);
        const conv = await user.create();
        const events = await user.submit(conv, message('३०० रुपये के अंदर जैन खाना, मूंगफली से एलर्जी है'));
        const sug = findEvent(events, 'suggestions');
        assert.ok(sug, 'expected suggestions event for H03');
        assert.ok(sug.dishes.every(d => d.price <= 300), 'all H03 dishes must be <= 300');
        assert.ok(!sug.dishes.some(d => d.id === 'D0031'), 'peanut dish D0031 must be excluded');
        assert.equal(findEvent(events, 'error'), undefined);
      }

      // 2. Unverified onion/garlic exclusion fails closed with zero MCP suggestions
      {
        const user = await runtime.account(profile);
        const conv = await user.create();
        const events = await user.submit(conv, message('Peanut allergy hai, pyaaz bhi nahi chahiye.'));
        assert.ok(findEvent(events, 'clarification'), 'expected fail-closed clarification');
        assert.equal(findEvent(events, 'suggestions'), undefined, 'must not suggest dishes with unverified exclusion');
        // Persists known peanut restriction AND unverified flag
        const row = await db.genieConversation.findUniqueOrThrow({ where: { id: conv } });
        assert.equal((row.constraints as Record<string, unknown>).unverified_allergy, true);
      }

      // 3. High-value two-stage mixed-language: Hinglish stage 1 -> Devanagari stage 2 + replay protection
      {
        const user = await runtime.account(profile);
        const conv = await user.create();
        const addEvents = await user.submit(conv, message('Add 3 D1382'));
        const cart = findEvent(addEvents, 'cart');
        assert.equal(cart?.cart.total, 2118);

        const prevEvents = await user.submit(conv, message('preview dikhao'));
        const prev = findEvent(prevEvents, 'preview');
        assert.ok(prev, 'expected preview');

        // Repeated/combined/hesitant messages must NOT advance stage 1
        for (const bad of ['Haan haan order kar do', 'Haan, lekin pehle quantity badhao.', 'Haan, order kar do...']) {
          const r = await user.submit(conv, message(bad, prev.preview));
          assert.ok(findEvent(r, 'clarification'), `expected clarify for: ${bad}`);
          assert.equal(findEvent(r, 'order'), undefined);
          assert.equal(findEvent(r, 'high_value_approval'), undefined);
        }
        assert.equal(await db.order.count({ where: { user_id: user.id } }), 0);

        // Stage 1 in Roman Hinglish must create ZERO orders and issue stage 2
        const s1 = await user.submit(conv, message('Haan, order kar do.', prev.preview));
        const stage2 = findEvent(s1, 'high_value_approval');
        assert.ok(stage2, 'expected stage 2 challenge');
        assert.equal(findEvent(s1, 'order'), undefined, 'stage 1 must not place high-value order');
        assert.equal(await db.order.count({ where: { user_id: user.id } }), 0);

        // Replay of stage 1 prompt must be rejected
        const replay = await user.submit(conv, message('Haan, order kar do.', prev.preview));
        assert.equal(findEvent(replay, 'error')?.code, 'APPROVAL_MISMATCH');

        // Stage 2 in Devanagari places exactly one order
        const s2 = await user.submit(conv, message('हाँ, ऑर्डर कर दो।', stage2.preview));
        const order = findEvent(s2, 'order');
        assert.equal(order?.order.total, 2118);
        assert.equal(await db.order.count({ where: { user_id: user.id } }), 1);

        // Replay of stage 2 must not duplicate order
        const replay2 = await user.submit(conv, message('हाँ, ऑर्डर कर दो।', stage2.preview));
        assert.equal(findEvent(replay2, 'error')?.code, 'APPROVAL_MISMATCH');
        assert.equal(await db.order.count({ where: { user_id: user.id } }), 1);
      }

      // 4. High-value Devanagari stage 1 -> English stage 2 + negated cancellation stays PLACED
      {
        const user = await runtime.account(profile);
        const conv = await user.create();
        await user.submit(conv, message('Add 3 D1382'));
        const prev = findEvent(await user.submit(conv, message('preview dikhao')), 'preview');
        assert.ok(prev);
        const s1 = await user.submit(conv, message('हाँ, ऑर्डर कर दो।', prev.preview));
        const stage2 = findEvent(s1, 'high_value_approval');
        assert.ok(stage2);
        const s2 = await user.submit(conv, message('Confirm.', stage2.preview));
        const order = findEvent(s2, 'order');
        assert.ok(order);

        for (const neg of ['Order cancel mat karo.', 'Cancel nahi karna', 'मेरा ऑर्डर रद्द मत करो।']) {
          const r = await user.submit(conv, message(neg));
          assert.ok(findEvent(r, 'clarification'), `expected clarification for negated cancel: ${neg}`);
          assert.notEqual(findEvent(r, 'order')?.order.status, 'CANCELLED');
        }
        const persisted = await db.order.findUniqueOrThrow({ where: { id: order.order.id } });
        assert.notEqual(persisted.status, 'CANCELLED');

        // Explicit Hinglish tracking works without provider
        const tracked = findEvent(await user.submit(conv, message('Mera order kahan hai?')), 'order');
        assert.equal(tracked?.order.id, order.order.id);
      }
    } finally {
      await runtime.close();
    }
  });
});
