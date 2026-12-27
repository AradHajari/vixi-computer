// Wire protocol between the `vixi-computer serve` daemon and its clients (`vixi-computer mcp`, UIs).
// Transport: newline-delimited JSON over a 0600 Unix socket (or named pipe on Windows).

import type { FloatState } from "./float.ts";
import type { Seen } from "./preview/session.ts";

export type ApprovalMode = "auto" | "ask";
export type ConsentScope = "once" | "session" | "always" | "deny";
export type PermissionName = "driver" | "accessibility" | "screen_recording" | "display";

export interface CallerContext {
  /** Stable id of the agent thread/session; leases, cursors and consent key on it. */
  readonly threadId: string;
  /** Skip routine per-app approval prompts (sensitive actions still ask). */
  readonly autoApprove?: boolean;
}

export interface ComputerApp {
  readonly appId: string;
  readonly name: string;
  readonly pid?: number;
  readonly windows: ReadonlyArray<{ readonly windowId: number; readonly title: string }>;
}

export interface HealthReport {
  readonly platform: "darwin" | "linux" | "win32";
  readonly driverVersion?: string;
  /** A usable desktop on which only some windows are accessible. */
  readonly limitation?: string;
  readonly ok: boolean;
  readonly missing: ReadonlyArray<PermissionName>;
  readonly actions?: ReadonlyArray<SetupAction>;
}

export interface SetupAction {
  readonly permission: PermissionName;
  readonly label: string;
  /** OS deep link (x-apple.systempreferences:..., ms-settings:...) or command. */
  readonly url?: string;
}

export type ErrorCode =
  | "invalid"
  | "no_visible_change"
  | "lease_busy"
  | "user_active"
  | "stale_observation"
  | "stopped"
  /** The user pressed Stop, or Take over, on the window. */
  | "user_stopped"
  | "user_took_over"
  | "mac_locked"
  | "desktop_locked"
  | "driver_error";

/** What an agent sees of windows. */
export interface Read {
  /** Wrapped as untrusted: `<screen_text untrusted="true">…`. */
  readonly screen_text?: string;
  readonly screenshots?: ReadonlyArray<{ readonly mime: string; readonly data: string }>;
}

/** Every tool returns one of these. Agents branch on `status`. */
export type ToolOutcome<T = unknown> =
  | { readonly status: "ok"; readonly result: T }
  | {
      readonly status: "setup_required";
      readonly message?: string;
      readonly device: string;
      readonly missing: ReadonlyArray<PermissionName>;
      readonly actions: ReadonlyArray<SetupAction>;
      readonly completedCount?: number;
      readonly failedIndex?: number;
    }
  | {
      readonly status: "consent_required";
      readonly message?: string;
      readonly requestId: string;
      readonly device: string;
      readonly appId: string;
      readonly appName?: string;
      readonly windowId?: number;
      readonly operation?: string;
      readonly reason: ConsentReason;
      /** True when earlier steps in a batch already executed, so clients must not auto-replay from step 0. */
      readonly noRetry?: boolean;
      readonly completedCount?: number;
      readonly failedIndex?: number;
    }
  | {
      readonly status: "not_found";
      readonly message: string;
      readonly completedCount?: number;
      readonly failedIndex?: number;
    }
  | {
      readonly status: "blocked";
      readonly message: string;
      readonly completedCount?: number;
      readonly failedIndex?: number;
    }
  | {
      readonly status: "handoff";
      readonly message: string;
      readonly seen?: Read;
      readonly completedCount?: number;
      readonly failedIndex?: number;
      readonly unverified?: ReadonlyArray<number>;
    }
  | {
      readonly status: "error";
      readonly code: ErrorCode;
      readonly message: string;
      /** The windows as the steps left them. */
      readonly seen?: Read;
      readonly completedCount?: number;
      readonly failedIndex?: number;
      readonly unverified?: ReadonlyArray<number>;
    };

/** Ends a call from wherever it is, with this for an answer. */
export class Refused extends Error {
  readonly outcome: ToolOutcome;
  constructor(outcome: ToolOutcome) {
    super(outcome.status);
    this.outcome = outcome;
  }

