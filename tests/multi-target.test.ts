import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/config.js";
import { StateManager } from "../src/sync/state-manager.js";
import { ApiClient } from "../src/api/api-client.js";
import { SyncEngine } from "../src/sync/sync-engine.js";
import { BatchSender } from "../src/sync/batch-sender.js";
import { SqlServerDatabase } from "../src/database/sqlserver.js";
import { Logger } from "../src/logging/logger.js";

describe("Multi-target HRMS support", () => {
    const testDir = path.resolve("./tests/temp-data-multi");
    const testLogs = path.resolve("./tests/temp-logs-multi");
    let originalFetch: typeof globalThis.fetch;
    let logger: Logger;

    beforeEach(() => {
        originalFetch = globalThis.fetch;
        if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
        if (fs.existsSync(testLogs)) fs.rmSync(testLogs, { recursive: true, force: true });
        logger = new Logger(testLogs, "debug");
    });

    afterEach(() => {
        globalThis.fetch = originalFetch;
        logger.close();
        delete process.env.HRMS_API_URL;
        delete process.env.HRMS_API_KEY;
        delete process.env.HRMS_SYNC_START_DATE;
        if (fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
        if (fs.existsSync(testLogs)) fs.rmSync(testLogs, { recursive: true, force: true });
    });

    test("loadConfig registers HRMS target with 2026-01-01 default startDate when HRMS_API_URL is set", () => {
        process.env.HRMS_API_URL = "https://hrms.example.com/api/integrations/essl/attendance";
        process.env.HRMS_API_KEY = "hrms-secret";

        const cfg = loadConfig();
        assert.ok(cfg.targets);
        assert.strictEqual(cfg.targets.length, 2);
        assert.strictEqual(cfg.targets[0].id, "primary");
        assert.strictEqual(cfg.targets[1].id, "hrms");
        assert.strictEqual(cfg.targets[1].api.url, "https://hrms.example.com/api/integrations/essl/attendance");
        assert.strictEqual(cfg.targets[1].api.apiKey, "hrms-secret");
        assert.strictEqual(cfg.targets[1].startDate, "2026-01-01");
        assert.strictEqual(cfg.targets[1].registeredOnly, true);
    });

    test("StateManager isolates HRMS cursor from primary cursor", () => {
        const primaryState = new StateManager(testDir, logger, "primary");
        const hrmsState = new StateManager(testDir, logger, "hrms");

        primaryState.updateCursor(
            { logDateTime: "2026-12-01T10:00:00.000Z", empCode: "ESS101", direction: "in", deviceName: "TD" },
            10
        );

        assert.strictEqual(primaryState.getState().initialized, true);
        assert.strictEqual(hrmsState.getState().initialized, false);

        hrmsState.updateCursor(
            { logDateTime: "2026-01-02T09:00:00.000Z", empCode: "ESS104", direction: "in", deviceName: "TD" },
            5
        );

        assert.strictEqual(primaryState.getState().totalSent, 10);
        assert.strictEqual(hrmsState.getState().totalSent, 5);
        assert.ok(fs.existsSync(path.join(testDir, "sync-state.json")));
        assert.ok(fs.existsSync(path.join(testDir, "sync-state-hrms.json")));

        primaryState.close();
        hrmsState.close();
    });

    test("ApiClient normalizes HRMS ApiResponse payloads for sendBatch and checkHealth", async () => {
        globalThis.fetch = async (url) => {
            if (String(url).endsWith("/health")) {
                return new Response(
                    JSON.stringify({ success: true, statusCode: 200, data: { service: "essl-attendance", status: "ok" } }),
                    { status: 200, headers: { "Content-Type": "application/json" } }
                );
            }
            return new Response(
                JSON.stringify({
                    success: true,
                    statusCode: 200,
                    message: "Batch biometric attendance synchronized successfully",
                    data: {
                        totalReceived: 3,
                        insertedCount: 2,
                        duplicateCount: 1,
                        failedCount: 0,
                        errors: [],
                    },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
            );
        };

        const client = new ApiClient(
            {
                url: "https://hrms.example.com/api/integrations/essl/attendance",
                apiKey: "hrms-secret",
                deviceId: "office-essl",
                timeoutMs: 2000,
                maxRetries: 1,
                initialRetryDelayMs: 10,
                maxRetryDelayMs: 10,
            },
            logger,
            "HRMS"
        );

        const health = await client.checkHealth();
        assert.strictEqual(health.ok, true);
        assert.strictEqual(health.status, "ok");

        const batchRes = await client.sendBatch({
            deviceId: "office-essl",
            records: [{ empCode: "ESS104", logDateTime: "2026-01-01T09:30:00", direction: "in", deviceName: "TD" }],
        });
        assert.strictEqual(batchRes.success, true);
        assert.strictEqual(batchRes.received, 3);
        assert.strictEqual(batchRes.inserted, 2);
        assert.strictEqual(batchRes.duplicates, 1);
        assert.strictEqual(batchRes.failed, 0);
    });

    test("SyncEngine passes target startDate and skips sync if registeredOnly has no active employees", async () => {
        const hrmsState = new StateManager(testDir, logger, "hrms");
        let capturedStartDate: Date | string | undefined;
        let sendCalled = false;

        const mockDb = {
            fetchBatch: async (_bs: number, _cursor: any, _allowed?: string[], startDate?: Date | string) => {
                capturedStartDate = startDate;
                return [];
            },
            isConnected: async () => true,
        } as unknown as SqlServerDatabase;

        const mockSender = {
            send: async () => {
                sendCalled = true;
                return { success: true, received: 0, inserted: 0, duplicates: 0, failed: 0 };
            },
        } as unknown as BatchSender;

        const mockApiClient = {
            getActiveEmployees: async () => [],
        } as unknown as ApiClient;

        const cfg = loadConfig();
        const engine = new SyncEngine(cfg, mockDb, hrmsState, mockSender, logger, mockApiClient, {
            id: "hrms",
            label: "HRMS",
            startDate: "2026-01-01",
            registeredOnly: true,
            employeeCodes: [],
        });

        const res = await engine.runSyncCycle();
        assert.strictEqual(res.recordsProcessed, 0);
        assert.strictEqual(sendCalled, false);
        assert.strictEqual(capturedStartDate, undefined);

        hrmsState.close();
    });
});
