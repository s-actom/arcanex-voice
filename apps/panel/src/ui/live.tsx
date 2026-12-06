"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

export interface LiveSignal {
  callId: string;
  eventId: string;
}
type Listener = (signal: LiveSignal) => void;

const LiveContext = createContext<Set<Listener> | null>(null);

/** Share one SSE connection per tab across interface sections that use events. */
export function LiveProvider({ children }: { children: ReactNode }) {
  const [listeners] = useState(() => new Set<Listener>());
  useEffect(() => {
    const source = new EventSource("/api/v1/events/stream");
    source.onmessage = (message) => {
      const signal = JSON.parse(String(message.data)) as LiveSignal;
      for (const listener of listeners) listener(signal);
    };
    return () => source.close();
  }, [listeners]);
  return <LiveContext.Provider value={listeners}>{children}</LiveContext.Provider>;
}

/** Call `onSignal` for each organization call event. */
export function useLive(onSignal: Listener): void {
  const listeners = useContext(LiveContext);
  const latest = useRef(onSignal);
  useEffect(() => {
    latest.current = onSignal;
  });
  useEffect(() => {
    if (!listeners) return;
    const listener: Listener = (signal) => latest.current(signal);
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, [listeners]);
}

/** Panel clock for countdowns and the duration of a call in progress. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
