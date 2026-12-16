# Measure a business change

Create a local trial sheet with `node benchmarks/productivity/study.mjs > /tmp/trials.json`.
Use anonymous participant codes. Record the commit, model, tool versions, timeout,
dependency cache and assistance policy alongside the sheet. Keep prompts, customer
data and credentials out of the report. Obtain consent from participants.

Use the [Loaner Desk](../../examples/loaner-desk/README.md) schema and synthetic
data. Give each attempt a fresh copy and a task brief. Keep the acceptance tests
and reference solution out of the participant's working directory. Agree on
the same tests for each stack before timing.

| Task | Brief | Reviewer checks |
| --- | --- | --- |
| database | Starting with the seeded database, let staff edit loans and viewers inspect availability. | A viewer cannot submit an edit directly or read a restricted borrower field. |
| approval | Add a manager approval with one inbox notice to the lending app. | Denied updates change nothing. Repeat approval produces one notice. |
| kiosk | Add a signed return callback to the lending app without the jobs module. | Replay a delivery, interrupt a worker and try a bad signature. Only one return takes effect. |

Use the same agent and budget for the 30 fresh attempts, with ordinary docs or
the installed Mistri skill. For the six volunteer developers rotate task pairs
between Mistri and a familiar stack. Record prior experience and have another
person review the solutions. These are small directional samples.

Fill in elapsed and review minutes, repairs, interventions and outcome for each
attempt. Use `pass`, `fail`, `timeout`, `access-failure` or `duplicate-effect`.
Record actual costs when known. Keep unrun attempts as null. Run
`node benchmarks/productivity/study.mjs /tmp/trials.json`. Report completion and
acceptance counts alongside medians. Cost per acceptance includes failed trials.
Investigate any unsafe outcome before making a productivity claim.

For an opt-in pilot, record how many teams complete both an allowed action and
a verified refusal unaided. Follow up after 30 days to count how many of those
teams shipped a second independent business rule change.
