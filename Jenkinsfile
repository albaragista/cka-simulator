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
      description: 'GitHub PR number to validate, preview-gate, and merge (e.g. 28). Leave blank for branch-only check.'
    )
    string(
      name: 'BRANCH_NAME',
      defaultValue: 'development',
      description: 'Git branch name to check out & validate (must match PR head branch when PR is set).'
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
          env.HEAD_BRANCH = resolved.get('HEAD_BRANCH') ?: ''
          env.BASE_BRANCH = resolved.get('BASE_BRANCH') ?: ''
          env.HEAD_SHA = resolved.get('HEAD_SHA') ?: ''
          env.GIT_COMMIT = env.HEAD_SHA
          env.MERGE_APPROVED = 'false'
          env.SSM_DEPLOYED = 'false'
        }
      }
    }

    stage('Jenkins-First Preflight & Preview Smoke') {
      steps {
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

    stage('Owner Preview Approval Gate') {
      when {
        expression { env.FLOW_MODE == 'pr' }
      }
      steps {
        script {
          def summaryText = "PR #${env.PR_NUMBER} (${env.HEAD_BRANCH} -> ${env.BASE_BRANCH}) @ ${env.HEAD_SHA}"
          if (fileExists('.ci/github-checks-summary.txt')) {
            summaryText = readFile('.ci/github-checks-summary.txt').trim()
          }
          def previewLine = 'Preview URL: (see Vercel inspect link in summary)'
          if (env.PREVIEW_URL) {
            previewLine = "Preview URL: ${env.PREVIEW_URL}"
          }
          def gateMessage = "Owner Preview Approval Gate for PR #${env.PR_NUMBER}\n${previewLine}\n\n${summaryText}\n\nReview the live Preview above, then choose Approve & Merge or Cancel Merge."

          def decision = 'Cancel Merge'
          def cancelReason = ''
          def decidedBy = ''
          def abortedByException = false

          try {
            def response = input(
              id: 'owner-preview-approval',
              message: gateMessage,
              ok: 'Submit Decision',
              submitter: 'cka-simulator-owners',
              submitterParameter: 'APPROVED_BY',
              parameters: [
                choice(
                  name: 'DECISION',
                  choices: ['Approve & Merge', 'Cancel Merge'],
                  description: 'Approve after reviewing live Preview, or Cancel Merge'
                ),
                string(
                  name: 'CANCEL_REASON',
                  defaultValue: '',
                  description: 'If cancelling, optionally share why (if blank, pipeline will ask why on PR/chat)'
                )
              ]
            )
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
            echo 'Owner Preview Approval Gate was aborted or rejected.'
          }

          if (decision == 'Approve & Merge' && !abortedByException) {
            env.MERGE_APPROVED = 'true'
            env.APPROVED_BY = decidedBy
            echo "Owner preview gate approved by '${decidedBy ?: 'owner'}' for PR #${env.PR_NUMBER} @ ${env.HEAD_SHA}."
          } else {
            env.MERGE_APPROVED = 'false'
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
          def githubCredId = env.GITHUB_CREDENTIAL_ID ?: 'github-pat-cka'
          withCredentials([string(credentialsId: githubCredId, variable: 'GITHUB_TOKEN')]) {
            sh '''
              set -eu
              node ./ci/jenkins-github-flow.mjs merge
            '''
          }
        }
      }
    }

    stage('AWS SSM deploy from main (explicit opt-in)') {
      when {
        allOf {
          environment name: 'ENABLE_SSM_DEPLOY', value: 'true'
          expression {
            (env.FLOW_MODE == 'branch' && env.HEAD_BRANCH == 'main') ||
              (env.FLOW_MODE == 'pr' && env.MERGE_APPROVED == 'true' && env.BASE_BRANCH == 'main')
          }
        }
      }
      steps {
        sh './ci/deploy-ssm.sh'
        script {
          env.SSM_DEPLOYED = 'true'
        }
      }
    }

    stage('Post-deploy smoke gates (mandatory for production)') {
      when {
        allOf {
          expression { env.DEPLOY_ENV == 'production' || env.POST_DEPLOY_SMOKE == 'true' }
          expression {
            env.SSM_DEPLOYED == 'true' || (env.FLOW_MODE == 'branch' && env.HEAD_BRANCH == 'main')
          }
        }
      }
      steps {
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
  post {
    always {
      deleteDir()
    }
  }
}
