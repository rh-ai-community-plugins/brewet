import type { FileInfo } from '~/app/types/storage';

/**
 * How a row is identified in the selection: its name, with a final `/` for a folder, as
 * the storage backend expects it. In S3, a file and a folder can have the same name.
 */
export const selectionKey = (file: FileInfo): string =>
  file.isDirectory ? `${file.name}/` : file.name;

/** The file or folder that a selection key stands for, also when it is not in the loaded list */
export const fromSelectionKey = (key: string): FileInfo => ({
  name: key.replace(/\/$/, ''),
  isDirectory: key.endsWith('/'),
});
