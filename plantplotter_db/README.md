# Plant Plotter Database

Plant Plotter uses standard PostgreSQL through the Express API. The disposable validation target is PostgreSQL 16. The only active SQL files are `plantPlotterSchema.sql` and `data_instance.sql`.

## Fresh Installation

Use a new, empty UTF-8 database. The database owner needs permission to create tables, indexes, functions and triggers. From the repository root, run the following in PowerShell or a POSIX shell. Substitute your local role and skip the first command if you already created the database.

```sh
createdb -h localhost -U garden_user -E UTF8 garden_plotter
psql -X -v ON_ERROR_STOP=1 -h localhost -U garden_user -d garden_plotter -f plantplotter_db/plantPlotterSchema.sql
psql -X -v ON_ERROR_STOP=1 -h localhost -U garden_user -d garden_plotter -f plantplotter_db/data_instance.sql
```

Use a password prompt or a protected password file. Fresh installations must skip all upgrade migrations. Both scripts run in transactions. Stop on any error and investigate before retrying. The schema creates all nine tables, including signup limits, verification attempts and session-version fields. The seed supplies both the shared catalogue and the demo. Skip it only for a deliberately empty installation. Never rerun either file against a populated database.

The seed contains 103 catalogue entries and one demo user, `demo@plantplotter.com`, with ID 1 and unset preferences. It assigns explicit IDs to five gardens, 65 planted items, 23 tasks and 40 activities, then advances all five identity sequences. Use the [published demo credentials](../README.md#demo) to verify login. The restore command reads literal showcase rows from this same seed. Keep one literal INSERT per table and use doubled single quotes for apostrophes.

## Connection settings

Copy the [backend template](../plantplotter_backend/.env.example) into the backend workspace as `.env` for local development. Set a private `JWT_SECRET` and configure these server-only variables.

| Setting | Purpose |
| --- | --- |
| `DB_HOST`, `DB_PORT` | Database hostname and port (5432 by default) |
| `DB_NAME`, `DB_USER`, `DB_PASSWORD` | Database name, login role and password |
| `DB_CONNECTION_LIMIT` | Active connections per API process (10 by default) |
| `DB_QUEUE_LIMIT` | Maximum pending acquisitions per pool (50 by default), shared by queries and transactions |
| `DB_CONNECT_TIMEOUT_MS`, `DB_IDLE_TIMEOUT_MS` | Acquisition timeout (30000) and idle connection lifetime (60000) |
| `DB_SSL`, `DB_SSL_REJECT_UNAUTHORIZED` | Both must be true in production. Plain connections are for local development only. |
| `DB_SSL_CA_PATH` | Optional path to a trusted PEM CA file. Leave empty to use the Node trust store. |

Budget connections across all API instances and leave capacity for maintenance. Excess requests receive HTTP 503 with a retry delay. Use a standard PostgreSQL host and the individual settings above. A connection URL is unnecessary.

## Hosted cutover

1. Use an empty hosted PostgreSQL database. Neon is the preferred example. Confirm the selected plan's current free allowance, connection limits and suspension policy before use. Choose a direct database hostname for setup and restore. Keep the provider credentials in a secret manager.
2. Use the hosted database, role, host and port in the two `psql` commands above. Require `sslmode=verify-full` and a trusted CA via the PostgreSQL client settings. With a managed SQL console, run each complete file in order against the selected empty database. Check the seed counts before enabling writes.
3. Pause traffic and drain old API instances. Record the previous release and database configuration securely. There is no historical account import. **Rotate `JWT_SECRET` before serving any request against reused IDs.** Set the same fresh secret on every new instance. A previous token can otherwise match a newly allocated ID and session version. Existing sessions and pending verification attempts must start over.
4. On Render, configure the new `DB_*` values with verified TLS, `NODE_ENV=production`, the canonical frontend and reset URLs, and provider email delivery. Keep secrets out of Git and frontend variables. Start only the matching PostgreSQL API release.
5. Verify the [security requirements](../SECURITY.md), TLS, cookie behavior, real signup/reset delivery, rejection of old cookies, demo access, isolated account writes and recovery after idle time. Reopen traffic after the checks pass.
6. If verification fails, keep traffic paused. Preserve new data for investigation. Revert the API and database together only if a compatible previous database is still available. Use a fresh signing secret even on rollback. Otherwise repair the new installation before reopening. Never point an old API at the PostgreSQL database.

## Restore the shared demo

Run this from the repository root in a terminal when the shared demo has drifted
or before a recruiter review:

```sh
npm run demo:restore --workspace=plantplotter_backend
```

This Node command uses the backend's
database environment variables, filling missing values from
`plantplotter_backend/.env`. Existing environment variables take precedence.
Check that those settings target the intended database; the command prints its
host and database name. Production uses the backend's existing verified-TLS
settings. The current schema must already be installed.

**The command replaces all of the shared demo account's gardens, plants, tasks,
and activities, including visitor-created records.** Back up first and run during
a brief maintenance window with application writes paused. It restores the five
gardens, 65 planted items, 23 tasks, and 40 activities defined by
`data_instance.sql`, preserving its historical dates and showcase protection keys.
It does not execute the seed SQL or change accounts, passwords, normal-user data,
or the shared plant catalogue.

Success prints `Restore committed: 5 gardens, 65 plants, 23 tasks, 40 activities.`
The command commits or rolls back automatically and closes its connection; no further action is needed. On an error, inspect the reported problem before
retrying. Missing/ambiguous/inactive demo identities, disabled or missing cascade constraints, and inconsistent tracker ownership are refused. Lock waits are
limited to 10 seconds; finish other open transactions before trying again.

The demo owner is resolved from the stored reserved email, not a fixed user ID.
New database IDs are allocated, and all child garden references are remapped, so
repeated runs produce the same canonical content without duplicate records or ID
collisions with normal users. Record IDs and generated timestamps can change;
reload open demo pages and reopen gardens from My Gardens after a restore.

### Verify a restore

- Sign in with the published demo credentials and confirm five gardens appear.
- Open their planners and historical tracker entries; check that seed layouts
  and care records are back, temporary records are gone, and showcase Delete
  controls remain hidden. Confirm planner edits and task completion still work.
- Run the command again and refresh: counts and content should stay the same.
  Confirm a separate normal user's gardens and tracker data are unchanged.

The disposable validator (`node plantplotter_backend/scripts/validateFreshDatabase.js`)
also executes this command against PostgreSQL, including repeated restores, restoration
after all demo gardens are deleted, insert-failure rollback, cross-owner refusal,
normal-user preservation, and demo login/protection checks.

## Migrations

### Deferred account-role cleanup

The application treats the shared plant catalogue as read-only. Maintain catalogue
records through reviewed database or seed changes outside the application; ordinary
garden and placed-plant editing still belongs to each authenticated garden owner.

`users.role` and `idx_role` are retained for deployment compatibility. Application
authentication, JWTs, and profile responses no longer read, write, or expose account
roles. Role claims are ignored.
The schema, demo seed, and database validation checks retain the legacy column until
a separate cleanup is deployed.

Any future column-removal migration must run **after** all deployed API instances
and operational scripts have stopped reading or writing `users.role`. Update the
fresh-install schema, seed, and validators together with that narrowly scoped
migration. Do not apply a role-column drop as a pre-deployment migration or roll back
to role-dependent application code after dropping it.

### Historical files

These retained MySQL scripts are historical references only. PostgreSQL setup, validation and restore never run them.

- `demo_showcase_protection_migration.sql`
- `email_verification_migration.sql`
- `password_reset_migration.sql`
- `performance_indexes.sql`
- `session_version_migration.sql`
- `task_notes_migration.sql`
- `task_recurrence_migration.sql`
- `task_type_options_migration.sql`

### Showcase deletion protection

The schema enforces unique showcase keys per owner and allows multiple unkeyed records. The API uses the stored demo identity and key together. See [demo rules](../SECURITY.md#shared-demo-account).

### Email verification before account creation

The schema includes pending signups and shared rate limits. A verified user is created only after successful code verification. All API instances must use the same signing secret.

Abandoned attempts expire after 24 hours. Signup starts remove at most 100 expired
attempts and 100 expired limit rows per request, using indexed expiry columns.
Expired attempts cannot be used even before cleanup runs. No scheduled database
event or production migration runs automatically. A failed send retains an attempt
for retry and consumes sending budget. Without an email provider, signup fails
unless explicit local console delivery is enabled as described below.

For local development against a local database, set `NODE_ENV=development` and
`SIGNUP_EMAIL_MODE=console` in `plantplotter_backend/.env`, then restart the backend.
Create an account or use **Resend code** after its cooldown; copy the latest
`[development] Signup verification code:` from the backend terminal into the form.
No email is sent in this mode. All expiry, guess, and resend limits still apply.
An already-failed attempt requires a resend; changing configuration does not
reactivate its code. Console mode is refused outside explicit development mode.
Production uses `SIGNUP_EMAIL_MODE=email` (the default) and configured email delivery.

See [verification security](../SECURITY.md#new-account-email-verification) for expiry and retry behavior.

## Validation

From the repository root, run the backend suite, including static schema and setup-documentation checks:

```sh
npm test --workspace=plantplotter_backend
```

With Docker running, validate the SQL and authentication paths against disposable PostgreSQL 16:

```sh
node plantplotter_backend/scripts/validateFreshDatabase.js
```

This check creates an isolated container, imports only the active schema and seed, and starts the backend with temporary local settings. It verifies the documented demo login, unset preferences, and populated garden/planner/tracker API data, then exercises pending signup, code verification, login, reset-token persistence/consumption, session revocation, and invalid/reused reset links. It captures the development reset link locally without sending email. It also exercises queue saturation, database constraints, concurrent auth requests, date handling, recurrence and injected failures during signup, planner saves and restore. The validator uses its own loopback port, generated database credentials and a temporary API process. CI runs the same command. The disposable container is removed afterward.

For manual demo validation, sign in with the documented demo account after a fresh schema and seed import. Confirm all five showcase gardens are listed, open each planner to see its saved plants, and switch between gardens in Tracker to inspect tasks and activity history. Seed dates are fixed historical examples, so look in overdue/completed tasks and the matching historical calendar months rather than expecting activity today. Confirm Account Settings shows the protected demo profile without Preferences, save, or account-deletion controls.

For manual UI validation, connect the app to a fresh local setup, register a new account, verify the emailed code (or terminal code in explicit local console mode), sign out and back in, request a reset link, reset the password, and confirm the old password and previously signed-in session no longer work. Sign in with the new password and confirm reusing the reset link fails. Use a new account rather than the protected demo account. Real email delivery requires the provider settings in the [backend environment template](../plantplotter_backend/.env.example). With those settings blank in local development, password-reset links are logged; signup codes are printed only with the explicit local console mode described above.
