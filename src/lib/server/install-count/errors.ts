/** Errors thrown by the install count option changes, shared with the API route. */
export type InstallCountOptionErrorCode = 'count_not_enabled';

export class InstallCountOptionError extends Error {
	constructor(
		public readonly code: InstallCountOptionErrorCode,
		message: string
	) {
		super(message);
		this.name = 'InstallCountOptionError';
	}
}

export function installCountOptionErrorStatus(_code: InstallCountOptionErrorCode): number {
	return 409;
}
