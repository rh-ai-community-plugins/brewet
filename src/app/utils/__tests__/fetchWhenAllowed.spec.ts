import { fetchWhenAllowed } from '../fetchWhenAllowed';

describe('fetchWhenAllowed', () => {
  const ok = { status: 200, headers: new Headers() } as Response;
  const refused = (retryAfter?: string) =>
    ({
      status: 429,
      headers: new Headers(retryAfter === undefined ? {} : { 'Retry-After': retryAfter }),
    }) as Response;
  let fetchMock: jest.Mock;
  let onWaiting: jest.Mock;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    fetchMock = jest.fn();
    onWaiting = jest.fn();
    global.fetch = fetchMock;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns any other answer at once', async () => {
    const failed = { status: 500, headers: new Headers() } as Response;
    fetchMock.mockResolvedValue(failed);

    await expect(fetchWhenAllowed('/a', { method: 'POST' }, onWaiting)).resolves.toBe(failed);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/a', { method: 'POST' });
    expect(onWaiting).not.toHaveBeenCalled();
  });

  it.each([
    ['a number of seconds', '42', 42_000],
    ['a date', 'Thu, 01 Jan 2026 00:00:20 GMT', 20_000],
    ['zero', '0', 1_000],
    ['nothing', undefined, 10_000],
    ['something unreadable', 'soon', 10_000],
  ])('waits and tries again when Retry-After is %s', async (_name, retryAfter, ms) => {
    fetchMock.mockResolvedValueOnce(refused(retryAfter)).mockResolvedValueOnce(ok);

    const result = fetchWhenAllowed('/a', {}, onWaiting);
    await jest.advanceTimersByTimeAsync(ms - 1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onWaiting.mock.calls).toEqual([[true]]);
    await jest.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toBe(ok);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onWaiting.mock.calls).toEqual([[true], [false]]);
  });

  it('gives up the refused request, and leaves nothing on the signal', async () => {
    const cancel = jest.fn().mockRejectedValue(new Error('already closed'));
    fetchMock
      .mockResolvedValueOnce({ ...refused('1'), body: { cancel } })
      .mockResolvedValueOnce(ok);
    const { signal } = new AbortController();
    const add = jest.spyOn(signal, 'addEventListener');
    const remove = jest.spyOn(signal, 'removeEventListener');

    const result = fetchWhenAllowed('/a', { signal });
    await jest.advanceTimersByTimeAsync(1000);

    await expect(result).resolves.toBe(ok);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0][1]);
  });

  it('gives up after five waits', async () => {
    fetchMock.mockImplementation(async () => refused('1'));

    const result = fetchWhenAllowed('/a', {}, onWaiting);
    await jest.advanceTimersByTimeAsync(60_000);

    await expect(result).resolves.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(onWaiting).toHaveBeenLastCalledWith(false);
  });

  it('gives up at once when the wait would be too long', async () => {
    fetchMock.mockResolvedValue(refused('301'));

    await expect(fetchWhenAllowed('/a', {}, onWaiting)).resolves.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('can be cancelled while it waits', async () => {
    fetchMock.mockResolvedValue(refused('60'));
    const controller = new AbortController();

    const result = fetchWhenAllowed('/a', { signal: controller.signal }, onWaiting);
    const check = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(1000);
    controller.abort();
    await check;
    await jest.advanceTimersByTimeAsync(120_000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onWaiting).toHaveBeenLastCalledWith(false);
  });

  it('does not wait when it was cancelled before the answer', async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation(async () => {
      controller.abort();
      return refused('60');
    });

    await expect(fetchWhenAllowed('/a', { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(jest.getTimerCount()).toBe(0);
  });
});
