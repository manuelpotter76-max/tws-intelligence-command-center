# Command Center runbook

Plain steps for keeping the Command Center running and fixing it when something goes wrong. Each section stands on its own.

Golden rule: nothing here ever touches TampaWebsiteServices.com. If a step seems to need a website resource, stop.

## Where everything lives

| What | Where |
| --- | --- |
| App (staging) | https://tws-intelligence-command-center.vercel.app (Vercel login required) |
| Code | GitHub `manuelpotter76-max/tws-intelligence-command-center` |
| Hosting | Vercel team TPG, project `tws-intelligence-command-center` |
| Database and sign-in | Supabase org "Manny Potter", project `tws-intelligence-command-center` (`qsrhjmutyhxjhejvcgqj`) |
| Backups | GitHub repo > Actions > "Weekly backup and restore drill" > a run > Artifacts (kept 35 days) |
| Decisions | `docs/adr/` |
| Separation from the website | `docs/isolation-inventory.md` |

## Backup secret (one-time setup)

The weekly backup needs the database connection string, saved as a GitHub secret. It never goes in chat, code or email.

1. Open https://supabase.com/dashboard/project/qsrhjmutyhxjhejvcgqj
2. Click **Connect** at the top of the page.
3. Pick **Session pooler** and copy the connection string. It starts with `postgresql://postgres.qsrhjmutyhxjhejvcgqj:`
4. The string contains `[YOUR-PASSWORD]`. Replace that with the database password.
   - Don't know it? Open https://supabase.com/dashboard/project/qsrhjmutyhxjhejvcgqj/database/settings (or the cylinder **Database** icon in the far-left sidebar, then **Settings**), click **Reset database password**, generate one and copy it before closing. This is not your Supabase login password, and the app doesn't use it.
5. Open https://github.com/manuelpotter76-max/tws-intelligence-command-center/settings/secrets/actions
6. Click **New repository secret**. Name: `SUPABASE_DB_URL`. Value: the full string from step 4. Click **Add secret**.
7. Test it: go to **Actions > Weekly backup and restore drill > Run workflow > Run workflow**. Both jobs should turn green in a few minutes.

Use the **Session pooler** string, not the "Direct connection" one. GitHub's machines can't reach the direct address.

## Backup passphrase (one-time setup)

Backups are encrypted before they're stored in GitHub. The passphrase is the only way to open them, so keep a copy somewhere safe outside GitHub, like your password manager.

1. Make a long random passphrase (at least 20 characters). A password manager's generator works.
2. Save it in your password manager as "Command Center backup passphrase".
3. Open https://github.com/manuelpotter76-max/tws-intelligence-command-center/settings/secrets/actions, click **New repository secret**, name it `BACKUP_PASSPHRASE`, paste it and save.
4. Run **Actions > Weekly backup and restore drill > Run workflow** to check it.

If the passphrase is lost, old backups can't be opened. Make a new one and update the secret: from then on, new backups use it.

To open a backup by hand: download the artifact, then run `gpg -d backup.tar.gz.gpg | tar xzf -` and enter the passphrase.

## Weekly backup: what happens

Every Monday at 07:17 UTC (2:17 or 3:17 am Eastern), GitHub runs two jobs:

1. **Back up.** Copies the app's tables, functions and security rules, plus each staff member's user ID and email, and records how many rows are in each table. The backup script refuses to run against any database other than this project. The copy is encrypted with your passphrase (AES-256) before GitHub stores it.
2. **Restore drill.** Restores that backup into a brand-new throwaway database, then checks that:
   - the files weren't damaged
   - every table has the same number of rows
   - every table still has row-level security, the access rules exist, the worker functions exist, and both audit logs are still append-only

A red X on either job means something went wrong. GitHub emails the repo owner when a scheduled run fails.

Supabase also takes its own daily backups on the Pro plan (Dashboard > Database > Backups). Ours is a second, independent copy that we prove we can restore.

## Restore for real

Try the easy path first.

**A. Supabase's own daily backup** (data lost or damaged in the last 7 days)
1. Supabase dashboard > this project > **Database > Backups**.
2. Pick the latest backup from before the problem and click **Restore**. The project is unavailable for a few minutes.
3. Sign in to the app and check the Overview counts and the Audit page.

**B. Our weekly backup** (Supabase's backups don't help, or you need a copy elsewhere)
1. Download the backup artifact from the GitHub Actions run you want.
2. Create a **new** Supabase project in the same org. Don't restore over a working database.
3. Apply the migrations in `supabase/migrations/` in order (the Supabase SQL editor works).
4. Recreate the staff sign-ins first, with the same user IDs as in `auth_users.csv`. The data refers to them, so they must exist before step 5. Ask the developer to do this.
5. Restore the data: `pg_restore --no-owner --data-only --dbname "<new project session pooler string>" app.dump`. The knowledge tables refuse writes to finished versions, so the developer either restores them with triggers disabled or simply re-runs **Stage knowledge snapshot** and re-activates the version.
6. Point Vercel's `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` at the new project and redeploy.

