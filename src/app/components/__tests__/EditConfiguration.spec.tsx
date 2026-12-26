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
/** Saved, and the storage backend restarts */
const restarted = async () => {
  expect(await screen.findByRole('dialog', { name: 'Configuration saved' })).toHaveTextContent(/restarts.*not available for a moment/);
  fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]);
  await closed();
};
/** The pods of the saved version are ready */
const rollOut = (path: string) => {
  const deployment = cluster.get(path);
  deployment.status = { observedGeneration: deployment.metadata.generation, replicas: 1, updatedReplicas: 1, readyReplicas: 1 };
  cluster.add(path, deployment);
};
const pvcRow = (name: string) => screen.getByText(name, { selector: 'td' }).closest('tr')!;

const withoutVersion = (object: any) => {
  const metadata = { ...object.metadata };
  delete metadata.resourceVersion;
  delete metadata.generation;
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
    await restarted();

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
    await restarted();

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
    await restarted();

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
    await restarted();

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
    await restarted();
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
    await restarted();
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
    await restarted();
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
    await restarted();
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
    await restarted();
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
    await restarted();
    expect(cluster.secret(one.secret)).toEqual(values);
    expect(container(cluster.get(one.deployment)).image).toBe(CONTAINER_IMAGE_DEFAULT);
  });

  it.each([
    ['the Deployment cannot be read', 'GET', () => one.deployment],
    ['the Secret cannot be read', 'GET', () => one.secret],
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

describe('Restarting the storage backend', () => {
  /** As created by an earlier version of Brewet, with the values that the cluster fills in */
  const useDefaultStrategy = () => {
    const deployment = cluster.get(one.deployment);
    deployment.spec.strategy = { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } };
    cluster.add(one.deployment, deployment);
    return deployment;
  };

  it('should end the old pod first, so that the new one can use the PVCs', async () => {
    const deployment = useDefaultStrategy();
    await open();
    await goTo('Review');
    expect(screen.getByText(/running transfers stop/)).toBeInTheDocument();
    expect(screen.queryByText(/update strategy of its own/)).not.toBeInTheDocument();
    await save();
    await restarted();
    expect(withoutVersion(cluster.get(one.deployment))).toEqual(expected(deployment, (d) => {
      container(d).image = CONTAINER_IMAGE_DEFAULT;
      d.spec.strategy = { type: 'Recreate' };
    }));
  });

  it('should show Brewet as running only when the new pod runs', async () => {
    await open();
    await goTo('Review');
    let answer!: () => void;
    const slow = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
    let isSaved = false;
    cluster.intercept = (method, path) => {
      if (path !== one.deployment) return undefined;
      if (method === 'PUT') isSaved = true;
      return method === 'GET' && isSaved ? slow : undefined;
    };
    await save();
    // The state before is still the last one that was read
    expect(await screen.findByText(/Brewet is starting/)).toBeInTheDocument();
    await act(async () => { answer(); });
    expect(screen.getByText(/Brewet is starting/)).toBeInTheDocument();
    expect(screen.getByText('Starting')).toBeInTheDocument();
    rollOut(one.deployment);
    await waitFor(() => expect(screen.getByText(/Brewet is running/)).toBeInTheDocument(), { timeout: 7000 });
  }, 10000);

  const changeDeployment = (change: (deployment: any) => void) => {
    const deployment = cluster.get(one.deployment);
    change(deployment);
    cluster.add(one.deployment, deployment);
  };

  it('should warn before and tell after saving, also when the status can no longer be read', async () => {
    jest.useFakeTimers();
    try {
      changeDeployment((d) => { d.status = {}; });
      await open();
      await goTo('Review');
      let isSaving = false;
      cluster.intercept = (method, path) =>
        (method === 'GET' && path === one.deployment && !isSaving ? { status: 500, body: { message: 'overloaded' } } : undefined);
      await act(async () => { await jest.advanceTimersByTimeAsync(16_000); });
      expect(screen.getByText('Error')).toBeInTheDocument();
      expect(screen.getByText(/running transfers stop/)).toBeInTheDocument();

      isSaving = true;
      const { intercept } = cluster;
      cluster.intercept = (method, path) => {
        if (method === 'PUT' && path === one.deployment) isSaving = false;
        return intercept(method, path);
      };
      await save();
      expect(screen.getByText(/status of Brewet cannot be read/)).toBeInTheDocument();
      await restarted();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['deleted', () => cluster.objects.delete(one.deployment), /Brewet was deleted/],
    ['stopped', () => changeDeployment((d) => { d.spec.replicas = 0; d.metadata.generation += 1; }), /Brewet was stopped/],
  ])('should show after saving that Brewet was %s by someone else', async (_name, change, message) => {
    await open();
    await goTo('Review');
    await save();
    expect(await screen.findByText(/Brewet is starting/)).toBeInTheDocument();
    change();
    expect(await screen.findByText(message, {}, { timeout: 7000 })).toBeInTheDocument();
    expect(screen.queryByText(/Brewet is starting/)).not.toBeInTheDocument();
  }, 10000);

  it('should not open the form of the next project when the saved one is removed', async () => {
    await open();
    await goTo('Review');
    await save();
    await screen.findByRole('dialog', { name: 'Configuration saved' });
    cluster.objects.delete('/apis/project.openshift.io/v1/projects/one');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await closed();
    // It can be opened for the next one
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Brewet configuration' }));
    expect(await screen.findByText('Project: two', { selector: '.pf-v6-c-modal-box__description' })).toBeInTheDocument();
    await loaded();
  });

  it.each([1, 0])('should tell that a paused Deployment does not start the new version (%s replicas)', async (replicas) => {
    changeDeployment((d) => { d.spec.paused = true; d.spec.replicas = replicas; });
    await open();
    await goTo('Review');
    expect(screen.getByText(/new version will not start yet/)).toBeInTheDocument();
    expect(screen.getByText('oc rollout resume deployment/brewet-storage-backend -n one')).toBeInTheDocument();
    expect(screen.queryByText('Saving restarts the storage backend')).not.toBeInTheDocument();
    await save();
    await closed();
    expect(cluster.get(one.deployment).spec.paused).toBe(true);
  });

  it('should not speak of a paused Deployment if there is no new version', async () => {
    changeDeployment((d) => { d.spec.paused = true; container(d).image = CONTAINER_IMAGE_DEFAULT; });
    await open();
    await goTo('Review');
    expect(screen.queryByText(/new version will not start yet/)).not.toBeInTheDocument();
  });

  it('should not warn if no pod is replaced', async () => {
    const deployment = cluster.get(one.deployment);
    container(deployment).image = CONTAINER_IMAGE_DEFAULT;
    cluster.add(one.deployment, deployment);
    await open();
    await goTo('Review');
    expect(screen.queryByText(/running transfers stop/)).not.toBeInTheDocument();
    await save();
    await closed();
  });

  it('should keep a strategy that somebody chose, and explain it', async () => {
    const deployment = useDefaultStrategy();
    deployment.spec.strategy.rollingUpdate = { maxSurge: 1, maxUnavailable: 0 };
    cluster.add(one.deployment, deployment);
    await open();
    await goTo('Review');
    expect(screen.getByText(/update strategy of its own/)).toBeInTheDocument();
    await save();
    await restarted();
    expect(cluster.get(one.deployment).spec.strategy).toEqual(deployment.spec.strategy);
  });
});

describe('Answers that are not clear', () => {
  const html = { status: 200, body: '<html>Log in</html>' };

  it.each([
    ['Secret', () => one.secret, /not known whether the settings were saved/],
    ['Deployment', () => one.deployment, /settings were saved, but it is not known whether the storage backend was updated/],
  ])('should not take a login page for a saved %s', async (_name, path, message) => {
    await open();
    await goTo('Configuration');
    fireEvent.change(screen.getByLabelText('API Token'), { target: { value: 'hf_new' } });
    await goToReviewFromConfiguration();
    cluster.intercept = (method, requested) => (method === 'PUT' && requested === path() ? html : undefined);
    await save();
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was changed|keeps running as before/)).not.toBeInTheDocument();
    cluster.intercept = () => undefined;
    await save();
    await restarted();
  });

  it('should not close while saving', async () => {
    let answer!: () => void;
    const slow = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
    await open();
    await goTo('Review');
    cluster.intercept = (method) => (method === 'PUT' ? slow : undefined);
    await save();
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]);
    fireEvent.keyDown(document, { key: 'Escape', code: 'Escape', keyCode: 27 });
    expect(screen.getByRole('dialog', { name: 'Edit Brewet configuration' })).toBeInTheDocument();
    await act(async () => { answer(); });
    await restarted();
  });
});

