import { promises as fs } from 'fs';
import { MovedFolders } from '../../src/utils/movedFolders';

jest.mock('../../src/utils/localStorage', () => ({
  ...jest.requireActual('../../src/utils/localStorage'),
  validateEntryPath: async (_location: string, path: string) => `/storage/${path}`,
  getStorageLocations: async () => [],
}));

it('tries to remove a folder only once everything in it was moved', async () => {
  const rmdir = jest.spyOn(fs, 'rmdir').mockResolvedValue(undefined);
  const folders = new MovedFolders('local', 'local-0');
  folders.add('a', ['a/1', 'a/b/2', 'a/b/3']);
  const { signal } = new AbortController();
  const removed = () => rmdir.mock.calls.map(([path]) => path);

  await folders.moved('a/b/2', signal);
  await folders.moved('a/1', signal);
  expect(removed()).toEqual([]);

  await folders.moved('a/b/3', signal);
  expect(removed()).toEqual(['/storage/a/b', '/storage/a']);
});
