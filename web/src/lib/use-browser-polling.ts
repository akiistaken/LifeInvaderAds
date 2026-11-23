import { useEffect, useEffectEvent } from 'react';
import { startBrowserPolling } from './browser-polling';

export function useBrowserPolling(
    poll: (signal: AbortSignal) => Promise<void>,
    enabled: boolean,
    intervalMs: number,
    inactiveIntervalMs = 0,
    restartKey: string | null = null,
) {
    const onPoll = useEffectEvent(poll);
    useEffect(() => {
        if (enabled) return startBrowserPolling(onPoll, intervalMs, inactiveIntervalMs);
    }, [enabled, intervalMs, inactiveIntervalMs, restartKey]);
}
