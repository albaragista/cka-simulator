// Private/local Jenkins only. This validates artifacts; it does not deploy.
pipeline {
  agent { label 'docker-node22' }
  options { disableConcurrentBuilds(); timestamps(); skipDefaultCheckout(false) }
  environment { NODE_VERSION = '22.15.0'; DOCKER_BUILDKIT = '1' }
  stages {
    stage('Tooling') { steps { sh 'node --version; npm --version; docker version --format "{{.Server.Version}}"' } }
    stage('Secret and config validation') {
      steps {
        sh './ci/validate-shell-config.sh'
        sh 'command -v gitleaks >/dev/null 2>&1 || { echo "gitleaks is required on private Jenkins agents"; exit 1; }; gitleaks detect --redact --no-banner'
      }
    }
    stage('Dependencies, tests and typecheck') {
      steps { sh 'npm ci'; sh 'npm audit --package-lock-only --audit-level=high'; sh 'npm test'; sh 'npm run typecheck' }
    }
    stage('Production web build') { steps { sh 'npm run build' } }
    stage('Docker build and health artifact') {
      steps {
        sh 'docker build --target backend --tag cka-simulator-backend:ci-${BUILD_TAG} .'
        sh 'docker build --target web --tag cka-simulator-web:ci-${BUILD_TAG} .'
        sh './ci/docker-health-check.sh cka-simulator-backend:ci-${BUILD_TAG}'
      }
      post { always { sh 'docker image rm cka-simulator-backend:ci-${BUILD_TAG} cka-simulator-web:ci-${BUILD_TAG} >/dev/null 2>&1 || true' } }
    }
    stage('Post-deploy smoke gates (opt-in)') {
      when { expression { env.POST_DEPLOY_SMOKE == 'true' } }
      steps { sh './ci/post-deploy-smoke.sh' }
    }
  }
  post { always { deleteDir() } }
}
