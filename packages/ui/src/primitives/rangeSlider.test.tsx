import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Slider } from '../Slider.js';
import { RangeSlider } from './selection.js';

afterEach(cleanup);

describe('RangeSlider', () => {
  test('renders paired editable currency inputs, dual thumbs, and formatted bounds', () => {
    render(<RangeSlider label="Monthly payment" value={[150, 450]} min={150} max={1000} step={10} format="money" />);

    const lowInput = screen.getByRole('textbox', { name: 'Monthly payment minimum' }) as HTMLInputElement;
    const highInput = screen.getByRole('textbox', { name: 'Monthly payment maximum' }) as HTMLInputElement;
    expect(lowInput.value).toBe('150');
    expect(highInput.value).toBe('450');
    expect(screen.getAllByRole('slider')).toHaveLength(2);
    expect(screen.getByText('$150')).toBeInTheDocument();
    expect(screen.getByText('$1,000')).toBeInTheDocument();
  });

  test('commits edited min and max inputs without crossing and clamps to bounds', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    render(
      <RangeSlider
        label="Price range"
        defaultValue={[10000, 40000]}
        min={0}
        max={100000}
        step={500}
        minStepsBetweenThumbs={2}
        format="money"
        onValueChange={onChange}
        onValueCommit={onCommit}
      />,
    );

    const lowInput = screen.getByRole('textbox', { name: 'Price range minimum' }) as HTMLInputElement;
    const highInput = screen.getByRole('textbox', { name: 'Price range maximum' }) as HTMLInputElement;

    // Typing a value past the high thumb clamps to high - minGap (40000 - 1000 = 39000).
    fireEvent.focus(lowInput);
    fireEvent.change(lowInput, { target: { value: '60000' } });
    fireEvent.keyDown(lowInput, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith([39000, 40000]);
    expect(onCommit).toHaveBeenLastCalledWith([39000, 40000]);

    // Typing above max clamps to max (100000).
    fireEvent.focus(highInput);
    fireEvent.change(highInput, { target: { value: '250000' } });
    fireEvent.blur(highInput);
    expect(onChange).toHaveBeenLastCalledWith([39000, 100000]);
    expect(onCommit).toHaveBeenLastCalledWith([39000, 100000]);
  });

  test('can omit editable inputs and bounds when requested', () => {
    render(<RangeSlider label="Mileage" value={[10000, 50000]} min={0} max={150000} inputs={false} showBounds={false} />);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getAllByRole('slider')).toHaveLength(2);
    expect(screen.queryByText('150,000')).toBeNull();
  });
});

describe('Slider editable mode', () => {
  test('renders synced editable input when editable is true and commits clamped values', () => {
    const onChange = vi.fn();
    render(<Slider label="Down payment" value={2500} min={500} max={8000} step={100} format="money" editable onValueChange={onChange} />);

    const input = screen.getByRole('textbox', { name: 'Down payment' }) as HTMLInputElement;
    expect(input.value).toBe('2,500');
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '3200' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(3200, expect.objectContaining({ reason: 'slide' }));
  });
});
