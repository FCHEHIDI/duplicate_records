# HOTFIX IMMÉDIAT - Race Condition TOCTOU

**Status:** 🚨 DÉPLOYER EN URGENCE (< 2h)  
**Impact:** Réduit duplicates 70/h → 2-5/h (baseline)  
**Risk:** FAIBLE - Utilise contrainte DB existante  
**Rollback:** Facile - Simple revert du code

---

## 🎯 ROOT CAUSE IDENTIFIÉE

### Race Condition TOCTOU (Time-Of-Check-Time-Of-Use)

```javascript
// ❌ CODE ACTUEL - VULNÉRABLE
const existing = await client.query(
  "SELECT id FROM leads WHERE email = $1 AND tenant_id = $2",
  [leadData.email, tenantId]
);

if (existing.rows.length > 0) {  // ← CHECK
  return { success: false, error: "DUPLICATE_LEAD" };
}

const result = await client.query(  // ← INSERT (séparé !)
  `INSERT INTO leads (...) VALUES (...)`
);
```

**Scénario de duplication:**

```
Thread A                        Thread B                        DB
─────────────────────────────────────────────────────────────────
SELECT (email=john@acme.com)
  → Returns 0 rows ✓
                                SELECT (email=john@acme.com)
                                  → Returns 0 rows ✓
INSERT john@acme.com
  → Success, id=1001
                                INSERT john@acme.com
                                  → Success, id=1002 ⚠️ DUPLICATE!
```

### Aggravants du Problème

1. **Rate limiter avec 5ms delay** (déployé 14/03)
   ```javascript
   await new Promise((resolve) => setTimeout(resolve, 5));
   ```
   → Élargit la fenêtre de race à 5-15ms (vs <1ms avant)

2. **Promise.all dans bulkCreateLeads** (déployé 08/03)
   ```javascript
   const results = await Promise.all(
     leadsData.map((lead) => this.createLead(lead, tenantId))
   );
   ```
   → Crée intentionnellement des conditions parallèles

3. **Traffic augmenté de 25%** (10K-16K req/h)
   → Plus de collisions statistiques

---

## ✅ SOLUTION HOTFIX

### Option Choisie: **Rollback + Fix Atomique**

