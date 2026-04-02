SDPLUGIN = com.cmoss.network-monitor.sdPlugin

.PHONY: build watch install link unlink restart clean

# Build TypeScript via Docker
build:
	docker compose run --rm build

# Watch for TS changes and rebuild via Docker
watch:
	docker compose run --rm watch

# Install dependencies locally (for IDE support)
install:
	npm install

# Link the .sdPlugin into Stream Deck's plugin directory
link:
	ln -sf "$(PWD)/$(SDPLUGIN)" \
		"$(HOME)/Library/Application Support/com.elgato.StreamDeck/Plugins/$(SDPLUGIN)"

# Remove the symlink
unlink:
	rm -f "$(HOME)/Library/Application Support/com.elgato.StreamDeck/Plugins/$(SDPLUGIN)"

# Restart the plugin (kill the node process; Stream Deck will auto-relaunch it)
restart:
	@pkill -f "com.cmoss.network-monitor" 2>/dev/null || true
	@echo "Plugin process killed — Stream Deck will relaunch it automatically."

# Clean build artifacts
clean:
	rm -rf $(SDPLUGIN)/bin
	rm -rf $(SDPLUGIN)/logs
	rm -rf node_modules
