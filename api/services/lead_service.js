const { pool } = require("../db/connection");
const { publishEvent } = require("../events/publisher");

/**
 * LeadService - FIXED VERSION
 * 
 * Changes from original:
 * 1. Removed SELECT check before INSERT (eliminated TOCTOU race condition)
 * 2. Use INSERT ... ON CONFLICT DO NOTHING (atomic operation)
 * 3. Event publishing only on successful creation (no duplicate events)
 * 4. Kept Promise.all in bulk operations (performance preserved)
 */
class LeadService {
  /**
   * Creates a new lead with atomic duplicate detection
   * 
   * @param {Object} leadData - Lead information
   * @param {string} leadData.email - Lead email (normalized)
   * @param {string} leadData.firstName - First name
   * @param {string} leadData.lastName - Last name
   * @param {string} leadData.company - Company name
   * @param {string} leadData.source - Lead source (webhook, manual, etc.)
   * @param {number} tenantId - Tenant ID
   * @returns {Promise<Object>} Result with success flag and lead data or error
   */
  async createLead(leadData, tenantId) {
    const client = await pool.connect();

    try {
      // FIX: Use INSERT with ON CONFLICT DO NOTHING for atomic duplicate detection
      // This delegates duplicate checking to the database constraint (leads_email_tenant_key)
      // eliminating the race condition between SELECT and INSERT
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

      // If RETURNING is empty, duplicate was detected by the constraint
      if (result.rows.length === 0) {
        // Fetch the existing lead to return its ID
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

      // Publish event ONLY if creation succeeded (prevents duplicate events)
      await publishEvent("lead.created", {
        leadId: newLead.id,
        tenantId: tenantId,
        timestamp: newLead.created_at,
      });

      return { success: true, lead: newLead };
    } catch (error) {
      // Keep error handling for other DB errors (connection failures, etc.)
      // Note: Error code 23505 should no longer occur thanks to ON CONFLICT
      // but we keep it as a fallback for safety
      if (error.code === "23505") {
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

  /**
   * Bulk creates multiple leads with parallel processing
   * 
   * FIX: Kept Promise.all for performance (3x improvement from March 8 deployment)
   * Race condition is now fixed at the atomic level (ON CONFLICT)
   * so parallel execution is safe and performant
   * 
   * @param {Array<Object>} leadsData - Array of lead objects
   * @param {number} tenantId - Tenant ID
   * @returns {Promise<Object>} Summary with successful/failed counts
   */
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
