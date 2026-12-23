import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { holdAppWords } from '@mistriwork/kit/client/messages.js';
import { FormStatusSurface, type StatusFormPresentation } from './FormStatusSurface.js';

const form = (link?: StatusFormPresentation['save']['link']): StatusFormPresentation => ({
  id: 'apply',
  label: 'Apply for financing',
  input: [],
  save: {
    submit: ['consent'],
    statusCheck: {
      confirm: [
        { name: 'last_name', label: 'Last name' },
        { name: 'ssn_last4', label: 'Last four of your SSN' },
      ],
    },
    ...(link ? { link } : {}),
  },
});
const REFUSED = 'We could not find an application with those details. Check them and try again.';
const fetchMock = vi.fn();
const answer = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  json: async () => body,
});
const RIGHT = { receipt: 'APP-7K2M-QX4T-9BRD', confirm: { last_name: 'Lovelace', ssn_last4: '1234' } };
/** The server: the right details answer a state, anything else the one refusal; `signedIn` decides who the account routes see. */
function server(signedIn: boolean, mine: unknown[] = []) {
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/mine'))
      return signedIn ? answer(200, { applications: mine }) : answer(401, { code: 'unauthenticated', message: 'Sign in.' });
    const right = JSON.stringify(body) === JSON.stringify(RIGHT);
    if (url.endsWith('/status'))
      return right ? answer(200, { status: { status: 'In review' } }) : answer(404, { code: 'not_found', message: REFUSED });
    if (url.endsWith('/link'))
      return right
        ? answer(200, { linked: { reference: RIGHT.receipt }, status: { status: 'In review' } })
        : answer(404, { code: 'not_found', message: REFUSED });
    throw new Error(`unexpected ${url}`);
  });
}
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const failure = () => document.querySelector('.form-page-failure')!;
function fill(details: typeof RIGHT) {
  type('Reference', details.receipt);
  type('Last name', details.confirm.last_name);
  type('Last four of your SSN', details.confirm.ssn_last4);
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
}

test('the right details answer the state; any wrong one reads alike, marks no field and keeps what was typed', async () => {
  server(false);
  render(<FormStatusSurface form={form()} appName="Ignition" />);
  fireEvent.click(screen.getByRole('button', { name: 'Check status' }));
  // A blank field is said beside it: that knows nothing of any application.
  expect(await screen.findByText('Enter your reference.')).toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();

  const said: string[] = [];
  for (const wrong of [
    { ...RIGHT, receipt: 'APP-0000-0000-0000' },
    { ...RIGHT, confirm: { ...RIGHT.confirm, last_name: 'Byron' } },
    { ...RIGHT, confirm: { ...RIGHT.confirm, ssn_last4: '4321' } },
  ]) {
    fill(wrong);
    await waitFor(() => expect(failure()).not.toHaveAttribute('hidden'));
    said.push(failure().textContent ?? '');
    // Nothing points at the detail that was wrong.
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
    expect((screen.getByLabelText('Last name') as HTMLInputElement).value).toBe(wrong.confirm.last_name);
  }
  expect(new Set(said)).toEqual(new Set([REFUSED]));

  fill(RIGHT);
  expect(await screen.findByText('In review')).toBeInTheDocument();
  expect(failure()).toHaveAttribute('hidden');
  // A state, never an input: nothing typed is drawn outside its own field.
  expect(document.body.textContent).not.toContain('Lovelace');
  expect(screen.queryByRole('button', { name: 'Add to my account' })).toBeNull();
});

test("signed in, a form that links through the check adds it to the account and lists the account's own", async () => {
  server(true, [{ reference: 'APP-AAAA-BBBB-CCCC', status: { status: 'Received' } }]);
  render(<FormStatusSurface form={form({ statusCheck: true })} appName="Ignition" />);
  expect(await screen.findByRole('heading', { name: 'Your applications' })).toBeInTheDocument();
  expect(screen.getByText('APP-AAAA-BBBB-CCCC')).toBeInTheDocument();
  fill(RIGHT);
  fireEvent.click(await screen.findByRole('button', { name: 'Add to my account' }));
  expect(await screen.findByText(`${RIGHT.receipt} is now in your account.`)).toBeInTheDocument();
  const link = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/link'))!;
  // The same details again, from memory; the account is the session's, never the page's to say.
  expect(JSON.parse(String((link[1] as RequestInit).body))).toEqual(RIGHT);
});

