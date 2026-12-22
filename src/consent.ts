// Tier 0: OS permissions (setup_required). Tier 1: per-app/per-op grants + append-only audit log.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ensurePrivateDir } from "./paths.ts";
import type {
  ApprovalMode,
  ConsentReason,
  ConsentRequest,
  ConsentScope,
  HealthReport,
  PermissionName,
  SetupAction,
  ToolOutcome,
} from "./protocol.ts";

/** Reasons that never ride on a standing `always` grant: each use asks again. */
export const ALWAYS_ASK_REASONS: ReadonlySet<ConsentReason> = new Set([
  "clipboard",
  "recording",
  "kill_app",
  "protected_app",
  "full_screen",
]);

/**
 * Reasons that still require explicit approval even in `auto` mode.
 * Matches every tool description ("kill always asks", "clipboard always asks", "full_screen always asks").
 */
export const AUTO_ASK_REASONS: ReadonlySet<ConsentReason> = new Set([
  "kill_app",
  "protected_app",
  "clipboard",
  "full_screen",
]);

const VALID_SCOPES: ReadonlySet<string> = new Set<ConsentScope>([
  "once",
  "session",
  "always",
  "deny",
]);

export function isAlwaysAskReason(reason: ConsentReason): boolean {
  return ALWAYS_ASK_REASONS.has(reason);
}

const SESSION_IDLE_MS = 30 * 60_000;
const SESSION_MAX_MS = 8 * 60 * 60_000;

/** Map a cua-driver `health_report` (schema_version 1) to missing permissions. Fails closed on malformed input. */
export function healthFromDriver(
  raw: Record<string, unknown> | undefined,
  platform: HealthReport["platform"],
): HealthReport {
  if (!raw || typeof raw !== "object") return { platform, ok: false, missing: ["driver"] };
  const refusal = raw.refusal as { readonly code?: string } | undefined;
  if (raw.status === "refused" && refusal?.code === "permissions_pending") {
    return {
      platform,
      ...(typeof raw.driver_version === "string" ? { driverVersion: raw.driver_version } : {}),
      ok: false,
      missing: platform === "darwin" ? ["accessibility", "screen_recording"] : ["accessibility"],
    };
  }
  if (!Array.isArray(raw.checks)) {
    return { platform, ok: false, missing: ["driver"] };
  }
  const checks = raw.checks as ReadonlyArray<{
    name?: string;
    status?: string;
  }>;
  const failed = new Set(checks.filter((c) => c.status === "fail").map((c) => c.name));
  const missing = new Set<PermissionName>();
  if (failed.has("tcc_accessibility") || failed.has("ax_capability")) missing.add("accessibility");
  if (failed.has("tcc_screen_recording") || failed.has("screen_capture_capability"))
    missing.add("screen_recording");
  if (failed.has("session_active") || failed.has("windowserver_connection")) missing.add("display");
  return {
    platform,
    ...(typeof raw.driver_version === "string" ? { driverVersion: raw.driver_version } : {}),
    ok: missing.size === 0,
    missing: [...missing],
  };
}

export function setupActions(
  platform: HealthReport["platform"],
  missing: ReadonlyArray<PermissionName>,
): SetupAction[] {
  return missing.map((permission): SetupAction => {
    if (permission === "driver") {
      return {
        permission,
        label: "Install Vixi Computer Use driver",
        url: "npx vixi-computer fetch-driver",
      };
    }
    if (platform === "darwin") {
      if (permission === "accessibility") {
        return {
          permission,
          label: "Turn on Vixi Computer Use in Privacy & Security → Accessibility",
          url: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        };
      }
      if (permission === "screen_recording") {
        return {
          permission,
          label:
            "Turn on Vixi Computer Use in Privacy & Security → Screen & System Audio Recording",
          url: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        };
      }
      return { permission, label: "Unlock the Mac and stay signed in to a desktop session" };
    }
    if (platform === "win32") {
      return permission === "display"
        ? {
            permission,
            label: "Sign in to an interactive desktop session (not a locked or service session)",
          }
        : {
            permission,
            label: "Run the driver as your signed-in user, not elevated or as a service",
            url: "ms-settings:privacy",
          };
    }
    if (permission === "accessibility") {
      return {
        permission,
        label: "Turn on desktop accessibility (AT-SPI)",
        url: "gsettings set org.gnome.desktop.interface toolkit-accessibility true",
      };
    }
    if (permission === "screen_recording") {
      return {
        permission,
        label: "Allow screen capture (accept the desktop portal prompt, or use an X11 session)",
      };
    }
    return {
      permission,
      label: "Run inside a graphical desktop session (DISPLAY or WAYLAND_DISPLAY set)",
    };
  });
}

