# PLAN DE REFACTORING PROFOND - Architecture Q2-Q4 2024

**Scope:** 6-12 mois  
**Objectif:** Résoudre les problèmes architecturaux structurels  
**Status:** 🔮 PLANIFICATION  
**Ownership:** Architecture & Product Teams

---

## 🎯 PROBLÈMES ARCHITECTURAUX IDENTIFIÉS

### Catégorie P0: Identité & Data Integrity

#### Problème #1: Email ≠ Personne (Fundamental Flaw)

**Assomption actuelle (FAUSSE):**
```sql
CONSTRAINT leads_email_tenant_key UNIQUE (email, tenant_id)
```
> "Un email = une personne unique par tenant"

**Réalité terrain:**

1. **Emails partagés:**
   ```
   info@company.com     → Peut représenter 5 employés différents
   contact@company.com  → Département entier
   sales@company.com    → Rotation d'employés
   ```

2. **Emails alias/temporaires:**
   ```
   john.doe+linkedin@gmail.com
   john.doe+campaign1@gmail.com
   john.doe+webinar@gmail.com
   → Tous = same person, mais contrainte voit 3 personnes
   ```

3. **Emails professionnels multiples:**
   ```
   john.doe@company.com      (primary)
   j.doe@company.com         (alias)
   john.doe@company-eu.com   (régional)
   → Same person, 3 emails
   ```

4. **Edge cases:**
   ```
   john@company.com  → Quitte l'entreprise
   john@company.com  → Nouvel employé même prénom
   → Different people, same email (dans le temps)
   ```

**Impact business:**
- Lead scoring incorrect (personne split en plusieurs profiles)
- Marketing automation broken (envoie 3x le même email)
- CRM sync conflicts (Salesforce reject duplicates)
- Reporting faussé (lead count inflated)

**Exemple client TechVentures Inc:**
```javascript
// Leur import CSV contient:
[
  { email: "john.doe@techventures.com", source: "linkedin" },
  { email: "john.doe@techventures.com", source: "website" },
  { email: "john.doe@techventures.com", source: "conference" }
]

// Actuellement:
// - 1er créé OK
// - 2ème/3ème = DUPLICATE_LEAD error
// - Perte de source provenance

// Devrait être:
// - 1 seul lead
// - 3 sources trackées (multi-touch attribution)
```

---

#### Problème #2: Pas d'External IDs (No Source of Truth)

**Architecture actuelle:**
```javascript
{
  id: 12345,              // Internal DB id (no meaning externally)
  email: "john@acme.com", // Only identifier
  tenant_id: 1247         // Scoping
}
```

**Problème:**
- Aucun lien avec systèmes externes (LinkedIn, Salesforce, HubSpot)
- Impossible de reconcilier avec sources autoritaires
- Re-import même lead → duplicate car email seulement

**Cas d'usage bloqués:**

1. **LinkedIn Sales Navigator sync:**
   ```
   LinkedIn profile: linkedin.com/in/johndoe123
   → Email peut changer (john@oldcompany → john@newcompany)
   → Avec LinkedIn ID: Trackable across companies
   ```

2. **Salesforce two-way sync:**
   ```
   Salesforce Lead: SF_12345
   → Si email change dans SF, LeadHub voit comme nouveau lead
   → Avec SF external_id: Update au lieu de duplicate
   ```

3. **Enrichment services (Clearbit, ZoomInfo):**
   ```
   Clearbit Person ID: cb_abc123
   → Permet de re-enrichir sans re-import
   → Évite duplicates lors d'updates
   ```

**Architecture cible:**
```javascript
{
  id: 12345,
  email: "john@acme.com",
  external_ids: {
    linkedin: "johndoe123",
    salesforce: "SF_12345",
    clearbit: "cb_abc123",
    hubspot: "HS_67890"
  },
  tenant_id: 1247
}
```

---

#### Problème #3: Pas de Timestamps d'Acquisition (Data Lineage)

**Architecture actuelle:**
```javascript
{
  created_at: "2024-03-15 14:23:11",  // When inserted in DB
  source: "webhook"                    // Generic source
}
```

**Informations manquantes:**
- Quand le lead a été réellement capturé (vs inserted in DB)
- Quand les données ont été scrapées/enrichies
- Ordre chronologique réel des events

**Impact:**

1. **Deduplication temporelle impossible:**
   ```javascript
   // Scenario:
   T1: Lead capturé sur website → Inserted T1+10min
   T2: Same lead enrichi Clearbit → Inserted T2+5min
   
   // Résultat:
   // - DB sees 2 leads
   // - created_at suggests Clearbit first (WRONG)
   // - Can't determine which data is fresher
   ```

2. **Audit trail incomplet:**
   ```javascript
   // Business question: "Quand ce lead est entré dans notre funnel?"
   // Current answer: created_at (wrong - c'est quand DB l'a vu)
   // Real answer: acquisition_timestamp (missing)
   ```

3. **GDPR compliance risk:**
   ```
   Lead requests deletion: "When was my data first captured?"
   → Can't answer with precision (created_at ≠ captured_at)
   ```

