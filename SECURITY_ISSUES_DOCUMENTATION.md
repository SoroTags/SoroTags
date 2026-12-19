# SoroTags Security & Operational Issues Documentation

This document provides comprehensive documentation for 4 critical security and operational issues in the SoroTags codebase.

---

## Issue #128: CORS configuration falls back to wildcard in production

**File:** `stellar-payment-platform/src/middleware/security.js`  
**Status:** ❌ Security vulnerability  
**Priority:** Critical  
**Related Issue:** https://github.com/oyebiyipelumi-lang/SoroTags/issues/128

### Problem Summary
`src/middleware/security.js` configures CORS using `CORS_ORIGINS` but falls back to wildcard `*` when the environment variable is unset. In production, this allows **any origin to make credentialed requests** to the API, creating a severe security vulnerability.

### Security Impact
- **Critical vulnerability:** Any website can make authenticated API requests
- Credentials (cookies, auth headers) exposed to any origin
- Potential for CSRF attacks
- Data leakage to unauthorized domains
- Violates security best practices

### Scope of Work

#### 1. Change fallback from `*` to `[]` (deny all) in production

**Current (vulnerable) code:**
```javascript
// src/middleware/security.js
const corsOptions = {
  origin: process.env.CORS_ORIGINS?.split(',') || '*', // VULNERABLE!
  credentials: true,
};

app.use(cors(corsOptions));
```

**Fixed code:**
```javascript
// src/middleware/security.js
const isDevelopment = process.env.NODE_ENV === 'development';

// In production, deny all by default if CORS_ORIGINS not set
const allowedOrigins = process.env.CORS_ORIGINS 
  ? process.env.CORS_ORIGINS.split(',').map(origin => origin.trim())
  : (isDevelopment ? ['http://localhost:3000', 'http://localhost:5173'] : []);

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, Postman, etc.)
    if (!origin) {
      return callback(null, true);
    }

    if (allowedOrigins.length === 0 && !isDevelopment) {
      // Production with no CORS_ORIGINS configured - deny all
      return callback(new Error('CORS not configured'), false);
    }

    if (allowedOrigins.includes(origin) || isDevelopment) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'), false);
    }
  },
  credentials: true,
  optionsSuccessStatus: 200,
};

app.use(cors(corsOptions));
```

#### 2. Log warning at startup if CORS_ORIGINS not set in production

```javascript
// src/server.js or src/app.js
const logger = require('./logger');

function validateCorsConfiguration() {
  const isProduction = process.env.NODE_ENV === 'production';
  const corsOrigins = process.env.CORS_ORIGINS;

  if (isProduction && !corsOrigins) {
    logger.error(
      'CRITICAL: CORS_ORIGINS environment variable is not set in production. ' +
      'All cross-origin requests will be denied. ' +
      'Set CORS_ORIGINS to a comma-separated list of allowed origins.'
    );
    
    // Optional: Exit process to force configuration
    // process.exit(1);
  } else if (isProduction) {
    logger.info('CORS configured for production', { 
      origins: corsOrigins.split(',').map(o => o.trim()) 
    });
  } else {
    logger.warn(
      'Running in development mode with permissive CORS settings. ' +
      'Ensure CORS_ORIGINS is properly configured before deploying to production.'
    );
  }
}

// Call during startup
validateCorsConfiguration();
```

#### 3. Update tests/cors.test.js