Option B touches auth and app settings, so do it with the developer, not alone.

## Knowledge library (M2)

The library is your `tws-marketing-intelligence` repo at the approved RC.10 commit, loaded as a read-only, versioned snapshot. Nobody can edit a loaded version. Fixing something means loading a new version.

### Knowledge source token (one-time setup)

The loader reads `tws-marketing-intelligence` from GitHub, so it needs a read-only key to that one repo.

1. Open https://github.com/settings/personal-access-tokens/new
2. **Token name:** `command-center-knowledge-read`. **Expiration:** 90 days.
3. **Resource owner:** `manuelpotter76-max`.
4. **Repository access:** choose **Only select repositories**, then pick `tws-marketing-intelligence`. Nothing else.
5. **Permissions > Repository permissions > Contents:** set to **Read-only**. Leave everything else as **No access**. (GitHub adds "Metadata: Read-only" automatically.)
6. Click **Generate token** and copy it. GitHub only shows it once.
7. Open https://github.com/manuelpotter76-max/tws-intelligence-command-center/settings/secrets/actions, click **New repository secret**, name it `KNOWLEDGE_SOURCE_TOKEN`, paste the token and save. Don't paste it anywhere else.

When it expires, make a new one the same way and replace the secret.

### Load a new library version

1. GitHub > Actions > **Stage knowledge snapshot** > **Run workflow**.
2. The job checks every file against the approved list and counts every ID. If anything is off, it stops and writes nothing.
3. When it's green, open the app > **Knowledge**. The new version shows as **staged**, with found and expected counts side by side.
4. If the counts match (742 / 721 / 81 / 114 for RC.10), click **Activate**.

### Roll back or withdraw

- **Roll back:** in **Knowledge**, older versions show **Roll back to this**. It takes effect on the next search.
- **Withdraw:** type a reason and click **Withdraw**. If it was the live version, search shows "no library version is live" until you activate another.

### Who can search

Nobody can search until an owner grants access in **Knowledge > Who can search**. Each grant names a workspace, role, purpose and which parts of the library they can see. Removing a grant takes effect on the next search.

## Remove someone's access right away

1. Sign in to the app > **Members** > find the person > **Revoke**. This takes effect on their next request. Any task they started that hasn't run yet is blocked, not run.
2. If they might know an admin login (Vercel, Supabase or GitHub), remove them from that service too, and reset the Supabase database password (see "Backup secret", step 4). Then update the `SUPABASE_DB_URL` GitHub secret with the new password, or next Monday's backup fails.

## Lost authenticator (MFA) device

Owners need their authenticator code for every admin action. If the owner's phone is lost:

1. Supabase dashboard > **SQL Editor**, run:
   `delete from auth.mfa_factors where user_id = (select id from auth.users where email = 'OWNER_EMAIL');`
2. Sign in to the app with the email link. It asks you to set up a new authenticator.
3. Check the app's **Audit** page afterward for anything you don't recognize.

## A bad deploy broke the app

1. Vercel > project `tws-intelligence-command-center` > **Deployments**.
2. Find the last deployment that worked, open its **⋯** menu and choose **Promote to Production** (or **Instant Rollback**).
3. Tell the developer which commit broke it. Fix it on a branch, never straight on `main`.

## A database change (migration) went wrong

Migrations only go to the live database after tests pass and the owner approves the merge. If one still causes trouble:

1. Don't run ad-hoc fixes in the SQL editor.
2. Have the developer write a new migration that undoes or repairs it, test it locally, and apply it the normal way.
3. If data was damaged, restore it (see "Restore for real").

## Costs running away

1. **Vercel:** project > Settings > pause the project. The website is a separate project and keeps running.
2. **Supabase:** if the dashboard offers **Pause project** (Settings > General), use it. Only this project pauses. If your plan doesn't offer pausing, contact Supabase support or lower the org spend cap. Remember the cap is shared with the website, so lowering it affects both.
3. The M1 app makes no AI calls. From M2 on, the app's own budget caps (owner-set, per workspace) stop tasks before they spend past the cap.

## Never

- Paste passwords, keys or connection strings into chat, email, tickets or code.
- Add a website key, website project ID or website database to this app. The app refuses to start if you do, and that's intended.
- Give anyone the Supabase service-role key for this app. The app doesn't use it.
- Restore a backup over the live database without a fresh backup taken first.