**Architecture cible:**
```javascript
{
  id: 12345,
  email: "john@acme.com",
  
  // Temporal tracking
  acquisition_timestamp: "2024-03-15 14:20:00",  // When lead entered system
  enriched_timestamp: "2024-03-15 14:22:30",     // When data enriched
  created_at: "2024-03-15 14:23:11",             // When persisted to DB
  updated_at: "2024-03-16 09:15:22",             // Last modification
  
  // Source lineage
  sources: [
    {
      type: "website_form",
      timestamp: "2024-03-15 14:20:00",
      campaign_id: "spring_2024"
    },
    {
      type: "clearbit_enrichment",
      timestamp: "2024-03-15 14:22:30",
      confidence: 0.95
    }
  ]
}
```

---

### Catégorie P1: Duplicate Detection Architecture

#### Problème #4: Detection APRÈS Création (Too Late)

**Flow actuel:**
```
1. createLead() → INSERT lead (possibly duplicate)
2. publishEvent("lead.created") → Downstream systems triggered
3. Nightly job findAndMergeDuplicates() → Cleanup (12-36h later)
```

**Problèmes:**

1. **Damage déjà fait:**
   - Marketing automation déclenché 2x
   - Email envoyé 2x au même lead
   - CRM sync create conflict
   - Metrics pollués pendant 12-36h

2. **Complex cleanup:**
   ```javascript
   // Merge duplicates = complex
   UPDATE lead_activities SET lead_id = keepId WHERE lead_id IN (deleteIds)
   DELETE FROM leads WHERE id IN (deleteIds)
   
   // What if:
   // - Activities référencent deleteId dans analytics DB?
   // - External system has cached deleteId?
   // - Events already published with deleteId?
   ```

3. **No reconciliation strategy:**
   ```javascript
   // Si 2 leads ont données différentes, lequel garder?
   Lead A: { firstName: "John", company: "Acme", phone: null }
   Lead B: { firstName: "Jon",  company: "ACME Inc", phone: "+1234" }
   
   // Current: Keep oldest (arbitrary)
   // Should: Merge avec conflict resolution rules
   ```

**Architecture cible: Prevention-First**

```
┌─────────────────────────────────────────────────────┐
│ 1. Pre-Insert Duplicate Detection                  │
│    - Check exact matches (email + external_ids)     │
│    - Check fuzzy matches (similarity)               │
│    - Apply resolution strategy                       │
│    └→ Update existing OR Create new                 │
├─────────────────────────────────────────────────────┤
│ 2. Post-Insert Duplicate Detection (Fallback)      │
│    - Async job check recent inserts (last 1h)       │
│    - Auto-merge if high confidence                  │
│    - Flag for manual review if ambiguous            │
├─────────────────────────────────────────────────────┤
│ 3. Scheduled Deduplication (Cleanup)               │
│    - Nightly job for stragglers                     │
│    - Lower frequency (weekly instead of daily)      │
│    - Focus on edge cases                            │
└─────────────────────────────────────────────────────┘
```

---

#### Problème #5: Similarity Calculation Inefficace

**Code actuel:**
```javascript
// deduplication_service.js ligne 7-12
const result = await pool.query(
  `SELECT id, email, 
          similarity(email, $1) as score,  ← Calculé dans SELECT
          legacy_import
   FROM leads 
   WHERE tenant_id = $2 
     AND (email = $1 OR similarity(email, $1) > 0.85)  ← Calculé dans WHERE
   ORDER BY score DESC
   LIMIT 5`,
  [normalized, tenantId]
);
```

**Problèmes:**

1. **Double calcul:**
   - `similarity()` calculé 2x par row (WHERE + SELECT)
   - Fonction coûteuse: O(n×m) où n,m = string lengths
   - Sur 18M leads: 100-1000ms par query

2. **Full table scan:**
   - `similarity()` dans WHERE → can't use index
   - Doit scanner tous les leads du tenant
   - Lent avec tenants larges (>100K leads)

3. **Faux positifs domaine:**
   ```javascript
   similarity("john@acme.com", "john@acme2.com") = 0.91
   → Match detecté (>0.85) mais différentes companies!
   
   similarity("john@acme.com", "jane@acme.com") = 0.82
   → Pas match (<0.85) mais MÊME company (plus pertinent)
   ```

**Architecture cible: Pre-Computed Similarity**

```sql
-- 1. Trigram index pour fuzzy search
CREATE EXTENSION pg_trgm;
CREATE INDEX idx_leads_email_trgm ON leads USING GIN (email gin_trgm_ops);

-- 2. Pre-computed email parts
ALTER TABLE leads ADD COLUMN email_local VARCHAR(255);  -- john.doe
ALTER TABLE leads ADD COLUMN email_domain VARCHAR(255); -- acme.com

CREATE INDEX idx_leads_email_local ON leads(email_local, tenant_id);
CREATE INDEX idx_leads_email_domain ON leads(email_domain, tenant_id);

-- 3. Similarity hash (phonetic + metaphone)
ALTER TABLE leads ADD COLUMN name_phonetic VARCHAR(50);  -- JNDOU (soundex)
CREATE INDEX idx_leads_name_phonetic ON leads(name_phonetic, tenant_id);
```

