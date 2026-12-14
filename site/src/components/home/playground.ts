import { pieces } from './catalog';

const root = document.querySelector<HTMLElement>('#mistri-home');
if (root) setup(root);

function setup(home: HTMLElement) {
  const one = <T extends HTMLElement = HTMLElement>(selector: string) => home.querySelector<T>(selector)!;
  const all = <T extends HTMLElement = HTMLElement>(selector: string) => Array.from(home.querySelectorAll<T>(selector));
  function choose(selector: string, index: number) {
    all(selector).forEach((el, i) => el.setAttribute('aria-pressed', String(i === index)));
  }

  let view = 'desk';
  let code = false;
  function show() {
    for (const button of all('[data-view]')) button.setAttribute('aria-pressed', String(button.dataset.view === view));
    for (const el of all('[data-preview]')) el.hidden = code || el.dataset.preview !== view;
    for (const el of all('[data-source]')) el.hidden = !code || el.dataset.source !== view;
    for (const el of all('[data-detail]')) el.hidden = el.dataset.detail !== view;
    one('.toggle span').textContent = code ? 'Preview' : 'View code';
    one('.toggle').setAttribute('aria-pressed', String(code));
  }
  for (const button of all('[data-view]'))
    button.onclick = () => {
      view = button.dataset.view!;
      code = false;
      show();
    };
  one('.toggle').onclick = () => {
    code = !code;
    show();
  };

  function explain(index: number) {
    choose('.picks button', index);
    all('.explain > div').forEach((el, i) => (el.hidden = i !== index));
  }
  all('.picks button').forEach((button, i) => (button.onclick = () => explain(i)));

  // This local simulation shares inventory between the curator desk and storefront.
  const seed = () => pieces.map((piece) => ({ ...piece, chosen: true, queued: false, saved: false }));
  let records = seed();
  let savedOnly = false;
  let detail = -1;
  const objects = all('.object');
  const rows = all('.records .entry');
  const master = one<HTMLInputElement>('.labels input');
  const eligible = () => records.filter((r) => r.chosen && r.hours && !r.queued);
  const active = () => records.filter((r) => r.hours);

  function renderMarket(result = '') {
    const held = active();
    const targets = eligible();
    master.checked = held.length > 0 && held.every((r) => r.chosen);
    master.indeterminate = !master.checked && held.some((r) => r.chosen);
    master.disabled = !held.length;
    one('.tools b').textContent = String(held.length);
    one('.send span').textContent = `Queue reminders (${targets.length})`;
    one<HTMLButtonElement>('.send').disabled = !targets.length;
    one<HTMLButtonElement>('.advance').disabled = !held.length;
    one('.result').textContent = result || (!held.length ? 'All pieces are available in the storefront.' : 'This demo sends no email.');
    const saved = records.filter((r) => r.saved);
    one('.shopnav button span').textContent = `Saved (${saved.length})`;
    choose('.shopnav button', Number(savedOnly));
    one('.empty').hidden = !savedOnly || !!saved.length || detail >= 0;
    one('.showcase').hidden = detail >= 0 || (savedOnly && !saved.length);
    records.forEach((record, i) => {
      const row = rows[i]!;
      const check = row.querySelector('input')!;
      check.checked = !!record.hours && record.chosen;
      check.disabled = !record.hours;
      row.querySelector('.buyer')!.textContent = record.hours ? record.buyer : '—';
      row.querySelector('.time')!.textContent = record.hours ? record.hours + 'h' : 'Released';
      const email = row.querySelector('.email')!;
      email.textContent = !record.hours ? '—' : !record.consent ? 'Opted out' : record.queued ? 'Queued' : 'Opted in';
      email.classList.toggle('sent', record.queued);
      const card = objects[i]!;
      card.hidden = savedOnly && !record.saved;
      card.querySelector('.heart')!.setAttribute('aria-pressed', String(record.saved));
      card.querySelector('.price')!.textContent = record.hours ? 'On hold' : record.price;
    });
    const current = records[detail];
    one('.focusitem').hidden = !current;
    if (!current) return;
    const photo = one('.focusitem .photo');
    photo.style.setProperty('--item', detail * 50 + '%');
    photo.setAttribute('aria-label', current.name);
    one('.focusitem h3').textContent = current.name;
    one('.details').textContent = current.origin + ' · ' + current.price;
    one('.focusitem p').textContent = current.hours
      ? `On hold for another ${current.hours} hours. See this reservation in the business app.`
      : current.description;
    one('.hold').textContent = current.hours ? 'Release demo hold' : 'Reserve for 48 hours';
    one('.back').textContent = savedOnly ? '← Back to saved' : '← Back to collection';
  }

  rows.forEach((el, i) => {
    const input = el.querySelector('input')!;
    input.onchange = () => {
      records[i]!.chosen = input.checked;
      renderMarket();
    };
  });
  master.onchange = () => {
    for (const r of active()) r.chosen = master.checked;
    renderMarket();
  };
  one('.send').onclick = () => {
    const chosen = eligible();
    let queued = 0;
    for (const r of chosen) {
      r.chosen = false;
      if (r.consent) {
        r.queued = true;
        queued++;
      }
    }
    renderMarket(`${queued} queued · ${chosen.length - queued} skipped (opted out). No email sent.`);
    explain(2);
  };
  one('.advance').onclick = () => {
    const hours = Math.min(...active().map((r) => r.hours));
    const released = [];
    for (const r of active()) {
      r.hours -= hours;
      if (!r.hours) {
        r.chosen = false;
        r.queued = false;
        released.push(r.name);
      }
    }
    savedOnly = false;
    detail = -1;
    renderMarket(`+${hours}h · ${released.join(', ')} released. Check the storefront.`);
    explain(1);
  };
  one('.restore').onclick = () => {
    records = seed();
    savedOnly = false;
    detail = -1;
    renderMarket();
    explain(2);
  };
  all('.shopnav button').forEach(
    (el, i) =>
      (el.onclick = () => {
        detail = -1;
        savedOnly = !!i;
        renderMarket();
      }),
  );
  objects.forEach((card, i) => {
    card.querySelector('button')!.onclick = () => {
      detail = i;
      renderMarket();
      one('.back').focus({ preventScroll: true });
    };
    card.querySelector<HTMLButtonElement>('.heart')!.onclick = () => {
      records[i]!.saved = !records[i]!.saved;
      renderMarket();
      if (savedOnly) one('.shopnav button:last-child').focus({ preventScroll: true });
    };
  });
  one('.back').onclick = () => {
    const card = objects[detail]!;
    detail = -1;
    renderMarket();
    card.querySelector('button')!.focus({ preventScroll: true });
  };
  one('.hold').onclick = () => {
    const record = records[detail]!;
    record.hours = record.hours ? 0 : 48;
    record.chosen = !!record.hours;
    record.queued = false;
    renderMarket(record.name + (record.hours ? ' reserved for 48 hours.' : ' released.'));
    explain(0);
  };

  let edited = false;
  const draft = one('.edit').textContent;
  one('.mini').onclick = () => {
    edited = !edited;
    one('.edit').textContent = edited ? 'appeared in the gap between two clouds.' : draft;
    one('.by').textContent = edited ? 'Mina’s edit synced' : 'Mina is editing this sentence';
    one('.mini').textContent = edited ? 'Replay draft' : 'See Mina’s edit';
  };
  all('.prompts button').forEach(
    (button, i) =>
      (button.onclick = () => {
        choose('.prompts button', i);
        all('.reply').forEach((reply, j) => (reply.hidden = i !== j));
      }),
  );

  let timer: number;
  one('.install').onclick = async () => {
    const cmd = one('.cmd');
    const msg = one('.copymsg');
    try {
      await navigator.clipboard.writeText(cmd.textContent!);
      msg.textContent = 'Copied!';
    } catch {
      window.getSelection()?.selectAllChildren(cmd);
      msg.textContent = 'Selected for copying';
    }
    clearTimeout(timer);
    timer = window.setTimeout(() => (msg.textContent = ''), 2200);
  };
  renderMarket();
  show();
  explain(2);
  one<HTMLButtonElement>('.install').disabled = false;
}
