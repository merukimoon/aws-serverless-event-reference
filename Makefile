.DEFAULT_GOAL := help

## Windows-friendly Makefile for AWS SAM (Node.js + TypeScript + esbuild)
## Root Makefile runs the SAM app located at the repo root
##
## Requires: GNU Make, AWS SAM CLI, Docker Desktop (for sam local), PowerShell, curl.exe

.PHONY: help clean build build-no-cache validate start start-bg stop status start-debug logs ensure-api health contact local-async invoke-health invoke-contact invoke-worker verify deploy-guided deploy-dev deploy-prod package test test-watch test-api test-api-watch test-worker test-worker-watch test-coverage test-api-coverage test-worker-coverage

## NOTE: On Windows, GNU Make may execute recipes via cmd.exe.
## To stay reliable/repeatable, we explicitly invoke PowerShell.
PS := powershell.exe -NoProfile -ExecutionPolicy Bypass -Command

## -------------------------
## Config (edit as needed)
## -------------------------
SAM_DIR := .
PORT ?= 3000
HOST ?= 127.0.0.1

TEMPLATE_SOURCE := template.yaml
TEMPLATE_BUILT := .aws-sam/build/template.yaml

LOG_DIR := .sam-logs
EVENTS_DIR := events

API_BASE := http://$(HOST):$(PORT)

## If 1, `make contact`/`make health` will start the API in the background if needed.
AUTO_START ?= 1
API_WAIT_SECONDS ?= 60
CURL_MAX_TIME ?= 15

## -------------------------
## Help
## -------------------------
help:
	@$(PS) "Write-Host ''; \
	Write-Host 'AWS SAM (local + deploy) workflow'; \
	Write-Host ('Project dir: $(SAM_DIR)'); \
	Write-Host ''; \
	Write-Host 'Common targets:'; \
	Write-Host '  make clean            - remove .aws-sam build artifacts and local logs'; \
	Write-Host '  make build            - sam build (cached)'; \
	Write-Host '  make build-no-cache    - sam build --no-cached'; \
	Write-Host '  make start            - sam local start-api (foreground) on port $(PORT)'; \
	Write-Host '  make start-bg          - sam local start-api (background) on port $(PORT)'; \
	Write-Host '  make stop             - stop background API (if started via start-bg)'; \
	Write-Host '  make status           - show API port + PID info'; \
	Write-Host '  make start-debug       - foreground start with --debug and logs captured'; \
	Write-Host '  make logs             - tail the latest debug log (if any)'; \
	Write-Host '  make ensure-api        - ensure the API is running (starts background if needed)'; \
	Write-Host '  make health           - curl.exe GET $(API_BASE)/health (auto-start if needed)'; \
	Write-Host '  make contact           - curl.exe POST $(API_BASE)/contact (auto-start if needed)'; \
	Write-Host '  make local-async       - POST /contact then invoke worker with a synthetic SQS event'; \
	Write-Host '  make invoke-health     - sam local invoke using events/health.json (HTTP API v2 event)'; \
	Write-Host '  make invoke-contact    - sam local invoke using events/contact.json (HTTP API v2 event)'; \
	Write-Host '  make invoke-worker     - sam local invoke ContactWorkerFunction using events/worker-sqs.json'; \
	Write-Host ''; \
	Write-Host 'Testing targets:'; \
	Write-Host '  make test             - run Vitest across the repo'; \
	Write-Host '  make test-watch       - run Vitest in watch mode across the repo'; \
	Write-Host '  make test-coverage    - run Vitest coverage report across the repo'; \
	Write-Host '  make test-api         - run Vitest for src/api'; \
	Write-Host '  make test-api-watch   - run src/api Vitest in watch mode'; \
	Write-Host '  make test-api-coverage - run Vitest coverage for src/api'; \
	Write-Host '  make test-worker      - run Vitest for src/worker'; \
	Write-Host '  make test-worker-watch - run src/worker Vitest in watch mode'; \
	Write-Host '  make test-worker-coverage - run Vitest coverage for src/worker'; \
	Write-Host ''; \
	Write-Host 'Deployment targets:'; \
	Write-Host '  make verify           - run unit tests + typecheck + sam validate + sam build'; \
	Write-Host '  make validate          - sam validate'; \
	Write-Host '  make deploy-guided     - sam deploy --guided'; \
	Write-Host '  make package          - sam package (requires S3_BUCKET env var)'; \
	Write-Host ''"

