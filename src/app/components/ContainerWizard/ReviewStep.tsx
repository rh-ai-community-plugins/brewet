import React from 'react';
import {
  Alert,
  Content,
  DescriptionList,
  DescriptionListGroup,
  DescriptionListTerm,
  DescriptionListDescription,
  Label,
  LabelGroup,
  Stack,
  StackItem,
  Spinner,
} from '@patternfly/react-core';
import { DataConnection, PvcMount, ContainerSettings } from '~/app/types/k8s';
import { DEPLOYMENT_NAME } from '~/app/utils/k8sResources';

interface ReviewStepProps {
  namespace: string;
  dataConnection: DataConnection | null;
  pvcMounts: PvcMount[];
  settings?: ContainerSettings;
  isEditMode?: boolean;
  isCreating: boolean;
  createError: string | null;
  /** Why it cannot be saved */
  problems: string[];
  /** Saving ends the running pod */
  willRestart?: boolean;
  /** The new pod may wait for a PVC that the old one holds */
  mayWait?: boolean;
  /** The cluster does not start the new version, because somebody paused the Deployment */
  isPaused?: boolean;
}

function maskToken(value: string): string {
  if (!value || value.length <= 4) return '****';
  return value.slice(0, 4) + '****';
}

export const ReviewStep: React.FC<ReviewStepProps> = ({
  namespace,
  dataConnection,
  pvcMounts,
  settings,
  isEditMode = false,
  isCreating,
  createError,
  problems,
  willRestart = false,
  mayWait = false,
  isPaused = false,
}) => {
  const hasSettings = settings && (
    settings.hfToken || settings.httpProxy || settings.httpsProxy || settings.noProxy ||
    settings.maxConcurrentTransfers != null || settings.maxFilesPerPage != null
  );

  return (
  <Stack hasGutter>
    <StackItem>
      <Content component="p">
        Review the configuration before {isEditMode ? 'saving' : 'creating'}.
      </Content>
    </StackItem>
    {problems.length > 0 && (
      <StackItem>
        <Alert variant="warning" isInline title={`Cannot be ${isEditMode ? 'saved' : 'created'} yet`}>
          {problems.map((problem) => <div key={problem}>{problem}</div>)}
        </Alert>
      </StackItem>
    )}
    {isPaused && (
      <StackItem>
        <Alert variant="warning" isInline title="The new version will not start yet">
          The Deployment of the storage backend is paused. What you save is stored, but the new version starts only
          when the Deployment is resumed:{' '}
          <code>oc rollout resume deployment/{DEPLOYMENT_NAME} -n {namespace}</code> (running transfers stop then).
        </Alert>
      </StackItem>
    )}
    {willRestart && (
      <StackItem>
        <Alert variant="warning" isInline title="Saving restarts the storage backend">
          It is not available for a moment, and running transfers stop. Wait for them to end before you save.
          {mayWait && ' The Deployment has an update strategy of its own, which is kept: if the storage backend does not start again because the old pod still uses a PVC, stop and start Brewet.'}
        </Alert>
      </StackItem>
    )}
    <StackItem>
      <DescriptionList isHorizontal>
        <DescriptionListGroup>
          <DescriptionListTerm>Project</DescriptionListTerm>
          <DescriptionListDescription>{namespace}</DescriptionListDescription>
        </DescriptionListGroup>
        <DescriptionListGroup>
          <DescriptionListTerm>Data Connection</DescriptionListTerm>
          <DescriptionListDescription>
            {dataConnection ? dataConnection.metadata.name : 'None (PVC only)'}
          </DescriptionListDescription>
        </DescriptionListGroup>
        <DescriptionListGroup>
          <DescriptionListTerm>PVC Mounts</DescriptionListTerm>
          <DescriptionListDescription>
            {pvcMounts.length === 0 ? (
              'None (S3 only)'
            ) : (
              <LabelGroup>
                {pvcMounts.map((m) => (
                  <Label key={`${m.pvc.metadata.name}:${m.mountPath}`}>
                    {m.pvc.metadata.name} → {m.mountPath}
                  </Label>
                ))}
              </LabelGroup>
            )}
          </DescriptionListDescription>
        </DescriptionListGroup>
        {hasSettings && (
          <>
            {settings.hfToken && (
              <DescriptionListGroup>
                <DescriptionListTerm>HuggingFace Token</DescriptionListTerm>
                <DescriptionListDescription>{maskToken(settings.hfToken)}</DescriptionListDescription>
              </DescriptionListGroup>
            )}
            {settings.httpProxy && (
              <DescriptionListGroup>
                <DescriptionListTerm>HTTP Proxy</DescriptionListTerm>
                <DescriptionListDescription>{settings.httpProxy}</DescriptionListDescription>
              </DescriptionListGroup>
            )}
            {settings.httpsProxy && (
              <DescriptionListGroup>
                <DescriptionListTerm>HTTPS Proxy</DescriptionListTerm>
                <DescriptionListDescription>{settings.httpsProxy}</DescriptionListDescription>
              </DescriptionListGroup>
            )}
            {settings.noProxy && (
              <DescriptionListGroup>
                <DescriptionListTerm>No Proxy</DescriptionListTerm>
                <DescriptionListDescription>{settings.noProxy}</DescriptionListDescription>
              </DescriptionListGroup>
            )}
            {settings.maxConcurrentTransfers != null && (
              <DescriptionListGroup>
                <DescriptionListTerm>Max Concurrent Transfers</DescriptionListTerm>
                <DescriptionListDescription>{settings.maxConcurrentTransfers}</DescriptionListDescription>
              </DescriptionListGroup>
            )}
            {settings.maxFilesPerPage != null && (
              <DescriptionListGroup>
                <DescriptionListTerm>Max Files Per Page</DescriptionListTerm>
                <DescriptionListDescription>{settings.maxFilesPerPage}</DescriptionListDescription>
              </DescriptionListGroup>
            )}
          </>
        )}
      </DescriptionList>
    </StackItem>
    {isCreating && (
      <StackItem>
        <Spinner aria-label={isEditMode ? 'Saving the configuration' : 'Creating Brewet resources'} size="lg" />
        <Content component="p">{isEditMode ? 'Saving the configuration...' : 'Creating Brewet resources...'}</Content>
      </StackItem>
    )}
    {createError && (
      <StackItem>
        <Alert variant="danger" isInline title={isEditMode ? 'Saving failed' : 'Creation failed'}>
          {createError}
        </Alert>
      </StackItem>
    )}
  </Stack>
  );
};
