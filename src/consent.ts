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

/** Reasons for which each use asks again, in `auto` mode and with a standing grant too. */
export const ALWAYS_ASK_REASONS: ReadonlySet<ConsentReason> = new Set([
  "clipboard",
  "kill_app",
  "protected_app",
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

const ONCE_MS = 5 * 60_000;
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
    data?: { error_detail?: unknown };
  }>;
  // One unresponsive provider can time out the desktop-wide UIA walk. The driver
  // then enumerates windows with Win32 and still reads each target through UIA.
  const active =
    platform === "win32" && checks.some((c) => c.name === "session_active" && c.status === "pass");
  let limitation: string | undefined;
  const failed = new Set<string>();
  for (const check of checks) {
    if (check.status !== "fail" || !check.name) continue;
    const detail = check.data?.error_detail;
    if (
      active &&
      check.name === "ax_capability" &&
      typeof detail === "string" &&
      detail.startsWith("UI Automation desktop enumeration exceeded ") &&
      detail.includes("fall back to Win32-only enumeration")
    ) {
      limitation =
        "Windows timed out listing accessibility providers. Some windows may be unavailable.";
    } else failed.add(check.name);
  }
  const missing = new Set<PermissionName>();
  if (failed.has("tcc_accessibility") || failed.has("ax_capability")) missing.add("accessibility");
  if (failed.has("tcc_screen_recording") || failed.has("screen_capture_capability"))
    missing.add("screen_recording");
  if (failed.has("session_active") || failed.has("windowserver_connection")) missing.add("display");
  if (platform === "linux" && failed.has("wayland_backend")) missing.add("display");
  return {
    platform,
    ...(typeof raw.driver_version === "string" ? { driverVersion: raw.driver_version } : {}),
    ok: missing.size === 0,
    missing: [...missing],
    ...(limitation ? { limitation } : {}),
  };
}

const PRIVACY = "x-apple.systempreferences:com.apple.preference.security?Privacy_";
const DESKTOP = "Sign in to a desktop session on this computer and unlock it";

const SETUP: Readonly<
  Record<
    HealthReport["platform"],
    Readonly<Record<PermissionName, Omit<SetupAction, "permission">>>
  >
> = {
  darwin: {
    driver: { label: "Run `vixi-computer setup` in a terminal" },
    accessibility: {
      label:
        "Run `vixi-computer setup` in a terminal, then turn on Vixi Computer Use in Privacy & Security → Accessibility",
      url: `${PRIVACY}Accessibility`,
    },
    screen_recording: {
      label:
        "Run `vixi-computer setup` in a terminal, then turn on Vixi Computer Use in Privacy & Security → Screen & System Audio Recording",
      url: `${PRIVACY}ScreenCapture`,
    },
    display: { label: DESKTOP },
  },
  win32: {
    driver: { label: "Run `vixi-computer setup` in a terminal" },
    accessibility: { label: "Run the agent as your signed-in user, not elevated or as a service" },
    screen_recording: {
      label: "Run the agent as your signed-in user, not elevated or as a service",
    },
    display: { label: DESKTOP },
  },
  linux: {
    driver: { label: "Run `vixi-computer setup` in a terminal" },
    accessibility: {
      label:
        "Turn on desktop accessibility: gsettings set org.gnome.desktop.interface toolkit-accessibility true",
    },
    screen_recording: {
      label: "Accept the desktop portal's screen capture prompt, or use an X11 session",
    },
    display: {
      label:
        "Unlock an active desktop that loginctl can verify. For full access use an X11 session",
    },
  },
};

export function setupActions(
  platform: HealthReport["platform"],
  missing: ReadonlyArray<PermissionName>,
): SetupAction[] {
  return missing.map((permission) => ({ permission, ...SETUP[platform][permission] }));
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
  /** One-time approvals, and when they were given. */
  private readonly once = new Map<string, number>();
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

  /** Undefined when allowed; otherwise the outcome the tool returns. A `once` grant that allows it is used up, into `spent`. */
  check(c: ConsentCheck, spent?: Map<string, number>): ToolOutcome | undefined {
    const now = this.now();
    const once = this.onceKey(c);
    const givenAt = this.once.get(once);
    this.once.delete(once);
    if (givenAt !== undefined && now - givenAt < ONCE_MS) {
      spent?.set(once, givenAt);
      return undefined;
    }
    const key = this.appThreadKey(c);
    const session = this.sessions.get(key);
    const isOver =
      session &&
      (now - session.lastUsed > SESSION_IDLE_MS || now - session.createdAt > SESSION_MAX_MS);
    if (isOver) this.sessions.delete(key);
    else if (session?.deny) {
      return { status: "blocked", message: `the user declined access to ${c.appId}` };
    } else if (session) {
      session.lastUsed = now;
      return undefined;
    }
    const auto = c.autoApprove ?? this.approvalMode === "auto";
    if (!ALWAYS_ASK_REASONS.has(c.reason) && (auto || this.always.has(this.alwaysKey(c)))) {
      return undefined;
    }
    const existing = this.list().find(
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

  /** Returns `once` grants of a call that has not used them after all. */
  giveBack(spent: ReadonlyMap<string, number>): void {
    for (const [key, givenAt] of spent) this.once.set(key, givenAt);
  }

  respond(requestId: string, scope: ConsentScope): boolean {
    if (!VALID_SCOPES.has(scope)) return false;
    const request = this.pending.get(requestId);
    if (!request) return false;
    this.pending.delete(requestId);
    if (this.now() - request.createdAt >= ONCE_MS) return false;
    const alwaysAsk = ALWAYS_ASK_REASONS.has(request.reason);
    const effective: ConsentScope = alwaysAsk && scope !== "deny" ? "once" : scope;
    const now = this.now();
    if (effective === "once") {
      this.once.set(this.onceKey(request), now);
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
    const now = this.now();
    for (const [id, request] of this.pending) {
      if (now - request.createdAt >= ONCE_MS) this.pending.delete(id);
    }
    return [...this.pending.values()];
  }

  /** Forget one thread's pending requests and once/session grants. */
  dropThread(threadId: string): void {
    for (const [id, p] of this.pending) if (p.threadId === threadId) this.pending.delete(id);
    for (const key of this.once.keys()) if (key.startsWith(`${threadId}|`)) this.once.delete(key);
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
      try {
        const stat = NodeFS.lstatSync(this.auditPath);
        if (stat.isFile() && stat.size >= 10 * 1024 * 1024) {
          NodeFS.renameSync(this.auditPath, `${this.auditPath}.1`);
        }
      } catch {
        // File does not exist yet or cannot be rotated; append directly.
      }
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
    const safeLimit =
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.max(1, Math.min(Math.trunc(limit), 500))
        : 50;
    try {
      const lines = NodeFS.readFileSync(this.auditPath, "utf8")
        .trimEnd()
        .split("\n")
        .filter(Boolean);
      const out: Record<string, unknown>[] = [];
      for (const line of lines.slice(-safeLimit)) {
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
