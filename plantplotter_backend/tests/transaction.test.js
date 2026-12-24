const assert = require('node:assert/strict');
const test = require('node:test');
const { transaction } = require('../utils/transaction');

test('an intentional rollback failure discards the client without a second attempt', async () => {
  const events = [];
  const failure = new Error('Rollback failed');
  const client = {
    async query(sql) {
      events.push(sql);
      // A retry would appear to succeed and incorrectly return this client to the pool.
      if (sql === 'ROLLBACK' && events.length === 2) throw failure;
    },
    release(discard) { events.push({ discard }); }
  };
  const pool = { connect: async () => client };
  await assert.rejects(transaction(pool, (_, rollback) => rollback(null)), error => error === failure);
  assert.deepEqual(events, ['BEGIN', 'ROLLBACK', { discard: true }]);
});
