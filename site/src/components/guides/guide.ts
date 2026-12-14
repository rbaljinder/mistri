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

  const render = choices.length ? mail : root.querySelector('.reserve') ? reserve : workflow;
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
