# Clay Studio

A public booking site for one-person pottery lessons. Run from a Node 24 checkout after `npm ci`. Keep the same shell and keys for the lifetime of the sandbox.

```bash
DIR=$(mktemp -d)
export XDG_CONFIG_HOME="$DIR/config"
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)
export MISTRI_FORM_KEY=$(openssl rand -hex 32)
export MISTRI_SECRETS_KEY=$(openssl rand -hex 32)
export MISTRI_AUTH_ADMIN_EMAIL=manager@example.test
read -rsp 'Choose a long administrator password: ' MISTRI_AUTH_ADMIN_PASSWORD
export MISTRI_AUTH_ADMIN_PASSWORD
node examples/databases/booking/seed.mjs "$DIR/studio.db"
args=(--config "$DIR/studio.db.json" --app examples/apps/booking --jobs examples/apps/booking/jobs.ts)
node --import tsx packages/mistri/src/server/index.ts migrate stores up "${args[@]}"
node --import tsx packages/mistri/src/server/index.ts check "${args[@]}"
node --import tsx packages/mistri/src/server/index.ts "${args[@]}" --port 4311
```

Open [Workshops](http://127.0.0.1:4311/availability) signed out. Select **Reserve a place**, choose a workshop and keep the reference. Only the slot catalog is public. The form rechecks availability, claims the slot and inserts a private reservation in one transaction. A partial unique index also prevents overlapping holds. The seed offers three dates at 15:00 UTC, $45 each.

Use a new disposable database for this edition. The previous booking example has no payment or check-in fields. Keep that database with its original App.

## Exercise the sandbox

Sign in as the manager and open **Settings**. Generate a random local key with `openssl rand -hex 32` and save it as the Studio sandbox signing key. In a second terminal at the repository root enter that same value and the form reference.

```bash
read -rsp 'Studio signing key: ' STUDIO_SIGNING_KEY
export STUDIO_SIGNING_KEY
read -rp 'Reservation reference: ' REF
node examples/apps/booking/sandbox.ts 4311 paid "$REF" pay_one
```

Open **Valid passes**. Use **Check in** to consume a pass once. Repeating the callback cannot restore it. The sandbox signs events and uses Mistri's integration endpoint, receipt store and service role. No card details or funds move.

- Refund with `node examples/apps/booking/sandbox.ts 4311 refunded "$REF" pay_one`. An unused place goes back on sale. A used place stays closed.
- To cancel an unpaid hold, take a fresh reference and use `cancelled` with a new payment ID. After payment, use a full refund instead.
- A payment ID belongs to one reservation. Amounts are USD cents. The example assumes an ordered provider and a trusted operator for checkout. Pending holds last until cancellation. Before public deployment, set an expiry policy and protect scarce slots against automated holds.

Run `node --import tsx --test examples/apps/booking/tests/booking.test.ts` to exercise competing guests, invalid signatures, replays, cancellations, refunds and admission on a disposable database.