test("signed out, the check offers the App's sign-in instead of the link", async () => {
  server(false);
  const onSignIn = vi.fn();
  render(<FormStatusSurface form={form({ statusCheck: true, sameDevice: true })} appName="Ignition" onSignIn={onSignIn} />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  fill(RIGHT);
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
  expect(onSignIn).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button', { name: 'Add to my account' })).toBeNull();
});

test('a step-up emails a code and opens the declared details with it; a wrong code is said and nothing opens', async () => {
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/status')) return answer(200, { status: { status: 'In review' } });
    if (url.endsWith('/stepup') && body.code === undefined) return answer(200, { sent: true });
    if (url.endsWith('/stepup'))
      return body.code === '246810'
        ? answer(200, { status: { status: 'In review' }, details: { first_name: 'Ada' } })
        : answer(404, { code: 'code_refused', message: 'That code is not right.' });
    throw new Error(`unexpected ${url}`);
  });
  const stepped = form();
  stepped.save.statusCheck.stepUp = 'email';
  render(<FormStatusSurface form={stepped} appName="Ignition" />);
  fill(RIGHT);
  fireEvent.click(await screen.findByRole('button', { name: 'Email me a code' }));
  const code = await screen.findByLabelText(/Code from the email/);
  expect(screen.getByRole('status')).toHaveTextContent('We sent a code to your email.');
  fireEvent.change(code, { target: { value: '111111' } });
  fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
  expect(await screen.findByText('That code is not right.')).toBeInTheDocument();
  expect(screen.queryByText('Ada')).toBeNull();
  fireEvent.change(code, { target: { value: '246810' } });
  fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
  expect(await screen.findByText('Ada')).toBeInTheDocument();
  // The details were asked again with the code: the code alone opens nothing.
  const last = JSON.parse(String(fetchMock.mock.calls.at(-1)![1].body));
  expect(last).toEqual({ ...RIGHT, code: '246810' });
});

test("a step-up on an integration's channel says a message to the phone number, never an email", async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/status')) return answer(200, { status: { status: 'In review' } });
    if (url.endsWith('/stepup')) return answer(200, { sent: true });
    throw new Error(`unexpected ${url}`);
  });
  const texted = form();
  texted.save.statusCheck.stepUp = 'sms';
  render(<FormStatusSurface form={texted} appName="Ignition" />);
  fill(RIGHT);
  expect(await screen.findByText(/phone number on this application/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Send me a code' }));
  expect(await screen.findByLabelText(/Code from the message/)).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('We sent a code by text message.');
  expect(screen.queryByText(/email/i)).toBeNull();
});

test("a step-up says the App's own words for its channel where its catalog has them", async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.endsWith('/status')) return answer(200, { status: { status: 'En revisión' } });
    if (url.endsWith('/stepup')) return answer(200, { sent: true });
    throw new Error(`unexpected ${url}`);
  });
  holdAppWords({
    'mistri.status.offerText': 'Podemos enviar un código al teléfono de esta solicitud.',
    'mistri.status.askText': 'Envíenme un código',
    'mistri.status.sentText': 'Le enviamos un código por mensaje de texto.',
    'mistri.status.codeText': 'Código del mensaje',
  });
  try {
    const texted = form();
    texted.save.statusCheck.stepUp = 'sms';
    render(<FormStatusSurface form={texted} appName="Ignition" />);
    fill(RIGHT);
    expect(await screen.findByText('Podemos enviar un código al teléfono de esta solicitud.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Envíenme un código' }));
    expect(await screen.findByLabelText(/Código del mensaje/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Le enviamos un código por mensaje de texto.');
  } finally {
    holdAppWords(undefined);
  }
});

test('signed in with a verified email, an application found by it is offered and added only by its Yes', async () => {
  let linked = false;
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/mine'))
      return answer(200, { applications: linked ? [{ reference: 'APP-1', status: { status: 'In review' } }] : [] });
    if (url.endsWith('/found') && body.reference === undefined) return answer(200, { linked: [], found: linked ? [] : ['APP-1'] });
    if (url.endsWith('/found')) {
      linked = true;
      return answer(200, { linked: { reference: body.reference } });
    }
    throw new Error(`unexpected ${url}`);
  });
  render(<FormStatusSurface form={form({ statusCheck: true, email: {} })} appName="Ignition" />);
  expect(
    await screen.findByRole('heading', { name: 'We found 1 application submitted with this email — is this yours?' }),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Yes, it’s mine' }));
  expect(await screen.findByText(/Added to your account, submitted with your email: APP-1/)).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Your applications' })).toBeInTheDocument());
  expect(
    fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/found') && JSON.parse(String(init.body)).reference === 'APP-1'),
  ).toBe(true);
});

