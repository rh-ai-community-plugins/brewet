import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { addProject, FakeCluster, paths } from '~/app/__tests__/fakeCluster';
import { BrewetToolbar } from '~/app/components/BrewetToolbar';
import { BrewetProvider } from '~/app/context/BrewetContext';
import { CONTAINER_IMAGE_DEFAULT } from '~/app/utils/k8sResources';

/* eslint-disable @typescript-eslint/no-explicit-any */

const one = paths('one');

let cluster: FakeCluster;

const open = async () => {
  render(<MemoryRouter><BrewetProvider><BrewetToolbar /></BrewetProvider></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Brewet configuration' }));
};
/** Opens a step from the list on the left */
const step = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const next = async () => {
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Next' })[0]); });
};
const goToReviewFromConfiguration = async () => {
  await next();
  expect(saveButton()).toBeInTheDocument();
};
const steps = ['PVC Selection', 'Configuration', 'Review'];
const loaded = () => screen.findByRole('radio', { name: 's3-one' });
const goTo = async (name: string) => {
  await loaded();
  for (const current of steps.slice(0, steps.indexOf(name) + 1)) {
    await next();
    expect(screen.getByRole('button', { name: current })).toHaveAttribute('aria-current', 'step');
  }
};
const saveButton = () => screen.getByRole('button', { name: 'Save' });
const save = async () => { await act(async () => { fireEvent.click(saveButton()); }); };
const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
const pvcRow = (name: string) => screen.getByText(name, { selector: 'td' }).closest('tr')!;

const withoutVersion = (object: any) => {
  const metadata = { ...object.metadata };
  delete metadata.resourceVersion;
  return { ...object, metadata };
};
/** The stored object before, with the expected changes */
const expected = (before: any, change: (object: any) => void = () => {}) => {
  change(before);
  return withoutVersion(before);
};
const container = (deployment: any) => deployment.spec.template.spec.containers[1];

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  cluster = new FakeCluster();
  addProject(cluster, 'one');
  addProject(cluster, 'two');
  global.fetch = cluster.fetch as unknown as typeof fetch;
  localStorage.setItem('brewet.selected-project', 'one');
});
afterEach(() => jest.restoreAllMocks());

