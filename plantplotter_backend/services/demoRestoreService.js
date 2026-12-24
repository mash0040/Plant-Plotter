const { transaction } = require('../utils/transaction');
const { loadDemoSeed } = require('../utils/demoSeedData');
const { isProtectedDemoAccount } = require('../utils/protectedDemoAccount');

const restoreError = message => Object.assign(new Error(message), { code: 'DEMO_RESTORE_REFUSED' });

const restoreDemoData = async (pool) => {
  // Validate the canonical dataset before connecting or deleting anything.
  const seed = loadDemoSeed();
  return transaction(pool, async connection => {
    await connection.query("SET LOCAL lock_timeout = '10s'");
    // Refuse schemas with missing, unvalidated or disabled cascade relationships.
    const { rows: [checks] } = await connection.query(`
      WITH required(child, column_name, parent) AS (VALUES
        ('gardens', 'user_id', 'users'), ('planted_items', 'garden_id', 'gardens'),
        ('garden_tasks', 'user_id', 'users'), ('garden_tasks', 'garden_id', 'gardens'),
        ('garden_activities', 'user_id', 'users'), ('garden_activities', 'garden_id', 'gardens')
      )
      SELECT current_setting('session_replication_role') = 'origin' AS enabled,
        bool_and(EXISTS (
          SELECT FROM pg_constraint c
          JOIN pg_attribute child_col ON child_col.attrelid = c.conrelid AND child_col.attname = column_name
          JOIN pg_attribute parent_col ON parent_col.attrelid = c.confrelid AND parent_col.attname = 'id'
          WHERE c.conrelid = to_regclass(child) AND c.confrelid = to_regclass(parent)
            AND c.conkey = ARRAY[child_col.attnum] AND c.confkey = ARRAY[parent_col.attnum]
            AND c.contype = 'f' AND c.convalidated AND c.confdeltype = 'c'
            AND NOT EXISTS (SELECT FROM pg_trigger WHERE tgconstraint = c.oid AND tgenabled NOT IN ('O', 'A'))
        )) AS complete
      FROM required`);
    if (!checks.enabled || !checks.complete) {
      throw restoreError('Restore requires the current schema with active cascading foreign keys.');
    }
    // A plain read avoids locking unrelated users while finding the reserved identity.
    const { rows: candidates } = await connection.query(
      "SELECT id FROM users WHERE LOWER(TRIM(email)) = 'demo@plantplotter.com'"
    );
    if (candidates.length !== 1) throw restoreError('Expected exactly one existing demo account. No account was created or changed.');
    const userId = candidates[0].id;
    const { rows: users } = await connection.query('SELECT id, email, is_active FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if (users.length !== 1 || !isProtectedDemoAccount(users[0]) || !users[0].is_active) {
      throw restoreError('The demo account is missing, inactive, or changed identity.');
    }
    // The owner lock serializes restores and blocks new FK-linked demo inserts.
    await connection.query('SELECT id FROM gardens WHERE user_id = $1 FOR UPDATE', [userId]);
    for (const table of ['garden_tasks', 'garden_activities']) {
      const { rows } = await connection.query(
        `SELECT record.user_id, garden.user_id AS garden_owner
         FROM ${table} record JOIN gardens garden ON garden.id = record.garden_id
         WHERE record.user_id = $1 OR garden.user_id = $2 FOR UPDATE`, [userId, userId]
      );
      if (rows.some(row => row.user_id !== userId || row.garden_owner !== userId)) {
        throw restoreError('Tracker ownership is inconsistent. Resolve it before restoring the demo.');
      }
    }
    // Explicit owner-scoped deletes, with foreign keys enabled throughout.
    await connection.query('DELETE FROM garden_tasks WHERE user_id = $1', [userId]);
    await connection.query('DELETE FROM garden_activities WHERE user_id = $1', [userId]);
    await connection.query('DELETE FROM planted_items plant USING gardens garden WHERE garden.id = plant.garden_id AND garden.user_id = $1', [userId]);
    await connection.query('DELETE FROM gardens WHERE user_id = $1', [userId]);

    const gardenIds = new Map();
    for (const [table, rows] of Object.entries(seed)) {
      for (const row of rows) {
        const { id, ...data } = row;
        if (Object.hasOwn(data, 'user_id')) data.user_id = userId;
        if (Object.hasOwn(data, 'garden_id')) data.garden_id = gardenIds.get(data.garden_id);
        const columns = Object.keys(data);
        const result = await connection.query(
          `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING id`,
          columns.map(column => data[column])
        );
        if (table === 'gardens') gardenIds.set(id, result.rows[0].id);
      }
    }
    return Object.fromEntries(Object.entries(seed).map(([table, rows]) => [table, rows.length]));
  });
};

module.exports = { restoreDemoData };
