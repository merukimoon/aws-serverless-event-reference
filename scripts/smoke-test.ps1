param(
  [Parameter(Mandatory = $true)]
  [string]$BaseUrl,

  [Parameter(Mandatory = $false)]
  [string]$IdempotencyKey = "ci-smoke-idempotency-key-v1"
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Normalize-BaseUrl {
  param([Parameter(Mandatory = $true)][string]$Url)
  $u = $Url.Trim()
  if ($u.EndsWith("/")) { $u = $u.TrimEnd("/") }
  return $u
}

function Join-Url {
  param(
    [Parameter(Mandatory = $true)][string]$Base,
    [Parameter(Mandatory = $true)][string]$Path
  )
  $b = Normalize-BaseUrl -Url $Base
  $p = $Path.Trim()
  if (-not $p.StartsWith("/")) { $p = "/" + $p }
  return $b + $p
}

function Invoke-Http {
  param(
    [Parameter(Mandatory = $true)][ValidateSet("GET", "POST")][string]$Method,
    [Parameter(Mandatory = $true)][string]$Uri,
    [Parameter(Mandatory = $false)][hashtable]$Headers = @{},
    [Parameter(Mandatory = $false)][string]$Body = $null,
    [Parameter(Mandatory = $false)][string]$ContentType = $null
  )

  $hasBody = ($Method -ne "GET") -and (-not [string]::IsNullOrEmpty($Body))
  $hasContentType = $hasBody -and (-not [string]::IsNullOrWhiteSpace($ContentType))

  $supportsSkip = (Get-Command Invoke-WebRequest).Parameters.ContainsKey("SkipHttpErrorCheck")
  if ($supportsSkip) {
    $args = @{
      Method             = $Method
      Uri                = $Uri
      Headers            = $Headers
      SkipHttpErrorCheck = $true
    }
    if ($hasBody) { $args.Body = $Body }
    if ($hasContentType) { $args.ContentType = $ContentType }
    $res = Invoke-WebRequest @args
    return $res
  }

  try {
    $args = @{
      Method      = $Method
      Uri         = $Uri
      Headers     = $Headers
      ErrorAction = "Stop"
    }
    if ($hasBody) { $args.Body = $Body }
    if ($hasContentType) { $args.ContentType = $ContentType }
    return Invoke-WebRequest @args
  }
  catch {
    $ex = $_.Exception
    if ($null -ne $ex.Response) {
      return $ex.Response
    }
    throw
  }
}

function Read-ResponseBodyText {
  param([Parameter(Mandatory = $true)]$Response)

  if ($Response -is [System.Net.HttpWebResponse]) {
    $stream = $Response.GetResponseStream()
    if ($null -eq $stream) { return "" }
    $reader = New-Object System.IO.StreamReader($stream)
    return $reader.ReadToEnd()
  }

  if ($null -ne $Response.Content) { return [string]$Response.Content }
  return ""
}

function Get-StatusCode {
  param([Parameter(Mandatory = $true)]$Response)

  if ($Response -is [System.Net.HttpWebResponse]) { return [int]$Response.StatusCode }
  return [int]$Response.StatusCode
}

function Parse-Json {
  param([Parameter(Mandatory = $true)][string]$Text)
  if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
  return $Text | ConvertFrom-Json -ErrorAction Stop
}

function Assert-Equal {
  param(
    [Parameter(Mandatory = $true)]$Actual,
    [Parameter(Mandatory = $true)]$Expected,
    [Parameter(Mandatory = $true)][string]$Message
  )
  if ($Actual -ne $Expected) {
    throw "$Message (expected: $Expected, actual: $Actual)"
  }
}

function Assert-True {
  param(
    [Parameter(Mandatory = $true)]$Condition,
    [Parameter(Mandatory = $true)][string]$Message
  )
  if (-not $Condition) { throw $Message }
}

$base = Normalize-BaseUrl -Url $BaseUrl
$healthUrl = Join-Url -Base $base -Path "/health"
$contactUrl = Join-Url -Base $base -Path "/contact"

Write-Host "Smoke test base URL: $base"

Write-Host "GET /health"
$healthRes = Invoke-Http -Method "GET" -Uri $healthUrl
$healthStatus = Get-StatusCode -Response $healthRes
Assert-Equal -Actual $healthStatus -Expected 200 -Message "GET /health returned non-200"
$healthBodyText = Read-ResponseBodyText -Response $healthRes
$healthBody = Parse-Json -Text $healthBodyText
Assert-True -Condition ($null -ne $healthBody) -Message "GET /health response body is not JSON"
Assert-Equal -Actual $healthBody.ok -Expected $true -Message "GET /health body mismatch"

$payload = @{
  name    = "CI Smoke Test"
  email   = "ci-smoke@example.invalid"
  message = "Hello from CI smoke test"
} | ConvertTo-Json -Compress

$headers = @{
  "Idempotency-Key" = $IdempotencyKey
}

Write-Host "POST /contact (first submission)"
$c1 = Invoke-Http -Method "POST" -Uri $contactUrl -Headers $headers -Body $payload -ContentType "application/json"
$c1Status = Get-StatusCode -Response $c1
Assert-Equal -Actual $c1Status -Expected 202 -Message "POST /contact (first) returned non-202"
$c1BodyText = Read-ResponseBodyText -Response $c1
$c1Body = Parse-Json -Text $c1BodyText
Assert-True -Condition ($null -ne $c1Body) -Message "POST /contact (first) response body is not JSON"
Assert-Equal -Actual $c1Body.accepted -Expected $true -Message "POST /contact (first) not accepted"
Assert-True -Condition (-not [string]::IsNullOrWhiteSpace([string]$c1Body.messageId)) -Message "POST /contact (first) missing messageId"
$messageId = [string]$c1Body.messageId

Write-Host "POST /contact (duplicate submission)"
$maxAttempts = 3
$attempt = 0
$lastBody = $null
while ($attempt -lt $maxAttempts) {
  $attempt += 1
  $c2 = Invoke-Http -Method "POST" -Uri $contactUrl -Headers $headers -Body $payload -ContentType "application/json"
  $c2Status = Get-StatusCode -Response $c2
  Assert-Equal -Actual $c2Status -Expected 202 -Message "POST /contact (duplicate) returned non-202"
  $c2BodyText = Read-ResponseBodyText -Response $c2
  $c2Body = Parse-Json -Text $c2BodyText
  $lastBody = $c2Body

  Assert-True -Condition ($null -ne $c2Body) -Message "POST /contact (duplicate) response body is not JSON"
  Assert-Equal -Actual $c2Body.accepted -Expected $true -Message "POST /contact (duplicate) not accepted"
  Assert-Equal -Actual $c2Body.duplicate -Expected $true -Message "POST /contact (duplicate) missing duplicate=true"

  $c2MessageId = [string]$c2Body.messageId
  if (-not [string]::IsNullOrWhiteSpace($c2MessageId)) {
    Assert-Equal -Actual $c2MessageId -Expected $messageId -Message "POST /contact (duplicate) messageId mismatch"
    break
  }

  if ($attempt -lt $maxAttempts) {
    Start-Sleep -Seconds 1
  }
}

Assert-True -Condition ($null -ne $lastBody) -Message "POST /contact (duplicate) did not return a JSON body"
Assert-True -Condition (-not [string]::IsNullOrWhiteSpace([string]$lastBody.messageId)) -Message "POST /contact (duplicate) missing messageId after retries"

Write-Host "Smoke test passed."
