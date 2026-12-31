pipeline {
  agent any
  tools {
    nodejs 'NodeJS'
  }
  options {
    buildDiscarder(logRotator(numToKeepStr: '20'))
    disableConcurrentBuilds()
    timestamps()
    skipDefaultCheckout(true)
    timeout(time: 60, unit: 'MINUTES')
  }
  parameters {
    string(
      name: 'PR',
      defaultValue: '',
      description: 'GitHub PR number to validate, preview-gate, and merge (e.g. 60). Leave blank for branch-only validation.'
    )
    string(
      name: 'BRANCH_NAME',
      defaultValue: 'development',
      description: 'Git branch matching PR head branch (e.g. feat/... for dev PRs, development for dev->main PRs, or main for branch-only checks).'
    )
    string(
      name: 'PREVIEW_BRANCH',
      defaultValue: '',
      description: 'Explicit post-merge localhost preview branch label; requires PREVIEW_SHA and PR empty or closed (no merge).'
    )
    string(
      name: 'PREVIEW_SHA',
      defaultValue: '',
      description: 'Exact 40-character commit SHA for post-merge localhost preview; requires PREVIEW_BRANCH and PR empty or closed (no merge), or FORCE_PREVIEW_SHA=true for CI-only localhost preview.'
    )
    booleanParam(
      name: 'DEPLOY_LOCALHOST_PREVIEW',
      defaultValue: true,
      description: 'Development PR preview only: deploy pinned PR head SHA to localhost ./run.sh preview before owner approval (automatically ignored for base=main).'
    )
    booleanParam(
      name: 'FORCE_PREVIEW_SHA',
      defaultValue: false,
      description: 'CI-only escape hatch: use PREVIEW_SHA for localhost preview checkout; skips owner-gate merge and post-merge substitution.'
    )
    booleanParam(
      name: 'ENABLE_SSM_DEPLOY',
      defaultValue: false,
      description: 'Production main explicit opt-in: run AWS SSM EC2 deploy from main after owner approval/merge (always ignored on development PRs).'
    )
    booleanParam(
      name: 'POST_DEPLOY_SMOKE',
      defaultValue: false,
      description: 'Explicit opt-in: run post-deploy smoke gates on main (auto-enabled when ENABLE_SSM_DEPLOY=true on main production).'
    )
    choice(
      name: 'DEPLOY_ENV',
      choices: ['auto', 'staging', 'production'],
      description: 'Target deployment environment ("auto" derives production when base=main or branch=main, else staging).'
    )
    choice(
      name: 'NEON_MIGRATION_TARGET',
      choices: ['none', 'preview', 'production'],
      description: 'Explicit Neon migration target. Set preview for development/staging; production is never inferred from the PR target.'
    )
  }
  environment {
    GITHUB_REPO = 'albaragista/cka-simulator'
  }
  stages {
    stage('Resolve PR / BRANCH_NAME & Pin SHA') {
      steps {
        checkout scm
        script {
          env.LAST_STAGE = env.STAGE_NAME
          def githubCredId = env.GITHUB_CREDENTIAL_ID ?: 'github-pat-cka'
          withEnv([
            "PARAM_PR=${params.PR ?: ''}",
            "PARAM_BRANCH_NAME=${params.BRANCH_NAME ?: ''}",
            "PARAM_PREVIEW_BRANCH=${params.PREVIEW_BRANCH ?: ''}",
            "PARAM_FORCE_PREVIEW_SHA=${params.FORCE_PREVIEW_SHA != null ? String.valueOf(params.FORCE_PREVIEW_SHA) : 'false'}",
            "PARAM_PREVIEW_SHA=${params.PREVIEW_SHA ?: ''}"
          ]) {
            withCredentials([string(credentialsId: githubCredId, variable: 'GITHUB_TOKEN')]) {
              sh '''
                set -eu
                node ./ci/jenkins-github-flow.mjs resolve
                node ./ci/jenkins-github-flow.mjs pin-sha
              '''
            }
          }

          def resolved = [:]
          for (def rawLine : readFile('.ci/resolved-target.env').split('\n')) {
            def idx = rawLine.indexOf('=')
            if (idx > 0) {
              resolved.put(rawLine.substring(0, idx).trim(), rawLine.substring(idx + 1).trim())
            }
          }
          env.FLOW_MODE = resolved.get('FLOW_MODE') ?: ''
          env.PR_NUMBER = resolved.get('PR_NUMBER') ?: ''
          env.PR_URL = resolved.get('PR_URL') ?: ''
          env.PR_TITLE = resolved.get('PR_TITLE') ?: ''
          env.PR_TLDR_B64 = resolved.get('PR_TLDR_B64') ?: ''
          env.HEAD_BRANCH = resolved.get('HEAD_BRANCH') ?: ''
          env.BASE_BRANCH = resolved.get('BASE_BRANCH') ?: ''
          env.HEAD_SHA = resolved.get('HEAD_SHA') ?: ''
          env.GIT_COMMIT = env.HEAD_SHA

          def rawDeployLocalPreview = (params.DEPLOY_LOCALHOST_PREVIEW != null)
            ? String.valueOf(params.DEPLOY_LOCALHOST_PREVIEW)
            : (env.DEPLOY_LOCALHOST_PREVIEW ?: 'true')
          def rawEnableSsmDeploy = (params.ENABLE_SSM_DEPLOY != null)
            ? String.valueOf(params.ENABLE_SSM_DEPLOY)
            : (env.ENABLE_SSM_DEPLOY ?: 'false')
          def rawPostDeploySmoke = (params.POST_DEPLOY_SMOKE != null)
            ? String.valueOf(params.POST_DEPLOY_SMOKE)
            : (env.POST_DEPLOY_SMOKE ?: 'false')
          def rawDeployEnv = (params.DEPLOY_ENV != null)
            ? String.valueOf(params.DEPLOY_ENV)
            : (env.DEPLOY_ENV ?: 'auto')

          withEnv([
            "PARAM_DEPLOY_LOCALHOST_PREVIEW=${rawDeployLocalPreview}",
            "PARAM_ENABLE_SSM_DEPLOY=${rawEnableSsmDeploy}",
            "PARAM_POST_DEPLOY_SMOKE=${rawPostDeploySmoke}",
            "PARAM_DEPLOY_ENV=${rawDeployEnv}",
            "PARAM_FORCE_PREVIEW_SHA=${params.FORCE_PREVIEW_SHA != null ? String.valueOf(params.FORCE_PREVIEW_SHA) : 'false'}",
            "PARAM_PREVIEW_SHA=${params.PREVIEW_SHA ?: ''}"
          ]) {
            sh '''
              set -eu
              node ./ci/jenkins-github-flow.mjs resolve-mode
            '''
          }

          def modeEnv = [:]
          for (def rawLine : readFile('.ci/pipeline-mode.env').split('\n')) {
            def idx = rawLine.indexOf('=')
            if (idx > 0) {
              modeEnv.put(rawLine.substring(0, idx).trim(), rawLine.substring(idx + 1).trim())
            }
          }
          env.EFFECTIVE_DEPLOY_ENV = modeEnv.get('EFFECTIVE_DEPLOY_ENV') ?: 'staging'
          env.EFFECTIVE_LOCALHOST_PREVIEW = modeEnv.get('EFFECTIVE_LOCALHOST_PREVIEW') ?: 'false'
          env.EFFECTIVE_ENABLE_SSM_DEPLOY = modeEnv.get('EFFECTIVE_ENABLE_SSM_DEPLOY') ?: 'false'
          env.EFFECTIVE_POST_DEPLOY_SMOKE = modeEnv.get('EFFECTIVE_POST_DEPLOY_SMOKE') ?: 'false'
          env.FORCE_PREVIEW_SHA = modeEnv.get('FORCE_PREVIEW_SHA') ?: 'false'
          env.PREVIEW_SHA = modeEnv.get('PREVIEW_SHA') ?: ''
          env.PIPELINE_WORKFLOW = modeEnv.get('PIPELINE_WORKFLOW') ?: ''
          env.NEON_MIGRATION_TARGET = params.NEON_MIGRATION_TARGET ?: 'none'

          env.MERGE_APPROVED = 'false'
          env.OWNER_DEPLOY_APPROVED = 'false'
          env.MERGE_COMPLETED = 'false'
          env.SSM_DEPLOYED = 'false'
          env.APPROVED_ARTIFACT_DIGEST = ''
          env.LOCAL_PREVIEW_ACTIVE = 'false'
          env.LOCAL_PREVIEW_SYNCED = 'false'
          env.LOCAL_PREVIEW_STATUS = 'not_enabled'
          env.LOCAL_PREVIEW_WEB_URL = ''
          env.DECIDED_BY = ''
          env.CANCEL_REASON_LAST = ''

          notifyTelegram('build_started')
        }
      }
    }

    stage('Jenkins-First Preflight & Preview Smoke') {
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
        }
        sh '''
          set -eu
          node --version
          test -s vendor/CKA-Certified-Kubernetes-Administrator/cheatsheet/cka-cheatsheet.md
          ./ci/validate-shell-config.sh
          ./ci/preview-mock-runner-smoke.sh
        '''
      }
    }

    stage('Verify GitHub CI & Vercel Preview Checks') {
      when {
        expression { env.FLOW_MODE != 'preview' }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          def githubCredId = env.GITHUB_CREDENTIAL_ID ?: 'github-pat-cka'
          withCredentials([string(credentialsId: githubCredId, variable: 'GITHUB_TOKEN')]) {
            sh '''
              set -eu
              node ./ci/jenkins-github-flow.mjs wait-checks
            '''
          }

          def checksEnv = [:]
          if (fileExists('.ci/github-checks-report.env')) {
            for (def rawLine : readFile('.ci/github-checks-report.env').split('\n')) {
              def idx = rawLine.indexOf('=')
              if (idx > 0) {
                checksEnv.put(rawLine.substring(0, idx).trim(), rawLine.substring(idx + 1).trim())
              }
            }
          }
          env.PREVIEW_URL = checksEnv.get('PREVIEW_URL') ?: ''
          env.VERCEL_INSPECT_URL = checksEnv.get('VERCEL_INSPECT_URL') ?: ''
        }
      }
    }

    stage('Deploy Localhost Preview & Health Check (dev PR only)') {
      when {
        allOf {
          anyOf {
            allOf {
              expression { env.FLOW_MODE == 'pr' }
              expression { env.BASE_BRANCH == 'development' }
            }
            expression { env.FLOW_MODE == 'preview' }
          }
          expression { env.EFFECTIVE_LOCALHOST_PREVIEW == 'true' }
        }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          def previewCredId = env.LOCAL_PREVIEW_CREDENTIAL_ID ?: 'local-preview-hook-token'
          try {
            withCredentials([string(credentialsId: previewCredId, variable: 'LOCAL_PREVIEW_HOOK_TOKEN')]) {
              env.LOCAL_PREVIEW_ACTIVE = 'true'
              sh '''
                set -eu
                FORCE_PREVIEW_SHA="${FORCE_PREVIEW_SHA:-false}" PREVIEW_SHA="${PREVIEW_SHA:-}" LOCAL_PREVIEW_MODE=pr-preview node ./ci/jenkins-github-flow.mjs local-preview
              '''
              env.LOCAL_PREVIEW_STATUS = 'pr_preview_healthy'
              env.LOCAL_PREVIEW_WEB_URL = 'http://localhost:5173'
              if (fileExists('.ci/local-preview.env')) {
                for (def rawLine : readFile('.ci/local-preview.env').split('\n')) {
                  def idx = rawLine.indexOf('=')
                  if (idx > 0 && rawLine.substring(0, idx).trim() == 'LOCAL_PREVIEW_WEB_URL') {
                    def urlVal = rawLine.substring(idx + 1).trim()
                    if (urlVal) {
                      env.LOCAL_PREVIEW_WEB_URL = urlVal
                    }
                  }
                }
              }
            }
          } catch (org.jenkinsci.plugins.credentialsbinding.impl.CredentialNotFoundException e) {
            if ((env.REQUIRE_LOCAL_PREVIEW ?: 'true') != 'false') {
              throw e
            }
            echo "Skipping localhost preview deploy: credential '${previewCredId}' not found and REQUIRE_LOCAL_PREVIEW=false."
          }
        }
      }
    }

    stage('Owner Preview Approval Gate') {
      when {
        anyOf {
          allOf {
            expression { env.FLOW_MODE == 'pr' }
            expression { env.FORCE_PREVIEW_SHA != 'true' }
          }
          allOf {
            expression { env.FLOW_MODE == 'branch' }
            expression { env.HEAD_BRANCH == 'main' }
            expression { env.EFFECTIVE_ENABLE_SSM_DEPLOY == 'true' }
          }
        }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          def isBranchProdDeploy = (env.FLOW_MODE == 'branch' && env.HEAD_BRANCH == 'main' && env.EFFECTIVE_ENABLE_SSM_DEPLOY == 'true')
          def approveChoice = isBranchProdDeploy ? 'Approve & Deploy' : 'Approve & Merge'
          def cancelChoice = isBranchProdDeploy ? 'Cancel Deploy' : 'Cancel Merge'
          def summaryText = isBranchProdDeploy
            ? "Branch main @ ${env.HEAD_SHA} -> AWS EC2 Production deploy (ENABLE_SSM_DEPLOY=true)"
            : "PR #${env.PR_NUMBER} (${env.HEAD_BRANCH} -> ${env.BASE_BRANCH}) @ ${env.HEAD_SHA}"
          if (fileExists('.ci/github-checks-summary.txt')) {
            summaryText = readFile('.ci/github-checks-summary.txt').trim()
          }
          def prTldrText = ''
          if (fileExists('.ci/pr-tldr.txt')) {
            try {
              def tldrSafe = sh(
                script: '''
                  set -eu
                  test ! -L .ci
                  test -d .ci
                  test ! -L .ci/pr-tldr.txt
                  test -f .ci/pr-tldr.txt
                  bytes=$(wc -c < .ci/pr-tldr.txt | tr -d "[:space:]")
                  test "$bytes" -le 8192
                ''',
                returnStatus: true
              ) == 0
              if (tldrSafe) {
                prTldrText = readFile('.ci/pr-tldr.txt').trim()
              } else {
                echo 'WARNING: Ignoring unsafe .ci/pr-tldr.txt (symlink, non-regular, or > 8 KiB).'
              }
            } catch (Throwable tldrErr) {
              echo "WARNING: Unable to read .ci/pr-tldr.txt (${tldrErr.message ?: tldrErr}); continuing with fallback."
            }
          }
          if (!prTldrText && env.PR_TITLE) {
            prTldrText = "- ${env.PR_TITLE}"
          }
          def localPreviewLine = env.LOCAL_PREVIEW_WEB_URL
            ? "Localhost Preview (./run.sh): ${env.LOCAL_PREVIEW_WEB_URL} (Backend Health 200 OK: http://localhost:5174/api/health)"
            : (env.BASE_BRANCH == 'main'
              ? 'Localhost Preview: (skipped — development PRs only)'
              : 'Localhost Preview: (not enabled for this build)')
          def previewLine = env.PREVIEW_URL
            ? "Vercel Cloud Preview: ${env.PREVIEW_URL}"
            : 'Vercel Cloud Preview: (see Vercel inspect link in summary)'
          def deployModeLine = "Target Env: ${env.EFFECTIVE_DEPLOY_ENV ?: 'staging'} | AWS SSM Deploy: ${env.EFFECTIVE_ENABLE_SSM_DEPLOY ?: 'false'} | Post-Deploy Smoke: ${env.EFFECTIVE_POST_DEPLOY_SMOKE ?: 'false'}"
          def tldrBlock = prTldrText ? "\n\nTL;DR Overview:\n${prTldrText}" : ''
          def gateMessage = "Owner Preview Approval Gate for PR #${env.PR_NUMBER}\n${deployModeLine}\n${localPreviewLine}\n${previewLine}${tldrBlock}\n\n${summaryText}\n\nReview the checks and preview links above, then choose Approve & Merge or Cancel Merge."

          def contextMd = ''
          if (fileExists('.ci/interactive-context.md')) {
            try {
              def contextSafe = sh(
                script: '''
                  set -eu
                  test ! -L .ci
                  test -d .ci
                  test ! -L .ci/interactive-context.md
                  test -f .ci/interactive-context.md
                  bytes=$(wc -c < .ci/interactive-context.md | tr -d "[:space:]")
                  test "$bytes" -le 8192
                ''',
                returnStatus: true
              ) == 0
              if (contextSafe) {
                contextMd = readFile('.ci/interactive-context.md').trim()
              } else {
                echo 'WARNING: Ignoring unsafe .ci/interactive-context.md (symlink, non-regular, or > 8 KiB).'
              }
            } catch (Throwable ctxErr) {
              echo "WARNING: Unable to read .ci/interactive-context.md (${ctxErr.message ?: ctxErr}); continuing with fallback."
            }
          }
          if (!contextMd) {
            def mdLines = [
              '### Owner Preview Approval Summary',
              '',
            ]
            if (env.LOCAL_PREVIEW_WEB_URL) {
              mdLines.add("- **Localhost Preview (`./run.sh`):** [${env.LOCAL_PREVIEW_WEB_URL}](${env.LOCAL_PREVIEW_WEB_URL}) *(Backend Health `200 OK`: `http://localhost:5174/api/health`)*")
            }
            if (env.PREVIEW_URL) {
              mdLines.add("- **Vercel Cloud Preview:** [${env.PREVIEW_URL}](${env.PREVIEW_URL})")
            }
            def prMd = env.PR_URL ? "[PR #${env.PR_NUMBER}](${env.PR_URL})" : "PR #${env.PR_NUMBER}"
            def prTitleSuffix = env.PR_TITLE ? " — ${env.PR_TITLE}" : ''
            mdLines.add("- **Pull Request:** ${prMd}${prTitleSuffix} (`${env.HEAD_BRANCH}` -> `${env.BASE_BRANCH}`, pinned SHA `${env.HEAD_SHA}`)")
            if (prTldrText) {
              mdLines.add('')
              mdLines.add('#### TL;DR Overview')
              mdLines.add(prTldrText)
            }
            mdLines.add('')
            mdLines.add('```text')
            mdLines.add(summaryText)
            mdLines.add('```')
            contextMd = mdLines.join('\n')
          }

          def decision = cancelChoice
          def cancelReason = ''
          def decidedBy = ''
          def abortedByException = false
          def gatePrompt = isBranchProdDeploy
            ? "Approve & Deploy main (${env.HEAD_SHA}) to AWS EC2 Production?"
            : "Approve & Merge PR #${env.PR_NUMBER} (${env.HEAD_BRANCH} -> ${env.BASE_BRANCH})?"
          def decisionDesc = isBranchProdDeploy
            ? 'Confirm live AWS EC2 Production deploy from main via AWS-StartSSHSession (2-tap Production gate)'
            : 'Review http://localhost:5173 and Vercel Preview above, then choose'

          notifyTelegram('approval_requested')

          try {
            def response = null
            def useFallbackInput = false
            try {
              response = askInteractive(
                prompt: gatePrompt,
                contextMarkdown: contextMd,
                slaMinutes: 60,
                submitterFilter: 'cka-simulator-owners',
                parameters: [
                  choice(
                    name: 'DECISION',
                    choices: [approveChoice, cancelChoice],
                    description: decisionDesc
                  ),
                  string(
                    name: 'CANCEL_REASON',
                    defaultValue: '',
                    description: 'If cancelling, optionally share why (if blank, pipeline asks why on PR/chat)'
                  )
                ]
              )
            } catch (NoSuchMethodError ignored) {
              useFallbackInput = true
            } catch (MissingMethodException ignored) {
              useFallbackInput = true
            }

            if (useFallbackInput) {
              echo 'askInteractive step is unavailable; falling back to Jenkins input step.'
              response = input(
                id: 'owner-preview-approval',
                message: gateMessage,
                ok: 'Submit Decision',
                submitter: 'cka-simulator-owners',
                submitterParameter: 'APPROVED_BY',
                parameters: [
                  choice(
                    name: 'DECISION',
                    choices: [approveChoice, cancelChoice],
                    description: decisionDesc
                  ),
                  string(
                    name: 'CANCEL_REASON',
                    defaultValue: '',
                    description: 'If cancelling, optionally share why (if blank, pipeline asks why on PR/chat)'
                  )
                ]
              )
            }

            if (response instanceof Map) {
              decision = response['DECISION'] ?: cancelChoice
              cancelReason = response['CANCEL_REASON'] ?: ''
              decidedBy = response['APPROVED_BY'] ?: ''
            } else {
              decision = cancelChoice
            }
          } catch (org.jenkinsci.plugins.workflow.steps.FlowInterruptedException ignored) {
            abortedByException = true
            decision = cancelChoice
            cancelReason = ''
            echo 'Owner Preview Approval Gate was aborted or denied.'
          } catch (java.util.concurrent.TimeoutException ignored) {
            abortedByException = true
            decision = cancelChoice
            cancelReason = ''
            echo 'Owner Preview Approval Gate timed out (SLA expired); failing closed to Cancel.'
          }

          if (decision == approveChoice && !abortedByException) {
            env.OWNER_DEPLOY_APPROVED = 'true'
            if (env.FLOW_MODE == 'pr') {
              env.MERGE_APPROVED = 'true'
            }
            env.APPROVED_BY = decidedBy
            env.DECIDED_BY = decidedBy
            echo "Owner gate approved by '${decidedBy ?: 'owner'}' (${approveChoice}) @ ${env.HEAD_SHA}."
          } else {
            env.OWNER_DEPLOY_APPROVED = 'false'
            env.MERGE_APPROVED = 'false'
            env.DECIDED_BY = decidedBy
            env.CANCEL_REASON_LAST = cancelReason
            if (env.LOCAL_PREVIEW_ACTIVE == 'true' && env.LOCAL_PREVIEW_SYNCED != 'true') {
              def previewCredId = env.LOCAL_PREVIEW_CREDENTIAL_ID ?: 'local-preview-hook-token'
              try {
                withCredentials([string(credentialsId: previewCredId, variable: 'LOCAL_PREVIEW_HOOK_TOKEN')]) {
                  sh '''
                    set -eu
                    LOCAL_PREVIEW_MODE=rollback-development node ./ci/jenkins-github-flow.mjs local-preview
                  '''
                  env.LOCAL_PREVIEW_SYNCED = 'true'
                  env.LOCAL_PREVIEW_STATUS = 'rolled_back'
                }
              } catch (Throwable err) {
                echo "Localhost rollback warning: ${err.message ?: err}"
              }
            }
            if (env.FLOW_MODE == 'pr') {
              def githubCredId = env.GITHUB_CREDENTIAL_ID ?: 'github-pat-cka'
              def webhookCredId = env.ORCA_WEBHOOK_CREDENTIAL_ID ?: 'orca-webhook-url'
              withEnv([
                "CANCEL_REASON=${cancelReason}",
                "CANCELLED_BY=${decidedBy}"
              ]) {
                withCredentials([string(credentialsId: githubCredId, variable: 'GITHUB_TOKEN')]) {
                  try {
                    withCredentials([string(credentialsId: webhookCredId, variable: 'ORCA_WEBHOOK_URL')]) {
                      sh '''
                        set -eu
                        node ./ci/jenkins-github-flow.mjs report-cancelled
                      '''
                    }
                  } catch (org.jenkinsci.plugins.credentialsbinding.impl.CredentialNotFoundException ignored) {
                    sh '''
                      set -eu
                      node ./ci/jenkins-github-flow.mjs report-cancelled
                    '''
                  }
                }
              }
            }
            currentBuild.result = 'ABORTED'
          }
        }
      }
    }

    stage('SHA-Locked PR Merge') {
      when {
        allOf {
          expression { env.FLOW_MODE == 'pr' }
          expression { env.MERGE_APPROVED == 'true' }
          expression { env.FORCE_PREVIEW_SHA != 'true' }
        }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          def githubCredId = env.GITHUB_CREDENTIAL_ID ?: 'github-pat-cka'
          def webhookCredId = env.ORCA_WEBHOOK_CREDENTIAL_ID ?: 'orca-webhook-url'
          withCredentials([string(credentialsId: githubCredId, variable: 'GITHUB_TOKEN')]) {
            try {
              withCredentials([string(credentialsId: webhookCredId, variable: 'ORCA_WEBHOOK_URL')]) {
                sh '''
                  set -eu
                  node ./ci/jenkins-github-flow.mjs merge
                '''
              }
            } catch (org.jenkinsci.plugins.credentialsbinding.impl.CredentialNotFoundException ignored) {
              sh '''
                set -eu
                node ./ci/jenkins-github-flow.mjs merge
              '''
            }
          }
          env.MERGE_COMPLETED = 'true'

          if (env.LOCAL_PREVIEW_ACTIVE == 'true') {
            def previewCredId = env.LOCAL_PREVIEW_CREDENTIAL_ID ?: 'local-preview-hook-token'
            withCredentials([string(credentialsId: previewCredId, variable: 'LOCAL_PREVIEW_HOOK_TOKEN')]) {
              sh '''
                set -eu
                LOCAL_PREVIEW_MODE=post-merge node ./ci/jenkins-github-flow.mjs local-preview
              '''
              env.LOCAL_PREVIEW_SYNCED = 'true'
              env.LOCAL_PREVIEW_STATUS = 'synced_post_merge'
            }
          }
        }
      }
    }

    stage('Build immutable release artifact (deploy or migration)') {
      when {
        anyOf {
          expression { ['preview', 'production'].contains(env.NEON_MIGRATION_TARGET) }
          allOf {
            expression { env.EFFECTIVE_ENABLE_SSM_DEPLOY == 'true' }
            expression { env.OWNER_DEPLOY_APPROVED == 'true' }
            expression {
              (env.FLOW_MODE == 'branch' && env.HEAD_BRANCH == 'main') ||
                (env.FLOW_MODE == 'pr' && env.MERGE_APPROVED == 'true' && env.BASE_BRANCH == 'main')
            }
          }
        }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          def prodOrigin = env.PROD_APP_BASE_URL ?: 'https://cka-simulator.just-abay.com'
          def prodWsOrigin = env.PROD_WS_BASE_URL ?: 'wss://cka-simulator.just-abay.com'
          def neonAuthUrl = env.PROD_NEON_AUTH_URL ?: ''
          withEnv([
            "GIT_COMMIT=${env.GIT_COMMIT}",
            "VITE_API_BASE_URL=${prodOrigin}",
            "VITE_WS_BASE_URL=${prodWsOrigin}",
            "VITE_NEON_AUTH_URL=${neonAuthUrl}",
            'RELEASE_BUNDLE_FILE=.ci/release-bundle.tar.gz',
            'ARTIFACT_PROVENANCE_FILE=.ci/release-provenance.json'
          ]) {
            sh '''#!/usr/bin/env bash
              set +x
              set -euo pipefail
              git submodule update --init --recursive
              node ./ci/check-lockfile-hygiene.mjs
              npm ci
              npm run build
              ./ci/build-release-bundle.sh
            '''
          }
          def provDigest = sh(
            script: '''#!/usr/bin/env bash
              set +x
              set -euo pipefail
              python3 -c 'import json; print(json.load(open(".ci/release-provenance.json"))["artifactDigest"])'
            ''',
            returnStdout: true
          ).trim()
          if (!(provDigest ==~ /^sha256:[0-9a-f]{64}$/)) {
            error("Invalid artifactDigest in .ci/release-provenance.json: '${provDigest}'")
          }
          env.APPROVED_ARTIFACT_DIGEST = provDigest
        }
      }
    }

    stage('Validate and trigger Neon migration (explicit target)') {
      when {
        expression { ['preview', 'production'].contains(env.NEON_MIGRATION_TARGET) }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          withEnv([
            "HEAD_SHA=${env.HEAD_SHA}",
            "TARGET=${env.NEON_MIGRATION_TARGET}"
          ]) {
            sh '''#!/usr/bin/env bash
              set +x
              set -euo pipefail
              node ./ci/validate-neon-migration.mjs --detect
            '''
          }
          def migrationRequired = false
          if (fileExists('.ci/neon-migration.env')) {
            migrationRequired = readFile('.ci/neon-migration.env').contains('NEON_MIGRATION_REQUIRED=true')
          }
          if (migrationRequired) {
            def migrationJob = env.NEON_MIGRATION_JOB_NAME ?: 'cka-neon-migration'
            echo "Migration schema changed; triggering ${migrationJob} for ${env.NEON_MIGRATION_TARGET} at ${env.HEAD_SHA}."
            def migrationBuild = build(
              job: migrationJob,
              wait: true,
              propagate: false,
              parameters: [
                string(name: 'TARGET', value: env.NEON_MIGRATION_TARGET),
                string(name: 'REVISION', value: env.HEAD_SHA),
                string(name: 'REASON', value: "sample ${env.PR_NUMBER ?: env.HEAD_BRANCH ?: 'branch'} schema change")
              ]
            )
            def migrationResult = migrationBuild?.result ?: 'FAILURE'
            if (migrationResult != 'SUCCESS') {
              error("Neon migration job ${migrationJob} returned ${migrationResult}; restart/deploy is blocked.")
            }
            env.NEON_MIGRATION_STATUS = 'SUCCESS'
          } else {
            env.NEON_MIGRATION_STATUS = 'NOT_REQUIRED'
            echo 'No Neon migration SQL changed; downstream migration job not triggered.'
          }
        }
      }
    }

    stage('AWS SSM deploy from main (explicit opt-in)') {
      when {
        allOf {
          expression { env.EFFECTIVE_ENABLE_SSM_DEPLOY == 'true' }
          expression { env.OWNER_DEPLOY_APPROVED == 'true' }
          expression {
            (env.FLOW_MODE == 'branch' && env.HEAD_BRANCH == 'main') ||
              (env.FLOW_MODE == 'pr' && env.MERGE_APPROVED == 'true' && env.BASE_BRANCH == 'main')
          }
        }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          def prodOrigin = env.PROD_APP_BASE_URL ?: 'https://cka-simulator.just-abay.com'
          def prodWsOrigin = env.PROD_WS_BASE_URL ?: 'wss://cka-simulator.just-abay.com'
          def neonAuthUrl = env.PROD_NEON_AUTH_URL ?: ''
          def awsRegion = env.PROD_AWS_REGION ?: 'ap-southeast-2'
          def ssmTransport = env.PROD_SSM_TRANSPORT ?: 'ssh-session'
          def extraPath = '/var/jenkins_home/tools/aws-cli/bin:/var/jenkins_home/tools/aws-cli/v2/current/bin:/var/jenkins_home/tools/session-manager-plugin/bin:/usr/local/bin'

          // Bind Production AWS & SSH credentials strictly post-2-tap-gate (SSM-DEPLOY-02 / SSMSSH-05)
          def awsCredId = env.AWS_CREDENTIALS_ID ?: 'aws-prod-ssm-refresh'
          def ec2CredId = env.EC2_INSTANCE_CREDENTIAL_ID ?: 'prod-ec2-instance-id'
          def accountCredId = env.AWS_ACCOUNT_CREDENTIAL_ID ?: 'prod-aws-account-id'
          def sshKeyCredId = env.SSM_SSH_KEY_CREDENTIAL_ID ?: 'prod-ec2-ssm-ssh-key'
          def knownHostsCredId = env.SSM_SSH_KNOWN_HOSTS_CREDENTIAL_ID ?: 'prod-ec2-ssm-known-hosts'

          withCredentials([
            [
              $class: 'AmazonWebServicesCredentialsBinding',
              credentialsId: awsCredId,
              accessKeyVariable: 'AWS_ACCESS_KEY_ID',
              secretKeyVariable: 'AWS_SECRET_ACCESS_KEY'
            ],
            string(credentialsId: ec2CredId, variable: 'PROD_EC2_INSTANCE_ID'),
            string(credentialsId: accountCredId, variable: 'PROD_AWS_ACCOUNT_ID'),
            sshUserPrivateKey(
              credentialsId: sshKeyCredId,
              keyFileVariable: 'SSM_SSH_KEY_FILE',
              usernameVariable: 'SSM_SSH_USER'
            ),
            file(credentialsId: knownHostsCredId, variable: 'SSM_SSH_KNOWN_HOSTS_FILE')
          ]) {
            withEnv([
              "PATH=${extraPath}:${env.PATH}",
              "DEPLOY_ENV=${env.EFFECTIVE_DEPLOY_ENV}",
              "SSM_TRANSPORT=${ssmTransport}",
              'ALLOWED_SSM_DOCUMENT=AWS-RunShellScript',
              'SSM_DOCUMENT_NAME=AWS-RunShellScript',
              "ALLOWED_AWS_REGION=${awsRegion}",
              "AWS_REGION=${awsRegion}",
              "VITE_API_BASE_URL=${prodOrigin}",
              "VITE_WS_BASE_URL=${prodWsOrigin}",
              "VITE_NEON_AUTH_URL=${neonAuthUrl}",
              'RELEASE_BUNDLE_FILE=.ci/release-bundle.tar.gz',
              'ARTIFACT_PROVENANCE_FILE=.ci/release-provenance.json',
              'DEPLOY_ATTESTATION_FILE=.ci/deployed-release.json',
              "APPROVED_DEPLOY_COMMIT_SHA=${env.GIT_COMMIT}",
              "APPROVED_ARTIFACT_DIGEST=${env.APPROVED_ARTIFACT_DIGEST}",
              "SSM_COMMANDS=cka-simulator-deploy --artifact-digest ${env.APPROVED_ARTIFACT_DIGEST}"
            ]) {
              // Fail-closed SSM deploy policy checks remain enforced verbatim in ./ci/deploy-ssm.sh.
              // Keep credential bindings purely inside bash env (never Groovy string interpolation).
              sh '''#!/usr/bin/env bash
                set +x
                set -euo pipefail
                export ALLOWED_AWS_ACCOUNT_ID="$PROD_AWS_ACCOUNT_ID"
                export AWS_ACCOUNT_ID="$PROD_AWS_ACCOUNT_ID"
                export ALLOWED_SSM_TARGETS="$PROD_EC2_INSTANCE_ID"
                export SSM_INSTANCE_IDS="$PROD_EC2_INSTANCE_ID"
                caller_acct="$(aws sts get-caller-identity --query 'Account' --output text | tr -d '[:space:]')"
                [[ "$caller_acct" == "$AWS_ACCOUNT_ID" ]] || { echo 'ERROR: AWS caller account does not match approved AWS_ACCOUNT_ID.' >&2; exit 1; }
                ./ci/stage-release-artifact.sh
                ./ci/deploy-ssm.sh
              '''
            }
          }
          env.SSM_DEPLOYED = 'true'
        }
      }
    }

    stage('Post-deploy smoke gates (prod SSM / opt-in)') {
      when {
        allOf {
          expression {
            env.EFFECTIVE_POST_DEPLOY_SMOKE == 'true' ||
              (env.SSM_DEPLOYED == 'true' && env.EFFECTIVE_DEPLOY_ENV == 'production')
          }
          expression {
            env.SSM_DEPLOYED == 'true' ||
              (env.OWNER_DEPLOY_APPROVED == 'true' && env.FLOW_MODE == 'branch' && env.HEAD_BRANCH == 'main') ||
              (env.FLOW_MODE == 'pr' && env.MERGE_APPROVED == 'true' && env.BASE_BRANCH == 'main')
          }
        }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          def prodOrigin = env.PROD_APP_BASE_URL ?: 'https://cka-simulator.just-abay.com'
          def prodWsOrigin = env.PROD_WS_BASE_URL ?: 'wss://cka-simulator.just-abay.com'
          def smokeFlag = (env.EFFECTIVE_POST_DEPLOY_SMOKE == 'true' || (env.SSM_DEPLOYED == 'true' && env.EFFECTIVE_DEPLOY_ENV == 'production'))
            ? 'true'
            : 'false'
          def expectLockscreen423 = (env.EXPECT_LOCKSCREEN_423 ?: (env.EFFECTIVE_DEPLOY_ENV == 'production' ? 'true' : 'false'))
          withEnv([
            "DEPLOY_ENV=${env.EFFECTIVE_DEPLOY_ENV}",
            "POST_DEPLOY_SMOKE=${smokeFlag}",
            "APP_BASE_URL=${prodOrigin}",
            "RELEASE_IDENTITY_URL=${prodOrigin}/api/release-identity",
            "AUTH_SMOKE_URL=${prodOrigin}/api/lockscreen/status",
            "JOB_SMOKE_URL=${prodOrigin}/api/health",
            "WSS_TICKET_URL=${prodOrigin}/api/sessions/smoke/terminal-ticket",
            "WSS_SMOKE_URL=${prodWsOrigin}/ws/terminal",
            "WSS_ORIGIN=${prodOrigin}",
            "WSS_REFERER=${prodOrigin}/",
            "APPROVED_ARTIFACT_DIGEST=${env.APPROVED_ARTIFACT_DIGEST ?: ''}",
            "EXPECT_LOCKSCREEN_423=${expectLockscreen423}",
            'DEPLOY_ATTESTATION_FILE=.ci/deployed-release.json'
          ]) {
            // Stored in Jenkins; never put the token in the repository or a command argument.
            withCredentials([
              string(credentialsId: 'release-identity-token', variable: 'RELEASE_IDENTITY_TOKEN')
            ]) {
              runWithOptionalSmokeCookies {
                sh './ci/post-deploy-smoke.sh'
              }
            }
          }
        }
      }
    }

    stage('Grafana production deployment marker') {
      when {
        allOf {
          expression { env.SSM_DEPLOYED == 'true' }
          expression { env.EFFECTIVE_DEPLOY_ENV == 'production' }
          expression { env.EFFECTIVE_POST_DEPLOY_SMOKE == 'true' }
        }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          // Reaching this stage means the mandatory post-deploy smoke stage passed.
          env.HEALTH_NOMINAL = 'true'
          def grafanaUrl = env.GRAFANA_ANNOTATION_URL ?: ((env.GRAFANA_URL ?: '').replaceAll('/+$', '') + '/api/annotations')
          def grafanaCredId = env.GRAFANA_ANNOTATION_CREDENTIAL_ID ?: 'grafana-production-annotation-token'
          if (!grafanaUrl || grafanaUrl == '/api/annotations') {
            error("${grafanaCredId} is required and GRAFANA_ANNOTATION_URL or GRAFANA_URL must be configured for the production marker.")
          }
          withEnv([
            "GRAFANA_ANNOTATION_URL=${grafanaUrl}",
            "DEPLOY_ENV=${env.EFFECTIVE_DEPLOY_ENV}",
            "GIT_COMMIT=${env.GIT_COMMIT}",
            "APPROVED_ARTIFACT_DIGEST=${env.APPROVED_ARTIFACT_DIGEST}",
            "BUILD_URL=${env.BUILD_URL ?: ''}",
            'HEALTH_NOMINAL=true'
          ]) {
            withCredentials([string(credentialsId: grafanaCredId, variable: 'GRAFANA_ANNOTATION_TOKEN')]) {
              sh '''#!/usr/bin/env bash
                set +x
                set -euo pipefail
                node ./ci/grafana-production-annotation.mjs
              '''
            }
          }
        }
      }
    }
  }
  post {
    always {
      script {
        if (env.LOCAL_PREVIEW_ACTIVE == 'true' && env.LOCAL_PREVIEW_SYNCED != 'true') {
          def previewCredId = env.LOCAL_PREVIEW_CREDENTIAL_ID ?: 'local-preview-hook-token'
          try {
            withCredentials([string(credentialsId: previewCredId, variable: 'LOCAL_PREVIEW_HOOK_TOKEN')]) {
              sh '''
                set -eu
                LOCAL_PREVIEW_MODE=rollback-development node ./ci/jenkins-github-flow.mjs local-preview
              '''
              env.LOCAL_PREVIEW_SYNCED = 'true'
              env.LOCAL_PREVIEW_STATUS = 'rolled_back'
            }
          } catch (Throwable err) {
            echo "Localhost rollback warning: ${err.message ?: err}"
          }
        }

        def verdictResult = currentBuild.currentResult ?: 'SUCCESS'
        notifyTelegram('build_verdict', [
          BUILD_RESULT: verdictResult,
          MERGE_COMPLETED: env.MERGE_COMPLETED ?: 'false',
          NEON_MIGRATION_STATUS: env.NEON_MIGRATION_STATUS ?: 'NOT_RUN',
          DECIDED_BY: env.DECIDED_BY ?: env.APPROVED_BY ?: '',
          CANCEL_REASON: env.CANCEL_REASON_LAST ?: '',
          FAILED_STAGE: (verdictResult == 'FAILURE' || verdictResult == 'UNSTABLE') ? (env.LAST_STAGE ?: '') : '',
          LOCAL_PREVIEW_STATUS: env.LOCAL_PREVIEW_STATUS ?: 'not_enabled'
        ])
      }
      deleteDir()
    }
  }
}