describe('Saving the configuration without a change', () => {
  it('should update the image, and keep everything else in the Deployment and the Secret', async () => {
    const deployment = cluster.get(one.deployment);
    const secret = cluster.get(one.secret);
    await open();
    await goTo('Review');
    await save();
    await closed();

    expect(withoutVersion(cluster.get(one.deployment))).toEqual(
      expected(deployment, (d) => { container(d).image = CONTAINER_IMAGE_DEFAULT; }),
    );
    expect(cluster.get(one.secret)).toEqual(secret);
  });

  it('should show the values in use', async () => {
    await open();
    await goTo('PVC Selection');
    expect(within(pvcRow('models')).getByRole('textbox')).toHaveValue('/mnt/models');
    expect(within(pvcRow('certs')).getByRole('checkbox')).not.toBeChecked();
    fireEvent.click(screen.getAllByRole('button', { name: 'Next' })[0]);
    expect(screen.getByLabelText('API Token')).toHaveValue('hf_one');
    expect(screen.getByLabelText('HTTP Proxy')).toHaveValue('http://us\u00e9r:p@proxy:8080');
    fireEvent.click(screen.getAllByRole('button', { name: 'Back' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Back' })[0]);
    expect(screen.getByRole('radio', { name: 's3-one' })).toBeChecked();
    expect(screen.getByText(/Other Secrets in use: by-hand/)).toBeInTheDocument();
  });

  it('should leave a stopped Brewet stopped, and send it nothing', async () => {
    const stopped = cluster.get(one.deployment);
    stopped.spec.replicas = 0;
    stopped.status = {};
    cluster.add(one.deployment, stopped);
    await open();
    await goTo('Review');
    await save();
    await closed();
    expect(cluster.get(one.deployment).spec.replicas).toBe(0);
    expect(cluster.backend).toEqual({});
  });
});

describe('Saving changes', () => {
  it('should write the changed settings only', async () => {
    const secret = cluster.get(one.secret);
    const values = cluster.secret(one.secret);
    await open();
    await goTo('Configuration');
    fireEvent.change(screen.getByLabelText('API Token'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('No Proxy'), { target: { value: '.example.com' } });
    await goToReviewFromConfiguration();
    await save();
    await closed();

    expect(cluster.secret(one.secret)).toEqual({ ...values, HF_TOKEN: '', NO_PROXY: '.example.com' });
    expect({ ...withoutVersion(cluster.get(one.secret)), data: undefined })
      .toEqual({ ...withoutVersion(secret), data: undefined });
  });

  it('should change the volumes and the Data Connection as chosen, and keep all others', async () => {
    const deployment = cluster.get(one.deployment);
    await open();
    await loaded();
    fireEvent.click(screen.getByRole('radio', { name: 's3-two' }));
    await goTo('PVC Selection');
    fireEvent.click(within(pvcRow('models')).getByRole('checkbox'));
    fireEvent.click(within(pvcRow('datasets')).getByRole('checkbox'));
    fireEvent.change(within(pvcRow('datasets')).getByRole('textbox'), { target: { value: '/mnt/models' } });
    await next();
    await goToReviewFromConfiguration();
    await save();
    await closed();

    expect(withoutVersion(cluster.get(one.deployment))).toEqual(expected(deployment, (d) => {
      const target = container(d);
      target.image = CONTAINER_IMAGE_DEFAULT;
      target.env[1].value = '/scratch,/mnt/models';
      target.envFrom[1] = { secretRef: { name: 's3-two' } };
      target.volumeMounts = [target.volumeMounts[0], target.volumeMounts[2], { name: 'pvc-datasets', mountPath: '/mnt/models' }];
      const { volumes } = d.spec.template.spec;
      d.spec.template.spec.volumes = [
        volumes[0], volumes[2], { name: 'pvc-datasets', persistentVolumeClaim: { claimName: 'datasets' } },
      ];
    }));
  });

  it('should keep a change made by someone else while the form was open, also between read and write', async () => {
    await open();
    await goTo('Review');
    const secret = cluster.get(one.secret);
    secret.data.ADDED = btoa('later');
    cluster.add(one.secret, secret);
    let writes = 0;
    cluster.intercept = (method, path) => {
      if (method === 'PUT' && path === one.deployment && ++writes === 1) {
        const other = cluster.get(one.deployment);
        other.metadata.annotations.other = 'added';
        cluster.add(one.deployment, other);
      }
      return undefined;
    };
    await save();
    await closed();

    expect(writes).toBe(2);
    expect(cluster.get(one.deployment).metadata.annotations).toEqual({
      'deployment.kubernetes.io/revision': '3', note: 'keep', other: 'added',
    });
    expect(container(cluster.get(one.deployment)).image).toBe(CONTAINER_IMAGE_DEFAULT);
    expect(cluster.secret(one.secret).ADDED).toBe('later');
  });

  it('should show the saved values when the form is opened again', async () => {
    await open();
    await loaded();
    fireEvent.click(screen.getByRole('radio', { name: 's3-two' }));
    await goTo('Review');
    await save();
    await closed();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Brewet configuration' }));
    await waitFor(() => expect(screen.getByRole('radio', { name: 's3-two' })).toBeChecked());
  });

  it('should create a missing Secret with nothing but the chosen values', async () => {
    cluster.objects.delete(one.secret);
    await open();
    await goTo('Configuration');
    fireEvent.change(screen.getByLabelText('API Token'), { target: { value: 'hf_new' } });
    await goToReviewFromConfiguration();
    await save();
    await closed();
    expect(cluster.secret(one.secret)).toEqual({ HF_TOKEN: 'hf_new' });
  });

  it('should keep a PVC in use that is not listed, and drop a Secret that no longer exists', async () => {
    cluster.objects.delete(`${one.pvcs}/models`);
    cluster.objects.delete(`${one.secrets}/by-hand`);
    await open();
    await goTo('PVC Selection');
    expect(within(pvcRow('models')).getByRole('checkbox')).toBeChecked();
    expect(within(pvcRow('models')).getByText('Not found')).toBeInTheDocument();
    await next();
    await goToReviewFromConfiguration();
    await save();
    await closed();
    const { envFrom, volumeMounts } = container(cluster.get(one.deployment));
    expect(volumeMounts).toHaveLength(3);
    expect(envFrom).toEqual([
      { configMapRef: { name: 'ca' } },
      { secretRef: { name: 's3-one' } },
      { secretRef: { name: 'brewet-storage-backend-settings' } },
    ]);
  });
});

describe('Reading the current configuration', () => {
  const refused = { status: 403, body: { message: 'forbidden' } };

  it.each([
    ['settings', () => one.secret],
    ['Data Connections', () => one.secrets],
    ['PVCs', () => one.pvcs],
  ])('should offer a retry and nothing to save if the %s cannot be read', async (_name, path) => {
    cluster.intercept = (method, requested) => (method === 'GET' && requested === path() ? refused : undefined);
    await open();
    expect(await screen.findByText('The current configuration could not be read')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Next|Save)$/ })).not.toBeInTheDocument();

    cluster.intercept = () => undefined;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await goTo('Configuration');
    expect(screen.getByLabelText('API Token')).toHaveValue('hf_one');
    expect(cluster.writes().filter((write) => write.includes(' /api'))).toEqual([]);
  });

  it('should not save or show values while the settings are still being read', async () => {
    let answer!: () => void;
    const slow = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
    cluster.intercept = (_method, path) => (path === one.secret ? slow : undefined);
    await open();
    for (let i = 0; i < 3; i++) await next();
    step('Configuration');
    expect(screen.queryByLabelText('API Token')).not.toBeInTheDocument();
    await next();
    expect(saveButton()).toBeDisabled();

    await act(async () => { answer(); });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    step('Configuration');
    expect(screen.getByLabelText('API Token')).toHaveValue('hf_one');
  });

  it('should drop what was edited when the project changes', async () => {
    const secret = cluster.get(paths('two').secret);
    await open();
    fireEvent.click(await loaded());
    fireEvent.click(screen.getByRole('radio', { name: 's3-two' }));
    await goTo('Configuration');
    fireEvent.change(screen.getByLabelText('API Token'), { target: { value: 'hf_edited' } });
    cluster.objects.delete('/apis/project.openshift.io/v1/projects/one');
    await act(async () => { window.dispatchEvent(new Event('focus')); });

    await waitFor(() => expect(screen.getByRole('radio', { name: 's3-one' })).toBeChecked());
    await goTo('Configuration');
    expect(screen.getByLabelText('API Token')).toHaveValue('hf_two');
    await goToReviewFromConfiguration();
    await save();
    await closed();
    expect(cluster.get(paths('two').secret)).toEqual(secret);
    expect(container(cluster.get(paths('two').deployment)).envFrom[1]).toEqual({ secretRef: { name: 's3-one' } });
  });

  it('should show the state of the new project, also when the old one is saved after the change', async () => {
    const two = cluster.get(paths('two').deployment);
    two.spec.replicas = 0;
    cluster.add(paths('two').deployment, two);
    let answer!: () => void;
    const slow = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
    cluster.intercept = (method, path) => (method === 'PUT' && path === one.deployment ? slow : undefined);
    await open();
    await goTo('Review');
    await save();
    cluster.objects.delete('/apis/project.openshift.io/v1/projects/one');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('Stopped')).toBeInTheDocument();
    await act(async () => { answer(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    expect(container(cluster.get(one.deployment)).image).toBe(CONTAINER_IMAGE_DEFAULT);
    expect(screen.getByText('Stopped')).toBeInTheDocument();
  });

  it('should start again when the project changes, also if the old one answers last', async () => {
    let answer!: () => void;
    const slow = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
    cluster.intercept = (_method, path) => (path === one.secret ? slow : undefined);
    const before = cluster.get(one.deployment);
    await open();
    // The selected project was deleted: Brewet notices it when the window gets the focus
    cluster.objects.delete('/apis/project.openshift.io/v1/projects/one');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('Project: two', { selector: '.pf-v6-c-modal-box__description' })).toBeInTheDocument();
    await loaded();
    await act(async () => { answer(); });

    await goTo('Configuration');
    expect(screen.getByLabelText('API Token')).toHaveValue('hf_two');
    await goToReviewFromConfiguration();
    await save();
    await closed();
    expect(cluster.secret(paths('two').secret).HF_TOKEN).toBe('hf_two');
    expect(container(cluster.get(paths('two').deployment)).image).toBe(CONTAINER_IMAGE_DEFAULT);
    expect(cluster.get(one.deployment)).toEqual(before);
  });
});

describe('Saving that fails', () => {
  const editToken = async (value: string) => {
    await goTo('Configuration');
    fireEvent.change(screen.getByLabelText('API Token'), { target: { value } });
    await goToReviewFromConfiguration();
  };

  it('should tell when only the settings were saved, and save the rest at the second attempt', async () => {
    const values = cluster.secret(one.secret);
    cluster.intercept = (method, path) =>
      (method === 'PUT' && path === one.deployment ? { status: 403, body: { message: 'quota exceeded' } } : undefined);
    await open();
    await editToken('hf_new');
    await save();
    expect(screen.getByText(/settings were saved, but the storage backend was not updated.*quota exceeded/)).toBeInTheDocument();

    // Set back to the first value, which the cluster no longer has
    cluster.intercept = () => undefined;
    step('Configuration');
    fireEvent.change(screen.getByLabelText('API Token'), { target: { value: 'hf_one' } });
    await goToReviewFromConfiguration();
    await save();
    await closed();
    expect(cluster.secret(one.secret)).toEqual(values);
    expect(container(cluster.get(one.deployment)).image).toBe(CONTAINER_IMAGE_DEFAULT);
  });

  it.each([
    ['the Deployment cannot be read', 'GET', () => one.deployment],
    ['the Secret is refused', 'PUT', () => one.secret],
  ])('should tell that nothing was changed if %s', async (_name, refusedMethod, refusedPath) => {
    const before = [cluster.get(one.deployment), cluster.get(one.secret)];
    await open();
    await editToken('hf_new');
    cluster.intercept = (method, path) => {
      if (method === refusedMethod && path === refusedPath()) throw new Error('connection lost');
      return undefined;
    };
    await save();
    expect(screen.getByText(/Nothing was changed.*connection lost/)).toBeInTheDocument();
    expect([cluster.get(one.deployment), cluster.get(one.secret)]).toEqual(before);
  });

  it('should change nothing if the Deployment cannot be updated', async () => {
    const before = cluster.get(one.secret);
    await open();
    await editToken('hf_new');
    const deployment = cluster.get(one.deployment);
    container(deployment).name = 'renamed';
    cluster.add(one.deployment, deployment);
    await save();
    expect(screen.getByText(/Nothing was changed.*no container named "storage-backend"/)).toBeInTheDocument();
    expect(cluster.get(one.secret)).toEqual(before);
  });

  it('should show that the running backend did not take the values, and send them again', async () => {
    const current = cluster.get(one.deployment);
    container(current).image = CONTAINER_IMAGE_DEFAULT;
    cluster.add(one.deployment, current);
    await open();
    await editToken('hf_new');
    cluster.backend = {};
    cluster.intercept = (method, path) =>
      (method === 'PUT' && path.endsWith('/settings/huggingface') ? { status: 500, body: { message: 'no luck' } } : undefined);
    await save();
    expect(screen.getByText(/Everything was saved, but the running storage backend.*no luck/)).toBeInTheDocument();
    expect(cluster.secret(one.secret).HF_TOKEN).toBe('hf_new');

    cluster.intercept = () => undefined;
    await save();
    await closed();
    expect(cluster.backend['one/settings/huggingface']).toEqual({ hfToken: 'hf_new' });
    expect(cluster.backend['one/settings/max-files-per-page']).toEqual({ maxFilesPerPage: 250 });
  });
});
