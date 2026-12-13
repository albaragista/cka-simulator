import type { DiagramKind } from '../components/KnowledgeDiagram.tsx';

export interface KnowledgeReference {
  label: string;
  url: string;
  summary: string;
}

export interface ComponentUsage {
  component: string;
  usage: string;
}

export interface TroubleshootingCase {
  issue: string;
  steps: string[];
}

export interface KnowledgeEntry {
  id: string;
  kind: 'fundamental' | 'lab';
  labNumber?: number;
  title: string;
  domain: string;
  diagram: DiagramKind;
  studyCase: string;
  componentsUsage: ComponentUsage[];
  mainCommands: string[];
  helperFlags: string[];
  hintShortcut: string;
  selectorFunctions: string;
  sampleYaml: string;
  impact: string;
  troubleshootingSteps: TroubleshootingCase[];
  references: KnowledgeReference[];
}

export const FUNDAMENTAL_ENTRIES: KnowledgeEntry[] = [
  {
    id: 'fund-architecture',
    kind: 'fundamental',
    title: 'Control Plane & Node Architecture',
    domain: 'Cluster Architecture',
    diagram: 'architecture',
    studyCase: 'Understand how kube-apiserver, etcd, kube-scheduler, controller-manager, kubelet, and container runtime collaborate for every cluster operation.',
    componentsUsage: [
      { component: 'kube-apiserver', usage: 'Central REST gateway; validates, authenticates, authorizes, and persists all API objects to etcd.' },
      { component: 'etcd', usage: 'Consistent distributed key-value store holding entire cluster state (only kube-apiserver talks directly to etcd).' },
      { component: 'kube-scheduler', usage: 'Watches unscheduled Pods (spec.nodeName empty) and assigns them to Nodes via Filter & Score plugins.' },
      { component: 'kube-controller-manager', usage: 'Runs reconciliation loops (Deployment, ReplicaSet, Node, EndpointSlice controllers) to match desired state.' },
      { component: 'kubelet & CRI', usage: 'Node agent that watches PodSpecs assigned to its node and instructs containerd/cri-dockerd to run containers.' },
    ],
    mainCommands: [
      'kubectl get nodes -o wide',
      'kubectl get pods -n kube-system',
      'ls -la /etc/kubernetes/manifests/',
    ],
    helperFlags: [
      '-n kube-system (inspect control plane static pods)',
      '-o wide (view node IPs, OS, kernel, container runtime)',
      '--context=<name> (switch target cluster context)',
    ],
    hintShortcut: 'If kubectl hangs or returns connection refused on 6443, SSH to the control-plane node and inspect static pods with `crictl ps -a` and `journalctl -u kubelet -n 50`.',
    selectorFunctions: 'Static pods are managed directly by kubelet on each node via /etc/kubernetes/manifests/*.yaml; control-plane pods carry labels like component=kube-apiserver.',
    sampleYaml: `apiVersion: v1
kind: Pod
metadata:
  name: kube-apiserver
  namespace: kube-system
  labels:
    component: kube-apiserver
    tier: control-plane
spec:
  hostNetwork: true
  containers:
  - name: kube-apiserver
    image: registry.k8s.io/kube-apiserver:v1.31.0
    command:
    - kube-apiserver
    - --etcd-servers=https://127.0.0.1:2379`,
    impact: 'Editing a static pod manifest restarts that control-plane component immediately; an invalid YAML manifest can take down the API server until fixed on the node.',
    troubleshootingSteps: [
      {
        issue: 'kubectl connection refused on port 6443',
        steps: [
          'Run `systemctl status kubelet` to confirm kubelet is active.',
          'Run `crictl ps -a | grep kube-apiserver` and `crictl logs <container-id>` to read startup errors.',
          'Check `/etc/kubernetes/manifests/kube-apiserver.yaml` for typos in flags or certificate paths.',
          'Save the corrected manifest; kubelet detects the change and restarts kube-apiserver within ~10–20s.',
        ],
      },
    ],
    references: [
      {
        label: 'Kubernetes Components',
        url: 'https://kubernetes.io/docs/concepts/overview/components/',
        summary: 'Control plane components make global decisions (scheduling) and respond to cluster events; node components (kubelet, kube-proxy, CRI) maintain running pods.',
      },
      {
        label: 'Static Pods',
        url: 'https://kubernetes.io/docs/tasks/configure-pod-container/static-pod/',
        summary: 'Static pods are managed directly by kubelet without the API server; kubelet creates a read-only mirror Pod in kube-apiserver for visibility.',
      },
    ],
  },
  {
    id: 'fund-kubectl',
    kind: 'fundamental',
    title: 'kubectl Imperative Generation & Output Flags',
    domain: 'CKA Core Workflow',
    diagram: 'workloads',
    studyCase: 'Generate valid YAML skeletons in seconds during the exam instead of writing manifests from memory.',
    componentsUsage: [
      { component: '--dry-run=client -o yaml', usage: 'Generates clean API YAML locally without sending it to the cluster—ideal starting template.' },
      { component: 'kubectl explain', usage: 'Offline OpenAPI schema browser for any built-in resource or CRD field.' },
      { component: 'jsonpath / custom-columns', usage: 'Extracts exact fields for sorting, filtering, and scripting outputs.' },
    ],
    mainCommands: [
      'kubectl run <pod> --image=<img> --dry-run=client -o yaml > pod.yaml',
      'kubectl create deployment <name> --image=<img> --replicas=3 --dry-run=client -o yaml',
      'kubectl expose deployment <name> --port=80 --target-port=8080 --type=NodePort',
    ],
    helperFlags: [
      '--dry-run=client -o yaml (generate manifest without applying)',
      '--force --grace-period=0 (immediate pod replacement)',
      '-o jsonpath="{.items[*].metadata.name}" / --sort-by=.metadata.creationTimestamp',
    ],
    hintShortcut: 'Set `export do="--dry-run=client -o yaml"` at the start of your exam terminal, then run `kubectl run p --image=nginx $do > p.yaml` in 2 seconds.',
    selectorFunctions: 'kubectl explain <resource>.<field> --recursive prints exact API schema fields offline during the exam.',
    sampleYaml: `# Generated via: kubectl create deployment web --image=nginx:alpine --replicas=2 --dry-run=client -o yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  replicas: 2
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
      - image: nginx:alpine
        name: nginx`,
    impact: 'Using --dry-run=client avoids syntax errors and saves 3–5 minutes per task compared to hand-writing YAML.',
    troubleshootingSteps: [
      {
        issue: 'kubectl apply fails with "error validating data: unknown field"',
        steps: [
          'Run `kubectl explain <kind>.spec --recursive | grep -C 2 <field>` to verify exact field nesting and casing.',
          'Use `kubectl apply --dry-run=server -f file.yaml` to catch schema/admission errors before mutating cluster state.',
        ],
      },
    ],
    references: [
      {
        label: 'kubectl Quick Reference',
        url: 'https://kubernetes.io/docs/reference/kubectl/quick-reference/',
        summary: 'Covers imperative generators (`run`, `create`, `expose`), JSONPath queries, `--sort-by`, and `rollout` commands.',
      },
      {
        label: 'JSONPath Support',
        url: 'https://kubernetes.io/docs/reference/kubectl/jsonpath/',
        summary: 'Supports `{.items[*].metadata.name}`, range loops, and filter expressions `[?(@.status.phase=="Running")]`.',
      },
    ],
  },
  {
    id: 'fund-selectors',
    kind: 'fundamental',
    title: 'Labels, Label Selectors & Field Selectors',
    domain: 'Core Mechanics',
    diagram: 'networking',
    studyCase: 'Connect Services, Deployments, NetworkPolicies, and kubectl queries to the exact target Pods or Nodes.',
    componentsUsage: [
      { component: 'Labels (metadata.labels)', usage: 'Key/value metadata attached to objects for grouping and selection.' },
      { component: 'matchLabels / matchExpressions', usage: 'Equality-based and set-based (`In`, `NotIn`, `Exists`, `DoesNotExist`) selectors.' },
      { component: 'field-selector', usage: 'Filters objects by resource fields (`status.phase`, `spec.nodeName`, `metadata.namespace`).' },
    ],
    mainCommands: [
      'kubectl get pods -l app=web,env!=dev --show-labels',
      'kubectl get pods --field-selector status.phase=Running',
      'kubectl label pod <name> tier=frontend --overwrite',
    ],
    helperFlags: [
      '-l / --selector (equality =, ==, != and set-based in, notin)',
      '--show-labels (display all labels as a column)',
      '--field-selector (filter by resource fields like spec.nodeName)',
    ],
    hintShortcut: 'Use `kubectl get pods --show-labels` before writing any Service or NetworkPolicy so you never guess label keys.',
    selectorFunctions: 'Services use matchLabels (equality); Deployments, NetworkPolicies, and Jobs support matchLabels + matchExpressions (In, NotIn, Exists, DoesNotExist).',
    sampleYaml: `apiVersion: v1
kind: Service
metadata:
  name: web-svc
spec:
  selector:
    app: web
    tier: frontend
  ports:
  - port: 80
    targetPort: 8080`,
    impact: 'A single typo in a Service or NetworkPolicy selector results in 0 Endpoints or unintended traffic blocking.',
    troubleshootingSteps: [
      {
        issue: 'Service has 0 Endpoints or NetworkPolicy blocks expected traffic',
        steps: [
          'Run `kubectl get pods -n <ns> --show-labels` and compare against `kubectl describe svc <name> -n <ns>`.',
          'Test the selector directly with `kubectl get pods -n <ns> -l <key>=<val>` to confirm it matches the intended Pods.',
        ],
      },
    ],
    references: [
      {
        label: 'Labels and Selectors',
        url: 'https://kubernetes.io/docs/concepts/overview/working-with-objects/labels/',
        summary: 'Labels are non-unique key/value pairs; equality selectors (`=`, `!=`) and set-based selectors (`in`, `notin`) can be combined with commas (AND).',
      },
      {
        label: 'Field Selectors',
        url: 'https://kubernetes.io/docs/concepts/overview/working-with-objects/field-selectors/',
        summary: 'Filter Kubernetes resources by the value of one or more resource fields; supported fields vary by resource type.',
      },
    ],
  },
  {
    id: 'fund-namespaces',
    kind: 'fundamental',
    title: 'Namespaces, Contexts & Resource Scoping',
    domain: 'Cluster Organization',
    diagram: 'security',
    studyCase: 'Operate safely across multiple namespaces and clusters without applying resources to the wrong scope.',
    componentsUsage: [
      { component: 'Namespace', usage: 'Virtual cluster partition isolating namespaced objects (Pods, Services, PVCs, Roles).' },
      { component: 'Cluster-scoped resources', usage: 'Nodes, PVs, StorageClasses, PriorityClasses, ClusterRoles, and CRDs exist outside namespaces.' },
      { component: 'Kubeconfig Context', usage: 'Binds cluster + user + default namespace; switching context targets a different cluster.' },
    ],
    mainCommands: [
      'kubectl config use-context <context>',
      'kubectl config set-context --current --namespace=<ns>',
      'kubectl api-resources --namespaced=true',
    ],
    helperFlags: [
      '-n <namespace> (target specific namespace)',
      '-A / --all-namespaces (query across all namespaces)',
      '--kubeconfig=<path> (use alternate kubeconfig file)',
    ],
    hintShortcut: 'Always run `kubectl config current-context` at the start of every question; never assume you are in the right cluster or namespace.',
    selectorFunctions: 'Nodes, PersistentVolumes, StorageClasses, PriorityClasses, and ClusterRoles are cluster-scoped; Pods, Services, PVCs, and Roles are namespaced.',
    sampleYaml: `apiVersion: v1
kind: Namespace
metadata:
  name: app-prod
  labels:
    env: prod`,
    impact: 'Always verify kubectl config current-context at the start of every CKA question before creating or deleting objects.',
    troubleshootingSteps: [
      {
        issue: 'Resource created but grader says "not found"',
        steps: [
          'Check `kubectl config view --minify` to verify the active context and default namespace.',
          'Run `kubectl get <resource> -A | grep <name>` to see if it was accidentally created in `default` instead of the target namespace.',
        ],
      },
    ],
    references: [
      {
        label: 'Namespaces',
        url: 'https://kubernetes.io/docs/concepts/overview/working-with-objects/namespaces/',
        summary: 'Namespaces provide a scope for names; resource names must be unique within a namespace, not across namespaces.',
      },
      {
        label: 'Configure Access to Multiple Clusters',
        url: 'https://kubernetes.io/docs/tasks/access-application-cluster/configure-access-multiple-clusters/',
        summary: 'Use `kubectl config get-contexts` and `kubectl config use-context` to switch clusters cleanly.',
      },
    ],
  },
];

