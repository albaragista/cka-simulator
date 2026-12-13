/**
 * Exam prep: seed the mock exam's BROKEN initial cluster state.
 *
 * Each step recreates the pre-fix scenario described by its question (a crashing
 * Deployment, a mismatched Service selector, missing RBAC, etc.) so the authored
 * checks in `grader/exam-checks.ts` fail until the learner fixes them. Seeding an
 * empty cluster would make every check trivially fail in the wrong way or, worse,
 * accidentally pass; the learner must diagnose a realistic fault.
 *
 * Steps are idempotent because a session can be prepped more than once: create
 * is pipe-to-apply, presence is delete `--ignore-not-found`, and anything that
 * must be absent (CRs, HPA, Ingress, NetworkPolicy, PSA labels) is removed first.
 */

import type { ClusterClient, CommandResult } from '../grader/types.ts';

export interface PrepStep {
  questionNumber: number;
  title: string;
  /** Idempotent shell script seeding the broken environment for this question. */
  script: string;
}

export interface PrepStepResult {
  questionNumber: number;
  title: string;
  /** First non-empty line of the script. */
  command: string;
  ok: boolean;
  result: CommandResult;
}

export interface ExamPrepReport {
  status: 'done';
  startedAt: string; // ISO
  finishedAt: string; // ISO
  ok: boolean;
  steps: PrepStepResult[];
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim())?.trim() ?? text.trim();
}

export const EXAM_PREP_STEPS: PrepStep[] = [
  {
    questionNumber: 1,
    title: 'Fix a CrashLoopBackOff Deployment',
    script: `set +e
kubectl create namespace prod --dry-run=client -o yaml | kubectl apply -f -
kubectl delete configmap payments-api-config -n prod --ignore-not-found
cat <<'EOF' | kubectl apply -f -
apiVersion: apps/v1
kind: Deployment
metadata:
  name: payments-api
  namespace: prod
spec:
  replicas: 1
  selector:
    matchLabels:
      app: payments-api
  template:
    metadata:
      labels:
        app: payments-api
    spec:
      containers:
        - name: payments-api
          image: busybox:1.36
          command: ["sh", "-c", "cat /etc/app/app.env && sleep 3600"]
EOF
exit 0`,
  },
  {
    questionNumber: 2,
    title: 'Service Selector Mismatch',
    script: `kubectl create namespace dev --dry-run=client -o yaml | kubectl apply -f -
cat <<'EOF' | kubectl apply -f -
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: dev
spec:
  replicas: 1
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: busybox:1.36
          command: ["sh", "-c", "sleep 3600"]
---
apiVersion: v1
kind: Service
metadata:
  name: web
  namespace: dev
spec:
  selector:
    app: web-wrong
  ports:
    - protocol: TCP
      port: 80
      targetPort: 80
EOF`,
  },
  {
    questionNumber: 3,
    title: 'Namespace-Scoped RBAC',
    script: `kubectl create namespace staging --dry-run=client -o yaml | kubectl apply -f -`,
  },
  {
    questionNumber: 4,
    title: 'Prepare a Node for Maintenance',
    script: `set +e
cat <<'EOF' | kubectl apply -f -
apiVersion: v1
kind: Node
metadata:
  name: worker-2
  labels:
    kubernetes.io/hostname: worker-2
    kubernetes.io/os: linux
spec:
  unschedulable: false
status:
  conditions:
    - type: Ready
      status: "True"
      reason: KubeletReady
      message: kubelet is posting ready status
      lastHeartbeatTime: "2024-01-01T00:00:00Z"
      lastTransitionTime: "2024-01-01T00:00:00Z"
---
apiVersion: v1
kind: Node
metadata:
  name: worker-1
  labels:
    kubernetes.io/hostname: worker-1
    kubernetes.io/os: linux
spec: {}
status:
  conditions:
    - type: Ready
      status: "True"
      reason: KubeletReady
      message: kubelet is posting ready status
      lastHeartbeatTime: "2024-01-01T00:00:00Z"
      lastTransitionTime: "2024-01-01T00:00:00Z"
EOF
exit 0`,
  },
  {
    questionNumber: 5,
    title: 'Persistent Storage with a StorageClass',
    script: `kubectl create namespace data --dry-run=client -o yaml | kubectl apply -f -`,
  },
  {
    questionNumber: 6,
    title: 'Restrict Network Traffic in a Namespace',
    script: `kubectl create namespace shop --dry-run=client -o yaml | kubectl apply -f -
cat <<'EOF' | kubectl apply -f -
apiVersion: apps/v1
kind: Deployment
metadata:
  name: frontend
  namespace: shop
spec:
  replicas: 1
  selector:
    matchLabels:
      app: frontend
  template:
    metadata:
      labels:
        app: frontend
    spec:
      containers:
        - name: frontend
          image: busybox:1.36
          command: ["sh", "-c", "sleep 3600"]
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: backend
  namespace: shop
spec:
  replicas: 1
  selector:
    matchLabels:
      app: backend
  template:
    metadata:
      labels:
        app: backend
    spec:
      containers:
        - name: backend
          image: busybox:1.36
          command: ["sh", "-c", "sleep 3600"]
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: database
  namespace: shop
spec:
  replicas: 1
  selector:
    matchLabels:
      app: database
  template:
    metadata:
      labels:
        app: database
    spec:
      containers:
        - name: database
          image: busybox:1.36
          command: ["sh", "-c", "sleep 3600"]
EOF
kubectl delete networkpolicy --all -n shop --ignore-not-found`,
  },
  {
    questionNumber: 7,
    title: 'Horizontal Pod Autoscaler',
    script: `kubectl create namespace prod --dry-run=client -o yaml | kubectl apply -f -
cat <<'EOF' | kubectl apply -f -
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web-app
  namespace: prod
spec:
  replicas: 1
  selector:
    matchLabels:
      app: web-app
  template:
    metadata:
      labels:
        app: web-app
    spec:
      containers:
        - name: web-app
          image: busybox:1.36
          command: ["sh", "-c", "sleep 3600"]
EOF
kubectl delete hpa --all -n prod --ignore-not-found`,
  },
  {
    questionNumber: 8,
    title: 'Ingress with TLS and Host Routing',
    script: `kubectl create namespace apps --dry-run=client -o yaml | kubectl apply -f -
cat <<'EOF' | kubectl apply -f -
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api-server
  namespace: apps
spec:
  replicas: 1
  selector:
    matchLabels:
      app: api-server
  template:
    metadata:
      labels:
        app: api-server
    spec:
      containers:
        - name: api-server
          image: busybox:1.36
          command: ["sh", "-c", "sleep 3600"]
          ports:
            - containerPort: 8080
---
apiVersion: v1
kind: Service
metadata:
  name: api-server
  namespace: apps
spec:
  type: ClusterIP
  selector:
    app: api-server
  ports:
    - protocol: TCP
      port: 80
      targetPort: 8080
EOF
kubectl delete ingress --all -n apps --ignore-not-found`,
  },
  {
    questionNumber: 9,
    title: 'StatefulSet with Stable Identity',
    script: `kubectl create namespace db --dry-run=client -o yaml | kubectl apply -f -`,
  },
  {
    questionNumber: 10,
    title: 'Resource Quotas and Admission Control',
    script: `kubectl create namespace team-a --dry-run=client -o yaml | kubectl apply -f -`,
  },
  {
    questionNumber: 11,
    title: 'Pod Security Admission',
    script: `set +e
kubectl create namespace restricted --dry-run=client -o yaml | kubectl apply -f -
kubectl label namespace restricted pod-security.kubernetes.io/enforce- pod-security.kubernetes.io/audit- --overwrite 2>/dev/null
exit 0`,
  },
  {
    questionNumber: 12,
    title: 'CronJob Scheduling and Retry Behavior',
    script: `kubectl create namespace ops --dry-run=client -o yaml | kubectl apply -f -`,
  },
  {
    questionNumber: 13,
    title: 'Diagnose a Node That Is Not Ready',
    // exam-checks.ts q13 only requires *some* node to be Ready, so its check may
    // pass trivially; the prep still seeds the described fault (a NotReady node).
    script: `set +e
cat <<'EOF' | kubectl apply -f -
apiVersion: v1
kind: Node
metadata:
  name: worker-1
  labels:
    kubernetes.io/hostname: worker-1
    kubernetes.io/os: linux
spec: {}
status:
  conditions:
    - type: Ready
      status: "False"
      reason: KubeletNotReady
      message: kubelet stopped posting node status
      lastHeartbeatTime: "2024-01-01T00:00:00Z"
      lastTransitionTime: "2024-01-01T00:00:00Z"
EOF
exit 0`,
  },
  {
    questionNumber: 14,
    title: 'API Server Audit Log Review',
    // Q14 is a read-only audit-log review: nothing is created on purpose. The
    // authored check only requires that listing ConfigMaps in default succeeds.
    script: `kubectl get configmap -n default >/dev/null`,
  },
  {
    questionNumber: 15,
    title: 'Job Completion and Failure Handling',
    script: `kubectl create namespace batch --dry-run=client -o yaml | kubectl apply -f -`,
  },
];