## -------------------------
## Clean / Build
## -------------------------
clean:
	@$(PS) "Write-Host 'Cleaning build artifacts + logs...'; \
	try { & make stop HOST='$(HOST)' PORT='$(PORT)' > $$null 2>&1 } catch { Write-Host ('Could not stop background API: ' + $$_.Exception.Message) }; \
	$$awsSam = Join-Path '$(SAM_DIR)' '.aws-sam'; \
	$$logs = Join-Path '$(SAM_DIR)' '$(LOG_DIR)'; \
		if (Test-Path $$awsSam) { \
		try { Remove-Item -Recurse -Force $$awsSam } catch { Write-Host ('Failed to remove ' + $$awsSam + ': ' + $$_.Exception.Message) } \
	}; \
		if (Test-Path $$logs) { \
		try { Remove-Item -Recurse -Force $$logs } catch { Write-Host ('Failed to remove ' + $$logs + ': ' + $$_.Exception.Message) } \
	}; \
	Write-Host 'Done.'"

build:
	@$(PS) "Set-Location '$(SAM_DIR)'; \
	Write-Host 'Building with SAM (cached) using $(TEMPLATE_SOURCE)...'; \
	sam build -t '$(TEMPLATE_SOURCE)'"

build-no-cache:
	@$(PS) "Set-Location '$(SAM_DIR)'; \
	Write-Host 'Building with SAM (no cache) using $(TEMPLATE_SOURCE)...'; \
	sam build -t '$(TEMPLATE_SOURCE)' --no-cached"

validate:
	@$(PS) "Set-Location '$(SAM_DIR)'; sam validate -t '$(TEMPLATE_SOURCE)'"

## -------------------------
## Local API (built template)
## -------------------------
start: build
	@$(PS) "Set-Location '$(SAM_DIR)'; \
	Write-Host 'Starting local API from BUILT template: $(TEMPLATE_BUILT)'; \
	Write-Host 'Listening on: $(API_BASE)'; \
	sam local start-api -t '$(TEMPLATE_BUILT)' -p $(PORT) --host $(HOST)"

start-debug: build
	@$(PS) "Set-Location '$(SAM_DIR)'; \
	New-Item -ItemType Directory -Force '$(LOG_DIR)' | Out-Null; \
	$$ts = Get-Date -Format 'yyyyMMdd-HHmmss'; \
	$$log = Join-Path '$(LOG_DIR)' ('start-api-' + $$ts + '.log'); \
	Write-Host ('Starting local API (debug) from BUILT template: $(TEMPLATE_BUILT)'); \
	Write-Host ('Listening on: $(API_BASE)'); \
	Write-Host ('Logging to: ' + $$log); \
	sam local start-api --debug -t '$(TEMPLATE_BUILT)' -p $(PORT) --host $(HOST) 2>&1 | Tee-Object -FilePath $$log"

start-bg:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	$$portUp = Test-NetConnection -ComputerName '$(HOST)' -Port $(PORT) -InformationLevel Quiet; \
	if ($$portUp) { \
		$$reachable = $$false; \
		try { \
			$$body = (curl.exe -sS --max-time $(CURL_MAX_TIME) '$(API_BASE)/health'); \
			if ($$LASTEXITCODE -eq 0) { \
				try { $$json = $$body | ConvertFrom-Json -ErrorAction Stop; if ($$json.ok -eq $$true) { $$reachable = $$true } } catch { $$reachable = $$false } \
			} \
		} catch { $$reachable = $$false }; \
		if ($$reachable) { Write-Host 'API already running.'; exit 0 }; \
		Write-Host ('Port $(PORT) is in use, but $(API_BASE)/health did not return the expected JSON. Set PORT=xxxx or stop the other process.'); exit 1 \
	}; \
	Set-Location '$(SAM_DIR)'; \
	$$built = '$(TEMPLATE_BUILT)'; \
	if (-not (Test-Path $$built)) { \
		Write-Host ('Built template missing (' + $$built + '); building...'); \
		sam build -t '$(TEMPLATE_SOURCE)'; \
	}; \
	New-Item -ItemType Directory -Force '$(LOG_DIR)' | Out-Null; \
	$$ts = Get-Date -Format 'yyyyMMdd-HHmmss'; \
	$$outLog = Join-Path '$(LOG_DIR)' ('start-api-bg-' + $$ts + '.out.log'); \
	$$errLog = Join-Path '$(LOG_DIR)' ('start-api-bg-' + $$ts + '.err.log'); \
	$$pidFile = Join-Path '$(LOG_DIR)' 'sam-local-$(PORT).pid'; \
	Write-Host ('Starting local API in background: $(API_BASE)'); \
	Write-Host ('Logging to: ' + $$outLog); \
	Write-Host ('Errors to:  ' + $$errLog); \
	$$p = Start-Process -FilePath 'sam' -ArgumentList @('local','start-api','-t','$(TEMPLATE_BUILT)','-p','$(PORT)','--host','$(HOST)') -WorkingDirectory (Get-Location) -NoNewWindow -RedirectStandardOutput $$outLog -RedirectStandardError $$errLog -PassThru; \
	Set-Content -NoNewline -Path $$pidFile -Value $$p.Id; \
	$$deadline = (Get-Date).AddSeconds($(API_WAIT_SECONDS)); \
	while ((Get-Date) -lt $$deadline) { \
		$$body = ''; \
		try { $$body = (curl.exe -sS -m $(CURL_MAX_TIME) '$(API_BASE)/health') } catch { $$body = '' }; \
		$$ok = $$false; \
		try { $$json = $$body | ConvertFrom-Json -ErrorAction Stop; if ($$json.ok -eq $$true) { $$ok = $$true } } catch { $$ok = $$false }; \
		if ($$ok) { \
			$$listener = Get-NetTCPConnection -LocalPort $(PORT) -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; \
			if ($$listener) { Set-Content -NoNewline -Path $$pidFile -Value $$listener.OwningProcess }; \
			Write-Host 'API is up.'; exit 0 \
		}; \
		Start-Sleep -Milliseconds 500; \
	}; \
	Write-Host ('Timed out waiting for API on $(API_BASE). See: ' + $$outLog); \
	exit 1"

