# Webhook Delivery & Retry Architecture Runbook

**Service:** `webhook-dispatcher` (`us-east-2` / `eu-central-1`) · **Owner:** Core Platform Team · **Last Updated:** December 2026

This runbook documents the end-to-end webhook delivery pipeline, cryptographic verification contract, retry and circuit-breaker semantics, and on-call incident recovery procedures for customer event integrations.

> **Operational SLA:** 99.5% of valid webhook events must reach healthy endpoints within **500 ms (p99)** on attempt #1, with **zero lost events** during downstream receiver outages of up to 8 hours.

---

## 1. End-to-End Delivery Architecture

Every domain service writes state mutations and outgoing event records atomically inside the same PostgreSQL transaction using the **transactional outbox** pattern. A CDC relay publishes committed rows to a 32-partition Kafka topic keyed by `org_id` so per-tenant ordering is preserved while preventing noisy neighbors from stalling unrelated workspaces.

1. **Producer API** persists business state + an immutable row in `outbox_events` carrying a monotonic `UUIDv7` event identifier.
2. **Kafka Ingestion Bus** buffers bursts up to 150,000 events/min with 7-day retention and replication factor 3.
3. **Go Worker Fleet** signs each payload using `HMAC-SHA256`, enforces per-tenant token-bucket limits, and executes outbound TLS 1.3 requests with an 8-second connect/read deadline.
4. **ClickHouse Telemetry Ledger** records every attempt (status code, DNS/TLS/TTFB breakdown, response snippet) for 14 days hot and 90 days archived.
5. **Redis Circuit Breaker** isolates unhealthy receiver domains so failing customers cannot exhaust shared worker goroutines.

![Event-driven webhook delivery and dead-letter pipeline architecture diagram](./images/webhook-architecture-flow.png)

### Event Envelope Schema

Every outbound POST request includes a JSON body conforming to the `v2` envelope contract below. Consumers **must** treat `event_id` as their idempotency key because at-least-once delivery guarantees occasional duplicate deliveries during network partitions.

```json
{
  "event_id": "evt_019b8c7a91e07f12a8c04d21",
  "event_type": "export.pdf.completed",
  "api_version": "2026-09-01",
  "created_at": "2026-12-08T14:14:58.412Z",
  "organization_id": "org_9f4k2m8p",
  "delivery_attempt": 1,
  "data": {
    "export_id": "exp_88201c9f",
    "document_id": "doc_4410_runbook",
    "page_count": 8,
    "pdf_sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "download_url": "https://cdn.acmecloud.io/exports/org_9f4k2m8p/exp_88201c9f.pdf?Expires=1796740198&Signature=9f8a7c2b1e0d"
  }
}
```

---

## 2. Cryptographic Signature Verification

Each outbound request carries an `X-Acme-Signature` header containing the Unix timestamp (`t`) and one or more hex-encoded `v1` HMAC signatures. During a 24-hour secret rotation window, the dispatcher emits **two** `v1` signatures (current + previous) so receivers never fail validation mid-rollout.

```go
package webhookverify

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
)

const MaxClockSkewSeconds = 300

func VerifySignature(rawBody []byte, header string, activeSecrets []string, now time.Time) error {
	var ts int64
	var signatures []string
	for _, part := range strings.Split(header, ",") {
		kv := strings.SplitN(strings.TrimSpace(part), "=", 2)
		if len(kv) != 2 {
			continue
		}
		switch kv[0] {
		case "t":
			parsed, err := strconv.ParseInt(kv[1], 10, 64)
			if err != nil {
				return fmt.Errorf("invalid signature timestamp %q: %w", kv[1], err)
			}
			ts = parsed
		case "v1":
			signatures = append(signatures, kv[1])
		}
	}
	if ts == 0 || len(signatures) == 0 {
		return errors.New("missing timestamp or v1 signature in X-Acme-Signature header")
	}
	if math.Abs(float64(now.Unix()-ts)) > MaxClockSkewSeconds {
		return fmt.Errorf("webhook timestamp outside ±%ds replay protection window (got %d)", MaxClockSkewSeconds, ts)
	}
	signedPayload := fmt.Sprintf("%d.%s", ts, string(rawBody))
	for _, secret := range activeSecrets {
		mac := hmac.New(sha256.New, []byte(secret))
		mac.Write([]byte(signedPayload))
		expected := hex.EncodeToString(mac.Sum(nil))
		for _, candidate := range signatures {
			if hmac.Equal([]byte(expected), []byte(candidate)) {
				return nil
			}
		}
	}
	return errors.New("signature verification failed across all active signing secrets")
}
```

---

## 3. Live Delivery Telemetry & High-Resolution Log Inspection

During an incident, start in **Developer → Webhooks → Live Delivery Telemetry**. Filter by `region` and `status>=400` to distinguish single-endpoint receiver outages from regional egress degradation. The 4K dashboard capture below contains dense per-attempt telemetry — verify that individual timestamps, event IDs, hostnames, and error strings remain sharp when exported.

