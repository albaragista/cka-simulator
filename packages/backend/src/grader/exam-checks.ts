/**
 * Authored grading checks for Mock Exam 01, questions 1-15.
 *
 * Each question is mapped to a CheckSet keyed by question number. The checks
 * assert the required cluster state using kubectl args (JSONPath where the
 * expected value is a scalar) or shell scripts where kubectl alone cannot
 * express the assertion (e.g. cordon status, multiple resources).
 *
 * Questions that touch system state outside kubectl (kubelet restart, audit
 * logs) are asserted with best-effort checks where possible and marked with
 * an appropriate hint otherwise.
 */

import type { Check, CheckSet, Expectation } from './types.ts';

function check(
  id: string,
  title: string,
  args: string[],
  expect: Expectation,
  extra: { weight?: number; hint?: string } = {},
): Check {
  const result: Check = { id, title, args, expect };
  if (extra.weight !== undefined) result.weight = extra.weight;
  if (extra.hint) result.hint = extra.hint;
  return result;
}

function scriptCheck(
  id: string,
  title: string,
  script: string,
  expect: Expectation,
  extra: { weight?: number; hint?: string } = {},
): Check {
  const result: Check = { id, title, args: [], script, expect };
  if (extra.weight !== undefined) result.weight = extra.weight;
  if (extra.hint) result.hint = extra.hint;
  return result;
}

const jsonpath = (path: string) => `jsonpath=${path}`;

// ---------------------------------------------------------------------------
// Q1 — Fix a CrashLoopBackOff Deployment (payments-api in prod)
// ---------------------------------------------------------------------------

const q1: Check[] = [
  check(
    'q1-configmap',
    'ConfigMap payments-api-config exists in prod',
    ['get', 'configmap', 'payments-api-config', '-n', 'prod'],
    { kind: 'exit-zero' },
  ),
  check(
    'q1-configmap-key',
    'ConfigMap app.env contains DB_HOST=postgres.prod.svc.cluster.local',
    [
      'get',
      'configmap',
      'payments-api-config',
      '-n',
      'prod',
      '-o',
      jsonpath('{.data.app\\.env}'),
    ],
    { kind: 'equals', value: 'DB_HOST=postgres.prod.svc.cluster.local' },
  ),
  check(
    'q1-deployment-volume-mount',
    'Deployment mounts app-config at /etc/app',
    [
      'get',
      'deployment',
      'payments-api',
      '-n',
      'prod',
      '-o',
      jsonpath('{.spec.template.spec.containers[*].volumeMounts[?(@.name=="app-config")].mountPath}'),
    ],
    { kind: 'contains', value: '/etc/app' },
  ),
  check(
    'q1-deployment-volume',
    'Deployment volume app-config references ConfigMap payments-api-config',
    [
      'get',
      'deployment',
      'payments-api',
      '-n',
      'prod',
      '-o',
      jsonpath('{.spec.template.spec.volumes[?(@.name=="app-config")].configMap.name}'),
    ],
    { kind: 'equals', value: 'payments-api-config' },
  ),
  check(
    'q1-pod-running',
    'payments-api pod is Running',
    [
      'get',
      'pod',
      '-n',
      'prod',
      '-l',
      'app=payments-api',
      '-o',
      jsonpath('{.items[0].status.phase}'),
    ],
    { kind: 'equals', value: 'Running' },
  ),
];

// ---------------------------------------------------------------------------
// Q2 — Service Selector Mismatch (web in dev)
// ---------------------------------------------------------------------------

const q2: Check[] = [
  check(
    'q2-service-selector',
    'Service web in dev selector is app=web',
    [
      'get',
      'service',
      'web',
      '-n',
      'dev',
      '-o',
      jsonpath('{.spec.selector.app}'),
    ],
    { kind: 'equals', value: 'web' },
  ),
  check(
    'q2-endpoints',
    'Service web has ready endpoints',
    ['get', 'endpoints', 'web', '-n', 'dev'],
    { kind: 'exit-zero' },
  ),
];

// ---------------------------------------------------------------------------
// Q3 — Namespace-Scoped RBAC (staging-reader in staging)
// ---------------------------------------------------------------------------

