# Deploying the Plugin on OpenShift

This guide walks through deploying the plugin on an OpenShift cluster that already has the Red Hat OpenShift AI (RHOAI) Dashboard running.

## Prerequisites

- **Helm** — to install the plugin chart
- **`oc` CLI** — logged in to the target OpenShift cluster
- **Access to `redhat-ods-applications`** — typically requires cluster-admin, since you need to modify the dashboard's Deployment

> **ODH vs RHOAI:** This guide uses the RHOAI dashboard namespace `redhat-ods-applications` and deployment name `rhods-dashboard`. If you are running the Open Data Hub (ODH) upstream distribution instead, substitute `opendatahub` for the namespace and `odh-dashboard` for the deployment name throughout.

---

## 1. Install the Plugin

Install directly from the OCI registry — no need to clone the repo:

```bash
helm install brewet oci://quay.io/rh-ai-community-plugins/brewet-chart \
  --version 0.1.2 \
  --namespace cp-brewet \
  --create-namespace
```

Or, from a local checkout of the repository:

```bash
helm install brewet chart/ \
  --namespace cp-brewet \
  --create-namespace
```

This creates:

- A **Deployment** and **Service** (`brewet`) serving the plugin's static assets (including `remoteEntry.js`) via Nginx on port 8080
- A **BFF Deployment** and **Service** (`brewet-bff`) running the plugin's backend service on port 3000 (enabled by default)

### Overriding Defaults

Pass `--set` flags to customize the installation:

```bash
helm install brewet oci://quay.io/rh-ai-community-plugins/brewet-chart \
  --version 0.1.2 \
  --namespace cp-brewet \
  --create-namespace \
  --set replicaCount=2
```

To deploy the frontend only (no BFF):

```bash
helm install brewet oci://quay.io/rh-ai-community-plugins/brewet-chart \
  --version 0.1.2 \
  --namespace cp-brewet \
  --create-namespace \
  --set bff.enabled=false
```

