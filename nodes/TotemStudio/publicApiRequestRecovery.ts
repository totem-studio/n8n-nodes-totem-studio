import { sleep, type IExecuteFunctions, type ILoadOptionsFunctions, type IPollFunctions } from 'n8n-workflow';
import { getHttpStatusCode, getRecordValue, isRecord } from './publicApiUtils';

type Context = IExecuteFunctions | ILoadOptionsFunctions | IPollFunctions;

/** Only a fully identified gateway response to an authenticated, fixed-origin first-reply request. */
export function deferredFirstReplySeconds(response: unknown): number | undefined {
	if (!isRecord(response) || response.statusCode !== 503 || !isRecord(response.headers) || !isRecord(response.body)) return;
	const { headers, body } = response;
	if (headers['totem-operation-admission'] !== 'deferred' || typeof headers['content-type'] !== 'string'
		|| headers['content-type'].split(';')[0]?.trim() !== 'application/problem+json'
		|| body.code !== 'service_unavailable' || body.status !== 503
		|| typeof body.request_id !== 'string' || !/^req_[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u.test(body.request_id)
		|| body.request_id !== headers['totem-request-id']) return;
	const seconds = headers['retry-after'];
	return typeof seconds === 'string' && /^(?:[1-9]|[1-6]\d|7[0-5])$/u.test(seconds) ? Number(seconds) : undefined;
}

export function transientCrmReadFailure(error: unknown): boolean {
	const status = getHttpStatusCode(error);
	if (status !== undefined) return [502, 503, 504].includes(status);
	const transient = ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED'];
	return [getRecordValue(error, 'code'), getRecordValue(error, 'cause', 'code'), getRecordValue(error, 'httpCode')].some(
		code => typeof code === 'string' && transient.includes(code),
	);
}

/** The workflow engine owns both the clock origin and cancellation. Fail closed if its deadline is unknown. */
export async function canRetryWithinExecution(context: Context, delayMs: number, requestBudgetMs: number): Promise<boolean> {
	if (!('getExecutionCancelSignal' in context)) return false;
	const signal = context.getExecutionCancelSignal();
	const started = context.getExecutionContext?.()?.establishedAt;
	const timeout = context.getWorkflowSettings?.().executionTimeout;
	if (!signal || signal.aborted || typeof started !== 'number' || !Number.isSafeInteger(started) || started > Date.now()
		|| typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout <= 0) return false;
	const deadline = started + timeout * 1_000;
	if (Date.now() + delayMs + requestBudgetMs >= deadline) return false;
	if (delayMs > 0) {
		try { await sleep(delayMs, signal); } catch { return false; }
	}
	return !signal.aborted && Date.now() + requestBudgetMs < deadline;
}