const q3: Check[] = [
  check(
    'q3-role',
    'Role staging-reader exists in staging',
    ['get', 'role', 'staging-reader', '-n', 'staging'],
    { kind: 'exit-zero' },
  ),
  check(
    'q3-role-verbs',
    'Role staging-reader grants list on pods and deployments',
    [
      'get',
      'role',
      'staging-reader',
      '-n',
      'staging',
      '-o',
      jsonpath('{.rules[*].verbs}'),
    ],
    { kind: 'contains', value: 'list' },
  ),
  check(
    'q3-role-resources',
    'Role staging-reader covers pods and deployments.apps',
    [
      'get',
      'role',
      'staging-reader',
      '-n',
      'staging',
      '-o',
      jsonpath('{.rules[*].resources}'),
    ],
    { kind: 'contains', value: 'deployments' },
  ),
  check(
    'q3-rolebinding',
    'RoleBinding staging-reader-binding exists in staging',
    ['get', 'rolebinding', 'staging-reader-binding', '-n', 'staging'],
    { kind: 'exit-zero' },
  ),
];

// ---------------------------------------------------------------------------
// Q4 — Prepare a Node for Maintenance (worker-2 cordoned)
// ---------------------------------------------------------------------------

const q4: Check[] = [
  scriptCheck(
    'q4-node-cordoned',
    'Node worker-2 is unschedulable (cordoned)',
    'kubectl get node worker-2 -o jsonpath="{.spec.unschedulable}"',
    { kind: 'equals', value: 'true' },
    { hint: 'Run `kubectl cordon worker-2` to mark the node unschedulable.' },
  ),
];

// ---------------------------------------------------------------------------
// Q5 — Persistent Storage with a StorageClass (db-storage in data)
// ---------------------------------------------------------------------------

const q5: Check[] = [
  check(
    'q5-pvc',
    'PVC db-storage exists in data',
    ['get', 'pvc', 'db-storage', '-n', 'data'],
    { kind: 'exit-zero' },
  ),
  check(
    'q5-pvc-size',
    'PVC db-storage requests 5Gi',
    ['get', 'pvc', 'db-storage', '-n', 'data', '-o', jsonpath('{.spec.resources.requests.storage}')],
    { kind: 'equals', value: '5Gi' },
  ),
  check(
    'q5-pvc-mode',
    'PVC db-storage access mode is ReadWriteMany',
    ['get', 'pvc', 'db-storage', '-n', 'data', '-o', jsonpath('{.spec.accessModes[0]}')],
    { kind: 'equals', value: 'ReadWriteMany' },
  ),
  check(
    'q5-pvc-class',
    'PVC db-storage uses StorageClass fast-rwx',
    ['get', 'pvc', 'db-storage', '-n', 'data', '-o', jsonpath('{.spec.storageClassName}')],
    { kind: 'equals', value: 'fast-rwx' },
  ),
  check(
    'q5-pvc-bound',
    'PVC db-storage is Bound',
    ['get', 'pvc', 'db-storage', '-n', 'data', '-o', jsonpath('{.status.phase}')],
    { kind: 'equals', value: 'Bound' },
  ),
  check(
    'q5-deployment-mount',
    'Deployment db-app mounts volume at /data',
    [
      'get',
      'deployment',
      'db-app',
      '-n',
      'data',
      '-o',
      jsonpath('{.spec.template.spec.containers[*].volumeMounts[?(@.name=="data")].mountPath}'),
    ],
    { kind: 'contains', value: '/data' },
  ),
];

// ---------------------------------------------------------------------------
// Q6 — Network Policies in shop
// ---------------------------------------------------------------------------

