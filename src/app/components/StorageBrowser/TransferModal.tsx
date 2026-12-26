import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  Modal,
  ModalHeader,
  ModalBody,
  ModalFooter,
  Button,
  FormGroup,
  MenuToggle,
  Select,
  SelectOption,
  SelectList,
  Alert,
  Progress,
  ProgressMeasureLocation,
  Content,
  Radio,
  Checkbox,
  Bullseye,
  Spinner,
  Label,
  List,
  ListItem,
  Breadcrumb,
  BreadcrumbItem,
} from '@patternfly/react-core';
import { CloudIcon, FolderIcon, FolderOpenIcon } from '@patternfly/react-icons';
import { storageService } from '~/app/services/storageService';
import { formatBytes } from '~/app/utils/format';
import { transferEmitter } from '~/app/utils/emitter';
import { buildTransferPath } from '~/app/utils/transferUtils';
import type {
  StorageLocation,
  FileInfo,
  TransferFileJob,
  TransferProgress,
  TransferRequest,
  ConflictCheckResult,
} from '~/app/types/storage';
import './TransferModal.css';

type ConflictResolution = 'overwrite' | 'skip' | 'rename';
type ModalStep = 'destination' | 'conflicts' | 'progress';

interface TransferModalProps {
  namespace: string;
  sourceLocation: StorageLocation;
  currentPath: string;
  selectedFiles: FileInfo[];
  locations: StorageLocation[];
  onClose: () => void;
  onComplete: () => void;
}

const MAX_LISTED_FILES = 100;

const MAX_MESSAGE_LENGTH = 2000;

