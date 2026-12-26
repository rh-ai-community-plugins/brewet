import React, { useState, useCallback, useMemo, useEffect } from 'react';
import {
  Button,
  List,
  ListItem,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  Spinner,
  Stack,
  StackItem,
  Content,
  Wizard,
  WizardStep,
} from '@patternfly/react-core';
import { CheckCircleIcon, ExclamationCircleIcon } from '@patternfly/react-icons';
import { useBrewetContext, ContainerInfo } from '~/app/context/BrewetContext';
import { useDataConnections } from '~/app/hooks/useDataConnections';
import { usePVCs } from '~/app/hooks/usePVCs';
import { useBrewetContainer } from '~/app/hooks/useBrewetContainer';
import { storageService } from '~/app/services/storageService';
import {
  DataConnection,
  PersistentVolumeClaim,
  PvcMount,
  ContainerConfig,
  ContainerSettings,
  ContainerUpdate,
  CreateResourceResult,
  Deployment,
} from '~/app/types/k8s';
import { applySettings } from '~/app/utils/applySettings';
import {
  findDataConnection,
  findOtherSecrets,
  managedMounts,
  mayWaitForPvc,
  startsNewPod,
  updateDeployment,
} from '~/app/utils/deploymentUpdate';
import { findMissingSecrets } from '~/app/utils/k8sApi';
import { findMountPathErrors } from '~/app/utils/k8sResources';
import { isValidProxy } from '~/app/utils/proxy';
import { LoadError } from '~/app/components/LoadError';
import { DataConnectionStep } from '~/app/components/ContainerWizard/DataConnectionStep';
import { PvcSelectionStep } from '~/app/components/ContainerWizard/PvcSelectionStep';
import { ConfigurationStep } from '~/app/components/ContainerWizard/ConfigurationStep';
import { ReviewStep } from '~/app/components/ContainerWizard/ReviewStep';

interface ContainerWizardProps {
  onClose: () => void;
  isEditMode?: boolean;
}

/** Starts again when the project changes, so that no value of one project is saved in another */
export const ContainerWizard: React.FC<ContainerWizardProps> = (props) => {
  const { selectedProject } = useBrewetContext();
  const { onClose } = props;
  const [doneProject, setDoneProject] = useState<string | null>(null);
  // With nothing left to edit, no form of the next project is opened
  const isOver = doneProject !== null && doneProject !== selectedProject;
  useEffect(() => { if (isOver) onClose(); }, [isOver, onClose]);
  if (isOver) return null;
  return <WizardForProject key={selectedProject} {...props} onDone={setDoneProject} />;
};

