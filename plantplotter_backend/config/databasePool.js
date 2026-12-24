const { Pool, types } = require('pg');

// Calendar days must not become local-midnight Date objects and shift in JSON.
const calendarTypes = {
  getTypeParser(oid, format) {
    if (oid === types.builtins.DATE && format !== 'binary') return value => value;
    return types.getTypeParser(oid, format);
  }
};

function createDatabasePool({ queueLimit, ...config }) {
  const pool = new Pool({ ...config, types: calendarTypes });
  pool.on('error', error => console.error('Idle database connection lost', error.code));
  // A checked-out transaction client can disconnect between statements.
  pool.on('connect', client => client.on('error', error => {
    console.error('Database connection lost', error.code);
  }));

  // pg limits connections and acquisition time, but has no queue length option.
  // Check and enqueue synchronously through this single entry point.
  async function bounded(acquire) {
    if (pool.waitingCount >= queueLimit) {
      throw Object.assign(new Error('Database queue full'), { code: 'DB_QUEUE_FULL' });
    }
    return acquire();
  }

  return {
    connect: () => bounded(() => pool.connect()),
    query: (sql, values) => bounded(() => pool.query(sql, values)),
    end: () => pool.end()
  };
}

module.exports = { createDatabasePool };
