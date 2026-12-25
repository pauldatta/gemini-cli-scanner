# gemini-cli-scanner v4.0.0 - Task shortcuts via Make
# Usage: run `make` for the interactive TUI or `make help` for commands

.DEFAULT_GOAL := tui
.PHONY: help tui scan scan-full scan-repos scan-all doctor doctor-apply dashboard report docs-build test version install link clean

# Colors
CYAN  := \033[36m
GREEN := \033[32m
YELLOW := \033[33m
RESET := \033[0m
BOLD  := \033[1m

tui: ## Launch interactive TUI
	@node tui.js

help: ## Show available Make commands
	@echo ""
	@echo "$(BOLD)gemini-cli-scanner v4.0.0$(RESET) - Audit your AI coding environment"
	@echo ""
	@echo "$(BOLD)Commands:$(RESET)"
	@grep -E '^[a-zA-Z_-]+:.*##' $(MAKEFILE_LIST) | sort | \
		awk 'BEGIN {FS = ":.*## "}; {printf "  $(CYAN)make %-14s$(RESET) %s\n", $$1, $$2}'
	@echo ""
	@echo "$(BOLD)Examples:$(RESET)"
	@echo "  $(GREEN)make scan$(RESET)                          Quick scan (skip skill suggestions, no API key)"
	@echo "  $(GREEN)make scan-full$(RESET)                     Full scan with AI skill suggestions"
	@echo "  $(GREEN)make scan-all$(RESET)                      Emit JSON, Markdown, SARIF, and HTML reports"
	@echo "  $(GREEN)make scan-repos d=~/Code/my-app$(RESET)    Scan with code repos"
	@echo "  $(GREEN)make doctor$(RESET)                        Run environment hygiene checks (dry-run)"
	@echo "  $(GREEN)make dashboard$(RESET)                     Launch Team Dashboard on 127.0.0.1:3847"
	@echo ""

scan: ## Quick scan (skip skill suggestions, no API key)
	@node scanner.js --skip-suggestions --output-dir ./scan-results
	@echo "\n$(GREEN)Results in ./scan-results/$(RESET)"

scan-full: ## Full scan with AI skill suggestions (needs API key or GCP project)
	@node scanner.js --output-dir ./scan-results
	@echo "\n$(GREEN)Results in ./scan-results/$(RESET)"

scan-all: ## Scan and write JSON, Markdown, SARIF 2.1.0, and HTML reports
	@node scanner.js --skip-suggestions --format all --output-dir ./scan-results
	@echo "\n$(GREEN)Reports in ./scan-results/$(RESET)"

scan-repos: ## Scan with code repos (usage: make scan-repos d=~/Code/project)
	@if [ -z "$(d)" ]; then \
		echo "$(YELLOW)Usage: make scan-repos d=~/Code/project-a$(RESET)"; \
		echo "       make scan-repos d=\"~/Code/proj-a ~/Code/proj-b\""; \
		exit 1; \
	fi
	@node scanner.js --output-dir ./scan-results --repos $(d)
	@echo "\n$(GREEN)Results in ./scan-results/$(RESET)"

doctor: ## Run environment doctor checks (dry-run)
	@node scanner.js doctor --skip-update-check

doctor-apply: ## Apply safe non-destructive doctor fixes (with .bak backups)
	@node scanner.js doctor --apply --skip-update-check

dashboard: ## Launch local Team Scanner Dashboard (127.0.0.1:3847)
	@node scanner.js dashboard

test: ## Run zero-dependency test suite
	@node --test test/*.test.js

docs-build: ## Build VitePress documentation site
	@cd docs && npm ci && npm run docs:build

version: ## Show scanner version
	@node scanner.js --version

install: ## Install as Gemini CLI extension
	@gemini extensions install .
	@echo "$(GREEN)Installed. Try /scan in Gemini CLI.$(RESET)"

link: ## Symlink for development (live edits)
	@gemini extensions link .
	@echo "$(GREEN)Linked for development.$(RESET)"

report: ## Open the latest HTML or Markdown report (macOS, Linux, Windows)
	@TARGET=""; \
	if [ -f ./scan-results/gemini-env-report.html ]; then \
		TARGET="./scan-results/gemini-env-report.html"; \
	elif [ -f ./scan-results/gemini-env-report.md ]; then \
		TARGET="./scan-results/gemini-env-report.md"; \
	fi; \
	if [ -z "$$TARGET" ]; then \
		echo "$(YELLOW)No report found. Run 'make scan' first.$(RESET)"; \
		exit 1; \
	fi; \
	if command -v open >/dev/null 2>&1; then \
		open "$$TARGET"; \
	elif command -v xdg-open >/dev/null 2>&1; then \
		xdg-open "$$TARGET"; \
	elif command -v cmd.exe >/dev/null 2>&1; then \
		cmd.exe /c start "" "$$TARGET"; \
	else \
		echo "Report ready at $$TARGET"; \
	fi

clean: ## Remove scan results
	@rm -rf ./scan-results
	@echo "$(GREEN)Cleaned scan-results/$(RESET)"
