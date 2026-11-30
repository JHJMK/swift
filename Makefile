GO   := go
MYGO := $(GO) tool mygo

# Target of make build: a GOOS/GOARCH pair, or comma separated pairs, or
# web. Defaults to the machine's own.
PLATFORM ?= $(shell $(GO) env GOOS)/$(shell $(GO) env GOARCH)

# Platforms of make build-all: one universal macOS app (Intel and Apple
# chips) and one Windows amd64 executable.
BUILD_ALL_PLATFORMS ?= darwin/universal,windows/amd64

# Go files outside the generated build output.
FILES := $(shell find . -name '*.go' -not -path './.mygo/*' -not -path './build/*' -not -path './vendor/*')

.PHONY: dev run web build build-all all test vet fmt check clean

dev: ## 开发模式：构建并启动原生 app，改代码自动重启
	$(MYGO) dev

run: ## 直接运行一次（Ctrl+C 结束）
	$(GO) run .

web: ## 在浏览器里开发（wasm，http://localhost:5174）
	$(MYGO) dev -web

build: ## 打包到 build/（make build PLATFORM=linux/amd64,windows/amd64）
	$(MYGO) build -platform "$(PLATFORM)" $(ARGS)

build-all: ## 打包 macOS（通用）和 Windows（make build-all）
	$(MYGO) build -platform "$(BUILD_ALL_PLATFORMS)" $(ARGS)

all: build-all ## build-all 的别名（make all）

test:
	$(GO) test ./...

vet:
	$(GO) vet ./...
	$(MYGO) vet .

fmt:
	$(GO) fmt ./...

check: ## 格式、vet、测试全跑一遍
	@test -z "$$(gofmt -l $(FILES))" || { gofmt -l $(FILES); echo "以上文件未 gofmt"; exit 1; }
	$(GO) vet ./...
	$(MYGO) vet .
	$(GO) test ./...

clean:
	rm -rf build .mygo
