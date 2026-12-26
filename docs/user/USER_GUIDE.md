# Brewet User Guide

Brewet is a community plugin for the Red Hat OpenShift AI (RHOAI) Dashboard that brings S3 and PVC storage management directly into the dashboard. You can deploy a per-project storage backend, browse and manage files across S3 buckets and PVC-mounted volumes, transfer data between storage locations, import models from HuggingFace, and configure storage settings — all without leaving the RHOAI dashboard.

## Navigation

Brewet adds three pages to the RHOAI dashboard sidebar under **Community Plugins > Brewet**:

| Page | Purpose |
|---|---|
| **Storage Browser** | Browse, upload, download, preview, and manage files across S3 and PVC locations |
| **Storage Management** | View all storage locations, create and delete S3 buckets |
| **Settings** | Configure S3, HuggingFace, proxy, and performance settings |

A persistent toolbar appears at the top of every page, containing the project selector and container status controls. The selected project and storage location persist across page navigation.

## Projects

### Selecting a project

The project selector dropdown in the toolbar lists all OpenShift projects (namespaces) available to you. Each project runs its own independent Brewet storage backend.

Type in the search field to filter projects by name. The filter uses fuzzy matching, so partial or out-of-order terms still find results.

### Favorites

Click the star icon next to any project to mark it as a favorite. Favorites appear in a separate group at the top of the dropdown for quick access.

### System namespaces

By default, system namespaces (those starting with `openshift-`, `kube-`, or named `default`/`openshift`) are hidden. Toggle **Show default projects** at the bottom of the dropdown to reveal them.

### Creating a new project

Click **Create Project** at the bottom of the project selector to open the creation modal.

- **Name** — A display name for the project (required).
- **Resource name** — Automatically derived from the display name. Click **Edit resource name** to override it. Must be lowercase alphanumeric with hyphens, maximum 30 characters.
- **Description** — Optional free-text description.

The new project appears in the selector immediately after creation.

![project-selector.png](img/project-selector.png)

## Container Lifecycle

Before you can use the Storage Browser, Storage Management, or Settings pages, you must set up a Brewet storage backend in the selected project. The toolbar shows the current container status and provides controls to manage it.

### Container states

| Status | Indicator | Meaning |
|---|---|---|
| **Not Set Up** | Grey label | No Brewet deployment exists in this project |
| **Stopped** | Grey label | Deployment exists but is scaled to zero |
| **Starting** | Blue label with spinner | Deployment is scaling up, pods not yet ready |
| **Running** | Green label | Storage backend is ready to serve requests |
| **Error** | Red label | Deployment failed (deadline exceeded or pod crash) |

### Setting up Brewet

Click **Set Up Brewet** to open the setup wizard. The wizard has four steps:

#### Step 1: Data Connection

Select an S3 Data Connection from your project. Data Connections are Kubernetes Secrets that store S3 credentials (endpoint, access key, secret key, region, bucket). Each connection is shown with its name and endpoint URL.

If you only need PVC storage, select **None (PVC storage only)** to skip S3 configuration.

![wizard-s3.png](img/wizard-s3.png)

#### Step 2: PVC Selection

Select which PersistentVolumeClaims to mount in the storage backend. The table shows each PVC's name, capacity, and status.

When you select a PVC, a mount path field appears. The default mount path is `/mnt/pvc/<pvc-name>`, but you can customize it. Mount paths must be absolute and cannot overlap with each other or with system paths.

![wizard-pvc.png](img/wizard-pvc.png)

#### Step 3: Configuration (optional)

Configure optional settings that will be applied when the container starts:

