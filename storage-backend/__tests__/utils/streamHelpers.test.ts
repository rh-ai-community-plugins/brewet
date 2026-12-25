import { createProgressTransform, multipartSettings, uploadWithCleanup } from '../../src/utils/streamHelpers';
import { PassThrough } from 'stream';
import { pipeline } from 'stream/promises';
import { EventEmitter } from 'events';

describe('createProgressTransform', () => {
  it('throttles progress callbacks based on threshold', async () => {
    const progressCalls: number[] = [];
    const transform = createProgressTransform(
      (loaded) => progressCalls.push(loaded),
      100,
    );

    const input = new PassThrough();
    const output = new PassThrough();

    const pipelinePromise = pipeline(input, transform, output);

    input.write(Buffer.alloc(50));
    input.write(Buffer.alloc(50));
    input.write(Buffer.alloc(50));
    input.end();

    await pipelinePromise;

    expect(progressCalls[0]).toBe(100);
    expect(progressCalls[progressCalls.length - 1]).toBe(150);
  });

  it('always emits final progress on flush', async () => {
    const progressCalls: number[] = [];
    const transform = createProgressTransform(
      (loaded) => progressCalls.push(loaded),
      1024 * 1024,
    );

    const input = new PassThrough();
    const output = new PassThrough();

    const pipelinePromise = pipeline(input, transform, output);

    input.write(Buffer.alloc(100));
    input.end();

    await pipelinePromise;

    expect(progressCalls).toHaveLength(1);
    expect(progressCalls[0]).toBe(100);
  });

  it('does not emit if threshold not reached and data still flowing', async () => {
    const progressCalls: number[] = [];
    const transform = createProgressTransform(
      (loaded) => progressCalls.push(loaded),
      1000,
    );

    const input = new PassThrough();
    const output = new PassThrough();

    const pipelinePromise = pipeline(input, transform, output);

    input.write(Buffer.alloc(500));
    input.write(Buffer.alloc(600));
    input.end();

    await pipelinePromise;

    expect(progressCalls[0]).toBe(1100);
  });
});

describe('uploadWithCleanup', () => {
  it('calls done and removes listeners', async () => {
    const mockUpload = new EventEmitter() as any;
    mockUpload.done = jest.fn().mockResolvedValue(undefined);
    mockUpload.removeAllListeners = jest.fn();

    await uploadWithCleanup(mockUpload);

    expect(mockUpload.done).toHaveBeenCalledTimes(1);
    expect(mockUpload.removeAllListeners).toHaveBeenCalledTimes(1);
  });

  it('removes listeners even on failure', async () => {
    const mockUpload = new EventEmitter() as any;
    mockUpload.done = jest.fn().mockRejectedValue(new Error('upload failed'));
    mockUpload.removeAllListeners = jest.fn();

    await expect(uploadWithCleanup(mockUpload)).rejects.toThrow('upload failed');
    expect(mockUpload.removeAllListeners).toHaveBeenCalledTimes(1);
  });

  it('registers progress listener when onProgress provided', async () => {
    const mockUpload = new EventEmitter() as any;
    mockUpload.done = jest.fn().mockResolvedValue(undefined);
    mockUpload.removeAllListeners = jest.fn();

    const onProgress = jest.fn();
    const onSpy = jest.spyOn(mockUpload, 'on');

    await uploadWithCleanup(mockUpload, onProgress);

    expect(onSpy).toHaveBeenCalledWith('httpUploadProgress', expect.any(Function));
  });
});

describe('multipartSettings', () => {
  const MiB = 1024 * 1024;
  const GiB = 1024 * MiB;
  const TiB = 1024 * GiB;

  it.each([
    ['1 byte', 1, 5 * MiB, 4],
    ['the last size that fits in 5 MiB parts', 50_000 * MiB, 5 * MiB, 4],
    ['one byte more', 50_000 * MiB + 1, 5 * MiB + 1, 4],
    ['500 GiB', 500 * GiB, Math.ceil((500 * GiB) / 10_000), 2],
    ['1 TiB', TiB, Math.ceil(TiB / 10_000), 1],
    ['5 TiB', 5 * TiB, Math.ceil((5 * TiB) / 10_000), 1],
  ])('fits %s in 10,000 parts and holds few large parts in memory', (_label, size, partSize, queueSize) => {
    expect(multipartSettings(size)).toEqual({ partSize, queueSize });
    expect(Math.ceil(size / partSize)).toBeLessThanOrEqual(10_000);
  });

  it.each([undefined, 0])('allows for 156 GiB when the size is unknown (%s)', (size) => {
    const settings = multipartSettings(size);

    expect(settings).toEqual({ partSize: 16 * MiB, queueSize: 4 });
    expect(settings.partSize * 10_000).toBeGreaterThan(156 * GiB);
  });
});
