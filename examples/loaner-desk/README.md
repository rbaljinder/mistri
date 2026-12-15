# Loaner Desk

Use the same checkout rule in the staff interface and over HTTP. A viewer can
see a camera but cannot lend it. A signed return from a kiosk can be retried
without freeing an item that someone else has since borrowed.

From a Mistri checkout on Node 24+ with dependencies installed, build and
export the example outside the checkout. Include the framework tarball so
the validation worker and command registry come from the same build.
The published 1.15.10 worker rejects valid commands in this example.
Skip this block in an exported copy.

```sh
npm run build
node examples/loaner-desk/create.mjs ../my-desk
npm pack --workspace @mistriwork/mistri --pack-destination ../my-desk
cd ../my-desk
```

## Try the rules

```sh
npm install --save-exact ./mistriwork-mistri-*.tgz
npm test
npm run prove-red
```

The suite creates disposable SQLite databases and local test accounts. Look
for the staff checkout, viewer refusal and duplicate kiosk delivery. The last
command runs two deliberately broken copies. It succeeds only if the tests
catch an overbroad grant and a callback that loses its stable retry key.

## Try the interface

```sh
npm run seed
npm run check
export BETTER_AUTH_SECRET="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
export MISTRI_AUTH_ADMIN_EMAIL=admin@example.test
export MISTRI_AUTH_ADMIN_PASSWORD="$(node -p "require('node:crypto').randomBytes(20).toString('hex')")"
npm start
```

Keep the generated secrets for subsequent starts. Open http://localhost:4746
and sign in with the local credentials above. Check out the camera to Ada,
choose tomorrow as the due date and return it from its loan record. The seed
refuses to overwrite an existing database. The kiosk runs in the tests only.

## Start from a database you already have

After seeding, run `npm run draft` once. Compare the generated resources in
`draft/` with the explicit roles in `app/app.ts` and checkout transaction in
`app/commands.ts`. Scaffolding discovers tables and relations. Review access
and define the commands before sharing a generated project.

To repeat on your own SQLite copy, use
`npx mistri ./copy.sqlite --scaffold-app ./my-app --name Sales`.
For PostgreSQL, set DATABASE_URL to a read-only connection and omit the file.
In the generated directory run `npm install` and `npx mistri check --app .`.

## Extend and upgrade

The extension in `app/jobs.ts` uses the public jobs API. The virtual kiosk
in `tests/return-kiosk.ts` uses the public testing API. To support another
device, keep its scan ID stable across retries and give it only the return
command. Test a successful delivery, a repeat and a rejected delivery.
Never use the fixture secret in a deployment.

For a framework upgrade, pin the new version with
`npm install --save-exact @mistriwork/mistri@<version>`, run the check,
the acceptance suite and both negative controls. Review the lockfile,
generated types and any change to authority.lock before accepting it.
