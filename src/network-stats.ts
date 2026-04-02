import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** Validate that a string is a safe hostname or IP address. */
function isValidHost(host: string): boolean {
  // IPv4
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) return true;
  // IPv6 (simplified — colons and hex digits)
  if (/^[0-9a-fA-F:]+$/.test(host)) return true;
  // Hostname: alphanumeric, hyphens, dots; no leading/trailing hyphens per label
  if (/^([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z]{2,}$/.test(host)) return true;
  return false;
}

/** Validate that a string looks like a network interface name (e.g. en0, lo0). */
function isValidIfaceName(name: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9]{0,15}$/.test(name);
}

export interface InterfaceStats {
  name: string;
  bytesIn: number;
  bytesOut: number;
}

/**
 * Parse `netstat -ib` to get cumulative byte counters per interface.
 * Columns: Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll
 */
export async function getInterfaceStats(): Promise<InterfaceStats[]> {
  try {
    const { stdout } = await exec("netstat", ["-ib"]);
    const lines = stdout.trim().split("\n");
    // Skip header
    const results = new Map<string, InterfaceStats>();

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].trim().split(/\s+/);
      if (cols.length < 11) continue;

      const name = cols[0];
      const ibytes = parseInt(cols[6], 10);
      const obytes = parseInt(cols[9], 10);

      if (isNaN(ibytes) || isNaN(obytes)) continue;

      // netstat -ib can list an interface multiple times (link-level + IP rows).
      // Take the row with the largest byte counts (link-level row).
      const existing = results.get(name);
      if (!existing || ibytes > existing.bytesIn) {
        results.set(name, { name, bytesIn: ibytes, bytesOut: obytes });
      }
    }

    return Array.from(results.values());
  } catch {
    return [];
  }
}

// Physical interface prefixes on macOS: en* = Wi-Fi/Ethernet
const PHYSICAL_PREFIXES = ["en"];

/**
 * Return names of active physical interfaces (Wi-Fi / Ethernet only).
 */
export async function getActiveInterfaces(): Promise<string[]> {
  const stats = await getInterfaceStats();
  return stats
    .filter((s) => (s.bytesIn > 0 || s.bytesOut > 0) && PHYSICAL_PREFIXES.some((p) => s.name.startsWith(p)))
    .map((s) => s.name);
}

/**
 * Get a friendly display name for an interface (e.g. "Wi-Fi" or "Ethernet").
 * Uses networksetup to map interface names to hardware port names.
 */
export async function getInterfaceFriendlyName(iface: string): Promise<string> {
  try {
    const { stdout } = await exec("networksetup", ["-listallhardwareports"]);
    const blocks = stdout.split(/\n\n/);
    for (const block of blocks) {
      const deviceMatch = block.match(/Device:\s*(\S+)/);
      const nameMatch = block.match(/Hardware Port:\s*(.+)/);
      if (deviceMatch && nameMatch && deviceMatch[1] === iface) {
        return nameMatch[1].trim();
      }
    }
  } catch { /* fall through */ }
  return iface;
}

/**
 * Get the IPv4 address for a given interface via `ifconfig`.
 */
export async function getInterfaceIP(iface: string): Promise<string> {
  if (!isValidIfaceName(iface)) return "N/A";
  try {
    const { stdout } = await exec("ifconfig", [iface]);
    const match = stdout.match(/inet\s+(\d+\.\d+\.\d+\.\d+)/);
    return match ? match[1] : "N/A";
  } catch {
    return "N/A";
  }
}

/**
 * Ping a host once and return round-trip time in ms, or -1 on failure.
 */
export async function ping(host: string): Promise<number> {
  if (!isValidHost(host)) return -1;
  try {
    const { stdout } = await exec("ping", ["-c", "1", "-W", "1", host], {
      timeout: 3000,
    });
    // "round-trip min/avg/max/stddev = 5.123/5.123/5.123/0.000 ms"
    const match = stdout.match(
      /round-trip\s+min\/avg\/max\/stddev\s*=\s*([\d.]+)\/([\d.]+)\/([\d.]+)/
    );
    if (match) {
      return parseFloat(match[2]); // avg
    }
    // Alternative: "time=5.12 ms"
    const altMatch = stdout.match(/time[=<]([\d.]+)\s*ms/);
    return altMatch ? parseFloat(altMatch[1]) : -1;
  } catch {
    return -1;
  }
}

/**
 * Detect the primary network interface (the one with a default route).
 */
export async function getPrimaryInterface(): Promise<string> {
  try {
    const { stdout } = await exec("route", ["-n", "get", "default"]);
    const match = stdout.match(/interface:\s*(\S+)/);
    return match ? match[1] : "en0";
  } catch {
    return "en0";
  }
}
