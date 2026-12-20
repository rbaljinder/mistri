// Local simulations only. No accounts, writes, timers or outgoing email.
function setupGuide(root: HTMLElement) {
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const action = get<HTMLButtonElement>('.button');
  const lines = root.querySelectorAll('.example .ec-line');
  const choices = Array.from(root.querySelectorAll<HTMLInputElement>('.mail input'));
  let step = 0;

  function explain(message: string, start: number, end: number, result = '') {
    get('.response span').textContent = message;
    get('.response').dataset.result = result;
    lines.forEach((line, index) => line.classList.toggle('hit', index + 1 >= start && index + 1 <= end));
  }

  function reserve() {
    get('.flag').textContent = step ? 'Held by Jia' : 'Available';
    get('.act button span').textContent = ['Reserve as Jia', 'Try as Sam', 'Start again'][step]!;
    get('.act small').textContent = ['48-hour hold', 'Same listing', 'Two attempts'][step]!;
    if (step === 0) explain('Reserve the lamp, then try again as another buyer.', 2, 2);
    if (step === 1) explain('Jia has a 48-hour hold. Try the same listing as Sam.', 3, 7, 'success');
    if (step === 2) explain('“This piece was just reserved by another buyer.” Jia keeps the hold.', 9, 11, 'refused');
  }

  function workflow() {
    action.textContent = ['Post rent', 'Advance to deadline', 'Run again'][step]!;
    const labels = [
      ['Ready', 'Pending', 'Pending'],
      ['Complete', 'Waiting', 'Pending'],
      ['Complete', 'Elapsed', 'Complete'],
    ];
    root.querySelectorAll('.steps section').forEach((stage, index) => {
      stage.className = index < step || step === 2 ? 'done' : index === step ? 'running' : '';
      stage.querySelector('span')!.textContent = labels[step]![index]!;
    });
    if (step === 0) explain('Post June rent to start the workflow.', 2, 5);
    if (step === 1) explain('Advance the demo clock to the end of the grace period.', 8, 8);
    if (step === 2) explain('The workflow resumed and ran assessLateFees for June.', 9, 11, 'success');
  }

  function mail() {
    const selected = choices.filter((input) => input.checked);
    const skipped = selected.filter((input) => input.dataset.consent === 'no').length;
    action.textContent = step ? 'Try again' : `Mark shipped (${selected.length})`;
    action.disabled = !selected.length;
    for (const input of choices) {
      input.disabled = Boolean(step);
      const optedIn = input.dataset.consent === 'yes';
      const status = input.parentElement!.lastElementChild!;
      status.textContent = step && input.checked ? (optedIn ? 'Eligible' : 'Skipped') : optedIn ? 'Opted in' : 'Opted out';
    }
    if (step)
      explain(
        `${selected.length} marked shipped · ${selected.length - skipped} eligible · ${skipped} skipped. No email sent.`,
        7,
        9,
        'success',
      );
    else explain('Select orders to simulate a bulk update. This demo sends no email.', 3, 4);
  }

  function sheet() {
    action.textContent = ['Drag-fill 3 rows', 'Save batch (If-Match)', 'Run again'][step]!;
    const amounts = step === 0 ? ['$12,000', '$18,000', '$24,000'] : ['$15,000', '$20,000', '$25,000'];
    const stages = step === 0 ? ['Qualified', 'Qualified', 'Qualified'] : ['Proposal', 'Proposal', 'Proposal'];
    root.querySelectorAll('.sheet-amt').forEach((el, i) => {
      el.textContent = amounts[i]!;
      el.classList.toggle('staged', step === 1);
    });
    root.querySelectorAll('.sheet-stage').forEach((el, i) => {
      el.textContent = stages[i]!;
      el.classList.toggle('staged', step === 1);
    });
    get('.sheet-summary').textContent =
      step === 0
        ? 'Count 3 · Sum $54,000 · Avg $18,000'
        : step === 1
          ? 'Count 3 · Sum $60,000 · Avg $20,000 · 6 cells staged'
          : 'Count 3 · Sum $60,000 · Avg $20,000 · Saved';
    if (step === 0) explain('Drag-fill editable columns across rows. Read-only owner cells are skipped.', 2, 3);
    if (step === 1) explain('6 cells staged across 3 rows · owner skipped · ready for optimistic If-Match save.', 3, 5);
    if (step === 2) explain('Committed 3 rows with If-Match version checks · 0 conflicts.', 1, 7, 'success');
  }

  function liveSync() {
    action.textContent = ['Simulate Ana’s save', 'Simulate collision', 'Start again'][step]!;
    get('.sync-status').textContent = step === 0 ? 'Open' : 'In review';
    get('.sync-lock').textContent = step === 0 ? 'Ana · editing' : step === 1 ? 'Ana · saved' : 'Ana · editing notes';
    get('.sync-notes').textContent = 'Checking invoice line 3…';
    if (step === 0) explain('Ana has focus on status while you type in notes. Simulate Ana saving status.', 2, 3);
    if (step === 1) explain('status refreshed quietly to “In review” · your active notes draft stayed untouched.', 4, 5, 'success');
    if (step === 2)
      explain('RemoteMergeBanner: Ana also edited notes · your typing is preserved (Review changes or Keep yours).', 4, 5, 'refused');
  }

  function agentDag() {
    action.textContent = ['Run Wave 1 (parallel)', 'Run Wave 2 (writer)', 'Run again'][step]!;
    const labels = [
      ['Idle', 'Idle', 'Waiting on Wave 1'],
      ['Done · 510 tok', 'Done · 490 tok', 'Queued (serialized)'],
      ['Done · 510 tok', 'Done · 490 tok', 'Checkpoint · 850 tok'],
    ];
    root.querySelectorAll('.steps section').forEach((stage, index) => {
      stage.className = step === 2 ? 'done' : step === 1 ? (index < 2 ? 'done' : 'running') : '';
      stage.querySelector('span')!.textContent = labels[step]![index]!;
    });
    if (step === 0) explain('Wave 1 runs readonly researchers concurrently up to maxParallelReadOnly.', 3, 7);
    if (step === 1) explain('dag.node_update: Wave 1 completed in parallel (1,000 tokens · $0.004). Run Wave 2 writer.', 6, 7);
    if (step === 2) explain('dag.checkpoint → dag.complete: writer serialized & checkpointed · 1,850 tokens · $0.011.', 8, 10, 'success');
  }

  const render = choices.length
    ? mail
    : root.querySelector('.reserve')
      ? reserve
      : root.querySelector('.sheet')
        ? sheet
        : root.querySelector('.sync')
          ? liveSync
          : root.querySelector('.dag')
            ? agentDag
            : workflow;
  choices.forEach((input) => (input.onchange = render));
  action.onclick = () => {
    step = (step + 1) % (choices.length ? 2 : 3);
    render();
  };
  get('.reset').onclick = () => {
    step = 0;
    choices.forEach((input) => (input.checked = true));
    render();
  };
  render();
}

document.querySelectorAll<HTMLElement>('.lesson').forEach((lesson) => {
  if (lesson.querySelector('.box')) setupGuide(lesson);

  const copy = lesson.querySelector<HTMLButtonElement>('.copy-example')!;
  const label = copy.querySelector('span')!;
  let timer: number;
  copy.onclick = async () => {
    const lines = Array.from(lesson.querySelectorAll('.example .ec-line .code'));
    try {
      await navigator.clipboard.writeText(lines.map((line) => line.textContent).join('\n'));
      label.textContent = 'Copied';
    } catch {
      window.getSelection()?.selectAllChildren(lesson.querySelector('pre code')!);
      label.textContent = 'Selected';
    }
    clearTimeout(timer);
    timer = window.setTimeout(() => (label.textContent = 'Copy'), 1800);
  };
});
