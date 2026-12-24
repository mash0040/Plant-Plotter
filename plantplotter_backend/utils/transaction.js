// All statements, including rollback, must use the same checked-out client.
const cancelled = Symbol('rollback');

async function transaction(pool, operation) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await operation(client, value => ({ [cancelled]: true, value }));
    if (result?.[cancelled]) {
      // Only a confirmed rollback makes this client safe to reuse.
      discard = true;
      await client.query('ROLLBACK');
      discard = false;
      return result.value;
    }
    await client.query('COMMIT');
    return result;
  } catch (error) {
    if (discard) throw error; // The intentional rollback itself failed. Never retry it.
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

module.exports = { transaction };
