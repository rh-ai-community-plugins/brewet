import React, { Profiler } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import UploadModal from '../StorageBrowser/UploadModal';
import { uploadQueue } from '../StorageBrowser/uploadQueue';

// The queue outlives the window
afterEach(async () => {
  uploadQueue.cancelAll();
  await waitFor(() => {
    uploadQueue.clear();
    expect(uploadQueue.getSnapshot().items).toEqual([]);
  });
});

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
    // Asked first whether it can be reached
    global.fetch = jest.fn((url: string, init: RequestInit) =>
      init.method ? fetchMock(url, init) : Promise.resolve(answer(200)),
    ) as unknown as typeof fetch;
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

describe('UploadModal', () => {
  const json = (status: number, body: unknown) =>
    ({
      ok: status < 400,
      status,
      statusText: '',
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    }) as Response;

  interface SentUpload {
    path: string;
    uploadId: string | null;
    answer: (response: Response) => void;
  }
  let uploads: SentUpload[];
  /** Answers uploads at once, unless it returns undefined */
  let answerUpload: (path: string) => Response | undefined;
  let cancelled: string[];
  let answerCancel: () => Promise<Response>;
  /** To the question whether the storage backend can be reached */
  let answerCheck: () => Promise<Response>;
  let onComplete: jest.Mock;
  let onClose: jest.Mock;
  let onRender: jest.Mock;

  beforeEach(() => {
    uploads = [];
    cancelled = [];
    answerUpload = () => json(200, {});
    answerCancel = () => Promise.resolve(json(200, { stored: false }));
    answerCheck = () => Promise.resolve(json(200, { maxFilesPerPage: 100 }));
    onComplete = jest.fn();
    onClose = jest.fn();
    onRender = jest.fn();
    global.fetch = jest.fn((input: string, { method, signal }: RequestInit) => {
      const { pathname, searchParams } = new URL(input, 'http://localhost');
      if (!method) return answerCheck();
      const last = pathname.split('/').pop() as string;
      if (method === 'DELETE') {
        cancelled.push(last);
        return answerCancel();
      }
      const path = Buffer.from(last, 'base64url').toString();
      return new Promise<Response>((resolve, reject) => {
        uploads.push({ path, uploadId: searchParams.get('uploadId'), answer: resolve });
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        const response = answerUpload(path);
        if (response) resolve(response);
      });
    }) as unknown as typeof fetch;
  });

  const modal = (currentPath: string, namespace = 'ns') => (
    <Profiler id="modal" onRender={onRender}>
      <UploadModal
        isOpen
        namespace={namespace}
        location={{ id: 'bucket', name: 'bucket', type: 's3', status: 'available' }}
        currentPath={currentPath}
        onClose={onClose}
        onComplete={onComplete}
      />
    </Profiler>
  );

  const drop = async (...paths: string[]) => {
    const files = paths.map((path) => {
      const file = new File(['a'], path.split('/').pop() as string);
      if (path.includes('/')) Object.defineProperty(file, 'webkitRelativePath', { value: path });
      return file;
    });
    const items = files.map((file) => ({ kind: 'file', getAsFile: () => file }));
    await act(async () => {
      fireEvent.drop(screen.getByText(/Drag and drop/), { dataTransfer: { files, items, types: ['Files'] } });
    });
  };
  const click = (name: string) => act(async () => void fireEvent.click(screen.getByRole('button', { name })));
  const row = (name: string) => screen.getByText(name).closest('li');
  const sent = () => uploads.map(({ path }) => path);
  const names = (count: number) => Array.from({ length: count }, (_, i) => `f${i}.txt`);

  describe('when cancelled', () => {
    beforeEach(() => {
      answerUpload = (path) => (path === 'a.txt' ? json(200, {}) : undefined);
    });

    const cancelSecond = async () => {
      render(modal(''));
      await drop('a.txt', 'b.txt', 'c.txt');
      await waitFor(() => expect(uploads).toHaveLength(2));
      await click('Cancel Upload');
    };

    it.each([
      ['stored', { stored: true }, '2 of 3 files uploaded (cancelled)', 'Stored before the upload was cancelled'],
      ['not stored', { stored: false }, '1 of 3 files uploaded (cancelled)', 'Cancelled, not stored'],
      ['maybe stored', { stored: null }, '1 of 3 files uploaded (cancelled)', /may have been stored/],
    ])('says that the file in progress was %s', async (_label, body, summary, message) => {
      answerCancel = () => Promise.resolve(json(200, body));

      await cancelSecond();

      expect(await screen.findByText(summary)).toBeInTheDocument();
      expect(within(row('b.txt') as HTMLElement).getByText(message)).toBeInTheDocument();
      expect(row('c.txt')).toHaveTextContent('Cancelled, not stored');
      expect(sent()).toEqual(['a.txt', 'b.txt']);
      expect(uploads[1].uploadId).toBeTruthy();
      expect(cancelled).toEqual([uploads[1].uploadId]);
    });

    it('does not claim to know when the storage backend is too old to tell', async () => {
      answerCancel = () => Promise.resolve(json(404, { message: 'Route not found' }));

      await cancelSecond();

      await waitFor(() => expect(row('b.txt')).toHaveTextContent('may have been stored'));
      expect(screen.getByRole('status')).toHaveTextContent('1 cancelled, 1 cancelled but maybe stored');
    });

    it('reloads the list only when it knows what was stored, and stays open until then', async () => {
      let answer: (response: Response) => void = () => undefined;
      answerCancel = () => new Promise((resolve) => (answer = resolve));

      await cancelSecond();

      expect(row('b.txt')).toHaveTextContent('Cancelling');
      screen.getAllByRole('button', { name: 'Close' }).forEach((button) => fireEvent.click(button));
      expect(onClose).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();

      await act(async () => answer(json(200, { stored: true })));

      await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    });

    it('uploads files added again', async () => {
      await cancelSecond();
      answerUpload = () => json(200, {});

      await drop('b.txt', 'c.txt');

      expect(await screen.findByText('3 of 3 files uploaded')).toBeInTheDocument();
      expect(sent()).toEqual(['a.txt', 'b.txt', 'b.txt', 'c.txt']);
    });
  });

  it('puts files added during an upload at the end of the queue', async () => {
    answerUpload = (path) => (path === 'old/a.txt' ? undefined : json(200, {}));
    render(modal('old/'));
    await drop('a.txt', 'b.txt');

    await drop('c.txt');

    expect(sent()).toEqual(['old/a.txt']);
    expect(screen.getByText('0 of 3 files uploaded')).toBeInTheDocument();
    await act(async () => uploads[0].answer(json(200, {})));
    expect(await screen.findByText('3 of 3 files uploaded')).toBeInTheDocument();
    expect(sent()).toEqual(['old/a.txt', 'old/b.txt', 'old/c.txt']);
    expect(cancelled).toEqual([]);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('uploads each file to the folder that was open when it was added', async () => {
    answerUpload = (path) => (path === 'old/a.txt' ? undefined : json(200, {}));
    const { rerender } = render(modal('old/'));
    await drop('a.txt', 'b.txt');

    rerender(modal('new/'));
    await drop('a.txt');
    await act(async () => uploads[0].answer(json(200, {})));

    expect(await screen.findByText('3 of 3 files uploaded')).toBeInTheDocument();
    expect(sent()).toEqual(['old/a.txt', 'old/b.txt', 'new/a.txt']);
  });

  it('uploads only one of two files with the same name, and tells about the other', async () => {
    render(modal(''));

    await drop('same.txt', 'same.txt', 'x/same.txt', 'y/same.txt');

    expect(await screen.findByText('3 of 4 files uploaded')).toBeInTheDocument();
    expect(sent()).toEqual(['same.txt', 'x/same.txt', 'y/same.txt']);
    expect(screen.getAllByText(/another file in this list has the same name/)).toHaveLength(1);
  });

  it('does not upload a file that was removed from the list, and can cancel a single one', async () => {
    answerUpload = (path) => (path === 'a.txt' ? undefined : json(200, {}));
    render(modal(''));
    await drop('a.txt', 'b.txt', 'c.txt');

    await click('Remove b.txt from list');
    await click('Cancel a.txt');

    expect(await screen.findByText('1 of 2 files uploaded (cancelled)')).toBeInTheDocument();
    expect(sent()).toEqual(['a.txt', 'c.txt']);
    expect(row('a.txt')).toHaveTextContent('Cancelled, not stored');
  });

  it('cannot be closed during an upload', async () => {
    answerUpload = () => undefined;
    render(modal(''));
    await drop('a.txt');

    // The one in the footer and the X
    screen.getAllByRole('button', { name: 'Close' }).forEach((button) => fireEvent.click(button));
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => uploads[0].answer(json(200, {})));
    await screen.findByText('1 of 1 files uploaded');
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  describe('with many files', () => {
    it('draws only some of them, with the failed ones first', async () => {
      answerUpload = (path) => (path === 'f250.txt' ? json(409, { message: 'File already exists' }) : json(200, {}));
      render(modal(''));

      await drop(...names(300));

      expect(await screen.findByText('299 of 300 files uploaded')).toBeInTheDocument();
      const rows = within(screen.getByRole('list', { name: 'Upload status' })).getAllByRole('listitem');
      expect(rows).toHaveLength(101);
      expect(rows[0]).toHaveTextContent('f250.txt');
      expect(rows[0]).toHaveTextContent('File already exists');
      expect(rows[100]).toHaveTextContent('and 200 more. Failed: 1, listed first.');

      await click('Show more');

      expect(screen.getByText(/and 100 more/)).toBeInTheDocument();
    });

    it('does not draw the list again for every file', async () => {
      jest.useFakeTimers();
      try {
        const { fetch } = global;
        global.fetch = async (...args) => {
          const response = await fetch(...args);
          await new Promise((resolve) => setTimeout(resolve, 10));
          return response;
        };
        render(modal(''));
        await drop(...names(40));
        for (let i = 0; i < 50; i++) await act(() => jest.advanceTimersByTimeAsync(10));

        expect(screen.getByText('40 of 40 files uploaded')).toBeInTheDocument();
        expect(onRender.mock.calls.length).toBeLessThan(20);
      } finally {
        jest.useRealTimers();
      }
    });

    it('announces the start and the end, but not each file', async () => {
      answerUpload = (path) => (path === 'f29.txt' ? undefined : json(200, {}));
      const announced = new Set<string>();
      render(modal(''));
      const observer = new MutationObserver(() => {
        document
          .querySelectorAll('[role=status], [aria-live]')
          .forEach((region) => announced.add(region.textContent ?? ''));
      });
      observer.observe(document.body, { childList: true, characterData: true, subtree: true });

      await drop(...names(30));
      await screen.findByText('29 of 30 files uploaded');
      await act(async () => uploads[29].answer(json(200, {})));
      await screen.findByText('30 of 30 files uploaded');
      await act(async () => undefined);
      observer.disconnect();

      announced.delete('');
      expect([...announced]).toEqual(['Uploading files.', 'Upload ended. 30 of 30 files uploaded']);
    });
  });

  describe('when the window goes away, as when Back in the browser opens another folder', () => {
    it('goes on, and shows the uploads in the next window', async () => {
      answerUpload = (path) => (path === 'old/a.txt' ? undefined : json(200, {}));
      const { unmount } = render(modal('old/'));
      await drop('a.txt', 'b.txt');

      unmount();
      render(modal('new/'));
      expect(screen.getByText('0 of 2 files uploaded')).toBeInTheDocument();
      expect(row('bucket/old/a.txt')).toBeInTheDocument();
      await drop('c.txt');
      await act(async () => uploads[0].answer(json(200, {})));

      expect(await screen.findByText('3 of 3 files uploaded')).toBeInTheDocument();
      expect(sent()).toEqual(['old/a.txt', 'old/b.txt', 'new/c.txt']);
      expect(cancelled).toEqual([]);
      expect(onComplete).toHaveBeenCalledTimes(1);
    });

    it('uploads each file to the project that was open when it was added', async () => {
      answerUpload = () => undefined;
      const { unmount } = render(modal('', 'one'));
      await drop('a.txt');

      unmount();
      render(modal('', 'two'));
      expect(row('one: bucket/a.txt')).toBeInTheDocument();
      await drop('a.txt');
      await act(async () => uploads[0].answer(json(200, {})));
      await act(async () => uploads[1].answer(json(200, {})));

      expect(await screen.findByText('2 of 2 files uploaded')).toBeInTheDocument();
      const calls = (global.fetch as jest.Mock).mock.calls;
      const urls = calls.filter(([, init]) => init.method === 'POST').map(([url]) => url);
      expect(urls).toEqual([expect.stringContaining('/api/one/'), expect.stringContaining('/api/two/')]);
    });

    it('keeps what became of the files until the window is closed', async () => {
      answerUpload = () => json(413, { message: 'File too large' });
      const { unmount } = render(modal(''));
      await drop('a.txt');
      await screen.findByText('File too large');

      unmount();
      render(modal(''));
      expect(screen.getByText('File too large')).toBeInTheDocument();
      fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]);

      expect(screen.queryByText('File too large')).not.toBeInTheDocument();
    });
  });

  it('asks before the page is closed, but only during an upload', async () => {
    const isAsked = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    answerUpload = () => undefined;
    render(modal(''));
    expect(isAsked()).toBe(false);

    await drop('a.txt');
    expect(isAsked()).toBe(true);

    await act(async () => uploads[0].answer(json(200, {})));
    expect(isAsked()).toBe(false);
  });

  it('keeps an uploaded file on the list when it is added again', async () => {
    render(modal(''));
    await drop('a.txt');
    await screen.findByText('1 of 1 files uploaded');

    await drop('a.txt');

    expect(await screen.findByText('2 of 2 files uploaded')).toBeInTheDocument();
    expect(screen.getAllByText('a.txt')).toHaveLength(2);
  });

  it('does not wait for ever for an answer about a cancelled file', async () => {
    jest.useFakeTimers();
    try {
      answerUpload = () => undefined;
      const { fetch } = global;
      global.fetch = ((input: string, init: RequestInit) =>
        init.method === 'DELETE'
          ? new Promise((_resolve, reject) => {
              init.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
            })
          : fetch(input, init)) as typeof global.fetch;
      render(modal(''));
      await drop('a.txt');
      await click('Cancel Upload');

      await act(() => jest.advanceTimersByTimeAsync(14_500));
      expect(row('a.txt')).toHaveTextContent('Cancelling');

      await act(() => jest.advanceTimersByTimeAsync(1_000));
      expect(row('a.txt')).toHaveTextContent('may have been stored');
    } finally {
      jest.useRealTimers();
    }
  });

  describe('when an upload ends with an error that leaves open what became of the file', () => {
    it.each([
      ['a server error', () => json(502, { error: 'Proxy error' }), 'Proxy error'],
      ['a broken connection', () => Promise.reject(new TypeError('Failed to fetch')), 'Failed to fetch'],
    ])('asks the storage backend after %s', async (_label, answer, reason) => {
      answerUpload = () => undefined;
      render(modal(''));

      for (const [stored, message] of [
        [true, 'Stored, although the upload ended with an error'],
        [false, reason],
        [null, `${reason}. It may have been stored: check the file list`],
      ]) {
        answerCancel = () => Promise.resolve(json(200, { stored }));
        const name = `${stored}.txt`;
        await drop(name);
        await act(async () => uploads[uploads.length - 1].answer(answer() as Response));
        await waitFor(() => expect(within(row(name) as HTMLElement).getByText(message as string)).toBeInTheDocument());
      }
      expect(screen.getByText('1 of 3 files uploaded')).toBeInTheDocument();
    });

    it.each([
      ['is stopped', () => Promise.resolve(json(503, { error: 'Storage backend is unreachable' })), /^Brewet is not running/],
      ['cannot be reached', () => Promise.reject(new TypeError('Failed to fetch')), /^Failed to fetch$/],
    ])('sends nothing and does not say "maybe stored" when the storage backend %s', async (_label, unreachable, reason) => {
      answerCheck = unreachable;
      answerCancel = unreachable;
      render(modal(''));

      await drop('a.txt', 'b.txt');

      expect(await screen.findAllByText(reason)).toHaveLength(2);
      expect(screen.queryByText(/may have been stored/)).not.toBeInTheDocument();
      expect(sent()).toEqual([]);
      expect(cancelled).toEqual([]);

      // It is asked again for new files
      answerCheck = () => Promise.resolve(json(200, {}));
      await drop('c.txt');
      await waitFor(() => expect(sent()).toEqual(['c.txt']));
    });

    it('says "maybe stored" only for the file that was sent when the storage backend stopped', async () => {
      const stopped = () => json(503, { error: 'Storage backend is unreachable' });
      answerUpload = (path) => (path === 'a.txt' ? json(200, {}) : undefined);
      render(modal(''));
      await drop('a.txt', 'b.txt', 'c.txt');
      await waitFor(() => expect(sent()).toEqual(['a.txt', 'b.txt']));

      answerCheck = answerCancel = () => Promise.resolve(stopped());
      await act(async () => uploads[1].answer(stopped()));

      await waitFor(() => expect(row('c.txt')).toHaveTextContent('Brewet is not running'));
      expect(row('b.txt')).toHaveTextContent('may have been stored');
      expect(row('c.txt')).not.toHaveTextContent('may have been stored');
      expect(sent()).toHaveLength(2);
    });

    it('asks in each project whether the storage backend can be reached', async () => {
      answerUpload = () => undefined;
      const { rerender } = render(modal('', 'one'));
      await drop('a.txt');
      rerender(modal('', 'two'));
      await drop('b.txt');
      answerCheck = () => Promise.resolve(json(503, { error: 'Storage backend is unreachable' }));
      await act(async () => uploads[0].answer(json(200, {})));
      expect(await screen.findByText(/^Brewet is not running/)).toBeInTheDocument();
      expect(sent()).toEqual(['a.txt']);
    });

    it('sends the file when the check was only refused', async () => {
      answerCheck = () => Promise.resolve(json(429, { error: 'Too Many Requests' }));
      render(modal(''));
      await drop('a.txt');
      expect(await screen.findByText('1 of 1 files uploaded')).toBeInTheDocument();
    });

    it('does not ask after a refusal', async () => {
      answerUpload = () => json(413, { message: 'File too large' });
      render(modal(''));

      await drop('a.txt');

      expect(await screen.findByText('File too large')).toBeInTheDocument();
      expect(cancelled).toEqual([]);
    });
  });

  describe('keeps the focus in the window', () => {
    const focusButton = (name: string) => {
      const button = screen.getByRole('button', { name });
      act(() => button.focus());
      return button;
    };
    const heading = () => screen.getByRole('heading', { name: 'Upload files' });

    it('when rows are removed', async () => {
      render(modal(''));
      await drop('a.txt', 'b.txt', 'c.txt');
      await screen.findByText('3 of 3 files uploaded');

      focusButton('Remove b.txt from list');
      await click('Remove b.txt from list');
      expect(screen.getByRole('button', { name: 'Remove c.txt from list' })).toHaveFocus();
      await click('Remove c.txt from list');
      expect(screen.getByRole('button', { name: 'Remove a.txt from list' })).toHaveFocus();
      await click('Remove a.txt from list');
      expect(heading()).toHaveFocus();
    });

    it('when the row is no longer among those that are drawn', async () => {
      answerUpload = () => undefined;
      render(modal(''));
      await drop(...names(101));
      // The files that are done go to the end of the list
      await screen.findByRole('button', { name: 'Cancel f0.txt' });
      focusButton('Cancel f0.txt');

      await act(async () => uploads[0].answer(json(200, {})));

      await waitFor(() => expect(screen.queryByText('f0.txt')).not.toBeInTheDocument());
      expect(screen.getByRole('list', { name: 'Upload status' })).toContainElement(document.activeElement as HTMLElement);
    });

    it('when the button to cancel goes away', async () => {
      answerUpload = () => undefined;
      render(modal(''));
      await drop('a.txt');
      focusButton('Cancel Upload');

      await act(async () => uploads[0].answer(json(200, {})));

      await waitFor(() => expect(heading()).toHaveFocus());
    });
  });
});
