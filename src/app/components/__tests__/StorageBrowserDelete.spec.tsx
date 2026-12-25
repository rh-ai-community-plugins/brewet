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
/** Runs before each deletion, to change things behind the page's back */
let beforeDelete: () => void;
/** Names that were asked to be deleted */
let asked: string[];
let truncated: boolean;
/** Whether deleting a missing name answers 404, as for a PVC */
let strict: boolean;

const answer = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  statusText: '',
  headers: { get: () => 'application/json' },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const fakeBackend = async (url: string, init?: { method?: string }) => {
  // Long enough for the page to show that it is loading
  await new Promise((resolve) => setTimeout(resolve, 5));
  const path = url.replace('/brewet/api/test-ns', '').split('?')[0];
  if (path === '/buckets') return answer({ buckets: [{ Name: 'my-bucket' }], s3Connected: true });
  if (path === '/local/locations') {
    return answer({ locations: [{ id: 'local-0', name: 'pvc', available: true }] });
  }
  if (path === '/local/files/local-0/') {
    const files = [
      ['a-link', 'symlink'],
      ['a-file', 'file'],
      ['a-folder', 'directory'],
    ].map(([name, type]) => ({ name, path: name, type }));
    return answer({ files, totalCount: files.length });
  }

  const name = base64Decode(path.split('/')[3] ?? '');
  if (init?.method === 'DELETE') {
    asked.push(name);
    beforeDelete();
    const targets = [...stored].filter((k) => (name.endsWith('/') ? k.startsWith(name) : k === name));
    if (strict && targets.length === 0) return answer({ error: 'Not Found', message: 'File not found' }, 404);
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
    isTruncated: truncated,
  });
};

const originalFetch = global.fetch;

