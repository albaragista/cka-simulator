/**
 * Authored grading checks.
 *
 * These are hand-written against each lab's `## Tasks` and `## Verify` sections:
 * exact resource names, namespaces, JSONPath assertions and behavioural
 * checks. They are the machine-readable assertions the upstream repository does
 * not provide.
 *
 * Coverage is deliberately partial and reported as such (`checkSetFor` falls
 * back to `deriveChecks` for labs without an authored set). Labs with an
 * authored set here: 01, 03, 04, 05, 06, 10, 12, 17, 18, 32.
 *
 */

import type { Check, CheckSet, Expectation } from './types.ts';

function check(
  id: string,
  title: string,
  args: string[],
  expect: Expectation,
  extra: { weight?: number; hint?: string; phase?: 'live' | 'post-cleanup' } = {},
): Check {
  const result: Check = { id, title, args, expect };
  if (extra.weight !== undefined) result.weight = extra.weight;
  if (extra.hint) result.hint = extra.hint;
  if (extra.phase) result.phase = extra.phase;
  return result;
}

function scriptCheck(
  id: string,
  title: string,
  script: string,
  expect: Expectation,
  extra: { weight?: number; hint?: string; phase?: 'live' | 'post-cleanup' } = {},
): Check {
  const result: Check = { id, title, args: [], script, expect };
  if (extra.weight !== undefined) result.weight = extra.weight;
  if (extra.hint) result.hint = extra.hint;
  if (extra.phase) result.phase = extra.phase;
  return result;
}

const ns = (n: number) => `exercise-${String(n).padStart(2, '0')}`;
const jsonpath = (path: string) => `jsonpath=${path}`;
const as = (n: number, sa: string) => `--as=system:serviceaccount:${ns(n)}:${sa}`;

// ---------------------------------------------------------------------------
// 01 — Pod Basics (Workloads & Scheduling)
// ---------------------------------------------------------------------------

const exercise01: Check[] = [
  check('01-ns', 'Namespace exercise-01 exists', ['get', 'namespace', ns(1)], { kind: 'exit-zero' }),
  check('01-running', 'Pod web is Running', ['get', 'pod', 'web', '-n', ns(1), '-o', jsonpath('{.status.phase}')], {
    kind: 'equals',
    value: 'Running',
  }, { hint: 'Create the pod in the right namespace; a pod in `default` will not count.' }),
  check('01-image', 'Image is nginx:1.27', ['get', 'pod', 'web', '-n', ns(1), '-o', jsonpath('{.spec.containers[0].image}')], {
    kind: 'equals',
    value: 'nginx:1.27',
  }),
  check('01-label-app', 'Label app=web is set', ['get', 'pod', 'web', '-n', ns(1), '-o', jsonpath('{.metadata.labels.app}')], {
    kind: 'equals',
    value: 'web',
  }),
  check('01-label-version', 'Label version=v1 was added', ['get', 'pod', 'web', '-n', ns(1), '-o', jsonpath('{.metadata.labels.version}')], {
    kind: 'equals',
    value: 'v1',
  }),
  check('01-label-tier-removed', 'Label tier was removed', ['get', 'pod', 'web', '-n', ns(1), '-o', jsonpath('{.metadata.labels.tier}')], {
    kind: 'equals',
    value: '',
  }),
  check('01-req-memory', 'Request memory is 64Mi', ['get', 'pod', 'web', '-n', ns(1), '-o', jsonpath('{.spec.containers[0].resources.requests.memory}')], {
    kind: 'equals',
    value: '64Mi',
  }),
  check('01-limit-cpu', 'Limit cpu is 250m', ['get', 'pod', 'web', '-n', ns(1), '-o', jsonpath('{.spec.containers[0].resources.limits.cpu}')], {
    kind: 'equals',
    value: '250m',
  }),
  check('01-ip', 'Pod has an IP address', ['get', 'pod', 'web', '-n', ns(1), '-o', jsonpath('{.status.podIP}')], {
    kind: 'matches',
    pattern: '^\\d+\\.\\d+\\.\\d+\\.\\d+',
  }),
];

