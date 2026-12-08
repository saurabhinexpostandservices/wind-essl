#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { getLogger } from "./logging/logger.js";
import { SqlServerDatabase } from "./database/sqlserver.js";
import { StateManager } from "./sync/state-manager.js";
import { ApiClient } from "./api/api-client.js";
import { BatchSender } from "./sync/batch-sender.js";
import { SyncEngine } from "./sync/sync-engine.js";
import { HealthServer } from "./health/health.js";

async function main() {
    const args = process.argv.slice(2);
    const command = args[0] || "start";

    const config = loadConfig();
    const logger = getLogger(config.logging);

    const db = new SqlServerDatabase(config.sql, logger);

    const targets = config.targets && config.targets.length > 0
        ? config.targets
        : [{
            id: "primary",
            label: "ESS Access Manager",
            api: config.api,
            startDate: config.sync.startDate,
            registeredOnly: config.sync.registeredOnly,
            employeeCodes: config.sync.employeeCodes,
        }];

    const pipelines = targets.map((target) => {
        const stateManager = new StateManager(config.sync.dataPath, logger, target.id);
        const apiClient = new ApiClient(target.api, logger, target.label);
        const batchSender = new BatchSender(apiClient, target.api.deviceId, logger, target.label);
        const syncEngine = new SyncEngine(config, db, stateManager, batchSender, logger, apiClient, {
            id: target.id,
            label: target.label,
            startDate: target.startDate,
            registeredOnly: target.registeredOnly,
            employeeCodes: target.employeeCodes,
        });
        return {
            id: target.id,
            label: target.label,
            target,
            stateManager,
            apiClient,
            batchSender,
            syncEngine,
        };
    });

    const primaryPipeline = pipelines[0];
    const healthServer = new HealthServer(
        config,
        db,
        primaryPipeline.stateManager,
        primaryPipeline.syncEngine,
        primaryPipeline.apiClient,
        logger,
        pipelines
    );

    const getFlagValue = (flag: string): string | undefined => {
        const idx = args.indexOf(flag);
        if (idx !== -1 && idx + 1 < args.length) {
            return args[idx + 1];
        }
        return undefined;
    };

    const targetFilter = getFlagValue("--target");
    const selectedPipelines = targetFilter
        ? pipelines.filter((p) => p.id === targetFilter)
        : pipelines;

    if (targetFilter && selectedPipelines.length === 0) {
        logger.error(`Unknown target '${targetFilter}'. Available targets: ${pipelines.map((p) => p.id).join(", ")}`);
        process.exit(1);
    }

    const closeAllStateManagers = () => {
        for (const p of pipelines) {
            p.stateManager.close();
        }
    };

    const gracefulShutdown = async (signal: string) => {
        logger.info(`Received ${signal}. Performing graceful shutdown...`);
        for (const p of pipelines) {
            p.syncEngine.stop();
        }
        healthServer.stop();
        await db.disconnect();
        closeAllStateManagers();
        logger.info("Application shutdown complete.");
        process.exit(0);
    };

    process.on("SIGINT", () => gracefulShutdown("SIGINT"));
    process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
    process.on("uncaughtException", (err) => {
        logger.error("Uncaught exception in agent process", err);
    });
    process.on("unhandledRejection", (reason) => {
        logger.error("Unhandled promise rejection in agent process", reason);
    });

    try {
        switch (command) {
            case "status": {
                // Section 29: Diagnostic status command
                const isSqlConnected = await db.testConnection();

                console.log("\n==========================================");
                console.log("       eSSL Attendance Agent Status       ");
                console.log("==========================================");
                console.log(`SQL Server:          ${isSqlConnected.ok ? "Connected" : `Disconnected (${isSqlConnected.message})`}`);
                console.log(`Database:            ${config.sql.database}`);
                console.log(`Table:               dbo.GREYTIP`);

                for (const p of selectedPipelines) {
                    const vpsHealth = await p.apiClient.checkHealth();
                    const state = p.stateManager.getState();
                    let pendingCount = 0;

                    if (isSqlConnected.ok) {
                        const cursor = state.initialized && state.lastLogDateTime ? {
                            lastLogDateTime: state.lastLogDateTime,
                            lastEmpCode: state.lastEmpCode!,
                            lastDirection: state.lastDirection!,
                            lastDeviceName: state.lastDeviceName!,
                        } : null;
                        const allowed = await p.syncEngine.getAllowedEmployees();
                        pendingCount = await db.getPendingCount(cursor, allowed, p.target.startDate || undefined);
                    }

                    console.log("------------------------------------------");
                    console.log(`Target:              ${p.label} (${p.id})`);
                    console.log(`API URL:             ${p.target.api.url}`);
                    console.log(`Start Date:          ${p.target.startDate || "All history"}`);
                    console.log(`Service:             ${state.initialized ? "Initialized" : "Pending First Run"}`);
                    console.log(`Server Health:       ${vpsHealth.ok ? "Connected" : `Disconnected (${vpsHealth.message})`}`);
                    console.log(`Last successful sync:${state.lastSuccessfulSync ? new Date(state.lastSuccessfulSync).toLocaleString() : "Never"}`);
                    console.log(`Records synchronized:${state.totalSent.toLocaleString()}`);
                    console.log(`Pending:             ${pendingCount > 0 ? `Yes (${pendingCount.toLocaleString()} records)` : "No"}`);
                }
                console.log("==========================================\n");

                await db.disconnect();
                closeAllStateManagers();
                process.exit(0);
                break;
            }

            case "sync": {
                const isDryRun = args.includes("--dry-run");
                const isFullSync = args.includes("--full");

                for (const p of selectedPipelines) {
                    if (isDryRun) {
                        await p.syncEngine.runDryRun();
                    } else {
                        if (isFullSync) {
                            logger.warn(`[${p.label}] Initiating FULL synchronization...`);
                            p.syncEngine.resetForFullSync();
                        }
                        logger.info(`[${p.label}] Executing manual synchronization cycle...`);
                        const result = await p.syncEngine.runSyncCycle();
                        logger.info(
                            `[${p.label}] Sync finished. Processed ${result.recordsProcessed} records across ${result.batchesProcessed} batches.`
                        );
                    }
                }

                await db.disconnect();
                closeAllStateManagers();
                process.exit(0);
                break;
            }

            case "test-sql": {
                logger.info("Testing SQL Server connection...");
                const res = await db.testConnection();
                if (res.ok) {
                    logger.info(`SQL Server Connection: SUCCESS (${res.message})`);
                    const count = await db.getTotalCount();
                    logger.info(`Total records currently in dbo.GREYTIP: ${count}`);
                } else {
                    logger.error(`SQL Server Connection: FAILED - ${res.message}`);
                }
                await db.disconnect();
                closeAllStateManagers();
                process.exit(res.ok ? 0 : 1);
                break;
            }

            case "test-vps": {
                let allOk = true;
                for (const p of selectedPipelines) {
                    logger.info(`[${p.label}] Testing API connection (${p.target.api.url})...`);
                    const res = await p.apiClient.checkHealth();
                    if (res.ok) {
                        logger.info(`[${p.label}] API Connection: SUCCESS (Status: ${res.status})`);
                    } else {
                        logger.error(`[${p.label}] API Connection: FAILED - ${res.message}`);
                        allOk = false;
                    }
                }
                closeAllStateManagers();
                process.exit(allOk ? 0 : 1);
                break;
            }

            case "start":
            default: {
                logger.info(`Starting eSSL Attendance Sync Agent Service with ${pipelines.length} target(s): ${pipelines.map((p) => p.label).join(", ")}`);

                // Initial connection verification
                try {
                    await db.connect();
                } catch (err) {
                    logger.warn("Initial SQL Server connection failed. Will retry automatically during sync cycles.", err);
                }

                // Start local management & health server
                if (config.health.enabled) {
                    healthServer.start();
                }

                // Start continuous background polling for all configured targets
                for (const p of pipelines) {
                    p.syncEngine.start();
                }
                break;
            }
        }
    } catch (err: any) {
        logger.error("Fatal initialization error", err);
        process.exit(1);
    }
}

main();
