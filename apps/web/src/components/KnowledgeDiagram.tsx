export type DiagramKind =
  | 'architecture'
  | 'workloads'
  | 'scheduling'
  | 'networking'
  | 'storage'
  | 'security'
  | 'troubleshooting'
  | 'gitops';

function Box({ x, y, w, h, title, sub, accent = '#38bdf8' }: {
  x: number; y: number; w: number; h: number; title: string; sub?: string; accent?: string;
}) {
  return (
    <g>
      <rect x={x} y={y} width={w} height={h} rx={8} fill="var(--color-ink-2)" stroke={accent} strokeWidth={1.4} />
      <text x={x + w / 2} y={y + (sub ? 21 : h / 2 + 4)} textAnchor="middle" fill="var(--color-inv)" fontSize="11.5" fontWeight="600">
        {title}
      </text>
      {sub ? (
        <text x={x + w / 2} y={y + 37} textAnchor="middle" fill="var(--color-inv-muted)" fontSize="9.5">
          {sub}
        </text>
      ) : null}
    </g>
  );
}

function Arrow({ x1, y1, x2, y2 }: { x1: number; y1: number; x2: number; y2: number }) {
  return (
    <line
      x1={x1}
      y1={y1}
      x2={x2}
      y2={y2}
      stroke="var(--color-inv-muted)"
      strokeWidth={1.5}
      markerEnd="url(#kw-arrow)"
    />
  );
}