**Query optimisée:**
```javascript
// Step 1: Exact match (fast, indexed)
const exact = await pool.query(
  `SELECT id FROM leads 
   WHERE email_local = $1 AND email_domain = $2 AND tenant_id = $3`,
  [localPart, domain, tenantId]
);

if (exact.rows.length > 0) return exact.rows;

// Step 2: Fuzzy match LOCAL part only (ignore domain)
const fuzzy = await pool.query(
  `SELECT id, email_local, 
          similarity(email_local, $1) as score
   FROM leads 
   WHERE tenant_id = $2 
     AND email_domain = $3  ← SAME domain (indexed)
     AND email_local % $1   ← Trigram similarity (GIN index)
   ORDER BY score DESC
   LIMIT 5`,
  [localPart, tenantId, domain]
);
```

**Performance:**
- Avant: 1000-2300ms (full scan)
- Après: 10-50ms (index scan)
- Réduction: 95-99%

---

### Catégorie P2: Concurrency & Consistency

#### Problème #6: Rate Limiter Race Condition

**Code actuel:**
```javascript
// rate_limiter.js ligne 12-16
const current = await redis.incr(key);

if (current === 1) {
  await redis.expire(key, window);
}
```

**Race condition:**
```
Thread A                    Thread B                    Redis
──────────────────────────────────────────────────────────────
INCR ratelimit:1247
  → returns 1
                            INCR ratelimit:1247
                              → returns 2
EXPIRE ratelimit:1247 60
  → sets expiry
                            if (current === 1)  ← FALSE
                              → No EXPIRE call!
                            
// Result: Key stays at 2, no expiry set
// → Key never expires → Rate limit persiste forever
// → Tenant 1247 blocked indefinitely
```

**Impact actuel:**
- Faible (< 0.1% des cas)
- Mitigated par Redis LRU eviction
- Mais peut bloquer tenant indefinitely

**Solution robuste:**
```javascript
// Option 1: Lua script (atomique)
const luaScript = `
  local current = redis.call('INCR', KEYS[1])
  if current == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
  end
  return current
`;

const current = await redis.eval(luaScript, 1, key, window);

// Option 2: INCR + PEXPIREAT (single command)
const current = await redis
  .multi()
  .incr(key)
  .pexpireat(key, Date.now() + window * 1000)
  .exec();
```

---

#### Problème #7: Event Publishing Peut Dupliquer

**Code actuel:**
```javascript
// lead_service.js ligne 28-32
const newLead = result.rows[0];

await publishEvent("lead.created", {
  leadId: newLead.id,
  tenantId: tenantId,
  timestamp: newLead.created_at,
});
```

**Problèmes:**

1. **No idempotency key:**
   - Si `publishEvent()` fail et retry → duplicate event
   - Downstream systems reçoivent 2x
   - Marketing automation triggered 2x

2. **Event before transaction commit:**
   ```javascript
   // Current:
   INSERT lead → publishEvent → COMMIT
   
   // What if COMMIT fails?
   // → Event published but lead not persisted
   // → Inconsistency
   ```

3. **No event ordering guarantee:**
   ```javascript
   // Thread A: createLead(email="john@acme.com") → Event 1
   // Thread B: updateLead(email="john@acme.com") → Event 2
   
   // Event bus peut deliver: Event 2 before Event 1
   // → Downstream sees update before create (invalid state)
   ```

**Architecture cible: Transactional Outbox Pattern**

```sql
-- Table: event_outbox
CREATE TABLE event_outbox (
  id BIGSERIAL PRIMARY KEY,
  event_type VARCHAR(100) NOT NULL,
  event_id UUID UNIQUE NOT NULL,      -- Idempotency key
  aggregate_id BIGINT NOT NULL,       -- lead.id
  aggregate_type VARCHAR(50) NOT NULL, -- 'lead'
  payload JSONB NOT NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  published_at TIMESTAMP,              -- NULL = not published yet
  published_by VARCHAR(100),           -- Worker ID
  retry_count INTEGER DEFAULT 0,
  error TEXT
);

CREATE INDEX idx_outbox_unpublished ON event_outbox(created_at) 
  WHERE published_at IS NULL;
```

**Flow:**
```javascript
async createLead(leadData, tenantId) {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    // 1. Insert lead
    const lead = await client.query(
      `INSERT INTO leads (...) VALUES (...) RETURNING *`
    );
    
    // 2. Insert event dans outbox (SAME transaction)
    await client.query(
      `INSERT INTO event_outbox (event_type, event_id, aggregate_id, aggregate_type, payload)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        'lead.created',
        uuidv4(),  // Idempotency key
        lead.id,
        'lead',
        JSON.stringify({ leadId: lead.id, tenantId, ... })
      ]
    );
    
    await client.query('COMMIT');  // Atomique!
    
    return { success: true, lead };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// Worker séparé: Event publisher (polling)
