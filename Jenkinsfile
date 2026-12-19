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
    booleanParam(
      name: 'DEPLOY_LOCALHOST_PREVIEW',
      defaultValue: true,
      description: 'Development PR preview only: deploy pinned PR head SHA to localhost ./run.sh preview before owner approval (automatically ignored for base=main).'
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
            "PARAM_BRANCH_NAME=${params.BRANCH_NAME ?: ''}"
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
            "PARAM_DEPLOY_ENV=${rawDeployEnv}"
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
          env.PIPELINE_WORKFLOW = modeEnv.get('PIPELINE_WORKFLOW') ?: ''

          env.MERGE_APPROVED = 'false'
          env.MERGE_COMPLETED = 'false'
          env.SSM_DEPLOYED = 'false'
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
          expression { env.FLOW_MODE == 'pr' }
          expression { env.BASE_BRANCH == 'development' }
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
                LOCAL_PREVIEW_MODE=pr-preview node ./ci/jenkins-github-flow.mjs local-preview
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
        expression { env.FLOW_MODE == 'pr' }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          def summaryText = "PR #${env.PR_NUMBER} (${env.HEAD_BRANCH} -> ${env.BASE_BRANCH}) @ ${env.HEAD_SHA}"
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

          def decision = 'Cancel Merge'
          def cancelReason = ''
          def decidedBy = ''
          def abortedByException = false

          notifyTelegram('approval_requested')

          try {
            def response = null
            def useFallbackInput = false
            try {
              response = askInteractive(
                prompt: "Approve & Merge PR #${env.PR_NUMBER} (${env.HEAD_BRANCH} -> ${env.BASE_BRANCH})?",
                contextMarkdown: contextMd,
                slaMinutes: 60,
                submitterFilter: 'cka-simulator-owners',
                parameters: [
                  choice(
                    name: 'DECISION',
                    choices: ['Approve & Merge', 'Cancel Merge'],
                    description: 'Review http://localhost:5173 and Vercel Preview above, then choose'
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
                    choices: ['Approve & Merge', 'Cancel Merge'],
                    description: 'Review http://localhost:5173 and Vercel Preview above, then choose'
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
              decision = response['DECISION'] ?: 'Cancel Merge'
              cancelReason = response['CANCEL_REASON'] ?: ''
              decidedBy = response['APPROVED_BY'] ?: ''
            } else {
              decision = 'Cancel Merge'
            }
          } catch (org.jenkinsci.plugins.workflow.steps.FlowInterruptedException ignored) {
            abortedByException = true
            decision = 'Cancel Merge'
            cancelReason = ''
            echo 'Owner Preview Approval Gate was aborted or denied.'
          } catch (java.util.concurrent.TimeoutException ignored) {
            abortedByException = true
            decision = 'Cancel Merge'
            cancelReason = ''
            echo 'Owner Preview Approval Gate timed out (SLA expired); failing closed to Cancel Merge.'
          }

          if (decision == 'Approve & Merge' && !abortedByException) {
            env.MERGE_APPROVED = 'true'
            env.APPROVED_BY = decidedBy
            env.DECIDED_BY = decidedBy
            echo "Owner preview gate approved by '${decidedBy ?: 'owner'}' for PR #${env.PR_NUMBER} @ ${env.HEAD_SHA}."
          } else {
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

    stage('AWS SSM deploy from main (explicit opt-in)') {
      when {
        allOf {
          expression { env.EFFECTIVE_ENABLE_SSM_DEPLOY == 'true' }
          expression {
            (env.FLOW_MODE == 'branch' && env.HEAD_BRANCH == 'main') ||
              (env.FLOW_MODE == 'pr' && env.MERGE_APPROVED == 'true' && env.BASE_BRANCH == 'main')
          }
        }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          // Fail-closed SSM deploy policy checks remain enforced in ./ci/deploy-ssm.sh.
          // Note: EC2 Production AWS-RunShellScript AccessDenied operational status is
          // documented in docs/telegram-jenkins-setup.md and docs/jenkins-prod-ssm-refresh.md.
          withEnv([
            "DEPLOY_ENV=${env.EFFECTIVE_DEPLOY_ENV}"
          ]) {
            sh './ci/deploy-ssm.sh'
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
              (env.FLOW_MODE == 'branch' && env.HEAD_BRANCH == 'main') ||
              (env.FLOW_MODE == 'pr' && env.MERGE_APPROVED == 'true' && env.BASE_BRANCH == 'main')
          }
        }
      }
      steps {
        script {
          env.LAST_STAGE = env.STAGE_NAME
          def smokeFlag = (env.EFFECTIVE_POST_DEPLOY_SMOKE == 'true' || (env.SSM_DEPLOYED == 'true' && env.EFFECTIVE_DEPLOY_ENV == 'production'))
            ? 'true'
            : 'false'
          withEnv([
            "DEPLOY_ENV=${env.EFFECTIVE_DEPLOY_ENV}",
            "POST_DEPLOY_SMOKE=${smokeFlag}"
          ]) {
            // Stored in Jenkins; never put the token in the repository or a command argument.
            withCredentials([
              string(credentialsId: 'release-identity-token', variable: 'RELEASE_IDENTITY_TOKEN'),
              string(credentialsId: 'wss-session-cookie', variable: 'WSS_SESSION_COOKIE')
            ]) {
              sh './ci/post-deploy-smoke.sh'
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
