/** What an API error response can carry besides its general message. */
export interface ApiErrorBody {
	error?: string;
	message?: string;
	details?: unknown;
	context?: { details?: unknown };
}

const MAX_LENGTH = 400;

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** `{ field: ['reason', …] }`, the first reason of each. */
function fieldReasons(fields: unknown): string[] {
	if (!isRecord(fields)) return [];
	return Object.entries(fields).flatMap(([field, reasons]) =>
		Array.isArray(reasons) && isText(reasons[0]) ? [`${field}: ${reasons[0]}`] : []
	);
}

/** Zod issues: `[{ path: ['limits', 0], message }]`. */
function issueReasons(issues: unknown[]): string[] {
	return issues.flatMap((issue) => {
		if (!isRecord(issue) || !isText(issue.message)) return [];
		const path = Array.isArray(issue.path) ? issue.path.join('.') : issue.path;
		return [isText(path) ? `${path}: ${issue.message}` : issue.message];
	});
}

/**
 * The routes answer an invalid request with a general message ("Validation
 * failed", "Invalid request") and the real reason next to it, either flattened
 * by Zod, as Zod issues or as plain text, sometimes inside `context`.
 */
export function apiErrorMessage(body: ApiErrorBody): string | null {
	const general = [body.error, body.message].find(isText) ?? null;
	const details = body.context?.details ?? body.details;

	let reasons: string[] = [];
	if (Array.isArray(details)) {
		reasons = issueReasons(details);
	} else if (isRecord(details)) {
		reasons =
			'fieldErrors' in details || 'formErrors' in details
				? [
						...fieldReasons(details.fieldErrors),
						...(Array.isArray(details.formErrors) ? details.formErrors.filter(isText) : [])
					]
				: fieldReasons(details);
	} else if (isText(details)) {
		reasons = [general && !details.includes(general) ? `${general}: ${details}` : details];
	}

	const message = reasons.length > 0 ? reasons.join('; ') : general;
	return message && message.length > MAX_LENGTH ? `${message.slice(0, MAX_LENGTH)}…` : message;
}