async function publishOutboxEvents() {
  while (true) {
    const events = await pool.query(
      `SELECT * FROM event_outbox 
       WHERE published_at IS NULL 
       ORDER BY created_at 
       LIMIT 100 
       FOR UPDATE SKIP LOCKED`  // Distributed lock
    );
    
    for (const event of events.rows) {
      try {
        await publishEvent(event.event_type, event.payload, {
          idempotencyKey: event.event_id  // Prevent duplicates
        });
        
        await pool.query(
          `UPDATE event_outbox 
           SET published_at = NOW(), published_by = $1 
           WHERE id = $2`,
          [workerId, event.id]
        );
      } catch (error) {
        await pool.query(
          `UPDATE event_outbox 
           SET retry_count = retry_count + 1, error = $1 
           WHERE id = $2`,
          [error.message, event.id]
        );
      }
    }
    
    await sleep(1000);  // Poll every 1s
  }
}
```

**Bénéfices:**
- ✅ Events guaranteed published (retry logic)
- ✅ Exactly-once semantics (idempotency key)
- ✅ Ordering preserved (created_at ordering)
- ✅ Transactional consistency (lead + event atomique)
- ✅ Audit trail (event_outbox table)

---

## 📋 ROADMAP DE REFACTORING

### Q2 2024 (Avril-Juin) - Foundation

#### Sprint 1-2: Entity Identity System

**Objectif:** Implémenter external_ids + temporal tracking

**Tasks:**
- [ ] Schema migration: Add external_ids JSONB column
- [ ] Schema migration: Add acquisition_timestamp, enriched_timestamp
- [ ] API: Support external_ids in create/update endpoints
- [ ] Service: External ID resolution logic
- [ ] Tests: External ID conflict resolution

**Deliverables:**
```javascript
// New API contract
POST /api/v1/leads
{
  email: "john@acme.com",
  external_ids: {
    linkedin: "johndoe123",
    salesforce: "SF_12345"
  },
  acquisition_timestamp: "2024-04-15T10:30:00Z",
  ...
}

// Behavior:
// 1. Check external_ids first (higher priority than email)
// 2. If external_id match → Update existing lead
// 3. Else check email
// 4. Else create new lead
```

**Migration strategy:**
- Zero downtime deployment
- Backfill external_ids from integrations (LinkedIn, SF)
- acquisition_timestamp = created_at (bootstrap)

**Risk:** LOW (additive changes only)  
**Effort:** 3-4 weeks (2 engineers)  
**Impact:** 🟢 Enables multi-system reconciliation

---

#### Sprint 3-4: Similarity Performance Optimization

**Objectif:** Réduire deduplication query time 2300ms → <50ms

**Tasks:**
- [ ] Install pg_trgm extension
- [ ] Schema migration: Add email_local, email_domain columns
- [ ] Schema migration: Add name_phonetic column (soundex)
- [ ] Trigger: Auto-populate computed columns on INSERT/UPDATE
- [ ] Create trigram GIN indexes
- [ ] Rewrite checkDeduplication() query
- [ ] Load tests: Validate 95% latency reduction

**Deliverables:**
```sql
-- Optimized query
SELECT id, email 
FROM leads 
WHERE tenant_id = $1 
  AND email_domain = $2  -- Filter same domain (99% reduction)
  AND email_local % $3   -- Trigram fuzzy match (GIN index)
ORDER BY similarity(email_local, $3) DESC 
LIMIT 5;

-- Performance:
-- Before: 1000-2300ms (seq scan)
-- After: 10-50ms (index scan)
```

**Migration strategy:**
- Deploy trigger first (populate new columns)
- Wait 24h for backfill
- Deploy new query code
- Monitor performance (Grafana alerts)

**Risk:** MEDIUM (index build time ~2h, read-only lock)  
**Effort:** 2-3 weeks (2 engineers)  
**Impact:** 🟡 Improves nightly job, unblocks real-time dedup

---

#### Sprint 5-6: Transactional Outbox Pattern

**Objectif:** Exactly-once event publishing

**Tasks:**
- [ ] Schema: Create event_outbox table
- [ ] Service: Refactor publishEvent() to use outbox
- [ ] Worker: Event publisher polling loop
- [ ] Monitoring: Outbox lag alerts (<5s p95)
- [ ] Tests: Idempotency, ordering, retry logic

**Deliverables:**
- Zero duplicate events published
- Event delivery guaranteed within 5s p95
- Audit trail for compliance (GDPR)

**Migration strategy:**
- Phase 1: Dual-write (existing + outbox) for 1 week
- Phase 2: Cut over to outbox-only
- Phase 3: Remove old publishEvent() code

**Risk:** MEDIUM (new worker process, operational overhead)  
**Effort:** 3-4 weeks (2 engineers + 1 SRE)  
**Impact:** 🟡 Eliminates downstream duplicate processing

---

### Q3 2024 (Juillet-Septembre) - Prevention

#### Sprint 7-8: Pre-Insert Duplicate Detection

**Objectif:** Prevent duplicates BEFORE creation

**Tasks:**
- [ ] Service: New `resolveLead()` function
  - Check external_ids (exact match)
  - Check email (exact match)
  - Check similarity (fuzzy match)
  - Apply merge strategy
- [ ] Strategy: Configurable merge rules per tenant
  ```javascript
  {
    onDuplicate: "update",  // or "reject", "flag"
    mergeStrategy: {
      firstName: "keep_newest",
      company: "keep_longest",
      phone: "keep_non_null"
    }
  }
  ```
- [ ] API: New endpoint `POST /api/v1/leads/resolve`
- [ ] Dashboard: Admin UI for merge rules configuration

**Deliverables:**
- 95% duplicates prevented at creation time
- Nightly dedup job finds <5 duplicates/day
- Client-configurable conflict resolution

**Risk:** HIGH (changes core business logic)  
**Effort:** 6-8 weeks (3 engineers)  
**Impact:** 🔴 Eliminates root cause of duplicates

---

#### Sprint 9-10: Entity Resolution Engine

**Objectif:** Multi-attribute fuzzy matching

**Approach:**
```javascript
// Matching signals (weighted)
const signals = [
  { type: "email_exact", weight: 10 },
  { type: "email_local_fuzzy", weight: 5 },
  { type: "name_phonetic", weight: 3 },
  { type: "company_fuzzy", weight: 4 },
  { type: "phone_normalized", weight: 8 },
  { type: "linkedin_id", weight: 10 },
];

