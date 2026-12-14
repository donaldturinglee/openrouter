import * as crypto from 'node:crypto';
import {Redis} from 'iovalkey';

import type {ActiveConnectionsTracker} from '../../framework/web/middleware.js';

/**
 * Cluster-wide WebSocket connection registry and Valkey pub/sub eviction manager
 * (`ROADMAP.md:289`, `new-api/pkg/wsmanager/`).
 *
 * Scopes pub/sub messages by logical Valkey database index:
 *   `openrouter:wsmanager:channel-close:db:<db>`
 * and deduplicates broadcasts via each node's `originId`.
 */

export interface ChannelCloseBroadcastPayload {
  readonly originId: string;
  readonly channelId: number;
  readonly reason: string;
  readonly timestampMs: number;
}

/** Transport-agnostic pub/sub adapter for cluster-wide `wsmanager` channel eviction. */
export interface WsChannelPubSubBus {
  subscribe(
    topic: string,
    handler: (rawMessage: string) => void,
  ): Promise<void>;
  publish(topic: string, rawMessage: string): Promise<void>;
  close(): Promise<void>;
}

/** Extracts the logical Valkey/Redis database index from a connection URL (defaults to `0`). */
export function extractValkeyLogicalDb(valkeyUrl: string): number {
  const trimmed = valkeyUrl.trim();
  if (!trimmed) {
    return 0;
  }
  try {
    const parsed = new URL(trimmed);
    const pathPart = parsed.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
    if (pathPart !== '' && /^\d+$/.test(pathPart)) {
      return Number(pathPart);
    }
    const dbParam = parsed.searchParams.get('db');
    if (dbParam !== null && /^\d+$/.test(dbParam)) {
      return Number(dbParam);
    }
  } catch {
    // Fall back to DB 0 on non-URL strings
  }
  return 0;
}

/** Builds the canonical logical-DB-scoped Valkey pub/sub channel name (`ROADMAP.md:289`). */
export function buildWsManagerChannelCloseTopic(logicalDb: number): string {
  const safeDb = Number.isInteger(logicalDb) && logicalDb >= 0 ? logicalDb : 0;
  return `openrouter:wsmanager:channel-close:db:${safeDb}`;
}

/** Production `iovalkey` pub/sub adapter using dedicated publisher and subscriber connections. */
export class ValkeyWsChannelPubSubBus implements WsChannelPubSubBus {
  private readonly pub: Redis;
  private readonly sub: Redis;
  private readonly handlers = new Map<
    string,
    Set<(rawMessage: string) => void>
  >();
  private closed = false;

  constructor(valkeyUrl: string) {
    this.pub = new Redis(valkeyUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
    });
    this.sub = new Redis(valkeyUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: null,
    });
    this.pub.on('error', () => undefined);
    this.sub.on('error', () => undefined);
    this.sub.on('message', (channel: string, message: string) => {
      const listeners = this.handlers.get(channel);
      if (!listeners) {
        return;
      }
      for (const listener of listeners) {
        listener(message);
      }
    });
  }

  async connect(): Promise<void> {
    await Promise.all([this.pub.connect(), this.sub.connect()]);
  }

  async subscribe(
    topic: string,
    handler: (rawMessage: string) => void,
  ): Promise<void> {
    let set = this.handlers.get(topic);
    const isFirst = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.handlers.set(topic, set);
    }
    set.add(handler);
    if (isFirst) {
      await this.sub.subscribe(topic);
    }
  }

  async publish(topic: string, rawMessage: string): Promise<void> {
    if (this.closed) {
      return;
    }
    await this.pub.publish(topic, rawMessage);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.handlers.clear();
    await Promise.allSettled([this.sub.quit(), this.pub.quit()]);
  }
}

/**
 * In-memory multi-node pub/sub hub used when testing multiple `createApp` instances
 * in one process (simulating Valkey pub/sub across nodes).
 */
export class InMemoryWsChannelPubSubHub {
  private readonly topicSubscribers = new Map<
    string,
    Set<(rawMessage: string) => void>
  >();

  createNodeBus(): WsChannelPubSubBus {
    const owned = new Map<string, Set<(rawMessage: string) => void>>();
    let closed = false;

    return {
      subscribe: async (topic, handler) => {
        if (closed) {
          return;
        }
        let globalSet = this.topicSubscribers.get(topic);
        if (!globalSet) {
          globalSet = new Set();
          this.topicSubscribers.set(topic, globalSet);
        }
        globalSet.add(handler);

        let localSet = owned.get(topic);
        if (!localSet) {
          localSet = new Set();
          owned.set(topic, localSet);
        }
        localSet.add(handler);
      },
      publish: async (topic, rawMessage) => {
        if (closed) {
          return;
        }
        const listeners = this.topicSubscribers.get(topic);
        if (!listeners) {
          return;
        }
        for (const listener of [...listeners]) {
          queueMicrotask(() => listener(rawMessage));
        }
      },
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        for (const [topic, handlers] of owned.entries()) {
          const globalSet = this.topicSubscribers.get(topic);
          if (!globalSet) {
            continue;
          }
          for (const h of handlers) {
            globalSet.delete(h);
          }
        }
        owned.clear();
      },
    };
  }
}

