# Studio news

A single editorial team writes together in a private draft. Publishing creates a sanitized article visible to signed-in readers. Run from a Node 24 checkout after `npm ci`. Keep the same shell and keys for the lifetime of the sandbox.

```bash
DIR=$(mktemp -d)
export XDG_CONFIG_HOME="$DIR/config"
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)
export DRAFT_DB="$DIR/draft.db"
export MISTRI_AUTH_ADMIN_EMAIL=manager@example.test
read -rsp 'Choose a long administrator password: ' MISTRI_AUTH_ADMIN_PASSWORD
export MISTRI_AUTH_ADMIN_PASSWORD
node examples/databases/publishing/seed.mjs "$DIR/studio.db"
args=(--config "$DIR/studio.db.json" --app examples/apps/publishing)
node --import tsx packages/mistri/src/server/index.ts migrate stores up "${args[@]}"
node --import tsx packages/mistri/src/server/index.ts check "${args[@]}"
node --import tsx packages/mistri/src/server/index.ts "${args[@]}" --port 4311
```

Create editor and reader accounts as the manager. Open **Newsroom** in the manager and editor sessions at the same time. Edit the shared text, wait for sync and press **Publish update**. A reader can open **Studio news**. The draft route checks the editor or manager role on every request.

The draft uses one fixed room for the whole team, with SQLite compare-and-set storage. The command publishes a snapshot through `field.richText`. Publishing leaves the draft in place for the next revision. Serve at the root path. For multiple teams, bind the room and display name to verified membership. Use a new generation when replacing a room.

Run `node --import tsx --test examples/apps/publishing/tests/*.test.ts` for the HTTP acceptance test.
