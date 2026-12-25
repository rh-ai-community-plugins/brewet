import React, { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import { isActive, useUploadQueue } from './uploadQueue';
import type { NewUpload, UploadItem, UploadStatus } from './uploadQueue';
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

interface UploadRowProps {
  item: UploadItem;
  name: string;
  onRemove: (id: number) => void;
}

const UploadRow = memo(({ item, name, onRemove }: UploadRowProps) => (
  <MultipleFileUploadStatusItem
    file={item.file}
    fileName={name}
    onClearClick={() => onRemove(item.id)}
    buttonAriaLabel={
      item.status === 'uploading' ? `Cancel ${name}` : `Remove ${name} from list`
    }
    customFileHandler={ignoreFile}
    progressValue={item.status === 'done' || item.status === 'error' ? 100 : 0}
    progressVariant={PROGRESS_VARIANTS[item.status]}
    progressHelperText={item.message}
    progressAriaLiveMessage={announceNothing}
  />
));
UploadRow.displayName = 'UploadRow';

/**
 * Keeps the focus in the window when the focused element goes away with its row or button: it
 * moves to the row that is now in the same place, or else to the fallback.
 */
function useKeptFocus(fallbackRef: React.RefObject<HTMLElement>) {
  const focusedRef = useRef<{ element: HTMLElement; rowIndex: number } | null>(null);
  const listRef = useRef<HTMLElement | null>(null);

  const remember = (element: HTMLElement) => {
    const row = element.closest('li');
    listRef.current = element.closest('ul');
    focusedRef.current = { element, rowIndex: row?.parentElement ? [...row.parentElement.children].indexOf(row) : -1 };
  };

  // After every render: any of them can remove the element
  useLayoutEffect(() => {
    const focused = focusedRef.current;
    if (!focused) return;
    if (focused.element.isConnected) {
      if (document.activeElement === focused.element) remember(focused.element);
      return;
    }
    focusedRef.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const rows = listRef.current?.isConnected && focused.rowIndex >= 0 ? listRef.current.children : [];
    const row = rows[Math.min(focused.rowIndex, rows.length - 1)];
    (row?.querySelector<HTMLElement>('button') ?? fallbackRef.current)?.focus();
  });

  return {
    onFocus: (event: React.FocusEvent<HTMLElement>) => remember(event.target),
    onBlur: () => {
      focusedRef.current = null;
    },
  };
}

interface UploadModalProps {
  isOpen: boolean;
  namespace: string;
  /** Without one, there is nowhere to upload to, but uploads from before are still shown. */
  location: StorageLocation | null;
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
  const { items, isWaiting, add, cancelAll, remove, clear } = useUploadQueue(onComplete);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusHandlers = useKeptFocus(titleRef);
  const [rowLimit, setRowLimit] = useState(ROWS_STEP);

  const handleFileDrop = useCallback(
    (_event: unknown, droppedFiles: File[]) => {
      if (!location) return;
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

  /** With the folder, if the file goes to another one than files that are added now. */
  const getName = ({ target, relativePath }: UploadItem): string => {
    if (target.namespace !== namespace) return `${target.namespace}: ${target.location.name}/${target.path}`;
    const isHere = target.location.id === location?.id && target.path === `${currentPath}${relativePath}`;
    return isHere ? relativePath : `${target.location.name}/${target.path}`;
  };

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
    clear();
    onClose();
    onComplete();
  }, [isUploading, clear, onClose, onComplete]);

  return (
    // Events come up from the window, although it is drawn elsewhere
    <div {...focusHandlers}>
      <Modal
        isOpen={isOpen}
        onClose={handleModalClose}
        aria-label="Upload files"
        variant="medium"
      >
        <ModalHeader>
          <h1 ref={titleRef} tabIndex={-1} className="pf-v6-c-modal-box__title">
            Upload files
          </h1>
        </ModalHeader>
        <ModalBody>
          <div role="status" className="pf-v6-screen-reader">
            {announcement}
          </div>
          <MultipleFileUpload
            onFileDrop={handleFileDrop}
            isHorizontal={false}
            dropzoneProps={{ noClick: false, disabled: !location }}
          >
            {location && (
              <MultipleFileUploadMain
                titleIcon={<UploadIcon />}
                titleText="Drag and drop files or folders here, or click to browse."
              />
            )}
            {items.length > 0 && (
              <MultipleFileUploadStatus
                statusToggleText={summary}
                statusToggleIcon={
                  isUploading ? 'inProgress' : counts.done === items.length ? 'success' : 'danger'
                }
                aria-label="Upload status"
              >
                {rows.map((item) => (
                  <UploadRow key={item.id} item={item} name={getName(item)} onRemove={remove} />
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
              isAriaDisabled={counts.cancelling > 0 && counts.pending === 0}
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
    </div>
  );
};

export default UploadModal;