export interface ManagedWsSession {
  readonly id: string;
  readonly kind: 'realtime' | 'responses';
  readonly userId: number;
  channelId: number;
  close(code: number, reason: string): void;
}

export interface WsManagerOptions {
  readonly originId?: string;
  readonly logicalDb?: number;
  readonly pubSubBus?: WsChannelPubSubBus;
  readonly statsTracker?: ActiveConnectionsTracker;
  readonly onLog?: (line: string) => void;
}

/**
 * Tracks active Realtime and Responses WebSocket sessions on this node,
 * updates `active_connections` metrics, drains connections on graceful shutdown,
 * and evicts active connections cluster-wide whenever a channel is disabled, auto-banned, or deleted.
 */
export class WsManager {
  readonly originId: string;
  readonly topic: string;
  private readonly sessions = new Map<string, ManagedWsSession>();
  private readonly pubSubBus?: WsChannelPubSubBus;
  private readonly statsTracker?: ActiveConnectionsTracker;
  private readonly onLog?: (line: string) => void;
  private subscribed = false;
  private disposed = false;

  constructor(options: WsManagerOptions = {}) {
    this.originId = options.originId || crypto.randomUUID();
    this.topic = buildWsManagerChannelCloseTopic(options.logicalDb ?? 0);
    this.pubSubBus = options.pubSubBus;
    this.statsTracker = options.statsTracker;
    this.onLog = options.onLog;
  }

  /** Starts listening on `openrouter:wsmanager:channel-close:db:<db>` if a pub/sub bus is configured. */
  async start(): Promise<void> {
    if (this.subscribed || !this.pubSubBus || this.disposed) {
      return;
    }
    this.subscribed = true;
    await this.pubSubBus.subscribe(this.topic, (rawMessage) => {
      this.handlePubSubMessage(rawMessage);
    });
  }

  private handlePubSubMessage(rawMessage: string): void {
    try {
      const parsed = JSON.parse(
        rawMessage,
      ) as Partial<ChannelCloseBroadcastPayload>;
      if (
        !parsed ||
        typeof parsed.channelId !== 'number' ||
        parsed.channelId <= 0
      ) {
        return;
      }
      // Deduplicate self-published broadcasts by `originId` (`ROADMAP.md:289`)
      if (parsed.originId === this.originId) {
        return;
      }
      this.evictChannelLocal(
        parsed.channelId,
        typeof parsed.reason === 'string' && parsed.reason !== ''
          ? parsed.reason
          : 'channel disabled',
      );
    } catch (err) {
      this.onLog?.(
        `[WSMANAGER_ERR] malformed channel-close message: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Registers an open WebSocket session and returns an idempotent unregister cleanup function.
   */
  register(session: ManagedWsSession): () => void {
    this.sessions.set(session.id, session);
    this.statsTracker?.increment();

    let unregistered = false;
    return () => {
      if (unregistered) {
        return;
      }
      unregistered = true;
      if (this.sessions.delete(session.id)) {
        this.statsTracker?.decrement();
      }
    };
  }

  /** Updates the bound `channelId` of an already-registered session (e.g. first turn of Responses WS). */
  bindChannel(sessionId: string, channelId: number): void {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.channelId = channelId;
    }
  }

  /** Returns the current number of active WebSocket sessions on this node. */
  activeCount(): number {
    return this.sessions.size;
  }

  /** Evicts all local WebSocket connections currently bound to `channelId`. */
  evictChannelLocal(channelId: number, reason = 'channel closed'): number {
    if (channelId <= 0) {
      return 0;
    }
    let closedCount = 0;
    const safeReason = reason.slice(0, 120);
    for (const session of [...this.sessions.values()]) {
      if (session.channelId === channelId) {
        closedCount += 1;
        try {
          session.close(1008, safeReason);
        } catch {
          // Socket already closing
        }
      }
    }
    return closedCount;
  }

  /**
   * Evicts local WebSocket connections for `channelId` immediately AND broadcasts
   * eviction across all cluster nodes subscribed to `openrouter:wsmanager:channel-close:db:<db>`.
   */
  async notifyChannelClosed(
    channelId: number,
    reason = 'channel disabled',
  ): Promise<void> {
    if (channelId <= 0) {
      return;
    }
    this.evictChannelLocal(channelId, reason);
    if (!this.pubSubBus || this.disposed) {
      return;
    }
    const payload: ChannelCloseBroadcastPayload = {
      originId: this.originId,
      channelId,
      reason,
      timestampMs: Date.now(),
    };
    try {
      await this.pubSubBus.publish(this.topic, JSON.stringify(payload));
    } catch (err) {
      this.onLog?.(
        `[WSMANAGER_ERR] failed to publish channel-close for channel #${channelId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Drains all active WebSocket connections and closes the pub/sub bus (`ROADMAP.md:72`). */
  async drainAndClose(reason = 'server shutting down'): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    const safeReason = reason.slice(0, 120);
    for (const session of [...this.sessions.values()]) {
      try {
        session.close(1001, safeReason);
      } catch {
        // Ignore already-closed socket
      }
    }
    this.sessions.clear();
    if (this.pubSubBus) {
      await this.pubSubBus.close();
    }
  }
}
