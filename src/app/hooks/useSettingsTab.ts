import { useState, useEffect, useRef, useCallback } from 'react';

interface AlertState {
  variant: 'success' | 'danger';
  title: string;
  message?: string;
}

interface UseSettingsTabResult<T> {
  data: T;
  setData: React.Dispatch<React.SetStateAction<T>>;
  loading: boolean;
  /** Set if the settings could not be read. `data` must not be shown or saved then. */
  loadError: AlertState | null;
  reload: () => void;
  alert: AlertState | null;
  setAlert: React.Dispatch<React.SetStateAction<AlertState | null>>;
  mountedRef: React.MutableRefObject<boolean>;
}

export function useSettingsTab<T>(
  loadFn: (namespace: string, signal: AbortSignal) => Promise<T>,
  namespace: string,
  initialValue: T,
  errorTitle: string,
): UseSettingsTabResult<T> {
  const [data, setData] = useState<T>(initialValue);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<AlertState | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [alert, setAlert] = useState<AlertState | null>(null);
  const mountedRef = useRef(true);
  const loadFnRef = useRef(loadFn);
  const errorTitleRef = useRef(errorTitle);
  loadFnRef.current = loadFn;
  errorTitleRef.current = errorTitle;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      setLoading(true);
      setAlert(null);
      setLoadError(null);
      try {
        const result = await loadFnRef.current(namespace, controller.signal);
        if (!mountedRef.current || controller.signal.aborted) return;
        setData(result);
      } catch (err) {
        if (!mountedRef.current || controller.signal.aborted) return;
        setLoadError({ variant: 'danger', title: errorTitleRef.current, message: (err as Error).message });
      } finally {
        if (mountedRef.current && !controller.signal.aborted) setLoading(false);
      }
    };
    load();
    return () => { controller.abort(); };
  }, [namespace, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  return { data, setData, loading, loadError, reload, alert, setAlert, mountedRef };
}

export type { AlertState };