// ---------------------------------------------------------------------------
// 03 — ConfigMap & Secret (Workloads & Scheduling)
// ---------------------------------------------------------------------------

const exercise03: Check[] = [
  check('03-cm-mode', 'ConfigMap APP_MODE=production', ['get', 'configmap', 'app-config', '-n', ns(3), '-o', jsonpath('{.data.APP_MODE}')], {
    kind: 'equals',
    value: 'production',
  }),
  check('03-cm-log', 'ConfigMap LOG_LEVEL=debug', ['get', 'configmap', 'app-config', '-n', ns(3), '-o', jsonpath('{.data.LOG_LEVEL}')], {
    kind: 'equals',
    value: 'debug',
  }),
  check('03-secret', 'Secret db-creds exists', ['get', 'secret', 'db-creds', '-n', ns(3)], { kind: 'exit-zero' }),
  check('03-running', 'Pod app is Running', ['get', 'pod', 'app', '-n', ns(3), '-o', jsonpath('{.status.phase}')], {
    kind: 'equals',
    value: 'Running',
  }),
  check('03-env-cm', 'APP_MODE is exported into the pod', ['exec', 'app', '-n', ns(3), '--', 'env'], {
    kind: 'contains',
    value: 'APP_MODE=production',
  }, { hint: 'Use envFrom with a configMapRef to load every key as an env var.' }),
  check('03-env-secret', 'DB_PASS is exported into the pod', ['exec', 'app', '-n', ns(3), '--', 'env'], {
    kind: 'contains',
    value: 'DB_PASS=s3cretP@ss',
  }, { hint: 'Use envFrom with a secretRef.' }),
  check('03-mounted', 'ConfigMap is mounted at /etc/config', ['exec', 'app', '-n', ns(3), '--', 'cat', '/etc/config/APP_MODE'], {
    kind: 'contains',
    value: 'production',
  }, { hint: 'Mount the ConfigMap as a volume at /etc/config.' }),
];

// ---------------------------------------------------------------------------
// 04 — RBAC (Cluster Architecture)
// ---------------------------------------------------------------------------

const exercise04: Check[] = [
  check('04-sa', 'ServiceAccount dev-sa exists', ['get', 'serviceaccount', 'dev-sa', '-n', ns(4)], { kind: 'exit-zero' }, {
    hint: 'Create the ServiceAccount first — `auth can-i` returns "no" if it is missing.',
  }),
  check('04-role', 'Role pod-manager exists', ['get', 'role', 'pod-manager', '-n', ns(4)], { kind: 'exit-zero' }),
  check('04-rb', 'RoleBinding dev-pod-access exists', ['get', 'rolebinding', 'dev-pod-access', '-n', ns(4)], { kind: 'exit-zero' }),
  check('04-cr', 'ClusterRole node-viewer exists', ['get', 'clusterrole', 'node-viewer'], { kind: 'exit-zero' }),
  check('04-crb', 'ClusterRoleBinding dev-node-access exists', ['get', 'clusterrolebinding', 'dev-node-access'], { kind: 'exit-zero' }),
  check('04-can-list-pods', 'dev-sa can list pods in exercise-04', ['auth', 'can-i', 'list', 'pods', '-n', ns(4), as(4, 'dev-sa')], {
    kind: 'contains',
    value: 'yes',
    ignoreCase: true,
  }),
  check('04-can-create-pods', 'dev-sa can create pods in exercise-04', ['auth', 'can-i', 'create', 'pods', '-n', ns(4), as(4, 'dev-sa')], {
    kind: 'contains',
    value: 'yes',
    ignoreCase: true,
  }),
  check('04-cannot-default', 'dev-sa cannot list pods in default', ['auth', 'can-i', 'list', 'pods', '-n', 'default', as(4, 'dev-sa')], {
    kind: 'contains',
    value: 'no',
    ignoreCase: true,
  }),
  check('04-can-list-nodes', 'dev-sa can list nodes (ClusterRoleBinding)', ['auth', 'can-i', 'list', 'nodes', as(4, 'dev-sa')], {
    kind: 'contains',
    value: 'yes',
    ignoreCase: true,
  }),
  check('04-can-get-services', 'Role grants get on services', ['auth', 'can-i', 'get', 'services', '-n', ns(4), as(4, 'dev-sa')], {
    kind: 'contains',
    value: 'yes',
    ignoreCase: true,
  }),
  check('04-cannot-delete-services', 'Role does not grant delete on services', ['auth', 'can-i', 'delete', 'services', '-n', ns(4), as(4, 'dev-sa')], {
    kind: 'contains',
    value: 'no',
    ignoreCase: true,
  }),
];

