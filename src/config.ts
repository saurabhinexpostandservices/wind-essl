import path from "node:path";
import dotenv from "dotenv";

// Load environment variables from .env file
dotenv.config();

export interface SyncTargetConfig {
    id: string;
    label: string;
    api: AgentConfig["api"];
    startDate?: string;
    registeredOnly: boolean;
    employeeCodes: string[];
}

export interface AgentConfig {
    sql: {
        server: string;
        database: string;
        user?: string;
        password?: string;
        encrypt: boolean;
        trustServerCertificate: boolean;
        connectionTimeout: number;
        requestTimeout: number;
        pool: {
            max: number;
            min: number;
            idleTimeoutMillis: number;
        };
    };
    api: {
        url: string;
        apiKey: string;
        deviceId: string;
        timeoutMs: number;
        maxRetries: number;
        initialRetryDelayMs: number;
        maxRetryDelayMs: number;
    };
    sync: {
        intervalMs: number;
        batchSize: number;
        timezone: string;
        startDate?: string;
        registeredOnly: boolean;
        employeeCodes: string[];
        dataPath: string;
        stateFile: string;
        dbFile: string;
    };
    targets?: SyncTargetConfig[];
    health: {
        host: string;
        port: number;
        enabled: boolean;
    };
    logging: {
        level: "debug" | "info" | "warn" | "error";
        dir: string;
        maxFiles: number;
    };
}

function parseEmployeeCodes(raw?: string): string[] {
    return (raw || "")
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
}

export function loadConfig(): AgentConfig {
    const isProd = process.env.NODE_ENV === "production";
    const apiUrl = process.env.API_URL || "http://127.0.0.1:8000/api/integrations/essl/attendance";

    // Enforce HTTPS in production
    if (isProd && !apiUrl.startsWith("https://")) {
        throw new Error(
            `Security violation: Non-HTTPS API URL is prohibited in production: ${apiUrl}`
        );
    }

    const hrmsApiUrl = (process.env.HRMS_API_URL || "").trim();
    if (hrmsApiUrl && isProd && !hrmsApiUrl.startsWith("https://")) {
        throw new Error(
            `Security violation: Non-HTTPS HRMS API URL is prohibited in production: ${hrmsApiUrl}`
        );
    }

    const dataDir = path.resolve(process.env.DATA_DIR || "./data");
    const logsDir = path.resolve(process.env.LOG_DIR || "./logs");

    const primaryApi: AgentConfig["api"] = {
        url: apiUrl,
        apiKey: process.env.API_KEY || "",
        deviceId: process.env.DEVICE_ID || "office-essl",
        timeoutMs: parseInt(process.env.API_TIMEOUT_MS || "20000", 10),
        maxRetries: parseInt(process.env.API_MAX_RETRIES || "5", 10),
        initialRetryDelayMs: parseInt(process.env.API_RETRY_DELAY_MS || "5000", 10),
        maxRetryDelayMs: parseInt(process.env.API_MAX_RETRY_DELAY_MS || "120000", 10),
    };

    const primarySync: AgentConfig["sync"] = {
        intervalMs: parseInt(process.env.SYNC_INTERVAL || "30000", 10),
        batchSize: parseInt(process.env.BATCH_SIZE || "1000", 10),
        timezone: process.env.TIMEZONE || "Asia/Kolkata",
        startDate: process.env.SYNC_START_DATE || "",
        registeredOnly: process.env.SYNC_REGISTERED_ONLY !== "false",
        employeeCodes: parseEmployeeCodes(process.env.SYNC_EMPLOYEE_CODES),
        dataPath: dataDir,
        stateFile: path.join(dataDir, "sync-state.json"),
        dbFile: path.join(dataDir, "sync-state.db"),
    };

    const targets: SyncTargetConfig[] = [
        {
            id: "primary",
            label: "ESS Access Manager",
            api: primaryApi,
            startDate: primarySync.startDate,
            registeredOnly: primarySync.registeredOnly,
            employeeCodes: primarySync.employeeCodes,
        },
    ];

    if (hrmsApiUrl) {
        targets.push({
            id: "hrms",
            label: "HRMS",
            api: {
                url: hrmsApiUrl,
                apiKey: process.env.HRMS_API_KEY || primaryApi.apiKey,
                deviceId: process.env.HRMS_DEVICE_ID || primaryApi.deviceId,
                timeoutMs: parseInt(process.env.HRMS_API_TIMEOUT_MS || String(primaryApi.timeoutMs), 10),
                maxRetries: parseInt(process.env.HRMS_API_MAX_RETRIES || String(primaryApi.maxRetries), 10),
                initialRetryDelayMs: parseInt(
                    process.env.HRMS_API_RETRY_DELAY_MS || String(primaryApi.initialRetryDelayMs),
                    10
                ),
                maxRetryDelayMs: parseInt(
                    process.env.HRMS_API_MAX_RETRY_DELAY_MS || String(primaryApi.maxRetryDelayMs),
                    10
                ),
            },
            startDate: process.env.HRMS_SYNC_START_DATE ?? "2026-01-01",
            registeredOnly: process.env.HRMS_SYNC_REGISTERED_ONLY !== "false",
            employeeCodes: parseEmployeeCodes(process.env.HRMS_SYNC_EMPLOYEE_CODES),
        });
    }

    return {
        sql: {
            server: process.env.SQL_SERVER || "localhost\\SQLEXPRESS",
            database: process.env.SQL_DATABASE || "etimetracklitenew",
            user: process.env.SQL_USER || "sa",
            password: process.env.SQL_PASSWORD || "",
            encrypt: process.env.SQL_ENCRYPT === "true",
            trustServerCertificate: process.env.SQL_TRUST_SERVER_CERTIFICATE !== "false",
            connectionTimeout: parseInt(process.env.SQL_CONNECTION_TIMEOUT || "15000", 10),
            requestTimeout: parseInt(process.env.SQL_REQUEST_TIMEOUT || "30000", 10),
            pool: {
                max: 10,
                min: 1,
                idleTimeoutMillis: 30000,
            },
        },
        api: primaryApi,
        sync: primarySync,
        targets,
        health: {
            host: process.env.HEALTH_HOST || "127.0.0.1",
            port: parseInt(process.env.HEALTH_PORT || "8765", 10),
            enabled: process.env.HEALTH_ENABLED !== "false",
        },
        logging: {
            level: (process.env.LOG_LEVEL as "debug" | "info" | "warn" | "error") || "info",
            dir: logsDir,
            maxFiles: parseInt(process.env.LOG_MAX_FILES || "14", 10),
        },
    };
}
