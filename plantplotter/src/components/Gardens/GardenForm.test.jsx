import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import GardenForm from './GardenForm';

const renderGardenForm = (props = {}) => {
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onClose = vi.fn();
  const user = userEvent.setup();

  render(
    <GardenForm
      isOpen
      garden={null}
      onSave={onSave}
      onClose={onClose}
      {...props}
    />
  );

  return { onSave, onClose, user };
};

const fillRequiredFields = async (user, {
  name = 'Kitchen Garden',
  width = '12',
  height = '8'
} = {}) => {
  await user.type(screen.getByPlaceholderText('Enter garden name'), name);

  const [widthInput, heightInput] = screen.getAllByRole('spinbutton');
  await user.type(widthInput, width);
  await user.type(heightInput, height);
};

const submitForm = async (user) => {
  await user.click(screen.getByRole('button', { name: /create garden/i }));
};

describe('GardenForm validation', () => {
  it('preserves a draft until cancelled and initializes a fresh form on reopen or record change', async () => {
    const user = userEvent.setup();
    const props = { onSave: vi.fn(), onClose: vi.fn() };
    const garden = { id: 1, name: 'Patio', width: 8, height: 6 };
    const form = (record, open = true) => <GardenForm {...props} isOpen={open} garden={record} />;
    const { rerender } = render(form(garden));
    const name = () => screen.getByPlaceholderText('Enter garden name');
    expect(name()).toHaveValue('Patio');
    await user.clear(name());
    rerender(form({ ...garden }));
    expect(name()).toHaveValue('');
    await user.click(screen.getByRole('button', { name: /update garden/i }));
    expect(await screen.findByText('Garden name is required.')).toBeVisible();
    expect(props.onSave).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(props.onClose).toHaveBeenCalledOnce();
    rerender(form(garden, false));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    rerender(form(garden));
    expect(name()).toHaveValue('Patio');
    expect(screen.queryByText('Garden name is required.')).not.toBeInTheDocument();
    rerender(form({ ...garden, id: 2, name: 'Balcony' }));
    expect(name()).toHaveValue('Balcony');
  });

  it.each(['client', 'server'])('preserves a new field focus before delayed %s validation focus', async source => {
    const frames = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
      frames.push(callback);
      return frames.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    const flushFrames = () => act(() => {
      frames.splice(0).forEach(callback => callback(0));
    });
    const onSave = vi.fn().mockRejectedValue({ errors: { name: 'Choose another garden name.' } });
    const { user } = renderGardenForm({ onSave });
    flushFrames();
    if (source === 'server') await fillRequiredFields(user);
    const submit = screen.getByRole('button', { name: /create garden/i });
    submit.focus();
    await act(async () => fireEvent.submit(submit.closest('form')));
    expect(screen.getByText(source === 'server' ? 'Choose another garden name.' : 'Garden name is required.')).toBeVisible();

    const description = screen.getByLabelText('Description');
    await user.type(description, 'Before');
    flushFrames();
    expect(description).toHaveFocus();
    await user.keyboard(' after');
    expect(description).toHaveValue('Before after');
  });

  it('still focuses the first invalid field when the user has not moved focus', async () => {
    const frames = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => {
      frames.push(callback);
      return frames.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    renderGardenForm();
    act(() => frames.splice(0).forEach(callback => callback(0)));
    const submit = screen.getByRole('button', { name: /create garden/i });
    submit.focus();
    fireEvent.submit(submit.closest('form'));
    act(() => frames.splice(0).forEach(callback => callback(0)));

    expect(screen.getByLabelText('Garden Name *')).toHaveFocus();
  });

  it('opens as a named modal dialog and moves focus to the garden name', async () => {
    const { user, onClose } = renderGardenForm();

    const dialog = screen.getByRole('dialog', { name: 'New Garden' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    await waitFor(() => expect(screen.getByLabelText('Garden Name *')).toHaveFocus());

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('associates visible labels with every garden form control', () => {
    renderGardenForm();

    expect(screen.getByLabelText('Garden Name *')).toBeInTheDocument();
    expect(screen.getByLabelText('Description')).toBeInTheDocument();
    expect(screen.getByLabelText('Soil Type')).toBeInTheDocument();
    expect(screen.getByLabelText('Width (m) *')).toBeInTheDocument();
    expect(screen.getByLabelText('Height (m) *')).toBeInTheDocument();
    expect(screen.getByLabelText('Location')).toBeInTheDocument();
    expect(screen.getByLabelText('Status')).toBeInTheDocument();
  });

  it('uses contextual labels when legacy garden dates are missing', () => {
    renderGardenForm({
      garden: {
        id: 3,
        name: 'Legacy Garden',
        width: 6,
        height: 4,
        soilType: 'Loamy',
        status: 'Active'
      }
    });

    expect(screen.getByText('Created: Date not recorded', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('Last Updated: Date not recorded', { exact: false })).toBeInTheDocument();
  });

  it('shows required messages for garden name, width, and height', async () => {
    const { user, onSave } = renderGardenForm();

    await submitForm(user);

    expect(await screen.findByText('Garden name is required.')).toBeInTheDocument();
    expect(screen.getByText('Width is required.')).toBeInTheDocument();
    expect(screen.getByText('Height is required.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('rejects a spaces-only garden name', async () => {
    const { user, onSave } = renderGardenForm();

    await fillRequiredFields(user, { name: '   ' });
    await submitForm(user);

    expect(await screen.findByText('Garden name is required.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('shows metric range messages using m for dimensions below the allowed range', async () => {
    const { user, onSave } = renderGardenForm();

    await fillRequiredFields(user, { width: '0', height: '0' });
    await submitForm(user);

    expect(await screen.findByText('Width must be between 1 and 100 m.')).toBeInTheDocument();
    expect(screen.getByText('Height must be between 1 and 100 m.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('shows metric range messages using m for dimensions above the allowed range', async () => {
    const { user, onSave } = renderGardenForm();

    await fillRequiredFields(user, { width: '101', height: '101' });
    await submitForm(user);

    expect(await screen.findByText('Width must be between 1 and 100 m.')).toBeInTheDocument();
    expect(screen.getByText('Height must be between 1 and 100 m.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('shows imperial range messages using ft when imperial units are selected', async () => {
    const { user, onSave } = renderGardenForm();

    await user.click(screen.getByRole('button', { name: /metric/i }));
    await fillRequiredFields(user, { width: '3', height: '329' });
    await submitForm(user);

    expect(await screen.findByText('Width must be between 3.3 and 328 ft.')).toBeInTheDocument();
    expect(screen.getByText('Height must be between 3.3 and 328 ft.')).toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();
  });

  it('submits valid garden data and preserves an empty location as missing', async () => {
    const { user, onSave } = renderGardenForm();

    await fillRequiredFields(user);
    await submitForm(user);

    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Kitchen Garden',
      width: 12,
      height: 8,
      location: null,
      dimensions: {
        width: 12,
        height: 8
      }
    }));
  });

  it('explains how to recover when a garden cannot be saved', async () => {
    const onSave = vi.fn().mockRejectedValue(new Error());
    const { user } = renderGardenForm({ onSave });

    await fillRequiredFields(user);
    await submitForm(user);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This garden could not be saved. Review your changes and try again.'
    );
  });
});
