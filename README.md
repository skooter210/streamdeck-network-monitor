# Network Monitor for Elgato Stream Deck

Real-time network traffic monitor plugin for Elgato Stream Deck and Stream Deck+.

## Features

- **Live download/upload speeds** with adaptive dot-bar indicators
- **Latency monitoring** via ICMP ping with min/avg/max stats
- **Session statistics** — total bytes transferred and peak speeds
- **Stream Deck+ support** — LCD touch strip with bar graphs, dial rotation to switch interfaces, tap to cycle modes
- **Multi-interface** — auto-detects active interfaces; cycle with button press or dial rotation
- **Adaptive scaling** — bars scale independently per direction based on a rolling 5-minute peak window, so both upload and download activity is always visible

## Requirements

- macOS 13+
- Stream Deck software 6.9+
- Node.js 20 (bundled by Stream Deck SDK)

## Building

The project uses Docker for reproducible builds:

```bash
# Build the plugin
docker compose run --rm build

# Install to Stream Deck (builds + restarts plugin)
make restart
```

## Configuration

In the Stream Deck property inspector you can set:

| Setting | Default | Description |
|---------|---------|-------------|
| Poll Interval | 2s | How often to sample network stats |
| Preferred Interface | Auto | Lock to a specific interface or auto-detect |
| Ping Host | 8.8.8.8 | Target for latency measurements |
| Unit Preference | Auto | Force KB/s or MB/s, or auto-select |

## Modes (Stream Deck+)

Tap the touch strip to cycle through modes:

1. **Speed** — live download/upload with bar graphs
2. **Latency** — ping RTT with min/avg/max
3. **Session Stats** — cumulative bytes and peak speeds

Long-touch resets session counters.

## Keypad Controls

- **Short press** — cycle to next network interface
- **Long press** — reset to primary (default route) interface

## Project Structure

```
src/
  plugin.ts              # Entry point
  network-stats.ts       # macOS network data collection (netstat, ifconfig, ping)
  actions/
    network-monitor.ts   # Main action: display, polling, input handling
com.cmoss.network-monitor.sdPlugin/
  manifest.json          # Plugin manifest
  layouts/               # Stream Deck+ LCD layouts
  ui/                    # Property inspector HTML
```

## License

MIT