// ---------------------------------------------------------------------------
// 05 — NetworkPolicy (Services & Networking; needs a policy-capable CNI)
// ---------------------------------------------------------------------------

const exercise05: Check[] = [
  check('05-exists', 'NetworkPolicy backend-policy exists', ['get', 'networkpolicy', 'backend-policy', '-n', ns(5)], { kind: 'exit-zero' }),
  check('05-selects', 'Policy selects role=backend', ['get', 'networkpolicy', 'backend-policy', '-n', ns(5), '-o', jsonpath('{.spec.podSelector.matchLabels.role}')], {
    kind: 'equals',
    value: 'backend',
  }),
  check('05-ingress-from', 'Ingress allows role=frontend', ['get', 'networkpolicy', 'backend-policy', '-n', ns(5), '-o', jsonpath('{.spec.ingress[0].from[0].podSelector.matchLabels.role}')], {
    kind: 'equals',
    value: 'frontend',
  }),
  check('05-ingress-port', 'Ingress allows port 80', ['get', 'networkpolicy', 'backend-policy', '-n', ns(5), '-o', jsonpath('{.spec.ingress[0].ports[0].port}')], {
    kind: 'equals',
    value: '80',
  }),
  check('05-egress-type', 'Policy isolates egress (DNS rule)', ['get', 'networkpolicy', 'backend-policy', '-n', ns(5), '-o', jsonpath('{.spec.policyTypes}')], {
    kind: 'contains',
    value: 'Egress',
  }, { hint: 'List Egress in policyTypes and add a UDP/TCP 53 rule or name resolution breaks.' }),
  scriptCheck(
    '05-behaviour',
    'frontend reaches backend and attacker is blocked',
    [
      'set -e',
      'BACKEND_IP=$(kubectl get pod backend -n ' + ns(5) + " -o jsonpath='{.status.podIP}')",
      '[ -n "$BACKEND_IP" ] || { echo "FAIL: no backend IP"; exit 1; }',
      'kubectl exec frontend -n ' + ns(5) + ' -- wget -qO- -T 3 "http://$BACKEND_IP" >/dev/null 2>&1 || { echo "FAIL: frontend blocked"; exit 1; }',
      'if kubectl exec attacker -n ' + ns(5) + ' -- wget -qO- -T 3 "http://$BACKEND_IP" >/dev/null 2>&1; then echo "FAIL: attacker reached backend"; exit 1; fi',
      'echo "PASS"',
    ].join('\n'),
    { kind: 'exit-zero', },
    { weight: 2, hint: 'This lab needs a NetworkPolicy-enforcing CNI (kindnet does not enforce policies).' },
  ),
];

// ---------------------------------------------------------------------------
// 06 — Deployment rollout & rollback (Workloads & Scheduling)
// ---------------------------------------------------------------------------

