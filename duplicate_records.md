# duplicate_records

## Company & Product Context

**Company**: SalesForge Technologies\n**Product**: LeadHub CRM - B2B Lead Management Platform\n**Scale**: 2,500 enterprise clients, 450,000 active users, 18M leads processed daily

### Business Constraints

* **Compliance**: GDPR Article 17 requires that duplicate detection logs cannot contain PII (email, phone). Only lead IDs can be logged.
* **Data Integrity**: Historical lead data from legacy CRM imports (2018-2020) cannot be re-merged due to contractual audit trail requirements. These records have a `legacy_import=true` flag.
* **SLA**: 99.95% uptime with financial penalties ($5,000/hour downtime). Maximum 200ms API response time for lead creation.
* **Multi-tenancy**: Database schema is shared across all clients but partitioned by `tenant_id`. Schema changes require 3-month deprecation cycle.


---

## Incident Report

```
From: Sarah Chen <sarah.chen@salesforge.com>
To: Engineering Team <eng@salesforge.com>
Subject: URGENT - Database Constraint Violations Creating Duplicate Leads

Date: Monday, March 18, 2024, 09:47 AM

Priority: P1

Team,

We're seeing a surge of duplicate lead records being created in production

since Friday evening. Our database unique constraint on (email, tenant_id)
should prevent this, but somehow duplicates are getting through.

The issue is DEFINITELY related to the database's ability to enforce

constraints under load - we're seeing "constraint violation" errors in

the logs which suggests the DB is struggling.

Customer Impact:
- Enterprise client "TechVentures Inc" reported 347 duplicate leads over the weekend
- 12 other clients have filed tickets
- Marketing automation workflows are triggering multiple times for same lead

What we've tried:
1. Added database index on (email, tenant_id, created_at) → Made it WORSE,
   duplicate rate went from ~50/hour to ~120/hour

2. Increased database connection pool from 100 to 250 → No change

3. Restarted the API servers at 8am → Problem came back after 15 minutes

The duplicate detection job that runs nightly is finding them, but by then

the damage is done. We need to prevent duplicates at creation time.

Please investigate the database constraint enforcement ASAP. This is

blocking our Q1 enterprise deals.

- Sarah Chen
  VP Engineering
```


---

## Source Code

### File: `api/services/lead_service.js`

