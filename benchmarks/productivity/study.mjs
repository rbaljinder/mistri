// Local trial sheets only. No telemetry, prompts or identifying information.
import { readFileSync } from 'node:fs';

const tasks = ['database', 'approval', 'kiosk'];
const plan = [];
function trial(participant, task, condition) {
  plan.push({
    participant,
    task,
    condition,
    outcome: null,
    minutes: null,
    reviewMinutes: null,
    interventions: null,
    repairs: null,
    costUSD: null,
  });
}
for (let run = 1; run <= 5; run++) {
  for (const task of tasks) {
    for (const condition of run % 2 ? ['docs', 'skill'] : ['skill', 'docs']) trial('agent-' + run, task, condition);
  }
}
// Each participant works in both environments. Rotate task pairs and reverse the order.
for (let i = 0; i < 6; i++) {
  const conditions = i < 3 ? ['mistri', 'familiar'] : ['familiar', 'mistri'];
  for (const [j, condition] of conditions.entries()) trial('developer-' + (i + 1), tasks[(i + j) % 3], condition);
}

function summarize(rows) {
  if (!Array.isArray(rows) || rows.length !== plan.length) throw new Error('Keep every scheduled attempt, including timeouts.');
  const groups = new Map();
  const outcomes = ['pass', 'fail', 'timeout', 'access-failure', 'duplicate-effect'];
  for (const [i, row] of rows.entries()) {
    if (['participant', 'task', 'condition'].some((key) => row[key] !== plan[i][key]))
      throw new Error('Unexpected assignment at row ' + (i + 1));
    const { condition, outcome, minutes, reviewMinutes, interventions, repairs, costUSD } = row;
    if (!groups.has(condition))
      groups.set(condition, {
        scheduled: 0,
        completed: 0,
        accepted: 0,
        firstPass: 0,
        unsafe: 0,
        minutes: [],
        review: 0,
        cost: 0,
        priced: 0,
      });
    const group = groups.get(condition);
    group.scheduled++;
    if (outcome === null) continue;
    if (
      !outcomes.includes(outcome) ||
      [minutes, reviewMinutes, interventions, repairs, costUSD ?? 0].some((value) => !Number.isFinite(value) || value < 0) ||
      !Number.isInteger(interventions) ||
      !Number.isInteger(repairs)
    )
      throw new Error('Invalid result at row ' + (i + 1));
    group.completed++;
    group.review += reviewMinutes;
    if (costUSD != null) {
      group.cost += costUSD;
      group.priced++;
    }
    if (outcome === 'access-failure' || outcome === 'duplicate-effect') group.unsafe++;
    if (outcome === 'pass') {
      group.accepted++;
      if (repairs === 0 && interventions === 0) group.firstPass++;
      group.minutes.push(minutes);
    }
  }
  return Object.fromEntries(
    [...groups].map(([condition, g]) => {
      const times = g.minutes.sort((a, b) => a - b);
      const middle = Math.floor(times.length / 2);
      return [
        condition,
        {
          scheduled: g.scheduled,
          completed: g.completed,
          accepted: g.accepted,
          firstPass: g.firstPass,
          unsafe: g.unsafe,
          reviewMinutes: g.review,
          medianAcceptedMinutes: !times.length ? null : times.length % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2,
          costPerAcceptedUSD: g.accepted && g.priced === g.completed ? g.cost / g.accepted : null,
        },
      ];
    }),
  );
}
const path = process.argv[2];
console.log(JSON.stringify(path ? summarize(JSON.parse(readFileSync(path, 'utf8'))) : plan, null, 2));
