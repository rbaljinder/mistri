# Tick from Mistri v1.15.7

This fixture pins [the released App](https://github.com/rbaljinder/mistri/blob/8ac98386443b3a67f25f75841cfe2ffaf25739aa/examples/apps/tick/app.ts) as plain text so the current formatter and example updates leave it untouched. Its Git blob is `f260ea915cb025010400f9c635785553f6e78924`.

The upgrade case in `test/app-build-cli.test.ts` installs this file as `app.ts` in a temporary project. It uses the original task schema with two synthetic records, builds with the current framework and queries the running App. It exercises source compatibility. Existing binary builds must still be rebuilt when the framework changes.

Keep this baseline when adding a newer one. To verify the snapshot, compare `git hash-object test/fixtures/releases/1.15.7/tick.ts.txt` with `git rev-parse v1.15.7:examples/apps/tick/app.ts`.
