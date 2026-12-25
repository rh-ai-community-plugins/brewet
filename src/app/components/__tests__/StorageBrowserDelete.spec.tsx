/**
 * What the delete buttons remove. The real storage service sends its requests to a fake
 * storage backend that stores keys and deletes as the real one does (#212).
 */
import { configure, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import StorageBrowser from '../StorageBrowser/StorageBrowser';
import { useBrewetContext } from '~/app/context/BrewetContext';
import { storageService } from '~/app/services/storageService';
import { base64Decode, base64Encode } from '~/app/utils/encoding';

jest.mock('~/app/context/BrewetContext');

// Whole user flows, which are slow on a busy machine
jest.setTimeout(60_000);
configure({ asyncUtilTimeout: 10_000 });

const mockParams: Record<string, string | undefined> = {};
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => jest.fn(),
  useParams: () => mockParams,
}));

let stored: Set<string>;
/** Keys that S3 refuses to delete */
let locked: Set<string>;

const answer = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  statusText: '',
  headers: { get: () => 'application/json' },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const fakeBackend = async (url: string, init?: { method?: string }) => {
  const path = url.replace('/brewet/api/test-ns', '').split('?')[0];
  if (path === '/buckets') return answer({ buckets: [{ Name: 'my-bucket' }], s3Connected: true });
  if (path === '/local/locations') return answer({ locations: [] });

  const name = base64Decode(path.split('/')[3] ?? '');
  if (init?.method === 'DELETE') {
    const targets = [...stored].filter((k) => (name.endsWith('/') ? k.startsWith(name) : k === name));
    const refused = targets.filter((k) => locked.has(k));
    targets.filter((k) => !locked.has(k)).forEach((k) => stored.delete(k));
    return refused.length > 0
      ? answer({ error: 'DeleteIncomplete', message: `${refused.length} could not be deleted: Access denied.` }, 500)
      : answer({});
  }
  const below = [...stored].filter((k) => k.startsWith(name));
  const isDirect = (k: string) => !k.slice(name.length).includes('/');
  const prefixes = new Set(
    below.filter((k) => !isDirect(k)).map((k) => name + k.slice(name.length).split('/')[0] + '/'),
  );
  return answer({
    objects: below.filter(isDirect).map((Key) => ({ Key, Size: 1 })),
    prefixes: [...prefixes].map((Prefix) => ({ Prefix })),
    nextContinuationToken: null,
    isTruncated: false,
  });
};

const originalFetch = global.fetch;

beforeEach(async () => {
  stored = new Set(['report', 'report.pdf', 'report/', 'report/a.txt', 'report-2025/b.txt', 'other']);
  locked = new Set();
  global.fetch = jest.fn(fakeBackend) as unknown as typeof fetch;
  mockParams.locationId = 'my-bucket';
  mockParams.path = undefined;
  (useBrewetContext as jest.Mock).mockReturnValue({ selectedProject: 'test-ns', containerStatus: 'running' });
  await storageService.refreshLocations('test-ns');
});

afterEach(() => {
  global.fetch = originalFetch;
});

const left = () => [...stored].sort();

/** The row of a file, or of a folder, which has no download button */
const row = async (name: string, folder: boolean) => {
  await screen.findAllByLabelText(`Delete ${name}`);
  const found = screen
    .getAllByRole('row')
    .find(
      (r) =>
        within(r).queryByLabelText(`Delete ${name}`) && !within(r).queryByLabelText(`Download ${name}`) === folder,
    );
  if (!found) throw new Error(`No row for ${name}`);
  return within(found);
};

const deleteOne = async (name: string, folder: boolean) => {
  await userEvent.click((await row(name, folder)).getByLabelText(`Delete ${name}`));
  await userEvent.type(screen.getByLabelText(/to confirm/), name);
  await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
};

const deleteSelected = async (items: [string, boolean][]) => {
  for (const [name, folder] of items) {
    await userEvent.click((await row(name, folder)).getByRole('checkbox'));
  }
  await userEvent.click(screen.getByText('Delete Selected'));
  await userEvent.type(screen.getByLabelText(/to confirm/), items.length === 1 ? items[0][0] : 'confirm');
  await userEvent.click(screen.getByRole('button', { name: /^Delete \d+ Item/ }));
};

const modalClosed = () => waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

const FILE_GONE = ['other', 'report-2025/b.txt', 'report.pdf', 'report/', 'report/a.txt'];
const FOLDER_GONE = ['other', 'report', 'report-2025/b.txt', 'report.pdf'];

describe.each([
  ['the delete button', deleteOne],
  ['a selection', (name: string, folder: boolean) => deleteSelected([[name, folder]])],
])('deleting with %s', (_label, remove) => {
  it('removes the file, not the folder of the same name', async () => {
    render(<StorageBrowser />);
    await remove('report', false);
    await modalClosed();
    expect(left()).toEqual(FILE_GONE);
  });

  it('removes the folder, not the file of the same name', async () => {
    render(<StorageBrowser />);
    await remove('report', true);
    await modalClosed();
    expect(left()).toEqual(FOLDER_GONE);
  });

  it('works inside a folder', async () => {
    stored = new Set(['top/', 'top/sub/', 'top/sub/a', 'top/sub.txt', 'sub/a']);
    mockParams.path = base64Encode('top/');
    render(<StorageBrowser />);
    await remove('sub', true);
    await modalClosed();
    expect(left()).toEqual(['sub/a', 'top/', 'top/sub.txt']);
  });

  it('shows why a folder was deleted only in part', async () => {
    locked.add('report/a.txt');
    render(<StorageBrowser />);
    await remove('report', true);

    expect(await screen.findByText(/1 could not be deleted: Access denied\./)).toBeInTheDocument();
    expect(left()).toEqual([...FOLDER_GONE, 'report/a.txt'].sort());
  });
});

it('selects the file and the folder of the same name separately', async () => {
  render(<StorageBrowser />);
  await userEvent.click((await row('report', true)).getByRole('checkbox'));

  expect((await row('report', true)).getByRole('checkbox')).toBeChecked();
  expect((await row('report', false)).getByRole('checkbox')).not.toBeChecked();
});

it('deletes a mixed selection', async () => {
  render(<StorageBrowser />);
  await deleteSelected([
    ['report', true],
    ['report', false],
    ['other', false],
  ]);
  await modalClosed();
  expect(left()).toEqual(['report-2025/b.txt', 'report.pdf']);
});

it('refreshes the list and keeps only the failed items selected after a partial failure', async () => {
  locked.add('report/a.txt');
  render(<StorageBrowser />);
  await deleteSelected([
    ['report', true],
    ['other', false],
  ]);

  expect(await screen.findByText(/Failed to delete 1 item\(s\): report\/: 1 could not/)).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByLabelText('Delete other')).not.toBeInTheDocument());
  expect(await screen.findByText('1 item selected')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect((await row('report', true)).getByRole('checkbox')).toBeChecked();
});
