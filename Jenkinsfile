pipeline {
    agent any

    options {
        buildDiscarder(logRotator(numToKeepStr: '20'))
        disableConcurrentBuilds()
        skipDefaultCheckout(true)
        // Overall ceiling allows normal CI/deploy runtime plus up to 30m at the confirmation gate.
        timeout(time: 60, unit: 'MINUTES')
    }

    parameters {
        string(
            name: 'COVERAGE_MIN_LINES',
            defaultValue: '60',
            description: 'Bare-minimum line coverage percentage required (baseline ~85%).'
        )
        string(
            name: 'COVERAGE_MIN_BRANCHES',
            defaultValue: '50',
            description: 'Bare-minimum branch coverage percentage required (baseline ~81%).'
        )
        string(
            name: 'COVERAGE_MIN_FUNCTIONS',
            defaultValue: '50',
            description: 'Bare-minimum function coverage percentage required (baseline ~79%).'
        )
    }

    tools {
        nodejs 'NodeJS'
    }

    environment {
        CI = 'true'
        // Default bare-minimum coverage thresholds (mirrored by pipeline parameters above).
        // Baseline on origin/development: ~85% lines, ~81% branches, ~79% functions.
        // Thresholds act as conservative safety floors so regressions fail fast without flaky false positives.
        DEFAULT_COVERAGE_MIN_LINES = '60'
        DEFAULT_COVERAGE_MIN_BRANCHES = '50'
        DEFAULT_COVERAGE_MIN_FUNCTIONS = '50'
    }

    stages {
        stage('Checkout') {
            steps {
                script {
                    def scmVars = checkout scm
                    if (scmVars?.GIT_BRANCH) {
                        env.GIT_BRANCH = scmVars.GIT_BRANCH
                    }
                    def checkedOutSha = scmVars?.GIT_COMMIT ?: sh(script: 'git rev-parse HEAD', returnStdout: true).trim()
                    env.GIT_COMMIT = checkedOutSha
                    env.VALIDATED_COMMIT = checkedOutSha
                    env.VALIDATED_COMMIT_SHORT = sh(script: 'git rev-parse --short HEAD', returnStdout: true).trim()
                    echo "Validated build commit: ${env.VALIDATED_COMMIT} (${env.VALIDATED_COMMIT_SHORT})"
                }
                sh 'git submodule update --init --recursive'
            }
        }

        stage('Install') {
            steps {
                sh 'node -v && npm -v'
                sh 'npm ci'
            }
        }

        stage('Security Sanity Check') {
            steps {
                sh '''
                    set -eu
                    echo "Checking for forbidden committed files (.env, private keys, SQLite DBs)..."
                    FORBIDDEN_FILES=$(git ls-files \
                        | grep -E '(^|/)\\.env($|\\.)|\\.pem$|\\.key$|\\.p12$|\\.pfx$|(^|/)id_(rsa|ed25519|ecdsa|dsa)$|\\.cka/simulator\\.db|\\.(db|sqlite|sqlite3)$' \
                        | grep -Ev '(^|/)\\.env\\.(example|sample|template)$' || true)
                    if [ -n "$FORBIDDEN_FILES" ]; then
                        echo "ERROR: Forbidden sensitive/runtime file(s) committed to git:"
                        printf '%s\\n' "$FORBIDDEN_FILES"
                        exit 1
                    fi
                    echo "Forbidden file check passed (0 matches)."
                '''
                sh 'npm audit --omit=dev --audit-level=high'
                sh '''
                    set -eu
                    if command -v gitleaks >/dev/null 2>&1; then
                        echo "Running gitleaks secret scan..."
                        gitleaks detect --source . --no-git --config .gitleaks.toml --redact
                    else
                        echo "gitleaks not found on agent; running lightweight secret pattern scan..."
                        PATTERN='(gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,}|AKIA[0-9A-Z]{16}|-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----|xox[baprs]-[0-9A-Za-z-]{10,}|AIza[0-9A-Za-z_-]{35}|sk_live_[0-9a-zA-Z]{24,}|sk-(proj-|ant-api)[A-Za-z0-9_-]{20,})'
                        MATCHES=$(git grep -nIE "$PATTERN" -- . ':!package-lock.json' ':!vendor' ':!Jenkinsfile' || true)
                        if [ -n "$MATCHES" ]; then
                            echo "ERROR: Potential leaked secret(s) detected:"
                            printf '%s\\n' "$MATCHES" | awk -F: '{print $1 ":" $2 ": [REDACTED]"}'
                            exit 1
                        fi
                        echo "Lightweight secret pattern scan passed (0 matches)."
                    fi
                '''
                script {
                    env.SECURITY_CHECK_RESULT = 'PASSED (no forbidden files, secret scan clean, npm audit --omit=dev --audit-level=high clean)'
                }
            }
        }

        stage('Typecheck') {
            steps {
                sh 'npm run typecheck'
            }
        }

        stage('Coverage Check') {
            steps {
                script {
                    def minLines = (params.COVERAGE_MIN_LINES ?: env.DEFAULT_COVERAGE_MIN_LINES).trim()
                    def minBranches = (params.COVERAGE_MIN_BRANCHES ?: env.DEFAULT_COVERAGE_MIN_BRANCHES).trim()
                    def minFunctions = (params.COVERAGE_MIN_FUNCTIONS ?: env.DEFAULT_COVERAGE_MIN_FUNCTIONS).trim()

                    withEnv([
                        "EFFECTIVE_MIN_LINES=${minLines}",
                        "EFFECTIVE_MIN_BRANCHES=${minBranches}",
                        "EFFECTIVE_MIN_FUNCTIONS=${minFunctions}"
                    ]) {
                        sh '''
                            set -eu
                            for val in "$EFFECTIVE_MIN_LINES" "$EFFECTIVE_MIN_BRANCHES" "$EFFECTIVE_MIN_FUNCTIONS"; do
                                case "$val" in
                                    ""|*[!0-9]*)
                                        echo "ERROR: Coverage thresholds must be integers between 0 and 100 (got '${val}')." >&2
                                        exit 1
                                        ;;
                                esac
                                if [ "$val" -gt 100 ]; then
                                    echo "ERROR: Coverage thresholds must be between 0 and 100 (got '${val}')." >&2
                                    exit 1
                                fi
                            done

                            rm -rf coverage
                            mkdir -p coverage

                            TEST_TMP_DIR=$(mktemp -d)
                            trap 'rm -rf "$TEST_TMP_DIR"' EXIT
                            export CKA_DB_PATH="${TEST_TMP_DIR}/simulator.db"
                            export CKA_WORK_DIR="${TEST_TMP_DIR}/sessions"

                            echo "Running hermetic unit tests (CKA_DB_PATH=${CKA_DB_PATH}) with coverage thresholds: lines>=${EFFECTIVE_MIN_LINES}%, branches>=${EFFECTIVE_MIN_BRANCHES}%, functions>=${EFFECTIVE_MIN_FUNCTIONS}%"

                            set +e
                            node --experimental-strip-types --test \
                                --experimental-test-coverage \
                                --test-coverage-lines="${EFFECTIVE_MIN_LINES}" \
                                --test-coverage-branches="${EFFECTIVE_MIN_BRANCHES}" \
                                --test-coverage-functions="${EFFECTIVE_MIN_FUNCTIONS}" \
                                --test-reporter=spec --test-reporter-destination=stdout \
                                --test-reporter=lcov --test-reporter-destination=coverage/lcov.info \
                                "packages/*/tests/*.test.ts" "apps/*/tests/*.test.ts" > coverage/test-output.txt 2>&1
                            TEST_EXIT=$?
                            set -e

                            cat coverage/test-output.txt
                            awk '/start of coverage report/,/end of coverage report/' coverage/test-output.txt > coverage/coverage-summary.txt || true
                            exit "$TEST_EXIT"
                        '''

                        def parsedSummary = sh(
                            script: '''
                                awk -F'|' '/all files/ {
                                    gsub(/^[[:space:]]+|[[:space:]]+$/, "", $2);
                                    gsub(/^[[:space:]]+|[[:space:]]+$/, "", $3);
                                    gsub(/^[[:space:]]+|[[:space:]]+$/, "", $4);
                                    printf "lines %s%%, branches %s%%, functions %s%%", $2, $3, $4;
                                    exit
                                }' coverage/coverage-summary.txt
                            ''',
                            returnStdout: true
                        ).trim()
                        env.COVERAGE_SUMMARY = "${parsedSummary ?: 'coverage report archived'} (thresholds: lines>=${minLines}%, branches>=${minBranches}%, functions>=${minFunctions}%)"
                        echo "Coverage summary: ${env.COVERAGE_SUMMARY}"
                    }
                }
            }
            post {
                always {
                    archiveArtifacts artifacts: 'coverage/**', fingerprint: true, allowEmptyArchive: true
                    sh 'rm -rf coverage'
                }
            }
        }

        stage('Build') {
            steps {
                sh 'npm run build --workspace=@cka/web'
            }
        }

        stage('Deploy to Development/Preview') {
            when {
                allOf {
                    expression { !env.CHANGE_ID }
                    anyOf {
                        branch 'development'
                        expression { env.GIT_BRANCH == 'origin/development' || env.GIT_BRANCH == 'development' }
                    }
                }
            }
            steps {
                withCredentials([string(credentialsId: 'vercel-token', variable: 'VERCEL_TOKEN')]) {
                    script {
                        def deployOutput = sh(
                            script: 'npx --yes vercel deploy --yes --token="$VERCEL_TOKEN"',
                            returnStdout: true
                        ).trim()
                        def previewUrl = ''
                        for (line in deployOutput.split('\\r?\\n')) {
                            if (line.trim()) {
                                previewUrl = line.trim()
                            }
                        }
                        env.PREVIEW_URL = previewUrl
                        def previewSuffix = env.PREVIEW_URL ? ": ${env.PREVIEW_URL}" : '.'
                        echo "Development preview deployed${previewSuffix}"
                    }
                }
            }
        }

        stage('User Confirmation Gate') {
            when {
                allOf {
                    expression { !env.CHANGE_ID }
                    anyOf {
                        branch 'development'
                        expression { env.GIT_BRANCH == 'origin/development' || env.GIT_BRANCH == 'development' }
                    }
                }
            }
            steps {
                script {
                    if (!env.VALIDATED_COMMIT) {
                        error('Cannot open User Confirmation Gate without a validated GIT_COMMIT SHA.')
                    }
                    def gateSummary = """Promote development -> main and deploy to Vercel production?
Build: #${env.BUILD_NUMBER}
Validated SHA: ${env.VALIDATED_COMMIT} (${env.VALIDATED_COMMIT_SHORT})
Security Check: ${env.SECURITY_CHECK_RESULT ?: 'UNKNOWN'}
Coverage Summary: ${env.COVERAGE_SUMMARY ?: 'UNKNOWN'}
Preview URL: ${env.PREVIEW_URL ?: 'N/A'}"""

                    echo gateSummary
                    timeout(time: 30, unit: 'MINUTES') {
                        def approver = input(
                            id: 'promote-development-to-main',
                            message: gateSummary,
                            ok: 'Approve & Deploy to Production',
                            submitterParameter: 'APPROVED_BY'
                        )
                        env.PRODUCTION_APPROVER = approver ?: 'authenticated-user'
                        env.PRODUCTION_APPROVED = 'true'
                        echo "Production promotion approved by: ${env.PRODUCTION_APPROVER} (Build #${env.BUILD_NUMBER}, SHA ${env.VALIDATED_COMMIT})"
                    }
                }
            }
        }

        stage('Merge development -> main & Deploy Production') {
            when {
                allOf {
                    expression { !env.CHANGE_ID }
                    expression { env.PRODUCTION_APPROVED == 'true' }
                    anyOf {
                        branch 'development'
                        expression { env.GIT_BRANCH == 'origin/development' || env.GIT_BRANCH == 'development' }
                    }
                }
            }
            steps {
                withCredentials([string(credentialsId: 'github-token', variable: 'GITHUB_TOKEN')]) {
                    sh '''
                        set +x
                        set -eu

                        if [ -z "${VALIDATED_COMMIT:-}" ]; then
                            echo "ERROR: VALIDATED_COMMIT is not set."
                            exit 1
                        fi

                        CURRENT_HEAD=$(git rev-parse HEAD)
                        if [ "$CURRENT_HEAD" != "$VALIDATED_COMMIT" ]; then
                            echo "ERROR: Workspace HEAD (${CURRENT_HEAD}) does not match validated commit (${VALIDATED_COMMIT})."
                            exit 1
                        fi

                        SHORT_COMMIT=${VALIDATED_COMMIT_SHORT:-$(git rev-parse --short "$VALIDATED_COMMIT")}
                        RAW_URL=$(git remote get-url origin)
                        REPO_URL=$(printf '%s' "$RAW_URL" | sed -E -e 's|^git@github[.]com:|https://github.com/|' -e 's|^ssh://git@github[.]com/|https://github.com/|' -e 's|^https://[^@]+@github[.]com/|https://github.com/|')

                        ASKPASS_SCRIPT=$(mktemp)
                        trap 'rm -f "$ASKPASS_SCRIPT"' EXIT
                        chmod 700 "$ASKPASS_SCRIPT"
                        cat <<'EOF' > "$ASKPASS_SCRIPT"
#!/bin/sh
case "$1" in
  *Username*) printf '%s\\n' 'x-access-token' ;;
  *Password*) printf '%s\\n' "$GITHUB_TOKEN" ;;
esac
EOF

                        export GIT_TERMINAL_PROMPT=0
                        export GIT_ASKPASS="$ASKPASS_SCRIPT"

                        echo "Fetching main from ${REPO_URL}..."
                        git -c credential.helper= fetch "$REPO_URL" main:refs/remotes/origin/main

                        git config user.name "${GIT_AUTHOR_NAME:-Jenkins CI}"
                        git config user.email "${GIT_AUTHOR_EMAIL:-jenkins-ci@users.noreply.github.com}"

                        echo "Checking out main and merging validated development commit ${VALIDATED_COMMIT} (${SHORT_COMMIT})..."
                        git checkout -B main refs/remotes/origin/main
                        git merge --no-ff "$VALIDATED_COMMIT" \
                            -m "chore(release): merge development (${SHORT_COMMIT}) into main" \
                            -m "Validated-Commit: ${VALIDATED_COMMIT}" \
                            -m "Jenkins-Build: #${BUILD_NUMBER:-unknown}" \
                            -m "Approved-By: ${PRODUCTION_APPROVER:-unknown}"

                        echo "Pushing updated main to origin..."
                        git -c credential.helper= push "$REPO_URL" main:refs/heads/main
                        git submodule update --init --recursive
                    '''
                }
                withCredentials([string(credentialsId: 'vercel-token', variable: 'VERCEL_TOKEN')]) {
                    sh 'npx --yes vercel deploy --prod --yes --token="$VERCEL_TOKEN"'
                }
            }
        }
    }

    post {
        success {
            echo 'Pipeline completed successfully.'
        }
        aborted {
            echo 'Pipeline aborted (production promotion declined or timed out).'
        }
        failure {
            echo 'Pipeline failed. Check the stage logs above for details.'
        }
    }
}
