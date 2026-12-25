/**
 * Puts a key together from a folder and a name. `path.join` must not be used for S3: keys are not
 * paths, and it would turn `a/../b` or `a//b` into the key of another object.
 *
 * @param folder - With or without a final `/`; empty for the root of the bucket
 */
export function joinS3Key(folder: string, name: string): string {
  if (!folder) return name;
  return folder.endsWith('/') ? folder + name : `${folder}/${name}`;
}