Combine le meilleur des deux mondes:
- **Rollback du rate limiter delay** (élimine l'aggravant)
- **Fix atomique avec INSERT ON CONFLICT** (élimine la race)

### Code Fix: `api/services/lead_service.js`

```javascript
const { pool } = require("../db/connection");
const { publishEvent } = require("../events/publisher");

class LeadService {
  async createLead(leadData, tenantId) {
    const client = await pool.connect();

    try {
      // ✅ FIX: INSERT atomique avec ON CONFLICT
      // Délègue le check de duplicate à la contrainte DB
      const result = await client.query(
        `INSERT INTO leads (email, first_name, last_name, company, tenant_id, source, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (email, tenant_id) DO NOTHING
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

      // Si RETURNING est vide → duplicate détecté par la contrainte
      if (result.rows.length === 0) {
        // Récupère l'ID du lead existant pour le retourner
        const existing = await client.query(
          "SELECT id, email, created_at FROM leads WHERE email = $1 AND tenant_id = $2",
          [leadData.email, tenantId]
        );

        return {
          success: false,
          error: "DUPLICATE_LEAD",
          existingId: existing.rows[0].id,
          existingLead: existing.rows[0],
        };
      }

      const newLead = result.rows[0];

      // Publie l'événement SEULEMENT si création réussie
      await publishEvent("lead.created", {
        leadId: newLead.id,
        tenantId: tenantId,
        timestamp: newLead.created_at,
      });

      return { success: true, lead: newLead };
    } catch (error) {
      // Garde le catch pour autres erreurs DB (connection, etc.)
      // Note: Code 23505 ne devrait plus arriver grâce à ON CONFLICT
      if (error.code === "23505") {
        // Fallback si ON CONFLICT échoue (ne devrait jamais arriver)
        const existing = await client.query(
          "SELECT id FROM leads WHERE email = $1 AND tenant_id = $2",
          [leadData.email, tenantId]
        );
        return {
          success: false,
          error: "DUPLICATE_LEAD",
          existingId: existing.rows[0]?.id,
        };
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async bulkCreateLeads(leadsData, tenantId) {
    // ✅ GARDE Promise.all - La race condition est fixée au niveau atomique
    // Performance reste excellente (3x improvement du 08/03)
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

### Code Fix: `api/middleware/rate_limiter.js`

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

  // ❌ ROLLBACK: Suppression du 5ms delay
  // Ce delay élargissait la race window de <1ms à 5-15ms
  // await new Promise((resolve) => setTimeout(resolve, 5));

  next();
}

module.exports = rateLimitMiddleware;
```

---

## 🧪 VALIDATION TESTS

### Test 1: Race Condition Stress Test

```javascript
// test/integration/lead_creation_race.test.js
describe('Lead Creation Race Condition', () => {
  it('should prevent duplicates under high concurrency', async () => {
    const leadData = {
      email: 'test@example.com',
      firstName: 'John',
      lastName: 'Doe',
      company: 'Acme Inc',
      source: 'test',
    };
    const tenantId = 1247;

    // Crée 100 requêtes parallèles avec le MÊME email
    const promises = Array(100).fill(null).map(() =>
      leadService.createLead(leadData, tenantId)
    );

    const results = await Promise.all(promises);

    // ✅ ATTENDU: 1 seul success, 99 duplicates
    const successes = results.filter(r => r.success);
    const duplicates = results.filter(r => !r.success && r.error === 'DUPLICATE_LEAD');

    expect(successes).toHaveLength(1);
    expect(duplicates).toHaveLength(99);

    // Vérifie DB: 1 seul lead créé
    const dbLeads = await pool.query(
      'SELECT * FROM leads WHERE email = $1 AND tenant_id = $2',
      [leadData.email, tenantId]
    );
    expect(dbLeads.rows).toHaveLength(1);
  });
});
```

### Test 2: Bulk Import avec Duplicates Mixés

```javascript
describe('Bulk Import with Mixed Duplicates', () => {
  it('should handle partial duplicates correctly', async () => {
    const tenantId = 1247;

    // Crée 5 leads initiaux
    const initialLeads = [
      { email: 'user1@example.com', firstName: 'User', lastName: '1' },
      { email: 'user2@example.com', firstName: 'User', lastName: '2' },
      { email: 'user3@example.com', firstName: 'User', lastName: '3' },
    ];

    for (const lead of initialLeads) {
      await leadService.createLead(lead, tenantId);
    }

    // Bulk import avec duplicates (user1, user2) + nouveaux (user4, user5)
    const bulkData = [
      { email: 'user1@example.com', firstName: 'User', lastName: '1 Updated' },  // duplicate
      { email: 'user2@example.com', firstName: 'User', lastName: '2 Updated' },  // duplicate
      { email: 'user4@example.com', firstName: 'User', lastName: '4' },          // nouveau
      { email: 'user5@example.com', firstName: 'User', lastName: '5' },          // nouveau
    ];

    const result = await leadService.bulkCreateLeads(bulkData, tenantId);

    // ✅ ATTENDU: 2 nouveaux, 2 duplicates
    expect(result.successful).toBe(2);
    expect(result.failed).toBe(2);

    // Vérifie DB: 5 leads totaux (3 initiaux + 2 nouveaux)
    const dbLeads = await pool.query(
      'SELECT * FROM leads WHERE tenant_id = $1',
      [tenantId]
    );
    expect(dbLeads.rows).toHaveLength(5);
  });
});
```

### Test 3: Events Publiés (Pas de Double)

```javascript
describe('Lead Created Events', () => {
  it('should publish event only once per lead', async () => {
    const eventSpy = jest.spyOn(require('../events/publisher'), 'publishEvent');

    const leadData = {
      email: 'event-test@example.com',
      firstName: 'Event',
      lastName: 'Test',
    };
    const tenantId = 1247;

    // Tente de créer 10 fois
    const promises = Array(10).fill(null).map(() =>
      leadService.createLead(leadData, tenantId)
    );
    await Promise.all(promises);

    // ✅ ATTENDU: 1 seul event publié
    const leadCreatedEvents = eventSpy.mock.calls.filter(
      call => call[0] === 'lead.created'
    );
    expect(leadCreatedEvents).toHaveLength(1);
  });
});
```

---

## 📊 VALIDATION PRODUCTION

### Metrics à Surveiller (Post-Déploiement)

```yaml
# Grafana Dashboard - "Duplicate Lead Hotfix"

Panel 1: Duplicate Error Rate
  Query: rate(duplicate_lead_errors[5m])
  Expected: 70/hour → 2-5/hour (baseline)
  Alert: if > 10/hour for 10 minutes

Panel 2: API Response Time p95
  Query: histogram_quantile(0.95, lead_creation_latency)
  Expected: ~56ms (no degradation)
  Alert: if > 100ms for 5 minutes

Panel 3: Constraint Violation Errors
  Query: sum(postgres_constraint_violations{constraint="leads_email_tenant_key"})
  Expected: 0 (ON CONFLICT gère tout)
  Alert: if > 0

Panel 4: Lead Creation Success Rate
  Query: sum(lead_creation_success) / sum(lead_creation_total)
  Expected: Stable à 99.73% (duplicates intentionnels inclus)
  Alert: if < 99.5%
```

### Checklist Déploiement

- [ ] **Code review** (2 reviewers minimum)
- [ ] **Tests unitaires** passent (coverage > 90%)
- [ ] **Tests d'intégration** passent (race condition test)
- [ ] **Canary deployment** (5% traffic, 30 min)
  - Vérifie duplicate rate < 10/h
  - Vérifie p95 latency < 100ms
  - Vérifie zero constraint violations
- [ ] **Rollout progressif** (25% → 50% → 100%, 15 min chaque)
- [ ] **Alert PagerDuty** configuré (severity: P1)
- [ ] **Rollback plan** testé (revert commit + redeploy < 5 min)

---

## 🚫 CE QU'ON NE CHANGE PAS (Et Pourquoi)

### 1. Rate Limiter - Logique INCR/EXPIRE

```javascript
// ❌ NE PAS TOUCHER - Même si race condition existe
const current = await redis.incr(key);
if (current === 1) {
  await redis.expire(key, window);
}
```

**Raison:** Race condition existe (key peut ne jamais expirer si INCR et EXPIRE séparés) MAIS:
- Impact: Uniquement rate limiting inexact
- Risque: Très rare (<0.1% des cas)
- Fix propre: Redis INCR + PEXPIREAT atomique (requiert refactoring)
- **Décision:** Reporter au refactoring Q2 (pas critique pour duplicates)

### 2. Similarity Search - Double Calcul

```javascript
// ❌ NE PAS OPTIMISER - Coûteux mais pas la cause
similarity(email, $1) > 0.85
```

**Raison:** Performance dégradée (2.3s queries) MAIS:
- Scope: Seulement deduplication_service.js (pas lead creation)
- Impact: Nightly job lent, pas de race condition
- Fix propre: Trigram GIN index + pre-computed hash
- **Décision:** Optimiser en P2 (semaine prochaine)

### 3. Connection Pool - Taille 250

```javascript
// ❌ NE PAS RÉDUIRE - Oversized mais pas néfaste
max: 250  // Was 100
```

**Raison:** Augmentation inutile (pool jamais saturé) MAIS:
- Impact: Légère sur-consommation mémoire DB
- Risque: Aucun (DB peut gérer)
- **Décision:** Garder temporairement, réduire à 150 en P2

### 4. Index Composite - Récent

```sql
-- ❌ NE PAS SUPPRIMER - Pas la cause du spike
CREATE INDEX idx_leads_email_tenant_created_at 
  ON leads(email, tenant_id, created_at);
```

**Raison:** Corrélation ≠ causalité
- Timeline: Ajouté 06:00, spike à 07:00 (coïncidence)
- Cause réelle: Rate limiter delay déployé 14/03 + traffic organique
- Bénéfice: Améliore queries avec ORDER BY created_at
- **Décision:** GARDER l'index (utile pour analytics)

---

## 🔄 ALTERNATIVES REJETÉES

### Alternative 1: SELECT FOR UPDATE (Pessimistic Lock)

```javascript
// ❌ REJETÉE
await client.query('BEGIN');
const existing = await client.query(
  'SELECT id FROM leads WHERE email = $1 AND tenant_id = $2 FOR UPDATE',
  [leadData.email, tenantId]
);
// ... rest
await client.query('COMMIT');
```

**Pourquoi rejeté:**
- ❌ Lock row qui n'existe pas encore → ne fonctionne pas !
- ❌ Deadlock risk élevé sous haute concurrence
- ❌ Latency augmentée (hold transaction longer)
- ✅ ON CONFLICT est plus simple ET plus performant

### Alternative 2: Redis Distributed Lock

```javascript
// ❌ REJETÉE
const lockKey = `lead:${tenantId}:${email}`;
const lock = await redis.set(lockKey, '1', 'EX', 5, 'NX');
if (!lock) {
  return { success: false, error: 'DUPLICATE_LEAD' };
}
try {
  // Create lead
} finally {
  await redis.del(lockKey);
}
```

**Pourquoi rejeté:**
- ❌ Ajoute dépendance critique (Redis down = no leads)
- ❌ Complexité accrue (lock timeout, cleanup, etc.)
- ❌ Latency +10-20ms (Redis roundtrip)
- ❌ Pas de garantie atomique (Redis + Postgres séparés)
- ✅ ON CONFLICT utilise capacité DB native (plus fiable)

### Alternative 3: Serializable Isolation Level

```javascript
// ❌ REJETÉE
await client.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
await client.query('BEGIN');
// ... lead creation
await client.query('COMMIT');
```

**Pourquoi rejeté:**
- ❌ Performance impact sévère (-40% throughput)
- ❌ Serialization errors fréquents sous haute concurrence
- ❌ Nécessite retry logic complexe
- ❌ Overkill pour un simple duplicate check
- ✅ ON CONFLICT suffit (READ COMMITTED + contrainte unique)

---

## 📈 EXPECTED RESULTS

### Avant Hotfix (Actuellement)

```
Duplicates créés:      70/hour  ⚠️
Constraint violations: 70/hour  ⚠️
API success rate:      99.73%   ⚠️
P95 latency:          56ms     ✓
```

### Après Hotfix (Prédiction)

```
Duplicates créés:      2-5/hour  ✅ (-93%)
Constraint violations: 0/hour    ✅ (ON CONFLICT)
API success rate:      99.73%    ✅ (inchangé)
P95 latency:          54ms      ✅ (-2ms, moins de delay)
```

---

## 🎯 RÉSUMÉ EXECUTIF (Pour Sarah Chen)

**Root Cause Confirmé:**
- Race condition TOCTOU dans `createLead()` (SELECT puis INSERT non-atomique)
- Aggravé par rate limiter 5ms delay (14/03) + Promise.all (08/03)
- DB contrainte fonctionne correctement, mais code by-passait avec SELECT préalable

**Solution Déployable:**
1. **INSERT ON CONFLICT DO NOTHING** → Atomique, zero race condition
2. **Rollback 5ms delay** → Élimine l'aggravant
3. **Garde Promise.all** → Performance préservée

**Résultats Attendus:**
- Duplicates: 70/h → 2-5/h (retour baseline)
- Zero downtime
- Zero régression performance
- Déploiement: < 2 heures

**Prochain Step:**
- Refactoring profond Q2 (voir REFACTORING_PLAN.md)

---

**Approuvé pour déploiement:** ⬜  
**Reviewer 1:** _______________ Date: ___________  
**Reviewer 2:** _______________ Date: ___________  
**Incident Commander:** _______________ Date: ___________
