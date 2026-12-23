import { afterEach, expect, test } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ResourceScheduleBoard } from './ResourceScheduleBoard.js';

afterEach(cleanup);

test('an event moved again before the first move is answered stays where the second put it', async () => {
  const answers: Array<{ take: () => void; refuse: () => void }> = [];
  render(
    <ResourceScheduleBoard
      date="2026-11-02"
      resources={[{ id: 'a', name: 'A' }] as never}
      events={[{ id: 'e1', resourceId: 'a', title: 'Fitting', startMinute: 540, endMinute: 570 }] as never}
      renderEvent={(event) => <span>{`Fitting at ${event.startMinute}`}</span>}
      onEventMove={() => new Promise<void>((take, refuse) => answers.push({ take, refuse: () => refuse(new Error('no')) }))}
    />,
  );
  const event = () => screen.getByText(/Fitting at/).closest<HTMLElement>('[tabindex], button')!;
  fireEvent.keyDown(event(), { key: 'ArrowDown', altKey: true });
  expect(screen.getByText('Fitting at 570')).toBeInTheDocument();
  fireEvent.keyDown(event(), { key: 'ArrowDown', altKey: true });
  await act(async () => answers[0]!.take());
  expect(screen.getByText('Fitting at 600')).toBeInTheDocument();
  await act(async () => answers[1]!.refuse());
  expect(screen.getByText('Fitting at 540')).toBeInTheDocument();
});
