# Clay Studio

A public booking site for one-person pottery lessons. Run from a Node 24 checkout after `npm ci`. Keep the same shell and keys for the lifetime of the sandbox.

```bash
DIR=$(mktemp -d)
export XDG_CONFIG_HOME="$DIR/config"
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)
export MISTRI_FORM_KEY=$(openssl rand -hex 32)
export MISTRI_AUTH_ADMIN_EMAIL=manager@example.test
read -rsp 'Choose a long administrator password: ' MISTRI_AUTH_ADMIN_PASSWORD
export MISTRI_AUTH_ADMIN_PASSWORD
node examples/databases/booking/seed.mjs "$DIR/studio.db"
args=(--config "$DIR/studio.db.json" --app examples/apps/booking)
node --import tsx packages/mistri/src/server/index.ts migrate stores up "${args[@]}"
node --import tsx packages/mistri/src/server/index.ts check "${args[@]}"
node --import tsx packages/mistri/src/server/index.ts "${args[@]}" --port 4311
```

Open [Workshops](http://127.0.0.1:4311/availability) signed out. Select **Reserve a place**, choose a workshop and keep the reference. Only the slot catalog is public. The form rechecks availability, claims the slot and inserts a private reservation in one transaction. A unique constraint also prevents overlapping holds. The seed offers three dates at 15:00 UTC, $45 each.

Sign in as the manager to read reservations. This example accepts one booking per workshop. Before public deployment decide how to confirm contact details and handle cancellations.

Run `node --import tsx --test examples/apps/booking/tests/booking.test.ts` to exercise two competing guests over HTTP.