export const EXAM_PREP_STEP_COUNT: number = EXAM_PREP_STEPS.length;

/**
 * Seed every question's broken scenario in order. A failing step is recorded but
 * does not stop the run: the learner should see the full picture of what seeded
 * and what did not, and the prep never rejects because of a failing step.
 */
export async function prepareExamEnvironment(
  client: ClusterClient,
  steps: PrepStep[] = EXAM_PREP_STEPS,
  options: {
    now?: () => Date;
    timeoutMs?: number;
    /** Called before each step runs. */
    onStepStart?: (step: PrepStep, index: number) => void;
    /** Called after each step's result is recorded. */
    onStepDone?: (result: PrepStepResult, index: number) => void;
  } = {},
): Promise<ExamPrepReport> {
  const now = options.now ?? (() => new Date());
  const startedAt = now().toISOString();

  const results: PrepStepResult[] = [];
  for (const [index, step] of steps.entries()) {
    options.onStepStart?.(step, index);
    const result = await client.shell(step.script, options.timeoutMs ? { timeoutMs: options.timeoutMs } : undefined);
    results.push({
      questionNumber: step.questionNumber,
      title: step.title,
      command: firstLine(step.script),
      ok: result.code === 0,
      result,
    });
    options.onStepDone?.(results[results.length - 1]!, index);
  }

  const finishedAt = now().toISOString();
  return {
    status: 'done',
    startedAt,
    finishedAt,
    ok: results.every((step) => step.ok),
    steps: results,
  };
}