stop:
	@$(PS) "$$pidFile = Join-Path '$(SAM_DIR)' (Join-Path '$(LOG_DIR)' 'sam-local-$(PORT).pid'); \
	if (-not (Test-Path $$pidFile)) { Write-Host 'No PID file found (API likely not started via make start-bg).'; exit 0 }; \
	$$samPid = (Get-Content -Raw $$pidFile).Trim(); \
	if (-not $$samPid) { Remove-Item -Force $$pidFile -ErrorAction SilentlyContinue; Write-Host 'PID file was empty; cleaned up.'; exit 0 }; \
	try { Stop-Process -Id $$samPid -Force -ErrorAction Stop; Write-Host ('Stopped API process PID ' + $$samPid) } catch { Write-Host ('Failed to stop PID ' + $$samPid + ': ' + $$_.Exception.Message) }; \
	$$listener = Get-NetTCPConnection -LocalPort $(PORT) -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; \
	if ($$listener) { \
		try { Stop-Process -Id $$listener.OwningProcess -Force -ErrorAction Stop; Write-Host ('Stopped API listener PID ' + $$listener.OwningProcess) } catch { Write-Host ('Failed to stop listener PID ' + $$listener.OwningProcess + ': ' + $$_.Exception.Message) }; \
	}; \
	Remove-Item -Force $$pidFile -ErrorAction SilentlyContinue | Out-Null"

status:
	@$(PS) "$$up = Test-NetConnection -ComputerName '$(HOST)' -Port $(PORT) -InformationLevel Quiet; \
	$$pidFile = Join-Path '$(SAM_DIR)' (Join-Path '$(LOG_DIR)' 'sam-local-$(PORT).pid'); \
	if ($$up) { Write-Host ('API reachable: $(API_BASE)') } else { Write-Host ('API not reachable: $(API_BASE)') }; \
	if (Test-Path $$pidFile) { Write-Host ('PID file: ' + $$pidFile + ' => ' + ((Get-Content -Raw $$pidFile).Trim())) } else { Write-Host ('PID file: (none)') }"

## -------------------------
## HTTP checks (curl.exe)
## -------------------------
ensure-api:
	@$(PS) "$$up = Test-NetConnection -ComputerName '$(HOST)' -Port $(PORT) -InformationLevel Quiet; \
	if ($$up) { exit 0 }; \
	if ('$(AUTO_START)' -ne '1') { Write-Host 'API not running. Run: make start (foreground) or make start-bg (background).'; exit 1 }; \
	Write-Host 'API not running; starting in background...'; \
	& make HOST='$(HOST)' PORT='$(PORT)' API_WAIT_SECONDS='$(API_WAIT_SECONDS)' start-bg; \
	if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }; \
	exit $$LASTEXITCODE"

health: ensure-api
	@$(PS) "curl.exe -sS -i --fail-with-body --retry 20 --retry-delay 1 --retry-all-errors --max-time $(CURL_MAX_TIME) '$(API_BASE)/health'"

