const { pool } = require("../api/db/connection");
const leadService = require("../api/services/lead_service");

/**
 * Integration tests for race condition fix
 * 
 * These tests validate that the ON CONFLICT DO NOTHING fix
 * prevents duplicate leads even under high concurrency
 */

describe("Lead Creation Race Condition Tests", () => {
  const TEST_TENANT_ID = 9999;

  beforeEach(async () => {
    // Clean up test data before each test
    await pool.query("DELETE FROM leads WHERE tenant_id = $1", [TEST_TENANT_ID]);
  });

  afterAll(async () => {
    // Clean up and close pool
    await pool.query("DELETE FROM leads WHERE tenant_id = $1", [TEST_TENANT_ID]);
    await pool.end();
  });

  /**
   * Test 1: High Concurrency Race Condition
   * 
   * Creates 100 parallel requests with the SAME email
   * Expected: Only 1 lead created, 99 duplicate errors
   */
  test("should prevent duplicates under high concurrency (100 parallel requests)", async () => {
    const leadData = {
      email: "race-test@example.com",
      firstName: "Race",
      lastName: "Test",
      company: "Test Corp",
      source: "test",
    };

    console.log("Creating 100 parallel requests with same email...");

    // Create 100 parallel requests with SAME email
    const promises = Array(100)
      .fill(null)
      .map(() => leadService.createLead(leadData, TEST_TENANT_ID));

    const results = await Promise.all(promises);

    // Analyze results
    const successes = results.filter((r) => r.success);
    const duplicates = results.filter(
      (r) => !r.success && r.error === "DUPLICATE_LEAD"
    );

    console.log(`✅ Successes: ${successes.length}`);
    console.log(`⚠️  Duplicates detected: ${duplicates.length}`);

    // Assertions
    expect(successes).toHaveLength(1);
    expect(duplicates).toHaveLength(99);

    // Verify database: should contain exactly 1 lead
    const dbResult = await pool.query(
      "SELECT * FROM leads WHERE email = $1 AND tenant_id = $2",
      [leadData.email, TEST_TENANT_ID]
    );

    expect(dbResult.rows).toHaveLength(1);
    console.log("✅ Database verification: Only 1 lead created");
  });

  /**
   * Test 2: Bulk Import with Mixed Duplicates
   * 
   * Tests bulk import scenario with some new leads and some duplicates
   * Simulates real-world CSV import with duplicate emails
   */
  test("should handle bulk imports with partial duplicates correctly", async () => {
    // First, create 3 initial leads
    const initialLeads = [
      {
        email: "user1@example.com",
        firstName: "User",
        lastName: "One",
        company: "Company A",
        source: "initial",
      },
      {
        email: "user2@example.com",
        firstName: "User",
        lastName: "Two",
        company: "Company B",
        source: "initial",
      },
      {
        email: "user3@example.com",
        firstName: "User",
        lastName: "Three",
        company: "Company C",
        source: "initial",
      },
    ];

    for (const lead of initialLeads) {
      await leadService.createLead(lead, TEST_TENANT_ID);
    }

    // Now bulk import with duplicates (user1, user2) + new (user4, user5)
    const bulkData = [
      {
        email: "user1@example.com",
        firstName: "User",
        lastName: "One Updated",
        company: "Company A",
        source: "bulk",
      }, // duplicate
      {
        email: "user2@example.com",
        firstName: "User",
        lastName: "Two Updated",
        company: "Company B",
        source: "bulk",
      }, // duplicate
      {
        email: "user4@example.com",
        firstName: "User",
        lastName: "Four",
        company: "Company D",
        source: "bulk",
      }, // new
      {
        email: "user5@example.com",
        firstName: "User",
        lastName: "Five",
        company: "Company E",
        source: "bulk",
      }, // new
    ];

    const result = await leadService.bulkCreateLeads(bulkData, TEST_TENANT_ID);

    // Assertions
    expect(result.successful).toBe(2); // user4, user5
    expect(result.failed).toBe(2); // user1, user2 duplicates

    // Verify database: should have 5 total leads (3 initial + 2 new)
    const dbResult = await pool.query(
      "SELECT * FROM leads WHERE tenant_id = $1 ORDER BY email",
      [TEST_TENANT_ID]
    );

    expect(dbResult.rows).toHaveLength(5);
    console.log("✅ Bulk import handled correctly: 2 new, 2 duplicates rejected");
  });

  /**
   * Test 3: Event Publishing Idempotency
   * 
   * Ensures that lead.created events are published only once
   * even with concurrent duplicate attempts
   */
  test("should publish lead.created event only once per lead", async () => {
    const publishEvent = require("../api/events/publisher").publishEvent;
    const eventSpy = jest.spyOn({ publishEvent }, "publishEvent");

    const leadData = {
      email: "event-test@example.com",
      firstName: "Event",
      lastName: "Test",
      company: "Test Corp",
      source: "test",
    };

    // Attempt to create same lead 10 times in parallel
    const promises = Array(10)
      .fill(null)
      .map(() => leadService.createLead(leadData, TEST_TENANT_ID));

    await Promise.all(promises);

    // Should have published event exactly once
    const leadCreatedEvents = eventSpy.mock.calls.filter(
      (call) => call[0] === "lead.created"
    );

    expect(leadCreatedEvents).toHaveLength(1);
    console.log("✅ Event published exactly once");

    eventSpy.mockRestore();
  });

  /**
   * Test 4: Performance Regression Test
   * 
   * Ensures the fix doesn't degrade performance
   * Target: p95 latency < 100ms for single lead creation
   */
  test("should maintain acceptable performance (p95 < 100ms)", async () => {
    const latencies = [];

    // Create 100 unique leads and measure latency
    for (let i = 0; i < 100; i++) {
      const startTime = Date.now();

      await leadService.createLead(
        {
          email: `perf-test-${i}@example.com`,
          firstName: "Perf",
          lastName: "Test",
          company: "Test Corp",
          source: "test",
        },
        TEST_TENANT_ID
      );

      const endTime = Date.now();
      latencies.push(endTime - startTime);
    }

    // Calculate p95
    latencies.sort((a, b) => a - b);
    const p95Index = Math.floor(latencies.length * 0.95);
    const p95Latency = latencies[p95Index];

    console.log(`📊 Latency statistics:`);
    console.log(`   Min: ${Math.min(...latencies)}ms`);
    console.log(`   Max: ${Math.max(...latencies)}ms`);
    console.log(`   Avg: ${(latencies.reduce((a, b) => a + b) / latencies.length).toFixed(2)}ms`);
    console.log(`   P95: ${p95Latency}ms`);

    expect(p95Latency).toBeLessThan(100);
    console.log("✅ Performance target met (p95 < 100ms)");
  });

  /**
   * Test 5: Stress Test - Realistic Production Load
   * 
   * Simulates production-like load with mixed operations:
   * - 70% new leads
   * - 30% duplicate attempts
   * - High concurrency (50 parallel operations)
   */
  test("should handle realistic production load (mixed new/duplicate, high concurrency)", async () => {
    const operations = [];

    // 70 new leads
    for (let i = 0; i < 70; i++) {
      operations.push({
        email: `load-test-${i}@example.com`,
        firstName: "Load",
        lastName: `Test ${i}`,
        company: "Test Corp",
        source: "test",
      });
    }

    // 30 duplicate attempts (reuse first 30 emails)
    for (let i = 0; i < 30; i++) {
      operations.push({
        email: `load-test-${i}@example.com`,
        firstName: "Load",
        lastName: `Test ${i} Duplicate`,
        company: "Test Corp",
        source: "test",
      });
    }

    // Shuffle to mix new and duplicates
    operations.sort(() => Math.random() - 0.5);

    console.log("Running stress test: 100 operations (70 new, 30 duplicates)...");

    const startTime = Date.now();
    const promises = operations.map((lead) =>
      leadService.createLead(lead, TEST_TENANT_ID)
    );
    const results = await Promise.all(promises);
    const endTime = Date.now();

    const successes = results.filter((r) => r.success);
    const duplicates = results.filter(
      (r) => !r.success && r.error === "DUPLICATE_LEAD"
    );

    console.log(`✅ Successes: ${successes.length}`);
    console.log(`⚠️  Duplicates: ${duplicates.length}`);
    console.log(`⏱️  Total time: ${endTime - startTime}ms`);
    console.log(`📊 Throughput: ${((100 / (endTime - startTime)) * 1000).toFixed(2)} req/s`);

    // Assertions
    expect(successes.length).toBe(70);
    expect(duplicates.length).toBe(30);

    // Verify database
    const dbResult = await pool.query(
      "SELECT COUNT(*) FROM leads WHERE tenant_id = $1",
      [TEST_TENANT_ID]
    );
    expect(parseInt(dbResult.rows[0].count)).toBe(70);

    console.log("✅ Stress test passed: All duplicates prevented correctly");
  });
});
