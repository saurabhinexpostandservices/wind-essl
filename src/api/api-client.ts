import { AgentConfig } from "../config.js";
import { Logger } from "../logging/logger.js";

export interface AttendancePayloadRecord {
    empCode: string;
    logDateTime: string;
    direction: string;
    deviceName: string;
}

export interface AttendanceBatchPayload {
    deviceId: string;
    records: AttendancePayloadRecord[];
}

export interface AttendanceBatchResponse {
    success: boolean;
    received: number;
    inserted: number;
    duplicates: number;
    failed: number;
    details?: {
        insertedCount?: number;
        duplicateCount?: number;
        failedCount?: number;
        errors?: Array<{
            index?: number;
            empCode?: string;
            error: string;
            message?: string;
        }>;
    };
}

export class ApiError extends Error {
    public statusCode?: number;
    public isRetryable: boolean;

    constructor(message: string, statusCode?: number, isRetryable: boolean = true) {
        super(message);
        this.name = "ApiError";
        this.statusCode = statusCode;
        this.isRetryable = isRetryable;
    }
}

export class ApiClient {
    private config: AgentConfig["api"];
    private logger: Logger;
    private targetLabel: string;

    constructor(config: AgentConfig["api"], logger: Logger, targetLabel: string = "VPS") {
        this.config = config;
        this.logger = logger;
        this.targetLabel = targetLabel;
    }

    /**
     * Check VPS health endpoint
     */
    public async checkHealth(): Promise<{ ok: boolean; status?: string; message?: string }> {
        try {
            // Determine base URL from configured endpoint
            const healthUrl = this.config.url.replace(/\/attendance\/?$/, "/health");
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 10000);

            const res = await fetch(healthUrl, {
                method: "GET",
                signal: controller.signal,
                headers: {
                    Accept: "application/json",
                },
            });
            clearTimeout(timeout);

            if (res.ok) {
                const data: any = await res.json();
                return { ok: true, status: data.status || data.data?.status || "ok" };
            }
            return { ok: false, message: `HTTP ${res.status}: ${res.statusText}` };
        } catch (err: any) {
            return { ok: false, message: err?.message || String(err) };
        }
    }

    /**
     * Send a batch of attendance records to VPS with exponential backoff retry for transient errors
     */
    public async sendBatch(payload: AttendanceBatchPayload): Promise<AttendanceBatchResponse> {
        let attempt = 0;
        let delayMs = this.config.initialRetryDelayMs;

        while (true) {
            attempt++;
            try {
                this.logger.debug(
                    `Sending batch of ${payload.records.length} records to ${this.targetLabel} (Attempt ${attempt}/${this.config.maxRetries})`
                );

                const controller = new AbortController();
                const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);

                const response = await fetch(this.config.url, {
                    method: "POST",
                    signal: controller.signal,
                    headers: {
                        "Content-Type": "application/json",
                        Accept: "application/json",
                        "X-API-Key": this.config.apiKey,
                        Authorization: `Bearer ${this.config.apiKey}`,
                    },
                    body: JSON.stringify(payload),
                });

                clearTimeout(timeout);

                // Permanent non-retryable errors
                if ([400, 401, 403, 422].includes(response.status)) {
                    const errText = await response.text();
                    let parsed: any;
                    try {
                        parsed = JSON.parse(errText);
                    } catch {
                        parsed = { message: errText };
                    }

                    const errMsg = `${this.targetLabel} rejected request with HTTP ${response.status}: ${parsed.message || errText}`;
                    this.logger.error(errMsg);
                    throw new ApiError(errMsg, response.status, false);
                }

                // Transient server errors (500, 502, 503, 504, 408, 429)
                if (!response.ok) {
                    const errText = await response.text();
                    const errMsg = `${this.targetLabel} returned transient HTTP ${response.status}: ${errText}`;
                    this.logger.warn(errMsg);
                    throw new ApiError(errMsg, response.status, true);
                }

                const raw: any = await response.json();
                const details = raw.details ?? raw.data;
                const result: AttendanceBatchResponse = {
                    success: Boolean(raw.success),
                    received: raw.received ?? details?.totalReceived ?? payload.records.length,
                    inserted: raw.inserted ?? details?.insertedCount ?? 0,
                    duplicates: raw.duplicates ?? details?.duplicateCount ?? 0,
                    failed: raw.failed ?? details?.failedCount ?? 0,
                    details,
                };
                return result;
            } catch (err: any) {
                const isRetryable = err instanceof ApiError ? err.isRetryable : true;

                if (!isRetryable || attempt >= this.config.maxRetries) {
                    this.logger.error(`${this.targetLabel} communication failed definitively after ${attempt} attempts`, err);
                    throw err;
                }

                this.logger.warn(
                    `Transient ${this.targetLabel} failure: ${err?.message || err}. Retrying in ${delayMs / 1000}s... (Attempt ${attempt}/${this.config.maxRetries})`
                );

                await new Promise((resolve) => setTimeout(resolve, delayMs));

                // Exponential backoff with jitter and cap
                delayMs = Math.min(delayMs * 2, this.config.maxRetryDelayMs);
            }
        }
    }

    /**
     * Fetch list of active employee codes registered in Leave Management System (VPS)
     */
    public async getActiveEmployees(): Promise<string[]> {
        try {
            const endpointUrl = this.config.url.replace(/\/attendance\/?$/, "/active-employees");
            const controller = new AbortController();
            const timeout = setTimeout(() => controller.abort(), 15000);

            const res = await fetch(endpointUrl, {
                method: "GET",
                signal: controller.signal,
                headers: {
                    "X-API-Key": this.config.apiKey,
                    Authorization: `Bearer ${this.config.apiKey}`,
                    Accept: "application/json",
                },
            });
            clearTimeout(timeout);

            if (res.ok) {
                const json: any = await res.json();
                const codes = json?.data?.employeeCodes || json?.employeeCodes || [];
                const list = (Array.isArray(codes) ? codes : [])
                    .map((c: any) => String(c).trim().toUpperCase())
                    .filter(Boolean);
                this.logger.info(`Fetched ${list.length} active registered employee codes from ${this.targetLabel}.`);
                return list;
            }
            this.logger.warn(`Failed to fetch active employees from ${this.targetLabel}: HTTP ${res.status}`);
            return [];
        } catch (err: any) {
            this.logger.warn(`Could not reach ${this.targetLabel} active-employees endpoint: ${err?.message || err}`);
            return [];
        }
    }
}