See [Helm Chart Reference](#helm-chart-reference) for the full list of configurable values.

---

## 2. Register with the RHOAI Dashboard

The dashboard discovers plugins through the `MODULE_FEDERATION_CONFIG` environment variable on its Deployment. You need to append this plugin's entry to that configuration.

### Frontend Only

If you deployed without the BFF (or want to register the frontend first), use this configuration:

```bash
oc get configmap federation-config \
  -n redhat-ods-applications \
  -o jsonpath='{.data.module-federation-config\.json}' \
| python3 -c "
import json, sys
config = json.load(sys.stdin)
config.append({
  'name': 'brewet',
  'backend': {
    'remoteEntry': '/remoteEntry.js',
    'authorize': False,
    'tls': False,
    'service': {
      'name': 'brewet',
      'namespace': 'cp-brewet',
      'port': 8080
    }
  }
})
print(json.dumps(config))
" > /tmp/mf-config-extended.json

oc set env deployment/rhods-dashboard \
  -n redhat-ods-applications \
  "MODULE_FEDERATION_CONFIG=$(cat /tmp/mf-config-extended.json)"
```

### Frontend + BFF

If you deployed with the BFF enabled, add a `proxyService` entry so the dashboard proxies API requests to the BFF service:

```bash
oc get configmap federation-config \
  -n redhat-ods-applications \
  -o jsonpath='{.data.module-federation-config\.json}' \
| python3 -c "
import json, sys
config = json.load(sys.stdin)
config.append({
  'name': 'brewet',
  'backend': {
    'remoteEntry': '/remoteEntry.js',
    'authorize': False,
    'tls': False,
    'service': {
      'name': 'brewet',
      'namespace': 'cp-brewet',
      'port': 8080
    }
  },
  'proxyService': [{
    'path': '/brewet/api',
    'pathRewrite': '/api',
    'authorize': True,
    'tls': False,
    'service': {
      'name': 'brewet-bff',
      'namespace': 'cp-brewet',
      'port': 3000
    }
  }]
})
print(json.dumps(config))
" > /tmp/mf-config-extended.json

oc set env deployment/rhods-dashboard \
  -n redhat-ods-applications \
  "MODULE_FEDERATION_CONFIG=$(cat /tmp/mf-config-extended.json)"
```

The `proxyService` entry tells the dashboard to forward requests from `/brewet/api/*` to the BFF service, rewriting the path to `/api/*` and forwarding the user's Bearer token (`authorize: true`).

### Why `MODULE_FEDERATION_CONFIG` Instead of the ConfigMap?

The RHOAI operator reconciles the `federation-config` ConfigMap, which means direct edits to it may be reverted. Setting the environment variable on the Deployment overrides the ConfigMap value and survives operator reconciliation.

New dashboard pods roll out automatically after the environment variable is set. After roughly two minutes, reload the RHOAI Dashboard in your browser to see the plugin's sidebar entries.

---

## 3. Verify

### Check registration

Confirm the plugin appears in the dashboard's federation config:

```bash
oc set env deployment/rhods-dashboard -n redhat-ods-applications --list \
  | grep MODULE_FEDERATION_CONFIG \
  | python3 -c "
import json, sys
data = json.loads(sys.stdin.read().split('=', 1)[1])
for entry in data:
    name = entry['name']
    has_proxy = bool(entry.get('proxyService'))
    print(f'  {name}' + (' (+ BFF proxy)' if has_proxy else ''))
"
```

### Check pods

Verify the plugin pods are running:

```bash
oc get pods -n cp-brewet
```

You should see pods for `brewet` (and `brewet-bff` if BFF is enabled), all in `Running` status.

### Check the dashboard

Open the RHOAI Dashboard in your browser. You should see the plugin's pages in the sidebar.

---

## Uninstalling

### 1. Remove from the dashboard federation config

Retrieve the current config, remove the `brewet` entry, and re-apply:

```bash
oc get configmap federation-config \
  -n redhat-ods-applications \
  -o jsonpath='{.data.module-federation-config\.json}' \
| python3 -c "
import json, sys
config = json.load(sys.stdin)
config = [e for e in config if e.get('name') != 'brewet']
print(json.dumps(config))
" > /tmp/mf-config-reduced.json

oc set env deployment/rhods-dashboard \
  -n redhat-ods-applications \
  "MODULE_FEDERATION_CONFIG=$(cat /tmp/mf-config-reduced.json)"
```

### 2. Uninstall the Helm release

```bash
helm uninstall brewet -n cp-brewet
oc delete namespace cp-brewet   # optional: remove the namespace entirely
```

---

## Helm Chart Reference

Key values in `chart/values.yaml`:

| Parameter | Default | Description |
|---|---|---|
| `image.repository` | `quay.io/rh-ai-community-plugins/brewet` | Frontend container image |
| `image.tag` | `""` (defaults to appVersion) | Frontend image tag |
| `image.pullPolicy` | `IfNotPresent` | Image pull policy |
| `replicaCount` | `1` | Frontend replicas |
| `service.type` | `ClusterIP` | Frontend Service type |
| `service.port` | `8080` | Frontend Service port |
| `resources.requests.cpu` | `50m` | Frontend CPU request |
| `resources.requests.memory` | `64Mi` | Frontend memory request |
| `resources.limits.cpu` | `100m` | Frontend CPU limit |
| `resources.limits.memory` | `128Mi` | Frontend memory limit |
| `bff.enabled` | `true` | Deploy the BFF service |
| `bff.image.repository` | `quay.io/rh-ai-community-plugins/brewet-bff` | BFF container image |
| `bff.image.tag` | `""` (defaults to appVersion) | BFF image tag |
| `bff.service.port` | `3000` | BFF Service port |
| `bff.rateLimit.uploadsPerMinute` | `30000` | Files that can be uploaded per minute (see [Request Limits](#request-limits)) |
| `bff.rateLimit.requestsPerMinute` | `6000` | All other requests per minute |
| `bff.resources.requests.cpu` | `100m` | BFF CPU request |
| `bff.resources.requests.memory` | `128Mi` | BFF memory request |
| `bff.resources.limits.cpu` | `200m` | BFF CPU limit |
| `bff.resources.limits.memory` | `256Mi` | BFF memory limit |

For the complete list, see [`chart/values.yaml`](../../chart/values.yaml).

### Request Limits

The BFF limits how many requests it accepts per minute, so that one client that sends requests in a loop cannot take the whole service. Normal use does not reach the limits.

- They apply per project, client address and BFF pod. The dashboard's proxy can hide the users' addresses, and then **all users of a project share the same limits**. Set them for all of them together.
- Uploads are counted apart, because the UI sends one request per file: a folder of 5,000 files makes 5,000 requests.
- Over a limit, the BFF answers `429` with a `Retry-After` header. The upload window then waits and continues by itself.

Without the chart, set the environment variables `RATE_LIMIT_UPLOAD_MAX` and `RATE_LIMIT_MAX` on the BFF. `RATE_LIMIT_WINDOW_MS` changes the period, from 1,000 to 3,600,000 ms (default 60,000). A value that cannot be used is reported in the BFF's log, and the default is used instead.

### Long Uploads

The BFF does not limit how long an upload takes, as long as data keeps arriving. It ends an upload that brings less than 16 KiB in a minute. The dashboard and the OpenShift router in front of the BFF have their own limits.
