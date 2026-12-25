import React from 'react';
import {
  Alert,
  HelperText,
  HelperTextItem,
  Spinner,
  Content,
  Stack,
  StackItem,
  TextInput,
} from '@patternfly/react-core';
import { Table, Thead, Tr, Th, Tbody, Td } from '@patternfly/react-table';
import { PersistentVolumeClaim, PvcMount } from '~/app/types/k8s';
import { defaultMountPath } from '~/app/utils/k8sResources';

interface PvcSelectionStepProps {
  pvcs: PersistentVolumeClaim[];
  loading: boolean;
  error: string | null;
  selectedMounts: PvcMount[];
  onMountsChange: (mounts: PvcMount[]) => void;
  /** By name of the PVC */
  pathErrors: Record<string, string>;
}

export const PvcSelectionStep: React.FC<PvcSelectionStepProps> = ({
  pvcs,
  loading,
  error,
  selectedMounts,
  onMountsChange,
  pathErrors,
}) => {
  if (loading) {
    return <Spinner aria-label="Loading PVCs" />;
  }

  if (error) {
    return <Alert variant="danger" isInline title="Failed to load PVCs">{error}</Alert>;
  }

  const isSelected = (pvc: PersistentVolumeClaim) =>
    selectedMounts.some((m) => m.pvc.metadata.name === pvc.metadata.name);

  // More than one only if the Deployment was edited by hand
  const getMountPaths = (pvc: PersistentVolumeClaim) =>
    selectedMounts.filter((m) => m.pvc.metadata.name === pvc.metadata.name).map((m) => m.mountPath);

  const togglePvc = (pvc: PersistentVolumeClaim) => {
    if (isSelected(pvc)) {
      onMountsChange(selectedMounts.filter((m) => m.pvc.metadata.name !== pvc.metadata.name));
    } else {
      onMountsChange([...selectedMounts, { pvc, mountPath: defaultMountPath(pvc.metadata.name) }]);
    }
  };

  const updateMountPath = (pvcName: string, mountPath: string) => {
    const first = selectedMounts.findIndex((m) => m.pvc.metadata.name === pvcName);
    onMountsChange(selectedMounts.map((m, i) => (i === first ? { ...m, mountPath } : m)));
  };

  return (
    <Stack hasGutter>
      <StackItem>
        <Content component="p">
          Select PVCs to mount in Brewet. Each PVC will be
          accessible for file browsing.
        </Content>
      </StackItem>
      <StackItem>
        {pvcs.length === 0 ? (
          <Alert variant="info" isInline title="No PVCs found">
            No PersistentVolumeClaims were found in this project. You can still set up
            Brewet with S3 storage only.
          </Alert>
        ) : (
          <Table aria-label="PVC selection" variant="compact">
            <Thead>
              <Tr>
                <Th screenReaderText="Select" />
                <Th>Name</Th>
                <Th>Capacity</Th>
                <Th>Status</Th>
                <Th>Mount Path</Th>
              </Tr>
            </Thead>
            <Tbody>
              {pvcs.map((pvc, index) => {
                const selected = isSelected(pvc);
                const [mountPath, ...otherPaths] = getMountPaths(pvc);
                const pathError = pathErrors[pvc.metadata.name];
                return (
                  <Tr key={pvc.metadata.name}>
                    <Td
                      select={{
                        rowIndex: index,
                        onSelect: () => togglePvc(pvc),
                        isSelected: selected,
                      }}
                    />
                    <Td dataLabel="Name">{pvc.metadata.name}</Td>
                    <Td dataLabel="Capacity">
                      {pvc.status?.capacity?.storage ?? pvc.spec?.resources?.requests?.storage ?? '-'}
                    </Td>
                    <Td dataLabel="Status">{pvc.status?.phase ?? '-'}</Td>
                    <Td dataLabel="Mount Path">
                      {selected ? (
                        <>
                          <TextInput
                            aria-label={`Mount path for ${pvc.metadata.name}`}
                            value={mountPath}
                            onChange={(_e, val) => updateMountPath(pvc.metadata.name, val)}
                            validated={pathError ? 'error' : 'default'}
                          />
                          {pathError && (
                            <HelperText>
                              <HelperTextItem variant="error">{pathError}</HelperTextItem>
                            </HelperText>
                          )}
                          {otherPaths.length > 0 && (
                            <HelperText>
                              <HelperTextItem>
                                Also mounted at {otherPaths.join(', ')}, which stays as it is. Deselecting the PVC removes all its paths.
                              </HelperTextItem>
                            </HelperText>
                          )}
                        </>
                      ) : (
                        '-'
                      )}
                    </Td>
                  </Tr>
                );
              })}
            </Tbody>
          </Table>
        )}
      </StackItem>
    </Stack>
  );
};