describe('What was set by hand', () => {
  const change = (edit: (deployment: any) => void) => {
    const deployment = cluster.get(one.deployment);
    edit(deployment);
    cluster.add(one.deployment, deployment);
    return deployment;
  };

  it.each([
    ['Data Connections', () => one.secrets],
    ['PVCs', () => one.pvcs],
  ])('should be kept if the %s are read last', async (_name, path) => {
    const deployment = cluster.get(one.deployment);
    let answer!: () => void;
    const slow = new Promise<undefined>((resolve) => { answer = () => resolve(undefined); });
    cluster.intercept = (_method, requested) => (requested === path() ? slow : undefined);
    await open();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    await act(async () => { answer(); });
    await goTo('PVC Selection');
    expect(within(pvcRow('models')).getByRole('textbox')).toHaveValue('/mnt/models');
    expect(within(pvcRow('models')).queryByText('Not found')).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Back' })[0]);
    expect(screen.getByRole('radio', { name: 's3-one' })).toBeChecked();
    for (let i = 0; i < 3; i++) await next();
    await save();
    await restarted();
    expect(withoutVersion(cluster.get(one.deployment))).toEqual(
      expected(deployment, (d) => { container(d).image = CONTAINER_IMAGE_DEFAULT; }),
    );
  });

  it('should keep an unusual mount path, but check a changed one', async () => {
    const deployment = change((d) => {
      container(d).env[1].value = '/data with space,/scratch';
      container(d).volumeMounts[1].mountPath = '/data with space';
    });
    await open();
    await goTo('PVC Selection');
    const input = () => within(pvcRow('models')).getByRole('textbox');
    fireEvent.change(input(), { target: { value: 'relative' } });
    await next();
    await next();
    expect(saveButton()).toBeDisabled();
    expect(screen.getByText(/mount path for models: Must be an absolute path/)).toBeInTheDocument();
    step('PVC Selection');
    fireEvent.change(input(), { target: { value: '/data with space' } });
    await next();
    await next();
    await save();
    await restarted();
    expect(container(cluster.get(one.deployment)).volumeMounts).toEqual(container(deployment).volumeMounts);
  });

  it('should keep the second path of a PVC when the first one is changed', async () => {
    const deployment = change((d) => {
      container(d).env[1].value = '/mnt/models,/scratch,/mnt/more';
      container(d).volumeMounts.push({ name: 'pvc-models', mountPath: '/mnt/more', subPath: 'more' });
    });
    await open();
    await goTo('PVC Selection');
    expect(within(pvcRow('models')).getByText(/Also mounted at \/mnt\/more/)).toBeInTheDocument();
    fireEvent.change(within(pvcRow('models')).getByRole('textbox'), { target: { value: '/new' } });
    await next();
    await goToReviewFromConfiguration();
    await save();
    await restarted();
    expect(withoutVersion(cluster.get(one.deployment))).toEqual(expected(deployment, (d) => {
      container(d).image = CONTAINER_IMAGE_DEFAULT;
      container(d).env[1].value = '/scratch,/mnt/more,/new';
      container(d).volumeMounts[1].mountPath = '/new';
    }));
  });

  it('should tell which Secrets no longer exist, and remove only those', async () => {
    cluster.objects.delete(`${one.secrets}/s3-one`);
    await open();
    expect(await screen.findByText(/No longer in this project: s3-one$/)).toBeInTheDocument();
    expect(screen.getByText(/Other Secrets in use: by-hand$/)).toBeInTheDocument();
    for (let i = 0; i < 3; i++) await next();
    await save();
    await restarted();
    expect(container(cluster.get(one.deployment)).envFrom).toEqual([
      { configMapRef: { name: 'ca' } },
      { secretRef: { name: 'by-hand' } },
      { secretRef: { name: 'brewet-storage-backend-settings' } },
    ]);
  });

  it('should keep Secrets that are optional or cannot be read', async () => {
    const deployment = change((d) => { container(d).envFrom.push({ secretRef: { name: 'gone', optional: true } }); });
    cluster.intercept = (_method, path) => (path.endsWith('/secrets/by-hand') ? { status: 403, body: { message: 'no' } } : undefined);
    await open();
    await goTo('Review');
    step('Data Connection');
    expect(screen.queryByText(/No longer in this project/)).not.toBeInTheDocument();
    for (let i = 0; i < 3; i++) await next();
    await save();
    await restarted();
    expect(container(cluster.get(one.deployment)).envFrom).toEqual(container(deployment).envFrom);
  });

  it('should not save a Data Connection that was deleted while the form was open', async () => {
    const before = [cluster.get(one.deployment), cluster.get(one.secret)];
    await open();
    await goTo('Review');
    cluster.objects.delete(`${one.secrets}/s3-one`);
    await save();
    expect(screen.getByText(/Nothing was changed.*"s3-one" no longer exists/)).toBeInTheDocument();
    expect([cluster.get(one.deployment), cluster.get(one.secret)]).toEqual(before);
  });
});
