.PHONY: install uninstall

# Build and link this checkout as the global `har` (replaces a released one).
install:
	npm run build
	npm install -g . --ignore-scripts --no-audit --no-fund

# Back to the release: npm install -g @osfactory/har
uninstall:
	npm uninstall -g @osfactory/har
