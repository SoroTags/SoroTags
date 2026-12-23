# API rate limits and per-key quotas

Every request is counted against a fixed one-minute window, per client:

| Tier | Identified by | Default limit |
| --- | --- | --- |
| Authenticated | Valid `X-Api-Key` header (or `api_key` query fallback) | The key's own quota, or `RATE_LIMIT_AUTHENTICATED` (default `1000`) |
| Anonymous | Client IP | `RATE_LIMIT_ANONYMOUS` (default `100`) |

Invalid, revoked or expired keys, and keys whose validation fails, fall back to the anonymous tier.

## Per-key quota

Set `rate_limit_per_minute` (integer, 1 to 100000) when creating a key to give it its own requests-per-minute quota:

```http
POST /auth/api-keys
Content-Type: application/json

{ "name": "partner-feed", "owner_id": "partner-42", "rate_limit_per_minute": 300 }
```

Keys created without the field use `RATE_LIMIT_AUTHENTICATED`. Rotating a key carries its quota over to the new key.

## Response headers

Every rate-limited response includes the standard `RateLimit-*` headers. Exhausted requests also include `Retry-After`, in seconds.

## Exhaustion response

When a client exceeds its quota the API returns `429 Too Many Requests`:

```json
{
  "success": false,
  "error": {
    "code": "RATE_LIMITED",
    "message": "Rate limit exceeded. Retry after the window resets.",
    "details": {
      "tier": "authenticated",
      "limit": 300,
      "window_seconds": 60,
      "retry_after_seconds": 60
    }
  }
}
```

Requests made before `retry_after_seconds` has elapsed will get the same response. The `/metrics` endpoint is not counted.