- **HuggingFace** — API token for importing models from gated repositories.
- **Proxy** — HTTP and HTTPS proxy URLs if your cluster requires a proxy for external access, and the hosts to reach without it (see [Proxy](#proxy)).
- **Performance** — Max concurrent transfers (1–20, default 2) and max files per page (10–1000, default 100).

All fields are optional. You can change these later from the Settings page or by editing the container configuration.

#### Step 4: Review

A summary of your selections: project, Data Connection, PVC mounts (with paths), and all configuration values. HuggingFace tokens are masked for security.

Click **Create** to deploy the storage backend. A status modal shows the resources being created (Secret, Deployment, Service, NetworkPolicy) and the container startup progress.

![wizard-create.png](img/wizard-create.png)

If the setup fails, what it created is removed again, and the message tells the reason. You can then click **Create** again. Objects that were in the project before are never replaced or deleted: a Secret, Service or NetworkPolicy left by an earlier Brewet setup is used again (values you enter in the wizard are added to that Secret), and the setup stops with a message if an object with the same name does not fit. The message has the `oc delete` command for objects that must be removed by hand. Nothing is removed if someone else has set up Brewet in the project in the meantime.

### Starting and stopping

- **Start Brewet** — Scales the deployment to one replica. The status changes to "Starting" and then "Running" once the pod is ready.
- **Stop Brewet** — Scales the deployment to zero replicas. The storage backend stops but all configuration is preserved.

### Editing configuration

Click the pencil icon to reopen the wizard in edit mode. You can change the Data Connection, PVC mounts, and optional settings. The wizard is pre-populated with the current configuration. It also tells if a Secret or Data Connection that the storage backend reads no longer exists; saving removes it from the configuration.

Saving writes the values you changed, and the storage backend image of the installed plugin version. Everything else in the Deployment and in the settings Secret is kept, also what you added by hand: environment variables such as `MAX_FILE_SIZE_GB`, resources, node selectors, tolerations, labels, volumes or sidecar containers. An image that you set by hand is replaced. PVCs that you mounted by hand appear as selected only if their mount path is listed in `LOCAL_STORAGE_PATHS`; the others stay mounted. If a PVC is mounted at more than one of these paths, only the first one can be changed here, and deselecting the PVC removes them all. A stopped Brewet stays stopped. When you start it, it gets as many replicas as before the stop.

If the current configuration cannot be read, the wizard shows the error and a **Retry** link instead of the form. If saving restarts the storage backend, the last step warns you: it is not available for a moment, and running transfers stop. If the Deployment is paused, it tells that the new version starts only once you resume it. If saving fails, a message on the last step tells what was saved. Click **Save** again once the cause is solved.

### Updating the storage backend

Each project keeps the storage backend version it was set up with, also after the Brewet plugin itself is updated. To update it, click the pencil icon, check the configuration and click **Save**. No value has to be entered again. The storage backend restarts with the version that belongs to the plugin (a stopped one, when you start it); running transfers are interrupted, so wait for them to finish first.

If the storage backend mounts PVCs, its old pod ends before the new one starts, because many PVCs can only be used by one node at a time. For this, saving sets the update strategy of the Deployment to `Recreate`, also if it has more than one replica. An update strategy that you chose yourself is kept: if the update then does not end, stop and start Brewet.

Brewet is shown as **Starting** until the new version runs, and as **Error** if it does not start. To check which version runs, list the pods with their images:

```bash
oc get pods -n <project> -l app=brewet-storage-backend \
  -o 'custom-columns=NAME:.metadata.name,STATUS:.status.phase,IMAGE:.spec.containers[*].image'
```

There must be only pods with the image of the installed plugin version. If not, see the reason in `oc describe pod -n <project> -l app=brewet-storage-backend`.

### Deleting Brewet

Click the trash icon to delete the storage backend from the project. This removes the Deployment, Service, NetworkPolicy, and settings Secret. A confirmation dialog warns you before proceeding. This does not delete your S3 data or PVCs — only the Brewet backend resources.

![toolbar.png](img/toolbar.png)

## Storage Browser

The Storage Browser is the main page for interacting with your files. It provides a unified view of S3 buckets and PVC-mounted directories.

### Selecting a storage location

Use the location dropdown at the top of the page to switch between storage locations. S3 buckets are shown with a cloud icon, PVC locations with a folder icon. Unavailable locations appear disabled with a red status label.

Your last selected location and path are remembered and restored when you return to the page.

### Navigating folders

- Click a folder row in the table to navigate into it.
- Use the breadcrumb trail above the table to navigate back to any parent folder.
- Click the **Copy Path** button (clipboard icon next to the breadcrumbs) to copy the current path.

### Searching

The search bar filters the file listing. Two search modes are available via the toggle next to the search field:

- **Prefix** — Matches files whose names start with the search text. For S3 locations with 3+ characters entered, this performs a server-side filtered query, which is faster for large buckets.
- **Contains** — Matches files whose names contain the search text anywhere. This is always client-side. For S3 locations, a warning appears if not all pages have been loaded, since the search only covers loaded files.

Search is debounced — results update 300ms after you stop typing.

![browser-view.png](img/browser-view.png)

### Uploading files

Click **Upload** to open the upload modal. You can drag and drop files or folders onto the drop zone, or click to open a file picker. Folder uploads preserve the directory structure.

Each file shows its upload status:

- **Pending** — Queued, not yet started
- **Uploading** — Transfer in progress
- **Done** — Upload completed successfully
- **Error** — Upload failed; the reason is shown below the file, and the other files are still uploaded
- **Cancelled** — Upload was cancelled by the user. The text below the file says whether it was stored (see below)

Files are uploaded one after the other. Files that you add during an upload are put at the end of the list. If the list already contains a file with the same name and folder that is not uploaded yet, the second one is not uploaded, and the window says so.

With more than 100 files, the window shows 100 of them, with the failed ones first. Click **Show more** below the list to see more.

If the server is busy, the window says that it is waiting, and the upload continues by itself.

A file is stored completely or not at all. The storage backend refuses files over 20 GB, for both S3 and PVC locations, or over the value (in whole GB) of its `MAX_FILE_SIZE_GB` environment variable. To change it, set this variable in the `brewet-storage-backend` Deployment of the project, for example with `oc set env deployment/brewet-storage-backend MAX_FILE_SIZE_GB=50`. This is not a size that uploads from the browser are sure to reach: other components between the browser and the storage backend can have lower size or time limits. An upload to a PVC never replaces a file that already has the same name.

While a file is being uploaded to a PVC, it is kept in the destination folder under a hidden name (`.brewet-upload-<id>.tmp`). If the storage backend is stopped at that moment, this file stays there. It appears in the file listing after an hour and can be deleted.

Click **Cancel Upload** to abort all remaining uploads. The file in progress may already have been received completely; the window then says "Stored before the upload was cancelled". It says "it may have been stored" if it cannot be sure: for example if the storage does not answer in time or answers with an error, or if the project's storage backend is older than the plugin. Check the file listing then. To cancel a single file, click the **X** next to it. The modal cannot be closed while uploads are active. If you go back in the browser, the uploads go on, and the modal opens again with them in the Storage Browser. If you close or reload the browser page, they end; the browser asks before. When you close the modal after uploads finish, the file listing refreshes automatically. It also refreshes when all uploads have ended or were cancelled.

![upload.png](img/upload.png)

Note: some files in above screenshot are not uploaded because of the [extension filtering](#file-types).

### Creating folders

Click **Create Folder** and enter a name. Naming rules depend on the storage type:

- **S3** — Letters, numbers, and `! . _ * ' ( ) -` are allowed.
- **PVC** — Letters, numbers, periods, underscores, and hyphens are allowed.

Slashes and the names `.` and `..` are not allowed in either case.

### Downloading files

Click the download icon in a file's action column to download it. Downloads are only available for files, not folders.

### Previewing files

Click a file row or the eye icon to open a preview in a modal. Supported file types include:

| Category | Extensions |
|---|---|
| Images | `.png`, `.jpg`, `.jpeg`, `.gif`, `.bmp`, `.webp`, `.svg`, `.ico` |
| JSON | `.json`, `.jsonl`, `.geojson` |
| YAML | `.yaml`, `.yml` |
| Markdown | `.md`, `.mdx`, `.markdown` |
| Code | `.js`, `.jsx`, `.ts`, `.tsx`, `.py`, `.rb`, `.go`, `.rs`, `.java`, `.c`, `.cpp`, `.h`, `.cs`, `.swift`, `.kt`, `.scala`, `.r`, `.sql`, `.html`, `.css`, `.scss`, `.xml`, `.toml` |
| Text | `.txt`, `.log`, `.csv`, `.tsv`, `.ini`, `.cfg`, `.conf`, `.sh`, `.bash`, `.env`, `Makefile`, `Dockerfile` |

Text and code files display in a code block with a **Copy to clipboard** button. JSON files are pretty-printed. Images render inline. Unsupported file types show a message suggesting you download the file to view it.

The preview modal includes a **Download** button in the footer.

![file-preview.png](img/file-preview.png)

### Deleting files and folders

Click the trash icon on a file or folder row. A confirmation modal requires you to type the exact name of the item before the delete button becomes active. For folders, a warning notes that all contents will be permanently deleted.

Deleting a file removes only that file. On a PVC, an item can be a symbolic link to another file or folder, as in the cache folders of HuggingFace. The confirmation modal then says so, and only the link is deleted, not what it points to. If some files of a folder cannot be deleted, for example because access is denied, an error shows how many were deleted and why the rest were not.

### Multi-select and bulk actions

Use the checkboxes in the leftmost column to select multiple files. A select-all checkbox in the header toggles all items on the current page. When items are selected, a bulk action bar appears with:

- **Transfer to...** — Opens the transfer modal to move or copy the selected files to another location.
- **Delete Selected** — Opens a bulk delete confirmation. For multiple items, type the word "confirm" to proceed.
- **Clear Selection** — Deselects all items.

### Pagination

File listings are paginated. When more files are available beyond the current page, a **Load More** button appears at the bottom of the table. Click it to fetch the next page and append the results. The page size is configurable in Settings (default: 100 files per page).

## HuggingFace Import

Import models from the HuggingFace Hub directly into your current storage location.

### Starting an import

Click **Import from HuggingFace** in the Storage Browser toolbar to open the import modal.

- **Model ID** (required) — The HuggingFace repository identifier in `owner/model` format (e.g., `meta-llama/Llama-2-7b`).
- **HuggingFace Token** (optional) — Required for gated models. If you have already saved a token in Settings, it is pre-filled.
- **Exclude file extensions** — Comma-separated list of extensions to skip (e.g., `.onnx, .bin`). Files with these extensions will not be downloaded.

Files are imported into the currently selected location and folder path. Files that already exist there are replaced.

### Progress tracking

After clicking **Import**, the modal switches to a progress view:

- An overall progress bar shows completed files out of total files.
- Each file has its own row with status (pending, downloading, uploading, completed, failed) and progress bars: a blue bar for download progress and a green bar for upload-to-S3 progress.

### Cancelling an import

Click **Cancel Import** to stop the process. After cancellation, you can choose to **Keep Files** (retain whatever was already imported) or **Delete Files** (remove the files that this import added). Files that the import has replaced are never deleted, and their earlier version cannot be restored. A file that was not complete yet leaves the earlier version as it was.

You can also close the modal while an import is in progress — the import continues in the background on the server.

![model-download.png](img/model-download.png)

## Transfers

Transfer files between storage locations — for example, from an S3 bucket to a PVC mount, or between two S3 buckets.

### Starting a transfer

Select one or more files in the Storage Browser, then click **Transfer to...**. The transfer modal opens with three steps.

#### Step 1: Destination

A summary of the source files is shown at the top. Select a destination location from the dropdown (all locations except the source are listed). Browse into a specific destination folder using the folder list and breadcrumbs.

Toggle **Remove source files after transfer (move)** to control whether the source files are deleted after a successful transfer. This is checked by default (move semantics). Uncheck it to copy instead.

Moving a folder also removes the source folders that are empty afterwards. A folder stays if it holds something that was not moved, or that was added meanwhile. Empty subfolders are transferred too; in S3, an empty object named `.s3keep` stands for an empty folder. One transfer can hold up to 100,000 files.

Symbolic links on a PVC are transferred as follows:

- A selected link to a file is copied as a normal file with the content it points to. A move then removes only the link.
- A selected link to a folder is reported as failed. Open the folder it points to and select its content instead.
- Links inside a selected folder are left out, and stay where they are.
- When a file overwrites a link at the destination, the file that the link points to gets the new content. A link that leads nowhere is replaced by the file.

![transfer-select.png](img/transfer-select.png)

#### Step 2: Conflict resolution

This step only appears if any of the selected files already exist at the destination, or if Brewet could not check that, for example because it is not allowed to read there. A list of conflicting files is shown with their source and destination sizes. Choose a resolution strategy:

- **Overwrite existing files** — Replace destination files with source files. A replaced file cannot be restored, even if you cancel the transfer.
- **Skip conflicting files** — Leave existing destination files untouched and only transfer non-conflicting files.
- **Rename with suffix** — Add a numeric suffix to transferred files (e.g., `model_1.safetensors`).

With **Skip** and **Rename**, a file is not transferred if Brewet still cannot check whether it exists at the destination.

If this step does not appear, nothing is replaced: a file that appears at the destination after the check is skipped. The window then stays open at the end and lists it.

A folder cannot be moved or copied into itself or one of its subfolders.

![transfer-conflicts.png](img/transfer-conflicts.png)

#### Step 3: Progress

A progress bar shows the number of files transferred and total bytes. The currently transferring file is displayed. If any files fail, a failure count appears, and the reason for each one is shown at the end. A failed file or folder, for example one that Brewet is not allowed to read, stays in its source location, and the other files are still transferred.

If somebody changes a file while it is being moved, its source is kept, and the file is listed as copied but changed meanwhile. The copy may hold either version. On a PVC, this also applies when only the permissions or the date of the file change. If the S3 service sends no ETags, Brewet compares size and date instead, and does not notice a change that keeps the size and happens within the same second.

Click **Cancel Transfer** to stop the process, or close the modal to let the transfer continue in the background. When the transfer ends, the Storage Browser file listing refreshes automatically, also if you have closed the modal but not the page.

When you cancel a move, files that were already moved stay at the destination, because their source is gone. This transfer does not remove the other files from the source, and copies already made of them are removed from the destination. The dialog lists which files were moved and which were not. If it could not confirm whether a source file was removed, the copy at the destination is kept: check both locations.

When you cancel a copy, the files already copied are removed from the destination. The dialog tells you if some copies could not be removed. With an S3 service that sends no ETags, copies stay in S3, because Brewet cannot tell whether somebody has replaced them.

After a cancel, files that were at the destination before are never removed. Files that the transfer had already replaced stay as they are: the earlier version cannot be restored. A copy that was changed since then stays too.

On a PVC, a file is written under a hidden name (`.brewet-upload-<id>.tmp`) and gets its real name when it is complete. A transfer that is cancelled or fails partway therefore leaves the earlier version of the file intact, and no partial file. Replacing a file needs enough free space for both versions.

A file that another transfer or import is using waits until that one is done. The other files continue meanwhile.

If the dialog says that the project runs an older storage backend, it cannot tell which files may be removed, and removes nothing. Update the storage backend as described in [Updating the storage backend](#updating-the-storage-backend).

## Storage Management

The Storage Management page provides an overview of all storage locations in the selected project.

### Locations table

The table lists all S3 buckets and PVC-mounted directories with columns for type, name, creation date, and status. Click any column header to sort. Use the search field to filter by name.

Click a row to navigate directly to the Storage Browser for that location.

![storage-management.png](img/storage-management.png)

### Creating an S3 bucket

Click **Create Bucket** and enter a name. S3 bucket naming rules apply:

- 3–63 characters long
- Starts and ends with a letter or number
- Only lowercase letters, numbers, hyphens, and periods
- No consecutive periods or period-hyphen combinations
- Must not look like an IP address

### Deleting an S3 bucket

Click the trash icon on an S3 bucket row. A confirmation dialog requires you to type the bucket name. All objects in the bucket will be permanently deleted. PVC locations cannot be deleted from this page — manage them through OpenShift directly.

## Settings

The Settings page has six tabs for configuring the storage backend. Settings modified here are applied immediately to the running backend. Non-S3 settings (HuggingFace, proxy, performance) are also persisted to a Kubernetes Secret so they survive container restarts. S3 settings are loaded from your Data Connection and are in-memory only — to change them permanently, update the Data Connection in the RHOAI dashboard.

### S3 Storage

Configure the S3 connection used by the storage backend:

- **Endpoint URL** — The S3-compatible endpoint (e.g., your MinIO or AWS S3 URL).
- **Access Key ID** and **Secret Access Key** — Your S3 credentials. The secret key is masked by default; click the eye icon to reveal it.
- **Region** — The S3 region (e.g., `us-east-1`).
- **Default Bucket** — An optional default bucket to select when opening the Storage Browser.

Click **Save** to apply the settings. Click **Test Connection** to verify that the credentials and endpoint are valid — a success or failure message appears.

![settings-panel.png](img/settings-panel.png)

### HuggingFace

Set the API token used for HuggingFace imports:

- **API Token** — Your HuggingFace access token (starts with `hf_`). Required for downloading gated models.

Click **Test Connection** to validate the token — on success, the token's display name is shown.

### Proxy

Configure HTTP/HTTPS proxies for outbound connections (S3, HuggingFace):

- **HTTP Proxy** — Proxy URL for HTTP connections.
- **HTTPS Proxy** — Proxy URL for HTTPS connections.
- **No Proxy** — Hosts to reach directly, without the proxy.
- **Test URL** — A URL to test proxy connectivity against (only used for the test, not saved). The test always goes through the proxy, even if **No Proxy** lists the host.

Both addresses must be `http://` or `https://` URLs, such as `http://proxy:8080`. Percent-encode special characters in a user name or password. Other addresses cannot be saved. If the Secret already holds one, the requests that need that proxy fail with "The proxy address is not valid" until you correct it here; hosts reached directly keep working.

These are always reached directly, so they need no entry in **No Proxy**:

- `localhost`, `127.0.0.0/8`, and `::1`.
- Services inside the cluster: `service.project.svc`, names under `.cluster.local`, and a service name alone, without a dot. The shorter form `service.project` looks like a public domain, so it does need an entry.

Separate the entries of **No Proxy** with commas or spaces:

| Entry | Reached directly |
|---|---|
| `example.com`, `.example.com`, `*.example.com` | `example.com` and all its subdomains (case is ignored) |
| `10.1.2.3`, `fd00::1` | That IP address |
| `10.0.0.0/8`, `fd00::/8` | IP addresses in the range |
| `example.com:9000`, `[fd00::1]:9000` | Only that port (80 or 443 if the URL names none) |
| `*` | Everything |

Host names are not resolved: an address or range matches only a URL written with an IP address. Other wildcards, such as `10.*`, are not supported.

The list applies to S3, HuggingFace, and each redirect of a HuggingFace download. It is saved as `NO_PROXY` in the `brewet-storage-backend-settings` Secret, next to `HTTP_PROXY` and `HTTPS_PROXY`. If the container also has a `no_proxy` variable, its entries are added to the list. A storage backend older than this setting ignores it; update its image to use it.

### Transfer Controls

Control how many file transfers run in parallel:

- **Max Concurrent Transfers** — A slider from 1 to 20 (default: 2). Higher values speed up bulk transfers but use more memory and network bandwidth.

![transfer-control.png](img/transfer-control.png)

### Pagination

Control how many files are loaded per page in the Storage Browser:

- **Max Files Per Page** — A slider from 10 to 1000 (default: 100). Higher values show more files at once but increase load times for large directories.

### File Types

Control which file extensions are allowed or blocked for uploads. By default, Brewet allows common ML, data, text, archive, image, audio/video, notebook, document, and web file types, and blocks executable and script file types (except Python).

- **Allowed file extensions** — A comma-separated list of extensions that can be uploaded (e.g., `.safetensors, .bin, .py, .csv, .json`). Only files matching this list are accepted.
- **Blocked file extensions** — A comma-separated list of extensions that are always rejected (e.g., `.exe, .dll, .sh`). Blocked extensions take priority over allowed extensions.

Both fields support glob/wildcard patterns:

- `.p*` matches any extension starting with `.p` (e.g., `.py`, `.pl`, `.php`)
- `*` matches any extension (effectively disabling the restriction)

Leave both fields empty to use the built-in defaults. Settings are persisted and survive container restarts.