export function KnowledgeDiagram({ kind }: { kind: DiagramKind }) {
  return (
    <div className="w-full max-w-full overflow-x-auto rounded-lg border border-ink-line bg-ink-3/40 p-3">
      <svg viewBox="0 0 640 120" className="h-28 w-full min-w-[520px]" role="img" aria-label={`${kind} flowchart`}>
        <defs>
          <marker id="kw-arrow" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
            <path d="M0,0 L8,3 L0,6 Z" fill="var(--color-inv-muted)" />
          </marker>
        </defs>
        {kind === 'architecture' && (
          <>
            <Box x={16} y={32} w={110} h={52} title="kubectl" sub="API Client" accent="#38bdf8" />
            <Arrow x1={126} y1={58} x2={166} y2={58} />
            <Box x={168} y={32} w={130} h={52} title="kube-apiserver" sub="AuthN · AuthZ · Valid" accent="#10b981" />
            <Arrow x1={298} y1={58} x2={338} y2={58} />
            <Box x={340} y={32} w={110} h={52} title="etcd" sub="Cluster State" accent="#f59e0b" />
            <Arrow x1={450} y1={58} x2={490} y2={58} />
            <Box x={492} y={32} w={132} h={52} title="kubelet / CRI" sub="Node Pod Runtime" accent="#a78bfa" />
          </>
        )}
        {kind === 'workloads' && (
          <>
            <Box x={16} y={32} w={120} h={52} title="Deployment" sub="Rolling / Rollback" accent="#38bdf8" />
            <Arrow x1={136} y1={58} x2={176} y2={58} />
            <Box x={178} y={32} w={120} h={52} title="ReplicaSet" sub="Desired Replicas" accent="#10b981" />
            <Arrow x1={298} y1={58} x2={338} y2={58} />
            <Box x={340} y={32} w={125} h={52} title="Pod (Labels)" sub="Containers + Vol" accent="#f59e0b" />
            <Arrow x1={465} y1={58} x2={505} y2={58} />
            <Box x={507} y={32} w={118} h={52} title="Config / Secret" sub="Env & Mounts" accent="#a78bfa" />
          </>
        )}
        {kind === 'scheduling' && (
          <>
            <Box x={16} y={32} w={130} h={52} title="Pod Spec" sub="Requests / Priority" accent="#38bdf8" />
            <Arrow x1={146} y1={58} x2={186} y2={58} />
            <Box x={188} y={32} w={135} h={52} title="kube-scheduler" sub="Filter & Score" accent="#10b981" />
            <Arrow x1={323} y1={58} x2={363} y2={58} />
            <Box x={365} y={32} w={125} h={52} title="Target Node" sub="Cordon / Drain" accent="#f59e0b" />
            <Arrow x1={490} y1={58} x2={520} y2={58} />
            <Box x={522} y={32} w={102} h={52} title="HPA" sub="Auto-scale" accent="#a78bfa" />
          </>
        )}
        {kind === 'networking' && (
          <>
            <Box x={16} y={32} w={122} h={52} title="Client / Ingress" sub="Gateway / Route" accent="#38bdf8" />
            <Arrow x1={138} y1={58} x2={178} y2={58} />
            <Box x={180} y={32} w={125} h={52} title="Service" sub="ClusterIP / NodePort" accent="#10b981" />
            <Arrow x1={305} y1={58} x2={345} y2={58} />
            <Box x={347} y={32} w={125} h={52} title="Endpoints" sub="Selector Match" accent="#f59e0b" />
            <Arrow x1={472} y1={58} x2={506} y2={58} />
            <Box x={508} y={32} w={116} h={52} title="NetworkPolicy" sub="Ingress / Egress" accent="#f43f5e" />
          </>
        )}
        {kind === 'storage' && (
          <>
            <Box x={16} y={32} w={125} h={52} title="StorageClass" sub="Provisioner / WFFC" accent="#38bdf8" />
            <Arrow x1={141} y1={58} x2={181} y2={58} />
            <Box x={183} y={32} w={130} h={52} title="PV" sub="Capacity · Access" accent="#10b981" />
            <Arrow x1={313} y1={58} x2={353} y2={58} />
            <Box x={355} y={32} w={125} h={52} title="PVC" sub="Bound Claim" accent="#f59e0b" />
            <Arrow x1={480} y1={58} x2={514} y2={58} />
            <Box x={516} y={32} w={108} h={52} title="Pod Mount" sub="volumeMounts" accent="#a78bfa" />
          </>
        )}
        {kind === 'security' && (
          <>
            <Box x={16} y={32} w={130} h={52} title="ServiceAccount" sub="Pod Identity" accent="#38bdf8" />
            <Arrow x1={146} y1={58} x2={186} y2={58} />
            <Box x={188} y={32} w={130} h={52} title="RoleBinding" sub="NS / ClusterWide" accent="#10b981" />
            <Arrow x1={318} y1={58} x2={358} y2={58} />
            <Box x={360} y={32} w={128} h={52} title="Role / Rules" sub="Verbs · Resources" accent="#f59e0b" />
            <Arrow x1={488} y1={58} x2={518} y2={58} />
            <Box x={520} y={32} w={104} h={52} title="PSS / TLS" sub="Enforce Policy" accent="#f43f5e" />
          </>
        )}
        {kind === 'troubleshooting' && (
          <>
            <Box x={16} y={32} w={125} h={52} title="Symptom" sub="Pending / Crash / 503" accent="#f43f5e" />
            <Arrow x1={141} y1={58} x2={181} y2={58} />
            <Box x={183} y={32} w={130} h={52} title="Inspect" sub="describe · logs · debug" accent="#38bdf8" />
            <Arrow x1={313} y1={58} x2={353} y2={58} />
            <Box x={355} y={32} w={130} h={52} title="Control Plane" sub="manifests · kubelet" accent="#f59e0b" />
            <Arrow x1={485} y1={58} x2={515} y2={58} />
            <Box x={517} y={32} w={107} h={52} title="Verify" sub="Ready & Healthy" accent="#10b981" />
          </>
        )}
        {kind === 'gitops' && (
          <>
            <Box x={16} y={32} w={125} h={52} title="Helm / Kustomize" sub="Templates & Overlays" accent="#38bdf8" />
            <Arrow x1={141} y1={58} x2={181} y2={58} />
            <Box x={183} y={32} w={130} h={52} title="CRD / Schema" sub="kubectl explain" accent="#10b981" />
            <Arrow x1={313} y1={58} x2={353} y2={58} />
            <Box x={355} y={32} w={130} h={52} title="Argo CD / Git" sub="Sync & Reconcile" accent="#f59e0b" />
            <Arrow x1={485} y1={58} x2={515} y2={58} />
            <Box x={517} y={32} w={107} h={52} title="Cluster" sub="Live State" accent="#a78bfa" />
          </>
        )}
      </svg>
    </div>
  );
}