  /** In words, for a call that has done its work and cannot end with a question to the user any more. */
  get reason(): string {
    const { outcome } = this;
    const said = "message" in outcome ? outcome.message : undefined;
    return said ?? "the user has to allow it first, call computer_observe for that";
  }
}

export type ConsentReason =
  "control_app" | "protected_app" | "clipboard" | "kill_app" | "full_screen";

export interface ConsentRequest {
  readonly requestId: string;
  readonly device: string;
  readonly threadId: string;
  readonly appId: string;
  readonly appName?: string;
  readonly windowId?: number;
  readonly operation?: string;
  readonly reason: ConsentReason;
  readonly createdAt: number;
}

export interface StreamFrame {
  readonly streamId: string;
  readonly seq: number;
  readonly windowId: number;
  readonly width: number;
  readonly height: number;
  readonly mime: "image/jpeg" | "image/png";
  /** base64 image bytes */
  readonly data: string;
  readonly cursor?: {
    readonly x?: number;
    readonly y?: number;
    readonly toX?: number;
    readonly toY?: number;
    readonly winWidth?: number;
    readonly winHeight?: number;
    readonly label: string;
    readonly action?: string;
    readonly dir?: "up" | "down";
    readonly live?: boolean;
    readonly seq?: number;
  };
  readonly at: number;
}

/** The 7 MCP tools. Names are the wire contract for every client. */
export const COMPUTER_TOOL_NAMES = [
  "computer_list",
  "computer_observe",
  "computer_act",
  "computer_app",
  "computer_clipboard",
  "computer_handoff",
  "computer_session",
] as const;
export type ComputerToolName = (typeof COMPUTER_TOOL_NAMES)[number];

/** Daemon RPC methods. Tool calls go through `tool.call`. */
export type DaemonRequest =
  | { readonly id: number; readonly method: "version" }
  | { readonly id: number; readonly method: "health" }
  | {
      readonly id: number;
      readonly method: "tool.call";
      readonly params: {
        readonly name: ComputerToolName;
        readonly args: Record<string, unknown>;
        readonly caller: CallerContext;
        /** What `tool.cancel` knows the call by. */
        readonly callId?: string;
      };
    }
  | {
      readonly id: number;
      readonly method: "tool.cancel";
      readonly params: { readonly threadId: string; readonly callId: string };
    }
  | { readonly id: number; readonly method: "consent.list" }
  | {
      readonly id: number;
      readonly method: "consent.respond";
      readonly params: { readonly requestId: string; readonly scope: ConsentScope };
    }
  | {
      readonly id: number;
      readonly method: "stop";
      readonly params: { readonly threadId?: string };
    }
  | {
      readonly id: number;
      readonly method: "stream.subscribe";
      readonly params: { readonly windowId: number; readonly maxFps?: number };
    }
  | {
      readonly id: number;
      readonly method: "stream.unsubscribe";
      readonly params: { readonly streamId: string };
    }
  | {
      readonly id: number;
      readonly method: "stream.ack";
      readonly params: { readonly streamId: string; readonly seq: number };
    }
  /** The windows an agent works in, for its live preview. */
  | {
      readonly id: number;
      readonly method: "views.list";
      readonly params: { readonly threadId: string };
    }
  | {
      readonly id: number;
      readonly method: "views.look";
      readonly params: {
        readonly threadId: string;
        readonly view: string;
        readonly seen?: Seen;
        readonly ms: number;
      };
    }
  | {
      readonly id: number;
      readonly method: "views.show";
      readonly params: { readonly threadId: string; readonly view: string };
    }
  /** What an agent works in now, for the floating window. */
  | { readonly id: number; readonly method: "float"; readonly params: FloatState }
  | {
      readonly id: number;
      readonly method: "audit.tail";
      readonly params: { readonly limit?: number };
    }
  | { readonly id: number; readonly method: "grants.list" }
  | {
      readonly id: number;
      readonly method: "grants.revoke";
      readonly params: { readonly appIds: ReadonlyArray<string> };
    }
  | { readonly id: number; readonly method: "shutdown" };

export type DaemonResponse =
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
    };

export type DaemonEvent =
  | { readonly event: "frame"; readonly frame: StreamFrame }
  | { readonly event: "consent"; readonly request: ConsentRequest }
  | { readonly event: "stream.ended"; readonly streamId: string };
