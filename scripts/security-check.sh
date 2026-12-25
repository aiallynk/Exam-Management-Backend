#!/bin/bash

set -e

REPO="aiallynk/Exam-Management-Backend"

echo ""
echo "=========================================="
echo " Exam Management Backend Security Report"
echo "=========================================="
echo ""

echo "DEPENDABOT"
echo "------------------------------------------"

TOTAL_DEPENDABOT=$(gh api --paginate \
  "repos/$REPO/dependabot/alerts?state=open&per_page=100" \
  --jq '.[] | .number' | wc -l | tr -d ' ')

CRITICAL_DEPENDABOT=$(gh api --paginate \
  "repos/$REPO/dependabot/alerts?state=open&per_page=100" \
  --jq '.[] | select(.security_advisory.severity == "critical") | .number' \
  | wc -l | tr -d ' ')

HIGH_DEPENDABOT=$(gh api --paginate \
  "repos/$REPO/dependabot/alerts?state=open&per_page=100" \
  --jq '.[] | select(.security_advisory.severity == "high") | .number' \
  | wc -l | tr -d ' ')

MEDIUM_DEPENDABOT=$(gh api --paginate \
  "repos/$REPO/dependabot/alerts?state=open&per_page=100" \
  --jq '.[] | select(.security_advisory.severity == "medium") | .number' \
  | wc -l | tr -d ' ')

LOW_DEPENDABOT=$(gh api --paginate \
  "repos/$REPO/dependabot/alerts?state=open&per_page=100" \
  --jq '.[] | select(.security_advisory.severity == "low") | .number' \
  | wc -l | tr -d ' ')

echo "Total:    $TOTAL_DEPENDABOT"
echo "Critical: $CRITICAL_DEPENDABOT"
echo "High:     $HIGH_DEPENDABOT"
echo "Medium:   $MEDIUM_DEPENDABOT"
echo "Low:      $LOW_DEPENDABOT"

echo ""
echo "CRITICAL/HIGH PACKAGES"
echo "------------------------------------------"

gh api --paginate \
  "repos/$REPO/dependabot/alerts?state=open&per_page=100" \
  --jq '.[] |
    select(
      .security_advisory.severity == "critical" or
      .security_advisory.severity == "high"
    ) |
    .dependency.package.name' \
  | sort \
  | uniq -c \
  | sort -nr

echo ""
echo "CRITICAL/HIGH DEPENDABOT DETAILS"
echo "------------------------------------------"

gh api --paginate \
  "repos/$REPO/dependabot/alerts?state=open&per_page=100" \
  --jq '.[] |
    select(
      .security_advisory.severity == "critical" or
      .security_advisory.severity == "high"
    ) |
    {
      id: .number,
      severity: .security_advisory.severity,
      package: .dependency.package.name,
      manifest: .dependency.manifest_path,
      relationship: .dependency.relationship,
      patched_version: .security_vulnerability.first_patched_version.identifier,
      summary: .security_advisory.summary
    }'

echo ""
echo "CODE SCANNING"
echo "------------------------------------------"

if gh api \
  "repos/$REPO/code-scanning/alerts?state=open&per_page=100" \
  >/tmp/exam-code-scanning.json 2>/dev/null; then

  CODE_COUNT=$(gh api --paginate \
    "repos/$REPO/code-scanning/alerts?state=open&per_page=100" \
    --jq '.[] | .number' | wc -l | tr -d ' ')

  echo "Open alerts: $CODE_COUNT"
  echo ""
  echo "HIGH/CRITICAL CODE FINDINGS"
  echo "------------------------------------------"

  gh api --paginate \
    "repos/$REPO/code-scanning/alerts?state=open&per_page=100" \
    --jq '.[] |
      select(
        .rule.security_severity_level == "critical" or
        .rule.security_severity_level == "high" or
        .rule.severity == "error"
      ) |
      {
        id: .number,
        severity: (.rule.security_severity_level // .rule.severity),
        rule: .rule.id,
        file: .most_recent_instance.location.path,
        line: .most_recent_instance.location.start_line,
        message: .most_recent_instance.message.text
      }'
else
  echo "Code scanning unavailable or no access."
fi

rm -f /tmp/exam-code-scanning.json

echo ""
echo "=========================================="
echo " Security check completed"
echo "=========================================="
