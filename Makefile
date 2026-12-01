SHELL := /usr/bin/env bash
.DEFAULT_GOAL := help

ROOT_DIR := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
PROTO_DIR := $(ROOT_DIR)/proto
PROTO_FILES := $(sort $(wildcard $(PROTO_DIR)/aegis/v1/*.proto))

AGENT_DIR := $(ROOT_DIR)/agent-rust
HUB_DIR := $(ROOT_DIR)/hub-go
UI_DIR := $(ROOT_DIR)/ui

GO_GEN_DIR := $(HUB_DIR)/gen
TS_GEN_DIR := $(UI_DIR)/packages/core/src/gen

GOPATH_BIN := $(shell go env GOPATH 2>/dev/null)/bin
TS_PROTO_PLUGIN := $(firstword $(wildcard $(UI_DIR)/node_modules/.bin/protoc-gen-ts_proto) $(shell command -v protoc-gen-ts_proto 2>/dev/null))
PNPM_DIR := $(dir $(firstword $(shell command -v pnpm 2>/dev/null) $(wildcard $(HOME)/.hermes/tools/pnpm-*/pnpm)))

export PATH := $(GOPATH_BIN):$(UI_DIR)/node_modules/.bin:$(PNPM_DIR):$(PATH)

PROTOC := $(shell command -v protoc 2>/dev/null)
BUF := $(shell command -v buf 2>/dev/null)

.PHONY: help tools proto proto-check proto-go proto-rust proto-ts \
        build build-agent build-hub build-ctl build-ui build-ui-deploy \
        up up-backend up-ui docker-ui \
        test test-agent test-hub test-ui fmt clean

help: ## Show available targets
	@awk 'BEGIN {FS = ":.*##"; printf "\nAegis-Net Build System\n\nUsage:\n  make \033[36m<target>\033[0m\n\nTargets:\n"} /^[a-zA-Z0-9_-]+:.*?##/ { printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2 }' $(MAKEFILE_LIST)

tools: ## Install Go protobuf compiler plugins into GOPATH/bin
	@echo "==> Installing protoc-gen-go and protoc-gen-go-grpc..."
	go install google.golang.org/protobuf/cmd/protoc-gen-go@latest
	go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@latest
	@echo "==> Installed into $(GOPATH_BIN)"

proto-check: ## Validate Protobuf schemas with protoc
	@test -n "$(PROTOC)" || { echo "error: protoc not found in PATH"; exit 1; }
	@echo "==> Validating Protobuf contracts..."
	$(PROTOC) -I$(PROTO_DIR) --descriptor_set_out=/dev/null $(PROTO_FILES)
	@echo "==> Protobuf syntax and imports OK"

proto-go: proto-check ## Generate Go Protobuf and gRPC bindings
	@command -v protoc-gen-go >/dev/null 2>&1 || { echo "error: protoc-gen-go not found (run 'make tools')"; exit 1; }
	@command -v protoc-gen-go-grpc >/dev/null 2>&1 || { echo "error: protoc-gen-go-grpc not found (run 'make tools')"; exit 1; }
	@mkdir -p $(GO_GEN_DIR)
	@echo "==> Generating Go bindings -> $(GO_GEN_DIR)"
	$(PROTOC) -I$(PROTO_DIR) \
		--go_out=$(GO_GEN_DIR) --go_opt=paths=source_relative \
		--go-grpc_out=$(GO_GEN_DIR) --go-grpc_opt=paths=source_relative \
		$(PROTO_FILES)

proto-rust: proto-check ## Trigger Rust prost/tonic build script codegen
	@if [ -f "$(AGENT_DIR)/Cargo.toml" ]; then \
		echo "==> Compiling Rust Protobuf bindings via build.rs..."; \
		cd $(AGENT_DIR) && cargo check; \
	else \
		echo "==> Skipping proto-rust: $(AGENT_DIR)/Cargo.toml not initialized yet (Phase 2)"; \
	fi

proto-ts: proto-check ## Generate TypeScript Protobuf bindings for @aegis/core
	@if [ -n "$(TS_PROTO_PLUGIN)" ]; then \
		mkdir -p $(TS_GEN_DIR); \
		echo "==> Generating TypeScript bindings -> $(TS_GEN_DIR)"; \
		$(PROTOC) -I$(PROTO_DIR) \
			--plugin=protoc-gen-ts_proto=$(TS_PROTO_PLUGIN) \
			--ts_proto_out=$(TS_GEN_DIR) \
			--ts_proto_opt=esModuleInterop=true,outputServices=false,useOptionals=messages,forceLong=string \
			$(PROTO_FILES); \
	else \
		echo "==> Skipping proto-ts: protoc-gen-ts_proto not installed yet (Phase 5)"; \
	fi

proto: proto-go proto-rust proto-ts ## Compile Protobuf contracts for all languages

build-agent: ## Build Rust data-plane daemon (aegisd)
	cd $(AGENT_DIR) && cargo build --release

build-hub: ## Build Go control-plane daemon (aegis-hub)
	cd $(HUB_DIR) && go build -trimpath -o bin/aegis-hub ./cmd/aegis-hub

build-ctl: ## Build Go operator CLI (aegisctl)
	cd $(HUB_DIR) && go build -trimpath -o bin/aegisctl ./cmd/aegisctl

build-ui: ## Build Presentation Plane monorepo (@aegis/core, web, tui)
	cd $(UI_DIR) && pnpm -r build

build: build-agent build-hub build-ctl build-ui ## Build all planes

build-ui-deploy: ## Build standalone @aegis/web static bundle (optionally set VITE_AEGIS_HUB_URL)
	cd $(UI_DIR) && pnpm --filter @aegis/core build && pnpm --filter @aegis/web build

up: ## Run aegis-hub, aegisd, and web UI together in one command
	$(ROOT_DIR)/scripts/aegis-up.sh

up-backend: ## Run only backend planes (aegis-hub + aegisd) for separate UI hosting
	$(ROOT_DIR)/scripts/aegis-up.sh --backend-only

up-ui: ## Run standalone Web UI locally (set AEGIS_HUB_URL to point to remote hub)
	$(ROOT_DIR)/scripts/aegis-up.sh --ui-only

docker-ui: ## Build standalone deployable UI Docker image (aegis-web:latest)
	docker build -t aegis-web:latest $(UI_DIR)

test-agent: ## Run Rust unit/integration tests
	cd $(AGENT_DIR) && cargo test

test-hub: ## Run Go control-plane tests with race detector
	cd $(HUB_DIR) && go test -race ./...

test-ui: ## Run UI workspace tests
	cd $(UI_DIR) && pnpm -r test

test: test-agent test-hub test-ui ## Run all test suites

fmt: ## Format Rust, Go, and Proto files
	@if [ -f "$(AGENT_DIR)/Cargo.toml" ]; then cargo fmt --manifest-path $(AGENT_DIR)/Cargo.toml; fi
	@if [ -f "$(HUB_DIR)/go.mod" ]; then cd $(HUB_DIR) && gofmt -w .; fi

clean: ## Remove build artifacts and generated bindings
	rm -rf $(GO_GEN_DIR) $(TS_GEN_DIR) $(HUB_DIR)/bin
	@if [ -f "$(AGENT_DIR)/Cargo.toml" ]; then cargo clean --manifest-path $(AGENT_DIR)/Cargo.toml; fi
