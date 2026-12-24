const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const databaseDir = path.resolve(__dirname, '../../plantplotter_db');
const readSql = (file) => readFileSync(path.join(databaseDir, file), 'utf8').replace(/--[^\n]*/g, '');
const schema = readSql('plantPlotterSchema.sql');
const normalize = (sql) => sql.replace(/\s+/g, ' ').trim().toLowerCase();
const table = (name) => {
  const definition = schema.match(new RegExp(`CREATE TABLE ${name} \\(([\\s\\S]*?)\\n\\)`));
  assert.ok(definition, `Missing table ${name}`);
  return definition[1];
};

test('fresh schema contains the columns used by current backend flows', () => {
  // A contract inventory, not a SQL parser. The Docker check executes the real SQL.
  const required = {
    users: 'id username email password_hash session_version role avatar preferences is_active created_at updated_at reset_password_token_hash reset_password_expires',
    gardens: 'id user_id name description width height grid_size soil_type location status plant_count created_at updated_at',
    planted_items: 'id garden_id plant_id plant_name plant_emoji plant_size plant_category x_position y_position planted_date notes created_at updated_at',
    garden_activities: 'id garden_id user_id activity_type plant_name activity_date activity_time notes created_at updated_at',
    garden_tasks: 'id garden_id user_id title description notes plant_name task_type status priority due_date completed_at estimated_duration is_recurring recurring_pattern created_at updated_at',
    plant_library: 'id name emoji size category description spacing sunlight water_needs days_to_maturity soil_types companion_plants avoid_plants difficulty planting_depth created_at updated_at'
  };
  for (const [name, columns] of Object.entries(required)) {
    for (const column of columns.split(' ')) {
      assert.match(table(name), new RegExp(`^\\s*${column}\\s+`, 'm'), `${name}.${column}`);
    }
  }
  assert.doesNotMatch(table('users'), /\bpassword_reset_(?:token|expires)\b/);
});

test('garden deletion cascades to planted items, tasks, and activities', () => {
  for (const name of ['planted_items', 'garden_tasks', 'garden_activities']) {
    assert.match(table(name), /FOREIGN KEY \(garden_id\) REFERENCES gardens\(id\) ON DELETE CASCADE/);
  }
});

test('fresh schema enforces account, signup, task and index contracts', () => {
  assert.match(table('users'), /session_version INTEGER CHECK \(session_version >= 0\) NOT NULL DEFAULT 0/);
  assert.match(table('users'), /reset_password_expires TIMESTAMPTZ/);
  assert.match(table('pending_signups'), /credential_hash CHAR\(64\) NOT NULL UNIQUE/);
  assert.match(table('signup_limits'), /bucket_key VARCHAR\(100\) PRIMARY KEY/);
  assert.match(table('garden_tasks'), /notes VARCHAR\(2000\)/);
  assert.match(table('garden_tasks'), /is_recurring BOOLEAN NOT NULL DEFAULT FALSE/);
  assert.match(table('garden_tasks'), /recurring_pattern IS NOT NULL AND recurring_pattern IN \('daily', 'every-2-days', 'weekly', 'monthly'\)/);
  assert.match(table('garden_tasks'), /task_type IN \('water', 'fertilize', 'harvest', 'plant', 'prune', 'weed', 'inspect', 'treat', 'other', 'maintenance'\)/);
  for (const index of [
    'users (reset_password_token_hash)', 'gardens (user_id, updated_at)',
    'planted_items (garden_id, created_at)', 'plant_library (name)',
    'plant_library (category, name)', 'garden_tasks (user_id, garden_id, due_date)',
    'garden_activities (user_id, garden_id, activity_date, activity_time)'
  ]) assert.ok(normalize(schema).includes(' on ' + index + ';'), index);
});

test('setup docs distinguish fresh installation from every retained upgrade file', () => {
  const docs = readFileSync(path.join(databaseDir, 'README.md'), 'utf8');
  const fresh = docs.split('## Fresh Installation')[1]?.split('## Migrations')[0];
  assert.ok(fresh);
  assert.match(fresh, /Fresh installations must skip all upgrade migrations/);
  assert.match(fresh, /-f plantplotter_db\/plantPlotterSchema\.sql/);
  assert.match(fresh, /-f plantplotter_db\/data_instance\.sql/);
  assert.doesNotMatch(fresh, /-f .*?(?:migration|performance_indexes)\.sql/);
  for (const file of readdirSync(databaseDir).filter(name => name.endsWith('.sql'))) {
    assert.ok(docs.includes(`\`${file}\``), `Undocumented SQL file: ${file}`);
  }
  const rootDocs = readFileSync(path.resolve(databaseDir, '../README.md'), 'utf8');
  assert.match(rootDocs, /Fresh installations must skip all upgrade migrations/);
  assert.doesNotMatch(rootDocs, /Apply the relevant migrations after the base schema/);
});