test("an App with two catalogs: the check is said in the App's words and ends in the language switch", () => {
  server(false);
  holdAppWords({ 'mistri.status.title': 'Consulta tu solicitud', 'mistri.language': 'Idioma' });
  try {
    render(
      <FormStatusSurface form={{ ...form(), languages: { offered: ['en', 'es'], locale: 'es' } }} appName="Ignition" appId="ignition" />,
    );
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Consulta tu solicitud');
    expect(screen.getByRole('navigation', { name: 'Idioma' }).querySelector('[aria-current]')?.textContent).toBe('Español');
  } finally {
    holdAppWords(undefined);
  }
});

test('what is added is the application on screen, not the one typed since', async () => {
  server(true, []);
  render(<FormStatusSurface form={form({ statusCheck: true })} appName="Ignition" />);
  fill(RIGHT);
  const add = await screen.findByRole('button', { name: 'Add to my account' });
  // The next one to look up is being typed over the details the answer was asked with.
  type('Reference', 'APP-OTHER');
  type('Last name', 'Byron');
  fireEvent.click(add);
  expect(await screen.findByText(`${RIGHT.receipt} is now in your account.`)).toBeInTheDocument();
  const link = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/link'))!;
  expect(JSON.parse(String((link[1] as RequestInit).body))).toEqual(RIGHT);
});

test('a code is asked for the application on screen, not the one typed since', async () => {
  fetchMock.mockImplementation(async (url: string) =>
    url.endsWith('/status') ? answer(200, { status: { status: 'In review' } }) : answer(200, { sent: true }),
  );
  const stepped = form();
  stepped.save.statusCheck.stepUp = 'email';
  render(<FormStatusSurface form={stepped} appName="Ignition" />);
  fill(RIGHT);
  const ask = await screen.findByRole('button', { name: 'Email me a code' });
  type('Reference', 'APP-OTHER');
  fireEvent.click(ask);
  await screen.findByLabelText(/Code from the email/);
  expect(JSON.parse(String(fetchMock.mock.calls.at(-1)![1].body))).toEqual(RIGHT);
});

test('the first read of the account, answered late, does not take away an application added meanwhile', async () => {
  const reads: Array<(applications: unknown[]) => void> = [];
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    if (url.endsWith('/mine')) return new Promise((resolve) => reads.push((applications) => resolve(answer(200, { applications }))));
    // Linked as the page asked, before anyone pressed.
    if (url.endsWith('/found') && JSON.parse(String(init.body)).reference === undefined)
      return answer(200, { linked: ['APP-1'], found: [] });
    throw new Error(`unexpected ${url}`);
  });
  render(<FormStatusSurface form={form({ statusCheck: true, email: {} })} appName="Ignition" />);
  await waitFor(() => expect(reads).toHaveLength(2));
  reads[1]!([{ reference: 'APP-1', status: { status: 'In review' } }]);
  expect(await screen.findByRole('heading', { name: 'Your applications' })).toBeInTheDocument();
  await act(async () => reads[0]!([]));
  expect(screen.getByRole('heading', { name: 'Your applications' })).toBeInTheDocument();
});

test('two applications answered Yes together each stay busy until their own answer', async () => {
  const claims = new Map<string, () => void>();
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    const { reference } = JSON.parse(String(init.body));
    if (url.endsWith('/mine')) return answer(200, { applications: [] });
    if (reference === undefined) return answer(200, { linked: [], found: ['APP-1', 'APP-2'] });
    return new Promise((resolve) => claims.set(reference, () => resolve(answer(200, { linked: { reference } }))));
  });
  render(<FormStatusSurface form={form({ email: {} })} appName="Ignition" />);
  const [first, second] = await screen.findAllByRole('button', { name: 'Yes, it’s mine' });
  fireEvent.click(first!);
  fireEvent.click(second!);
  await act(async () => claims.get('APP-1')!());
  await screen.findByText(/Added to your account, submitted with your email: APP-1/);
  fireEvent.click(second!);
  const asked = fetchMock.mock.calls.filter(([, init]) => JSON.parse(String(init.body)).reference === 'APP-2');
  expect(asked).toHaveLength(1);
});

test('a sign-in that could not be opened is said where it was pressed', async () => {
  server(false);
  const onSignIn = vi.fn().mockRejectedValue(new Error('Sign-in could not be opened.'));
  render(<FormStatusSurface form={form({ statusCheck: true, sameDevice: true })} appName="Ignition" onSignIn={onSignIn} />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  fill(RIGHT);
  fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
  expect(await screen.findByText('Sign-in could not be opened.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled();
});
