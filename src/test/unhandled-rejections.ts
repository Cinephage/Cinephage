/**
 * Runs `action` and returns the rejections nobody handled meanwhile. The crash
 * guard ends the server on any of them.
 */
export async function unhandledRejectionsDuring(action: () => unknown): Promise<unknown[]> {
	const reasons: unknown[] = [];
	const onRejection = (reason: unknown) => reasons.push(reason);
	process.on('unhandledRejection', onRejection);
	try {
		await action();
		// Node reports them once the microtasks are done.
		await new Promise((resolve) => setTimeout(resolve, 10));
	} finally {
		process.off('unhandledRejection', onRejection);
	}
	return reasons;
}