// Confidence score
function matchScore(lead1, lead2) {
  let score = 0;
  if (lead1.email === lead2.email) score += 10;
  if (phonetic(lead1.name) === phonetic(lead2.name)) score += 3;
  if (normalize(lead1.phone) === normalize(lead2.phone)) score += 8;
  // ... etc
  return score;
}

// Thresholds
if (score >= 25) return "high_confidence";  // Auto-merge
if (score >= 15) return "medium_confidence"; // Flag for review
if (score < 15) return "low_confidence";     // Separate leads
```

**Tasks:**
- [ ] Research: Evaluate ML models (Dedupe.io, RecordLinkage)
- [ ] Service: Implement scoring engine
- [ ] Database: Lead clusters table (for fuzzy groups)
- [ ] UI: Manual review queue for ambiguous matches
- [ ] Metrics: Precision/recall tracking

**Deliverables:**
- Catch 99% of duplicates (including fuzzy variants)
- False positive rate <1%
- Human-in-the-loop for edge cases

**Risk:** HIGH (complex ML system, false positives)  
**Effort:** 8-10 weeks (2 ML engineers + 2 backend)  
**Impact:** 🔴 Enterprise-grade deduplication

---

### Q4 2024 (Octobre-Décembre) - Optimization

#### Sprint 11-12: Real-Time Duplicate Detection

**Objectif:** Sub-100ms duplicate check at API level

**Architecture:**
```
┌─────────────────────────────────────────────────┐
│ Incoming Lead Request                           │
└────────────┬────────────────────────────────────┘
             │
             ▼
┌─────────────────────────────────────────────────┐
│ Redis Cache: Email → Lead ID                    │
│ TTL: 1 hour (hot cache)                         │
│ Hit rate target: 80%                            │
└────────────┬────────────────────────────────────┘
             │ Cache miss
             ▼
┌─────────────────────────────────────────────────┐
│ ElasticSearch: Fuzzy Search                     │
│ - Email (exact + fuzzy)                         │
│ - Name (phonetic)                               │
│ - Company (ngram)                               │
│ Latency: 10-30ms                                │
└────────────┬────────────────────────────────────┘
             │ No match
             ▼
┌─────────────────────────────────────────────────┐
│ PostgreSQL: Deep Search                         │
│ - External IDs                                  │
│ - Similarity queries                            │
│ Latency: 20-50ms (optimized)                    │
└────────────┬────────────────────────────────────┘
             │
             ▼
    Create New Lead