beforeEach(async () => {
  stored = new Set(['report', 'report.pdf', 'report/', 'report/a.txt', 'report-2025/b.txt', 'other']);
  locked = new Set();
  beforeDelete = () => undefined;
  asked = [];
  truncated = false;
  strict = false;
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

const mockTransfer = jest.fn();
jest.mock('../StorageBrowser/TransferModal', () => ({
  __esModule: true,
  default: (props: { selectedFiles: unknown[] }) => {
    mockTransfer(props.selectedFiles);
    return null;
  },
}));

/** The row of a file, or of a folder, which has no download button */
const row = (name: string, folder: boolean) =>
  // One retried lookup: a reload can replace the table between two queries
  waitFor(() => {
    const found = screen
      .getAllByRole('row')
      .find(
        (r) =>
          within(r).queryByLabelText(`Delete ${name}`) && !within(r).queryByLabelText(`Download ${name}`) === folder,
      );
    if (!found) throw new Error(`No row for ${name}`);
    return within(found);
  });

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

const tick = async (name: string, folder: boolean) =>
  userEvent.click((await row(name, folder)).getByRole('checkbox'));

it('does not delete again what was deleted with its own button', async () => {
  strict = true;
  truncated = true; // so that the list cannot tell what is gone
  render(<StorageBrowser />);
  await tick('other', false);
  await tick('report.pdf', false);
  await deleteOne('other', false);
  await modalClosed();
  expect(await screen.findByText('1 item selected')).toBeInTheDocument();
  await userEvent.click(screen.getByText('Delete Selected'));
  await userEvent.type(screen.getByLabelText(/to confirm/), 'report.pdf');
  await userEvent.click(screen.getByRole('button', { name: 'Delete 1 Item' }));
  await modalClosed();

  expect(asked).toEqual(['other', 'report.pdf']);
});

it('deselects what a complete list no longer has', async () => {
  render(<StorageBrowser />);
  await tick('other', false);
  await tick('report.pdf', false);
  stored.delete('other');
  await userEvent.click(screen.getByLabelText('Refresh'));

  expect(await screen.findByText('1 item selected')).toBeInTheDocument();
  await waitFor(async () => expect((await row('report.pdf', false)).getByRole('checkbox')).toBeChecked());
});

it('keeps the selection if the list has more pages, and deletes all of it', async () => {
  render(<StorageBrowser />);
  await tick('other', false);
  await tick('report.pdf', false);
  // "other" is now on a page that is not loaded
  truncated = true;
  stored.delete('other');
  await userEvent.click(screen.getByLabelText('Refresh'));
  await waitFor(() => expect(screen.queryByLabelText('Delete other')).not.toBeInTheDocument());
  await row('report.pdf', false);
  stored.add('other');

  expect(screen.getByText('2 items selected')).toBeInTheDocument();
  await userEvent.click(screen.getByText('Transfer to...'));
  expect(mockTransfer).toHaveBeenLastCalledWith([
    { name: 'other', isDirectory: false },
    { name: 'report.pdf', isDirectory: false },
  ]);

  await userEvent.click(screen.getByText('Delete Selected'));
  await userEvent.type(screen.getByLabelText(/to confirm/), 'confirm');
  await userEvent.click(screen.getByRole('button', { name: 'Delete 2 Items' }));
  await modalClosed();
  expect(asked).toEqual(['other', 'report.pdf']);
  expect(stored.has('other')).toBe(false);
});

it('leaves nothing to confirm if the selected item turns out to be gone', async () => {
  strict = true;
  truncated = true;
  render(<StorageBrowser />);
  await tick('other', false);
  stored.delete('other');
  await userEvent.click(screen.getByText('Delete Selected'));
  await userEvent.type(screen.getByLabelText(/to confirm/), 'other');
  await userEvent.click(screen.getByRole('button', { name: 'Delete 1 Item' }));

  expect(await screen.findByText(/other: File not found/)).toBeInTheDocument();
  expect(screen.queryByLabelText(/to confirm/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Delete 0 Items' })).toBeDisabled();
});

it('refreshes the list after a failed deletion, and returns the focus to it', async () => {
  locked.add('report/a.txt');
  beforeDelete = () => stored.delete('other');
  render(<StorageBrowser />);
  await deleteOne('report', true);
  await screen.findByText(/1 could not be deleted/);
  await waitFor(() => expect(screen.queryByLabelText('Delete other')).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

  await waitFor(() => expect(screen.getByRole('region', { name: 'Files' })).toHaveFocus());
});

it('returns the focus to the button if the deletion is cancelled, and to the list after it', async () => {
  render(<StorageBrowser />);
  await userEvent.click((await row('other', false)).getByLabelText('Delete other'));
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.getByLabelText('Delete other')).toHaveFocus());

  await deleteOne('other', false);
  await modalClosed();
  await waitFor(() => expect(screen.getByRole('region', { name: 'Files' })).toHaveFocus());
});

it.each([
  ['report', true, true],
  ['report', false, false],
])('warns about the content only if a folder is selected (%s, folder: %s)', async (name, folder, warned) => {
  render(<StorageBrowser />);
  await tick(name, folder);
  await userEvent.click(screen.getByText('Delete Selected'));

  expect(screen.queryByText('Recursive deletion') !== null).toBe(warned);
  expect(screen.getByText(folder ? 'Delete Folder' : 'Delete File')).toBeInTheDocument();
});

describe('the delete dialog of a PVC', () => {
  beforeEach(() => {
    mockParams.locationId = 'local-0';
  });

  const LINK_NOTE = /not the file or folder it points to/;

  it.each([
    ['a-link', false, 'Delete Link', true],
    ['a-file', false, 'Delete File', false],
    ['a-folder', true, 'Delete Folder', false],
  ])('says whether the item is a link (%s)', async (name, folder, title, isLink) => {
    render(<StorageBrowser />);
    await userEvent.click((await row(name, folder)).getByLabelText(`Delete ${name}`));
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.queryByText(LINK_NOTE) !== null).toBe(isLink);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await tick(name, folder);
    await userEvent.click(screen.getByText('Delete Selected'));
    expect(screen.getByText(title)).toBeInTheDocument();
    expect(screen.queryByText(LINK_NOTE) !== null).toBe(isLink);
  });

  it.each([
    [['a-link', 'a-file'], true],
    [['a-folder', 'a-file'], false],
  ])('says whether a selection contains links (%j)', async (names, hasLink) => {
    render(<StorageBrowser />);
    for (const name of names) await tick(name, name === 'a-folder');
    await userEvent.click(screen.getByText('Delete Selected'));
    expect(screen.getByText('Delete Selected Items')).toBeInTheDocument();
    expect(screen.queryByText('The selection contains links') !== null).toBe(hasLink);
  });
});