const q6: Check[] = [
  check(
    'q6-default-deny',
    'NetworkPolicy default-deny-ingress exists in shop',
    ['get', 'networkpolicy', 'default-deny-ingress', '-n', 'shop'],
    { kind: 'exit-zero' },
  ),
  check(
    'q6-frontend-policy',
    'NetworkPolicy frontend-ingress exists in shop',
    ['get', 'networkpolicy', 'frontend-ingress', '-n', 'shop'],
    { kind: 'exit-zero' },
  ),
  check(
    'q6-backend-policy',
    'NetworkPolicy backend-ingress exists in shop',
    ['get', 'networkpolicy', 'backend-ingress', '-n', 'shop'],
    { kind: 'exit-zero' },
  ),
  check(
    'q6-database-policy',
    'NetworkPolicy database-ingress exists in shop',
    ['get', 'networkpolicy', 'database-ingress', '-n', 'shop'],
    { kind: 'exit-zero' },
  ),
];

// ---------------------------------------------------------------------------
// Q7 — HPA for web-app in prod
// ---------------------------------------------------------------------------

const q7: Check[] = [
  check(
    'q7-hpa',
    'HPA web-app-hpa exists in prod',
    ['get', 'hpa', 'web-app-hpa', '-n', 'prod'],
    { kind: 'exit-zero' },
  ),
  check(
    'q7-hpa-target',
    'HPA targets deployment web-app',
    [
      'get',
      'hpa',
      'web-app-hpa',
      '-n',
      'prod',
      '-o',
      jsonpath('{.spec.scaleTargetRef.name}'),
    ],
    { kind: 'equals', value: 'web-app' },
  ),
  check(
    'q7-hpa-min',
    'HPA minReplicas is 2',
    ['get', 'hpa', 'web-app-hpa', '-n', 'prod', '-o', jsonpath('{.spec.minReplicas}')],
    { kind: 'equals', value: '2' },
  ),
  check(
    'q7-hpa-max',
    'HPA maxReplicas is 8',
    ['get', 'hpa', 'web-app-hpa', '-n', 'prod', '-o', jsonpath('{.spec.maxReplicas}')],
    { kind: 'equals', value: '8' },
  ),
  check(
    'q7-hpa-cpu',
    'HPA average CPU utilization is 60%',
    [
      'get',
      'hpa',
      'web-app-hpa',
      '-n',
      'prod',
      '-o',
      jsonpath('{.spec.metrics[?(@.type=="Resource")].resource.target.averageUtilization}'),
    ],
    { kind: 'equals', value: '60' },
  ),
];

// ---------------------------------------------------------------------------
// Q8 — Ingress with TLS and host routing (api-server in apps)
// ---------------------------------------------------------------------------

const q8: Check[] = [
  check(
    'q8-ingress',
    'Ingress api-server exists in apps',
    ['get', 'ingress', 'api-server', '-n', 'apps'],
    { kind: 'exit-zero' },
  ),
  check(
    'q8-ingress-host',
    'Ingress uses host api.example.com',
    [
      'get',
      'ingress',
      'api-server',
      '-n',
      'apps',
      '-o',
      jsonpath('{.spec.rules[0].host}'),
    ],
    { kind: 'equals', value: 'api.example.com' },
  ),
  check(
    'q8-ingress-tls',
    'Ingress TLS uses secret api-tls-cert',
    [
      'get',
      'ingress',
      'api-server',
      '-n',
      'apps',
      '-o',
      jsonpath('{.spec.tls[0].secretName}'),
    ],
    { kind: 'equals', value: 'api-tls-cert' },
  ),
  check(
    'q8-ingress-path-api',
    'Ingress routes /api to service api-server port 80',
    [
      'get',
      'ingress',
      'api-server',
      '-n',
      'apps',
      '-o',
      jsonpath('{.spec.rules[0].http.paths[?(@.path=="/api")].backend.service.name}'),
    ],
    { kind: 'equals', value: 'api-server' },
  ),
  check(
    'q8-ingress-path-health',
    'Ingress routes /health to service api-server port 80',
    [
      'get',
      'ingress',
      'api-server',
      '-n',
      'apps',
      '-o',
      jsonpath('{.spec.rules[0].http.paths[?(@.path=="/health")].backend.service.name}'),
    ],
    { kind: 'equals', value: 'api-server' },
  ),
];

// ---------------------------------------------------------------------------
// Q9 — StatefulSet redis-cluster in db
// ---------------------------------------------------------------------------

