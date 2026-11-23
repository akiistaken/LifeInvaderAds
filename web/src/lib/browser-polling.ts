/** Poll only while the app has focus, with an optional sparse background check. */
export function startBrowserPolling(
    poll: (signal: AbortSignal) => Promise<void>,
    intervalMs: number,
    inactiveIntervalMs = 0,
) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | null = null;
    let stopped = false;
    let resumePending = false;
    const isActive = () => document.visibilityState === 'visible' && document.hasFocus();
    let wasActive = isActive();

    const schedule = () => {
        clearTimeout(timer);
        if (stopped || !navigator.onLine) return;
        const delay = isActive() ? intervalMs : inactiveIntervalMs;
        if (delay > 0) timer = setTimeout(run, delay);
    };

    async function run() {
        clearTimeout(timer);
        if (stopped || controller || !navigator.onLine || (!isActive() && !inactiveIntervalMs)) return;
        controller = new AbortController();
        try {
            await poll(controller.signal);
        } catch {
            // Callers handle errors; cancellation must not restart a stopped poller.
        } finally {
            controller = null;
            if (resumePending && !stopped && isActive() && navigator.onLine) {
                resumePending = false;
                void run();
            } else {
                resumePending = false;
                schedule();
            }
        }
    }

    const update = () => {
        const active = isActive();
        const resumed = active && !wasActive;
        wasActive = active;
        clearTimeout(timer);
        if (!active || !navigator.onLine) {
            controller?.abort();
            resumePending = false;
            if (!controller) schedule();
        } else if (resumed || !controller) {
            if (controller) resumePending = true;
            else void run();
        }
    };

    document.addEventListener('visibilitychange', update);
    for (const event of ['focus', 'blur', 'online', 'offline']) window.addEventListener(event, update);
    if (wasActive) void run();
    else schedule();

    return () => {
        stopped = true;
        clearTimeout(timer);
        controller?.abort();
        document.removeEventListener('visibilitychange', update);
        for (const event of ['focus', 'blur', 'online', 'offline']) window.removeEventListener(event, update);
    };
}

/** Keep React state unchanged when a poll returns the same flat records. */
export function retainUnchangedRecords<T extends object>(previous: T[], next: T[]): T[] {
    return previous.length === next.length && previous.every((record, index) => {
        const keys = Object.keys(record) as (keyof T)[];
        return keys.length === Object.keys(next[index]).length &&
            keys.every(key => Object.is(record[key], next[index][key]));
    }) ? previous : next;
}