```

**Tasks:**
- [ ] Infra: Setup ElasticSearch cluster (3 nodes)
- [ ] Sync: CDC pipeline Postgres → ElasticSearch (Debezium)
- [ ] Cache: Redis hot cache (most recent 1M leads)
- [ ] Service: Cascading lookup (cache → ES → PG)
- [ ] Monitoring: Latency per layer, cache hit rate

**Deliverables:**
- p95 duplicate detection: <50ms
- p99 duplicate detection: <100ms
- Cache hit rate: >80%
- Zero impact on write throughput

**Risk:** HIGH (new infra, operational complexity)  
**Effort:** 8-10 weeks (2 backend + 2 SRE + 1 data engineer)  
**Impact:** 🔴 Real-time prevention at scale

---

#### Sprint 13: Legacy Data Migration

**Objectif:** Backfill external_ids from historical integrations

**Scope:**
- 18M existing leads
- Match with LinkedIn Sales Navigator exports
- Match with Salesforce historical data
- Match with HubSpot contacts

**Strategy:**
```javascript
// Batch processing (1M leads per day)
for (const batch of leadBatches) {
  // 1. Export lead emails
  const emails = batch.map(l => l.email);
  
  // 2. Query external systems
  const linkedinMatches = await linkedin.findByEmails(emails);
  const salesforceMatches = await salesforce.findByEmails(emails);
  
  // 3. Update LeadHub with external_ids
  for (const match of linkedinMatches) {
    await updateLead(match.leadId, {
      external_ids: { linkedin: match.linkedinId }
    });
  }
  
  // 4. Log unmatched leads (for manual review)
  logUnmatched(batch.filter(notMatched));
}
```

**Deliverables:**
- 70-80% leads matched with external_ids
- Remaining 20-30% flagged for manual review
- Deduplication on external_ids enabled

**Risk:** MEDIUM (API rate limits, data quality)  
**Effort:** 4-6 weeks (1 data engineer + 1 backend)  
**Impact:** 🟡 Unlocks external_id-based deduplication

---

#### Sprint 14: Monitoring & Observability

**Objectif:** Deep visibility into duplicate patterns

**Dashboards:**

1. **Duplicate Detection Dashboard:**
   ```yaml
   Panels:
     - Duplicate rate (per hour)
     - Duplicate sources (webhook, bulk, manual)
     - Detection method (exact, fuzzy, external_id)
     - False positive rate
     - Manual review queue size
   ```

2. **Entity Resolution Dashboard:**
   ```yaml
   Panels:
     - Match confidence distribution
     - Auto-merge rate (high confidence)
     - Manual review rate (medium confidence)
     - Precision/recall over time
     - Model drift detection
   ```

3. **Performance Dashboard:**
   ```yaml
   Panels:
     - Dedup latency (p50, p95, p99)
     - Cache hit rate (Redis)
     - ElasticSearch query time
     - PostgreSQL slow queries
   ```

**Alerts:**
```yaml
Alerts:
  - name: duplicate_rate_spike
    condition: duplicate_rate > 10/hour for 10 minutes
    severity: P2
    
  - name: false_positive_spike
    condition: false_positive_rate > 5% for 1 hour
    severity: P1
    
  - name: dedup_latency_high
    condition: p95_latency > 200ms for 5 minutes
    severity: P2
