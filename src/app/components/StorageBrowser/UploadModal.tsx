import React, { memo, useCallback, useMemo, useState } from 'react';
import {
  Button,
  Modal,
  ModalHeader,
  ModalBody,
  ModalFooter,
  MultipleFileUpload,
  MultipleFileUploadMain,
  MultipleFileUploadStatus,
  MultipleFileUploadStatusItem,
} from '@patternfly/react-core';
import { UploadIcon } from '@patternfly/react-icons';
import { isActive, useUploadQueue } from './useUploadQueue';
import type { NewUpload, UploadItem, UploadStatus } from './useUploadQueue';
import type { StorageLocation } from '~/app/types/storage';

/** Drawing thousands of rows takes seconds and would slow the uploads down. */
const ROWS_STEP = 100;

/** Order of the rows when not all are drawn. */
const ROW_ORDER: UploadStatus[][] = [
  ['uploading', 'cancelling'],
  ['error', 'unknown'],
  ['cancelled'],
  ['pending'],
  ['done'],
];

function selectRows(items: UploadItem[], limit: number): UploadItem[] {
  if (items.length <= limit) return items;
  const rows: UploadItem[] = [];
  for (const statuses of ROW_ORDER) {
    for (const item of items) {
      if (rows.length === limit) return rows;
      if (statuses.includes(item.status)) rows.push(item);
    }
  }
  return rows;
}

const PROGRESS_VARIANTS: Partial<Record<UploadStatus, 'success' | 'danger' | 'warning'>> = {
  done: 'success',
  error: 'danger',
  cancelled: 'warning',
  unknown: 'warning',
};

const ignoreFile = () => undefined;
// By default, each row announces its progress. With many files this never ends: see the summary.
const announceNothing = () => '';

const UploadRow = memo(({ item, onRemove }: { item: UploadItem; onRemove: (id: number) => void }) => (
  <MultipleFileUploadStatusItem
    file={item.file}
    fileName={item.relativePath}
    onClearClick={() => onRemove(item.id)}
    buttonAriaLabel={
      item.status === 'uploading' ? `Cancel ${item.relativePath}` : `Remove ${item.relativePath} from list`
    }
    customFileHandler={ignoreFile}
    progressValue={item.status === 'done' || item.status === 'error' ? 100 : 0}
    progressVariant={PROGRESS_VARIANTS[item.status]}
    progressHelperText={item.message}
    progressAriaLiveMessage={announceNothing}
  />
));
UploadRow.displayName = 'UploadRow';

interface UploadModalProps {
  isOpen: boolean;
  namespace: string;
  location: StorageLocation;
  currentPath: string;
  onClose: () => void;
  onComplete: () => void;
}

const UploadModal: React.FC<UploadModalProps> = ({
  isOpen,
  namespace,
  location,
  currentPath,
  onClose,
  onComplete,
}) => {
  const { items, isWaiting, add, cancelAll, remove } = useUploadQueue(onComplete);
  const [rowLimit, setRowLimit] = useState(ROWS_STEP);

  const handleFileDrop = useCallback(
    (_event: unknown, droppedFiles: File[]) => {
      const uploads: NewUpload[] = droppedFiles.map((file) => {
        const webkitPath = (file as { webkitRelativePath?: string }).webkitRelativePath;
        const directPath = (file as { path?: string }).path;
        let pathValue = webkitPath && webkitPath.trim() !== '' ? webkitPath
          : directPath && directPath.trim() !== '' ? directPath
          : file.name;
        if (pathValue.startsWith('./')) pathValue = pathValue.substring(2);
        if (pathValue.startsWith('/')) pathValue = pathValue.substring(1);
        if (!pathValue) pathValue = file.name;
        const target = { namespace, location, path: `${currentPath}${pathValue}` };
        return { file, relativePath: pathValue, target };
      });
      add(uploads);
    },
    [namespace, location, currentPath, add],
  );

  const counts = useMemo(() => {
    const result: Record<UploadStatus, number> = {
      pending: 0, uploading: 0, cancelling: 0, done: 0, error: 0, cancelled: 0, unknown: 0,
    };
    for (const { status } of items) result[status]++;
    return result;
  }, [items]);
  const isUploading = items.some(isActive);
  const wasCancelled = counts.cancelled + counts.unknown > 0;

  let summary = `${counts.done} of ${items.length} files uploaded`;
  if (isWaiting) summary += '. The server is busy: waiting to continue.';
  else if (wasCancelled) summary += ' (cancelled)';

  // Changes only when an upload starts, waits or ends, not with every file
  let announcement = '';
  if (isWaiting) announcement = 'The server is busy: waiting to continue the upload.';
  else if (counts.cancelling > 0) announcement = 'Cancelling the upload.';
  else if (isUploading) announcement = 'Uploading files.';
  else if (items.length > 0) {
    const notUploaded = [
      [counts.error, 'failed'],
      [counts.cancelled, 'cancelled'],
      [counts.unknown, 'cancelled but maybe stored'],
    ].filter(([count]) => count);
    announcement = [
      `Upload ended. ${counts.done} of ${items.length} files uploaded`,
      ...notUploaded.map(([count, label]) => `${count} ${label}`),
    ].join(', ');
  }

  const rows = useMemo(() => selectRows(items, rowLimit), [items, rowLimit]);
  const hiddenCount = items.length - rows.length;

  const handleModalClose = useCallback(() => {
    if (isUploading) return;
    onClose();
    onComplete();
  }, [isUploading, onClose, onComplete]);

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleModalClose}
      aria-label="Upload files"
      variant="medium"
    >
      <ModalHeader title="Upload files" />
      <ModalBody>
        <div role="status" className="pf-v6-screen-reader">
          {announcement}
        </div>
        <MultipleFileUpload
          onFileDrop={handleFileDrop}
          isHorizontal={false}
          dropzoneProps={{ noClick: false }}
        >
          <MultipleFileUploadMain
            titleIcon={<UploadIcon />}
            titleText="Drag and drop files or folders here, or click to browse."
          />
          {items.length > 0 && (
            <MultipleFileUploadStatus
              statusToggleText={summary}
              statusToggleIcon={
                isUploading ? 'inProgress' : counts.done === items.length ? 'success' : 'danger'
              }
              aria-label="Upload status"
            >
              {rows.map((item) => (
                <UploadRow key={item.id} item={item} onRemove={remove} />
              ))}
              {hiddenCount > 0 && (
                <li>
                  and {hiddenCount.toLocaleString('en-US')} more.
                  {counts.error > 0 && ` Failed: ${counts.error.toLocaleString('en-US')}, listed first.`}{' '}
                  <Button variant="link" isInline onClick={() => setRowLimit((limit) => limit + ROWS_STEP)}>
                    Show more
                  </Button>
                </li>
              )}
            </MultipleFileUploadStatus>
          )}
        </MultipleFileUpload>
      </ModalBody>
      <ModalFooter>
        {isUploading && (
          <Button
            variant="danger"
            onClick={cancelAll}
            isDisabled={counts.cancelling > 0 && counts.pending === 0}
          >
            Cancel Upload
          </Button>
        )}
        <Button
          variant="primary"
          onClick={handleModalClose}
          isDisabled={isUploading}
        >
          Close
        </Button>
      </ModalFooter>
    </Modal>
  );
};

export default UploadModal;
