export interface K8sMetadata {
  name: string;
  namespace: string;
  uid?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  creationTimestamp?: string;
}

export interface DataConnection {
  metadata: K8sMetadata;
  data?: Record<string, string>;
}

export interface PersistentVolumeClaim {
  metadata: K8sMetadata;
  spec?: {
    accessModes?: string[];
    resources?: {
      requests?: {
        storage?: string;
      };
    };
    storageClassName?: string;
    volumeMode?: string;
  };
  status?: {
    phase?: string;
    capacity?: {
      storage?: string;
    };
  };
}

export interface ContainerSettings {
  hfToken?: string;
  httpProxy?: string;
  httpsProxy?: string;
  /** Absent if never set, which leaves the NO_PROXY of the container alone */
  noProxy?: string;
  maxConcurrentTransfers?: number;
  maxFilesPerPage?: number;
  allowedFileExtensions?: string;
  blockedFileExtensions?: string;
}

export interface ContainerConfig {
  dataConnection: DataConnection | null;
  pvcMounts: PvcMount[];
  settings?: ContainerSettings;
}

export interface CreateResourceResult {
  resource: string;
  success: boolean;
  error?: string;
  /** Left by an earlier setup, and used again */
  existed?: boolean;
  /** The saved settings are read by a new pod, so a running one does not need them */
  newPod?: boolean;
  /** The saved Deployment has no pods, until it is started */
  isStopped?: boolean;
  /** Of the saved Deployment, to tell it from the one read before */
  generation?: number;
  /** No clear answer came, so that it may have been written all the same */
  unclear?: boolean;
}

/** A form saved for an existing container: only the values marked as edited are written */
export interface ContainerUpdate extends ContainerConfig {
  edited: {
    dataConnection?: boolean;
    /** Names of the PVCs that were selected, deselected or given another path */
    pvcs?: string[];
    settings?: (keyof ContainerSettings)[];
  };
  /** Names of the Data Connections of the project, to tell them from other Secrets in use */
  dataConnectionNames: string[];
}

export interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: unknown;
}

export interface EnvFromSource {
  secretRef?: { name: string; optional?: boolean };
  [field: string]: unknown;
}

export interface Volume {
  name: string;
  persistentVolumeClaim?: { claimName: string; readOnly?: boolean };
  [field: string]: unknown;
}

export interface VolumeMount {
  name: string;
  mountPath: string;
  [field: string]: unknown;
}

export interface Container {
  name: string;
  image?: string;
  env?: EnvVar[];
  envFrom?: EnvFromSource[];
  volumeMounts?: VolumeMount[];
  [field: string]: unknown;
}

export interface PodSpec {
  containers: Container[];
  initContainers?: Container[];
  volumes?: Volume[];
  [field: string]: unknown;
}

export interface DeploymentStrategy {
  type?: string;
  rollingUpdate?: { maxSurge?: number | string; maxUnavailable?: number | string } | null;
}

export interface Deployment {
  metadata: K8sMetadata & { resourceVersion?: string; generation?: number };
  spec: {
    replicas?: number;
    paused?: boolean;
    strategy?: DeploymentStrategy;
    template: { spec: PodSpec; [field: string]: unknown };
    [field: string]: unknown;
  };
  /** Counts of zero are absent */
  status?: {
    observedGeneration?: number;
    replicas?: number;
    updatedReplicas?: number;
    readyReplicas?: number;
    conditions?: Array<{ type: string; status: string; reason?: string }>;
    [field: string]: unknown;
  };
  [field: string]: unknown;
}

export interface PvcMount {
  pvc: PersistentVolumeClaim;
  mountPath: string;
}
