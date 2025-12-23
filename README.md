# Duplicate Records Bug Fix

## Problème
LeadHub CRM - Duplicates records créés malgré contrainte UNIQUE  
**Erreur:** 70 duplicates/heure (×14 vs baseline)  
**Impact:** Enterprise deals bloqués, SLA penalties ($5K/hour)

## Root Cause (À Analyser)
- Race condition TOCTOU (check-then-insert)
- Rate limiter avec 5ms delay aggrave race window
- Promise.all déployé 08/03 → parallel creation
- Architecture d'identité inadéquate (email seul ≠ personne)

## Structure

```
├── README.md                  ← Vous êtes ici
├── duplicate_records.md       ← Challenge original
├── DIAGNOSIS.md               ← (À créer demain)
├── SOLUTION_TACTICAL.md       ← (À créer demain)
└── SOLUTION_STRATEGIC.md      ← (Architecture refactoring)
```

## Problèmes Identifiés

**P1 - Urgent (déployer aujourd'hui):**
1. Race TOCTOU dans createLead() - SELECT puis INSERT non-atomique
2. Rate limiter 5ms delay après check - élargit race window
3. Rate limiter race condition incr/expire - clé peut ne jamais expirer

**P2 - Important (semaine prochaine):**
4. Similarity double-calcul dans WHERE + SELECT (coûteux)
5. Promise.all bulk creation sans coordination
6. Similarity 0.85 sur email complet (faux positifs domaine)

**P3 - Strategic (Q2):**
7. Architecture identité cassée (1 email ≠ 1 personne)
8. Pas d'external_ids (LinkedIn, Salesforce, etc.)
9. Pas de timestamp acquisition/scraping
10. Duplicate detection APRÈS création (trop tard)

## Temps Évaluation
- **Analyse:** ~20 min
- **Solution tactique:** ~30 min  
- **Solution stratégique:** ~20 min
- **Total:** ~70 min

---

**Note:** Challenge complexe avec couches multiples (race condition + cache + calculs + architecture)