export function setupOutcome(device: string, health: HealthReport): ToolOutcome | undefined {
  if (health.ok) return undefined;
  return {
    status: "setup_required",
    device,
    missing: health.missing,
    actions: setupActions(health.platform, health.missing),
  };
}

interface SessionGrant {
  readonly createdAt: number;
  lastUsed: number;
  readonly deny: boolean;
}

export interface ConsentCheck {
  readonly threadId: string;
  readonly appId: string;
  readonly appName?: string;
  readonly windowId?: number;
  readonly operation?: string;
  readonly reason: ConsentReason;
  readonly autoApprove?: boolean;
}

export class ConsentStore {
  readonly device: string;
  readonly approvalMode: ApprovalMode;
  private readonly home: string;
  private readonly now: () => number;
  private readonly emit: (request: ConsentRequest) => void;
  private readonly pending = new Map<string, ConsentRequest>();
  private readonly once = new Set<string>();
  private readonly sessions = new Map<string, SessionGrant>();
  private always: Set<string>;

  constructor(options: {
    readonly device: string;
    readonly home: string;
    readonly approvalMode?: ApprovalMode;
    readonly now?: () => number;
    readonly emit?: (request: ConsentRequest) => void;
  }) {
    this.device = options.device;
    this.approvalMode = options.approvalMode ?? "ask";
    this.home = options.home;
    this.now = options.now ?? Date.now;
    this.emit = options.emit ?? (() => undefined);
    this.always = this.loadAlways();
  }

  private get grantsPath() {
    return NodePath.join(this.home, "grants.json");
  }

  private get auditPath() {
    return NodePath.join(this.home, "audit.jsonl");
  }

  private loadAlways(): Set<string> {
    try {
      const raw = JSON.parse(NodeFS.readFileSync(this.grantsPath, "utf8")) as { always?: unknown };
      if (!Array.isArray(raw.always)) return new Set();
      return new Set(raw.always.filter((v): v is string => typeof v === "string"));
    } catch {
      return new Set();
    }
  }

  private saveAlways(): void {
    ensurePrivateDir(this.home);
    const tmp = NodePath.join(
      this.home,
      `grants.json.tmp-${process.pid}-${NodeCrypto.randomBytes(6).toString("hex")}`,
    );
    const payload = `${JSON.stringify({ always: [...this.always].sort() }, null, 2)}\n`;
    NodeFS.writeFileSync(tmp, payload, { flag: "wx", mode: 0o600 });
    if (process.platform !== "win32") NodeFS.chmodSync(tmp, 0o600);
    NodeFS.renameSync(tmp, this.grantsPath);
  }

  listAlways(): ReadonlyArray<string> {
    const prefix = `${this.device}|`;
    return [...this.always]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
      .sort();
  }

  revoke(appIds: ReadonlyArray<string>): number {
    let revoked = 0;
    for (const appId of appIds) {
      if (this.always.delete(this.alwaysKey({ appId }))) revoked++;
    }
    if (revoked > 0) this.saveAlways();
    return revoked;
  }

  private alwaysKey(c: Pick<ConsentCheck, "appId">) {
    return `${this.device}|${c.appId}`;
  }

  /** Single-use grants bind tightly to thread, app, window, reason, AND operation (e.g. clipboard:read != clipboard:write). */
  private onceKey(c: ConsentCheck) {
    return `${c.threadId}|${c.appId}|${c.windowId ?? "*"}|${c.reason}|${c.operation ?? "*"}`;
  }

  private appThreadKey(c: ConsentCheck) {
    return `${c.threadId}|${c.appId}|*|${c.reason}`;
  }