interface LabSeed {
  labNumber: number;
  title: string;
  domain: string;
  diagram: DiagramKind;
  studyCase: string;
  componentsUsage: ComponentUsage[];
  mainCommands: string[];
  helperFlags: string[];
  hintShortcut: string;
  selectorFunctions: string;
  sampleYaml: string;
  impact: string;
  troubleshootingSteps: TroubleshootingCase[];
  references: KnowledgeReference[];
}

const LAB_SEEDS: LabSeed[] = [
  {
    labNumber: 1,
    title: 'Pod Basics',
    domain: 'Workloads & Scheduling',
    diagram: 'workloads',
    studyCase: 'Create, inspect, exec into, and delete single-container Pods with specific images, ports, and labels.',
    componentsUsage: [
      { component: 'Pod', usage: 'Smallest deployable unit in Kubernetes; wraps one or more containers sharing network IP and storage.' },
      { component: 'containerPort', usage: 'Documents the port the container listens on (required for named targetPorts in Services).' },
    ],
    mainCommands: [
      'kubectl run nginx --image=nginx:alpine --port=80 --labels="app=web"',
      'kubectl get pod nginx -o wide && kubectl describe pod nginx',
      'kubectl logs nginx && kubectl exec -it nginx -- sh',
    ],
    helperFlags: ['--restart=Never / --port=<port> / --env="KEY=VAL"', '--dry-run=client -o yaml (export Pod spec)'],
    hintShortcut: 'Use `kubectl run <name> --image=<img> --port=80 --labels="k=v"` to create a Pod in one command without writing YAML.',
    selectorFunctions: 'metadata.labels attaches key/value pairs used by Services (-l app=web) and NetworkPolicies.',
    sampleYaml: `apiVersion: v1
kind: Pod
metadata:
  name: web-pod
  labels:
    app: web
spec:
  containers:
  - name: nginx
    image: nginx:alpine
    ports:
    - containerPort: 80`,
    impact: 'Pods are ephemeral; if a standalone Pod fails or is evicted, it is not automatically rescheduled without a controller.',
    troubleshootingSteps: [
      {
        issue: 'Pod stuck in ImagePullBackOff or Pending',
        steps: [
          'Run `kubectl describe pod <name>` and read the `Events` table at the bottom.',
          'For `ImagePullBackOff`, verify image name/tag spelling and registry credentials.',
          'For `Pending`, check node resources or taints in the FailedScheduling event message.',
        ],
      },
    ],
    references: [
      {
        label: 'Pods Overview',
        url: 'https://kubernetes.io/docs/concepts/workloads/pods/',
        summary: 'Pods provide shared network namespace (one IP) and shared storage volumes for their containers.',
      },
    ],
  },
  {
    labNumber: 2,
    title: 'Multi-Container Pod (Sidecar Logging)',
    domain: 'Workloads & Scheduling',
    diagram: 'workloads',
    studyCase: 'Run an app container and a sidecar log-streaming container sharing an emptyDir volume inside one Pod.',
    componentsUsage: [
      { component: 'App Container', usage: 'Primary workload writing logs or data to a shared volume path.' },
      { component: 'Sidecar Container', usage: 'Helper container (log shipper, proxy) reading from the same shared volume.' },
      { component: 'emptyDir Volume', usage: 'Pod-scoped ephemeral directory created when the Pod is assigned to a Node.' },
    ],
    mainCommands: [
      'kubectl apply -f sidecar-pod.yaml',
      'kubectl logs <pod> -c <container-name>',
      'kubectl exec -it <pod> -c <container-name> -- cat /var/log/app.log',
    ],
    helperFlags: ['-c <container> (target specific container in logs/exec)', 'emptyDir: {} (shared ephemeral volume scoped to Pod lifetime)'],
    hintShortcut: 'Generate the first container with `kubectl run pod --image=busybox --dry-run=client -o yaml > pod.yaml`, then duplicate the container block and add `volumes` + `volumeMounts`.',
    selectorFunctions: 'volumeMounts[].mountPath binds the shared volume name into each container at its required path.',
    sampleYaml: `apiVersion: v1
kind: Pod
metadata:
  name: sidecar-pod
spec:
  volumes:
  - name: shared-logs
    emptyDir: {}
  containers:
  - name: app
    image: busybox
    command: ["sh", "-c", "while true; do date >> /var/log/app.log; sleep 5; done"]
    volumeMounts:
    - name: shared-logs
      mountPath: /var/log
  - name: sidecar
    image: busybox
    command: ["sh", "-c", "tail -f /var/log/app.log"]
    volumeMounts:
    - name: shared-logs
      mountPath: /var/log`,
    impact: 'Both containers share localhost network and mounted volumes; if either container crashes, kubelet restarts it per restartPolicy.',
    troubleshootingSteps: [
      {
        issue: 'Sidecar cannot find the log file written by the app container',
        steps: [
          'Check that both containers reference the exact same `volumes[].name` in `volumeMounts[].name`.',
          'Verify `mountPath` in both containers matches the file path used by the app command.',
          'Run `kubectl logs <pod> -c <sidecar>` to inspect container-specific errors.',
        ],
      },
    ],
    references: [
      {
        label: 'Sidecar Containers',
        url: 'https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/',
        summary: 'Sidecar containers run alongside the main application container in the same Pod, sharing network and storage.',
      },
      {
        label: 'Shared Volume Between Containers',
        url: 'https://kubernetes.io/docs/tasks/access-application-cluster/communicate-containers-same-pod-shared-volume/',
        summary: 'Mount an `emptyDir` volume in multiple containers at independent `mountPath` locations to share files.',
      },
    ],
  },
  {
    labNumber: 3,
    title: 'ConfigMap and Secret',
    domain: 'Workloads & Scheduling',
    diagram: 'workloads',
    studyCase: 'Decouple configuration and sensitive credentials from container images using envFrom, valueFrom, and volume mounts.',
    componentsUsage: [
      { component: 'ConfigMap', usage: 'Stores non-confidential key-value pairs or config files.' },
      { component: 'Secret', usage: 'Stores base64-encoded sensitive data (passwords, tokens, TLS certs).' },
    ],
    mainCommands: [
      'kubectl create configmap app-cfg --from-literal=ENV=prod',
      'kubectl create secret generic db-sec --from-literal=PASS=s3cr3t',
      'kubectl exec <pod> -- env',
    ],
    helperFlags: ['--from-literal=K=V / --from-file=<path>', 'envFrom / configMapKeyRef / secretKeyRef'],
    hintShortcut: 'Use `kubectl create secret generic` with `--from-literal` instead of manually base64-encoding values in YAML.',
    selectorFunctions: 'spec.volumes[].configMap.name or secret.secretName mounts keys as files inside the container.',
    sampleYaml: `apiVersion: v1
kind: Pod
metadata:
  name: cfg-pod
spec:
  containers:
  - name: app
    image: busybox
    command: ["sleep", "3600"]
    envFrom:
    - configMapRef:
        name: app-cfg
    env:
    - name: DB_PASS
      valueFrom:
        secretKeyRef:
          name: db-sec
          key: PASS`,
    impact: 'Mounted ConfigMap/Secret files update eventually on change, whereas env vars require a Pod restart to pick up new values.',
    troubleshootingSteps: [
      {
        issue: 'Pod stuck in CreateContainerConfigError',
        steps: [
          'Run `kubectl describe pod <name>` to see which ConfigMap or Secret key is missing.',
          'Verify the ConfigMap/Secret exists in the exact same namespace as the Pod.',
        ],
      },
    ],
    references: [
      {
        label: 'ConfigMaps',
        url: 'https://kubernetes.io/docs/concepts/configuration/configmap/',
        summary: 'Inject ConfigMaps as command-line args, environment variables, or read-only volume files.',
      },
      {
        label: 'Secrets',
        url: 'https://kubernetes.io/docs/concepts/configuration/secret/',
        summary: 'Secrets are stored in etcd and only sent to nodes running Pods that reference them.',
      },
    ],
  },
  {
    labNumber: 4,
    title: 'RBAC (ServiceAccount, Role, RoleBinding)',
    domain: 'Cluster Architecture',
    diagram: 'security',
    studyCase: 'Grant least-privilege API permissions to a ServiceAccount or user within a namespace or cluster-wide.',
    componentsUsage: [
      { component: 'ServiceAccount', usage: 'In-cluster identity used by Pods to authenticate to kube-apiserver.' },
      { component: 'Role / ClusterRole', usage: 'Defines allowed verbs (`get`, `list`, `watch`, `create`) on API groups and resources.' },
      { component: 'RoleBinding / ClusterRoleBinding', usage: 'Binds a Role/ClusterRole to subjects (ServiceAccount, User, Group).' },
    ],
    mainCommands: [
      'kubectl create serviceaccount <sa> -n <ns>',
      'kubectl create role <role> --verb=get,list --resource=pods -n <ns>',
      'kubectl create rolebinding <rb> --role=<role> --serviceaccount=<ns>:<sa> -n <ns>',
      'kubectl auth can-i list pods --as=system:serviceaccount:<ns>:<sa> -n <ns>',
    ],
    helperFlags: ['--verb=get,list,watch / --resource=pods,deployments', '--as=system:serviceaccount:<ns>:<sa> (impersonate to test)'],
    hintShortcut: 'Always test your RBAC with `kubectl auth can-i <verb> <resource> --as=system:serviceaccount:<ns>:<sa> -n <ns>` — it returns `yes` or `no` immediately.',
    selectorFunctions: 'RoleBinding binds subjects (ServiceAccount, User, Group) to a Role (namespaced) or ClusterRole (cluster-scoped).',
    sampleYaml: `apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: pod-reader
  namespace: dev
rules:
- apiGroups: [""]
  resources: ["pods"]
  verbs: ["get", "list", "watch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: read-pods
  namespace: dev
subjects:
- kind: ServiceAccount
  name: app-sa
  namespace: dev
roleRef:
  kind: Role
  name: pod-reader
  apiGroup: rbac.authorization.k8s.io`,
    impact: 'Over-permissive ClusterRoleBindings violate least privilege; always verify with kubectl auth can-i.',
    troubleshootingSteps: [
      {
        issue: 'Pod receives 403 Forbidden from Kubernetes API',
        steps: [
          'Verify `spec.serviceAccountName` on the Pod matches the bound ServiceAccount.',
          'Check `kubectl auth can-i <verb> <resource> --as=system:serviceaccount:<ns>:<sa> -n <ns>`.',
          'Ensure `apiGroups` includes `"apps"` for deployments/statefulsets and `""` for core resources (pods, services).',
        ],
      },
    ],
    references: [
      {
        label: 'Using RBAC Authorization',
        url: 'https://kubernetes.io/docs/reference/access-authn-authz/rbac/',
        summary: 'RBAC is purely additive (no deny rules); Role is namespaced while ClusterRole is cluster-scoped.',
      },
    ],
  },
  {
    labNumber: 5,
    title: 'NetworkPolicy',
    domain: 'Services & Networking',
    diagram: 'networking',
    studyCase: 'Restrict ingress and egress pod traffic using podSelector, namespaceSelector, and ipBlock rules.',
    componentsUsage: [
      { component: 'podSelector', usage: 'Selects which Pods in the policy namespace are protected by this NetworkPolicy.' },
      { component: 'policyTypes', usage: 'Explicitly declares `Ingress`, `Egress`, or both; omitting a type leaves it unrestricted.' },
    ],
    mainCommands: [
      'kubectl get netpol -n <ns>',
      'kubectl describe netpol <name> -n <ns>',
      'kubectl exec <src-pod> -- wget -qO- --timeout=2 http://<svc>',
    ],
    helperFlags: ['policyTypes: [Ingress, Egress]', 'podSelector: {} (matches all pods in the policy namespace)'],
    hintShortcut: 'Watch the dash `-` in `from:`/`to:`: two items with `-` = OR; one `-` with both `namespaceSelector` and `podSelector` = AND.',
    selectorFunctions: 'Objects in ingress[].from[] separated by "-" are ORed; fields inside the same array item (podSelector + namespaceSelector) are ANDed.',
    sampleYaml: `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-web-to-api
  namespace: prod
spec:
  podSelector:
    matchLabels:
      role: api
  policyTypes: ["Ingress"]
  ingress:
  - from:
    - podSelector:
        matchLabels:
          role: web
    ports:
    - protocol: TCP
      port: 8080`,
    impact: 'Once any NetworkPolicy selects a Pod for Ingress or Egress, all non-matching traffic of that type is denied by default.',
    troubleshootingSteps: [
      {
        issue: 'Legitimate traffic times out after applying NetworkPolicy',
        steps: [
          'Check `kubectl get pods -n <ns> --show-labels` to verify pod labels.',
          'If `Egress` is restricted, verify UDP/TCP port 53 to `kube-system` CoreDNS is allowed.',
          'Check indentation of `namespaceSelector` vs `podSelector` (AND vs OR).',
        ],
      },
    ],
    references: [
      {
        label: 'Network Policies',
        url: 'https://kubernetes.io/docs/concepts/services-networking/network-policies/',
        summary: 'NetworkPolicies are additive across all policies selecting a Pod; requires a CNI plugin that enforces policies (e.g., Calico, Cilium).',
      },
    ],
  },
  {
    labNumber: 6,
    title: 'Deployment Rolling Update and Rollback',
    domain: 'Workloads & Scheduling',
    diagram: 'workloads',
    studyCase: 'Update container images zero-downtime, inspect rollout history, and roll back to a previous revision.',
    componentsUsage: [
      { component: 'Deployment', usage: 'Declarative controller managing ReplicaSets and rolling update/rollback revisions.' },
      { component: 'ReplicaSet', usage: 'Maintains the desired count of identical Pod replicas per revision.' },
    ],
    mainCommands: [
      'kubectl set image deployment/<name> <container>=<new-image>',
      'kubectl rollout status deployment/<name>',
      'kubectl rollout history deployment/<name>',
      'kubectl rollout undo deployment/<name> --to-revision=1',
    ],
    helperFlags: ['--to-revision=<n> (rollback to specific revision)', 'maxSurge / maxUnavailable (control rollout pace)'],
    hintShortcut: 'Use `kubectl set image deploy/<name> <container>=<image>` and immediately run `kubectl rollout status deploy/<name>` to watch progress.',
    selectorFunctions: 'spec.selector.matchLabels must match spec.template.metadata.labels and is immutable after creation.',
    sampleYaml: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  replicas: 3
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
      - name: nginx
        image: nginx:1.25`,
    impact: 'Bad images stall at maxUnavailable while keeping old pods serving traffic; rollout undo restores the prior ReplicaSet.',
    troubleshootingSteps: [
      {
        issue: 'Rollout hangs and ProgressDeadlineExceeded appears',
        steps: [
          'Run `kubectl get pods -l app=<name>` to see why new Pods are failing (`ImagePullBackOff`, `CrashLoopBackOff`, readinessProbe).',
          'Run `kubectl rollout undo deployment/<name>` to restore the last working revision.',
        ],
      },
    ],
    references: [
      {
        label: 'Deployments',
        url: 'https://kubernetes.io/docs/concepts/workloads/controllers/deployment/',
        summary: 'Deployments manage stateless Pods via ReplicaSets, supporting paused rollouts, revision history, and zero-downtime updates.',
      },
    ],
  },
  {
    labNumber: 7,
    title: 'StatefulSet Deployment',
    domain: 'Workloads & Scheduling',
    diagram: 'workloads',
    studyCase: 'Deploy stateful workloads requiring stable ordinal pod names (<name>-0, -1), headless Service DNS, and per-pod PVCs.',
    componentsUsage: [
      { component: 'StatefulSet', usage: 'Assigns sticky ordinal identities (`-0`, `-1`, `-2`) and ordered creation/termination.' },
      { component: 'Headless Service', usage: 'Service with `clusterIP: None` providing individual DNS A/AAAA records per Pod.' },
    ],
    mainCommands: [
      'kubectl get sts,pods,pvc -l app=<name>',
      'kubectl scale sts <name> --replicas=3',
      'kubectl exec <sts>-0 -- nslookup <sts>-1.<headless-svc>',
    ],
    helperFlags: ['clusterIP: None (headless Service required by serviceName)', 'volumeClaimTemplates (auto-creates a PVC per ordinal)'],
    hintShortcut: 'Create the headless Service (`clusterIP: None`) with the exact name referenced by `spec.serviceName` in the StatefulSet.',
    selectorFunctions: 'spec.serviceName binds the StatefulSet to its headless Service for stable <pod>.<svc>.<ns>.svc.cluster.local DNS.',
    sampleYaml: `apiVersion: v1
kind: Service
metadata:
  name: db-headless
spec:
  clusterIP: None
  selector:
    app: db
  ports:
  - port: 5432
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: db
spec:
  serviceName: db-headless
  replicas: 2
  selector:
    matchLabels:
      app: db
  template:
    metadata:
      labels:
        app: db
    spec:
      containers:
      - name: db
        image: postgres:16`,
    impact: 'Scaling down a StatefulSet deletes Pods in reverse ordinal order but preserves their PVCs for data safety.',
    troubleshootingSteps: [
      {
        issue: 'StatefulSet stops creating <name>-1',
        steps: [
          'StatefulSets with `OrderedReady` wait for `<name>-0` to become `Ready` before creating `<name>-1`.',
          'Inspect `<name>-0` via `kubectl describe pod <name>-0` (often a Pending PVC or failing readinessProbe).',
        ],
      },
    ],
    references: [
      {
        label: 'StatefulSets',
        url: 'https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/',
        summary: 'StatefulSets guarantee unique network identifiers, persistent storage per ordinal, and ordered deployment/scaling.',
      },
    ],
  },
  {
    labNumber: 8,
    title: 'Node Drain and Cordon',
    domain: 'Cluster Architecture',
    diagram: 'scheduling',
    studyCase: 'Safely take a node out of service for maintenance by marking it unschedulable and evicting workloads.',
    componentsUsage: [
      { component: 'kubectl cordon', usage: 'Marks node `SchedulingDisabled` (adds `NoSchedule` taint) without evicting existing Pods.' },
      { component: 'kubectl drain', usage: 'Cordons the node and gracefully evicts all non-DaemonSet Pods.' },
      { component: 'kubectl uncordon', usage: 'Removes the unschedulable taint so new Pods can schedule onto the node again.' },
    ],
    mainCommands: [
      'kubectl cordon <node>',
      'kubectl drain <node> --ignore-daemonsets --delete-emptydir-data',
      'kubectl uncordon <node>',
    ],
    helperFlags: ['--ignore-daemonsets (skip DaemonSet-managed pods)', '--delete-emptydir-data (allow evicting pods using emptyDir)', '--force (evict standalone pods)'],
    hintShortcut: 'Always include `--ignore-daemonsets --delete-emptydir-data` when draining a node so kube-proxy/CNI DaemonSets do not block the drain.',
    selectorFunctions: 'cordon adds node.kubernetes.io/unschedulable:NoSchedule taint so new Pods avoid the node.',
    sampleYaml: `# No YAML required — node maintenance is imperative:
# 1. kubectl drain worker-1 --ignore-daemonsets --delete-emptydir-data
# 2. Perform OS / kubelet maintenance
# 3. kubectl uncordon worker-1`,
    impact: 'Pods managed by Deployments reschedule onto healthy nodes; standalone Pods are deleted unless recreated manually.',
    troubleshootingSteps: [
      {
        issue: 'kubectl drain refuses with "cannot delete Pods with local storage" or "DaemonSet-managed Pods"',
        steps: [
          'Add `--ignore-daemonsets` for DaemonSet pods.',
          'Add `--delete-emptydir-data` for emptyDir pods (and `--force` only if standalone unmanaged Pods exist).',
        ],
      },
    ],
    references: [
      {
        label: 'Safely Drain a Node',
        url: 'https://kubernetes.io/docs/tasks/administer-cluster/safely-drain-node/',
        summary: 'Draining respects PodDisruptionBudgets (PDBs) and gracefully terminates Pods before node maintenance.',
      },
    ],
  },
  {
    labNumber: 9,
    title: 'kubeadm Cluster Upgrade',
    domain: 'Cluster Architecture',
    diagram: 'troubleshooting',
    studyCase: 'Upgrade control-plane and worker nodes sequentially using kubeadm, kubelet, and kubectl.',
    componentsUsage: [
      { component: 'kubeadm upgrade plan / apply', usage: 'Upgrades static control-plane manifests and core addons on the first control-plane node.' },
      { component: 'kubeadm upgrade node', usage: 'Upgrades kubelet config on worker nodes and secondary control-plane nodes.' },
    ],
    mainCommands: [
      'apt-mark unhold kubeadm && apt-get update && apt-get install -y kubeadm=1.31.x-*',
      'kubeadm upgrade plan && kubeadm upgrade apply v1.31.x',
      'kubeadm upgrade node (on worker nodes)',
      'systemctl daemon-reload && systemctl restart kubelet',
    ],
    helperFlags: ['kubectl drain <node> --ignore-daemonsets (before upgrading node)', 'apt-mark hold kubeadm kubelet kubectl'],
    hintShortcut: 'Order matters: (1) upgrade kubeadm -> (2) `kubeadm upgrade apply/node` -> (3) drain -> (4) upgrade kubelet & kubectl -> (5) restart kubelet -> (6) uncordon.',
    selectorFunctions: 'Control plane must always be upgraded before worker nodes, one minor version at a time.',
    sampleYaml: `# Control plane upgrade sequence:
# apt-mark unhold kubeadm && apt-get update && apt-get install -y kubeadm=1.31.1-1.1
# kubeadm upgrade plan
# kubeadm upgrade apply v1.31.1
# kubectl drain cp-1 --ignore-daemonsets
# apt-mark unhold kubelet kubectl && apt-get install -y kubelet=1.31.1-1.1 kubectl=1.31.1-1.1
# systemctl daemon-reload && systemctl restart kubelet
# kubectl uncordon cp-1`,
    impact: 'Skipping kubelet restart or draining without uncordon leaves the node NotReady or SchedulingDisabled.',
    troubleshootingSteps: [
      {
        issue: 'Node still shows old version in `kubectl get nodes` after kubeadm upgrade',
        steps: [
          'Confirm `kubelet --version` matches the target version.',
          'Run `systemctl daemon-reload && systemctl restart kubelet`.',
          'Check `journalctl -u kubelet -n 50` if kubelet fails to register.',
        ],
      },
    ],
    references: [
      {
        label: 'Upgrading kubeadm clusters',
        url: 'https://kubernetes.io/docs/tasks/administer-cluster/kubeadm/kubeadm-upgrade/',
        summary: 'Step-by-step official procedure for upgrading control-plane and worker nodes one minor version at a time.',
      },
    ],
  },
  {
    labNumber: 10,
    title: 'Static Pod',
    domain: 'Workloads & Scheduling',
    diagram: 'architecture',
    studyCase: 'Run a pod directly on a node via kubelet without API server scheduling by placing a manifest in staticPodPath.',
    componentsUsage: [
      { component: 'staticPodPath', usage: 'Directory watched by kubelet (typically `/etc/kubernetes/manifests`) for Pod YAML files.' },
      { component: 'Mirror Pod', usage: 'Read-only representation in kube-apiserver named `<pod>-<nodeName>`.' },
    ],
    mainCommands: [
      'grep staticPodPath /var/lib/kubelet/config.yaml',
      'kubectl run static-web --image=nginx --dry-run=client -o yaml > /etc/kubernetes/manifests/static-web.yaml',
      'kubectl get pods -A | grep static-web',
    ],
    helperFlags: ['/etc/kubernetes/manifests (default staticPodPath in kubeadm)', 'Pod name gets -<nodeName> suffix in API server mirror pod'],
    hintShortcut: 'Always check `/var/lib/kubelet/config.yaml` for `staticPodPath`—do not assume `/etc/kubernetes/manifests` if the node was customized.',
    selectorFunctions: 'kubelet watches staticPodPath and creates a read-only mirror Pod in kube-apiserver.',
    sampleYaml: `apiVersion: v1
kind: Pod
metadata:
  name: static-web
spec:
  containers:
  - name: web
    image: nginx:alpine
    ports:
    - containerPort: 80`,
    impact: 'kubectl delete pod only deletes the mirror pod momentarily; to remove a static pod permanently, delete its manifest file on the node.',
    troubleshootingSteps: [
      {
        issue: 'Static Pod does not appear after placing YAML file',
        steps: [
          'Verify `staticPodPath` in `/var/lib/kubelet/config.yaml` (or `--pod-manifest-path` in kubelet flags).',
          'Validate the YAML syntax and check `journalctl -u kubelet -n 30` for parse errors.',
        ],
      },
    ],
    references: [
      {
        label: 'Create static Pods',
        url: 'https://kubernetes.io/docs/tasks/configure-pod-container/static-pod/',
        summary: 'Static Pods are bound to one specific node and managed exclusively by kubelet, even when kube-apiserver is absent.',
      },
    ],
  },
  {
    labNumber: 11,
    title: 'Troubleshoot Cluster Components',
    domain: 'Troubleshooting',
    diagram: 'troubleshooting',
    studyCase: 'Diagnose and repair broken kube-apiserver, kube-scheduler, kube-controller-manager, or kubelet services.',
    componentsUsage: [
      { component: 'systemd / kubelet', usage: 'Runs as a host systemd service; manages all node pods and static control-plane pods.' },
      { component: 'crictl', usage: 'CRI CLI used to inspect containers/logs directly when kube-apiserver is down.' },
    ],
    mainCommands: [
      'systemctl status kubelet && journalctl -u kubelet -n 50 --no-pager',
      'crictl ps -a && crictl logs <container-id>',
      'kubectl get events -A --sort-by=.lastTimestamp',
    ],
    helperFlags: ['crictl (inspect containers when kube-apiserver is down)', '/etc/kubernetes/manifests/*.yaml (check image, flags, cert paths)'],
    hintShortcut: 'If `kubectl` fails, check in order: (1) `systemctl status kubelet`, (2) `crictl ps -a`, (3) `/etc/kubernetes/manifests/*.yaml`.',
    selectorFunctions: 'When API server is unreachable, kubectl fails; always fall back to crictl and journalctl on the node.',
    sampleYaml: `# Common control-plane manifest check locations:
# /etc/kubernetes/manifests/kube-apiserver.yaml
# /etc/kubernetes/manifests/kube-controller-manager.yaml
# /etc/kubernetes/manifests/kube-scheduler.yaml
# /etc/kubernetes/manifests/etcd.yaml`,
    impact: 'Fixing a typo in /etc/kubernetes/manifests/ triggers kubelet to recreate the control-plane pod automatically.',
    troubleshootingSteps: [
      {
        issue: 'Pods stuck Pending and kube-scheduler pod is CrashLoopBackOff',
        steps: [
          'Run `kubectl -n kube-system describe pod kube-scheduler-<node>` or `crictl logs`.',
          'Inspect `/etc/kubernetes/manifests/kube-scheduler.yaml` for wrong command/flag/volumeMount paths.',
        ],
      },
    ],
    references: [
      {
        label: 'Troubleshooting Clusters',
        url: 'https://kubernetes.io/docs/tasks/debug/debug-cluster/',
        summary: 'Systematic guide to listing nodes, checking cluster logs, and diagnosing control plane vs node failures.',
      },
    ],
  },
  {
    labNumber: 12,
    title: 'Storage: PV, PVC, and StorageClass',
    domain: 'Storage',
    diagram: 'storage',
    studyCase: 'Provision PersistentVolumes, bind PersistentVolumeClaims, and mount persistent storage into Pods.',
    componentsUsage: [
      { component: 'PersistentVolume (PV)', usage: 'Cluster-scoped storage resource with capacity, accessModes, and reclaimPolicy.' },
      { component: 'PersistentVolumeClaim (PVC)', usage: 'Namespaced request for storage that binds 1:1 to a matching PV.' },
      { component: 'StorageClass', usage: 'Defines dynamic provisioner and volumeBindingMode.' },
    ],
    mainCommands: [
      'kubectl get pv,pvc,sc',
      'kubectl describe pvc <name>',
      'kubectl apply -f pv-pvc-pod.yaml',
    ],
    helperFlags: ['accessModes: ReadWriteOnce | ReadOnlyMany | ReadWriteMany', 'persistentVolumeReclaimPolicy: Retain | Delete'],
    hintShortcut: 'For static PV/PVC binding, ensure `storageClassName`, `accessModes`, and `capacity` (`pv >= pvc`) all match exactly.',
    selectorFunctions: 'PVC binds to a PV when storageClassName, accessModes, and requested capacity <= PV capacity all match.',
    sampleYaml: `apiVersion: v1
kind: PersistentVolume
metadata:
  name: data-pv
spec:
  capacity:
    storage: 1Gi
  accessModes: [ReadWriteOnce]
  storageClassName: manual
  hostPath:
    path: /mnt/data
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: data-pvc
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: manual
  resources:
    requests:
      storage: 1Gi`,
    impact: 'Mismatched storageClassName or accessModes leaves PVC stuck in Pending.',
    troubleshootingSteps: [
      {
        issue: 'PVC stays in Pending',
        steps: [
          'Run `kubectl describe pvc <name>` to see binding events.',
          'Compare `storageClassName`, `accessModes`, and `resources.requests.storage` with `kubectl get pv`.',
        ],
      },
    ],
    references: [
      {
        label: 'Persistent Volumes',
        url: 'https://kubernetes.io/docs/concepts/storage/persistent-volumes/',
        summary: 'Covers static vs dynamic provisioning, access modes (RWO, ROX, RWX), and reclaim policies (Retain, Delete).',
      },
      {
        label: 'Storage Classes',
        url: 'https://kubernetes.io/docs/concepts/storage/storage-classes/',
        summary: 'StorageClasses describe classes of storage and enable dynamic volume provisioning on demand.',
      },
    ],
  },
  {
    labNumber: 13,
    title: 'Helm Install, Upgrade, and Rollback',
    domain: 'Cluster Architecture',
    diagram: 'gitops',
    studyCase: 'Manage packaged Kubernetes applications with Helm repositories, value overrides, upgrades, and rollbacks.',
    componentsUsage: [
      { component: 'Chart / Repo', usage: 'Packaged Kubernetes manifests + default `values.yaml`.' },
      { component: 'Release', usage: 'A running instance of a chart in a specific namespace with revision history.' },
    ],
    mainCommands: [
      'helm repo add <name> <url> && helm repo update',
      'helm install <release> <chart> -n <ns> --create-namespace --set key=val',
      'helm upgrade <release> <chart> -f values.yaml',
      'helm rollback <release> <revision> -n <ns>',
    ],
    helperFlags: ['--dry-run --debug (render templates before installing)', '-f values.yaml / --set k=v', 'helm list -A / helm history <release> -n <ns>'],
    hintShortcut: 'Run `helm show values <chart> > values.yaml` or `helm get values <release> -n <ns>` to see exact overridable keys.',
    selectorFunctions: 'Helm tracks release state in Secrets/ConfigMaps inside the target namespace.',
    sampleYaml: `# Override values.yaml example:
replicaCount: 2
service:
  type: ClusterIP
  port: 80`,
    impact: 'helm uninstall removes all Kubernetes objects created by the release; helm rollback restores a prior revision cleanly.',
    troubleshootingSteps: [
      {
        issue: 'helm upgrade fails or release is stuck in pending-upgrade',
        steps: [
          'Run `helm history <release> -n <ns>` to check revisions.',
          'Run `helm rollback <release> <last-deployed-rev> -n <ns>` to recover.',
          'Use `helm template` or `--dry-run --debug` to inspect rendered YAML before re-upgrading.',
        ],
      },
    ],
    references: [
      {
        label: 'Helm Docs: Using Helm',
        url: 'https://helm.sh/docs/intro/using_helm/',
        summary: 'Covers `helm repo`, `helm search`, `helm install`, `helm upgrade`, `helm rollback`, and `values.yaml` precedence.',
      },
    ],
  },
  {
    labNumber: 14,
    title: 'Kustomize: Base and Overlay',
    domain: 'Cluster Architecture',
    diagram: 'gitops',
    studyCase: 'Customize base Kubernetes manifests for dev/prod environments using Kustomize overlays without templates.',
    componentsUsage: [
      { component: 'base/', usage: 'Shared standard YAML manifests + `kustomization.yaml`.' },
      { component: 'overlays/<env>/', usage: 'Environment-specific patches, `namespace`, `namePrefix`, and `images` overrides.' },
    ],
    mainCommands: ['kubectl kustomize overlays/prod', 'kubectl apply -k overlays/prod'],
    helperFlags: ['-k <dir> (apply or diff a kustomization.yaml directory)', 'namePrefix / namespace / patches / images'],
    hintShortcut: 'Always preview the final output with `kubectl kustomize <overlay-dir>` before running `kubectl apply -k <overlay-dir>`.',
    selectorFunctions: 'kustomization.yaml declares resources, patches, configMapGenerator, and commonLabels.',
    sampleYaml: `apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: prod
namePrefix: prod-
resources:
- ../../base
patches:
- path: replica-patch.yaml`,
    impact: 'commonLabels modifies selectors too—be careful applying it to existing Deployments whose selectors are immutable.',
    troubleshootingSteps: [
      {
        issue: 'kubectl apply -k fails with immutable field selector error',
        steps: [
          'Check if `commonLabels` was added to an existing Deployment; use `labels` with `includeSelectors: false` instead.',
        ],
      },
    ],
    references: [
      {
        label: 'Declarative Management using Kustomize',
        url: 'https://kubernetes.io/docs/tasks/manage-kubernetes-objects/kustomization/',
        summary: 'Built into `kubectl -k`; composes bases and overlays without template syntax.',
      },
    ],
  },
  {
    labNumber: 15,
    title: 'Gateway API (Gateway & HTTPRoute)',
    domain: 'Services & Networking',
    diagram: 'networking',
    studyCase: 'Route HTTP traffic using GatewayClass, Gateway, and HTTPRoute resources instead of legacy Ingress.',
    componentsUsage: [
      { component: 'GatewayClass', usage: 'Cluster-scoped controller template (like IngressClass).' },
      { component: 'Gateway', usage: 'Defines listeners (port, protocol, hostname, TLS) and allowedRoutes.' },
      { component: 'HTTPRoute', usage: 'Attaches to Gateway via `parentRefs` and routes paths/headers to `backendRefs` Services.' },
    ],
    mainCommands: ['kubectl get gatewayclass,gateway,httproute -A', 'kubectl describe httproute <name>'],
    helperFlags: ['parentRefs (binds HTTPRoute to a Gateway listener)', 'backendRefs (routes matched paths/headers to Services + weights)'],
    hintShortcut: 'Check `status.parents[].conditions` on `kubectl describe httproute` — it explicitly tells you if `Accepted` or `ResolvedRefs` failed.',
    selectorFunctions: 'HTTPRoute matches hostnames, path prefixes, headers, and splits traffic across backendRefs by weight.',
    sampleYaml: `apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: web-route
spec:
  parentRefs:
  - name: main-gateway
  rules:
  - matches:
    - path:
        type: PathPrefix
        value: /api
    backendRefs:
    - name: api-svc
      port: 80`,
    impact: 'Requires a Gateway controller installed in the cluster; mismatched sectionName or allowedRoutes prevents route attachment.',
    troubleshootingSteps: [
      {
        issue: 'HTTPRoute not routing traffic (Accepted=False or ResolvedRefs=False)',
        steps: [
          'Inspect `kubectl describe gateway <name>` and `kubectl describe httproute <name>` status conditions.',
          'Verify `parentRefs[].name` and optional `sectionName` match the Gateway listener.',
          'If cross-namespace, ensure a `ReferenceGrant` exists in the backend Service namespace.',
        ],
      },
    ],
    references: [
      {
        label: 'Gateway API Guides',
        url: 'https://gateway-api.sigs.k8s.io/guides/',
        summary: 'Role-oriented routing: infra team manages GatewayClass/Gateway, app teams manage HTTPRoute.',
      },
      {
        label: 'HTTPRoute Spec',
        url: 'https://gateway-api.sigs.k8s.io/api-types/httproute/',
        summary: 'Supports PathPrefix/Exact matching, header matching, traffic splitting (`weight`), and URL rewrites.',
      },
    ],
  },
  {
    labNumber: 16,
    title: 'HorizontalPodAutoscaler (HPA)',
    domain: 'Workloads & Scheduling',
    diagram: 'scheduling',
    studyCase: 'Automatically scale Deployment replicas based on CPU/memory utilization using metrics-server.',
    componentsUsage: [
      { component: 'HorizontalPodAutoscaler', usage: 'Queries metrics-server and adjusts `scaleTargetRef` replicas between `minReplicas` and `maxReplicas`.' },
      { component: 'metrics-server', usage: 'Aggregates Pod CPU/memory usage for `kubectl top` and HPA.' },
    ],
    mainCommands: ['kubectl autoscale deployment <name> --cpu-percent=50 --min=1 --max=5', 'kubectl get hpa -w && kubectl top pods'],
    helperFlags: ['--cpu-percent=<n> / --min=<n> / --max=<n>', 'autoscaling/v2 (supports CPU, memory, custom metrics)'],
    hintShortcut: 'Use `kubectl autoscale deploy <name> --cpu-percent=50 --min=1 --max=5 --dry-run=client -o yaml` to generate HPA v2 YAML fast.',
    selectorFunctions: 'scaleTargetRef points HPA to the target Deployment/StatefulSet; pods MUST have cpu requests set.',
    sampleYaml: `apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: web-hpa
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: web
  minReplicas: 1
  maxReplicas: 5
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 50`,
    impact: 'Without resources.requests.cpu on containers, HPA reports <unknown> and cannot compute utilization.',
    troubleshootingSteps: [
      {
        issue: 'HPA shows TARGETS: <unknown>/50%',
        steps: [
          'Check `kubectl top pods` — if it fails, `metrics-server` is not running or needs `--kubelet-insecure-tls`.',
          'Check the target Deployment Pod template for `resources.requests.cpu`; HPA requires requests to calculate percentage.',
        ],
      },
    ],
    references: [
      {
        label: 'Horizontal Pod Autoscaling',
        url: 'https://kubernetes.io/docs/tasks/run-application/horizontal-pod-autoscale/',
        summary: 'HPA scales pods based on observed CPU/memory utilization relative to requested resources.',
      },
    ],
  },
  {
    labNumber: 17,
    title: 'kubectl debug: Pod and Node Troubleshooting',
    domain: 'Troubleshooting',
    diagram: 'troubleshooting',
    studyCase: 'Attach ephemeral debug containers to distroless/crashing Pods or open a privileged shell on a Node.',
    componentsUsage: [
      { component: 'Ephemeral Container', usage: 'Temporary debug container injected into a running Pod without restarting it.' },
      { component: '--copy-to', usage: 'Clones a crashing Pod with an altered command/image so you can inspect its filesystem.' },
    ],
    mainCommands: [
      'kubectl debug -it <pod> --image=busybox --target=<container>',
      'kubectl debug <pod> -it --copy-to=<debug-pod> --share-processes --image=busybox',
      'kubectl debug node/<node> -it --image=ubuntu',
    ],
    helperFlags: ['--target=<container> (share process namespace)', '--copy-to=<name> (clone crashing pod)'],
    hintShortcut: 'Use `--target=<container>` when debugging a distroless Pod so you can inspect its processes and network.',
    selectorFunctions: 'Ephemeral containers run inside the target Pod network/IPC namespace without restarting the Pod.',
    sampleYaml: `# Imperative only — ephemeral containers are added via kubectl debug:
# kubectl debug -it my-pod --image=busybox:1.36 --target=app`,
    impact: 'Ideal for distroless images that lack sh/curl/nslookup; remember to delete temporary --copy-to or node debug pods afterward.',
    troubleshootingSteps: [
      {
        issue: 'Cannot exec into distroless Pod (`executable file not found`)',
        steps: [
          'Run `kubectl debug -it <pod> --image=busybox --target=<container>` to attach a shell with networking/process tools.',
        ],
      },
    ],
    references: [
      {
        label: 'Debug Running Pods',
        url: 'https://kubernetes.io/docs/tasks/debug/debug-application/debug-running-pod/',
        summary: 'Explains ephemeral containers, `--copy-to` Pod cloning, and `kubectl debug node/<name>`.',
      },
    ],
  },
  {
    labNumber: 18,
    title: 'CRI-dockerd Installation & Configuration',
    domain: 'Cluster Architecture',
    diagram: 'architecture',
    studyCase: 'Configure cri-dockerd as the CRI shim when bridging Docker Engine with kubelet.',
    componentsUsage: [
      { component: 'cri-dockerd', usage: 'gRPC shim implementing Kubernetes CRI on top of Docker Engine.' },
      { component: 'cri-docker.socket', usage: 'Systemd socket exposing `/var/run/cri-dockerd.sock`.' },
    ],
    mainCommands: [
      'systemctl status cri-docker.socket cri-docker.service',
      'crictl --runtime-endpoint unix:///var/run/cri-dockerd.sock ps',
    ],
    helperFlags: ['--cri-socket=unix:///var/run/cri-dockerd.sock', 'systemctl enable --now cri-docker.socket'],
    hintShortcut: 'Always pass `--cri-socket=unix:///var/run/cri-dockerd.sock` if both containerd and cri-dockerd sockets exist on the node.',
    selectorFunctions: 'kubelet communicates with Docker Engine over the cri-dockerd gRPC socket.',
    sampleYaml: `# /etc/crictl.yaml
runtime-endpoint: unix:///var/run/cri-dockerd.sock
image-endpoint: unix:///var/run/cri-dockerd.sock`,
    impact: 'Using the wrong --cri-socket path causes kubeadm/kubelet startup to fail.',
    troubleshootingSteps: [
      {
        issue: 'kubeadm/kubelet fails with "unknown service runtime.v1.RuntimeService"',
        steps: [
          'Verify `systemctl is-active cri-docker.socket cri-docker.service`.',
          'Check `/var/lib/kubelet/kubeadm-flags.env` for `--container-runtime-endpoint=unix:///var/run/cri-dockerd.sock`.',
        ],
      },
    ],
    references: [
      {
        label: 'Container Runtimes',
        url: 'https://kubernetes.io/docs/setup/production-environment/container-runtimes/',
        summary: 'Documents CRI endpoints (`containerd`, `CRI-O`, `cri-dockerd`) and systemd cgroup driver requirements.',
      },
    ],
  },
  {
    labNumber: 19,
    title: 'Classic Ingress',
    domain: 'Services & Networking',
    diagram: 'networking',
    studyCase: 'Expose HTTP/HTTPS Services externally using Ingress path/host rules and an IngressClass.',
    componentsUsage: [
      { component: 'Ingress', usage: 'L7 HTTP/HTTPS routing rules mapping host + path to backend Services.' },
      { component: 'IngressClass', usage: 'Identifies which Ingress controller (`nginx`, etc.) reconciles the Ingress.' },
    ],
    mainCommands: [
      'kubectl create ingress <name> --class=nginx --rule="example.com/app*=app-svc:80"',
      'kubectl get ingress,ingressclass -A',
    ],
    helperFlags: ['pathType: Prefix | Exact | ImplementationSpecific', 'tls[].secretName (HTTPS termination)'],
    hintShortcut: 'Use `kubectl create ingress <name> --class=nginx --rule="host/path*=svc:port" --dry-run=client -o yaml` to generate Ingress YAML.',
    selectorFunctions: 'spec.ingressClassName selects which Ingress controller reconciles the Ingress resource.',
    sampleYaml: `apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: web-ingress
spec:
  ingressClassName: nginx
  rules:
  - host: app.example.com
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: web-svc
            port:
              number: 80`,
    impact: 'Omitting ingressClassName or pointing to a non-existent Service port causes 404/503 responses.',
    troubleshootingSteps: [
      {
        issue: 'Ingress returns 404 or 503',
        steps: [
          'Verify `ingressClassName` matches `kubectl get ingressclass`.',
          'Confirm backend Service name, port, and Endpoints (`kubectl get endpoints <svc>`).',
        ],
      },
    ],
    references: [
      {
        label: 'Ingress',
        url: 'https://kubernetes.io/docs/concepts/services-networking/ingress/',
        summary: 'Explains Ingress rules, pathType (`Exact`, `Prefix`), IngressClass, and TLS secrets.',
      },
    ],
  },
  {
    labNumber: 20,
    title: 'Pod Security Standards (PSS)',
    domain: 'Workloads & Scheduling',
    diagram: 'security',
    studyCase: 'Enforce privileged, baseline, or restricted Pod Security Admission levels per namespace via labels.',
    componentsUsage: [
      { component: 'Pod Security Admission', usage: 'Built-in admission controller enforcing `privileged`, `baseline`, or `restricted` profiles.' },
      { component: 'securityContext', usage: 'Pod/container settings (`runAsNonRoot`, `allowPrivilegeEscalation: false`, `capabilities.drop`).' },
    ],
    mainCommands: [
      'kubectl label ns <ns> pod-security.kubernetes.io/enforce=restricted',
      'kubectl label ns <ns> pod-security.kubernetes.io/warn=restricted',
    ],
    helperFlags: ['enforce | audit | warn modes', 'runAsNonRoot, allowPrivilegeEscalation: false, capabilities.drop: ["ALL"], seccompProfile'],
    hintShortcut: 'Under `restricted`, every container needs `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `runAsNonRoot: true`, and `seccompProfile.type: RuntimeDefault`.',
    selectorFunctions: 'Pod Security Admission reads pod-security.kubernetes.io/<mode>=<level> labels on Namespace objects.',
    sampleYaml: `securityContext:
  runAsNonRoot: true
  seccompProfile:
    type: RuntimeDefault
containers:
- name: app
  image: nginxinc/nginx-unprivileged:alpine
  securityContext:
    allowPrivilegeEscalation: false
    capabilities:
      drop: ["ALL"]`,
    impact: 'Pods violating an enforced restricted policy are rejected at admission time; Deployments show ReplicaFailure in events.',
    troubleshootingSteps: [
      {
        issue: 'Deployment has 0 Ready pods in a restricted namespace',
        steps: [
          'Run `kubectl describe rs -n <ns>` to read the exact PodSecurity violation message.',
          'Add the missing `securityContext` fields to `spec.template.spec` and container `securityContext`.',
        ],
      },
    ],
    references: [
      {
        label: 'Pod Security Standards',
        url: 'https://kubernetes.io/docs/concepts/security/pod-security-standards/',
        summary: 'Defines exact requirements for `privileged`, `baseline`, and `restricted` security profiles.',
      },
      {
        label: 'Namespace-Level Enforcement',
        url: 'https://kubernetes.io/docs/tasks/configure-pod-container/enforce-standards-namespace-level/',
        summary: 'Shows how to apply `pod-security.kubernetes.io/enforce|audit|warn` labels to namespaces.',
      },
    ],
  },
  {
    labNumber: 21,
    title: 'Jobs and CronJobs',
    domain: 'Workloads & Scheduling',
    diagram: 'workloads',
    studyCase: 'Run finite batch tasks to completion (Job) and recurring scheduled tasks (CronJob).',
    componentsUsage: [
      { component: 'Job', usage: 'Creates Pods until `completions` succeed; retries failures up to `backoffLimit`.' },
      { component: 'CronJob', usage: 'Creates Jobs on a 5-field cron schedule.' },
    ],
    mainCommands: [
      'kubectl create job <name> --image=busybox -- echo hello',
      'kubectl create cronjob <name> --image=busybox --schedule="*/5 * * * *" -- date',
      'kubectl create job --from=cronjob/<cj> manual-run',
    ],
    helperFlags: ['completions / parallelism / backoffLimit / activeDeadlineSeconds', 'restartPolicy: OnFailure | Never'],
    hintShortcut: 'Test a CronJob immediately without waiting for its schedule using `kubectl create job --from=cronjob/<name> test-run`.',
    selectorFunctions: 'CronJob creates Job objects on schedule; concurrencyPolicy (Allow|Forbid|Replace) controls overlapping runs.',
    sampleYaml: `apiVersion: batch/v1
kind: Job
metadata:
  name: batch-job
spec:
  completions: 3
  parallelism: 1
  backoffLimit: 2
  template:
    spec:
      restartPolicy: Never
      containers:
      - name: worker
        image: busybox
        command: ["sh", "-c", "echo done"]`,
    impact: 'Setting restartPolicy: Always on a Job is invalid and rejected by the API server.',
    troubleshootingSteps: [
      {
        issue: 'Job fails with BackoffLimitExceeded',
        steps: [
          'Run `kubectl get pods -l job-name=<job>` and check `kubectl logs <pod>`.',
          'Ensure `restartPolicy` is `Never` or `OnFailure`.',
        ],
      },
    ],
    references: [
      {
        label: 'Jobs',
        url: 'https://kubernetes.io/docs/concepts/workloads/controllers/job/',
        summary: 'Covers `completions`, `parallelism`, `backoffLimit`, and `ttlSecondsAfterFinished`.',
      },
      {
        label: 'CronJob',
        url: 'https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/',
        summary: 'Explains cron schedule syntax, `concurrencyPolicy`, and `startingDeadlineSeconds`.',
      },
    ],
  },
  {
    labNumber: 22,
    title: 'PriorityClass',
    domain: 'Workloads & Scheduling',
    diagram: 'scheduling',
    studyCase: 'Define scheduling priority and preemption behavior for critical Pods using PriorityClass.',
    componentsUsage: [
      { component: 'PriorityClass', usage: 'Cluster-scoped object mapping a name to an integer `value` (higher = higher priority).' },
      { component: 'priorityClassName', usage: 'Pod spec field referencing a PriorityClass.' },
    ],
    mainCommands: ['kubectl create priorityclass high-priority --value=1000000 --global-default=false', 'kubectl get pc'],
    helperFlags: ['preemptionPolicy: PreemptLowerPriority | Never', 'spec.priorityClassName: <name>'],
    hintShortcut: 'Use `kubectl create priorityclass <name> --value=<num> --description="..."` imperatively.',
    selectorFunctions: 'kube-scheduler orders the pending queue by highest priority value and can preempt lower-priority Pods.',
    sampleYaml: `apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: high-priority
value: 1000000
globalDefault: false
preemptionPolicy: PreemptLowerPriority
description: "Critical workloads"`,
    impact: 'Never set globalDefault: true unless intended for every new Pod without a priorityClassName.',
    troubleshootingSteps: [
      {
        issue: 'Pod rejected with "no PriorityClass with name ... was found"',
        steps: [
          'Run `kubectl get priorityclass` to verify exact spelling; PriorityClass is cluster-scoped.',
        ],
      },
    ],
    references: [
      {
        label: 'Pod Priority and Preemption',
        url: 'https://kubernetes.io/docs/concepts/scheduling-eviction/pod-priority-preemption/',
        summary: 'Higher priority Pods schedule first and can evict lower-priority Pods when cluster resources are scarce.',
      },
    ],
  },
  {
    labNumber: 23,
    title: 'Resource Requests Tuning (Pods Won\'t Schedule)',
    domain: 'Workloads & Scheduling',
    diagram: 'scheduling',
    studyCase: 'Diagnose Insufficient cpu/memory Pending Pods and tune resource requests/limits to fit node capacity.',
    componentsUsage: [
      { component: 'requests', usage: 'Guaranteed minimum CPU/memory used by kube-scheduler for node placement.' },
      { component: 'limits', usage: 'Hard ceiling enforced by cgroups (CPU throttled, memory OOMKilled).' },
    ],
    mainCommands: ['kubectl describe pod <pending-pod>', 'kubectl describe nodes | grep -A 5 "Allocated resources"'],
    helperFlags: ['resources.requests (scheduler placement)', 'resources.limits (cgroups enforcement)'],
    hintShortcut: 'Always check `kubectl describe nodes` -> `Allocatable` vs `Allocated resources` to see exact remaining CPU/memory.',
    selectorFunctions: 'Scheduler sums Pod requests against Node allocatable capacity.',
    sampleYaml: `resources:
  requests:
    cpu: "100m"
    memory: "128Mi"
  limits:
    cpu: "250m"
    memory: "256Mi"`,
    impact: 'Over-sized requests leave Pods Pending indefinitely; under-sized memory limits risk OOMKilled (Exit 137).',
    troubleshootingSteps: [
      {
        issue: 'Pod stays Pending with `0/2 nodes are available: 2 Insufficient memory`',
        steps: [
          'Check `kubectl describe nodes` for `Allocatable` and `Allocated resources`.',
          'Lower `resources.requests` in the Deployment/Pod to fit available node capacity.',
        ],
      },
    ],
    references: [
      {
        label: 'Resource Management for Pods and Containers',
        url: 'https://kubernetes.io/docs/concepts/configuration/manage-resources-containers/',
        summary: 'Explains CPU units (`100m`), memory units (`128Mi`), requests vs limits, and OOMKilled behavior.',
      },
    ],
  },
  {
    labNumber: 24,
    title: 'PriorityClass and Patch Operations',
    domain: 'Workloads & Scheduling',
    diagram: 'scheduling',
    studyCase: 'Update existing Deployments/Pods with a PriorityClass using kubectl patch (strategic merge or JSON patch).',
    componentsUsage: [
      { component: 'kubectl patch', usage: 'Applies partial updates in-place without downloading/re-applying the full YAML.' },
    ],
    mainCommands: [
      'kubectl patch deployment <name> -p \'{"spec":{"template":{"spec":{"priorityClassName":"high-priority"}}}}\'',
      'kubectl patch deployment <name> --type=json -p \'[{"op":"replace","path":"/spec/replicas","value":3}]\'',
    ],
    helperFlags: ['--type=strategic (default) | merge | json'],
    hintShortcut: 'Use `--type=strategic` (default) for nested fields like `spec.template.spec.priorityClassName` so you do not overwrite sibling fields.',
    selectorFunctions: 'Patching spec.template triggers a rolling update of Pods with the new priorityClassName.',
    sampleYaml: `# Strategic merge patch example:
# kubectl patch deploy api -p '{"spec":{"template":{"spec":{"priorityClassName":"high-priority"}}}}'`,
    impact: 'JSON patch (-type=json) requires exact RFC 6902 paths and fails cleanly if a parent key is missing.',
    troubleshootingSteps: [
      {
        issue: 'kubectl patch fails with "Invalid JSON"',
        steps: [
          'Wrap the `-p` payload in single quotes (`\'...\'\`) and use double quotes inside JSON.',
        ],
      },
    ],
    references: [
      {
        label: 'Update API Objects Using kubectl patch',
        url: 'https://kubernetes.io/docs/tasks/manage-kubernetes-objects/update-api-object-kubectl-patch/',
        summary: 'Compares strategic merge patch, JSON merge patch, and RFC 6902 JSON patch.',
      },
    ],
  },
  {
    labNumber: 25,
    title: 'Storage with WaitForFirstConsumer Binding',
    domain: 'Storage',
    diagram: 'storage',
    studyCase: 'Understand delayed PVC binding where volume provisioning/binding waits until a Pod using the PVC is scheduled.',
    componentsUsage: [
      { component: 'WaitForFirstConsumer', usage: 'StorageClass `volumeBindingMode` that delays PV binding until a Pod referencing the PVC is scheduled.' },
    ],
    mainCommands: ['kubectl get sc <name> -o yaml', 'kubectl get pvc <name> -w'],
    helperFlags: ['volumeBindingMode: WaitForFirstConsumer (vs Immediate)'],
    hintShortcut: 'If a PVC using a `WaitForFirstConsumer` StorageClass is `Pending`, do not panic—create the Pod that mounts it and watch it bind.',
    selectorFunctions: 'PVC remains Pending by design until a Pod referencing it is scheduled onto a topology-compatible Node.',
    sampleYaml: `apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: local-delayed
provisioner: kubernetes.io/no-provisioner
volumeBindingMode: WaitForFirstConsumer`,
    impact: 'Prevents zone/node affinity deadlocks when a PV is created in a different zone than the Pod.',
    troubleshootingSteps: [
      {
        issue: 'PVC stays Pending even though a matching PV exists',
        steps: [
          'Check `kubectl get sc <sc> -o jsonpath="{.volumeBindingMode}"`.',
          'If `WaitForFirstConsumer`, deploy/inspect the consumer Pod—once scheduled, the PVC transitions to `Bound`.',
        ],
      },
    ],
    references: [
      {
        label: 'StorageClass: Volume Binding Mode',
        url: 'https://kubernetes.io/docs/concepts/storage/storage-classes/#volume-binding-mode',
        summary: '`Immediate` binds at PVC creation; `WaitForFirstConsumer` waits for Pod scheduling constraints.',
      },
    ],
  },
  {
    labNumber: 26,
    title: 'CRI-dockerd Installation and Configuration',
    domain: 'Cluster Architecture',
    diagram: 'architecture',
    studyCase: 'Install, enable, and verify cri-dockerd service & socket alongside kubelet configuration.',
    componentsUsage: [
      { component: 'cri-docker.service', usage: 'Daemon bridging Docker Engine API to Kubernetes CRI.' },
      { component: 'systemd cgroup driver', usage: 'Must match between container runtime and kubelet (`cgroupDriver: systemd`).' },
    ],
    mainCommands: ['systemctl enable --now cri-docker.socket cri-docker.service', 'ls -l /var/run/cri-dockerd.sock'],
    helperFlags: ['--container-runtime-endpoint=unix:///var/run/cri-dockerd.sock'],
    hintShortcut: 'Enable BOTH `cri-docker.socket` and `cri-docker.service`, then verify `/var/run/cri-dockerd.sock` exists.',
    selectorFunctions: 'kubeadm/kubelet uses the CRI endpoint to pull images and launch pause/app containers.',
    sampleYaml: `# /etc/systemd/system/kubelet.service.d/10-kubeadm.conf or kubelet config:
# containerRuntimeEndpoint: unix:///var/run/cri-dockerd.sock`,
    impact: 'Ensure systemd cgroup driver matches kubelet cgroupDriver (systemd) to avoid node instability.',
    troubleshootingSteps: [
      {
        issue: 'kubelet fails to connect to CRI socket',
        steps: [
          'Run `systemctl status cri-docker.socket cri-docker.service` and `journalctl -u cri-docker -n 40`.',
          'Verify `docker info` succeeds and `/var/run/cri-dockerd.sock` is present.',
        ],
      },
    ],
    references: [
      {
        label: 'Container Runtimes',
        url: 'https://kubernetes.io/docs/setup/production-environment/container-runtimes/',
        summary: 'Covers cgroup driver alignment (`systemd`) and CRI socket configuration.',
      },
    ],
  },
  {
    labNumber: 27,
    title: 'CNI Installation (Calico / Tigera Operator)',
    domain: 'Cluster Architecture',
    diagram: 'networking',
    studyCase: 'Install a CNI plugin (Calico via Tigera Operator) so Nodes become Ready and Pod-to-Pod networking works.',
    componentsUsage: [
      { component: 'Tigera Operator', usage: 'Installs and manages Calico CNI components via `Installation` CR.' },
      { component: 'CNI Config (/etc/cni/net.d/)', usage: 'Tells kubelet which CNI binary allocates Pod IPs.' },
    ],
    mainCommands: ['kubectl create -f tigera-operator.yaml', 'kubectl create -f custom-resources.yaml', 'kubectl get pods -n calico-system && kubectl get nodes'],
    helperFlags: ['podCIDR / ipPools.cidr (must match kubeadm --pod-network-cidr)'],
    hintShortcut: 'Use `kubectl create -f` (not `apply`) for large operator CRD manifests like `tigera-operator.yaml` to avoid annotation size limits.',
    selectorFunctions: 'CNI binaries in /opt/cni/bin and config in /etc/cni/net.d/ enable kubelet to allocate Pod IPs.',
    sampleYaml: `apiVersion: operator.tigera.io/v1
kind: Installation
metadata:
  name: default
spec:
  calicoNetwork:
    ipPools:
    - blockSize: 26
      cidr: 192.168.0.0/16
      encapsulation: VXLANCrossSubnet`,
    impact: 'Until a CNI plugin is installed, Nodes remain NotReady and CoreDNS Pods stay Pending.',
    troubleshootingSteps: [
      {
        issue: 'Nodes remain NotReady and CoreDNS is Pending',
        steps: [
          'Check `kubectl get pods -n tigera-operator -n calico-system`.',
          'Verify `ipPools[].cidr` matches the cluster `--pod-network-cidr` (`kubectl cluster-info dump | grep cluster-cidr`).',
        ],
      },
    ],
    references: [
      {
        label: 'Installing Addons (Networking)',
        url: 'https://kubernetes.io/docs/concepts/cluster-administration/addons/',
        summary: 'Lists CNI networking addons required for cluster pod-to-pod communication.',
      },
      {
        label: 'Network Plugins',
        url: 'https://kubernetes.io/docs/concepts/extend-kubernetes/compute-infrastructure/network-plugins/',
        summary: 'Explains how kubelet invokes CNI plugins in `/opt/cni/bin` using `/etc/cni/net.d` configs.',
      },
    ],
  },
  {
    labNumber: 28,
    title: 'Complex NetworkPolicy (Multi-Namespace Traffic Control)',
    domain: 'Services & Networking',
    diagram: 'networking',
    studyCase: 'Combine namespaceSelector, podSelector, and port rules to isolate multi-tier apps across namespaces.',
    componentsUsage: [
      { component: 'namespaceSelector', usage: 'Selects source/destination namespaces by their labels (`kubernetes.io/metadata.name` is auto-labeled).' },
      { component: 'Egress DNS rule', usage: 'Allows UDP/TCP port 53 so Pods with restricted egress can still resolve Service DNS.' },
    ],
    mainCommands: ['kubectl label ns <ns> role=frontend', 'kubectl apply -f netpol-multi-ns.yaml'],
    helperFlags: ['namespaceSelector + podSelector in one list item = AND', 'egress port 53 UDP/TCP (CoreDNS)'],
    hintShortcut: 'Every Namespace automatically has `kubernetes.io/metadata.name: <ns>` label—you can select it directly without adding custom labels.',
    selectorFunctions: 'Remember to allow DNS (port 53) in Egress policies or Pods cannot resolve Service names.',
    sampleYaml: `apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: multi-ns-egress
  namespace: frontend
spec:
  podSelector: {}
  policyTypes: ["Egress"]
  egress:
  - to:
    - namespaceSelector:
        matchLabels:
          kubernetes.io/metadata.name: backend
      podSelector:
        matchLabels:
          app: api
    ports:
    - protocol: TCP
      port: 8080
  - ports:
    - protocol: UDP
      port: 53
    - protocol: TCP
      port: 53`,
    impact: 'Forgetting DNS egress or separating namespaceSelector/podSelector into two list items breaks isolation or connectivity.',
    troubleshootingSteps: [
      {
        issue: 'Cross-namespace curl fails with DNS resolution timeout',
        steps: [
          'Verify Egress policy allows UDP/TCP port 53.',
          'Check `kubectl get ns --show-labels` to confirm `namespaceSelector` labels match.',
        ],
      },
    ],
    references: [
      {
        label: 'Network Policies',
        url: 'https://kubernetes.io/docs/concepts/services-networking/network-policies/',
        summary: 'Details `from`/`to` selector combinations (AND vs OR) and port/protocol filtering.',
      },
    ],
  },
  {
    labNumber: 29,
    title: 'Troubleshoot Broken Cluster (Incorrect etcd Endpoint)',
    domain: 'Troubleshooting',
    diagram: 'troubleshooting',
    studyCase: 'Fix a broken kube-apiserver static pod manifest pointing to the wrong etcd port/endpoint or cert.',
    componentsUsage: [
      { component: 'kube-apiserver --etcd-servers', usage: 'Must point to etcd client port `https://127.0.0.1:2379` (not peer port 2380).' },
      { component: 'etcdctl', usage: 'CLI to verify etcd health, backup (`snapshot save`), and restore.' },
    ],
    mainCommands: [
      'grep etcd /etc/kubernetes/manifests/kube-apiserver.yaml',
      'crictl ps -a | grep kube-apiserver',
      'ETCDCTL_API=3 etcdctl --endpoints=https://127.0.0.1:2379 --cacert=/etc/kubernetes/pki/etcd/ca.crt --cert=/etc/kubernetes/pki/etcd/server.crt --key=/etc/kubernetes/pki/etcd/server.key endpoint health',
    ],
    helperFlags: ['--etcd-servers=https://127.0.0.1:2379', 'cp /etc/kubernetes/manifests/kube-apiserver.yaml /tmp/backup.yaml'],
    hintShortcut: 'Always back up `/etc/kubernetes/manifests/*.yaml` to `/tmp/` (NOT inside `/etc/kubernetes/manifests/`, or kubelet will try to run the backup!).',
    selectorFunctions: 'kubelet watches /etc/kubernetes/manifests/ and restarts kube-apiserver automatically on save.',
    sampleYaml: `# Fix in /etc/kubernetes/manifests/kube-apiserver.yaml:
- --etcd-servers=https://127.0.0.1:2379
- --etcd-cafile=/etc/kubernetes/pki/etcd/ca.crt
- --etcd-certfile=/etc/kubernetes/pki/apiserver-etcd-client.crt
- --etcd-keyfile=/etc/kubernetes/pki/apiserver-etcd-client.key`,
    impact: 'An incorrect --etcd-servers port (e.g. 2380 instead of 2379) leaves kube-apiserver CrashLoopBackOff.',
    troubleshootingSteps: [
      {
        issue: 'kube-apiserver CrashLoopBackOff with context deadline exceeded to etcd',
        steps: [
          'Inspect `crictl logs <apiserver-cid>` for the exact etcd URL/TLS error.',
          'Check `--etcd-servers` in `/etc/kubernetes/manifests/kube-apiserver.yaml` (port must be `2379`).',
          'Save the file and wait ~15s for `kubectl get nodes` to respond.',
        ],
      },
    ],
    references: [
      {
        label: 'Operating etcd clusters for Kubernetes',
        url: 'https://kubernetes.io/docs/tasks/administer-cluster/configure-upgrade-etcd/',
        summary: 'Covers etcd client/peer ports (2379/2380), TLS certificates, and `etcdctl snapshot save/restore`.',
      },
    ],
  },
  {
    labNumber: 30,
    title: 'TLS Configuration Update (Cipher Support)',
    domain: 'Cluster Architecture',
    diagram: 'security',
    studyCase: 'Update kube-apiserver or Ingress TLS minimum version and cipher suites to meet security compliance.',
    componentsUsage: [
      { component: '--tls-min-version', usage: 'Sets minimum TLS protocol version (`VersionTLS12`, `VersionTLS13`).' },
      { component: '--tls-cipher-suites', usage: 'Comma-separated list of allowed IANA cipher suite names.' },
    ],
    mainCommands: [
      'grep -E "tls-min-version|tls-cipher-suites" /etc/kubernetes/manifests/kube-apiserver.yaml',
      'openssl s_client -connect 127.0.0.1:6443 -tls1_3',
    ],
    helperFlags: ['--tls-min-version=VersionTLS12 / VersionTLS13', '--tls-cipher-suites=TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256,...'],
    hintShortcut: 'Verify the live TLS handshake immediately with `openssl s_client -connect 127.0.0.1:6443 -tls1_2` after kube-apiserver restarts.',
    selectorFunctions: 'Configured via kube-apiserver flags in /etc/kubernetes/manifests/kube-apiserver.yaml.',
    sampleYaml: `# Flags in /etc/kubernetes/manifests/kube-apiserver.yaml:
- --tls-min-version=VersionTLS12
- --tls-cipher-suites=TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256,TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384`,
    impact: 'Invalid cipher names cause kube-apiserver to fail startup; verify with openssl s_client after restart.',
    troubleshootingSteps: [
      {
        issue: 'kube-apiserver fails to start after editing TLS flags',
        steps: [
          'Run `crictl ps -a | grep kube-apiserver` and `crictl logs <cid>` to spot invalid cipher names.',
          'Compare flag names against `kube-apiserver --help | grep tls-`.',
        ],
      },
    ],
    references: [
      {
        label: 'kube-apiserver Reference',
        url: 'https://kubernetes.io/docs/reference/command-line-tools-reference/kube-apiserver/',
        summary: 'Lists exact `--tls-min-version` values and supported `--tls-cipher-suites` identifiers.',
      },
    ],
  },
  {
    labNumber: 31,
    title: 'Argo CD Setup (GitOps Deployment)',
    domain: 'Cluster Architecture',
    diagram: 'gitops',
    studyCase: 'Install Argo CD manifests/Helm chart and configure an Application resource to sync Kubernetes manifests.',
    componentsUsage: [
      { component: 'Argo CD Application CRD', usage: 'Declares Git `source` (repoURL, targetRevision, path) and cluster `destination`.' },
      { component: 'syncPolicy.automated', usage: 'Automatically reconciles drift and optionally prunes deleted resources.' },
    ],
    mainCommands: ['kubectl create namespace argocd', 'kubectl apply -n argocd -f install.yaml', 'kubectl get applications -n argocd'],
    helperFlags: ['syncPolicy.automated (auto-sync & prune)', 'destination.namespace / server'],
    hintShortcut: 'Use `kubectl explain application.spec --recursive` to inspect all Application CRD fields offline.',
    selectorFunctions: 'Argo CD Application CRD reconciles source repo path into destination cluster/namespace.',
    sampleYaml: `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: web-app
  namespace: argocd
spec:
  project: default
  source:
    repoURL: https://github.com/example/k8s-manifests
    targetRevision: HEAD
    path: app
  destination:
    server: https://kubernetes.default.svc
    namespace: default
  syncPolicy:
    automated:
      prune: true
      selfHeal: true`,
    impact: 'Missing target namespace or RBAC permissions blocks Application sync.',
    troubleshootingSteps: [
      {
        issue: 'Application stays OutOfSync or Degraded',
        steps: [
          'Run `kubectl describe application <name> -n argocd` to read `status.conditions` and `operationState`.',
          'Ensure `destination.namespace` exists or `syncOptions: ["CreateNamespace=true"]` is set.',
        ],
      },
    ],
    references: [
      {
        label: 'Custom Resources',
        url: 'https://kubernetes.io/docs/concepts/extend-kubernetes/api-extension/custom-resources/',
        summary: 'Explains how CRDs extend the Kubernetes API with custom controllers like Argo CD.',
      },
    ],
  },
  {
    labNumber: 32,
    title: 'Troubleshoot a Service with No Endpoints',
    domain: 'Services & Networking',
    diagram: 'networking',
    studyCase: 'Find why a Service has <none> Endpoints and fix selector, port/targetPort, or Pod readiness mismatches.',
    componentsUsage: [
      { component: 'Service', usage: 'Stable virtual IP (ClusterIP) load-balancing across Pods matching `spec.selector`.' },
      { component: 'Endpoints / EndpointSlice', usage: 'Automatically populated list of Ready Pod IPs + targetPorts.' },
    ],
    mainCommands: ['kubectl get svc,endpoints,pods -n <ns> --show-labels', 'kubectl describe svc <name> -n <ns>'],
    helperFlags: ['spec.selector (must match Pod labels)', 'ports[].targetPort (must match containerPort or named port)'],
    hintShortcut: 'Run `kubectl get svc,ep,pods -n <ns> --show-labels` in one command—you will spot label or port mismatches immediately.',
    selectorFunctions: 'EndpointSlice/Endpoints controller only adds Pods whose labels match Service.spec.selector AND are Ready.',
    sampleYaml: `apiVersion: v1
kind: Service
metadata:
  name: api-svc
spec:
  selector:
    app: api
  ports:
  - port: 80
    targetPort: 8080`,
    impact: 'Zero Endpoints means all Service requests fail with connection refused/timeout.',
    troubleshootingSteps: [
      {
        issue: 'kubectl get endpoints <svc> shows <none>',
        steps: [
          'Check `kubectl describe svc <svc>` -> `Selector` vs `kubectl get pods --show-labels`.',
          'Confirm target Pods are in `Ready` state (failing readinessProbe removes a Pod from Endpoints).',
          'Verify `targetPort` matches the container listening port.',
        ],
      },
    ],
    references: [
      {
        label: 'Debug Services',
        url: 'https://kubernetes.io/docs/tasks/debug/debug-application/debug-service/',
        summary: 'Walks through checking Endpoints, kube-proxy, CoreDNS resolution, and Pod readiness.',
      },
    ],
  },
  {
    labNumber: 33,
    title: 'Named Container Ports and NodePort',
    domain: 'Services & Networking',
    diagram: 'networking',
    studyCase: 'Expose a Deployment via a NodePort Service targeting a named containerPort.',
    componentsUsage: [
      { component: 'Named containerPort', usage: 'Assigns a symbolic name (`http-web`) to a container port in the Pod spec.' },
      { component: 'NodePort Service', usage: 'Exposes the Service on every node IP at a static port (`30000–32767`).' },
    ],
    mainCommands: ['kubectl expose deployment <name> --type=NodePort --port=80 --target-port=http-web', 'kubectl get svc <name> -o wide'],
    helperFlags: ['ports[].name on containerPort', 'nodePort (30000–32767 range)'],
    hintShortcut: 'Check `kubectl get deploy <name> -o jsonpath="{.spec.template.spec.containers[0].ports}"` to verify the exact port name.',
    selectorFunctions: 'Named targetPort decouples Service port numbers from container port changes.',
    sampleYaml: `apiVersion: v1
kind: Service
metadata:
  name: web-nodeport
spec:
  type: NodePort
  selector:
    app: web
  ports:
  - port: 80
    targetPort: http-web
    nodePort: 30080`,
    impact: 'Using a mismatched port name leaves traffic unroutable even when Pod labels match.',
    troubleshootingSteps: [
      {
        issue: 'NodePort connection refused despite Endpoints existing',
        steps: [
          'Verify `targetPort` name matches `containers[].ports[].name` case-sensitively.',
          'Confirm `nodePort` is within `30000–32767` and not already allocated.',
        ],
      },
    ],
    references: [
      {
        label: 'Service: Defining a Service',
        url: 'https://kubernetes.io/docs/concepts/services-networking/service/',
        summary: 'Covers ClusterIP, NodePort, LoadBalancer, and named `targetPort` mapping.',
      },
    ],
  },
  {
    labNumber: 34,
    title: 'CRD Discovery and kubectl explain',
    domain: 'Cluster Architecture',
    diagram: 'gitops',
    studyCase: 'Discover installed CustomResourceDefinitions, inspect their OpenAPI schemas with kubectl explain, and create CR instances.',
    componentsUsage: [
      { component: 'CRD', usage: 'Registers a new API group/version/kind in kube-apiserver.' },
      { component: 'kubectl explain', usage: 'Inspects required/optional fields and types of any CRD offline.' },
    ],
    mainCommands: ['kubectl get crds', 'kubectl api-resources | grep <group>', 'kubectl explain <crd-kind>.spec --recursive'],
    helperFlags: ['--recursive (print full nested schema tree)', '-o custom-columns=NAME:.metadata.name,GROUP:.spec.group'],
    hintShortcut: 'Run `kubectl explain <kind>.spec --recursive` to see the entire schema tree of an unfamiliar CRD in one screen.',
    selectorFunctions: 'kubectl explain reads the OpenAPI v3 schema served by kube-apiserver for both built-in and CRD types.',
    sampleYaml: `# Example custom resource instance discovered via kubectl explain:
apiVersion: example.com/v1
kind: Widget
metadata:
  name: sample-widget
spec:
  size: medium`,
    impact: 'Works completely offline in the CKA exam environment without needing external docs for CRD fields.',
    troubleshootingSteps: [
      {
        issue: 'Custom resource creation rejected by OpenAPI validation',
        steps: [
          'Run `kubectl explain <kind>.spec.<field>` to check field type (`string`, `integer`, `[]Object`) and required keys.',
        ],
      },
    ],
    references: [
      {
        label: 'Custom Resources',
        url: 'https://kubernetes.io/docs/concepts/extend-kubernetes/api-extension/custom-resources/',
        summary: 'Explains how CustomResourceDefinitions add new resource types and OpenAPI validation schemas.',
      },
    ],
  },
];

export const LAB_ENTRIES: KnowledgeEntry[] = LAB_SEEDS.map((seed) => ({
  id: `lab-${seed.labNumber}`,
  kind: 'lab',
  ...seed,
}));

export const ALL_KNOWLEDGE_ENTRIES: KnowledgeEntry[] = [...FUNDAMENTAL_ENTRIES, ...LAB_ENTRIES];

export function getKnowledgeForLab(labNumber: number | null | undefined): KnowledgeEntry | null {
  if (labNumber == null) return null;
  return LAB_ENTRIES.find((entry) => entry.labNumber === labNumber) ?? null;
}
