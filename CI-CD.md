# Server CI/CD

This Git repository is the Express/TypeScript API. The Netlify client is a separate repository. Node 26 is configured in `.nvmrc`, the package manifest, GitHub Actions and Render. The application's compiled entry point is `dist/server.js`. It loads local settings from `.env` beside `package.json` and uses injected settings in production.

## GitHub setup

1. In **Settings → Environments**, create `production` and restrict it to the `main` branch via **Selected branches and tags**.
2. Add the environment secret `RENDER_API_KEY`. Prefer a deploy-scoped key with access to this service when available. Add the environment variables `RENDER_SERVICE_ID` (the `srv-…` identifier) and `RENDER_SERVICE_URL` (the canonical HTTPS origin, no trailing slash). The workflow does not need a deploy hook or Atlas credentials.
3. Under **Settings → Rules → Rulesets**, block force pushes and deletion on `main`. If you adopt PR-only updates, require the observed **Server validation** and **Server security** checks. Requiring checks on branch updates can block direct pushes. Enable secret scanning, push protection and, where eligible, dependency review and default CodeQL in repository settings. Do not enable unrestricted Dependabot auto-merge.

If environment secrets are unavailable on your plan, the same names can be defined as repository secrets and variables. That fallback uses the workflow's explicit `main` restriction without environment-level access controls. Protect changes to workflow files and access to `main`.

## Render and Atlas setup

1. In the existing Render web service, select the **server** repository, branch `main`, and leave **Root Directory** blank. Set **Auto-Deploy** to **Off**. Build with `npm ci --include=dev && npm run build`, start with `npm start`, set Node to `26` and use `/health/ready` as the health check. A new service may use this repository's `render.yaml`. Avoid creating a second service if the existing one is already linked to production.
2. Set `NODE_ENV=production`, `TRUST_PROXY=1` for the normal Render proxy, `CORS_ORIGINS` to the exact HTTPS Netlify origin, and retain `COOKIE_SAMESITE=strict` for the same-origin Netlify proxy. Production secure cookies are required. Render supplies `PORT` and `RENDER_GIT_COMMIT`.
3. In **Render → Environment**, configure `MONGODB_URI` with an authorized Atlas database user and the intended database name in the URI, or set `MONGODB_DB_NAME`. Set a strong random `JWT_ACCESS_SECRET` there. Allow only the relevant Render outbound addresses or configured private network in Atlas. A replica set is required. If authentication fails, check the database user, URL encoding of special characters and authentication database in Atlas. Enter corrected values directly in Render.

The workflow requests the validated Git SHA using the [Render API](https://api-docs.render.com/reference/create-deploy). It reuses an in-progress or live release when possible, checks Render's status and confirms that the same commit responds from `/health/ready` with a successful MongoDB ping. An HTTP response accepting the deployment request alone does not pass the job.

## Validation and database safety

- Branch pushes, PRs targeting `main` or `develop`, and manual runs validate the project. Scheduled Monday runs audit dependencies. Validation caches npm downloads keyed by the lockfile, installs reproducibly, lints, type-checks, builds and runs the integration and compiled-startup tests. Only successful validation and security checks can queue a `main` deployment. GitHub serializes active production deploys and checks the current branch tip before issuing a deployment.
- GitHub tests start a temporary single-node MongoDB 8.3.16 replica set. Workers use unique randomized database names and check the connected name before syncing indexes or dropping a test database. CI rejects external test URIs. Locally, `MONGOMS_SYSTEM_BINARY` may point at an installed MongoDB executable; `TEST_MONGODB_URI` is restricted to a dedicated loopback test replica set. The compiled startup smoke test always provisions its own replica set.
- Inventory tests exercise authorization, receipts, sales, returns, damage and loss, conversions, concurrent sales, idempotency, bulk atomicity, corrections, stocktaking, reversals and rollback. They compare stored stock with an independent MongoDB aggregation of signed ledger movements. Analytics tests cover empty data, period boundaries and DST, pagination and indexes, valuation and currencies, reports and dashboards, stock sheets and exports.
- The security job checks for tracked private environment files and common credential patterns, and audits production and all dependencies. High and critical findings block deployment; lower severities remain visible. Dependabot proposes weekly updates. The focused repository check complements GitHub's full secret scanning.
- The production build and CI/CD do not run index synchronization, seeds, account creation, destructive migrations or test cleanup against Atlas. Starting the server only adds declared collections and indexes that are missing; it never changes or drops one. For an existing database, review any changed or removed index against staging and production index definitions first. Use an additive migration where possible. `npm run db:indexes:prod` is operator-only because it can drop unmanaged indexes. Use it only with an approved change, a tested backup and a recovery plan. Preserve backwards compatibility across rollouts and keep historical movement data.

## Local run and first release

```sh
npm ci
npm run lint
npm run typecheck
npm audit --omit=dev --audit-level=high
npm audit --audit-level=high
npm run build
npm run test:ci
```

On Windows PowerShell, use `npm.cmd` if script execution blocks `npm.ps1`. The server's development and normal production startup commands are `npm run dev` and `npm start` respectively. Local settings belong in `.env`, using `.env.example` for names and placeholders.

Check the first feature-branch workflow in **Actions → Server CI/CD**, then select **Run workflow → main** after configuring GitHub, Render and Atlas. Open the deployment job and verify the deploy ID and successful release summary. At the Render origin, `/health/live` should return 200, and `/health/ready` should return `status: ready` with that run's SHA. Only then deploy a client that needs the new API.

For failures, use the Actions step and Render deploy ID to find the cause. Review the server's safe startup diagnostics for URI format, authentication, DNS and networking. Correct secrets at the provider and rerun the failed job or manually run the workflow on the current `main`. For rollback, confirm schema and API compatibility, use Render's prior successful deployment or revert the commit, verify readiness and public API behavior, and check the client. Provider rollback does not restore or modify MongoDB data.
