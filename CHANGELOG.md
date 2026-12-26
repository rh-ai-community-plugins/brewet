# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Upgrade notes

- **Files over 1 MiB that were uploaded to a PVC with any earlier version were cut** to their first 1,048,576 bytes, although the upload was reported as successful. **Upload these files again**, after deleting or renaming the cut copy. Cut files are exactly 1,048,576 bytes long: to list them, run `find <mount path> -type f -size 1048576c` in a terminal of the project's storage backend pod (`brewet-storage-backend`), where the PVCs are mounted. S3 uploads were cut the same way, but only above 20 GB (or `MAX_FILE_SIZE_GB`). Transfers and HuggingFace imports were not affected ([#214](https://github.com/rh-ai-community-plugins/brewet/issues/214))
- **The storage backend must be updated in every project**: upgrading the plugin does not do it, and a project keeps cutting files until then. **Update the plugin first**, reload the dashboard, and then open the Brewet configuration (pencil icon) in each project and save it, which redeploys the storage backend with the image of the installed plugin version. What you changed in that Deployment by hand, such as `MAX_FILE_SIZE_GB`, is kept; only the image is replaced, and with PVCs the update strategy, see below
  - The storage backend is not available for a moment, and running transfers stop: wait for them to end before you save
  - An old proxy address without `http://` or `https://` must be corrected or cleared in the form before it can be saved
  - **Check that the new version runs**: Brewet must be shown as **Running**, and `oc get pods -n <project> -l app=brewet-storage-backend -o 'custom-columns=NAME:.metadata.name,STATUS:.status.phase,IMAGE:.spec.containers[*].image'` must list only pods with the image of the installed plugin version
