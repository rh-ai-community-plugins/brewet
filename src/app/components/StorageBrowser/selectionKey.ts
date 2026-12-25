import type { FileInfo } from '~/app/types/storage';

/**
 * How a row is identified in the selection: its name, with a final `/` for a folder, as
 * the storage backend expects it. In S3, a file and a folder can have the same name.
 */
export const selectionKey = (file: FileInfo): string =>
  file.isDirectory ? `${file.name}/` : file.name;