```

**Deliverables:**
- Real-time visibility into duplicate patterns
- Proactive alerts before customer impact
- Data-driven optimization decisions

**Risk:** LOW (observability only)  
**Effort:** 2-3 weeks (1 SRE + 1 frontend)  
**Impact:** 🟢 Operational excellence

---

## 💰 COÛT & ROI ESTIMATION

### Investment Total (6 months)

| Phase | Sprints | Engineers | Cost |
|-------|---------|-----------|------|
| Q2 Foundation | 6 sprints | 2 backend + 1 SRE | $180K |
| Q3 Prevention | 4 sprints | 3 backend + 2 ML | $280K |
| Q4 Optimization | 4 sprints | 2 backend + 2 SRE + 1 data | $320K |
| **Total** | **14 sprints** | **~10 FTEs** | **$780K** |

### ROI Calculation

**Current Cost of Duplicates:**

1. **Customer Support:**
   - 12 tickets/week × $50/ticket × 52 weeks = $31,200/year
   - Escalations (TechVentures): $10K/incident × 4/year = $40K/year

2. **Lost Deals:**
   - Q1 enterprise deals blocked: 3 deals × $150K ARR = $450K
   - Churn risk (duplicate data issues): 2% × $50M ARR = $1M

3. **Operational:**
   - Engineering firefighting: 20 hours/month × $150/hour = $36K/year
   - Nightly dedup job compute: $5K/year

**Total Annual Cost: ~$1.56M/year**

**Post-Refactoring Savings:**
- 95% reduction duplicates → $1.48M saved
- Minus investment: $780K
- **Net ROI Year 1: $700K (90% ROI)**
- **Payback Period: 6 months**

**Intangible Benefits:**
- Improved data quality → Better lead scoring
- Faster sales cycles (clean CRM data)
- Competitive advantage (enterprise sales)
- GDPR compliance confidence
- Engineering team morale (no firefighting)

---

## 🚦 RISKS & MITIGATION

### Risk #1: Migration Complexity (HIGH)

**Risk:**
- 18M existing leads to backfill
- Schema changes require careful coordination
- Potential downtime during migrations

**Mitigation:**
- Feature flags for gradual rollout
- Blue-green deployments
- Extensive load testing in staging
- Rollback plans for each sprint
- 3-month deprecation cycle (per business constraint)

---

### Risk #2: False Positives (MEDIUM)

**Risk:**
- Entity resolution may merge distinct people
- Client complaints about lost data
- Legal implications (GDPR data mixing)

**Mitigation:**
- Conservative thresholds initially (high confidence only)
- Manual review queue for ambiguous matches
- Audit log all merges (with undo capability)
- Client opt-out for auto-merge
- Precision > Recall (better false negatives than false positives)

---

### Risk #3: Performance Regression (MEDIUM)

**Risk:**
- Real-time dedup adds latency to API
- ElasticSearch/Redis adds infra complexity
- Cache misses spike latency

**Mitigation:**
- Cascading lookup (cache → ES → PG)
- Async dedup option (for bulk imports)
- SLA monitoring (200ms p95 budget)
- Circuit breakers (fallback to simple INSERT)
- Load testing at 3x current traffic

---

### Risk #4: Integration Failures (LOW)

**Risk:**
- LinkedIn/Salesforce APIs rate limited
- External systems down during backfill
- Data quality issues in external systems

**Mitigation:**
- Exponential backoff + retry logic
- Graceful degradation (external_ids optional)
- Data validation pre-import
- Manual fallback process

---

## 📊 SUCCESS METRICS

### North Star Metric

**Duplicate Rate: 70/hour → <2/hour (97% reduction)**

### Supporting Metrics

| Metric | Current | Target Q2 | Target Q3 | Target Q4 |
|--------|---------|-----------|-----------|-----------|
| Duplicate rate | 70/hour | 10/hour | 3/hour | <2/hour |
| False positive rate | N/A | N/A | <2% | <1% |
| Dedup latency p95 | N/A | N/A | 100ms | 50ms |
| Auto-merge rate | 0% | 0% | 70% | 85% |
| Manual review queue | 0 | 0 | <50/day | <20/day |
| Customer complaints | 12/week | 5/week | 2/week | <1/week |
| External ID coverage | 0% | 40% | 70% | 80% |

---

## 🎯 DECISION POINTS

### Go/No-Go Q2

**Prerequisites:**
- [ ] Hotfix deployed successfully (duplicate rate <10/hour)
- [ ] Executive approval for $780K investment
- [ ] Engineering team capacity confirmed (10 FTEs available)
- [ ] Product roadmap adjusted (defer 2 features to accommodate)

**Decision Date:** April 1, 2024  
**Decision Maker:** CTO + VP Engineering + VP Product

---

### Go/No-Go Q3

**Prerequisites:**
- [ ] Q2 Foundation delivered on time
- [ ] Performance benchmarks met (<50ms dedup queries)
- [ ] Zero P1 incidents from Q2 changes
- [ ] Customer feedback positive (NPS +10 points)

**Decision Date:** July 1, 2024  
**Decision Maker:** CTO + VP Engineering

---

### Go/No-Go Q4

**Prerequisites:**
- [ ] Q3 Prevention delivered on time
- [ ] Entity resolution false positive rate <2%
- [ ] Duplicate rate <3/hour sustained
- [ ] ROI trajectory positive ($500K+ savings projected)

**Decision Date:** October 1, 2024  
**Decision Maker:** CTO + CFO

---

## 🔄 ALTERNATIVES CONSIDERED

### Alternative 1: Buy vs Build (Dedupe.io, Segment)

**Pros:**
- Faster time to market (weeks vs months)
- Proven at scale (Segment: 20K+ customers)
- Less engineering investment

**Cons:**
- Cost: $50K-200K/year (ongoing)
- Data privacy concerns (PII to 3rd party)
- GDPR compliance unclear
- Limited customization (business rules locked)
- Vendor lock-in

**Decision: BUILD**
- Competitive differentiator for enterprise sales
- Full control over GDPR compliance
- Can optimize for LeadHub-specific patterns
- ROI positive after 6 months

---

### Alternative 2: Minimal Refactoring (Hotfix Only)

**Approach:**
- Deploy ON CONFLICT DO NOTHING (done)
- Stop here, no architecture changes

**Pros:**
- Zero additional investment
- Low risk

**Cons:**
- Doesn't solve root cause (email ≠ person)
- No external_id support (CRM sync issues persist)
- Similarity search still slow (2300ms)
- No entity resolution (fuzzy duplicates remain)
- Technical debt accumulates

**Decision: REJECT**
- Kicks can down the road
- Will hit ceiling at 5K enterprise clients
- Competitive disadvantage vs Salesforce/HubSpot

---

### Alternative 3: Big Bang Rewrite

**Approach:**
- Rewrite entire lead management system from scratch
- Modern architecture (event-sourced, CQRS, microservices)
- 12-18 month project

**Pros:**
- Clean slate, zero technical debt
- Best-in-class architecture

**Cons:**
- $2-3M investment
- 12-18 month delivery (too slow)
- High risk (big bang cutover)
- Opportunity cost (no new features for 18 months)

**Decision: REJECT**
- Too slow for Q1 enterprise deals urgency
- Incremental refactoring lower risk
- Can evolve architecture gradually

---

## 📚 APPENDIX

### A. Technology Stack Decisions

**Database:**
- Keep: PostgreSQL 14+ (pg_trgm, JSONB support)
- Why: Proven at scale, excellent indexing, zero migration cost

**Cache:**
- Add: Redis 7+ (hot cache layer)
- Why: Sub-ms latency, proven reliability, team expertise

**Search:**
- Add: ElasticSearch 8+ (fuzzy search)
- Why: Best-in-class fuzzy matching, scalable, battle-tested

**ML:**
- Evaluate: Dedupe.io (Python library) vs custom
- Decision: Start with Dedupe.io, migrate to custom if needed

**Event Bus:**
- Keep: Existing (RabbitMQ/Kafka?)
- Add: Transactional outbox pattern on top

---

### B. Schema Evolution

**Version 1 (Current):**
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
```