- **If you saved the Brewet configuration of a project with an earlier version, check its Data Connection and its PVCs**: that version opened the form without them, and saving removed them from the storage backend unless they were selected again. Values added by hand to its Deployment or settings Secret were removed too. Select or add again what is missing; the PVCs and their files were not touched ([#228](https://github.com/rh-ai-community-plugins/brewet/issues/228))

### Added

- **No Proxy** field in Settings and in the setup wizard, for the hosts to reach without the proxy. It is saved as `NO_PROXY` in the `brewet-storage-backend-settings` Secret; Secrets without it keep working ([#217](https://github.com/rh-ai-community-plugins/brewet/issues/217))

### Changed

- Dependencies were updated, with their security fixes ([#220](https://github.com/rh-ai-community-plugins/brewet/issues/220)). The storage backend now uses Fastify 5. For clients that call its API directly:
  - A `DELETE` request that announces `Content-Type: application/json` must have a body, and one with a body must have a supported content type. Otherwise the answer is 400 or 415
  - The messages for invalid JSON and unsupported content types are shorter. Invalid JSON has the code `FST_ERR_CTP_INVALID_JSON_BODY`
  - A name of more than 2048 characters in the address, as sent (encoded), is answered with 414 instead of 404. Paths on PVCs are not limited by this
  - An upload whose end is missing, without a closing boundary, is refused with 400. It was stored, although it may have been cut short
- Development needs Node.js 22.15 or newer ([#220](https://github.com/rh-ai-community-plugins/brewet/issues/220))
- Dependabot proposes updates every week ([#220](https://github.com/rh-ai-community-plugins/brewet/issues/220))

### Fixed

- Saving **Edit Brewet configuration** no longer loses values ([#228](https://github.com/rh-ai-community-plugins/brewet/issues/228)):
  - Everything in the project's Deployment and settings Secret that Brewet does not manage is kept, such as `MAX_FILE_SIZE_GB`, resources, node selectors, tolerations, labels, additional volumes and containers. Only the image and what you changed in the form are written. The Settings page keeps additional values of the Secret too
  - The form opened without the Data Connection and the PVCs in use, so that saving removed them unless they were selected again. It now shows them
  - A stopped Brewet stays stopped when its configuration is saved. Before, saving started it
  - A mount path set by hand that the form would not accept no longer prevents saving, unless it is changed, and the last step tells why something cannot be saved. A PVC that is mounted at two paths keeps the second one
  - The form tells which Secrets or Data Connections of the storage backend no longer exist. Saving removes them from its configuration
- Updating a storage backend with PVCs no longer gets stuck when a PVC can only be used by one node (`ReadWriteOnce`): the new pod waited for the PVC that the old one still used, and the old version went on running. The old pod now ends before the new one starts (update strategy `Recreate`), in new projects and in existing ones once their configuration is saved. An update strategy that you chose yourself is kept ([#228](https://github.com/rh-ai-community-plugins/brewet/issues/228))
- Brewet is shown as **Running** only when the pods of the current version run. During an update it is shown as **Starting**, and as **Error** if the update does not end. The status is read again after an error, so that Brewet is shown as running once it does. Before, it was shown as running as long as the old pod did ([#228](https://github.com/rh-ai-community-plugins/brewet/issues/228))
- The configuration form warns before saving restarts the storage backend, and shows afterwards when it runs again ([#228](https://github.com/rh-ai-community-plugins/brewet/issues/228))
- The configuration form and the Settings tabs no longer show empty or default values when the current ones cannot be read, or not yet. They show the error with a **Retry** link, and nothing can be saved until the values were read ([#228](https://github.com/rh-ai-community-plugins/brewet/issues/228))
- After a change of project, the Settings page no longer shows the values of the previous project when those of the new one cannot be read ([#228](https://github.com/rh-ai-community-plugins/brewet/issues/228))
- When saving the configuration fails, the form stays open and tells what was saved and what was not, also when only the running storage backend did not take the new values, or when it is not known because the connection was lost. A login page instead of an answer is no longer taken for success. Saving can then be repeated ([#228](https://github.com/rh-ai-community-plugins/brewet/issues/228))
- Opening the dashboard no longer sends empty settings to a running storage backend whose settings Secret is missing ([#228](https://github.com/rh-ai-community-plugins/brewet/issues/228))
- **Set Up Brewet** no longer replaces or deletes an existing Brewet ([#235](https://github.com/rh-ai-community-plugins/brewet/issues/235)):
  - The button is only shown once it is known that the project has none. Before, it also appeared for a moment when a project was opened
  - If the setup fails, only what it created is removed again, and the window tells what could not be removed. A lost connection is reported as a failure instead of "Resources created"
  - The setup stops before anything is created if the Brewet service of the dashboard (BFF) does not answer. Before, it guessed its namespace, and the storage backend could then be unreachable
  - What an earlier setup left behind is used again. The values of its settings Secret are kept, except those entered in the wizard
- PVCs whose names have a dot, and several PVCs whose long names begin alike, can now be mounted ([#235](https://github.com/rh-ai-community-plugins/brewet/issues/235))
- The storage backend no longer cuts files over 1 MiB uploaded to a PVC: it stores a file completely or refuses it. Its maximum size (`MAX_FILE_SIZE_GB`, default 20) now applies to PVC and S3 uploads alike, and a larger file is refused with status 413 and a message; before, S3 uploads over it were cut and reported as successful ([#214](https://github.com/rh-ai-community-plugins/brewet/issues/214))
- An upload that is refused, cancelled or interrupted, or that fails because the disk is full, no longer leaves a partial file on the PVC or an unfinished multipart upload in S3 ([#214](https://github.com/rh-ai-community-plugins/brewet/issues/214))
- The part size that the storage backend uses for S3 no longer limits uploads, transfers and HuggingFace imports to about 48.8 GiB per file: it now follows the file size. A HuggingFace file whose size is not announced can have up to 156 GiB ([#214](https://github.com/rh-ai-community-plugins/brewet/issues/214))
- The upload window shows why a file failed, and an upload refused early (for example because the name is taken) gets its answer instead of a connection error. "Brewet is not running" is no longer shown for errors of the storage itself ([#214](https://github.com/rh-ai-community-plugins/brewet/issues/214))
- `NO_PROXY` and `no_proxy` are no longer ignored: the hosts they list are reached without the proxy, for S3 and HuggingFace, redirects included ([supported entries](docs/user/USER_GUIDE.md#proxy)) ([#217](https://github.com/rh-ai-community-plugins/brewet/issues/217))
- With a proxy set, S3 services inside the cluster could not be reached. Loopback addresses and in-cluster names (`.svc`, `.cluster.local`, and service names without a dot) are now always reached directly ([#217](https://github.com/rh-ai-community-plugins/brewet/issues/217))
- With a proxy address that is not valid, requests were sent directly, without the proxy and without telling. They now fail with "The proxy address is not valid", except for hosts that are reached directly, and Settings and the setup wizard refuse to save such an address. Only `http://` and `https://` addresses are accepted: others that used to work, such as `tcp://`, must be changed to `http://` ([#217](https://github.com/rh-ai-community-plugins/brewet/issues/217))
- Proxy addresses are logged without credentials
- Cancelling a move no longer deletes the files that were already moved. They stay at the destination, and the dialog now lists which files were moved and which were not ([#209](https://github.com/rh-ai-community-plugins/brewet/issues/209))
  - **Update the storage backend of each project**: click the pencil icon (**Edit Brewet configuration**), check the configuration and save it. Until then, cancelling a transfer in that project leaves all files where they are, and the dialog asks you to check both locations
- Transfers and Hugging Face imports that use the same file now wait for each other. Before, a move could delete a file that another transfer had just written in place of its source ([#209](https://github.com/rh-ai-community-plugins/brewet/issues/209))
- Moving or copying a file onto itself is now refused with an error, or skipped if you chose to skip conflicts. Before, such a move deleted the file
- Cancelling a transfer or a Hugging Face import while a file is being received no longer blocks later transfers until the storage backend is restarted
- Cancelling a transfer, or deleting the files of a cancelled Hugging Face import, no longer deletes files that were at the destination before. Files that the transfer skipped or replaced now stay, as does a copy that was changed since ([#211](https://github.com/rh-ai-community-plugins/brewet/issues/211))
  - A file that was replaced cannot be restored. The transfer window says so before it starts, and after a cancel it tells how many files were replaced
- Transfers and Hugging Face imports to a PVC no longer destroy the existing file when they are cancelled or fail partway: the new file is written under a temporary name, and takes the place of the old one only when it is complete. This needs room for both. Empty files are now cleaned up too ([#211](https://github.com/rh-ai-community-plugins/brewet/issues/211))
- Cancelling a Hugging Face import now stops a download that HuggingFace does not answer, and such a download fails after a minute. Before, it blocked other transfers ([#211](https://github.com/rh-ai-community-plugins/brewet/issues/211))
- "Skip" and "Rename" no longer overwrite an existing file when the check whether it exists fails, for example because access is denied. That file is now reported as failed, and the conflict check lists the files that it could not check ([#223](https://github.com/rh-ai-community-plugins/brewet/issues/223))
- Files whose name ends with `.s3keep` are no longer lost when their folder is moved to a PVC. Only empty files named exactly `.s3keep`, which Brewet uses to keep empty S3 folders, are left out ([#223](https://github.com/rh-ai-community-plugins/brewet/issues/223))
- Moving or copying a folder into itself or one of its subfolders is now refused. Before, files could be lost. A file that would replace another file of the same transfer is reported as failed ([#223](https://github.com/rh-ai-community-plugins/brewet/issues/223))
- A transfer that partly failed is now shown as such: the file list is refreshed, and the window shows how many files were transferred and why each of the others was not, instead of one very long message ([#224](https://github.com/rh-ai-community-plugins/brewet/issues/224))
- A folder that cannot be read no longer stops the whole transfer. It is reported as failed, and the other files are transferred ([#224](https://github.com/rh-ai-community-plugins/brewet/issues/224))
- Moving an empty PVC folder no longer ends as failed, and an empty folder can now also be moved to a PVC ([#224](https://github.com/rh-ai-community-plugins/brewet/issues/224))
- A file that somebody changes while it is being moved is no longer lost: its source is kept, and the file is reported as copied, but changed meanwhile ([#211](https://github.com/rh-ai-community-plugins/brewet/issues/211))
- With an S3 service that sends no ETags, cleaning up after a transfer leaves its copies at the destination and says so, because Brewet cannot tell whether somebody has replaced them ([#211](https://github.com/rh-ai-community-plugins/brewet/issues/211))
- When the check finds no conflicts, a file that appears at the destination after it is no longer replaced. The transfer skips that file and lists it ([#223](https://github.com/rh-ai-community-plugins/brewet/issues/223))
- On a volume that ignores upper and lower case, two files of one transfer such as `a.txt` and `A.txt` no longer replace each other. The second is reported as failed ([#223](https://github.com/rh-ai-community-plugins/brewet/issues/223))
- The list of failed files now always names the file, also for Hugging Face imports, and the message above it gives each reason once, with the number of files ([#224](https://github.com/rh-ai-community-plugins/brewet/issues/224))
- A Hugging Face import that was started inside a folder of a PVC goes into that folder. Its path was added twice, so the files ended up in, for example, `models/models/owner/model`. Models imported that way before stay where they are ([#238](https://github.com/rh-ai-community-plugins/brewet/issues/238))
- Moving a folder also removes the folders it has emptied, and in S3 the empty objects (`.s3keep`) that stand for them. A folder with something new in it, or with a file that was not moved, stays ([#238](https://github.com/rh-ai-community-plugins/brewet/issues/238))
- Empty subfolders are transferred too when a folder also contains files. Before, only the files were ([#238](https://github.com/rh-ai-community-plugins/brewet/issues/238))
- Moving or copying an S3 folder that does not exist is reported as failed instead of as successful ([#238](https://github.com/rh-ai-community-plugins/brewet/issues/238))
- The file list is also refreshed at the end of a transfer or Hugging Face import whose window was closed before, and copies of a cancelled transfer are then cleaned up as well ([#238](https://github.com/rh-ai-community-plugins/brewet/issues/238))
- A Hugging Face download that stops half-way fails after about a minute without data. Before, it could wait forever and block other transfers ([#238](https://github.com/rh-ai-community-plugins/brewet/issues/238))
- The limit of 100,000 files now applies to a whole transfer instead of to each of its folders, and the message says so ([#238](https://github.com/rh-ai-community-plugins/brewet/issues/238))
- After a cancelled transfer, the file list is refreshed, and the dialog says when copies may remain at the destination
- Deleting an S3 file no longer deletes everything whose name starts with the same characters. Deleting `report` also removed `report.pdf` and everything in `report-2025/`. **If you deleted S3 files with an earlier version, check those buckets for missing files.** For scripts that call the storage backend directly: only a name that ends with `/` now deletes a folder ([#212](https://github.com/rh-ai-community-plugins/brewet/issues/212))
- When some files of an S3 folder cannot be deleted, the deletion is now reported as failed, with the number of files deleted and the reason, instead of as successful. The file list is refreshed after a failed deletion ([#212](https://github.com/rh-ai-community-plugins/brewet/issues/212))
- An S3 file and a folder with the same name can now be selected separately. Selecting one also selected the other ([#212](https://github.com/rh-ai-community-plugins/brewet/issues/212))
- Requests to the storage backend with an empty or unreadable name are now refused. Such a delete request removed everything in the bucket or PVC. The UI never sent such names. S3 files and folders can no longer be named exactly `.` or `..`. A storage location itself can no longer be deleted either ([#213](https://github.com/rh-ai-community-plugins/brewet/issues/213))
- Moving or copying a file whose size cannot be read no longer replaces it with an empty file. That file is now reported as failed, its source is kept, and the other files are still transferred ([#210](https://github.com/rh-ai-community-plugins/brewet/issues/210))
- A file that changes while it is being transferred between S3 buckets no longer ends up empty or cut short at the destination: its new content is copied, or, above 5 GB, the file is reported as failed and its source is kept ([#210](https://github.com/rh-ai-community-plugins/brewet/issues/210))
- File and folder names on a PVC are now taken literally. A name with `%` and two digits, such as `a%20b.txt`, stood for another file: viewing, moving or deleting it reached `a b.txt`. Names with decomposed accents, as macOS writes them, were not found; they now work, and are different from the same name with composed accents. For scripts: a request must spell such a name as it is on the PVC. Names with a backslash are still refused, and so are names that would lead out of the PVC if they were decoded, such as `%2e%2e%2fa` or `%2Fa` ([#216](https://github.com/rh-ai-community-plugins/brewet/issues/216))
- S3 folders with two dots in their name, such as `v1..2/`, can be opened. S3 files whose key contains `..` or `//` as a folder are transferred under their own key instead of that of another file; to a PVC, where a name with `..` as a folder is not possible, that file is reported as failed ([#216](https://github.com/rh-ai-community-plugins/brewet/issues/216))
- Long S3 listings no longer stop with an error at a page that ends on a name with a space, an accent or other special characters, or on a very long name ([#216](https://github.com/rh-ai-community-plugins/brewet/issues/216))
- HuggingFace files with special characters in their name are imported under the right name, with the right content ([#216](https://github.com/rh-ai-community-plugins/brewet/issues/216))
- Deleting a symbolic link on a PVC deletes only the link. It deleted the file or the whole folder that the link points to. Moving a link to another location now copies the content and removes only the link; a link to a folder that is selected in the browser is reported as failed, for a move and for a copy. For scripts: sent as a folder, it can be copied but not moved. The delete dialog says when an item is a link, and links that lead nowhere are listed, so that they can be deleted ([#226](https://github.com/rh-ai-community-plugins/brewet/issues/226))
- Cleaning up after a cancelled or failed transfer to a PVC no longer deletes the file that a link at the destination points to. Overwriting such a link writes to that file, or replaces the link if it leads nowhere ([#226](https://github.com/rh-ai-community-plugins/brewet/issues/226))
- When two files of one move end up in the same file, for example through a link at the destination, the second is now reported as failed and keeps its source, instead of replacing the first ([#226](https://github.com/rh-ai-community-plugins/brewet/issues/226))
- Deleting a folder that contains links to itself no longer hangs ([#226](https://github.com/rh-ai-community-plugins/brewet/issues/226))
- Uploading a folder with more than about 100 files no longer fails with `429`. The BFF now accepts 30,000 uploaded files and 6,000 other requests a minute per project and client address, instead of 100 requests in all. The Helm values `bff.rateLimit.uploadsPerMinute` and `bff.rateLimit.requestsPerMinute` change this. If a limit is reached during an upload, the upload window says that it is waiting, and continues by itself. If you set `RATE_LIMIT_MAX` on the BFF yourself: it no longer applies to uploads, `RATE_LIMIT_UPLOAD_MAX` does ([#219](https://github.com/rh-ai-community-plugins/brewet/issues/219))
- The BFF no longer ends uploads that take longer than 5 minutes. An upload may take as long as its data keeps arriving, and is ended if less than 16 KiB arrive in a minute ([#227](https://github.com/rh-ai-community-plugins/brewet/issues/227))
- Downloading a file from a PVC returned an empty file. The whole file is sent again, and PNG, JPEG and other images from a PVC can be previewed ([#215](https://github.com/rh-ai-community-plugins/brewet/issues/215))
- Downloading an S3 file whose name has, for example, Chinese or Cyrillic characters or an emoji failed with an error. Downloads now keep the exact name, for S3 and for PVCs ([#215](https://github.com/rh-ai-community-plugins/brewet/issues/215))
- When a PVC file cannot be read to the end, or becomes shorter while it is sent, the storage backend now breaks the connection instead of leaving the download incomplete without a sign. A file that grows meanwhile is sent as it was at the start ([#215](https://github.com/rh-ai-community-plugins/brewet/issues/215))
- Opening, downloading or listing something on a PVC that does not exist, cannot be read, is of the wrong kind or is too large now gives a plain message with the reason and the matching status code ([#215](https://github.com/rh-ai-community-plugins/brewet/issues/215))
- SVG files can now be previewed ([#215](https://github.com/rh-ai-community-plugins/brewet/issues/215))
- After cancelling an upload, the upload window now says whether the file in progress was stored. Before, it always said "cancelled", although a file whose data had been sent completely was still stored, and in S3 replaced an older one. The storage backend now also stops an upload that is cancelled while it is being received. **Update the storage backend of each project** for this: until then, the window says that the file may have been stored. It also says so when the storage does not tell in time, or answers with an error after it got the whole file. If an upload ends with a server or connection error, the window now checks in the same way whether the file was stored after all ([#218](https://github.com/rh-ai-community-plugins/brewet/issues/218))
- Uploading many files is no longer slower the more files there are. In a test with 5,000 small files, 50 to 60 files a second were uploaded instead of 1 to 2. With more than 100 files, the window shows 100 of them, failed ones first, and more on request ([#234](https://github.com/rh-ai-community-plugins/brewet/issues/234))
- Adding files during an upload no longer cancels the ones that wait. The new files are put at the end of the queue. Of two files with the same name and folder, only the first is uploaded, and the window says so. A file removed from the list is no longer uploaded. Going back in the browser no longer drops the waiting files: the uploads go on, and the Storage Browser shows them again. The browser asks before the page is closed during an upload ([#234](https://github.com/rh-ai-community-plugins/brewet/issues/234))
- When the storage locations cannot be loaded, the Storage Browser shows the error and a **Retry** button instead of "No storage locations found". If only the buckets or only the PVCs cannot be loaded, the others are shown together with the error ([#234](https://github.com/rh-ai-community-plugins/brewet/issues/234))
- When the Storage Browser is opened during an upload and the storage locations cannot be loaded, the upload window is shown all the same, so that the uploads can be seen and cancelled ([#241](https://github.com/rh-ai-community-plugins/brewet/pull/241))
- When Brewet is stopped or cannot be reached, uploads that were never sent no longer say "It may have been stored" ([#241](https://github.com/rh-ai-community-plugins/brewet/pull/241))
- Small problems with the status of Brewet ([#240](https://github.com/rh-ai-community-plugins/brewet/issues/240)):
  - On a slow cluster, Brewet no longer stays on **Starting** because each read of the status cancelled the one before
  - The warning before a restart and the window after saving are also shown when the status cannot be read at that moment
  - The window after saving tells if someone else stops or deletes Brewet meanwhile, and is closed if the project is removed. Before, the form of another project appeared in its place
  - The form tells that a paused Deployment does not start the new version, and how to resume it
  - Start runs as many replicas as there were before Stop, instead of one
- In the upload window, screen readers now announce the start and the end of an upload, not the progress of each file, and the keyboard focus stays in the window when a row or button goes away

## [0.1.2] - 2026-08-03

### Changed

- HuggingFace imports now preserve the `owner/model` hierarchy as nested folders instead of flattening to `owner_model` — models are organized by owner for easier navigation on both S3 and PVC storage

## [0.1.1] - 2026-07-29

### Added

- Configurable file type validation with a new **File Types** tab in Settings
  - Allowed and blocked file extension lists are now editable at runtime
  - Supports glob/wildcard patterns (e.g., `.p*` matches `.py`, `.pl`, `.php`; `*` matches any extension)
  - Settings persist in the `brewet-storage-backend-settings` K8s Secret via `ALLOWED_FILE_EXTENSIONS` and `BLOCKED_FILE_EXTENSIONS` environment variables
  - Leave fields empty to use the built-in defaults
- BFF `/api/config` endpoint exposing the BFF's namespace for runtime discovery

### Fixed

- `.py` files can now be uploaded (moved from blocked to allowed in the default extension list)
- Storage locations now shown when S3 is connected but no buckets exist yet, with a link to Storage Management ([#203](https://github.com/rh-ai-community-plugins/brewet/issues/203))
- NetworkPolicy now references the actual BFF namespace instead of the hardcoded default, fixing storage backend connectivity when the plugin is deployed to a custom namespace

### Changed

- Decomposed `StorageBrowser` component from ~1500 lines into focused sub-components and hooks ([#117](https://github.com/rh-ai-community-plugins/brewet/issues/117)):
  - Extracted `useStorageLocations` and `useFileList` custom hooks
  - Extracted `DeleteConfirmationModal`, `CreateFolderModal`, `BulkDeleteConfirmationModal`, `UploadModal`, `FileTable`, `LocationToolbar`, and `StorageBrowserToolbar` components
  - Main component reduced to 499 lines with no behavior changes
- BFF namespace for NetworkPolicy is now resolved at runtime from the BFF instead of being baked in at build time

## [0.1.0] - 2026-07-27

Initial release of the Brewet plugin, providing S3 and PVC storage management for the Red Hat OpenShift AI Dashboard.

### Added — Phase 1: Foundation & Project Restructure

- Restructured the hello-world seed plugin for storage management
- Three-container architecture: Plugin Frontend, BFF, Storage Backend
- `BrewetContext` with project selector, container status, and persistent toolbar
- Container lifecycle management (create, start/stop, edit, delete)
- Navigation structure: Storage Browser, Storage Management, Settings
- Branching strategy (`main` / `dev` / feature branches)

### Added — Phase 2: Storage Backend Core Setup

- Fastify 4 server ported from ODH-TEC with S3 (AWS SDK v3) and PVC (Node.js `fs`) operations
- S3 routes: list buckets, list objects, upload, download, delete, create folder, head object
- Local/PVC routes: list locations, list files, upload, download, delete, create directory
- 11 security checks for path traversal prevention (null bytes, symlinks, Unicode normalization)
- File validation with allowed/blocked extension lists
- Settings routes for S3, HuggingFace, proxy, transfer concurrency, and pagination config
- MD5 checksum middleware for S3 upload integrity
- Connection pooling and retry configuration for AWS SDK v3

### Added — Phase 3: Transfer System & HuggingFace Import (Storage Backend)

- `TransferQueue` with `p-limit` concurrency control, SSE progress, and abort support
- Transfer routes: S3↔S3, S3↔PVC, PVC↔PVC with conflict detection
- HuggingFace import: streaming download-to-S3 with SSE progress
- Transfer cleanup with destination tracking and partial file deletion on abort
- Multipart copy for S3 objects exceeding 5 GB
- URL-safe base64 encoding for file paths in URLs

### Added — Phase 4: BFF Proxy Layer

- Express proxy routing: `/api/:namespace/*` → storage backend at `:8888/api/...`
- Streaming support for SSE, file downloads, and binary responses
- Service discovery via K8s API with in-flight deduplication and TTL cache
- Rate limiting per client
- Proxy header sanitization (strips and rewrites `x-forwarded-*` headers)
- Graceful shutdown handling for SIGTERM
- Health endpoint at `/healthz`
- Typed `K8sHttpError` for structured error classification
- Namespace validation against K8s naming regex

### Added — Phase 5: Container Lifecycle Management

- Creation wizard: select Data Connection (S3 credentials) + PVCs to mount
- Deployment progress feedback in wizard with 409 conflict handling
- Start/Stop via Deployment replica scaling (1/0)
- Edit configuration (update Data Connection, PVCs)
- Delete container (removes Deployment, Service, NetworkPolicy, settings Secret)
- Container status polling with status indicator in the persistent toolbar
- Create Project modal with resource-name auto-derivation and optimistic list update

### Added — Phase 6: Storage Service & Management Page

- Storage service abstraction layer for frontend API calls
- Storage Management page: table of all storage locations (S3 buckets + PVC locations)
- Create and delete S3 buckets from the management page
- Unified error handling with `handleResponse` utility
- Bucket name validation aligned between frontend and backend

### Added — Phase 7: Storage Browser (Core)

- Unified S3 + PVC file browser with breadcrumb navigation
- MultipleFileUpload modal supporting files and folders
- Download files with correct MIME types
- Type-to-confirm safety prompt for file and folder deletion
- Create folders in S3 and PVC locations
- Pagination with configurable page size (synced with backend `maxFilesPerPage` setting)
- Search with prefix-based (S3) and client-side contains filtering
- Copy-to-clipboard button next to the breadcrumb path
- Folder icon as breadcrumb root for navigating back to location root
- Location persistence across page navigation via localStorage
- Error handling for download and refresh operations

### Added — Phase 8: Storage Browser (Advanced Features)

- File preview with `DocumentRenderer` supporting text, images, JSON, YAML, Markdown, CSV
- Multi-select with checkboxes and bulk delete with recursive-deletion warnings
- HuggingFace model import modal with SSE progress streaming and cancel support
- Abort race guard in `DocumentRenderer` to prevent stale previews
- Named SSE event listeners (`addEventListener`) instead of `onmessage`

### Added — Phase 9: Transfer System (Frontend)

- Transfer modal with source/destination location selection and subfolder browser
- Move semantics (delete source files after transfer)
- Real-time SSE progress streaming through BFF proxy
- Transfer cancellation with partial file cleanup
- Cancel support for in-progress uploads and HuggingFace imports
- Conflict detection and overwrite confirmation
- Polling fallback when SSE connection drops
- `mountedRef` guard to prevent state updates on unmounted components

### Added — Phase 10: Settings Page

- Tabbed settings page: S3, HuggingFace, Proxy, Transfer, Pagination
- Settings persistence in a dedicated K8s Secret (`brewet-storage-backend-settings`) per project, synced on create/edit and on backend startup
- `useSettingsTab` hook extracted to reduce duplication across tabs
- AbortController cleanup on namespace change
- URL format validation for proxy test URL
- PatternFly 6 `AlertActionCloseButton` for dismiss pattern

### Added — Phase 11: Helm Chart, Deployment & CI/CD

- Helm chart (`chart/`) deploying frontend and BFF to Kubernetes
- Three multi-stage Containerfiles (UBI9 Node 22 builder → UBI9 runtime)
- Frontend: Nginx 1.24 serving `dist/` on port 8080 as UID 1001
- BFF: Node 22 runtime on port 3000 as UID 1001
- Storage backend: Node 22 runtime on port 8888 as UID 1001
- GitHub Actions CI workflow (tests + lint for all three components)
- GitHub Actions build-push workflow (manual trigger, pushes to Quay.io)
- `build-push.sh` script for building and pushing all three container images
- `scan-image.sh` script for Trivy vulnerability scanning with `--exit-code 1` gating
- `sync-chart-version.js` for version sync across `package.json`, `Chart.yaml`, `bff/package.json`, `storage-backend/package.json`, `plugin.yaml`, and `.env.development`
- `plugin.yaml` unified manifest for Module Federation config and community plugin catalog
- Consistent component labels across all Helm templates
- Storage-backend image targets in Makefile (`build-storage-backend`, `push-storage-backend`, `scan-storage-backend`)

### Added — Phase 12: Documentation & Polish

- Brewet wheelbarrow logo SVG (`img/brewet.svg`) and branded nav icon
- User guide (`docs/USER_GUIDE.md`) with feature walkthroughs and screenshot placeholders
- Development best practices guide (`docs/development/BEST_PRACTICES.md`) covering storage backend, BFF, frontend, Helm, security, and cross-component patterns
- Testing guide (`docs/development/TESTING.md`) with contract testing principles and integration test scenarios
- `[PLUGIN-SPECIFIC]` annotations in `plugin.yaml` for customizable fields
- Self-signed certificate and port override tips in local setup docs

### Changed

- Replaced "container" terminology with "Brewet" throughout the UI (toolbar, wizard, status labels)
- Redesigned header layout with persistent toolbar and reduced gap to page content
- HuggingFace import now prepends the current folder path to the S3 prefix
- Removed location name from breadcrumb and clipboard path (cleaner display)
- Expanded `CONTRIBUTING.md` with three-component dev setup instructions
- Added integration pattern summary table to `README.md`
- Added Brewet logo to `README.md`

### Fixed

- Project selector dropdown now closes when the browser window loses focus
- Logo SVG cropped and sized correctly (removed padding and explicit width/height)
- Backend in-memory settings now sync from the K8s Secret on every startup
- Data connection lookup corrected for container wizard
- Root-cause error messages surfaced for HuggingFace import failures
- BFF auth gate removed (was blocking unauthenticated health checks)
- PVC root listing fixed in storage backend
- Data-plane resilience hardened (retry, timeout, error propagation)
- Container wizard stays mounted across container status transitions
- AbortController cleanup in hooks (`useProjects`)
- URL-safe base64 encoding to prevent Fastify route param breakage
- `formatBytes` guard against fractional byte values
- Sync-chart-version regex preventing corruption of `k8sResources.ts`
- Node.js version updated to 22 in CI to match Containerfiles
- Security, resilience, accessibility, and cleanup hardening

[Unreleased]: https://github.com/rh-ai-community-plugins/brewet/compare/v0.1.2...HEAD
[0.1.2]: https://github.com/rh-ai-community-plugins/brewet/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/rh-ai-community-plugins/brewet/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/rh-ai-community-plugins/brewet/releases/tag/v0.1.0
