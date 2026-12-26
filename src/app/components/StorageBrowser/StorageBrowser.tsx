import React, { useState, useCallback, useMemo, useRef } from 'react';
import {
  Toolbar,
  ToolbarContent,
  ToolbarItem,
  Button,
  Bullseye,
  Spinner,
  Alert,
  AlertActionCloseButton,
  Content,
} from '@patternfly/react-core';
import {
  ArrowRightIcon,
  TrashIcon,
} from '@patternfly/react-icons';
import { useNavigate, useParams } from 'react-router-dom';
import { useBrewetContext } from '~/app/context/BrewetContext';
import { storageService } from '~/app/services/storageService';
import { useRetryFocus } from '~/app/hooks/useRetryFocus';
import { base64Encode, base64Decode } from '~/app/utils/encoding';
import DocumentRenderer from './DocumentRenderer';
import HuggingFaceImportModal from './HuggingFaceImportModal';
import TransferModal from './TransferModal';
import DeleteConfirmationModal from './DeleteConfirmationModal';
import CreateFolderModal from './CreateFolderModal';
import BulkDeleteConfirmationModal from './BulkDeleteConfirmationModal';
import UploadModal from './UploadModal';
import { uploadQueue } from './uploadQueue';
import FileTable from './FileTable';
import LocationToolbar from './LocationToolbar';
import StorageBrowserToolbar from './StorageBrowserToolbar';
import { useStorageLocations, LOCATION_STORAGE_KEY } from './useStorageLocations';
import { useFileList } from './useFileList';
import { fromSelectionKey, selectionKey } from './selectionKey';
import type { FileInfo } from '~/app/types/storage';
import './StorageBrowser.css';

/** Uploads go on when Back in the browser opens another folder or page. */
const hasUploads = (): boolean => uploadQueue.getSnapshot().items.length > 0;