  /** undefined when allowed; otherwise the outcome the tool returns. Allowing consumes a `once` grant. */
  check(c: ConsentCheck): ToolOutcome | undefined {
    const now = this.now();
    if (this.once.delete(this.onceKey(c))) return undefined;
    for (const key of [this.onceKey(c), this.appThreadKey(c)]) {
      const session = this.sessions.get(key);
      if (!session) continue;
      if (now - session.lastUsed > SESSION_IDLE_MS || now - session.createdAt > SESSION_MAX_MS) {
        this.sessions.delete(key);
        continue;
      }
      if (session.deny)
        return { status: "blocked", message: `the user declined access to ${c.appId}` };
      session.lastUsed = now;
      return undefined;
    }
    const auto = c.autoApprove ?? this.approvalMode === "auto";
    if (auto && !AUTO_ASK_REASONS.has(c.reason)) return undefined;
    if (!ALWAYS_ASK_REASONS.has(c.reason) && this.always.has(this.alwaysKey(c))) return undefined;
    const existing = [...this.pending.values()].find(
      (p) =>
        p.threadId === c.threadId &&
        p.appId === c.appId &&
        p.windowId === c.windowId &&
        p.reason === c.reason &&
        p.operation === c.operation,
    );
    const request: ConsentRequest = existing ?? {
      requestId: NodeCrypto.randomUUID(),
      device: this.device,
      threadId: c.threadId,
      appId: c.appId,
      ...(c.appName ? { appName: c.appName } : {}),
      ...(c.windowId !== undefined ? { windowId: c.windowId } : {}),
      ...(c.operation ? { operation: c.operation } : {}),
      reason: c.reason,
      createdAt: now,
    };
    if (!existing) {
      this.pending.set(request.requestId, request);
      this.emit(request);
    }
    return {
      status: "consent_required",
      requestId: request.requestId,
      device: this.device,
      appId: c.appId,
      ...(request.appName ? { appName: request.appName } : {}),
      ...(c.windowId !== undefined ? { windowId: c.windowId } : {}),
      ...(c.operation ? { operation: c.operation } : {}),
      reason: c.reason,
    };
  }

  respond(requestId: string, scope: ConsentScope): boolean {
    if (!VALID_SCOPES.has(scope)) return false;
    const request = this.pending.get(requestId);
    if (!request) return false;
    this.pending.delete(requestId);
    const alwaysAsk = ALWAYS_ASK_REASONS.has(request.reason);
    const effective: ConsentScope = alwaysAsk && scope !== "deny" ? "once" : scope;
    const now = this.now();
    if (effective === "once") {
      this.once.add(this.onceKey(request));
    } else if (effective === "session") {
      this.sessions.set(this.appThreadKey(request), { createdAt: now, lastUsed: now, deny: false });
    } else if (effective === "deny") {
      this.sessions.set(this.appThreadKey(request), { createdAt: now, lastUsed: now, deny: true });
    } else if (effective === "always") {
      this.always.add(this.alwaysKey(request));
      this.saveAlways();
    }
    this.audit({
      type: "consent",
      requestId,
      appId: request.appId,
      ...(request.operation ? { operation: request.operation } : {}),
      reason: request.reason,
      scope: effective,
      threadId: request.threadId,
    });
    return true;
  }

  list(): ReadonlyArray<ConsentRequest> {
    return [...this.pending.values()];
  }

  /** Forget one thread's pending requests and once/session grants. */
  dropThread(threadId: string): void {
    for (const [id, p] of this.pending) if (p.threadId === threadId) this.pending.delete(id);
    for (const key of this.once) if (key.startsWith(`${threadId}|`)) this.once.delete(key);
    for (const key of this.sessions.keys())
      if (key.startsWith(`${threadId}|`)) this.sessions.delete(key);
  }

  /** Forget all ephemeral pending/once/session grants (keeps standing `always` grants). */
  dropAll(): void {
    this.pending.clear();
    this.once.clear();
    this.sessions.clear();
  }

  audit(entry: Record<string, unknown>): void {
    try {
      ensurePrivateDir(this.home);
      const flags =
        NodeFS.constants.O_WRONLY |
        NodeFS.constants.O_APPEND |
        NodeFS.constants.O_CREAT |
        (NodeFS.constants.O_NOFOLLOW ?? 0);
      const fd = NodeFS.openSync(this.auditPath, flags, 0o600);
      try {
        if (process.platform !== "win32") NodeFS.fchmodSync(fd, 0o600);
        NodeFS.writeSync(
          fd,
          `${JSON.stringify({ at: new Date(this.now()).toISOString(), ...entry })}\n`,
        );
      } finally {
        NodeFS.closeSync(fd);
      }
    } catch {
      // The audit log never blocks an action.
    }
  }

  tailAudit(limit = 50): ReadonlyArray<Record<string, unknown>> {
    try {
      const lines = NodeFS.readFileSync(this.auditPath, "utf8")
        .trimEnd()
        .split("\n")
        .filter(Boolean);
      const out: Record<string, unknown>[] = [];
      for (const line of lines.slice(-Math.max(1, Math.min(limit, 500)))) {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (typeof parsed === "object" && parsed !== null) {
            out.push(parsed as Record<string, unknown>);
          }
        } catch {
          // Skip malformed audit line rather than breaking the entire tail.
        }
      }
      return out;
    } catch {
      return [];
    }
  }
}
