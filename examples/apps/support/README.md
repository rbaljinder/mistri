# Studio help

Customers ask the studio a question and see their own tickets. Staff can answer once. Run from a Node 24 checkout after `npm ci`. Keep the same shell and keys for the lifetime of the sandbox.

```bash
DIR=$(mktemp -d)
export XDG_CONFIG_HOME="$DIR/config"
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)
export MISTRI_AUTH_ADMIN_EMAIL=manager@example.test
read -rsp 'Choose a long administrator password: ' MISTRI_AUTH_ADMIN_PASSWORD
export MISTRI_AUTH_ADMIN_PASSWORD
node examples/databases/support/seed.mjs "$DIR/studio.db"
args=(--config "$DIR/studio.db.json" --app examples/apps/support --policy examples/apps/support/policy.ts)
node --import tsx packages/mistri/src/server/index.ts migrate stores up "${args[@]}"
node --import tsx packages/mistri/src/server/index.ts check "${args[@]}"
node --import tsx packages/mistri/src/server/index.ts "${args[@]}" --port 4311
```

Sign in as the manager. Create two accounts with the customer role and an editor account. Open **Ask the studio** as one customer. The other customer sees no ticket. An editor opens the question and uses **Answer**. The first customer sees the reply.

The verified account ID comes from the session. The server applies `policy.ts` to reads and command targets. Neither customer can submit an answer or choose an owner.

Run `node --import tsx --test examples/apps/support/tests/*.test.ts` for the HTTP acceptance test.