const exercise06: Check[] = [
  check('06-exists', 'Deployment webapp exists', ['get', 'deployment', 'webapp', '-n', ns(6)], { kind: 'exit-zero' }),
  check('06-replicas', 'spec.replicas is 3', ['get', 'deployment', 'webapp', '-n', ns(6), '-o', jsonpath('{.spec.replicas}')], {
    kind: 'equals',
    value: '3',
  }),
  check('06-available', 'All 3 replicas are available', ['get', 'deployment', 'webapp', '-n', ns(6), '-o', jsonpath('{.status.availableReplicas}')], {
    kind: 'equals',
    value: '3',
  }),
  check('06-rolled-back', 'Image rolled back to nginx:1.28', ['get', 'deployment', 'webapp', '-n', ns(6), '-o', jsonpath('{.spec.template.spec.containers[0].image}')], {
    kind: 'equals',
    value: 'nginx:1.28',
  }, { hint: 'After `rollout undo`, the image must be back to nginx:1.28.' }),
  check('06-maxsurge', 'Strategy maxSurge=1', ['get', 'deployment', 'webapp', '-n', ns(6), '-o', jsonpath('{.spec.strategy.rollingUpdate.maxSurge}')], {
    kind: 'equals',
    value: '1',
  }),
  check('06-maxunavail', 'Strategy maxUnavailable=0', ['get', 'deployment', 'webapp', '-n', ns(6), '-o', jsonpath('{.spec.strategy.rollingUpdate.maxUnavailable}')], {
    kind: 'equals',
    value: '0',
  }),
  scriptCheck(
    '06-history',
    'Rollout history has at least 2 revisions',
    [
      `n=$(kubectl rollout history deployment/webapp -n ${ns(6)} | grep -c '^[0-9]')`,
      'if [ "$n" -ge 2 ]; then echo "PASS revisions=$n"; else echo "FAIL revisions=$n"; exit 1; fi',
    ].join('\n'),
    { kind: 'exit-zero' },
    { weight: 2 },
  ),
];

// ---------------------------------------------------------------------------
// 12 — Storage: PV, PVC, StorageClass (Storage)
// ---------------------------------------------------------------------------

const exercise12: Check[] = [
  check('12-pv', 'PersistentVolume my-pv exists', ['get', 'pv', 'my-pv'], { kind: 'exit-zero' }),
  check('12-capacity', 'PV capacity is 1Gi', ['get', 'pv', 'my-pv', '-o', jsonpath('{.spec.capacity.storage}')], {
    kind: 'equals',
    value: '1Gi',
  }),
  check('12-access', 'PV accessMode is ReadWriteOnce', ['get', 'pv', 'my-pv', '-o', jsonpath('{.spec.accessModes[0]}')], {
    kind: 'equals',
    value: 'ReadWriteOnce',
  }),
  check('12-class', 'PV storageClassName is manual', ['get', 'pv', 'my-pv', '-o', jsonpath('{.spec.storageClassName}')], {
    kind: 'equals',
    value: 'manual',
  }, { hint: 'PV and PVC storageClassName must match exactly ("manual").' }),
  check('12-reclaim', 'PV reclaim policy is Retain', ['get', 'pv', 'my-pv', '-o', jsonpath('{.spec.persistentVolumeReclaimPolicy}')], {
    kind: 'equals',
    value: 'Retain',
  }),
  check('12-pvc-bound', 'PVC my-pvc is Bound', ['get', 'pvc', 'my-pvc', '-n', ns(12), '-o', jsonpath('{.status.phase}')], {
    kind: 'equals',
    value: 'Bound',
  }),
  check('12-pod-running', 'Consumer pod is Running', ['get', 'pod', 'storage-consumer', '-n', ns(12), '-o', jsonpath('{.status.phase}')], {
    kind: 'equals',
    value: 'Running',
  }, { hint: 'A Pod stuck Pending usually means the PVC is not Bound.' }),
  check('12-persisted', 'Test file persists on the volume', ['exec', 'storage-consumer', '-n', ns(12), '--', 'cat', '/data/test.txt'], {
    kind: 'exit-zero',
  }),
];

// ---------------------------------------------------------------------------
// 10 — Static Pod (Workloads & Scheduling)
// ---------------------------------------------------------------------------

const staticPodIdentity = [
  "IDENTITY=$(kubectl get pods -A -o custom-columns='NAME:.metadata.name,NAMESPACE:.metadata.namespace' --no-headers | awk '$1 ~ /^static-web-/ { print $1 \"|\" $2; exit }')",
  '[ -n "$IDENTITY" ] || { echo "FAIL: static-web mirror pod not found" >&2; exit 1; }',
  'NAME=${IDENTITY%%|*}',
  'NAMESPACE=${IDENTITY#*|}',
].join('\n');