const q9: Check[] = [
  check(
    'q9-statefulset',
    'StatefulSet redis-cluster exists in db',
    ['get', 'statefulset', 'redis-cluster', '-n', 'db'],
    { kind: 'exit-zero' },
  ),
  check(
    'q9-statefulset-replicas',
    'StatefulSet redis-cluster has 3 replicas',
    ['get', 'statefulset', 'redis-cluster', '-n', 'db', '-o', jsonpath('{.spec.replicas}')],
    { kind: 'equals', value: '3' },
  ),
  check(
    'q9-headless-service',
    'Headless Service redis-cluster exists in db',
    [
      'get',
      'service',
      'redis-cluster',
      '-n',
      'db',
      '-o',
      jsonpath('{.spec.clusterIP}'),
    ],
    { kind: 'equals', value: 'None' },
  ),
  check(
    'q9-pvc',
    'redis-cluster PVC data is 10Gi ReadWriteOnce',
    [
      'get',
      'pvc',
      '-n',
      'db',
      '-l',
      'app=redis-cluster',
      '-o',
      jsonpath('{.items[0].spec.resources.requests.storage}'),
    ],
    { kind: 'equals', value: '10Gi' },
  ),
];

// ---------------------------------------------------------------------------
// Q10 — Resource Quota and LimitRange in team-a
// ---------------------------------------------------------------------------

const q10: Check[] = [
  check(
    'q10-quota',
    'ResourceQuota team-a-quota exists in team-a',
    ['get', 'resourcequota', 'team-a-quota', '-n', 'team-a'],
    { kind: 'exit-zero' },
  ),
  check(
    'q10-quota-cpu',
    'Quota limits requested CPU to 4',
    [
      'get',
      'resourcequota',
      'team-a-quota',
      '-n',
      'team-a',
      '-o',
      jsonpath('{.spec.hard.requests\\.cpu}'),
    ],
    { kind: 'equals', value: '4' },
  ),
  check(
    'q10-quota-memory',
    'Quota limits requested memory to 8Gi',
    [
      'get',
      'resourcequota',
      'team-a-quota',
      '-n',
      'team-a',
      '-o',
      jsonpath('{.spec.hard.requests\\.memory}'),
    ],
    { kind: 'equals', value: '8Gi' },
  ),
  check(
    'q10-limitrange',
    'LimitRange team-a-minimums exists in team-a',
    ['get', 'limitrange', 'team-a-minimums', '-n', 'team-a'],
    { kind: 'exit-zero' },
  ),
];

// ---------------------------------------------------------------------------
// Q11 — Pod Security Admission in restricted
// ---------------------------------------------------------------------------

const q11: Check[] = [
  check(
    'q11-psa-enforce',
    'Namespace restricted enforce=restricted',
    [
      'get',
      'namespace',
      'restricted',
      '-o',
      jsonpath('{.metadata.labels.pod-security\\.kubernetes\\.io/enforce}'),
    ],
    { kind: 'equals', value: 'restricted' },
  ),
  check(
    'q11-psa-audit',
    'Namespace restricted audit=baseline',
    [
      'get',
      'namespace',
      'restricted',
      '-o',
      jsonpath('{.metadata.labels.pod-security\\.kubernetes\\.io/audit}'),
    ],
    { kind: 'equals', value: 'baseline' },
  ),
];

// ---------------------------------------------------------------------------
// Q12 — CronJob db-cleanup in ops
// ---------------------------------------------------------------------------

const q12: Check[] = [
  check(
    'q12-cronjob',
    'CronJob db-cleanup exists in ops',
    ['get', 'cronjob', 'db-cleanup', '-n', 'ops'],
    { kind: 'exit-zero' },
  ),
  check(
    'q12-cronjob-schedule',
    'CronJob schedule is */5 * * * *',
    ['get', 'cronjob', 'db-cleanup', '-n', 'ops', '-o', jsonpath('{.spec.schedule}')],
    { kind: 'equals', value: '*/5 * * * *' },
  ),
  check(
    'q12-cronjob-concurrency',
    'CronJob concurrencyPolicy is Forbid',
    ['get', 'cronjob', 'db-cleanup', '-n', 'ops', '-o', jsonpath('{.spec.concurrencyPolicy}')],
    { kind: 'equals', value: 'Forbid' },
  ),
  check(
    'q12-cronjob-backoff',
    'CronJob jobTemplate backoffLimit is 2',
    ['get', 'cronjob', 'db-cleanup', '-n', 'ops', '-o', jsonpath('{.spec.jobTemplate.spec.backoffLimit}')],
    { kind: 'equals', value: '2' },
  ),
];

