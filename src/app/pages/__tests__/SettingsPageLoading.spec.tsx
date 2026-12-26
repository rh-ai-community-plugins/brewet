import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { addProject, FakeCluster, paths } from '~/app/__tests__/fakeCluster';
import { BrewetProvider, useBrewetContext } from '~/app/context/BrewetContext';
import SettingsPage from '../SettingsPage';

const one = paths('one');
const two = paths('two');
let cluster: FakeCluster;

const Switch = () => {
  const { setSelectedProject } = useBrewetContext();
  return <button onClick={() => setSelectedProject('two')}>Switch</button>;
};
const open = async (tab: string) => {
  render(<MemoryRouter><BrewetProvider><Switch /><SettingsPage /></BrewetProvider></MemoryRouter>);
  fireEvent.click(await screen.findByRole('tab', { name: `${tab} settings` }));
};
const save = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); }); };
const failing = (path: string) => {
  cluster.intercept = (method, requested) =>
    (method === 'GET' && requested === path ? { status: 500, body: { message: 'broken' } } : undefined);
};

beforeEach(() => {
  cluster = new FakeCluster();
  addProject(cluster, 'one');
  addProject(cluster, 'two');
  global.fetch = cluster.fetch as unknown as typeof fetch;
  localStorage.setItem('brewet.selected-project', 'one');
});

describe('Settings that cannot be read', () => {
  it.each([
    ['HuggingFace', 'Failed to load HuggingFace settings', one.secret],
    ['Proxy', 'Failed to load proxy settings', one.secret],
    ['Transfer Controls', 'Failed to load transfer settings', one.secret],
    ['Pagination', 'Failed to load pagination settings', one.secret],
    ['File Types', 'Failed to load file type settings', one.secret],
    ['S3 Storage', 'Failed to load S3 settings', '/brewet/api/one/settings/s3'],
  ])('should not be replaced by empty values: %s', async (tab, title, path) => {
    failing(path);
    await open(tab);
    expect(await screen.findByText(title)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();

    cluster.intercept = () => undefined;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(await screen.findByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.queryByText(title)).not.toBeInTheDocument();
  });

  it('should not leave the values of the previous project on the page', async () => {
    failing(two.secret);
    const before = cluster.get(two.secret);
    await open('HuggingFace');
    expect(await screen.findByDisplayValue('hf_one')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByText('Switch')); });

    expect(await screen.findByText('Failed to load HuggingFace settings')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('hf_one')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(cluster.get(two.secret)).toEqual(before);
  });
});

describe('Saving a tab', () => {
  it('should keep all other values of the Secret', async () => {
    const values = cluster.secret(one.secret);
    const { metadata } = cluster.get(one.secret);
    delete metadata.resourceVersion;
    await open('HuggingFace');
    fireEvent.change(await screen.findByLabelText(/API Token/), { target: { value: 'hf_new' } });
    await save();
    expect(cluster.secret(one.secret)).toEqual({ ...values, HF_TOKEN: 'hf_new' });
    expect(cluster.get(one.secret).metadata).toMatchObject(metadata);
  });
});

describe('Saving a tab of a project that is left', () => {
  it('should not report the result in the next project', async () => {
    let answer!: () => void;
    const slow = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
    await open('HuggingFace');
    await screen.findByDisplayValue('hf_one');
    cluster.intercept = (method, path) => (method === 'PUT' && path === one.secret ? slow : undefined);
    await save();
    await act(async () => { fireEvent.click(screen.getByText('Switch')); });
    expect(await screen.findByDisplayValue('hf_two')).toBeInTheDocument();
    await act(async () => { answer(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(screen.queryByText('HuggingFace settings saved successfully')).not.toBeInTheDocument();
  });
});

describe('Settings sent when the backend starts running', () => {
  const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const sent = () => Object.keys(cluster.backend).filter((path) => path.startsWith('one/settings/'));

  it('should be the ones that the Secret has', async () => {
    await open('HuggingFace');
    await flush();
    expect(cluster.backend['one/settings/huggingface']).toEqual({ hfToken: 'hf_one' });
    expect(cluster.backend['one/settings/file-extensions']).toEqual({ allowedExtensions: ['.bin'], blockedExtensions: [] });
    expect(sent()).toHaveLength(5);
  });

  it('should be none without a Secret', async () => {
    cluster.objects.delete(one.secret);
    await open('HuggingFace');
    await flush();
    expect(sent()).toEqual([]);
  });
});