const exercise10: Check[] = [
  scriptCheck(
    '10-static-path',
    'kubelet staticPodPath is configured',
    "ssh control-plane \"set -eu; path=\\$(awk -F: '/^[[:space:]]*staticPodPath:/{gsub(/[[:space:]]/,\\\"\\\",\\$2); print \\$2; exit}' /var/lib/kubelet/config.yaml); test -n \\\"\\$path\\\"; test -d \\\"\\$path\\\"; printf \\\"%s\\\\n\\\" \\\"\\$path\\\"\"",
    { kind: 'matches', pattern: '^/[^\\n]+\\n?$' },
    { hint: 'Inspect the active kubelet config on the control-plane node and use its staticPodPath.', phase: 'live' },
  ),
  scriptCheck(
    '10-ready-image-port',
    'static-web mirror pod is Ready with nginx:1.27 on port 80',
    [
      staticPodIdentity,
      'READY=$(kubectl get pod "$NAME" -n "$NAMESPACE" -o jsonpath=\'{.status.containerStatuses[0].ready}\')',
      'IMAGE=$(kubectl get pod "$NAME" -n "$NAMESPACE" -o jsonpath=\'{.spec.containers[0].image}\')',
      'PORT=$(kubectl get pod "$NAME" -n "$NAMESPACE" -o jsonpath=\'{.spec.containers[0].ports[0].containerPort}\')',
      '[ "$READY" = true ] && [ "$IMAGE" = nginx:1.27 ] && [ "$PORT" = 80 ]',
    ].join('\n'),
    { kind: 'exit-zero' },
    { hint: 'The mirror pod must be Ready, use image nginx:1.27, and declare containerPort 80.', phase: 'live' },
  ),
  scriptCheck(
    '10-uid-node',
    'static-web mirror pod has its own UID and node name',
    [
      staticPodIdentity,
      'POD_UID=$(kubectl get pod "$NAME" -n "$NAMESPACE" -o jsonpath=\'{.metadata.uid}\')',
      'NODE=$(kubectl get pod "$NAME" -n "$NAMESPACE" -o jsonpath=\'{.spec.nodeName}\')',
      '[ -n "$POD_UID" ] && [ -n "$NODE" ] && printf "POD_UID=%s NODE=%s\\n" "$POD_UID" "$NODE"',
    ].join('\n'),
    { kind: 'matches', pattern: '^POD_UID=\\S+ NODE=\\S+\\n?$' },
    { hint: 'Record metadata.uid from the mirror pod itself and its spec.nodeName.', phase: 'live' },
  ),
  scriptCheck(
    '10-delete-recreate',
    'deleting the mirror pod produces a replacement UID',
    [
      staticPodIdentity,
      'OLD_POD_UID=$(kubectl get pod "$NAME" -n "$NAMESPACE" -o jsonpath=\'{.metadata.uid}\')',
      'kubectl delete pod "$NAME" -n "$NAMESPACE" --wait=false',
      'for attempt in $(seq 1 20); do',
      '  NEW_POD_UID=$(kubectl get pod "$NAME" -n "$NAMESPACE" -o jsonpath=\'{.metadata.uid}\' 2>/dev/null || true)',
      '  if [ -n "$NEW_POD_UID" ] && [ "$NEW_POD_UID" != "$OLD_POD_UID" ]; then printf "replacement POD_UID=%s\\n" "$NEW_POD_UID"; exit 0; fi',
      '  sleep 1',
      'done',
      'echo "FAIL: static-web mirror pod was not recreated" >&2; exit 1',
    ].join('\n'),
    { kind: 'exit-zero' },
    { hint: 'Delete the mirror pod by its discovered name and wait for kubelet to recreate it with a new UID.', phase: 'live' },
  ),
  scriptCheck(
    '10-manifest-removed',
    'static-web.yaml is removed from the configured manifest directory',
    "ssh control-plane \"set -eu; path=\\$(awk -F: '/^[[:space:]]*staticPodPath:/{gsub(/[[:space:]]/,\\\"\\\",\\$2); print \\$2; exit}' /var/lib/kubelet/config.yaml); test -n \\\"\\$path\\\"; test ! -e \\\"\\$path/static-web.yaml\\\"\"",
    { kind: 'exit-zero' },
    { hint: 'Remove only static-web.yaml from the actual kubelet staticPodPath.', phase: 'post-cleanup' },
  ),
  scriptCheck(
    '10-mirror-absent',
    'static-web mirror pod is absent after manifest removal',
    [
      'set -euo pipefail',
      'for attempt in $(seq 1 20); do',
      "  pods=$(kubectl get pods -A --no-headers -o custom-columns='NAME:.metadata.name' | awk '$1 ~ /^static-web-/ { print $1 }')",
      '  test -z "$pods" && exit 0',
      '  sleep 1',
      'done',
      'echo "FAIL: static-web mirror pod is still present" >&2; exit 1',
    ].join('\n'),
    { kind: 'exit-zero' },
    { hint: 'Wait with bounded polling until no static-web mirror pod remains.', phase: 'post-cleanup' },
  ),
];

