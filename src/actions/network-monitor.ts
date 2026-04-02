import streamDeck, {
  action,
  DialDownEvent,
  DialRotateEvent,
  KeyDownEvent,
  KeyUpEvent,
  SingletonAction,
  TouchTapEvent,
  WillAppearEvent,
  WillDisappearEvent,
  DidReceiveSettingsEvent,
} from "@elgato/streamdeck";

import {
  getInterfaceStats,
  getActiveInterfaces,
  getInterfaceIP,
  getInterfaceFriendlyName,
  ping,
  getPrimaryInterface,
  type InterfaceStats,
} from "../network-stats";

type NetworkSettings = {
  pollInterval?: number;
  preferredInterface?: string;
  pingHost?: string;
  unitPreference?: "auto" | "KB/s" | "MB/s";
};

type Mode = "speed" | "latency" | "session-stats";

const DEFAULT_POLL_MS = 2000;
const PING_HOST = "8.8.8.8";

function escapeXml(str: string): string {
  return str.replace(/[<>&"']/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c] ?? c
  );
}

function formatSpeed(bytesPerSec: number, pref: "auto" | "KB/s" | "MB/s" = "auto"): string {
  const { value, unit } = formatSpeedParts(bytesPerSec, pref);
  return `${value} ${unit}`;
}

function formatSpeedParts(bytesPerSec: number, pref: "auto" | "KB/s" | "MB/s" = "auto"): { value: string; unit: string } {
  const kbps = bytesPerSec / 1024;
  const mbps = kbps / 1024;

  if (pref === "MB/s") return { value: mbps.toFixed(1), unit: "MB/s" };
  if (pref === "KB/s") return { value: kbps.toFixed(1), unit: "KB/s" };

  // auto
  if (mbps >= 1) return { value: mbps.toFixed(1), unit: "MB/s" };
  return { value: kbps.toFixed(1), unit: "KB/s" };
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

@action({ UUID: "com.cmoss.network-monitor.traffic" })
export class NetworkMonitor extends SingletonAction<NetworkSettings> {
  // State
  private currentInterface = "en0";
  private availableInterfaces: string[] = [];
  private mode: Mode = "speed";

  // Speed tracking
  private prevStats: Map<string, InterfaceStats> = new Map();
  private downloadSpeed = 0;
  private uploadSpeed = 0;

  // Session tracking
  private sessionBytesIn = 0;
  private sessionBytesOut = 0;
  private peakDownload = 0;
  private peakUpload = 0;

  // Rolling speed history per interface (for adaptive bar scaling)
  private dlHistory: Map<string, { speed: number; time: number }[]> = new Map();
  private ulHistory: Map<string, { speed: number; time: number }[]> = new Map();

  // Latency tracking
  private latency = -1;
  private latencyMin = Infinity;
  private latencyMax = 0;
  private latencyAvg = 0;
  private latencySamples: number[] = [];
  private pingHost = PING_HOST;

  // Timers
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollMs = DEFAULT_POLL_MS;

  // Keypad press tracking
  private keyDownTime = 0;
  private overlayTimer: ReturnType<typeof setTimeout> | null = null;
  private defaultInterface = "en0";

  // Settings
  private unitPref: "auto" | "KB/s" | "MB/s" = "auto";

  private actionRef: any = null;
  private isEncoder = false;
  private initialized = false;

  override async onWillAppear(ev: WillAppearEvent<NetworkSettings>): Promise<void> {
    this.actionRef = ev.action;
    this.isEncoder = ev.payload.controller === "Encoder";

    const settings = ev.payload.settings;
    this.pollMs = (settings.pollInterval || 2) * 1000;
    this.pingHost = settings.pingHost || PING_HOST;
    this.unitPref = settings.unitPreference || "auto";

    if (!this.initialized) {
      // Detect interfaces
      this.availableInterfaces = await getActiveInterfaces();
      this.defaultInterface = await getPrimaryInterface();
      if (settings.preferredInterface && settings.preferredInterface !== "auto") {
        this.currentInterface = settings.preferredInterface;
      } else {
        this.currentInterface = this.defaultInterface;
      }

      // Get initial stats baseline
      const stats = await getInterfaceStats();
      for (const s of stats) {
        this.prevStats.set(s.name, s);
      }

      this.initialized = true;
    }

    if (this.isEncoder) {
      await this.applyLayout();
    }
    await this.updateDisplay();

    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => this.poll(), this.pollMs);
    }
  }

  override async onWillDisappear(_ev: WillDisappearEvent<NetworkSettings>): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<NetworkSettings>): Promise<void> {
    const settings = ev.payload.settings;
    this.pingHost = settings.pingHost || PING_HOST;
    this.unitPref = settings.unitPreference || "auto";

    const newPoll = (settings.pollInterval || 2) * 1000;
    if (newPoll !== this.pollMs) {
      this.pollMs = newPoll;
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
        this.pollTimer = setInterval(() => this.poll(), this.pollMs);
      }
    }

    if (settings.preferredInterface && settings.preferredInterface !== "auto") {
      this.currentInterface = settings.preferredInterface;
    }
  }

  // --- Keypad (regular button) ---

  private static readonly HOLD_MS = 500;

  override async onKeyDown(_ev: KeyDownEvent<NetworkSettings>): Promise<void> {
    this.keyDownTime = Date.now();
  }

  override async onKeyUp(_ev: KeyUpEvent<NetworkSettings>): Promise<void> {
    const held = Date.now() - this.keyDownTime;

    if (held >= NetworkMonitor.HOLD_MS) {
      // Long press: reset to default interface
      this.defaultInterface = await getPrimaryInterface();
      this.currentInterface = this.defaultInterface;
      await this.showInterfaceOverlay();
    } else {
      // Short press: cycle to next interface
      await this.cycleInterface();
      await this.showInterfaceOverlay();
    }
  }

  private async showInterfaceOverlay(): Promise<void> {
    if (!this.actionRef || this.isEncoder) return;

    const friendlyName = await getInterfaceFriendlyName(this.currentInterface);

    // Split long names into lines of ~10 chars at word boundaries
    const maxCharsPerLine = 10;
    let nameLines: string[];
    if (friendlyName.length <= maxCharsPerLine) {
      nameLines = [friendlyName];
    } else {
      const words = friendlyName.split(/\s+/);
      nameLines = [];
      let current = "";
      for (const word of words) {
        if (current && (current + " " + word).length > maxCharsPerLine) {
          nameLines.push(current);
          current = word;
        } else {
          current = current ? current + " " + word : word;
        }
      }
      if (current) nameLines.push(current);
    }

    const fontSize = nameLines.length > 1 ? 18 : 22;
    const lineHeight = fontSize + 4;
    const totalHeight = nameLines.length * lineHeight;
    const startY = 60 - totalHeight / 2 + fontSize;

    const nameText = nameLines
      .map((line, i) => `<text x="72" y="${startY + i * lineHeight}" text-anchor="middle" fill="white" font-family="Arial,sans-serif" font-size="${fontSize}" font-weight="bold">${escapeXml(line)}</text>`)
      .join("\n  ");

    const ifaceY = startY + nameLines.length * lineHeight + 8;

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect width="144" height="144" rx="12" fill="#1a1a1a"/>
  ${nameText}
  <text x="72" y="${ifaceY}" text-anchor="middle" fill="rgba(255,255,255,0.4)" font-family="Arial,sans-serif" font-size="14">${escapeXml(this.currentInterface)}</text>
</svg>`;

    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await this.actionRef.setImage(dataUrl);

    // Return to speed display after 2s, reset on each press
    if (this.overlayTimer) clearTimeout(this.overlayTimer);
    this.overlayTimer = setTimeout(() => {
      this.overlayTimer = null;
      this.updateDisplay();
    }, 2000);
  }

  // --- Encoder (Stream Deck+ dial) ---

  override async onDialRotate(_ev: DialRotateEvent<NetworkSettings>): Promise<void> {
    // Rotate: cycle through interfaces
    if (_ev.payload.ticks > 0) {
      await this.cycleInterface();
    } else {
      await this.cycleInterface(true);
    }
    await this.updateDisplay();
  }

  override async onDialDown(_ev: DialDownEvent<NetworkSettings>): Promise<void> {
    // Push: toggle between speed and detailed view
    if (this.mode === "speed") {
      this.mode = "session-stats";
    } else if (this.mode === "session-stats") {
      this.mode = "speed";
    } else {
      this.mode = "speed";
    }
    await this.applyLayout();
    await this.updateDisplay();
  }

  override async onTouchTap(ev: TouchTapEvent<NetworkSettings>): Promise<void> {
    if (ev.payload.hold) {
      // Long touch: reset session counters
      this.sessionBytesIn = 0;
      this.sessionBytesOut = 0;
      this.peakDownload = 0;
      this.peakUpload = 0;
      this.latencySamples = [];
      this.latencyMin = Infinity;
      this.latencyMax = 0;
      this.latencyAvg = 0;
      await this.updateDisplay();
      return;
    }

    // Touch tap: cycle mode speed → latency → session-stats
    if (this.mode === "speed") {
      this.mode = "latency";
    } else if (this.mode === "latency") {
      this.mode = "session-stats";
    } else {
      this.mode = "speed";
    }
    await this.applyLayout();
    await this.updateDisplay();
  }

  // --- Adaptive scaling ---

  private static readonly HISTORY_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
  private static readonly MIN_SCALE = 10 * 1024; // 10 KB/s floor

  private getRecentMax(history: { speed: number; time: number }[]): number {
    const cutoff = Date.now() - NetworkMonitor.HISTORY_WINDOW_MS;
    let max = 0;
    for (const entry of history) {
      if (entry.time >= cutoff && entry.speed > max) {
        max = entry.speed;
      }
    }
    return Math.max(NetworkMonitor.MIN_SCALE, max);
  }

  // --- Helpers ---

  private async cycleInterface(reverse = false): Promise<void> {
    if (this.availableInterfaces.length === 0) {
      this.availableInterfaces = await getActiveInterfaces();
    }
    if (this.availableInterfaces.length === 0) return;

    const idx = this.availableInterfaces.indexOf(this.currentInterface);
    if (reverse) {
      this.currentInterface =
        this.availableInterfaces[(idx - 1 + this.availableInterfaces.length) % this.availableInterfaces.length];
    } else {
      this.currentInterface =
        this.availableInterfaces[(idx + 1) % this.availableInterfaces.length];
    }
  }

  // --- Polling ---

  private async poll(): Promise<void> {
    if (!this.actionRef) return;

    try {
      const stats = await getInterfaceStats();
      const current = stats.find((s) => s.name === this.currentInterface);
      const prev = this.prevStats.get(this.currentInterface);

      if (current && prev) {
        const elapsed = this.pollMs / 1000;
        const deltaIn = Math.max(0, current.bytesIn - prev.bytesIn);
        const deltaOut = Math.max(0, current.bytesOut - prev.bytesOut);

        this.downloadSpeed = deltaIn / elapsed;
        this.uploadSpeed = deltaOut / elapsed;

        this.sessionBytesIn += deltaIn;
        this.sessionBytesOut += deltaOut;

        if (this.downloadSpeed > this.peakDownload) this.peakDownload = this.downloadSpeed;
        if (this.uploadSpeed > this.peakUpload) this.peakUpload = this.uploadSpeed;

        // Record history for adaptive bar scaling (per interface)
        const now = Date.now();
        const iface = this.currentInterface;
        if (!this.dlHistory.has(iface)) this.dlHistory.set(iface, []);
        if (!this.ulHistory.has(iface)) this.ulHistory.set(iface, []);
        this.dlHistory.get(iface)!.push({ speed: this.downloadSpeed, time: now });
        this.ulHistory.get(iface)!.push({ speed: this.uploadSpeed, time: now });

        // Prune entries older than the rolling window
        const cutoff = now - NetworkMonitor.HISTORY_WINDOW_MS;
        const dlArr = this.dlHistory.get(iface)!;
        const ulArr = this.ulHistory.get(iface)!;
        while (dlArr.length > 0 && dlArr[0].time < cutoff) dlArr.shift();
        while (ulArr.length > 0 && ulArr[0].time < cutoff) ulArr.shift();
      }

      // Update stored stats for all interfaces
      for (const s of stats) {
        this.prevStats.set(s.name, s);
      }

      // Refresh interface list periodically (physical only)
      this.availableInterfaces = stats
        .filter((s) => (s.bytesIn > 0 || s.bytesOut > 0) && s.name.startsWith("en"))
        .map((s) => s.name);

      // Ping if in latency mode
      if (this.mode === "latency") {
        const ms = await ping(this.pingHost);
        if (ms >= 0) {
          this.latency = ms;
          this.latencySamples.push(ms);
          if (ms < this.latencyMin) this.latencyMin = ms;
          if (ms > this.latencyMax) this.latencyMax = ms;
          this.latencyAvg =
            this.latencySamples.reduce((a, b) => a + b, 0) / this.latencySamples.length;
        } else {
          this.latency = -1;
        }
      }

      // Don't update display while overlay is showing
      if (!this.overlayTimer) {
        await this.updateDisplay();
      }
    } catch (e) {
      streamDeck.logger.error("Poll error", e);
    }
  }

  // --- Display ---

  private async applyLayout(): Promise<void> {
    if (!this.actionRef || !this.isEncoder) return;
    try {
      const layouts: Record<Mode, string> = {
        speed: "layouts/speed.json",
        latency: "layouts/latency.json",
        "session-stats": "layouts/session-stats.json",
      };
      await this.actionRef.setFeedbackLayout(layouts[this.mode]);
    } catch (e) {
      streamDeck.logger.error("Failed to set layout", e);
    }
  }

  private async updateDisplay(): Promise<void> {
    if (!this.actionRef) return;

    try {
      if (this.isEncoder) {
        await this.updateEncoderDisplay();
      } else {
        await this.updateKeypadDisplay();
      }
    } catch (e) {
      streamDeck.logger.error("Failed to update display", e);
    }
  }

  private static readonly DOT_COLS = 16;

  private buildDotRow(level: number, activeColor: string): string {
    const cols = NetworkMonitor.DOT_COLS;
    const filledCols = Math.round((level / 100) * cols);
    const dotR = 4;
    const gapX = 8;
    let dots = "";

    for (let c = 0; c < cols; c++) {
      const color = c < filledCols ? activeColor : "#333333";
      const cx = c * gapX + dotR;
      dots += `<circle cx="${cx}" cy="${dotR}" r="${dotR}" fill="${color}"/>`;
    }
    return dots;
  }

  private async updateKeypadDisplay(): Promise<void> {
    const dl = formatSpeedParts(this.downloadSpeed, this.unitPref);
    const ul = formatSpeedParts(this.uploadSpeed, this.unitPref);

    // Dot level: adaptive scaling based on recent peak per direction
    const dlMax = this.getRecentMax(this.dlHistory.get(this.currentInterface) || []);
    const ulMax = this.getRecentMax(this.ulHistory.get(this.currentInterface) || []);
    const dlLevel = Math.min(100, (this.downloadSpeed / dlMax) * 100);
    const ulLevel = Math.min(100, (this.uploadSpeed / ulMax) * 100);

    const dlDots = this.buildDotRow(dlLevel, "#4CAF50");
    const ulDots = this.buildDotRow(ulLevel, "#EF5350");

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
  <rect width="144" height="144" fill="#000000"/>
  <text x="92" y="34" text-anchor="end" fill="white" font-family="Arial,sans-serif" font-size="32" font-weight="bold">${dl.value}</text>
  <text x="138" y="34" text-anchor="end" fill="white" font-family="Arial,sans-serif" font-size="20">${dl.unit}</text>
  <text x="4" y="54" fill="#81C784" font-family="Arial,sans-serif" font-size="16">\u2193</text>
  <g transform="translate(18, 44)">${dlDots}</g>
  <text x="92" y="108" text-anchor="end" fill="white" font-family="Arial,sans-serif" font-size="32" font-weight="bold">${ul.value}</text>
  <text x="138" y="108" text-anchor="end" fill="white" font-family="Arial,sans-serif" font-size="20">${ul.unit}</text>
  <text x="4" y="128" fill="#EF9A9A" font-family="Arial,sans-serif" font-size="16">\u2191</text>
  <g transform="translate(18, 118)">${ulDots}</g>
</svg>`;

    const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await this.actionRef.setImage(dataUrl);
  }

  private async updateEncoderDisplay(): Promise<void> {
    if (this.mode === "speed") {
      await this.showSpeed();
    } else if (this.mode === "latency") {
      await this.showLatency();
    } else {
      await this.showSessionStats();
    }
  }

  private async showSpeed(): Promise<void> {
    const dl = formatSpeed(this.downloadSpeed, this.unitPref);
    const ul = formatSpeed(this.uploadSpeed, this.unitPref);

    // Bar values: adaptive scaling based on recent peak per direction
    const dlMax = this.getRecentMax(this.dlHistory.get(this.currentInterface) || []);
    const ulMax = this.getRecentMax(this.ulHistory.get(this.currentInterface) || []);
    const dlBar = Math.min(100, (this.downloadSpeed / dlMax) * 100);
    const ulBar = Math.min(100, (this.uploadSpeed / ulMax) * 100);

    await this.actionRef.setFeedback({
      title: this.currentInterface,
      "dl-speed": `\u2193 ${dl}`,
      "ul-speed": `\u2191 ${ul}`,
      "dl-bar": {
        value: Math.round(dlBar),
        bar_fill_c: "0:#4CAF50,1:#81C784",
      },
      "ul-bar": {
        value: Math.round(ulBar),
        bar_fill_c: "0:#EF5350,1:#EF9A9A",
      },
    });

    await this.actionRef.setTriggerDescription({
      rotate: "Switch Interface",
      push: "Toggle View",
      touch: "Cycle Mode",
      longTouch: "Reset Stats",
    });
  }

  private async showLatency(): Promise<void> {
    const latStr = this.latency >= 0 ? `${this.latency.toFixed(1)} ms` : "Timeout";
    const minStr = this.latencyMin < Infinity ? `${this.latencyMin.toFixed(1)}` : "--";
    const maxStr = this.latencyMax > 0 ? `${this.latencyMax.toFixed(1)}` : "--";
    const avgStr = this.latencyAvg > 0 ? `${this.latencyAvg.toFixed(1)}` : "--";

    await this.actionRef.setFeedback({
      title: `Ping ${this.pingHost}`,
      "ping-value": latStr,
      "ping-stats": `min ${minStr} / avg ${avgStr} / max ${maxStr}`,
    });

    await this.actionRef.setTriggerDescription({
      rotate: "Switch Interface",
      push: "Toggle View",
      touch: "Cycle Mode",
      longTouch: "Reset Stats",
    });
  }

  private async showSessionStats(): Promise<void> {
    const ip = await getInterfaceIP(this.currentInterface);

    await this.actionRef.setFeedback({
      title: `${this.currentInterface} - ${ip}`,
      "total-dl": `\u2193 ${formatBytes(this.sessionBytesIn)}`,
      "total-ul": `\u2191 ${formatBytes(this.sessionBytesOut)}`,
      "peak-speeds": `Peak: \u2193${formatSpeed(this.peakDownload, this.unitPref)} \u2191${formatSpeed(this.peakUpload, this.unitPref)}`,
    });

    await this.actionRef.setTriggerDescription({
      rotate: "Switch Interface",
      push: "Toggle View",
      touch: "Cycle Mode",
      longTouch: "Reset Stats",
    });
  }
}