contact: ensure-api
	@$(PS) "$$body = @{ name = 'Ada Lovelace'; email = 'ada@example.com'; message = 'Hello from make contact' } | ConvertTo-Json -Compress; \
	$$tmp = New-TemporaryFile; \
	try { \
		Set-Content -NoNewline -Path $$tmp.FullName -Value $$body; \
		curl.exe -sS -i --fail-with-body --retry 20 --retry-delay 1 --retry-all-errors --max-time $(CURL_MAX_TIME) -X POST '$(API_BASE)/contact' -H 'Content-Type: application/json' -H 'Idempotency-Key: make-contact-demo' --data-binary ('@' + $$tmp.FullName); \
	} finally { \
		Remove-Item -Force $$tmp.FullName -ErrorAction SilentlyContinue | Out-Null; \
	}"

## Exercise the async path locally: POST /contact then invoke the worker with a synthetic SQS event.
local-async: build ensure-api
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	$$idk = 'make-local-async-' + (Get-Date -Format 'yyyyMMdd-HHmmss'); \
	$$body = @{ name = 'Ada Lovelace'; email = 'ada@example.com'; message = 'Hello from make local-async' } | ConvertTo-Json -Compress; \
	$$tmp = New-TemporaryFile; \
	try { \
		Set-Content -NoNewline -Path $$tmp.FullName -Value $$body; \
		$$resp = curl.exe -sS --fail-with-body --max-time $(CURL_MAX_TIME) -X POST '$(API_BASE)/contact' -H 'Content-Type: application/json' -H ('Idempotency-Key: ' + $$idk) --data-binary ('@' + $$tmp.FullName); \
	} finally { Remove-Item -Force $$tmp.FullName -ErrorAction SilentlyContinue | Out-Null }; \
	$$obj = $$resp | ConvertFrom-Json -ErrorAction Stop; \
	$$receivedAt = [DateTime]::UtcNow.ToString('o'); \
	$$envelope = @{ \
		version = '0'; \
		id = ([guid]::NewGuid().ToString()); \
		'detail-type' = 'ContactSubmitted'; \
		source = 'serverless-contact'; \
		time = $$receivedAt; \
			region = '<REGION>'; \
		resources = @(); \
		detail = @{ messageId = $$obj.messageId; correlationId = $$obj.correlationId; receivedAt = $$receivedAt; idempotencyKeyHash = $$obj.idempotencyKey }; \
	}; \
	$$evt = @{ Records = @(@{ \
		messageId = ([guid]::NewGuid().ToString()); \
		receiptHandle = 'rh'; \
		body = ($$envelope | ConvertTo-Json -Compress); \
		attributes = @{ ApproximateReceiveCount = '1'; SentTimestamp = '0'; SenderId = 'sender'; ApproximateFirstReceiveTimestamp = '0' }; \
		messageAttributes = @{}; \
		md5OfBody = 'md5'; \
		eventSource = 'aws:sqs'; \
			eventSourceARN = 'arn:aws:sqs:<REGION>:<ACCOUNT_ID>:<QUEUE_NAME>'; \
			awsRegion = '<REGION>'; \
	}) }; \
	$$eventFile = New-TemporaryFile; \
	try { \
		Set-Content -NoNewline -Path $$eventFile.FullName -Value ($$evt | ConvertTo-Json -Compress); \
		sam local invoke ContactWorkerFunction -t '$(TEMPLATE_BUILT)' -e $$eventFile.FullName; \
	} finally { Remove-Item -Force $$eventFile.FullName -ErrorAction SilentlyContinue | Out-Null }"

## -------------------------
## Logs
## -------------------------
logs:
	@$(PS) "$$logDir = Join-Path '$(SAM_DIR)' '$(LOG_DIR)'; \
	$$latest = Get-ChildItem -Path $$logDir -Filter 'start-api*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1; \
	if (-not $$latest) { Write-Host ('No logs found in ' + $$logDir + '. Run: make start-debug'); exit 1 }; \
	Write-Host ('Tailing: ' + $$latest.FullName); \
	Get-Content -Path $$latest.FullName -Tail 200 -Wait"

## -------------------------
## Local invoke (uses built template + APIGW v2 events)
## -------------------------
invoke-health: build
	@$(PS) "Set-Location '$(SAM_DIR)'; sam local invoke ContactApiFunction -t '$(TEMPLATE_BUILT)' -e '$(EVENTS_DIR)/health.json'"

invoke-contact: build
	@$(PS) "Set-Location '$(SAM_DIR)'; sam local invoke ContactApiFunction -t '$(TEMPLATE_BUILT)' -e '$(EVENTS_DIR)/contact.json'"

