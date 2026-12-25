import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import UploadModal from '../StorageBrowser/UploadModal';

describe('UploadModal, when the server refuses uploads with 429', () => {
  const answer = (status: number, headers = {}) =>
    ({
      ok: status < 400,
      status,
      statusText: '',
      headers: new Headers(headers),
      text: () => Promise.resolve(''),
    }) as Response;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers();
    // The second file is refused once
    fetchMock = jest
      .fn()
      .mockResolvedValueOnce(answer(200))
      .mockResolvedValueOnce(answer(429, { 'Retry-After': '30' }))
      .mockResolvedValue(answer(200));
    global.fetch = fetchMock;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  async function dropFiles() {
    render(
      <UploadModal
        isOpen
        namespace="ns"
        location={{ id: 'bucket', name: 'bucket', type: 's3', status: 'available' }}
        currentPath=""
        onClose={jest.fn()}
        onComplete={jest.fn()}
      />,
    );
    const files = ['a.txt', 'b.txt', 'c.txt'].map((name) => new File(['a'], name));
    const items = files.map((file) => ({ kind: 'file', getAsFile: () => file }));
    fireEvent.drop(screen.getByText(/Drag and drop/), {
      dataTransfer: { files, items, types: ['Files'] },
    });
    await act(() => jest.advanceTimersByTimeAsync(1000));
  }

  it('shows that it waits, then uploads every file', async () => {
    await dropFiles();

    expect(
      screen.getByText('1 of 3 files uploaded. The server is busy: waiting to continue.'),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await act(() => jest.advanceTimersByTimeAsync(30_000));

    expect(screen.getByText('3 of 3 files uploaded')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[2][0]).toBe(fetchMock.mock.calls[1][0]);
  });

  it('can be cancelled while it waits', async () => {
    await dropFiles();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel Upload' }));
    await act(() => jest.advanceTimersByTimeAsync(60_000));

    expect(screen.getByText('1 of 3 files uploaded (cancelled)')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
