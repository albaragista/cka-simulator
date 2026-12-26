# Admin AWS read-only permissions

The Admin Console AWS cards are intentionally read-only. A deployment may grant
only `ce:GetCostAndUsage`, `ec2:Describe*`, `eks:Describe*`, and
`cloudwatch:GetMetricData` to its AWS integration role. No start, stop, delete,
resize, scale, or credential permissions are required. Responses are cached for
15 minutes and an unavailable AWS integration returns an empty, safe result.