// ---------------------------------------------------------------------------
// 17 — kubectl debug (Troubleshooting)
// ---------------------------------------------------------------------------

const exercise17: Check[] = [
  check('17-namespace', 'Namespace exercise-17 exists', ['get', 'namespace', ns(17)], { kind: 'exit-zero' }),
];

// ---------------------------------------------------------------------------
// 18 — CRI-dockerd setup (Cluster Architecture)
// ---------------------------------------------------------------------------

const exercise18: Check[] = [
  scriptCheck('18-overlay-module', 'Kernel module overlay is loaded', 'lsmod | grep overlay', { kind: 'exit-zero' }),
  scriptCheck('18-br-netfilter-module', 'Kernel module br_netfilter is loaded', 'lsmod | grep br_netfilter', { kind: 'exit-zero' }),
];

// ---------------------------------------------------------------------------
// 32 — Service with no endpoints (Services & Networking)
// ---------------------------------------------------------------------------

const exercise32: Check[] = [
  check('32-selector', 'Service selector fixed to app=payments', ['get', 'service', 'payments', '-n', ns(32), '-o', jsonpath('{.spec.selector.app}')], {
    kind: 'equals',
    value: 'payments',
  }, { hint: 'The Deployment pods carry app=payments; the seeded Service selector says app=payment.' }),
  scriptCheck(
    '32-endpoints',
    'EndpointSlice lists 2 ready endpoints',
    [
      `ready=$(kubectl get endpointslice -n ${ns(32)} -l kubernetes.io/service-name=payments -o jsonpath='{range .items[*].endpoints[*]}{.conditions.ready}{"\\n"}{end}' | grep -c true)`,
      'if [ "$ready" -ge 2 ]; then echo "PASS ready=$ready"; else echo "FAIL ready=$ready"; exit 1; fi',
    ].join('\n'),
    { kind: 'exit-zero' },
    { weight: 2 },
  ),
  check('32-dns', 'Service DNS resolves from the test pod', ['exec', 'netcheck', '-n', ns(32), '--', 'nslookup', `payments.${ns(32)}.svc.cluster.local`], {
    kind: 'exit-zero',
  }),
  check('32-http', 'HTTP request returns the nginx page', ['exec', 'netcheck', '-n', ns(32), '--', 'wget', '-qO-', '-T', '3', `http://payments.${ns(32)}.svc.cluster.local`], {
    kind: 'contains',
    value: 'Welcome to nginx',
  }, { weight: 2 }),
];

export const AUTHORED_CHECK_SETS: CheckSet[] = [
  { exerciseNumber: 1, source: 'authored', checks: exercise01 },
  { exerciseNumber: 3, source: 'authored', checks: exercise03 },
  { exerciseNumber: 4, source: 'authored', checks: exercise04 },
  { exerciseNumber: 5, source: 'authored', checks: exercise05 },
  { exerciseNumber: 6, source: 'authored', checks: exercise06 },
  { exerciseNumber: 10, source: 'authored', checks: exercise10 },
  { exerciseNumber: 12, source: 'authored', checks: exercise12 },
  { exerciseNumber: 17, source: 'authored', checks: exercise17 },
  { exerciseNumber: 18, source: 'authored', checks: exercise18 },
  { exerciseNumber: 32, source: 'authored', checks: exercise32 },
];

export const AUTHORED_EXERCISE_NUMBERS: number[] = AUTHORED_CHECK_SETS.map((s) => s.exerciseNumber);