```javascript

const { pool } = require("../db/connection");
const { publishEvent } = require("../events/publisher");
const { checkDeduplication } = require("./deduplication_service");

class LeadService {
  async createLead(leadData, tenantId) {
    const client = await pool.connect();

    try {
      const existing = await client.query(
        "SELECT id FROM leads WHERE email = $1 AND tenant_id = $2",
        [leadData.email, tenantId]
      );

      if (existing.rows.length > 0) {
        return {
          success: false,
          error: "DUPLICATE_LEAD",
          existingId: existing.rows[0].id,
        };
      }

      const result = await client.query(
        `INSERT INTO leads (email, first_name, last_name, company, tenant_id, source, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         RETURNING id, email, created_at`,
        [
          leadData.email,
          leadData.firstName,
          leadData.lastName,
          leadData.company,
          tenantId,
          leadData.source,
        ]
      );

      const newLead = result.rows[0];

      await publishEvent("lead.created", {
        leadId: newLead.id,
        tenantId: tenantId,
        timestamp: newLead.created_at,
      });

      return { success: true, lead: newLead };
    } catch (error) {
      if (error.code === "23505") {
        return {
          success: false,
          error: "DUPLICATE_LEAD",
          message: "Lead already exists",
        };
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async bulkCreateLeads(leadsData, tenantId) {
    const results = await Promise.all(
      leadsData.map((lead) => this.createLead(lead, tenantId))
    );

    return {
      successful: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
      results: results,
    };
  }
}

module.exports = new LeadService();
```

### File: `api/services/deduplication_service.js`

```javascript

const { pool } = require("../db/connection");

class DeduplicationService {
  async checkDeduplication(email, tenantId) {
    const normalized = this.normalizeEmail(email);

    const result = await pool.query(
      `SELECT id, email, 
              similarity(email, $1) as score,
              legacy_import
       FROM leads 
       WHERE tenant_id = $2 
         AND (email = $1 OR similarity(email, $1) > 0.85)
       ORDER BY score DESC
       LIMIT 5`,
      [normalized, tenantId]
    );

    return result.rows;
  }

  normalizeEmail(email) {
    return email.toLowerCase().trim();
  }

  async findAndMergeDuplicates(tenantId) {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const duplicates = await client.query(
        `SELECT email, array_agg(id ORDER BY created_at) as lead_ids
         FROM leads
         WHERE tenant_id = $1 
           AND legacy_import = false
         GROUP BY email, tenant_id
         HAVING COUNT(*) > 1`,
        [tenantId]
      );

      let merged = 0;

      for (const dup of duplicates.rows) {
        const [keepId, ...deleteIds] = dup.lead_ids;

        await client.query(
          `UPDATE lead_activities 
           SET lead_id = $1 
           WHERE lead_id = ANY($2)`,
          [keepId, deleteIds]
        );

        await client.query(
          `DELETE FROM leads 
           WHERE id = ANY($1)`,
          [deleteIds]
        );

        merged += deleteIds.length;
      }

      await client.query("COMMIT");

      return { merged };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
}

module.exports = new DeduplicationService();
```

### File: `api/middleware/rate_limiter.js`

```javascript

const redis = require("../db/redis");

async function rateLimitMiddleware(req, res, next) {
  const tenantId = req.headers["x-tenant-id"];

  if (!tenantId) {
    return res.status(400).json({ error: "Missing tenant ID" });
  }

  const key = `ratelimit:${tenantId}`;
  const limit = 1000;
  const window = 60;

  const current = await redis.incr(key);

  if (current === 1) {
    await redis.expire(key, window);
  }

  if (current > limit) {
    return res.status(429).json({
      error: "Rate limit exceeded",
      retryAfter: await redis.ttl(key),
    });
  }

  await new Promise((resolve) => setTimeout(resolve, 5));

  next();
}

module.exports = rateLimitMiddleware;
```


---

## Production Logs (Last 7 Days)

```log
[2024-03-15 14:23:11] INFO API request: POST /api/v1/leads tenant=1247 source=webhook
[2024-03-15 14:23:11] INFO Lead created successfully lead_id=8847392 tenant=1247
[2024-03-15 14:23:45] WARN Duplicate detection found similar leads count=2 tenant=1247
[2024-03-15 17:45:23] INFO Database connection pool stats: active=45 idle=55 waiting=0
[2024-03-15 17:45:23] INFO API request: POST /api/v1/leads/bulk tenant=893 count=150

[2024-03-16 09:12:34] ERROR Database constraint violation: duplicate key value violates unique constraint "leads_email_tenant_key" tenant=1523
[2024-03-16 09:12:34] INFO Returning DUPLICATE_LEAD error to client tenant=1523
[2024-03-16 09:12:35] ERROR Database constraint violation: duplicate key value violates unique constraint "leads_email_tenant_key" tenant=1523
[2024-03-16 11:34:21] INFO Nightly deduplication job started
[2024-03-16 11:34:21] WARN Deduplication query slow: 2.3s tenant=1247
[2024-03-16 11:38:45] INFO Nightly deduplication completed: merged=127 tenants_processed=2450
[2024-03-16 14:22:11] INFO API response time: 145ms endpoint=/api/v1/leads

[2024-03-17 08:00:00] INFO Server restart initiated reason=deployment
[2024-03-17 08:02:15] INFO All servers healthy, accepting traffic
[2024-03-17 10:15:32] ERROR Database constraint violation: duplicate key value violates unique constraint "leads_email_tenant_key" tenant=1247
[2024-03-17 10:15:32] INFO Returning DUPLICATE_LEAD error to client tenant=1247
[2024-03-17 13:44:28] WARN Rate limiter: tenant approaching limit current=920/1000 tenant=893
[2024-03-17 16:23:44] INFO Database connection pool stats: active=89 idle=11 waiting=0
[2024-03-17 18:30:12] ERROR Database constraint violation: duplicate key value violates unique constraint "leads_email_tenant_key" tenant=634

[2024-03-18 00:15:00] INFO Nightly deduplication job started
[2024-03-18 00:23:45] INFO Nightly deduplication completed: merged=89 tenants_processed=2451
[2024-03-18 06:45:12] INFO Index creation completed: leads_email_tenant_created_at_idx duration=45m
[2024-03-18 07:00:23] ERROR Database constraint violation: duplicate key value violates unique constraint "leads_email_tenant_key" tenant=1247
[2024-03-18 07:00:23] WARN Duplicate lead creation attempt detected count=1 tenant=1247
[2024-03-18 07:01:14] ERROR Database constraint violation: duplicate key value violates unique constraint "leads_email_tenant_key" tenant=1247
[2024-03-18 07:02:08] ERROR Database constraint violation: duplicate key value violates unique constraint "leads_email_tenant_key" tenant=893
[2024-03-18 07:03:45] ERROR Database constraint violation: duplicate key value violates unique constraint "leads_email_tenant_key" tenant=634
[2024-03-18 07:15:11] WARN High duplicate error rate: 47 errors in last 5 minutes
[2024-03-18 07:30:22] INFO Database connection pool increased: max=250 (was 100)
[2024-03-18 07:31:08] INFO Database connection pool stats: active=127 idle=123 waiting=0
[2024-03-18 08:00:11] INFO Server restart initiated reason=manual
[2024-03-18 08:02:34] INFO All servers healthy, accepting traffic
[2024-03-18 08:15:23] ERROR Database constraint violation: duplicate key value violates unique constraint "leads_email_tenant_key" tenant=1247
[2024-03-18 08:16:12] ERROR Database constraint violation: duplicate key value violates unique constraint "leads_email_tenant_key" tenant=1247
[2024-03-18 08:45:33] WARN High duplicate error rate: 73 errors in last 5 minutes
[2024-03-18 09:12:11] INFO Event published: lead.created lead_id=9234712 tenant=1523
[2024-03-18 09:12:11] INFO Event published: lead.created lead_id=9234713 tenant=1523
[2024-03-18 09:12:44] WARN Potential duplicate events detected: lead.created count=2 tenant=1523 email_hash=a7f3c2...
[2024-03-18 09:30:15] INFO API request: POST /api/v1/leads/bulk tenant=1247 count=200
[2024-03-18 09:30:16] INFO Bulk lead creation: successful=197 failed=3 tenant=1247
[2024-03-18 09:30:16] WARN Bulk operation had failures tenant=1247 failure_rate=1.5%
[2024-03-18 09:45:22] INFO Database connection pool stats: active=165 idle=85 waiting=0
```


---

## Metrics & Monitoring Data

### Database Performance (Last 7 Days)

```
Metric: Database Query Response Time (ms)
2024-03-15: avg=12ms, p95=34ms, p99=67ms

2024-03-16: avg=15ms, p95=38ms, p99=89ms  [+20% vs baseline]
2024-03-17: avg=18ms, p95=45ms, p99=112ms [+30% vs baseline]
2024-03-18: avg=23ms, p95=56ms, p99=145ms [+50% vs baseline]

Metric: Unique Constraint Violations (errors/hour)
2024-03-15: 2-5 errors/hour (normal baseline)
2024-03-16: 15-20 errors/hour

2024-03-17: 25-30 errors/hour

2024-03-18 (after index): 45-70 errors/hour [SPIKE AFTER INDEX ADDED]

Metric: API Lead Creation Success Rate

2024-03-15: 99.97%
2024-03-16: 99.89%
2024-03-17: 99.82%
2024-03-18: 99.73% (includes caught duplicates)

Metric: Duplicate Leads Merged Nightly

2024-03-15: 45 duplicates merged

2024-03-16: 127 duplicates merged [+182%]
2024-03-17: 89 duplicates merged

2024-03-18: Data not yet available (job runs at midnight)
```

### System Resources

```
CPU Usage (API Servers):
- Average: 34% (normal)
- Peak: 58% at 09:30 AM during bulk imports
- No sustained high CPU

Memory Usage (API Servers):
- Average: 62% (normal)
- No memory leaks detected
- Heap size stable

Database Connections:
- Before pool increase: 45-89 active connections (of 100 max)
- After pool increase: 127-165 active connections (of 250 max)
- Connection wait time: <5ms (excellent)

Redis Performance:
- Average latency: <1ms
- Hit rate: 99.2%
- No connection issues
```

### Traffic Patterns

```
Lead Creation Requests (per hour):
2024-03-15: 8,000-12,000 req/hour (normal)
2024-03-16: 9,000-14,000 req/hour (+15%)
2024-03-17: 9,500-15,000 req/hour (+20%)
2024-03-18: 10,000-16,000 req/hour (+25%)

Bulk Import Operations:
- Frequency: 15-25 per hour (enterprise clients)
- Average batch size: 150 leads
- Largest batch: 500 leads (TechVentures Inc - the complaining client)
```


---

## Additional Context

### Recent Deployments

```
2024-03-14 16:00 - Deployed v2.8.3
  - Added rate limiting middleware (5ms delay per request)
  - Implemented lead.created event publishing
  - Minor bug fixes in deduplication algorithm

2024-03-12 10:00 - Deployed v2.8.2
  - Database query optimization for similarity search
  - Updated pg driver from 8.8.0 to 8.11.0
  - Legacy import flag support added

2024-03-08 14:00 - Deployed v2.8.1
  - Converted sequential lead creation to parallel (Promise.all)
  - Improved bulk import performance by 3x
  - Added connection pool monitoring
```

### Database Schema (Relevant)

```sql

CREATE TABLE leads (
    id BIGSERIAL PRIMARY KEY,
    email VARCHAR(255) NOT NULL,
    first_name VARCHAR(100),
    last_name VARCHAR(100),
    company VARCHAR(255),
    tenant_id INTEGER NOT NULL,
    source VARCHAR(50),
    legacy_import BOOLEAN DEFAULT false,
    created_at TIMESTAMP DEFAULT NOW(),
    CONSTRAINT leads_email_tenant_key UNIQUE (email, tenant_id)
);

CREATE INDEX idx_leads_tenant ON leads(tenant_id);
CREATE INDEX idx_leads_created_at ON leads(created_at);

-- Added March 18, 06:00 AM (AFTER incident started)
CREATE INDEX idx_leads_email_tenant_created_at ON leads(email, tenant_id, created_at);
```

### Previous Fix Attempts (Detailed Timeline)

```
March 18, 06:00 AM - Added composite index
  Result: Duplicate error rate INCREASED from 25/hour to 70/hour
  Hypothesis: Should improve constraint check performance
  Actual: Made problem worse

March 18, 07:30 AM - Increased DB connection pool 100→250
  Result: No change in duplicate rate
  Hypothesis: Maybe pool exhaustion causing race conditions
  Actual: Pool was never exhausted, connections available

March 18, 08:00 AM - Restarted all API servers
  Result: Problem returned after 15 minutes
  Hypothesis: Maybe memory leak or cache issue
  Actual: Problem recurred quickly, not a server state issue
```

### Business Rules

* Email addresses are case-insensitive for uniqueness
* Deduplication similarity threshold is 0.85 (85% match)
* Legacy imported leads (legacy_import=true) cannot be deleted or merged
* Webhook sources have higher priority than manual entries (not enforced in DB)
* Each lead creation must publish a `lead.created` event for downstream systems


---

## Your Mission

### Phase 1: Diagnosis

Provide the following deliverables:


1. **Root Cause Hypothesis**: What is causing the duplicate records? Be specific about the mechanism.
2. **False Trails Eliminated**: Identify 2-3 false trails that you investigated and ruled out. Explain WHY you eliminated each one.
3. **Critical Questions**: What questions would you ask the team before implementing a fix? What information is missing?
4. **Reproduction Scenario**: Describe how you would reliably reproduce this bug in a test environment.

### Phase 2: Solution 

Provide the following deliverables:


1. **Code Fix**: Provide the corrected code with detailed justification for each change you make.
2. **What NOT to Fix**: Identify any code that looks suspicious but should NOT be changed, and explain why.
3. **Alternative Solutions Critique**: Propose 2 alternative solutions and explain why you would NOT choose them despite their apparent benefits.
4. **Validation Tests**: Describe specific tests you would run to validate your fix works correctly.

### Phase 3: Discussion Preparation 

Be prepared to:

* Defend your solution choices with technical reasoning
* Explain how you identified and eliminated false leads
* Critique alternative approaches we might suggest
* Discuss trade-offs and potential edge cases