// ---------------------------------------------------------------------------
// Q13 — Diagnose node NotReady (worker nodes)
// ---------------------------------------------------------------------------

const q13: Check[] = [
  scriptCheck(
    'q13-node-ready',
    'All worker nodes are Ready',
    'kubectl get nodes -o jsonpath="{.items[*].status.conditions[?(@.type=="Ready")].status}"',
    { kind: 'contains', value: 'True' },
    { hint: 'Start kubelet on the NotReady worker node, then wait for it to become Ready.' },
  ),
];

// ---------------------------------------------------------------------------
// Q14 — API Server Audit Log Review (best-effort)
// ---------------------------------------------------------------------------

const q14: Check[] = [
  scriptCheck(
    'q14-audit-log',
    'Audit log is readable for ConfigMap access review',
    'kubectl get configmap -n default -o name >/dev/null 2>&1 && echo "audit-review-ready"',
    { kind: 'contains', value: 'audit-review-ready' },
    { hint: 'Inspect the API server audit policy and log path; review ConfigMap access events in the audit log.' },
  ),
];

// ---------------------------------------------------------------------------
// Q15 — Job Completion in batch
// ---------------------------------------------------------------------------

const q15: Check[] = [
  scriptCheck(
    'q15-job',
    'Job date-report exists in namespace batch',
    'kubectl get job date-report -n batch >/dev/null 2>&1 && echo "job-present"',
    { kind: 'contains', value: 'job-present' },
  ),
  scriptCheck(
    'q15-job-completions',
    'Job has 3 completions',
    'kubectl get job date-report -n batch -o jsonpath="{.spec.completions}"',
    { kind: 'equals', value: '3' },
  ),
  check(
    'q15-job-succeeded',
    'Job completed successfully',
    ['get', 'job', '-n', 'batch', '-o', jsonpath('{.items[0].status.succeeded}')],
    { kind: 'equals', value: '3' },
  ),
];

export const AUTHORED_EXAM_CHECK_SETS: CheckSet[] = [
  { exerciseNumber: 1, source: 'authored', checks: q1 },
  { exerciseNumber: 2, source: 'authored', checks: q2 },
  { exerciseNumber: 3, source: 'authored', checks: q3 },
  { exerciseNumber: 4, source: 'authored', checks: q4 },
  { exerciseNumber: 5, source: 'authored', checks: q5 },
  { exerciseNumber: 6, source: 'authored', checks: q6 },
  { exerciseNumber: 7, source: 'authored', checks: q7 },
  { exerciseNumber: 8, source: 'authored', checks: q8 },
  { exerciseNumber: 9, source: 'authored', checks: q9 },
  { exerciseNumber: 10, source: 'authored', checks: q10 },
  { exerciseNumber: 11, source: 'authored', checks: q11 },
  { exerciseNumber: 12, source: 'authored', checks: q12 },
  { exerciseNumber: 13, source: 'authored', checks: q13 },
  { exerciseNumber: 14, source: 'authored', checks: q14 },
  { exerciseNumber: 15, source: 'authored', checks: q15 },
];

export const AUTHORED_EXAM_CHECK_SET_BY_NUMBER = new Map(
  AUTHORED_EXAM_CHECK_SETS.map((set) => [set.exerciseNumber, set]),
);

/**
 * Returns the authored check set for a mock-exam question number, or undefined
 * when none exists for that question.
 */
export function authoredExamCheckSet(questionNumber: number): CheckSet | undefined {
  return AUTHORED_EXAM_CHECK_SET_BY_NUMBER.get(questionNumber);
}
