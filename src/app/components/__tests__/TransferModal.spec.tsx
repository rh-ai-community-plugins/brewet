import { render, screen, waitFor, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import TransferModal from '../StorageBrowser/TransferModal';
import { storageService } from '~/app/services/storageService';
import { transferEmitter } from '~/app/utils/emitter';
import type { StorageLocation, FileInfo, TransferProgress } from '~/app/types/storage';

jest.mock('~/app/services/storageService');
jest.mock('~/app/services/apiClient', () => ({
  apiClient: {
    getDownloadUrl: (ns: string, path: string) => `/brewet/api/${ns}${path}`,
  },
}));
jest.mock('~/app/utils/emitter', () => ({
  transferEmitter: { emit: jest.fn(), on: jest.fn(), off: jest.fn() },
}));

const mockService = storageService as jest.Mocked<typeof storageService>;

const s3Location: StorageLocation = { id: 'source-bucket', name: 'source-bucket', type: 's3', status: 'available' };
const destBucket: StorageLocation = { id: 'dest-bucket', name: 'dest-bucket', type: 's3', status: 'available' };
const destPvc: StorageLocation = { id: 'local-0', name: 'pvc-data', type: 'pvc', status: 'available' };
const unavailableLoc: StorageLocation = { id: 'broken', name: 'broken', type: 'pvc', status: 'unavailable' };

const selectedFiles: FileInfo[] = [
  { name: 'file1.txt', isDirectory: false, size: 1024 },
  { name: 'models/', isDirectory: true, size: 0 },
];

const locations: StorageLocation[] = [s3Location, destBucket, destPvc, unavailableLoc];

const defaultProps = {
  namespace: 'test-ns',
  sourceLocation: s3Location,
  currentPath: '',
  selectedFiles,
  locations,
  onClose: jest.fn(),
  onComplete: jest.fn(),
};

function setupEventSourceMock() {
  const mockES = {
    addEventListener: jest.fn(),
    onerror: null as ((ev: Event) => void) | null,
    close: jest.fn(),
  };
  const EventSourceSpy = jest.fn().mockImplementation(() => mockES);
  (globalThis as Record<string, unknown>).EventSource = EventSourceSpy;
  return mockES;
}

function cleanupEventSourceMock() {
  delete (globalThis as Record<string, unknown>).EventSource;
}

describe('TransferModal', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    mockService.listFiles.mockResolvedValue({ files: [] });
  });

  afterEach(() => {
    jest.useRealTimers();
    cleanupEventSourceMock();
  });

  describe('Destination step', () => {
    it('should render the modal with source info and destination selector', () => {
      render(<TransferModal {...defaultProps} />);
      expect(screen.getByText('Transfer Files')).toBeInTheDocument();
      expect(screen.getByText('2')).toBeInTheDocument();
      expect(screen.getByText('source-bucket')).toBeInTheDocument();
      expect(screen.getByText('Select destination...')).toBeInTheDocument();
    });

    it('should show source path when currentPath is set', () => {
      render(<TransferModal {...defaultProps} currentPath="data/models/" />);
      expect(screen.getByText(/data\/models/)).toBeInTheDocument();
    });

    it('should disable Next button when no destination selected', () => {
      render(<TransferModal {...defaultProps} />);
      expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    });

    it('should call onClose when Cancel is clicked', async () => {
      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(defaultProps.onClose).toHaveBeenCalled();
    });
  });

  describe('Conflict detection', () => {
    it('should skip conflicts step when no conflicts found and start transfer', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [],
        nonConflicting: ['file1.txt', 'models/'],
      });
      mockService.initiateTransfer.mockResolvedValue({
        jobId: 'job-1',
        sseUrl: '/api/transfer/progress/job-1',
        fileCount: 2,
        totalSize: 1024,
      });
      mockService.getTransferSseUrl.mockReturnValue('/brewet/api/test-ns/transfer/progress/job-1');
      const mockES = setupEventSourceMock();

      render(<TransferModal {...defaultProps} />);

      // Open the select and pick dest-bucket
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));

      // Click Next
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(mockService.checkConflicts).toHaveBeenCalledWith(
          'test-ns',
          expect.objectContaining({
            source: 's3:source-bucket',
            destination: 's3:dest-bucket',
            items: [
              { path: 'file1.txt', type: 'file' },
              { path: 'models/', type: 'directory' },
            ],
          }),
          expect.any(AbortSignal),
        );
      });

      // Should skip to progress (transfer started)
      await waitFor(() => {
        expect(mockService.initiateTransfer).toHaveBeenCalled();
      });

      // Simulate SSE progress listener registration
      expect(mockES.addEventListener).toHaveBeenCalledWith('progress', expect.any(Function));
    });

    it('should show conflicts step when conflicts are found', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [
          { path: 'file1.txt', sourceSize: 1024, destinationSize: 512 },
        ],
        nonConflicting: ['models/'],
      });

      render(<TransferModal {...defaultProps} />);

      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(screen.getByText('Resolve Conflicts')).toBeInTheDocument();
      });
      expect(screen.getByText(/1 file already exist/)).toBeInTheDocument();
      expect(screen.getByText('file1.txt')).toBeInTheDocument();
      expect(screen.getByLabelText('Overwrite existing files')).toBeChecked();
      expect(screen.getByLabelText('Skip conflicting files')).not.toBeChecked();
      expect(screen.getByLabelText(/Rename with suffix/)).not.toBeChecked();
    });

    it('should not show a size of zero for a source file that could not be read', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [{ path: 'file1.txt', sourceSize: null, destinationSize: 512 }],
        nonConflicting: [],
      });

      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      expect(await screen.findByText(/source: unknown size, dest: 512/)).toBeInTheDocument();
    });

    it('should say that the check failed for some files, instead of starting the transfer', async () => {
      mockService.initiateTransfer.mockClear();
      mockService.checkConflicts.mockResolvedValue({ conflicts: [], nonConflicting: [], unchecked: ['file1.txt'] });

      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      expect(
        await screen.findByText(/could not check whether 1 file already exists at the destination/),
      ).toBeInTheDocument();
      expect(screen.getByText('file1.txt')).toBeInTheDocument();
      expect(screen.queryByText(/already exist at/)).not.toBeInTheDocument();
      expect(screen.getByText(/replaced file cannot be restored/)).toBeInTheDocument();
      expect(mockService.initiateTransfer).not.toHaveBeenCalled();
    });

    it('should show warning from conflict check', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [{ path: 'big.bin', sourceSize: 999, destinationSize: 111 }],
        nonConflicting: [],
        warning: 'Transfer exceeds 10 GB',
      });

      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(screen.getByText('Transfer exceeds 10 GB')).toBeInTheDocument();
      });
    });

    it('should show error when conflict check fails', async () => {
      mockService.checkConflicts.mockRejectedValue(new Error('Service down'));

      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(screen.getByText('Service down')).toBeInTheDocument();
      });
    });
  });

  describe('Transfer progress', () => {
    it('should show progress from SSE events', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [],
        nonConflicting: ['file1.txt'],
      });
      mockService.initiateTransfer.mockResolvedValue({
        jobId: 'job-2',
        sseUrl: '/api/transfer/progress/job-2',
        fileCount: 2,
        totalSize: 2048,
      });
      mockService.getTransferSseUrl.mockReturnValue('/brewet/api/test-ns/transfer/progress/job-2');
      const mockES = setupEventSourceMock();

      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(mockES.addEventListener).toHaveBeenCalledWith('progress', expect.any(Function));
      });

      // Simulate SSE progress event
      const progressHandler = mockES.addEventListener.mock.calls.find(
        ([name]: [string]) => name === 'progress',
      )![1] as (event: { data: string }) => void;

      act(() => {
        progressHandler({
          data: JSON.stringify({
            jobId: 'job-2',
            status: 'active',
            type: 'cross-storage',
            totalFiles: 2,
            completedFiles: 1,
            failedFiles: 0,
            cancelledFiles: 0,
            totalBytes: 2048,
            loadedBytes: 1024,
            currentFile: 'file1.txt',
            files: [],
          }),
        });
      });

      await waitFor(() => {
        expect(screen.getByText(/1 \/ 2 files/)).toBeInTheDocument();
        expect(screen.getByText(/file1\.txt/)).toBeInTheDocument();
      });
    });

    it('should show completion alert and call onComplete', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [],
        nonConflicting: ['file1.txt'],
      });
      mockService.initiateTransfer.mockResolvedValue({
        jobId: 'job-3',
        sseUrl: '/api/transfer/progress/job-3',
        fileCount: 1,
        totalSize: 100,
      });
      mockService.getTransferSseUrl.mockReturnValue('/brewet/api/test-ns/transfer/progress/job-3');
      const mockES = setupEventSourceMock();

      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(mockES.addEventListener).toHaveBeenCalled();
      });

      const progressHandler = mockES.addEventListener.mock.calls.find(
        ([name]: [string]) => name === 'progress',
      )![1] as (event: { data: string }) => void;

      act(() => {
        progressHandler({
          data: JSON.stringify({
            jobId: 'job-3',
            status: 'completed',
            type: 'cross-storage',
            totalFiles: 1,
            completedFiles: 1,
            failedFiles: 0,
            cancelledFiles: 0,
            totalBytes: 100,
            loadedBytes: 100,
            files: [],
          }),
        });
      });

      await waitFor(() => {
        expect(screen.getByText('Transfer completed')).toBeInTheDocument();
      });
      expect(mockES.close).toHaveBeenCalled();
      expect(defaultProps.onComplete).toHaveBeenCalled();
    });

    it('should handle transfer start failure', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [],
        nonConflicting: [],
      });
      mockService.initiateTransfer.mockRejectedValue(new Error('Backend unreachable'));
      setupEventSourceMock();

      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(screen.getByText('Backend unreachable')).toBeInTheDocument();
      });
      expect(screen.queryByRole('button', { name: 'Cancel Transfer' })).not.toBeInTheDocument();
    });

    it('should call cancelTransfer when Cancel Transfer is clicked', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [],
        nonConflicting: [],
      });
      mockService.initiateTransfer.mockResolvedValue({
        jobId: 'job-cancel',
        sseUrl: '/api/transfer/progress/job-cancel',
        fileCount: 5,
        totalSize: 5000,
      });
      mockService.getTransferSseUrl.mockReturnValue('/brewet/api/test-ns/transfer/progress/job-cancel');
      mockService.cancelTransfer.mockResolvedValue({ cancelled: true, jobId: 'job-cancel' });
      const mockES = setupEventSourceMock();

      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(mockES.addEventListener).toHaveBeenCalled();
      });

      // Simulate active progress so Cancel button is visible
      const progressHandler = mockES.addEventListener.mock.calls.find(
        ([name]: [string]) => name === 'progress',
      )![1] as (event: { data: string }) => void;
      act(() => {
        progressHandler({
          data: JSON.stringify({
            jobId: 'job-cancel',
            status: 'active',
            type: 'cross-storage',
            totalFiles: 5,
            completedFiles: 1,
            failedFiles: 0,
            cancelledFiles: 0,
            totalBytes: 5000,
            loadedBytes: 1000,
            files: [],
          }),
        });
      });

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Cancel Transfer' })).toBeInTheDocument();
      });

      await userEvent.click(screen.getByRole('button', { name: 'Cancel Transfer' }));

      await waitFor(() => {
        expect(mockService.cancelTransfer).toHaveBeenCalledWith('test-ns', 'job-cancel');
      });
    });

    it('should call cleanupTransfer when SSE reports cancelled', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [],
        nonConflicting: [],
      });
      mockService.initiateTransfer.mockResolvedValue({
        jobId: 'job-cleanup-sse',
        sseUrl: '/api/transfer/progress/job-cleanup-sse',
        fileCount: 2,
        totalSize: 2000,
      });
      mockService.getTransferSseUrl.mockReturnValue('/brewet/api/test-ns/transfer/progress/job-cleanup-sse');
      mockService.cleanupTransfer.mockResolvedValue({ cleaned: 1, errors: 0, jobId: 'job-cleanup-sse' });
      const mockES = setupEventSourceMock();

      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(mockES.addEventListener).toHaveBeenCalledWith('progress', expect.any(Function));
      });

      const progressHandler = mockES.addEventListener.mock.calls.find(
        ([name]: [string]) => name === 'progress',
      )![1] as (event: { data: string }) => void;

      act(() => {
        progressHandler({
          data: JSON.stringify({
            jobId: 'job-cleanup-sse',
            status: 'cancelled',
            type: 'cross-storage',
            totalFiles: 2,
            completedFiles: 1,
            cleanupKeepsMovedFiles: true,
            failedFiles: 0,
            cancelledFiles: 1,
            totalBytes: 2000,
            loadedBytes: 1000,
            files: [],
          }),
        });
      });

      await waitFor(() => {
        expect(mockService.cleanupTransfer).toHaveBeenCalledWith('test-ns', 'job-cleanup-sse');
      });
    });

    describe('after a cancel', () => {
      type File = TransferProgress['files'][0];
      const file = (name: string, rest: Partial<File> = {}): File => ({
        sourcePath: name, destinationPath: name, size: 10, loaded: 10, status: 'completed', ...rest,
      });
      const cancelledWith = (files: File[], rest: Partial<TransferProgress> = {}): TransferProgress => ({
        jobId: 'job-x',
        status: 'cancelled',
        type: 'cross-storage',
        totalFiles: files.length,
        completedFiles: files.filter((f) => f.status === 'completed').length,
        failedFiles: 0,
        cancelledFiles: files.filter((f) => f.status === 'cancelled').length,
        totalBytes: 100,
        loadedBytes: 50,
        files,
        cleanupKeepsMovedFiles: true,
        ...rest,
      });
      const moved = file('a.txt', { sourceRemoval: 'done' });
      const moving = file('last.txt', { status: 'active', sourceRemoval: 'started' });
      const notMoved = file('kept.txt', { status: 'cancelled' });
      const emit = jest.mocked(transferEmitter.emit);

      beforeEach(() => {
        mockService.cleanupTransfer.mockReset();
        mockService.getTransferProgress.mockReset();
        mockService.cleanupTransfer.mockResolvedValue({ cleaned: 0, errors: 0, remaining: 0, jobId: 'job-x' });
        mockService.getTransferProgress.mockRejectedValue(new Error('offline'));
        emit.mockClear();
      });

      async function cancel(atCancel: TransferProgress, { copy = false } = {}) {
        mockService.checkConflicts.mockResolvedValue({ conflicts: [], nonConflicting: [] });
        mockService.initiateTransfer.mockResolvedValue({
          jobId: 'job-x', sseUrl: '/api/transfer/progress/job-x', fileCount: 3, totalSize: 100,
        });
        mockService.getTransferSseUrl.mockReturnValue('/progress/job-x');
        const mockES = setupEventSourceMock();

        render(<TransferModal {...defaultProps} />);
        await userEvent.click(screen.getByText('Select destination...'));
        await userEvent.click(screen.getByText('dest-bucket'));
        if (copy) await userEvent.click(screen.getByRole('checkbox'));
        await userEvent.click(screen.getByRole('button', { name: 'Next' }));
        await waitFor(() => expect(mockES.addEventListener).toHaveBeenCalled());
        await act(async () => {
          mockES.addEventListener.mock.calls[0][1]({ data: JSON.stringify(atCancel) });
        });
      }

      const names = (list: string) =>
        within(screen.getByRole('region', { name: list })).getAllByRole('listitem').map((item) => item.textContent);

      it('should say what was moved and what was not, with the outcome of the last file', async () => {
        mockService.getTransferProgress.mockResolvedValue(
          cancelledWith([moved, file('last.txt', { sourceRemoval: 'done' }), notMoved]),
        );
        await cancel(cancelledWith([moved, moving, notMoved]));

        expect(
          await screen.findByText('2 files moved to the destination, 1 file not moved and not removed from the source by this transfer.'),
        ).toBeInTheDocument();
        expect(names('Moved')).toEqual(['a.txt', 'last.txt']);
        expect(names('Not moved')).toEqual(['kept.txt']);
        expect(screen.queryByText(/not confirmed/)).not.toBeInTheDocument();
        expect(screen.queryByText(/may still be at the destination/)).not.toBeInTheDocument();
        const list = screen.getByRole('region', { name: 'Moved' });
        expect(list).toHaveAttribute('tabindex', '0');
        expect(list.closest('[aria-live]')).toBeNull();
      });

      it('should not claim that a file was moved or kept when that is not known', async () => {
        mockService.getTransferProgress.mockRejectedValue(new Error('offline'));
        await cancel(cancelledWith([moving, notMoved]));

        expect(await screen.findByText(/1 file copied to the destination, but it is not confirmed/)).toBeInTheDocument();
        expect(names('Check in both locations')).toEqual(['last.txt']);
        expect(names('Not moved')).toEqual(['kept.txt']);
      });

      it('should not clean up a move of an older storage backend, and say how to update it', async () => {
        await cancel(
          cancelledWith([file('a.txt'), file('last.txt', { status: 'cancelled' })], {
            cleanupKeepsMovedFiles: undefined,
          }),
        );

        expect(await screen.findByText(/cannot tell which files were moved/)).toBeInTheDocument();
        expect(screen.getByText(/Edit Brewet configuration/)).toBeInTheDocument();
        expect(screen.queryByText(/files? moved/)).not.toBeInTheDocument();
        expect(mockService.cleanupTransfer).not.toHaveBeenCalled();
        expect(emit).toHaveBeenCalledWith('transfer:cancelled', { jobId: 'job-x' });
      });

      it('should clean up a copy', async () => {
        await cancel(cancelledWith([file('a.txt')]), { copy: true });
        expect(await screen.findByText('The copies were removed from the destination.')).toBeInTheDocument();
        expect(screen.queryByText(/cannot be restored/)).not.toBeInTheDocument();
      });

      it('should not let an older storage backend clean up a copy, and say that copies may remain', async () => {
        await cancel(cancelledWith([file('a.txt')], { cleanupKeepsMovedFiles: undefined }), { copy: true });
        expect(await screen.findByText(/Copies may still be at the destination/)).toBeInTheDocument();
        expect(screen.getByText(/Edit Brewet configuration/)).toBeInTheDocument();
        expect(screen.queryByText(/were removed/)).not.toBeInTheDocument();
        expect(mockService.cleanupTransfer).not.toHaveBeenCalled();
      });

      it('should say that replaced files stay, as known after the cleanup', async () => {
        mockService.getTransferProgress.mockResolvedValue(
          cancelledWith([file('a.txt'), file('b.txt', { result: 'replaced' })]),
        );
        await cancel(cancelledWith([file('a.txt'), file('b.txt', { status: 'cancelled' })]), { copy: true });
        expect(
          await screen.findByText(
            '1 file had already replaced an existing file and was not removed. The earlier version cannot be restored.',
          ),
        ).toBeInTheDocument();
      });

      it('should give the reason of a failed file, and not claim that it is still at the source', async () => {
        const gone = file('gone.txt', { status: 'failed', error: '"gone.txt" was not transferred: the file was not found' });
        await cancel(cancelledWith([gone, notMoved]));
        await waitFor(() => expect(names('Not moved')).toEqual([gone.error, 'kept.txt']));
        expect(screen.queryByText(/still at the source/)).not.toBeInTheDocument();
      });

      it.each([
        ['reports it', () => Promise.resolve({ cleaned: 1, errors: 0, remaining: 1, jobId: 'job-x' })],
        ['of an older version reports it', () => Promise.resolve({ cleaned: 1, errors: 1, jobId: 'job-x' })],
        ['fails', () => Promise.reject(new Error('timeout'))],
      ])('should say that copies may remain when cleanup %s', async (_name, result) => {
        mockService.cleanupTransfer.mockImplementation(result);
        await cancel(cancelledWith([file('a.txt')]), { copy: true });
        expect(await screen.findByText(/may still be at the destination/)).toBeInTheDocument();
        expect(screen.queryByText('The copies were removed from the destination.')).not.toBeInTheDocument();
      });

      it('should announce the cancel only when the final state is known', async () => {
        let finish!: (progress: TransferProgress) => void;
        mockService.getTransferProgress.mockReturnValue(new Promise((resolve) => (finish = resolve)));
        await cancel(cancelledWith([moving]));
        expect(emit).not.toHaveBeenCalledWith('transfer:cancelled', expect.anything());
        await act(async () => finish(cancelledWith([moved])));
        expect(emit).toHaveBeenCalledWith('transfer:cancelled', { jobId: 'job-x' });
      });
    });

    describe('at the end', () => {
      async function end(progress: Partial<TransferProgress>) {
        mockService.checkConflicts.mockResolvedValue({ conflicts: [], nonConflicting: [] });
        mockService.initiateTransfer.mockResolvedValue({
          jobId: 'job-e', sseUrl: '/api/transfer/progress/job-e', fileCount: 3, totalSize: 100,
        });
        mockService.getTransferSseUrl.mockReturnValue('/progress/job-e');
        const mockES = setupEventSourceMock();
        jest.mocked(transferEmitter.emit).mockClear();

        render(<TransferModal {...defaultProps} />);
        await userEvent.click(screen.getByText('Select destination...'));
        await userEvent.click(screen.getByText('dest-bucket'));
        await userEvent.click(screen.getByRole('button', { name: 'Next' }));
        await waitFor(() => expect(mockES.addEventListener).toHaveBeenCalled());
        await act(async () => {
          mockES.addEventListener.mock.calls[0][1]({
            data: JSON.stringify({
              jobId: 'job-e', type: 'cross-storage', totalFiles: 3, completedFiles: 1, failedFiles: 2, cancelledFiles: 0,
              totalBytes: 100, loadedBytes: 50, files: [], ...progress,
            }),
          });
        });
      }
      const failed = (name: string) => ({
        sourcePath: name, destinationPath: name, size: 1, loaded: 0, status: 'failed' as const, error: `"${name}" failed`,
      });

      it('should refresh the list, and show what failed, when only some files were transferred', async () => {
        await end({ status: 'failed', error: 'first; second', files: [failed('a'), failed('b')] });
        expect(transferEmitter.emit).toHaveBeenCalledWith('transfer:failed', { jobId: 'job-e' });
        expect(screen.getByText('Some files were not transferred', { exact: false })).toBeInTheDocument();
        expect(screen.getByText('1 of 3 files completed, 2 failed.')).toBeInTheDocument();
        const list = within(screen.getByRole('region', { name: 'Failed' })).getAllByRole('listitem');
        expect(list.map((item) => item.textContent)).toEqual(['"a" failed', '"b" failed']);
      });

      it('should cut the very long message of an older storage backend', async () => {
        await end({ status: 'failed', error: 'x'.repeat(52_000) });
        expect(screen.getByText(/^x+\.\.\.$/).textContent!.length).toBeLessThan(2100);
      });

      it('should name each failed file, also when the message of an older storage backend does not', async () => {
        const files = ['a', 'b'].map((name) => ({ ...failed(`dir/${name}`), error: 'AccessDenied' }));
        await end({ status: 'failed', error: 'AccessDenied', files });
        const list = within(screen.getByRole('region', { name: 'Failed' })).getAllByRole('listitem');
        expect(list.map((item) => item.textContent)).toEqual(['"dir/a": AccessDenied', '"dir/b": AccessDenied']);
      });

      it('should not replace a file that appears after a check without conflicts, and name it', async () => {
        const taken = { sourcePath: 'a', destinationPath: 'a', size: 1, loaded: 1, status: 'completed' as const, result: 'skipped' as const };
        await end({ status: 'failed', files: [taken, failed('b')] });
        expect(mockService.initiateTransfer.mock.lastCall![1].conflictResolution).toBe('skip');
        const list = screen.getByRole('region', { name: 'Skipped, because the name was already taken' });
        expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['a']);
      });

      it('should not count skipped files as transferred', async () => {
        const done = { sourcePath: 'a', destinationPath: 'a', size: 1, loaded: 1, status: 'completed' as const };
        await end({ status: 'completed', completedFiles: 3, failedFiles: 0, files: [done, done, { ...done, result: 'skipped' }] });
        // Without the size, which would include the skipped file
        expect(screen.getByText(/2 files transferred successfully/)).toHaveTextContent(/successfully\. 1 file skipped/);
        // Stays open, so that this can be read
        expect(defaultProps.onComplete).not.toHaveBeenCalled();
        expect(transferEmitter.emit).toHaveBeenCalledWith('transfer:completed', expect.objectContaining({ jobId: 'job-e' }));
      });
    });

    describe('when the modal is closed before the end', () => {
      async function startAndClose() {
        mockService.checkConflicts.mockResolvedValue({ conflicts: [], nonConflicting: [] });
        mockService.initiateTransfer.mockResolvedValue({
          jobId: 'job-c', sseUrl: '/api/transfer/progress/job-c', fileCount: 1, totalSize: 1,
        });
        mockService.cleanupTransfer.mockResolvedValue({ cleaned: 1, errors: 0, remaining: 0, jobId: 'job-c' });
        const mockES = setupEventSourceMock();
        const { unmount } = render(<TransferModal {...defaultProps} />);
        await userEvent.click(screen.getByText('Select destination...'));
        await userEvent.click(screen.getByText('dest-bucket'));
        await userEvent.click(screen.getByRole('button', { name: 'Next' }));
        await userEvent.click(await screen.findByRole('button', { name: /Close \(Transfer continues/ }));
        unmount();
        expect(mockES.close).not.toHaveBeenCalled();
        return mockES;
      }
      const progress = (status: string) => ({ jobId: 'job-c', status, files: [], cleanupKeepsMovedFiles: true });

      it.each(['stream', 'polling'])('should still announce the end, but not complete the modal: %s', async (how) => {
        const mockES = await startAndClose();
        if (how === 'stream') {
          mockES.addEventListener.mock.calls[0][1]({ data: JSON.stringify(progress('completed')) });
        } else {
          jest.useFakeTimers();
          mockService.getTransferProgress.mockRejectedValueOnce(new Error('offline'));
          mockService.getTransferProgress.mockResolvedValue(progress('completed') as unknown as TransferProgress);
          mockES.onerror!(new Event('error'));
          await act(() => jest.advanceTimersByTimeAsync(20_000));
          expect(mockService.getTransferProgress).toHaveBeenCalledTimes(2);
        }
        expect(jest.mocked(transferEmitter.emit).mock.calls.filter(([event]) => event === 'transfer:completed')).toEqual([
          ['transfer:completed', { jobId: 'job-c', source: 's3:source-bucket', destination: 's3:dest-bucket' }],
        ]);
        expect(defaultProps.onComplete).not.toHaveBeenCalled();
      });

      it('should still clean up after a cancel', async () => {
        const mockES = await startAndClose();
        mockES.addEventListener.mock.calls[0][1]({ data: JSON.stringify(progress('cancelled')) });
        await waitFor(() => expect(transferEmitter.emit).toHaveBeenCalledWith('transfer:cancelled', { jobId: 'job-c' }));
        expect(mockService.cleanupTransfer).toHaveBeenCalledWith('test-ns', 'job-c');
      });
    });

    it('should call cleanupTransfer when polling reports cancelled', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [],
        nonConflicting: [],
      });
      mockService.initiateTransfer.mockResolvedValue({
        jobId: 'job-cleanup-poll',
        sseUrl: '/api/transfer/progress/job-cleanup-poll',
        fileCount: 2,
        totalSize: 2000,
      });
      mockService.getTransferSseUrl.mockReturnValue('/brewet/api/test-ns/transfer/progress/job-cleanup-poll');
      mockService.cleanupTransfer.mockResolvedValue({ cleaned: 1, errors: 0, jobId: 'job-cleanup-poll' });
      mockService.getTransferProgress.mockResolvedValue({
        jobId: 'job-cleanup-poll',
        status: 'cancelled',
        type: 'cross-storage',
        totalFiles: 2,
        completedFiles: 1,
        cleanupKeepsMovedFiles: true,
        failedFiles: 0,
        cancelledFiles: 1,
        totalBytes: 2000,
        loadedBytes: 1000,
        files: [],
      });
      const mockES = setupEventSourceMock();

      render(<TransferModal {...defaultProps} />);

      // Interactions use real timers to avoid hanging userEvent
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(mockES.addEventListener).toHaveBeenCalledWith('progress', expect.any(Function));
      });

      // Switch to fake timers only for the polling phase
      jest.useFakeTimers();
      try {
        act(() => {
          if (mockES.onerror) mockES.onerror(new Event('error'));
        });

        await act(async () => {
          jest.advanceTimersByTime(3100);
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(mockService.cleanupTransfer).toHaveBeenCalledWith('test-ns', 'job-cleanup-poll');
        expect(jest.mocked(transferEmitter.emit)).toHaveBeenCalledWith('transfer:cancelled', {
          jobId: 'job-cleanup-poll',
        });
      } finally {
        jest.useRealTimers();
      }
    });

    it('should keep Cancel Transfer button visible when SSE connection drops', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [],
        nonConflicting: [],
      });
      mockService.initiateTransfer.mockResolvedValue({
        jobId: 'job-sse-drop',
        sseUrl: '/api/transfer/progress/job-sse-drop',
        fileCount: 3,
        totalSize: 3000,
      });
      mockService.getTransferSseUrl.mockReturnValue('/brewet/api/test-ns/transfer/progress/job-sse-drop');
      // Prevent the polling interval from calling the real service
      mockService.getTransferProgress.mockReturnValue(new Promise(() => {}));
      const mockES = setupEventSourceMock();

      render(<TransferModal {...defaultProps} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(mockES.addEventListener).toHaveBeenCalledWith('progress', expect.any(Function));
      });

      // Simulate active progress to confirm transfer is running
      const progressHandler = mockES.addEventListener.mock.calls.find(
        ([name]: [string]) => name === 'progress',
      )![1] as (event: { data: string }) => void;
      act(() => {
        progressHandler({
          data: JSON.stringify({
            jobId: 'job-sse-drop',
            status: 'active',
            type: 'cross-storage',
            totalFiles: 3,
            completedFiles: 1,
            failedFiles: 0,
            cancelledFiles: 0,
            totalBytes: 3000,
            loadedBytes: 1000,
            files: [],
          }),
        });
      });

      // Trigger SSE connection drop
      act(() => {
        if (mockES.onerror) mockES.onerror(new Event('error'));
      });

      await waitFor(() => {
        expect(
          screen.getByText('Progress connection lost. The transfer continues in the background.'),
        ).toBeInTheDocument();
      });

      // Cancel Transfer button must remain visible even after SSE error
      expect(screen.getByRole('button', { name: 'Cancel Transfer' })).toBeInTheDocument();
    });

    it('should call onComplete exactly once when polling fallback resolves completed', async () => {
      mockService.checkConflicts.mockResolvedValue({ conflicts: [], nonConflicting: [] });
      mockService.initiateTransfer.mockResolvedValue({
        jobId: 'job-poll-once',
        sseUrl: '/api/transfer/progress/job-poll-once',
        fileCount: 1,
        totalSize: 100,
      });
      mockService.getTransferSseUrl.mockReturnValue(
        '/brewet/api/test-ns/transfer/progress/job-poll-once',
      );

      const completedStatus: TransferProgress = {
        jobId: 'job-poll-once',
        status: 'completed',
        type: 'cross-storage',
        totalFiles: 1,
        completedFiles: 1,
        failedFiles: 0,
        cancelledFiles: 0,
        totalBytes: 100,
        loadedBytes: 100,
        files: [],
      };
      mockService.getTransferProgress.mockResolvedValue(completedStatus);

      const mockES = setupEventSourceMock();

      render(<TransferModal {...defaultProps} />);

      // Interactions use real timers to avoid hanging userEvent
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(mockES.addEventListener).toHaveBeenCalled();
      });

      // Switch to fake timers only for the polling phase
      jest.useFakeTimers();
      try {
        // Trigger SSE connection drop — polling fallback kicks in
        act(() => {
          if (mockES.onerror) mockES.onerror(new Event('error'));
        });

        // Advance past the 3s poll delay and flush microtasks
        await act(async () => {
          jest.advanceTimersByTime(3001);
          await Promise.resolve();
          await Promise.resolve();
        });

        // onComplete must fire exactly once — recursive setTimeout does not re-schedule after terminal status
        expect(defaultProps.onComplete).toHaveBeenCalledTimes(1);

        // Advance further to confirm no second poll fires
        await act(async () => {
          jest.advanceTimersByTime(10000);
          await Promise.resolve();
        });

        expect(defaultProps.onComplete).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('Source path construction', () => {
    it('should build source path with currentPath', async () => {
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [],
        nonConflicting: [],
      });
      mockService.initiateTransfer.mockResolvedValue({
        jobId: 'j',
        sseUrl: '/api/transfer/progress/j',
        fileCount: 1,
        totalSize: 10,
      });
      mockService.getTransferSseUrl.mockReturnValue('/brewet/api/test-ns/transfer/progress/j');
      setupEventSourceMock();

      render(<TransferModal {...defaultProps} currentPath="data/models/" />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(mockService.checkConflicts).toHaveBeenCalledWith(
          'test-ns',
          expect.objectContaining({
            source: 's3:source-bucket/data/models',
          }),
          expect.any(AbortSignal),
        );
      });
    });

    it('should build PVC source path correctly', async () => {
      const pvcSource: StorageLocation = { id: 'local-0', name: 'pvc-data', type: 'pvc', status: 'available' };
      mockService.checkConflicts.mockResolvedValue({
        conflicts: [],
        nonConflicting: [],
      });
      mockService.initiateTransfer.mockResolvedValue({
        jobId: 'j',
        sseUrl: '/api/transfer/progress/j',
        fileCount: 1,
        totalSize: 10,
      });
      mockService.getTransferSseUrl.mockReturnValue('/brewet/api/test-ns/transfer/progress/j');
      setupEventSourceMock();

      render(<TransferModal {...defaultProps} sourceLocation={pvcSource} />);
      await userEvent.click(screen.getByText('Select destination...'));
      await userEvent.click(screen.getByText('dest-bucket'));
      await userEvent.click(screen.getByRole('button', { name: 'Next' }));

      await waitFor(() => {
        expect(mockService.checkConflicts).toHaveBeenCalledWith(
          'test-ns',
          expect.objectContaining({
            source: 'local:local-0',
          }),
          expect.any(AbortSignal),
        );
      });
    });
  });
});
