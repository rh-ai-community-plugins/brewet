import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

/**
 * Keeps the focus on the page after a click on a "Retry" button that goes away: on the button if
 * it comes back, or else on the fallback.
 */
export function useRetryFocus(
  retry: () => Promise<void>,
  fallbackRef: RefObject<HTMLElement>,
): { retryButtonRef: RefObject<HTMLButtonElement>; handleRetry: () => void } {
  const retryButtonRef = useRef<HTMLButtonElement>(null);
  const [finishedRetries, setFinishedRetries] = useState(0);

  useEffect(() => {
    const { activeElement, body } = document;
    if (finishedRetries === 0 || (activeElement && activeElement !== body)) return;
    (retryButtonRef.current ?? fallbackRef.current)?.focus();
  }, [finishedRetries, fallbackRef]);

  const handleRetry = useCallback(() => {
    void retry().then(() => setFinishedRetries((count) => count + 1));
  }, [retry]);

  return { retryButtonRef, handleRetry };
}
