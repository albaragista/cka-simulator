pipeline {
  agent { label 'docker-node22' }
  options { disableConcurrentBuilds(); timestamps(); skipDefaultCheckout(false); timeout(time: 60, unit: 'MINUTES') }
  environment { NODE_VERSION = '22.15.0'; DOCKER_BUILDKIT = '1'; GITLEAKS_VERSION = 'v8.24.2' }
  stages {
    stage('Tooling') { steps { sh 'node --version; npm --version; docker version --format "{{.Server.Version}}"' } }
    stage('Initialize content fixture') {
      steps { sh 'git submodule update --init --recursive'; sh 'test -s vendor/CKA-Certified-Kubernetes-Administrator/cheatsheet/cka-cheatsheet.md' }
    }
    stage('Secret and config validation') {
      steps {
        sh './ci/validate-shell-config.sh'
        sh 'docker run --rm -v "$PWD:/repo:ro" zricethezav/gitleaks:${GITLEAKS_VERSION} detect --source=/repo --no-banner --redact'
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
    stage('Development preview mock-runner smoke') {
      when { branch 'development' }
      steps { sh './ci/preview-mock-runner-smoke.sh' }
    }
    stage('Protected owner approval before development promotion') {
      when { branch 'development' }
      steps { input message: 'Owner approval: promote this validated development build to main?', submitter: 'cka-simulator-owners' }
    }
    stage('AWS SSM deploy from main (explicit opt-in)') {
      when { allOf { branch 'main'; environment name: 'ENABLE_SSM_DEPLOY', value: 'true' } }
      steps { sh './ci/deploy-ssm.sh' }
    }
    stage('Post-deploy smoke gates (mandatory for production)') {
      when { expression { env.DEPLOY_ENV == 'production' || env.POST_DEPLOY_SMOKE == 'true' } }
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
  post { always { deleteDir() } }
}
