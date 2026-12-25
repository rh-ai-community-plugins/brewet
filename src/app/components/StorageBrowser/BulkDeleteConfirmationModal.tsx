import React, { useState } from 'react';
import {
  Modal,
  ModalHeader,
  ModalBody,
  ModalFooter,
  Button,
  Form,
  FormGroup,
  TextInput,
  Alert,
  Content,
} from '@patternfly/react-core';

interface BulkDeleteConfirmationModalProps {
  selectedFiles: Set<string>;
  /** Whether one of the selected files is a symbolic link */
  linkSelected: boolean;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

const BulkDeleteConfirmationModal: React.FC<BulkDeleteConfirmationModalProps> = ({
  selectedFiles,
  linkSelected,
  onConfirm,
  onClose,
}) => {
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState('');

  // A folder is selected as "name/"
  const nothingLeft = selectedFiles.size === 0;
  const folderSelected = [...selectedFiles].some((key) => key.endsWith('/'));
  const confirmTarget = selectedFiles.size === 1 ? [...selectedFiles][0].replace(/\/$/, '') : 'confirm';

  const handleDelete = async () => {
    setIsDeleting(true);
    setDeleteError(null);
    try {
      await onConfirm();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Some deletions failed.');
      setIsDeleting(false);
    }
  };

  const title = selectedFiles.size === 1
    ? `Delete ${folderSelected ? 'Folder' : linkSelected ? 'Link' : 'File'}`
    : 'Delete Selected Items';

  return (
    <Modal
      isOpen
      onClose={onClose}
      aria-label="Bulk delete confirmation"
      variant="small"
    >
      <ModalHeader title={title} />
      <ModalBody>
        {folderSelected && (
          <Alert
            variant="warning"
            title="Recursive deletion"
            isInline
            isPlain
            className="pf-v6-u-mb-md"
          >
            {selectedFiles.size === 1
              ? 'All files and subfolders inside this folder will be permanently deleted.'
              : 'Selected folders and all their contents will be permanently deleted.'}
          </Alert>
        )}
        {linkSelected && (
          <Alert
            variant="info"
            title={selectedFiles.size === 1 ? 'This item is a link' : 'The selection contains links'}
            isInline
            isPlain
            className="pf-v6-u-mb-md"
          >
            {selectedFiles.size === 1
              ? 'Only the link will be deleted, not the file or folder it points to.'
              : 'Of a link, only the link itself will be deleted, not the file or folder it points to.'}
          </Alert>
        )}
        {!nothingLeft && (
          <>
            <Content className="pf-v6-u-mb-md">
              {selectedFiles.size === 1 ? (
                <>Are you sure you want to delete <strong>{confirmTarget}</strong>? This action cannot be undone.</>
              ) : (
                <>Are you sure you want to delete <strong>{selectedFiles.size}</strong> selected items? This action cannot be undone.</>
              )}
            </Content>
            <Form onSubmit={(e) => { e.preventDefault(); if (confirmText === confirmTarget) handleDelete(); }}>
              <FormGroup label={`Type "${confirmTarget}" to confirm`} isRequired fieldId="bulk-delete-confirm">
                <TextInput
                  id="bulk-delete-confirm"
                  value={confirmText}
                  onChange={(_event, value) => setConfirmText(value)}
                  isRequired
                />
              </FormGroup>
            </Form>
          </>
        )}
        {deleteError && (
          <Alert variant="danger" title="Some deletions failed" isInline className="pf-v6-u-mt-md">
            {deleteError}
          </Alert>
        )}
      </ModalBody>
      <ModalFooter>
        <Button
          variant="danger"
          onClick={handleDelete}
          isLoading={isDeleting}
          isDisabled={nothingLeft || isDeleting || confirmText !== confirmTarget}
        >
          Delete {selectedFiles.size} Item{selectedFiles.size !== 1 ? 's' : ''}
        </Button>
        <Button variant="link" onClick={onClose}>
          Cancel
        </Button>
      </ModalFooter>
    </Modal>
  );
};

export default BulkDeleteConfirmationModal;