const limitText = (text: string) =>
  text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}...` : text;

const fileCount = (n: number) => `${n} file${n !== 1 ? 's' : ''}`;

/** What a cancelled move did to its files */
const groupMovedFiles = (files: TransferFileJob[]) => ({
  moved: files.filter((f) => f.sourceRemoval === 'done'),
  unconfirmed: files.filter((f) => f.sourceRemoval && f.sourceRemoval !== 'done'),
  notMoved: files.filter((f) => !f.sourceRemoval),
});

const describeFile = (f: TransferFileJob) => {
  if (f.status !== 'failed' || !f.error) return f.destinationPath;
  // An older storage backend does not name the file in every message
  return f.error.includes(f.sourcePath) ? f.error : `"${f.sourcePath}": ${f.error}`;
};

const FileNames: React.FC<{ title: string; files: TransferFileJob[] }> = ({ title, files }) =>
  files.length > 0 ? (
    <>
      <Content component="h3" className="pf-v6-u-mt-md">
        {title}
      </Content>
      {/* Focusable, so that the keyboard can scroll it */}
      <div className="transfer-modal__conflict-list" role="region" aria-label={title} tabIndex={0}>
        <List>
          {files.slice(0, MAX_LISTED_FILES).map((f, i) => (
            <ListItem key={i}>{describeFile(f)}</ListItem>
          ))}
          {files.length > MAX_LISTED_FILES && <ListItem>and {files.length - MAX_LISTED_FILES} more</ListItem>}
        </List>
      </div>
    </>
  ) : null;

/**
 * Cleanup of the copies that a cancelled transfer leaves at the destination. 'unsupported': not
 * done, because the storage backend of the project is too old to spare the files that were moved,
 * and those that were there before.
 */
type CleanupState = 'running' | 'done' | 'incomplete' | 'unsupported';

const TransferModal: React.FC<TransferModalProps> = ({
  namespace,
  sourceLocation,
  currentPath,
  selectedFiles,
  locations,
  onClose,
  onComplete,
}) => {
  const [step, setStep] = useState<ModalStep>('destination');

  // Destination selection
  const [destLocationId, setDestLocationId] = useState<string | null>(null);
  const [destLocationSelectOpen, setDestLocationSelectOpen] = useState(false);
  const [deleteSource, setDeleteSource] = useState(true);
  const [destPath, setDestPath] = useState('');
  const [destFolders, setDestFolders] = useState<FileInfo[]>([]);
  const [destFoldersLoading, setDestFoldersLoading] = useState(false);
  const [destFoldersError, setDestFoldersError] = useState<string | null>(null);

  // Conflict detection
  const [conflictResolution, setConflictResolution] = useState<ConflictResolution>('overwrite');
  const [conflictResult, setConflictResult] = useState<ConflictCheckResult | null>(null);
  const [isCheckingConflicts, setIsCheckingConflicts] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);

  // Transfer progress
  const [progress, setProgress] = useState<TransferProgress | null>(null);
  const [transferError, setTransferError] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [cleanupState, setCleanupState] = useState<CleanupState>('running');
  const [isCancelling, setIsCancelling] = useState(false);
  const [isStartingTransfer, setIsStartingTransfer] = useState(false);
  const eventSourceRef = useRef<EventSource | null>(null);
  const mountedRef = useRef(true);
  const pollIntervalRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const destLocation = useMemo(
    () => locations.find((l) => l.id === destLocationId) ?? null,
    [locations, destLocationId],
  );

  const availableDestinations = useMemo(
    () => locations.filter((l) => l.status === 'available' && l.id !== sourceLocation.id),
    [locations, sourceLocation.id],
  );

  const items = useMemo(
    () =>
      selectedFiles.map((f) => ({
        path: f.name,
        type: (f.isDirectory ? 'directory' : 'file') as 'file' | 'directory',
      })),
    [selectedFiles],
  );

  const source = useMemo(
    () => buildTransferPath(sourceLocation, currentPath),
    [sourceLocation, currentPath],
  );

  const cleanupEventSource = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    if (pollIntervalRef.current) {
      clearTimeout(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
      abortControllerRef.current?.abort();
      cleanupEventSource();
    };
  }, [cleanupEventSource]);

  useEffect(() => {
    if (!destLocation) {
      setDestFolders([]);
      return;
    }
    let cancelled = false;
    setDestFoldersLoading(true);
    setDestFoldersError(null);
    storageService
      .listFiles(namespace, destLocation, destPath)
      .then((res) => {
        if (!cancelled) setDestFolders(res.files.filter((f) => f.isDirectory));
      })
      .catch((err) => {
        if (!cancelled) setDestFoldersError(err instanceof Error ? err.message : 'Failed to load folders.');
      })
      .finally(() => {
        if (!cancelled) setDestFoldersLoading(false);
      });
    return () => { cancelled = true; };
  }, [namespace, destLocation, destPath]);

  const buildRequest = useCallback(
    (resolution?: ConflictResolution): TransferRequest | null => {
      if (!destLocation) return null;
      return {
        source,
        destination: buildTransferPath(destLocation, destPath),
        items,
        conflictResolution: resolution,
        deleteSource,
      };
    },
    [source, destLocation, destPath, items, deleteSource],
  );

  const cleanUpCancelled = useCallback(
    async (cancelled: TransferProgress) => {
      const { jobId: id } = cancelled;
      const update = (state: CleanupState) => mountedRef.current && setCleanupState(state);

      if (!cancelled.cleanupKeepsMovedFiles) {
        update('unsupported');
      } else {
        update('running');
        try {
          const result = await storageService.cleanupTransfer(namespace, id);
          update((result.remaining ?? result.errors) > 0 ? 'incomplete' : 'done');
        } catch {
          update('incomplete');
        }
        // The last files may still have been on their way when the job was cancelled: ask how that ended
        try {
          const final = await storageService.getTransferProgress(namespace, id);
          if (mountedRef.current) setProgress(final);
        } catch {
          // Files that were being moved then stay listed as not confirmed
        }
      }
      transferEmitter.emit('transfer:cancelled', { jobId: id });
    },
    [namespace],
  );

  const startTransfer = useCallback(
    async (resolution: ConflictResolution) => {
      const request = buildRequest(resolution);
      if (!request || !destLocation) return;

      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      setIsStartingTransfer(true);
      setTransferError(null);
      try {
        const result = await storageService.initiateTransfer(namespace, request, controller.signal);
        if (!mountedRef.current) return;

        setJobId(result.jobId);
        const destination = request.destination;
        transferEmitter.emit('transfer:started', { jobId: result.jobId, destination });

        const sseUrl = storageService.getTransferSseUrl(namespace, result.sseUrl);
        const es = new EventSource(sseUrl);
        eventSourceRef.current = es;

        es.addEventListener('progress', (event) => {
          try {
            const data = JSON.parse(event.data) as TransferProgress;
            if (!mountedRef.current) {
              es.close();
              return;
            }
            setProgress(data);

            if (data.status === 'completed' || data.status === 'failed' || data.status === 'cancelled') {
              es.close();
              eventSourceRef.current = null;

              if (data.status === 'completed') {
                transferEmitter.emit('transfer:completed', { jobId: result.jobId, destination });
                onComplete();
              } else if (data.status === 'cancelled') {
                cleanUpCancelled(data);
              } else {
                transferEmitter.emit('transfer:failed', { jobId: result.jobId });
              }
            }
          } catch {
            // ignore parse errors from keep-alive comments
          }
        });

        es.onerror = () => {
          es.close();
          eventSourceRef.current = null;
          if (!mountedRef.current) return;
          setTransferError('Progress connection lost. The transfer continues in the background.');

          const schedulePoll = () => {
            const doPoll = async () => {
              try {
                const status = await storageService.getTransferProgress(namespace, result.jobId);
                if (!mountedRef.current) return;
                setProgress(status);
                if (status.status === 'completed' || status.status === 'failed' || status.status === 'cancelled') {
                  pollIntervalRef.current = null;
                  setTransferError(null);
                  if (status.status === 'completed') {
                    transferEmitter.emit('transfer:completed', { jobId: result.jobId, destination });
                    onComplete();
                  } else if (status.status === 'cancelled') {
                    cleanUpCancelled(status);
                  } else {
                    transferEmitter.emit('transfer:failed', { jobId: result.jobId });
                  }
                } else {
                  schedulePoll();
                }
              } catch {
                if (mountedRef.current) {
                  schedulePoll();
                }
              }
            };
            pollIntervalRef.current = setTimeout(doPoll, 3000);
          };
          schedulePoll();
        };
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!mountedRef.current) return;
        setTransferError(err instanceof Error ? err.message : 'Failed to start transfer.');
      } finally {
        if (mountedRef.current) setIsStartingTransfer(false);
      }
    },
    [namespace, buildRequest, destLocation, onComplete, cleanUpCancelled],
  );

  const handleCheckConflicts = useCallback(async () => {
    const request = buildRequest();
    if (!request) return;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setIsCheckingConflicts(true);
    setConflictError(null);
    try {
      const result = await storageService.checkConflicts(namespace, request, controller.signal);
      if (!mountedRef.current) return;
      setConflictResult(result);
      if (result.conflicts.length > 0 || result.unchecked?.length) {
        setStep('conflicts');
      } else {
        setStep('progress');
        // Nobody has agreed to replace a file that appears from now on
        startTransfer('skip');
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      if (!mountedRef.current) return;
      setConflictError(err instanceof Error ? err.message : 'Failed to check conflicts.');
    } finally {
      if (mountedRef.current) setIsCheckingConflicts(false);
    }
  }, [namespace, buildRequest, startTransfer]);

  const handleCancel = useCallback(async () => {
    if (!jobId) return;
    setIsCancelling(true);
    try {
      await storageService.cancelTransfer(namespace, jobId);
    } catch {
      // SSE will report final status
    } finally {
      if (mountedRef.current) setIsCancelling(false);
    }
  }, [namespace, jobId]);

  const isFinished =
    progress?.status === 'completed' ||
    progress?.status === 'failed' ||
    progress?.status === 'cancelled';

  const progressPercent = useMemo(() => {
    if (!progress) return undefined;
    if (progress.totalBytes > 0) {
      return Math.round((progress.loadedBytes / progress.totalBytes) * 100);
    }
    if (progress.totalFiles > 0) {
      return Math.round((progress.completedFiles / progress.totalFiles) * 100);
    }
    return undefined;
  }, [progress]);

  const renderDestinationStep = () => (
    <>
      <ModalBody>
        <Content component="p" className="pf-v6-u-mb-md">
          Transfer <strong>{selectedFiles.length}</strong> item
          {selectedFiles.length !== 1 ? 's' : ''} from{' '}
          <strong>
            {sourceLocation.type === 's3' ? <CloudIcon className="pf-v6-u-mr-xs" /> : <FolderIcon className="pf-v6-u-mr-xs" />}
            {sourceLocation.name}
          </strong>
          {currentPath ? ` / ${currentPath.replace(/\/$/, '')}` : ''}
        </Content>

        <FormGroup label="Destination" isRequired fieldId="transfer-dest">
          <Select
            isOpen={destLocationSelectOpen}
            onOpenChange={setDestLocationSelectOpen}
            onSelect={(_e, value) => {
              if (typeof value === 'string') {
                setDestLocationId(value);
                setDestPath('');
                setDestLocationSelectOpen(false);
              }
            }}
            selected={destLocationId}
            toggle={(toggleRef) => (
              <MenuToggle
                ref={toggleRef}
                onClick={() => setDestLocationSelectOpen((prev) => !prev)}
                isExpanded={destLocationSelectOpen}
                className="transfer-modal__dest-toggle"
                id="transfer-dest"
              >
                {destLocation ? (
                  <>
                    {destLocation.type === 's3' ? (
                      <CloudIcon className="pf-v6-u-mr-sm" />
                    ) : (
                      <FolderIcon className="pf-v6-u-mr-sm" />
                    )}
                    {destLocation.name}
                  </>
                ) : (
                  'Select destination...'
                )}
              </MenuToggle>
            )}
          >
            <SelectList>
              {availableDestinations.map((loc) => (
                <SelectOption key={loc.id} value={loc.id}>
                  {loc.type === 's3' ? (
                    <CloudIcon className="pf-v6-u-mr-sm" />
                  ) : (
                    <FolderIcon className="pf-v6-u-mr-sm" />
                  )}
                  {loc.name}
                  {loc.type === 's3' && <Label className="pf-v6-u-ml-sm" isCompact>S3</Label>}
                  {loc.type === 'pvc' && <Label className="pf-v6-u-ml-sm" isCompact>PVC</Label>}
                </SelectOption>
              ))}
            </SelectList>
          </Select>
        </FormGroup>

        {destLocation && (
          <FormGroup label="Destination folder" fieldId="transfer-dest-folder" className="pf-v6-u-mt-md">
            <Breadcrumb className="pf-v6-u-mb-sm">
              <BreadcrumbItem
                component="button"
                onClick={() => setDestPath('')}
                className={!destPath ? 'pf-m-current' : undefined}
              >
                {destLocation.name}
              </BreadcrumbItem>
              {destPath.replace(/\/$/, '').split('/').filter(Boolean).map((segment, i, arr) => {
                const segmentPath = arr.slice(0, i + 1).join('/') + '/';
                const isCurrent = i === arr.length - 1;
                return (
                  <BreadcrumbItem
                    key={segmentPath}
                    component="button"
                    onClick={() => setDestPath(segmentPath)}
                    className={isCurrent ? 'pf-m-current' : undefined}
                  >
                    {segment}
                  </BreadcrumbItem>
                );
              })}
            </Breadcrumb>

            {destFoldersLoading && (
              <Bullseye className="pf-v6-u-py-sm">
                <Spinner size="md" aria-label="Loading folders" />
              </Bullseye>
            )}

            {destFoldersError && (
              <Alert variant="danger" title={destFoldersError} isInline isPlain />
            )}

            {!destFoldersLoading && !destFoldersError && (
              <div className="transfer-modal__folder-list">
                {destFolders.length === 0 ? (
                  <Content component="small" className="pf-v6-u-color-200">
                    No subfolders. Files will be transferred here.
                  </Content>
                ) : (
                  <List isPlain>
                    {destFolders.map((folder) => (
                      <ListItem key={folder.name}>
                        <Button
                          variant="link"
                          isInline
                          onClick={() => setDestPath(destPath + folder.name + '/')}
                          icon={<FolderOpenIcon className="pf-v6-u-mr-xs" />}
                        >
                          {folder.name.replace(/\/$/, '')}
                        </Button>
                      </ListItem>
                    ))}
                  </List>
                )}
              </div>
            )}
          </FormGroup>
        )}

        <Checkbox
          id="transfer-delete-source"
          label="Remove source files after transfer (move)"
          isChecked={deleteSource}
          onChange={(_event, checked) => setDeleteSource(checked)}
          className="pf-v6-u-mt-md"
        />

        {conflictError && (
          <Alert variant="danger" title="Conflict check failed" isInline className="pf-v6-u-mt-md">
            {conflictError}
          </Alert>
        )}
      </ModalBody>
      <ModalFooter>
        <Button
          variant="primary"
          onClick={handleCheckConflicts}
          isLoading={isCheckingConflicts}
          isDisabled={!destLocation || isCheckingConflicts}
        >
          {isCheckingConflicts ? 'Checking...' : 'Next'}
        </Button>
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </>
  );

  const renderConflictsStep = () => (
    <>
      <ModalBody>
        {conflictResult && (
          <>
            {conflictResult.conflicts.length > 0 && (
              <>
                <Alert
                  variant="warning"
                  title={`${conflictResult.conflicts.length} file${conflictResult.conflicts.length !== 1 ? 's' : ''} already exist at the destination`}
                  isInline
                  className="pf-v6-u-mb-md"
                />

                <List isPlain className="pf-v6-u-mb-md transfer-modal__conflict-list">
                  {conflictResult.conflicts.map((c) => (
                    <ListItem key={c.path}>
                      {c.path}{' '}
                      <Content component="small">
                        (source: {c.sourceSize === null ? 'unknown size' : formatBytes(c.sourceSize)}, dest: {formatBytes(c.destinationSize)})
                      </Content>
                    </ListItem>
                  ))}
                </List>
              </>
            )}

            {!!conflictResult.unchecked?.length && (
              <Alert
                variant="warning"
                title={`Brewet could not check whether ${fileCount(conflictResult.unchecked.length)} already exist${conflictResult.unchecked.length === 1 ? 's' : ''} at the destination`}
                isInline
                className="pf-v6-u-mb-md"
              >
                <p>
                  With &quot;Skip&quot; or &quot;Rename&quot;, such a file is not transferred if it still cannot be
                  checked then. With &quot;Overwrite&quot;, an existing file may be replaced.
                </p>
                <List className="transfer-modal__conflict-list">
                  {conflictResult.unchecked.slice(0, MAX_LISTED_FILES).map((name) => (
                    <ListItem key={name}>{name}</ListItem>
                  ))}
                  {conflictResult.unchecked.length > MAX_LISTED_FILES && (
                    <ListItem>and {conflictResult.unchecked.length - MAX_LISTED_FILES} more</ListItem>
                  )}
                </List>
              </Alert>
            )}

            {conflictResult.warning && (
              <Alert variant="info" title={conflictResult.warning} isInline className="pf-v6-u-mb-md" />
            )}

            <FormGroup label="How should conflicts be resolved?" fieldId="conflict-resolution">
              <Radio
                id="conflict-overwrite"
                name="conflict-resolution"
                label="Overwrite existing files"
                description="A replaced file cannot be restored, even if you cancel the transfer."
                isChecked={conflictResolution === 'overwrite'}
                onChange={() => setConflictResolution('overwrite')}
              />
              <Radio
                id="conflict-skip"
                name="conflict-resolution"
                label="Skip conflicting files"
                isChecked={conflictResolution === 'skip'}
                onChange={() => setConflictResolution('skip')}
                className="pf-v6-u-mt-sm"
              />
              <Radio
                id="conflict-rename"
                name="conflict-resolution"
                label="Rename with suffix (e.g. file_1.txt)"
                isChecked={conflictResolution === 'rename'}
                onChange={() => setConflictResolution('rename')}
                className="pf-v6-u-mt-sm"
              />
            </FormGroup>
          </>
        )}
      </ModalBody>
      <ModalFooter>
        <Button
          variant="primary"
          onClick={() => {
            setStep('progress');
            startTransfer(conflictResolution);
          }}
          isLoading={isStartingTransfer}
          isDisabled={isStartingTransfer}
        >
          Start Transfer
        </Button>
        <Button variant="link" onClick={() => setStep('destination')}>
          Back
        </Button>
      </ModalFooter>
    </>
  );

  const skippedFiles = useMemo(
    () => (progress?.files ?? []).filter((f) => f.result === 'skipped' && f.status === 'completed'),
    [progress],
  );

  const cancelledFiles = useMemo(() => groupMovedFiles(progress?.files ?? []), [progress]);

  const renderCancelled = ({ completedFiles, totalFiles, files }: TransferProgress) => {
    if (cleanupState === 'unsupported') {
      return (
        <>
          <p>
            {deleteSource
              ? 'Brewet cannot tell which files were moved, because this project runs an older storage backend. Files may be at the source, at the destination, or both: check both locations.'
              : 'Brewet cannot tell which copies can be removed, because this project runs an older storage backend. Copies may still be at the destination.'}{' '}
            Nothing was removed from the destination.
          </p>
          <p>
            To update the storage backend, click &quot;Edit Brewet configuration&quot; (the pencil icon in the
            toolbar), check the configuration and save it.
          </p>
        </>
      );
    }

    const { moved, unconfirmed, notMoved } = cancelledFiles;
    const replaced = files.filter((f) => f.result === 'replaced').length;
    return (
      <>
        {deleteSource ? (
          <>
            <p>
              {fileCount(moved.length)} moved to the destination, {fileCount(notMoved.length)} not moved and not
              removed from the source by this transfer.
            </p>
            {unconfirmed.length > 0 && (
              <p>
                {fileCount(unconfirmed.length)} copied to the destination, but it is not confirmed whether the source
                was removed.
              </p>
            )}
          </>
        ) : (
          <p>
            {completedFiles} of {totalFiles} files had been copied before the cancellation.
          </p>
        )}
        {cleanupState === 'running' && <p>Removing copies that are no longer needed from the destination...</p>}
        {cleanupState === 'done' && !deleteSource && <p>The copies were removed from the destination.</p>}
        {cleanupState === 'incomplete' && (
          <p>Some copies could not be removed and may still be at the destination.</p>
        )}
        {cleanupState !== 'running' && replaced > 0 && (
          <p>
            {fileCount(replaced)} had already replaced an existing file and {replaced === 1 ? 'was' : 'were'} not
            removed. The earlier version cannot be restored.
          </p>
        )}
      </>
    );
  };

  const renderProgressStep = () => (
    <>
      <ModalBody>
        {!progress && !transferError && (
          <Bullseye>
            <Spinner aria-label="Starting transfer" />
          </Bullseye>
        )}

        {progress && (
          <div aria-live="polite">
            <Content component="p" className="pf-v6-u-mb-md">
              Transferring files to{' '}
              <strong>{destLocation?.name}</strong>
            </Content>

            {progressPercent != null && (
              <Progress
                value={progressPercent}
                title="Transfer progress"
                measureLocation={ProgressMeasureLocation.top}
                label={`${progress.completedFiles} / ${progress.totalFiles} files (${formatBytes(progress.loadedBytes)} / ${formatBytes(progress.totalBytes)})`}
                variant={
                  progress.status === 'failed'
                    ? 'danger'
                    : progress.status === 'completed'
                      ? 'success'
                      : progress.status === 'cancelled'
                        ? 'warning'
                        : undefined
                }
              />
            )}

            {progress.currentFile && !isFinished && (
              <Content component="small" className="pf-v6-u-mt-sm">
                Current: {progress.currentFile}
              </Content>
            )}

            {progress.failedFiles > 0 && (
              <Content component="small" className="pf-v6-u-mt-sm">
                {progress.failedFiles} file{progress.failedFiles !== 1 ? 's' : ''} failed
              </Content>
            )}

            {progress.status === 'completed' && (
              <Alert variant="success" title="Transfer completed" isInline className="pf-v6-u-mt-md">
                {fileCount(progress.completedFiles - skippedFiles.length)} transferred successfully (
                {formatBytes(progress.loadedBytes)}).
                {skippedFiles.length > 0 &&
                  ` ${fileCount(skippedFiles.length)} skipped, because the name was already taken.`}
              </Alert>
            )}

            {progress.status === 'failed' && (
              <Alert
                variant="danger"
                title={progress.completedFiles > 0 ? 'Some files were not transferred' : 'Transfer failed'}
                isInline
                className="pf-v6-u-mt-md"
              >
                {progress.completedFiles > 0 && (
                  <p>
                    {progress.completedFiles} of {progress.totalFiles} files completed, {progress.failedFiles} failed.
                  </p>
                )}
                {/* An older storage backend does not limit the length */}
                <p>{limitText(progress.error ?? 'The transfer encountered an error.')}</p>
              </Alert>
            )}

            {progress.status === 'cancelled' && (
              <Alert variant="warning" title="Transfer cancelled" isInline className="pf-v6-u-mt-md">
                {renderCancelled(progress)}
              </Alert>
            )}
          </div>
        )}

        {/* Outside the live region, which would read out every name */}
        {progress?.status === 'failed' && progress.failedFiles > 1 && (
          <FileNames title="Failed" files={progress.files.filter((f) => f.status === 'failed')} />
        )}
        {(progress?.status === 'failed' || progress?.status === 'completed') && (
          <FileNames title="Skipped, because the name was already taken" files={skippedFiles} />
        )}
        {progress?.status === 'cancelled' && deleteSource && cleanupState !== 'unsupported' && (
          <>
            <FileNames title="Moved" files={cancelledFiles.moved} />
            <FileNames title="Check in both locations" files={cancelledFiles.unconfirmed} />
            <FileNames title="Not moved" files={cancelledFiles.notMoved} />
          </>
        )}

        {transferError && (
          <Alert variant="danger" title="Transfer error" isInline className="pf-v6-u-mt-md">
            {transferError}
          </Alert>
        )}
      </ModalBody>
      <ModalFooter>
        {!isFinished && !!jobId && (
          <Button
            variant="danger"
            onClick={handleCancel}
            isLoading={isCancelling}
            isDisabled={isCancelling || !jobId}
          >
            Cancel Transfer
          </Button>
        )}
        <Button
          variant={isFinished || transferError ? 'primary' : 'link'}
          onClick={() => {
            cleanupEventSource();
            onClose();
          }}
        >
          {isFinished || transferError ? 'Close' : 'Close (Transfer continues in background)'}
        </Button>
      </ModalFooter>
    </>
  );

  const titles: Record<ModalStep, string> = {
    destination: 'Transfer Files',
    conflicts: 'Resolve Conflicts',
    progress: 'Transfer Progress',
  };

  return (
    <Modal
      isOpen
      onClose={() => {
        cleanupEventSource();
        onClose();
      }}
      aria-label="Transfer files"
      variant="medium"
    >
      <ModalHeader title={titles[step]} />
      {step === 'destination' && renderDestinationStep()}
      {step === 'conflicts' && renderConflictsStep()}
      {step === 'progress' && renderProgressStep()}
    </Modal>
  );
};

export default TransferModal;