const WizardForProject: React.FC<ContainerWizardProps & { onDone: (project: string | null) => void }> = ({
  onClose,
  onDone,
  isEditMode = false,
}) => {
  const { selectedProject, containerInfo, containerStatus, refreshContainerStatus } = useBrewetContext();
  const { dataConnections, loading: dcLoading, error: dcError, refresh: refreshDataConnections } = useDataConnections(selectedProject);
  const { pvcs, loading: pvcLoading, error: pvcError, refresh: refreshPvcs } = usePVCs(selectedProject);
  const { createContainer, updateContainer, isActioning } = useBrewetContainer();

  const [selectedDc, setSelectedDc] = useState<DataConnection | null>(null);
  const [pvcMounts, setPvcMounts] = useState<PvcMount[]>([]);
  const [settings, setSettings] = useState<ContainerSettings>({});
  const [createError, setCreateError] = useState<string | null>(null);
  const [isDeploying, setIsDeploying] = useState(false);
  const [createResults, setCreateResults] = useState<CreateResourceResult[]>([]);

  // Edit mode: the form shows nothing and saves nothing until all current values were read
  const [isLoaded, setIsLoaded] = useState(!isEditMode);
  const [savedSettings, setSavedSettings] = useState<ContainerSettings | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loadedMounts, setLoadedMounts] = useState<PvcMount[]>([]);
  const [missingSecrets, setMissingSecrets] = useState<string[]>([]);
  const [unlistedPvcs, setUnlistedPvcs] = useState<PersistentVolumeClaim[]>([]);
  const [edited, setEdited] = useState<ContainerUpdate['edited']>({});
  const [isSaving, setIsSaving] = useState(false);
  // Not null again when the status cannot be read any more
  const [lastInfo, setLastInfo] = useState<ContainerInfo | null>(containerInfo);
  if (containerInfo && containerInfo !== lastInfo) setLastInfo(containerInfo);

  useEffect(() => { if (isDeploying) onDone(selectedProject); }, [isDeploying, onDone, selectedProject]);

  const dataConnectionNames = useMemo(() => dataConnections.map((dc) => dc.metadata.name), [dataConnections]);

  useEffect(() => {
    if (!isEditMode || !selectedProject) return;
    let isCurrent = true;
    setSettingsError(null);
    storageService.readSettingsSecret(selectedProject)
      .then((restored) => { if (isCurrent) setSavedSettings(restored); })
      .catch((err: Error) => { if (isCurrent) setSettingsError(err.message); });
    return () => { isCurrent = false; };
  }, [isEditMode, selectedProject, attempt]);

  useEffect(() => {
    if (isLoaded || !containerInfo || !savedSettings || dcLoading || pvcLoading || dcError || pvcError) return;

    const dcName = findDataConnection(containerInfo.envFrom, dataConnectionNames);
    setSelectedDc(dataConnections.find((dc) => dc.metadata.name === dcName) ?? null);

    const mounts = managedMounts(containerInfo, containerInfo.volumes).map(({ claimName, mount }): PvcMount => ({
      pvc: pvcs.find((pvc) => pvc.metadata.name === claimName)
        ?? { metadata: { name: claimName, namespace: containerInfo.namespace }, status: { phase: 'Not found' } },
      mountPath: mount.mountPath,
    }));
    setPvcMounts(mounts);
    setLoadedMounts(mounts);
    setUnlistedPvcs(mounts.map(({ pvc }) => pvc).filter(
      (pvc, i, all) => !pvcs.includes(pvc) && all.findIndex((p) => p.metadata.name === pvc.metadata.name) === i,
    ));
    setSettings(savedSettings);
    setIsLoaded(true);
    // Only shown: when saving, they are looked for again
    findMissingSecrets(containerInfo.namespace, containerInfo.envFrom).then(setMissingSecrets, () => {});
  }, [isLoaded, containerInfo, savedSettings, dcLoading, pvcLoading, dcError, pvcError, dataConnections, dataConnectionNames, pvcs]);

  const containerError = containerStatus === 'none'
    ? 'Brewet is not set up in this project.'
    : 'The Deployment of the storage backend could not be read.';
  const loadError = isLoaded ? null : dcError || pvcError || settingsError
    || (!containerInfo && (containerStatus === 'none' || containerStatus === 'error') ? containerError : null);

  const handleRetry = () => {
    if (dcError) refreshDataConnections();
    if (pvcError) refreshPvcs();
    if (settingsError) setAttempt((n) => n + 1);
    if (!containerInfo) refreshContainerStatus();
  };

  // What was edited once is always written, also after it was set back: an earlier attempt to save
  // may have written the other value
  const handleDcSelect = (dc: DataConnection | null) => {
    setSelectedDc(dc);
    setEdited((prev) => ({ ...prev, dataConnection: true }));
  };

  const handleMountsChange = (mounts: PvcMount[]) => {
    const describe = (list: PvcMount[], name: string) =>
      list.filter(({ pvc }) => pvc.metadata.name === name).map(({ mountPath }) => mountPath).join();
    const names = [...pvcMounts, ...mounts].map(({ pvc }) => pvc.metadata.name)
      .filter((name) => describe(pvcMounts, name) !== describe(mounts, name));
    setPvcMounts(mounts);
    setEdited((prev) => ({ ...prev, pvcs: [...new Set([...(prev.pvcs ?? []), ...names])] }));
  };

  const handleSettingsChange = (next: ContainerSettings) => {
    const fields = (Object.keys(next) as (keyof ContainerSettings)[])
      .filter((field) => next[field] !== settings[field]);
    setSettings(next);
    setEdited((prev) => ({ ...prev, settings: [...new Set([...(prev.settings ?? []), ...fields])] }));
  };

  const pathErrors = useMemo(() => findMountPathErrors(pvcMounts, loadedMounts), [pvcMounts, loadedMounts]);

  const hasProxyErrors = !isValidProxy(settings.httpProxy) || !isValidProxy(settings.httpsProxy);
  const problems = [
    ...Object.entries(pathErrors).map(([name, error]) => `PVC Selection, mount path for ${name}: ${error}`),
    ...(hasProxyErrors ? ['Configuration: a proxy address is not valid'] : []),
  ];

  const update: ContainerUpdate = { dataConnection: selectedDc, pvcMounts, settings, edited, dataConnectionNames };
  const deployment = lastInfo?.deployment;
  let updated: Deployment | undefined;
  if (isEditMode && isLoaded && deployment) {
    try {
      updated = updateDeployment(deployment, update, missingSecrets);
    } catch {
      // Told when saving
    }
  }
  const isStopped = deployment?.spec.replicas === 0;
  const willRestart = Boolean(deployment && updated && !isStopped && startsNewPod(deployment, updated));
  const isPaused = Boolean(deployment && updated?.spec.paused
    && startsNewPod(deployment, { ...updated, spec: { ...updated.spec, paused: false } }));

  const canSave = problems.length === 0 && !isActioning && !isSaving && isLoaded;

  const handleSave = useCallback(async () => {
    if (!selectedProject || !canSave) return;
    setCreateError(null);

    const config: ContainerConfig = {
      dataConnection: selectedDc,
      pvcMounts,
      settings,
    };

    if (isEditMode) {
      setIsSaving(true);
      try {
        const results = await updateContainer({ ...config, edited, dataConnectionNames });
        const failure = results.find((r) => !r.success);
        if (failure) {
          const isHalfDone = results.some((r) => r.success);
          const [known, unclear] = isHalfDone
            ? ['The settings were saved, but the storage backend was not updated', 'The settings were saved, but it is not known whether the storage backend was updated']
            : ['Nothing was changed', 'The storage backend was not updated, and it is not known whether the settings were saved'];
          setCreateError(`${failure.unclear ? unclear : known} (${failure.resource}: ${failure.error}). ${isHalfDone && !failure.unclear ? 'It keeps running as before. ' : ''}Click Save to try again.`);
          return;
        }
        const restarted = results.find((r) => r.newPod);
        if (restarted && !restarted.isStopped) {
          setCreateResults(results);
          setIsDeploying(true);
          return;
        }
        if (!restarted) {
          try {
            await applySettings(selectedProject, settings);
          } catch (err) {
            setCreateError(`Everything was saved, but the running storage backend did not take all new values (${(err as Error).message}). Click Save to try again, or stop and start Brewet.`);
            return;
          }
        }
        onClose();
      } finally {
        setIsSaving(false);
      }
      return;
    }

    setIsSaving(true);
    const results = await createContainer(config).finally(() => setIsSaving(false));

    const failures = results.filter((r) => !r.success);
    if (failures.length > 0) {
      setCreateError(failures.map((f) => `${f.resource}: ${f.error}`).join('; '));
      return;
    }

    setCreateResults(results);
    setIsDeploying(true);
  }, [selectedProject, canSave, selectedDc, pvcMounts, settings, isEditMode, edited, dataConnectionNames, createContainer, updateContainer, onClose]);

  const handleClose = useCallback(() => {
    if (isSaving) return;
    setSelectedDc(null);
    setPvcMounts([]);
    setSettings({});
    setCreateError(null);
    onClose();
  }, [isSaving, onClose]);

  if (isDeploying) {
    // The status shown until it is read again is that of the Deployment before it was saved
    const generation = createResults.find((r) => r.generation)?.generation ?? 0;
    const isCurrent = !containerInfo || (deployment?.metadata.generation ?? 0) >= generation;
    const isRunning = isCurrent && containerStatus === 'running';
    const isError = isCurrent && containerStatus === 'error';
    // Without an earlier one, the Deployment that was just created was not looked for yet
    const isGone = containerStatus === 'none' && lastInfo !== null;
    const isStoppedNow = isCurrent && containerStatus === 'stopped';
    const title = isEditMode ? 'Configuration saved' : 'Deploying Brewet';

    return (
      <Modal
        variant="large"
        isOpen={true}
        onClose={onClose}
        aria-label={title}
      >
        <ModalHeader
          title={title}
          description={`Project: ${selectedProject ?? ''}`}
        />
        <ModalBody>
          <Stack hasGutter>
            {isEditMode && (
              <StackItem>
                <Content component="p">
                  The storage backend restarts with the new configuration, and is not available for a moment.
                </Content>
              </StackItem>
            )}
            <StackItem>
              <Content component="h4">{isEditMode ? 'Resources saved' : 'Resources created'}</Content>
              <List isPlain>
                {createResults.map((r) => (
                  <ListItem key={r.resource} icon={<CheckCircleIcon color="var(--pf-t--global--color--status--success--default)" />}>
                    {r.resource}{r.existed && ' (from an earlier setup, kept)'}
                  </ListItem>
                ))}
              </List>
            </StackItem>
            <StackItem>
              <Content component="h4">Brewet status</Content>
              {(isGone || isStoppedNow) && (
                <Content component="p">
                  {isGone ? 'Brewet was deleted from this project in the meantime.' : 'Brewet was stopped in the meantime.'}
                </Content>
              )}
              {!isRunning && !isError && !isGone && !isStoppedNow && (
                <Content component="p">
                  <Spinner size="md" /> Brewet is starting…
                </Content>
              )}
              {isRunning && (
                <Content component="p">
                  <CheckCircleIcon color="var(--pf-t--global--color--status--success--default)" /> Brewet is running
                </Content>
              )}
              {isError && (
                <Content component="p">
                  <ExclamationCircleIcon color="var(--pf-t--global--color--status--danger--default)" />{' '}
                  {containerInfo ? 'Brewet did not start. This window shows if it starts later.' : 'The status of Brewet cannot be read. Trying again…'}
                </Content>
              )}
            </StackItem>
          </Stack>
        </ModalBody>
        <ModalFooter>
          <Button variant="primary" onClick={onClose}>Close</Button>
        </ModalFooter>
      </Modal>
    );
  }

  return (
    <Modal
      variant="large"
      isOpen={true}
      onClose={handleClose}
      aria-label={isEditMode ? 'Edit Brewet configuration' : 'Set up Brewet'}
    >
      <ModalHeader
        title={isEditMode ? 'Edit Brewet Configuration' : 'Set Up Brewet'}
        description={`Project: ${selectedProject ?? ''}`}
      />
      <ModalBody>
        {loadError && (
          <LoadError
            title="The current configuration could not be read"
            message={loadError}
            onRetry={handleRetry}
          />
        )}
        {!loadError && <Wizard
          onSave={handleSave}
          onClose={handleClose}
          height={400}
        >
          <WizardStep
            name="Data Connection"
            id="data-connection"
          >
            <DataConnectionStep
              dataConnections={dataConnections}
              loading={dcLoading || !isLoaded}
              error={dcError}
              selectedConnection={selectedDc}
              onSelect={handleDcSelect}
              otherSecrets={isEditMode ? findOtherSecrets(lastInfo?.envFrom, dataConnectionNames) : []}
              missingSecrets={missingSecrets}
            />
          </WizardStep>
          <WizardStep
            name="PVC Selection"
            id="pvc-selection"
          >
            <PvcSelectionStep
              pvcs={[...pvcs, ...unlistedPvcs]}
              loading={pvcLoading || !isLoaded}
              error={pvcError}
              selectedMounts={pvcMounts}
              onMountsChange={handleMountsChange}
              pathErrors={pathErrors}
            />
          </WizardStep>
          <WizardStep
            name="Configuration"
            id="configuration"
            footer={{ isNextDisabled: hasProxyErrors }}
          >
            {isLoaded
              ? <ConfigurationStep settings={settings} onChange={handleSettingsChange} />
              : <Spinner aria-label="Loading configuration" />}
          </WizardStep>
          <WizardStep
            name="Review"
            id="review"
            footer={{
              isNextDisabled: !canSave,
              nextButtonText: isEditMode ? 'Save' : 'Create',
            }}
          >
            {isLoaded ? (
              <ReviewStep
                namespace={selectedProject ?? ''}
                dataConnection={selectedDc}
                pvcMounts={pvcMounts}
                settings={settings}
                isEditMode={isEditMode}
                isCreating={isActioning || isSaving}
                createError={createError}
                problems={problems}
                willRestart={willRestart}
                isPaused={isPaused}
                mayWait={Boolean(updated && mayWaitForPvc(updated))}
              />
            ) : <Spinner aria-label="Loading configuration" />}
          </WizardStep>
        </Wizard>}
      </ModalBody>
    </Modal>
  );
};