```javascript
// tests/cors.test.js
const request = require('supertest');
const app = require('../src/app');

describe('CORS Middleware', () => {
  const originalEnv = process.env.NODE_ENV;
  const originalCorsOrigins = process.env.CORS_ORIGINS;

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    process.env.CORS_ORIGINS = originalCorsOrigins;
  });

  describe('Production mode', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
    });

    it('should deny all origins when CORS_ORIGINS is not set', async () => {
      delete process.env.CORS_ORIGINS;

      const response = await request(app)
        .get('/api/health')
        .set('Origin', 'https://malicious-site.com');

      expect(response.status).toBe(500); // CORS error
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('should allow configured origins only', async () => {
      process.env.CORS_ORIGINS = 'https://app.sorotags.com,https://admin.sorotags.com';

      const response = await request(app)
        .get('/api/health')
        .set('Origin', 'https://app.sorotags.com');

      expect(response.status).toBe(200);
      expect(response.headers['access-control-allow-origin']).toBe('https://app.sorotags.com');
    });

    it('should deny origins not in CORS_ORIGINS', async () => {
      process.env.CORS_ORIGINS = 'https://app.sorotags.com';

      const response = await request(app)
        .get('/api/health')
        .set('Origin', 'https://attacker.com');

      expect(response.status).toBe(500);
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  describe('Development mode', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'development';
    });

    it('should allow localhost origins by default', async () => {
      delete process.env.CORS_ORIGINS;

      const response = await request(app)
        .get('/api/health')
        .set('Origin', 'http://localhost:3000');

      expect(response.status).toBe(200);
      expect(response.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    });
  });

  it('should allow requests with no origin (mobile apps, Postman)', async () => {
    const response = await request(app).get('/api/health');

    expect(response.status).toBe(200);
  });
});
```

#### 4. Add to .env.example

```bash
# .env.example

# CORS Configuration
# Comma-separated list of allowed origins for cross-origin requests
# REQUIRED in production. Example: https://app.sorotags.com,https://admin.sorotags.com
# In development, defaults to localhost origins if not set
CORS_ORIGINS=https://app.sorotags.com,https://admin.sorotags.com
```

### Out of Scope
- Changing CORS logic for development profile (stays permissive)
- Frontend changes (backend-only security fix)

### Acceptance Criteria
- [ ] Production defaults to deny-all when `CORS_ORIGINS` not set
- [ ] Warning logged at startup if `CORS_ORIGINS` missing in production
- [ ] Tests cover deny-all, allowed origins, and development mode
- [ ] `.env.example` documents `CORS_ORIGINS` requirement
- [ ] No wildcard `*` in production CORS configuration
- [ ] Credentials still work for allowed origins
- [ ] Mobile apps/Postman (no origin header) still work

---

## Issue #129: Activity endpoint uses offset pagination instead of cursor-based

**File:** `src/routes/v1/activity.js`  
**Endpoint:** `GET /users/:username/activity`  
**Status:** ❌ Pagination anti-pattern  
**Priority:** High  
**Related Issue:** https://github.com/oyebiyipelumi-lang/SoroTags/issues/129

### Problem Summary
The activity endpoint uses **offset pagination** (`page`/`limit`), which causes:
- Missed or duplicate records during concurrent inserts
- Inconsistent results for append-only logs
- Poor performance on large datasets
- Inconsistency with Horizon API patterns

### Impact
- Users see duplicate activity entries
- Activity items get skipped when paginating
- Degraded user experience
- Doesn't follow Stellar/Horizon pagination patterns

### Scope of Work

#### 1. Add cursor-based pagination to activity endpoint

**Current (offset pagination):**
```javascript
// src/routes/v1/activity.js
router.get('/users/:username/activity', async (req, res) => {
  const { page = 1, limit = 20 } = req.query;
  const skip = (page - 1) * limit;

  const activities = await prisma.activity.findMany({
    where: { username: req.params.username },
    orderBy: { createdAt: 'desc' },
    skip,
    take: limit,
  });

  res.json({ data: activities, page, limit });
});
```

