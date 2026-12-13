import type { SseEventPayload } from '../types/contracts';

export type SseListener = (payload: SseEventPayload) => void;
export type SseStatusListener = (connected: boolean) => void;

class SseEventBus {
  private source: EventSource | null = null;
  private listeners = new Set<SseListener>();
  private statusListeners = new Set<SseStatusListener>();
  private reconnectTimer: number | null = null;
  private connected = false;
  private started = false;

  start(): void {
    if (this.started || typeof window === 'undefined' || typeof EventSource === 'undefined') {
      return;
    }
    this.started = true;
    this.connect();
  }

  stop(): void {
    this.started = false;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    this.setConnected(false);
  }

  isConnected(): boolean {
    return this.connected;
  }

  subscribe(listener: SseListener): () => void {
    this.listeners.add(listener);
    if (!this.started) {
      this.start();
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeStatus(listener: SseStatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.connected);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private setConnected(next: boolean): void {
    if (this.connected === next) return;
    this.connected = next;
    for (const cb of this.statusListeners) {
      try {
        cb(next);
      } catch {
        // Ignore listener errors
      }
    }
  }

  private emit(payload: SseEventPayload): void {
    for (const cb of this.listeners) {
      try {
        cb(payload);
      } catch (err) {
        console.error('[sse] listener error:', err);
      }
    }
  }

  private connect(): void {
    if (!this.started) return;
    try {
      const es = new EventSource('/api/events');
      this.source = es;

      es.onopen = () => {
        this.setConnected(true);
      };

      const handleRawData = (raw: string) => {
        if (!raw) return;
        try {
          const parsed = JSON.parse(raw) as SseEventPayload;
          if (parsed && typeof parsed === 'object' && parsed.type) {
            this.emit(parsed);
          }
        } catch {
          // Ignore non-JSON heartbeat comments
        }
      };

      es.onmessage = (event) => {
        handleRawData(event.data);
      };

      // Also bind named SSE event types in case backend emits `event: job_progress` etc.
      for (const namedType of [
        'job_progress',
        'job_completed',
        'job_failed',
        'episode_ready',
        'meta_synced',
        'ui_pack_ready',
        'updater_progress',
      ] as const) {
        es.addEventListener(namedType, (ev) => {
          const msgEv = ev as MessageEvent<string>;
          try {
            const data = JSON.parse(msgEv.data) as Partial<SseEventPayload>;
            this.emit({
              type: data.type ?? namedType,
              ...data,
            } as SseEventPayload);
          } catch {
            // Ignore malformed frame
          }
        });
      }

      es.onerror = () => {
        this.setConnected(false);
        es.close();
        if (this.source === es) {
          this.source = null;
        }
        if (this.started && this.reconnectTimer === null) {
          this.reconnectTimer = window.setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
          }, 2500);
        }
      };
    } catch {
      this.setConnected(false);
    }
  }
}

export const sseEvents = new SseEventBus();
