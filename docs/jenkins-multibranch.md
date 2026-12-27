# Jenkins GitHub PR Multibranch job

`Jenkinsfile.multibranch` is a read-only PR validation/build pipeline. It
checks out the revision selected by Jenkins GitHub Branch Source, validates
that the PR targets `development` or `main`, initializes the content
submodule, and runs shell validation, dependency installation, typecheck,
unit tests, topology tests, and the web build. It does not merge, deploy,
write to GitHub, or require the `GITHUB_TOKEN` used by the existing manual
`Jenkinsfile` flow.

## Jenkins UI configuration

Create a new **Multibranch Pipeline** item (for example,
`cka-simulator-prs`) and set:

1. **Branch Sources → GitHub**: repository `albaragista/cka-simulator` and a
   GitHub App or username/PAT credential with repository read/metadata access.
2. **Behaviors → Discover pull requests from origin**: choose **The current
   pull request revision**. Do not select a merge revision; the pipeline must
   build the PR's source branch revision.
3. **Behaviors → Filter by name (with wildcards)**: include `PR-*` and exclude
   everything else. This prevents ordinary branch builds. Configure the GitHub
   source's target-branch filter, if available, to include only
   `development` and `main`; the checked-in validator is the fail-closed
   enforcement even if that UI filter is unavailable.
4. **Build Configuration → by Jenkinsfile**: script path
   `Jenkinsfile.multibranch`, SCM source from the Branch Source, and automatic
   branch indexing enabled.
5. **Scan Multibranch Pipeline Triggers**: enable periodic indexing (for
   example, every 5 minutes) or the GitHub webhook trigger. For webhook mode,
   add a GitHub repository webhook pointing to
   `https://<jenkins-host>/github-webhook/`, content type `application/json`,
   and enable **Pull requests** (opened, synchronize, reopened, and closed as
   desired). Jenkins must be reachable by GitHub over HTTPS.

The GitHub credential is only for branch discovery/checkout. No credential is
needed by the Jenkinsfile itself. Protect the item with the normal Jenkins
authorization strategy and retain the existing controller CSRF protection.

## Required Jenkins API/config work (not performed here)

An administrator still has to create the item, install/configure the GitHub
Branch Source and Pipeline plugins, select the repository credential, set the
Jenkinsfile script path, configure webhook/indexing, and grant the agent a
NodeJS installation named `NodeJS`. If the agent does not already have a
compatible Node.js tool, configure that installation or change the tool name
in the Jenkinsfile. These controller, credential, webhook, and GitHub settings
are intentionally not changed from the repository.

The existing root `Jenkinsfile` is a separate parameterized flow. It performs
GitHub API resolution, owner approval, optional merge, and optional SSM deploy;
it should remain in its current manually managed job and must not be selected
for this PR-only Multibranch item.
