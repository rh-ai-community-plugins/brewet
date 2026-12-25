import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { addProject, FakeCluster, paths } from '~/app/__tests__/fakeCluster';
import { BrewetToolbar } from '~/app/components/BrewetToolbar';
import { ContainerRequired } from '~/app/components/ContainerRequired';
import { BrewetProvider, useBrewetContext } from '~/app/context/BrewetContext';

const one = paths('one');
const two = paths('two');
let cluster: FakeCluster;

const Switch = () => {
  const { setSelectedProject } = useBrewetContext();
  return <button onClick={() => setSelectedProject('two')}>Switch</button>;
};
const open = () => render(
  <MemoryRouter><BrewetProvider><Switch /><BrewetToolbar /><ContainerRequired>content</ContainerRequired></BrewetProvider></MemoryRouter>,
);
const setUpButtons = () => screen.queryAllByRole('button', { name: 'Set Up Brewet' });
const slowly = (path: string) => {
  let answer!: () => void;
  const slow = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
  cluster.intercept = (method, requested) => (method === 'GET' && requested === path ? slow : undefined);
  return () => act(async () => { answer(); });
};
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

beforeEach(() => {
  cluster = new FakeCluster();
  addProject(cluster, 'one');
  addProject(cluster, 'two');
  global.fetch = cluster.fetch as unknown as typeof fetch;
  localStorage.setItem('brewet.selected-project', 'one');
});

describe('Set Up Brewet', () => {
  it('should not be offered before Brewet was looked for', async () => {
    const answer = slowly(one.deployment);
    open();
    await settle();
    expect(setUpButtons()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Delete Brewet' })).not.toBeInTheDocument();
    await answer();
    expect(await screen.findByText('Running')).toBeInTheDocument();
    expect(setUpButtons()).toHaveLength(0);
  });

  it('should not be offered because the previous project had none', async () => {
    cluster.objects.delete(one.deployment);
    open();
    await screen.findByText('Not Set Up');
    expect(setUpButtons()).toHaveLength(2);
    const answer = slowly(two.deployment);
    fireEvent.click(screen.getByText('Switch'));
    await settle();
    expect(setUpButtons()).toHaveLength(0);
    await answer();
    expect(await screen.findByText('Running')).toBeInTheDocument();
  });

  it.each([
    ['no answer', { status: 502 }],
    ['a page of the dashboard', { status: 200, body: '<html></html>' }],
  ])('should create nothing if the BFF gives %s', async (_name, answer) => {
    for (const path of [one.deployment, one.secret]) cluster.objects.delete(path);
    open();
    await screen.findByText('Not Set Up');
    fireEvent.click(setUpButtons()[0]);
    for (let i = 0; i < 3; i++) {
      await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Next' })[0]); });
    }
    cluster.intercept = (_method, path) => (path === '/brewet/api/config' ? answer : undefined);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create' })); });
    expect(screen.getByText(/BFF\): does not answer.*Nothing was created/)).toBeInTheDocument();
    expect(cluster.writes().filter((write) => write.includes(' /api'))).toEqual([]);
  });

  it('should show a lost connection as a failure', async () => {
    for (const path of [one.deployment, one.secret]) cluster.objects.delete(path);
    open();
    await screen.findByText('Not Set Up');
    fireEvent.click(setUpButtons()[0]);
    for (let i = 0; i < 3; i++) {
      await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Next' })[0]); });
    }
    cluster.intercept = (method) => {
      if (method === 'POST') throw new Error('connection lost');
      return undefined;
    };
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create' })); });
    expect(screen.getByText(/connection lost/)).toBeInTheDocument();
    expect(screen.queryByText('Resources created')).not.toBeInTheDocument();

    cluster.intercept = () => undefined;
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Create' })); });
    expect(await screen.findByText('Resources created')).toBeInTheDocument();
    expect(cluster.objects.has(one.deployment)).toBe(true);
  });
});