invoke-worker: build
	@$(PS) "Set-Location '$(SAM_DIR)'; sam local invoke ContactWorkerFunction -t '$(TEMPLATE_BUILT)' -e '$(EVENTS_DIR)/worker-sqs.json'"

verify:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	$$repoRoot = (Resolve-Path '.').Path; \
	Write-Host 'Running src/api unit tests...'; \
	Set-Location 'src/api'; \
	npm test; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }; \
	Write-Host 'Running src/api typecheck...'; \
	npm run typecheck; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }; \
	Write-Host 'Running src/worker unit tests...'; \
	Set-Location $$repoRoot; Set-Location 'src/worker'; \
	npm test; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }; \
	Write-Host 'Running src/worker typecheck...'; \
	npm run typecheck; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }; \
	Set-Location $$repoRoot; \
	Write-Host 'Running sam validate...'; \
	sam validate -t '$(TEMPLATE_SOURCE)'; if ($$LASTEXITCODE -ne 0) { exit $$LASTEXITCODE }; \
	Write-Host 'Running sam build...'; \
	sam build -t '$(TEMPLATE_SOURCE)'; \
	exit $$LASTEXITCODE"

## -------------------------
## Unit tests (Vitest)
## -------------------------
test:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Write-Host 'Running unit tests (Vitest) at repo root...'; \
	Set-Location '$(SAM_DIR)'; \
	npm test; \
	exit $$LASTEXITCODE"

test-watch:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Write-Host 'Starting unit tests in watch mode (Vitest)...'; \
	Set-Location '$(SAM_DIR)'; \
	npm run test:watch; \
	exit $$LASTEXITCODE"

test-api:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Write-Host 'Running src/api unit tests (Vitest)...'; \
	Set-Location 'src/api'; \
	npm test; \
	exit $$LASTEXITCODE"

test-api-watch:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Write-Host 'Starting src/api unit tests in watch mode (Vitest)...'; \
	Set-Location 'src/api'; \
	npm run test:watch; \
	exit $$LASTEXITCODE"

test-worker:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Write-Host 'Running src/worker unit tests (Vitest)...'; \
	Set-Location 'src/worker'; \
	npm test; \
	exit $$LASTEXITCODE"

test-worker-watch:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Write-Host 'Starting src/worker unit tests in watch mode (Vitest)...'; \
	Set-Location 'src/worker'; \
	npm run test:watch; \
	exit $$LASTEXITCODE"

## -------------------------
## Coverage (Vitest)
test-coverage:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Write-Host 'Running Vitest coverage report across the repo...'; \
	Set-Location '$(SAM_DIR)'; \
	npm test -- --coverage; \
	exit $$LASTEXITCODE"

test-api-coverage:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Write-Host 'Running src/api Vitest coverage report...'; \
	Set-Location 'src/api'; \
	npm test -- --coverage; \
	exit $$LASTEXITCODE"

test-worker-coverage:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Write-Host 'Running src/worker Vitest coverage report...'; \
	Set-Location 'src/worker'; \
	npm test -- --coverage; \
	exit $$LASTEXITCODE"

## -------------------------
## Deploy
## -------------------------
deploy-guided:
	@$(PS) "Set-Location '$(SAM_DIR)'; sam deploy --guided -t '$(TEMPLATE_SOURCE)'"

deploy-dev:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Set-Location '$(SAM_DIR)'; \
	sam build -t '$(TEMPLATE_SOURCE)'; \
	sam deploy --config-env dev --template-file '$(TEMPLATE_BUILT)' --no-confirm-changeset --no-fail-on-empty-changeset; \
	exit $$LASTEXITCODE"

deploy-prod:
	@$(PS) "$$ErrorActionPreference = 'Stop'; \
	Set-Location '$(SAM_DIR)'; \
	sam build -t '$(TEMPLATE_SOURCE)'; \
	sam deploy --config-env prod --template-file '$(TEMPLATE_BUILT)' --no-confirm-changeset --fail-on-empty-changeset; \
	exit $$LASTEXITCODE"

## Optional: package (requires S3_BUCKET env var)
package:
	@$(PS) "Set-Location '$(SAM_DIR)'; \
	if (-not $$env:S3_BUCKET -or $$env:S3_BUCKET.Trim().Length -eq 0) { Write-Host 'Set S3_BUCKET env var first (e.g. $$env:S3_BUCKET=''my-bucket'')'; exit 1 }; \
	sam package -t '$(TEMPLATE_SOURCE)' --s3-bucket $$env:S3_BUCKET --output-template-file packaged.yaml"