const StorageBrowser: React.FC = () => {
  const { selectedProject } = useBrewetContext();
  const navigate = useNavigate();
  const { locationId, path: encodedPath } = useParams<{ locationId?: string; path?: string }>();

  const currentPath = useMemo(() => {
    if (!encodedPath) return '';
    try {
      return base64Decode(encodedPath);
    } catch {
      return '';
    }
  }, [encodedPath]);

  const {
    locations,
    s3Connected,
    locationsLoading,
    locationsError,
    refreshLocations,
  } = useStorageLocations({ selectedProject, locationId });

  const selectedLocation = useMemo(
    () => locations.find((l) => l.id === locationId) ?? null,
    [locations, locationId],
  );

  const {
    files,
    sortedFiles,
    filesLoading,
    filesError,
    searchText,
    setSearchText,
    searchMode,
    setSearchMode,
    hasMore,
    isLoadingMore,
    continuationToken,
    isTruncated,
    reloadFiles,
    loadMoreFiles,
    selectedFiles,
    setSelectedFiles,
    previewFile,
    setPreviewFile,
    downloadError,
    setDownloadError,
  } = useFileList({
    selectedProject,
    selectedLocation,
    currentPath,
    locationId,
    encodedPath,
  });

  // Modal open state
  const [deleteTarget, setDeleteTarget] = useState<FileInfo | null>(null);
  const [isCreateFolderOpen, setIsCreateFolderOpen] = useState(false);
  const [isBulkDeleteOpen, setIsBulkDeleteOpen] = useState(false);
  const [isUploadModalOpen, setIsUploadModalOpen] = useState(hasUploads);
  const [isHfImportOpen, setIsHfImportOpen] = useState(false);
  const [isTransferOpen, setIsTransferOpen] = useState(false);

  // Refs for focus management after modal close
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const bulkDeleteButtonRef = useRef<HTMLButtonElement>(null);
  const createFolderButtonRef = useRef<HTMLButtonElement>(null);
  const uploadButtonRef = useRef<HTMLButtonElement>(null);
  const fileListRef = useRef<HTMLDivElement>(null);

  const selectedFileInfos = useMemo(
    () => [...selectedFiles].map(fromSelectionKey),
    [selectedFiles],
  );

  // Back to the button that opened a modal, or to the list if a reload has removed the button
  const restoreFocus = useCallback((button: React.RefObject<HTMLButtonElement | null>) => {
    requestAnimationFrame(() => {
      (button.current?.isConnected ? button.current : fileListRef.current)?.focus();
    });
  }, []);

  // Navigation
  const navigateToLocation = useCallback(
    (locId: string) => {
      navigate(`/brewet/storage/browse/${encodeURIComponent(locId)}`);
      try { localStorage.setItem(LOCATION_STORAGE_KEY, JSON.stringify({ locationId: locId })); } catch { /* unavailable */ }
    },
    [navigate],
  );

  const navigateToPath = useCallback(
    (path: string) => {
      if (!locationId) return;
      if (!path) {
        navigate(`/brewet/storage/browse/${encodeURIComponent(locationId)}`);
      } else {
        navigate(
          `/brewet/storage/browse/${encodeURIComponent(locationId)}/${base64Encode(path)}`,
        );
      }
      try { localStorage.setItem(LOCATION_STORAGE_KEY, JSON.stringify({ locationId, path: path || undefined })); } catch { /* unavailable */ }
    },
    [navigate, locationId],
  );

  const handleFileClick = useCallback(
    (file: FileInfo) => {
      if (file.isDirectory) {
        const newPath = currentPath ? `${currentPath}${file.name}/` : `${file.name}/`;
        navigateToPath(newPath);
      }
    },
    [currentPath, navigateToPath],
  );

  const pathSegments = useMemo(() => {
    if (!currentPath) return [];
    return currentPath
      .split('/')
      .filter(Boolean)
      .map((segment, index, arr) => ({
        label: segment,
        path: arr.slice(0, index + 1).join('/') + '/',
      }));
  }, [currentPath]);

  // Download
  const handleDownload = useCallback(
    async (file: FileInfo) => {
      if (!selectedProject || !selectedLocation) return;
      setDownloadError(null);
      try {
        const filePath = currentPath ? `${currentPath}${file.name}` : file.name;
        const url = await storageService.downloadFile(selectedProject, selectedLocation, filePath);
        const a = document.createElement('a');
        a.href = url;
        a.download = file.name;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } catch (err) {
        setDownloadError(err instanceof Error ? err.message : 'Failed to download file.');
      }
    },
    [selectedProject, selectedLocation, currentPath, setDownloadError],
  );

  // Delete
  const handleDelete = useCallback(async () => {
    if (!selectedProject || !selectedLocation || !deleteTarget) return;

    try {
      await storageService.deleteFile(
        selectedProject,
        selectedLocation,
        `${currentPath}${selectionKey(deleteTarget)}`,
      );
    } catch (err) {
      // Part of a folder may be gone
      reloadFiles();
      throw err;
    }
    setDeleteTarget(null);
    setSelectedFiles((prev) => new Set([...prev].filter((key) => key !== selectionKey(deleteTarget))));
    reloadFiles();
    restoreFocus(deleteTriggerRef);
  }, [selectedProject, selectedLocation, deleteTarget, currentPath, setSelectedFiles, reloadFiles, restoreFocus]);

  // Bulk delete
  const handleBulkDelete = useCallback(async () => {
    if (!selectedProject || !selectedLocation || selectedFiles.size === 0) return;

    const errors: string[] = [];
    const failed = new Set<string>();
    for (const key of selectedFiles) {
      try {
        await storageService.deleteFile(selectedProject, selectedLocation, `${currentPath}${key}`);
      } catch (err) {
        // Not found: nothing left to select
        if ((err as { status?: number }).status !== 404) failed.add(key);
        errors.push(`${key}: ${err instanceof Error ? err.message : 'Failed'}`);
      }
    }

    if (errors.length > 0) {
      // The rest is gone, and part of a folder may be too
      setSelectedFiles(failed);
      reloadFiles();
      throw new Error(`Failed to delete ${errors.length} item(s): ${errors.join('; ')}`);
    }
    setIsBulkDeleteOpen(false);
    setSelectedFiles(new Set());
    restoreFocus(bulkDeleteButtonRef);
    reloadFiles();
  }, [selectedProject, selectedLocation, selectedFiles, currentPath, setSelectedFiles, reloadFiles, restoreFocus]);

  // Create folder
  const handleCreateFolder = useCallback(async (folderName: string) => {
    if (!selectedProject || !selectedLocation) return;

    const folderPath = currentPath
      ? `${currentPath}${folderName}/`
      : `${folderName}/`;
    await storageService.createFolder(selectedProject, selectedLocation, folderPath);
    setIsCreateFolderOpen(false);
    reloadFiles();
    requestAnimationFrame(() => createFolderButtonRef.current?.focus());
  }, [selectedProject, selectedLocation, currentPath, reloadFiles]);

  // Refresh
  const handleRefresh = useCallback(() => {
    reloadFiles();
    return refreshLocations();
  }, [refreshLocations, reloadFiles]);
  const { retryButtonRef, handleRetry } = useRetryFocus(handleRefresh, fileListRef);

  if (locationsLoading) {
    return (
      <Bullseye>
        <Spinner aria-label="Loading storage locations" />
      </Bullseye>
    );
  }

  const locationsAlert = locationsError && (
    <Alert
      variant="danger"
      title={
        locations.length === 0
          ? 'Could not load the storage locations'
          : 'Could not load all storage locations'
      }
      isInline
      actionLinks={
        <>
          {locations.length === 0 && s3Connected && (
            <Button variant="link" isInline onClick={() => navigate('/brewet/storage/manage')}>
              Go to Storage Management
            </Button>
          )}
          <Button ref={retryButtonRef} variant="link" isInline onClick={handleRetry}>
            Retry
          </Button>
        </>
      }
    >
      {locationsError}
    </Alert>
  );

  // Also without locations: uploads from before may be running
  const uploadModal = isUploadModalOpen && selectedProject && (
    <UploadModal
      isOpen={isUploadModalOpen}
      namespace={selectedProject}
      location={selectedLocation}
      currentPath={currentPath}
      onClose={() => setIsUploadModalOpen(false)}
      onComplete={reloadFiles}
    />
  );

  if (locations.length === 0 && locationsAlert) return <>{locationsAlert}{uploadModal}</>;

  if (locations.length === 0) {
    return (
      <>
        <Alert
          variant="info"
          title={s3Connected ? 'S3 connected — no buckets yet' : 'No storage locations found'}
          isInline
          actionLinks={
            <>
              {s3Connected && (
                <Button variant="link" isInline onClick={() => navigate('/brewet/storage/manage')}>
                  Go to Storage Management
                </Button>
              )}
              <Button ref={retryButtonRef} variant="link" isInline onClick={handleRetry}>
                Refresh
              </Button>
            </>
          }
        >
          {s3Connected
            ? 'Your S3 connection is active but no buckets exist yet. Create a bucket in Storage Management to get started.'
            : 'No S3 buckets or PVC locations are available. Check your Data Connection and PVC configuration.'}
        </Alert>
        {uploadModal}
      </>
    );
  }

  return (
    <>
      {locationsAlert}
      <LocationToolbar
        locations={locations}
        selectedLocation={selectedLocation}
        locationId={locationId}
        pathSegments={pathSegments}
        currentPath={currentPath}
        onSelectLocation={navigateToLocation}
        onNavigateToPath={navigateToPath}
      />

      {selectedLocation && (
        <StorageBrowserToolbar
          searchText={searchText}
          onSearchChange={setSearchText}
          searchMode={searchMode}
          onSearchModeChange={setSearchMode}
          onUploadClick={() => setIsUploadModalOpen(true)}
          onCreateFolderClick={() => setIsCreateFolderOpen(true)}
          onImportClick={() => setIsHfImportOpen(true)}
          onRefreshClick={handleRefresh}
          uploadButtonRef={uploadButtonRef}
          createFolderButtonRef={createFolderButtonRef}
        />
      )}

      {/* Bulk action toolbar */}
      {selectedFiles.size > 0 && (
        <Toolbar>
          <ToolbarContent>
            <ToolbarItem>
              <Content component="small">
                {selectedFiles.size} item{selectedFiles.size !== 1 ? 's' : ''} selected
              </Content>
            </ToolbarItem>
            <ToolbarItem>
              <Button
                variant="secondary"
                icon={<ArrowRightIcon />}
                onClick={() => setIsTransferOpen(true)}
              >
                Transfer to...
              </Button>
            </ToolbarItem>
            <ToolbarItem>
              <Button
                ref={bulkDeleteButtonRef}
                variant="secondary"
                isDanger
                icon={<TrashIcon />}
                onClick={() => setIsBulkDeleteOpen(true)}
              >
                Delete Selected
              </Button>
            </ToolbarItem>
            <ToolbarItem>
              <Button
                variant="link"
                onClick={() => setSelectedFiles(new Set())}
              >
                Clear Selection
              </Button>
            </ToolbarItem>
          </ToolbarContent>
        </Toolbar>
      )}

      {/* Download error */}
      {downloadError && (
        <Alert
          variant="danger"
          title="Download failed"
          isInline
          className="pf-v6-u-mt-md"
          actionClose={<AlertActionCloseButton onClose={() => setDownloadError(null)} />}
        >
          {downloadError}
        </Alert>
      )}

      {/* Contains search warning */}
      {searchText && searchMode === 'contains' && selectedLocation?.type === 's3' && (continuationToken || isTruncated) && (
        <Alert
          variant="info"
          title="Search covers loaded files only"
          isInline
          className="pf-v6-u-mt-md"
        >
          "Contains" search filters only the files loaded so far. There are more pages
          in this bucket that have not been searched. Load more files or switch to{' '}
          <strong>Prefix</strong> search for complete server-side results.
        </Alert>
      )}

      {/* File listing */}
      <div ref={fileListRef} tabIndex={-1} role="region" aria-label="Files">
        {!selectedLocation ? (
          <Content component="p" className="pf-v6-u-mt-md">
            Select a storage location to browse files.
          </Content>
        ) : filesLoading ? (
          <Bullseye className="pf-v6-u-mt-xl">
            <Spinner aria-label="Loading files" />
          </Bullseye>
        ) : filesError ? (
          <Alert variant="danger" title="Error loading files" isInline className="pf-v6-u-mt-md">
            {filesError}
          </Alert>
        ) : (
          <FileTable
            files={sortedFiles}
            selectedFiles={selectedFiles}
            onSelectFiles={setSelectedFiles}
            onFileClick={handleFileClick}
            onPreview={(file) => setPreviewFile(file)}
            onDownload={handleDownload}
            onDelete={(file, triggerElement) => {
              deleteTriggerRef.current = triggerElement;
              setDeleteTarget(file);
            }}
            hasMore={hasMore}
            isLoadingMore={isLoadingMore}
            onLoadMore={loadMoreFiles}
            searchText={searchText}
          />
        )}
      </div>

      {/* Delete confirmation modal */}
      {deleteTarget && (
        <DeleteConfirmationModal
          target={deleteTarget}
          onConfirm={handleDelete}
          onClose={() => {
            setDeleteTarget(null);
            restoreFocus(deleteTriggerRef);
          }}
        />
      )}

      {/* Create folder modal */}
      <CreateFolderModal
        isOpen={isCreateFolderOpen}
        storageType={selectedLocation?.type ?? 's3'}
        onConfirm={handleCreateFolder}
        onClose={() => {
          setIsCreateFolderOpen(false);
          requestAnimationFrame(() => createFolderButtonRef.current?.focus());
        }}
      />

      {/* Bulk delete confirmation modal */}
      {isBulkDeleteOpen && (
        <BulkDeleteConfirmationModal
          selectedFiles={selectedFiles}
          linkSelected={files.some((file) => file.isLink && selectedFiles.has(selectionKey(file)))}
          onConfirm={handleBulkDelete}
          onClose={() => {
            setIsBulkDeleteOpen(false);
            restoreFocus(bulkDeleteButtonRef);
          }}
        />
      )}

      {/* File preview */}
      {previewFile && selectedLocation && selectedProject && (
        <DocumentRenderer
          file={previewFile}
          namespace={selectedProject}
          location={selectedLocation}
          currentPath={currentPath}
          onClose={() => setPreviewFile(null)}
          onDownload={(file) => {
            setPreviewFile(null);
            handleDownload(file);
          }}
        />
      )}

      {uploadModal}

      {/* HuggingFace import modal */}
      {isHfImportOpen && selectedLocation && selectedProject && (
        <HuggingFaceImportModal
          namespace={selectedProject}
          location={selectedLocation}
          currentPath={currentPath}
          onClose={() => setIsHfImportOpen(false)}
          onComplete={() => {
            setIsHfImportOpen(false);
            reloadFiles();
          }}
        />
      )}

      {/* Transfer modal */}
      {isTransferOpen && selectedLocation && selectedProject && (
        <TransferModal
          namespace={selectedProject}
          sourceLocation={selectedLocation}
          currentPath={currentPath}
          selectedFiles={selectedFileInfos}
          locations={locations}
          onClose={() => setIsTransferOpen(false)}
          onComplete={() => {
            setIsTransferOpen(false);
            setSelectedFiles(new Set());
            reloadFiles();
          }}
        />
      )}
    </>
  );
};

export default StorageBrowser;