**Fixed (cursor-based pagination):**
```javascript
// src/routes/v1/activity.js
/**
 * Get user activity with cursor-based pagination
 * 
 * @route GET /api/v1/users/:username/activity
 * @query {string} cursor - Activity ID to start from (optional)
 * @query {number} limit - Number of items to return (default: 20, max: 100)
 * @query {string} order - Sort order: 'asc' or 'desc' (default: 'desc')
 * @returns {Object} Activity list with pagination cursors
 */
router.get('/users/:username/activity', async (req, res) => {
  const { cursor, limit = 20, order = 'desc', page } = req.query;
  const username = req.params.username;

  // Parse and validate limit
  const parsedLimit = Math.min(Math.max(parseInt(limit, 10), 1), 100);
  const orderBy = order === 'asc' ? 'asc' : 'desc';

  // Deprecation warning for old pagination
  if (page !== undefined) {
    res.set('Deprecation', 'true');
    res.set('Sunset', 'Sun, 01 Jun 2027 00:00:00 GMT');
    res.set('Link', '<https://docs.sorotags.com/api/pagination>; rel="deprecation"');
  }

  // Build query with cursor
  const query = {
    where: { username },
    orderBy: { id: orderBy }, // Use id for stable ordering
    take: parsedLimit + 1, // Fetch one extra to determine if there are more
  };

  if (cursor) {
    query.cursor = { id: cursor };
    query.skip = 1; // Skip the cursor itself
  }

  const activities = await prisma.activity.findMany(query);

  // Check if there are more results
  const hasMore = activities.length > parsedLimit;
  if (hasMore) {
    activities.pop(); // Remove the extra item
  }

  // Get cursors
  const nextCursor = hasMore ? activities[activities.length - 1]?.id : null;
  const prevCursor = cursor || null;

  res.json({
    data: activities,
    paging: {
      cursor: {
        next: nextCursor,
        prev: prevCursor,
      },
      limit: parsedLimit,
      hasMore,
    },
  });
});
```

#### 2. Update Prisma query pattern

```javascript
// Alternative: Use createdAt timestamp as cursor
const query = {
  where: {
    username,
    ...(cursor && {
      createdAt: {
        [orderBy === 'asc' ? 'gt' : 'lt']: new Date(cursor),
      },
    }),
  },
  orderBy: [
    { createdAt: orderBy },
    { id: orderBy }, // Secondary sort for stability
  ],
  take: parsedLimit + 1,
};
```

#### 3. Add deprecation headers for old pagination

Already included in the fixed code above with:
- `Deprecation: true` header
- `Sunset` header with removal date
- `Link` header pointing to migration guide

#### 4. Update OpenAPI spec

```yaml
# openapi.yaml
paths:
  /users/{username}/activity:
    get:
      summary: Get user activity
      parameters:
        - name: username
          in: path
          required: true
          schema:
            type: string
        - name: cursor
          in: query
          description: Activity ID to start pagination from
          schema:
            type: string
        - name: limit
          in: query
          description: Number of items to return (1-100)
          schema:
            type: integer
            default: 20
            minimum: 1
            maximum: 100
        - name: order
          in: query
          description: Sort order
          schema:
            type: string
            enum: [asc, desc]
            default: desc
        - name: page
          in: query
          deprecated: true
          description: DEPRECATED - Use cursor instead
          schema:
            type: integer
      responses:
        '200':
          description: Activity list with cursor pagination
          content:
            application/json:
              schema:
                type: object
                properties:
                  data:
                    type: array
                    items:
                      $ref: '#/components/schemas/Activity'
                  paging:
                    type: object
                    properties:
                      cursor:
                        type: object
                        properties:
                          next:
                            type: string
                            nullable: true
                          prev:
                            type: string
                            nullable: true
                      limit:
                        type: integer
                      hasMore:
                        type: boolean
```

#### 5. Update tests

```javascript
// tests/activity.test.js
describe('GET /users/:username/activity', () => {
  describe('Cursor-based pagination', () => {
    it('should return activities with next cursor', async () => {
      const response = await request(app)
        .get('/api/v1/users/alice/activity?limit=10')
        .expect(200);

      expect(response.body.data).toHaveLength(10);
      expect(response.body.paging.cursor.next).toBeDefined();
      expect(response.body.paging.hasMore).toBe(true);
    });

    it('should paginate using cursor', async () => {
      // Get first page
      const page1 = await request(app)
        .get('/api/v1/users/alice/activity?limit=5')
        .expect(200);

      const nextCursor = page1.body.paging.cursor.next;

      // Get second page
      const page2 = await request(app)
        .get(`/api/v1/users/alice/activity?limit=5&cursor=${nextCursor}`)
        .expect(200);

      // Verify no overlap
      const page1Ids = page1.body.data.map(a => a.id);
      const page2Ids = page2.body.data.map(a => a.id);
      
      const overlap = page1Ids.filter(id => page2Ids.includes(id));
      expect(overlap).toHaveLength(0);
    });

    it('should return empty next cursor when no more results', async () => {
      const response = await request(app)
        .get('/api/v1/users/alice/activity?limit=1000')
        .expect(200);

      expect(response.body.paging.cursor.next).toBeNull();
      expect(response.body.paging.hasMore).toBe(false);
    });
  });

  describe('Deprecated offset pagination', () => {
    it('should add deprecation headers when page param is used', async () => {
      const response = await request(app)
        .get('/api/v1/users/alice/activity?page=1')
        .expect(200);

      expect(response.headers.deprecation).toBe('true');
      expect(response.headers.sunset).toBeDefined();
      expect(response.headers.link).toContain('deprecation');
    });
  });
});
```