**Version 2 (Q2 2024):**
```sql
ALTER TABLE leads ADD COLUMN external_ids JSONB;
ALTER TABLE leads ADD COLUMN acquisition_timestamp TIMESTAMP;
ALTER TABLE leads ADD COLUMN enriched_timestamp TIMESTAMP;
ALTER TABLE leads ADD COLUMN email_local VARCHAR(255);
ALTER TABLE leads ADD COLUMN email_domain VARCHAR(255);
ALTER TABLE leads ADD COLUMN name_phonetic VARCHAR(50);

CREATE INDEX idx_leads_external_ids ON leads USING GIN (external_ids);
CREATE INDEX idx_leads_email_local ON leads(email_local, tenant_id);
CREATE INDEX idx_leads_email_trgm ON leads USING GIN (email_local gin_trgm_ops);
```

**Version 3 (Q3 2024):**
```sql
-- Lead clusters (for fuzzy groups)
CREATE TABLE lead_clusters (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL,
  canonical_lead_id BIGINT REFERENCES leads(id),
  confidence_score DECIMAL(5,2),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE lead_cluster_members (
  cluster_id BIGINT REFERENCES lead_clusters(id),
  lead_id BIGINT REFERENCES leads(id),
  match_signals JSONB,  -- Which signals matched
  added_at TIMESTAMP DEFAULT NOW(),
  PRIMARY KEY (cluster_id, lead_id)
);
```

---

### C. API Evolution

**V1 (Current):**
```javascript
POST /api/v1/leads
{
  "email": "john@acme.com",
  "firstName": "John",
  "lastName": "Doe",
  "company": "Acme Inc",
  "source": "linkedin"
}

Response:
{
  "success": true,
  "lead": { "id": 12345, ... }
}
```

**V2 (Q2 2024):**
```javascript
POST /api/v2/leads
{
  "email": "john@acme.com",
  "external_ids": {
    "linkedin": "johndoe123",
    "salesforce": "SF_12345"
  },
  "acquisition_timestamp": "2024-04-15T10:30:00Z",
  "firstName": "John",
  "lastName": "Doe",
  "company": "Acme Inc",
  "sources": [
    { "type": "linkedin", "campaign_id": "spring_2024" }
  ]
}

Response:
{
  "success": true,
  "action": "created",  // or "updated" if duplicate resolved
  "lead": { "id": 12345, ... },
  "matched_by": null   // or "email", "linkedin_id", etc.
}
```

**V3 (Q3 2024):**
```javascript
POST /api/v3/leads/resolve
{
  "email": "john@acme.com",
  "external_ids": { "linkedin": "johndoe123" },
  "resolution_strategy": "auto_merge"  // or "reject", "flag"
}

Response:
{
  "matches": [
    {
      "lead_id": 12345,
      "confidence": 0.95,
      "matched_by": ["email", "linkedin_id"],
      "action": "merged"
    }
  ],
  "canonical_lead": { "id": 12345, ... }
}
```

---

### D. Testing Strategy

**Unit Tests:**
- Entity resolution logic (match scoring)
- Email normalization (local/domain split)
- Phonetic algorithms (soundex, metaphone)
- Conflict resolution strategies

**Integration Tests:**
- Full API flow (create → detect → resolve)
- Database constraints (UNIQUE, triggers)
- Event publishing (transactional outbox)
- External API mocking (LinkedIn, Salesforce)

**Load Tests:**
- Concurrent lead creation (1000 req/s sustained)
- Bulk imports (10K leads in <30s)
- Dedup queries under load (p99 <200ms)
- Cache hit rate validation (>80%)

**Chaos Tests:**
- Redis down (fallback to ElasticSearch)
- ElasticSearch down (fallback to PostgreSQL)
- PostgreSQL slow (circuit breaker triggers)
- Network partition (retry logic)

---

## ✅ NEXT ACTIONS

1. **Immediate (Cette semaine):**
   - [ ] Présenter HOTFIX_IMMEDIATE.md à l'équipe
   - [ ] Déployer hotfix en production (ON CONFLICT DO NOTHING)
   - [ ] Surveiller metrics (duplicate rate < 10/hour)

2. **Court terme (2 semaines):**
   - [ ] Présenter REFACTORING_PLAN.md à leadership (CTO, VP Eng, VP Product)
   - [ ] Obtenir budget approval ($780K)
   - [ ] Confirmer engineering capacity (10 FTEs Q2-Q4)
   - [ ] Prioriser roadmap (defer features low-priority)

3. **Moyen terme (1 mois):**
   - [ ] Démarrer Sprint 1 (Entity Identity System)
   - [ ] Recruiter ML engineers (2 FTEs pour Q3)
   - [ ] Setup staging environment (ElasticSearch cluster)

---

**Document Owner:** Architecture Team  
**Last Updated:** 2024-03-18  
**Next Review:** 2024-04-01 (Go/No-Go Q2)