def runWithOptionalSmokeCookies(Closure body) {
  try {
    withCredentials([
      string(credentialsId: 'wss-session-cookie', variable: 'WSS_SESSION_COOKIE')
    ]) {
      try {
        withCredentials([
          string(credentialsId: 'wss-unlock-cookie', variable: 'WSS_UNLOCK_COOKIE')
        ]) {
          body()
        }
      } catch (org.jenkinsci.plugins.credentialsbinding.impl.CredentialNotFoundException ignored) {
        body()
      }
    }
  } catch (org.jenkinsci.plugins.credentialsbinding.impl.CredentialNotFoundException ignored) {
    body()
  }
}

def notifyTelegram(String eventName, Map extraEnv = [:]) {
  if (env.JOB_NAME != 'sample') {
    return
  }
  if ((env.ENABLE_TELEGRAM_NOTIFY ?: 'true') == 'false') {
    return
  }
  def telegramCredId = env.TELEGRAM_BRIDGE_CREDENTIAL_ID ?: 'telegram-bridge-hook-token'
  def requireBridge = (env.REQUIRE_TELEGRAM_BRIDGE ?: 'false') == 'true'
  def envList = ["TELEGRAM_EVENT=${eventName}"]
  extraEnv.each { k, v ->
    def safeVal = String.valueOf(v == null ? '' : v).replaceAll('[\\r\\n]+', ' ')
    envList.add("${k}=${safeVal}")
  }
  try {
    withEnv(envList) {
      withCredentials([string(credentialsId: telegramCredId, variable: 'TELEGRAM_BRIDGE_HOOK_TOKEN')]) {
        sh '''
          set -eu
          node ./ci/jenkins-github-flow.mjs telegram-notify
        '''
      }
    }
  } catch (org.jenkinsci.plugins.credentialsbinding.impl.CredentialNotFoundException e) {
    if (requireBridge) {
      throw e
    }
    echo "Skipping Telegram notification (${eventName}): credential '${telegramCredId}' not found and REQUIRE_TELEGRAM_BRIDGE!=true."
  } catch (Throwable err) {
    if (requireBridge) {
      throw err
    }
    echo "Telegram notification warning (${eventName}): ${err.message ?: err}"
  }
}
