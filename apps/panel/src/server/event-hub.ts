type Stop = () => Promise<void>;
export type StartListening = (onPayload: (payload: string) => void, onError: (error: Error) => void) => Promise<Stop>;

export interface CallEventSignal {
  callId: string;
  eventId: string;
}

interface Subscriber {
  organizationId: string;
  onEvent(event: CallEventSignal): void;
  onClose(): void;
}

/**
 * Share UMA `call_events` listener across this process's SSE clients. A listener holds a pool connection, so
 * one per tab would exhaust the pool.
 *
 * Open the listener for the first client and close it after the last client leaves. If the connection drops,
 * close all clients so the browser reconnects and the next subscription reopens the listener.
 */
export function createEventHub(start: StartListening) {
  const subscribers = new Set<Subscriber>();
  let listening: Promise<Stop> | undefined;

  const dispatch = (payload: string): void => {
    // Formato do gatilho do banco: `organization_id:call_id:event_id`.
    const [organizationId, callId, eventId] = payload.split(":");
    if (!organizationId || !callId || !eventId) return;
    for (const subscriber of subscribers) {
      if (subscriber.organizationId === organizationId) subscriber.onEvent({ callId, eventId });
    }
  };

  const drop = (): void => {
    listening = undefined;
    const current = [...subscribers];
    subscribers.clear();
    for (const subscriber of current) subscriber.onClose();
  };

  return {
    async subscribe(subscriber: Subscriber): Promise<() => Promise<void>> {
      subscribers.add(subscriber);
      listening ??= start(dispatch, drop);
      try {
        await listening;
      } catch (error) {
        subscribers.delete(subscriber);
        listening = undefined;
        throw error;
      }
      return async () => {
        if (!subscribers.delete(subscriber) || subscribers.size > 0 || !listening) return;
        const stop = listening;
        listening = undefined;
        await (await stop)();
      };
    },
    size: (): number => subscribers.size,
  };
}

export type EventHub = ReturnType<typeof createEventHub>;