### Out of Scope
- Migrating existing clients (they'll see deprecation headers)
- Changing activity data model (schema stays the same)

### Acceptance Criteria
- [ ] `cursor` and `limit` query params supported
- [ ] Prisma query uses `cursor` and `skip: 1` pattern
- [ ] No duplicate or missing records during pagination
- [ ] Deprecation headers sent when `page` param used
- [ ] OpenAPI spec updated with cursor pagination
- [ ] Tests cover cursor pagination and no-overlap scenarios
- [ ] Documentation explains migration from offset to cursor

---

## Issue #108: DB pool monitor doesn't alert on high wait times

**File:** `src/db-pool-monitor.js`  
**Status:** ❌ No alerting  
**Priority:** High (Operations)  
**Related Issue:** https://github.com/oyebiyipelumi-lang/SoroTags/issues/108

### Problem Summary
`db-pool-monitor.js` collects pool metrics and exposes them via Prometheus gauges but **takes no action** when the wait queue grows large. A prolonged queue (>10 waiting queries) signals a database bottleneck that requires immediate attention.

### Impact
- Database performance issues go unnoticed
- No actionable alerts for operations team
- Potential for cascading failures
- Cannot proactively address bottlenecks

### Scope of Work

#### 1. Add threshold check in db-pool-monitor.js

```javascript
// src/db-pool-monitor.js
const logger = require('./logger');

// Configuration
const DB_POOL_WAIT_ALERT = parseInt(process.env.DB_POOL_WAIT_ALERT || '10', 10);
const CRITICAL_MULTIPLIER = 2;

class DatabasePoolMonitor {
  constructor(pool) {
    this.pool = pool;
    this.checkInterval = 10000; // Check every 10 seconds
    this.lastAlertTime = 0;
    this.alertCooldown = 60000; // Don't spam alerts - 1 minute cooldown
  }

  start() {
    this.intervalId = setInterval(() => {
      this.checkPoolHealth();
    }, this.checkInterval);

    logger.info('Database pool monitor started', {
      warnThreshold: DB_POOL_WAIT_ALERT,
      criticalThreshold: DB_POOL_WAIT_ALERT * CRITICAL_MULTIPLIER,
      checkInterval: this.checkInterval,
    });
  }

  stop() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      logger.info('Database pool monitor stopped');
    }
  }

  checkPoolHealth() {
    const stats = this.getPoolStats();
    
    // Update Prometheus metrics
    this.updateMetrics(stats);

    // Check thresholds
    this.evaluateThresholds(stats);
  }

  getPoolStats() {
    return {
      totalConnections: this.pool.totalCount,
      idleConnections: this.pool.idleCount,
      waitingQueries: this.pool.waitingCount,
      activeConnections: this.pool.totalCount - this.pool.idleCount,
    };
  }

  evaluateThresholds(stats) {
    const { waitingQueries } = stats;
    const now = Date.now();

    // Skip if we alerted recently (cooldown)
    if (now - this.lastAlertTime < this.alertCooldown) {
      return;
    }

    const criticalThreshold = DB_POOL_WAIT_ALERT * CRITICAL_MULTIPLIER;

    if (waitingQueries >= criticalThreshold) {
      logger.error('DB pool wait queue CRITICAL', {
        waiting: waitingQueries,
        threshold: criticalThreshold,
        total: stats.totalConnections,
        idle: stats.idleConnections,
        active: stats.activeConnections,
      });
      this.lastAlertTime = now;
    } else if (waitingQueries >= DB_POOL_WAIT_ALERT) {
      logger.warn('DB pool wait queue high', {
        waiting: waitingQueries,
        threshold: DB_POOL_WAIT_ALERT,
        total: stats.totalConnections,
        idle: stats.idleConnections,
        active: stats.activeConnections,
      });
      this.lastAlertTime = now;
    }
  }

  updateMetrics(stats) {
    // Prometheus metrics (existing code)
    if (this.prometheusMetrics) {
      this.prometheusMetrics.poolSize.set(stats.totalConnections);
      this.prometheusMetrics.poolIdle.set(stats.idleConnections);
      this.prometheusMetrics.poolWaiting.set(stats.waitingQueries);
      this.prometheusMetrics.poolActive.set(stats.activeConnections);
    }
  }
}

module.exports = DatabasePoolMonitor;
```

#### 2. Add tests

```javascript
// tests/db-pool-monitor.test.js
const DatabasePoolMonitor = require('../src/db-pool-monitor');
const logger = require('../src/logger');

describe('DatabasePoolMonitor', () => {
  let monitor;
  let mockPool;
  let warnSpy;
  let errorSpy;

  beforeEach(() => {
    mockPool = {
      totalCount: 10,
      idleCount: 5,
      waitingCount: 0,
    };

    monitor = new DatabasePoolMonitor(mockPool);
    
    warnSpy = jest.spyOn(logger, 'warn').mockImplementation();
    errorSpy = jest.spyOn(logger, 'error').mockImplementation();
  });

  afterEach(() => {
    monitor.stop();
    jest.restoreAllMocks();
  });

  it('should log warning when waiting queries exceed threshold', () => {
    process.env.DB_POOL_WAIT_ALERT = '10';
    mockPool.waitingCount = 12;

    monitor.checkPoolHealth();

    expect(warnSpy).toHaveBeenCalledWith(
      'DB pool wait queue high',
      expect.objectContaining({
        waiting: 12,
        threshold: 10,
      })
    );
  });

  it('should log error when waiting queries exceed critical threshold', () => {
    process.env.DB_POOL_WAIT_ALERT = '10';
    mockPool.waitingCount = 25; // 2.5x threshold

    monitor.checkPoolHealth();

    expect(errorSpy).toHaveBeenCalledWith(
      'DB pool wait queue CRITICAL',
      expect.objectContaining({
        waiting: 25,
        threshold: 20, // 2 * DB_POOL_WAIT_ALERT
      })
    );
  });

  it('should not log when waiting queries are below threshold', () => {
    process.env.DB_POOL_WAIT_ALERT = '10';
    mockPool.waitingCount = 5;

    monitor.checkPoolHealth();

    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('should respect alert cooldown period', () => {
    process.env.DB_POOL_WAIT_ALERT = '10';
    mockPool.waitingCount = 15;

    // First alert
    monitor.checkPoolHealth();
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Immediate second check - should not alert
    monitor.checkPoolHealth();
    expect(warnSpy).toHaveBeenCalledTimes(1); // Still 1

    // After cooldown (simulate by resetting lastAlertTime)
    monitor.lastAlertTime = 0;
    monitor.checkPoolHealth();
    expect(warnSpy).toHaveBeenCalledTimes(2); // Now 2
  });
});
```

#### 3. Update environment configuration

```bash
# .env.example

# Database Pool Monitoring
# Number of waiting queries that triggers a warning alert
DB_POOL_WAIT_ALERT=10

# Pool size (Prisma configuration)
DATABASE_POOL_SIZE=10
DATABASE_POOL_TIMEOUT=30000
```

### Out of Scope
- Sending alerts to external systems (PagerDuty, Slack) - separate issue
- Changing pool size configuration (monitoring only)
- Auto-scaling pool size based on load

### Acceptance Criteria
- [ ] `logger.warn` called when `waitingQueries > DB_POOL_WAIT_ALERT`
- [ ] `logger.error` called when `waitingQueries > 2 * DB_POOL_WAIT_ALERT`
- [ ] Log includes waiting count, threshold, and pool stats
- [ ] Alert cooldown prevents log spam
- [ ] Tests cover both thresholds and cooldown behavior
- [ ] `DB_POOL_WAIT_ALERT` configurable via environment variable
- [ ] Default threshold of 10 is reasonable for most deployments

---

## Issue #107: Deprecation middleware doesn't log usage

**File:** `src/middleware/deprecation.js`  
**Status:** ❌ No logging  
**Priority:** Medium (Operations)  
**Related Issue:** https://github.com/oyebiyipelumi-lang/SoroTags/issues/107

### Problem Summary
The deprecation middleware adds response headers but **does not log** when deprecated endpoints are actually used. Without logs, it's impossible to:
- Measure adoption of deprecated routes
- Know when it's safe to remove them
- Track which clients are still using old APIs

### Impact
- Cannot measure deprecation impact
- No visibility into deprecated endpoint usage
- Difficult to plan removal timeline
- Cannot identify clients needing migration

### Scope of Work

#### 1. Add logging to deprecation.js

**Current code (no logging):**
```javascript
// src/middleware/deprecation.js
function deprecationMiddleware(options = {}) {
  return (req, res, next) => {
    if (options.deprecated) {
      res.set('Deprecation', 'true');
      res.set('Sunset', options.sunset || '');
      if (options.link) {
        res.set('Link', `<${options.link}>; rel="deprecation"`);
      }
    }
    next();
  };
}

module.exports = deprecationMiddleware;
```

**Fixed code (with logging):**
```javascript
// src/middleware/deprecation.js
const logger = require('./logger');

/**
 * Middleware to mark endpoints as deprecated
 * Adds deprecation headers and logs usage for monitoring
 * 
 * @param {Object} options - Deprecation configuration
 * @param {boolean} options.deprecated - Whether the endpoint is deprecated
 * @param {string} options.sunset - ISO 8601 date when endpoint will be removed
 * @param {string} options.link - URL to migration guide
 * @param {string} options.reason - Reason for deprecation (optional)
 * @returns {Function} Express middleware
 */
function deprecationMiddleware(options = {}) {
  return (req, res, next) => {
    if (options.deprecated) {
      // Add deprecation headers
      res.set('Deprecation', 'true');
      
      if (options.sunset) {
        res.set('Sunset', options.sunset);
      }
      
      if (options.link) {
        res.set('Link', `<${options.link}>; rel="deprecation"`);
      }

      // Log deprecation usage
      const correlationId = req.headers['x-correlation-id'] || req.id || 'unknown';
      
      logger.warn('Deprecated endpoint called', {
        route: `${req.method} ${req.path}`,
        correlationId,
        userAgent: req.headers['user-agent'],
        ip: req.ip,
        sunset: options.sunset,
        reason: options.reason,
      });
    }
    
    next();
  };
}

module.exports = deprecationMiddleware;
```

#### 2. Example usage in routes

```javascript
// src/routes/v1/users.js
const deprecation = require('../../middleware/deprecation');

// Old endpoint - deprecated
router.get(
  '/users/:id/profile',
  deprecation({
    deprecated: true,
    sunset: '2027-06-01T00:00:00Z',
    link: 'https://docs.sorotags.com/api/v2/users',
    reason: 'Replaced by GET /v2/users/:id',
  }),
  (req, res) => {
    // Handler code
  }
);

// New endpoint - not deprecated
router.get('/v2/users/:id', (req, res) => {
  // Handler code
});
```

#### 3. Add tests

```javascript
// tests/middleware/deprecation.test.js
const request = require('supertest');
const express = require('express');
const deprecationMiddleware = require('../../src/middleware/deprecation');
const logger = require('../../src/logger');

describe('Deprecation Middleware', () => {
  let app;
  let warnSpy;

  beforeEach(() => {
    app = express();
    warnSpy = jest.spyOn(logger, 'warn').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should log when deprecated endpoint is called', async () => {
    app.get(
      '/deprecated',
      deprecationMiddleware({
        deprecated: true,
        sunset: '2027-06-01T00:00:00Z',
        reason: 'Test deprecation',
      }),
      (req, res) => res.json({ ok: true })
    );

    await request(app)
      .get('/deprecated')
      .set('x-correlation-id', 'test-123')
      .expect(200);

    expect(warnSpy).toHaveBeenCalledWith(
      'Deprecated endpoint called',
      expect.objectContaining({
        route: 'GET /deprecated',
        correlationId: 'test-123',
        sunset: '2027-06-01T00:00:00Z',
        reason: 'Test deprecation',
      })
    );
  });

  it('should include user agent in log', async () => {
    app.get(
      '/deprecated',
      deprecationMiddleware({ deprecated: true }),
      (req, res) => res.json({ ok: true })
    );

    await request(app)
      .get('/deprecated')
      .set('User-Agent', 'TestClient/1.0')
      .expect(200);

    expect(warnSpy).toHaveBeenCalledWith(
      'Deprecated endpoint called',
      expect.objectContaining({
        userAgent: 'TestClient/1.0',
      })
    );
  });

  it('should not log for non-deprecated endpoints', async () => {
    app.get(
      '/active',
      deprecationMiddleware({ deprecated: false }),
      (req, res) => res.json({ ok: true })
    );

    await request(app).get('/active').expect(200);

    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('should add deprecation headers', async () => {
    app.get(
      '/deprecated',
      deprecationMiddleware({
        deprecated: true,
        sunset: '2027-06-01T00:00:00Z',
        link: 'https://docs.example.com/migration',
      }),
      (req, res) => res.json({ ok: true })
    );

    const response = await request(app).get('/deprecated').expect(200);

    expect(response.headers.deprecation).toBe('true');
    expect(response.headers.sunset).toBe('2027-06-01T00:00:00Z');
    expect(response.headers.link).toContain('https://docs.example.com/migration');
  });
});
```

#### 4. Log aggregation query examples

For analyzing deprecation logs in production:

```javascript
// Example Elasticsearch query
{
  "query": {
    "match": { "message": "Deprecated endpoint called" }
  },
  "aggs": {
    "by_route": {
      "terms": { "field": "route.keyword" }
    },
    "by_user_agent": {
      "terms": { "field": "userAgent.keyword" }
    }
  }
}
```

```sql
-- Example SQL query (if logs are in database)
SELECT 
  route,
  COUNT(*) as usage_count,
  COUNT(DISTINCT correlationId) as unique_users,
  MAX(timestamp) as last_used
FROM deprecation_logs
WHERE timestamp > NOW() - INTERVAL '30 days'
GROUP BY route
ORDER BY usage_count DESC;
```

### Out of Scope
- Changing deprecation header logic (headers stay the same)
- Adding Prometheus metrics (separate issue)
- Building deprecation dashboard (separate effort)

### Acceptance Criteria
- [ ] `logger.warn` called when deprecated endpoint is used
- [ ] Log includes `route`, `correlationId`, `userAgent`, `sunset`, `reason`
- [ ] Non-deprecated routes do NOT produce logs
- [ ] Test spies on `logger.warn` and asserts it's called
- [ ] Correlation ID extracted from request headers or generated
- [ ] Logs are structured JSON for easy querying
- [ ] Documentation explains how to query deprecation logs

---

## Priority and Impact Summary

| Issue | Priority | Security Impact | Operational Impact | Effort |
|-------|----------|----------------|-------------------|--------|
| #128 CORS Wildcard | **Critical** | ⚠️ **SEVERE** | Low | Medium |
| #129 Cursor Pagination | High | Low | Medium | Medium |
| #108 Pool Monitoring | High | Low | **High** | Low |
| #107 Deprecation Logging | Medium | Low | Medium | Low |

---

## Implementation Order Recommendation

1. **#128 CORS** (Critical security fix) - MUST BE DONE FIRST
2. **#108 Pool Monitoring** (Low effort, high ops value) - Quick win
3. **#107 Deprecation Logging** (Low effort, good visibility) - Quick win
4. **#129 Cursor Pagination** (Higher effort, important for data consistency)

---

## Related Documentation

- [OWASP CORS Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Origin_Resource_Sharing_Cheat_Sheet.html)
- [Cursor-based Pagination Best Practices](https://relay.dev/graphql/connections.htm)
- [Database Connection Pooling](https://www.prisma.io/docs/concepts/components/prisma-client/working-with-prismaclient/connection-management)
- [HTTP Deprecation Header](https://tools.ietf.org/id/draft-dalal-deprecation-header-01.html)

---

**Last Updated:** December 19, 2026  
**Maintained By:** SoroTags Security Team