![4K live webhook delivery telemetry dashboard showing KPI cards, error spike chart, and 16 recent delivery logs](./images/delivery-logs-4k.png)

### HTTP Status Handling Matrix

Not every non-`2xx` response should trigger retries. Retrying permanent `4xx` configuration errors wastes worker capacity and obscures actionable customer bugs.

| Receiver Response | Classification | Retry Behavior | Circuit Breaker Weight | Operator Action |
| --- | --- | --- | --- | --- |
| `200` – `299` | Delivered | None (marked acked) | Resets consecutive error count | None |
| `301` / `302` / `307` | Redirect Blocked | No redirect follow; fail fast | Counts as failure | Ask customer to configure final HTTPS URL |
| `400` / `404` / `410` | Permanent Client Error | No retry (immediate DLQ) | Ignored (not transient) | Notify tenant admin via email + UI banner |
| `401` / `403` | Auth / HMAC Mismatch | Retry up to 3× during key rollover | Counts at 0.5× weight | Check active dual-key rotation window |
| `408` / `429` | Rate Limit / Timeout | Honor `Retry-After` (capped at 15m) | Ignored if `Retry-After` present | Reduce per-tenant concurrency bucket |
| `500` – `599` | Upstream Server Error | Exponential backoff (up to 8 attempts) | Counts at 1.0× weight | Monitor half-open canary probe |
| DNS / TLS / TCP EOF | Network Transport Error | Exponential backoff (up to 8 attempts) | Counts at 1.0× weight | Verify receiver cert chain & IP allowlist |

---

## 4. Retry Scheduling & Circuit Breaker Tuning

Each endpoint inherits workspace defaults but can override concurrency caps, timeout budgets, and signing secrets independently. When a downstream receiver fails more than **60% of calls across at least 50 requests in a 5-minute rolling window**, the Redis circuit breaker transitions to `OPEN` and parks incoming events directly into the tenant's dead-letter queue.

![Retry policy and circuit breaker configuration screen showing exponential backoff schedule and OPEN breaker banner](./images/retry-policy-editor.png)

### Guardrails for Manual Overrides

- Never increase per-request timeouts above **15,000 ms**; slow endpoints tie up connection pools and elevate tail latency for shared egress NAT gateways.
- Always retain at least **15% random jitter** on retry intervals to avoid synchronized thundering-herd retries when a customer's database recovers.
- Before lowering a tenant's circuit-breaker threshold below 50%, verify their normal burst traffic in ClickHouse using the diagnostic query below:

```sql
SELECT
    endpoint_id,
    toStartOfFiveMinutes(attempted_at) AS window_5m,
    count() AS total_attempts,
    countIf(http_status >= 500 OR transport_error != '') AS transient_errors,
    round(transient_errors / total_attempts * 100, 2) AS error_rate_pct,
    quantileExact(0.99)(latency_ms) AS p99_latency_ms
FROM webhook_delivery_attempts
WHERE region = 'us-east-2'
  AND attempted_at >= now() - INTERVAL 2 HOUR
GROUP BY endpoint_id, window_5m
HAVING total_attempts >= 50 AND error_rate_pct >= 25.0
ORDER BY window_5m DESC, error_rate_pct DESC
LIMIT 50;
```

---

## 5. Incident Recovery & Dead-Letter Replay Procedure

When an endpoint transitions back from `OPEN` to `CLOSED` after a healthy half-open canary probe, queued dead-letter events are **not** replayed automatically if the outage exceeded 30 minutes (to prevent overwhelming a freshly recovered customer service). Instead, the on-call engineer validates stability and triggers a controlled replay.

![Incident INC-4821 chronological timeline showing detection, breaker isolation, canary recovery, and DLQ replay](./images/incident-alert-timeline.jpg)

### Step-by-Step Replay Commands

1. Confirm the endpoint's circuit breaker is `CLOSED` and recent live traffic has `< 1%` error rate:

```bash
webhook-cli endpoint inspect --org org_9f4k2m8p --endpoint ep_billing_eu --window 15m
```

2. Dry-run the dead-letter queue count and confirm oldest/newest timestamps match the incident window:

```bash
webhook-cli dlq summary --endpoint ep_billing_eu --from 2026-11-18T14:05:00Z --to 2026-11-18T14:20:00Z
```

3. Replay events in strict chronological order at a capped rate of **25 events/sec** so the customer's ingestion API stays healthy:

```bash
webhook-cli dlq replay --endpoint ep_billing_eu --from 2026-11-18T14:05:00Z --to 2026-11-18T14:20:00Z --rate-limit 25 --preserve-order
```

4. Post the final replay summary (replayed count, failed count, max lag) in `#oncall-webhooks` and close the PagerDuty incident once DLQ depth returns to `0`.

> **Escalation Policy:** If more than 5 unrelated enterprise tenants simultaneously trip circuit breakers within the same region, treat the event as an **egress/NAT gateway incident (SEV-1)** and immediately page the Infrastructure Primary via `@infra-oncall`.
