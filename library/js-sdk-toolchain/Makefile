
ifneq ($(CI), true)
LOCAL_ARG = --local --verbose --diagnostics
endif

PROTOBUF_VERSION = 3.20.1
# the sha256 of each release archive install-protobuf takes (its bin/protoc is the one Maven Central
# publishes as com.google.protobuf:protoc:3.20.1 for that platform)
ifeq ($(OS),Windows_NT)
PROTOBUF_ZIP = protoc-$(PROTOBUF_VERSION)-win64.zip
PROTOBUF_SHA256 = 897bf86b9c989f91c4171c7f99e3886fedfceb077a94dd150f1401cfe922cd46
else ifeq ($(shell uname),Darwin)
PROTOBUF_ZIP = protoc-$(PROTOBUF_VERSION)-osx-x86_64.zip
PROTOBUF_SHA256 = b4f36b18202d54d343a66eebc9f8ae60809a2a96cc2d1b378137550bbe4cf33c
else
ifeq ($(shell arch),aarch64)
PROTOBUF_ZIP = protoc-$(PROTOBUF_VERSION)-linux-aarch_64.zip
PROTOBUF_SHA256 = 8a5a51876259f934cd2acc2bc59dba0e9a51bd631a5c37a4b9081d6e4dbc7591
else
PROTOBUF_ZIP = protoc-$(PROTOBUF_VERSION)-linux-x86_64.zip
PROTOBUF_SHA256 = 3a0e900f9556fbcac4c3a913a00d07680f0fdf6b990a341462d822247b265562
endif
endif

# Set SDK_PROTOC to generate with an installed protoc: a name on PATH (the Nix shell's `protoc`,
# or brew's on a Mac without Rosetta) or a path; it is resolved to an absolute path and exported
# for the TS generators. The shell resolves it, not make's abspath, which splits a path at a space
# (C:/Program Files/...). Not PROTOC, which prost reads for the Rust crates. sdk.yml leaves it
# unset and install-protobuf downloads 3.20.1, so generated code in a PR comes from that version.
# (protoc.exe on Windows: make looks for the file by its whole name)
ifeq ($(OS),Windows_NT)
PROTOC_DOWNLOADED = node_modules/.bin/protobuf/bin/protoc.exe
else
PROTOC_DOWNLOADED = node_modules/.bin/protobuf/bin/protoc
endif
ifdef SDK_PROTOC
SDK_PROTOC_RESOLVED := $(shell command -v "$(SDK_PROTOC)")
ifeq ($(SDK_PROTOC_RESOLVED),)
$(error SDK_PROTOC=$(SDK_PROTOC) is not an executable on PATH or a path to one)
endif
ifeq ($(OS),Windows_NT)
# Git Bash answers /c/dir/protoc: make and node need the Windows form of the path, with the file's own name
SDK_PROTOC_RESOLVED := $(shell p="$(SDK_PROTOC_RESOLVED)"; test -f "$$p.exe" && p="$$p.exe"; cygpath -am "$$p")
else
SDK_PROTOC_RESOLVED := $(shell cd "$$(dirname "$(SDK_PROTOC_RESOLVED)")" && echo "$$(pwd)/$$(basename "$(SDK_PROTOC_RESOLVED)")")
endif
override SDK_PROTOC := $(SDK_PROTOC_RESOLVED)
export SDK_PROTOC
SDK_PROTOC_BIN = $(SDK_PROTOC)
else
SDK_PROTOC_BIN = $(PROTOC_DOWNLOADED)
endif
# the same file where make reads a list of files: a space in its path escaped
empty :=
SDK_PROTOC_FILE = $(subst $(empty) $(empty),\ ,$(SDK_PROTOC_BIN))
# protoc starts the plugin itself, the file --plugin names for it: pnpm's .cmd file on Windows, by a path cmd.exe reads
TS_PROTO_PLUGIN = protoc-gen-dcl_ts_proto=./node_modules/.bin/protoc-gen-dcl_ts_proto
ifeq ($(OS),Windows_NT)
TS_PROTO_PLUGIN = 'protoc-gen-dcl_ts_proto=node_modules\.bin\protoc-gen-dcl_ts_proto.cmd'
endif
SCENE_PROTO_FILES := $(wildcard node_modules/@dcl/protocol/proto/decentraland/kernel/apis/*.proto)
PBS_TS = $(SCENE_PROTO_FILES:node_modules/@dcl/protocol/proto/decentraland/kernel/apis/%.proto=scripts/rpc-api-generation/src/proto/%.gen.ts)
# pnpm's entries in node_modules/.bin are shell scripts beside .cmd files. make for Windows starts a recipe line
# that needs no shell by itself and can start neither by this path, so there the line names sh.
ifeq ($(OS),Windows_NT)
BIN = sh node_modules/.bin
else
BIN = node_modules/.bin
endif
OXLINT = $(BIN)/oxlint
LINT_DIRS = packages/@dcl/ecs packages/@dcl/sdk packages/@dcl/sdk-commands packages/@dcl/react-ecs test scripts
# what the lint rules read; the generated and built files stay out, as in .oxlintrc.json
LINT_FORMAT = "{packages/@dcl/{ecs,sdk,sdk-commands,react-ecs},test,scripts}/**/*.{ts,tsx,mts}" \
	"!**/*.gen.ts" "!**/*.d.ts" "!packages/@dcl/sdk/{internal,testing}/**" "!test/sdk/simple-scene/**"
SYNC_PACK = $(BIN)/syncpack
JEST = $(BIN)/jest
# library/hashing is a pnpm package; a machine with pnpm on its PATH can pass PNPM=pnpm
PNPM ?= corepack pnpm@12.21.0
export PNPM

# this DEVELOPER_MODE is important to not send developer's events to the same segment
# stream as the production ones. Look for it's usage on the analytics component
export DEVELOPER_MODE=true

install:
	cd ../protocol && $(PNPM) install --frozen-lockfile --ignore-scripts && $(PNPM) exec bash scripts/generate.sh
	$(PNPM) install --frozen-lockfile --ignore-scripts
	$(MAKE) sync-deps
	$(PNPM) --filter @dcl/hashing run build
	node ../../tooling/check-local-hashing.mjs packages/@dcl/sdk-commands
ifndef SDK_PROTOC
	test -x "$(PROTOC_DOWNLOADED)" || $(MAKE) install-protobuf
endif

lint:
	$(OXLINT) $(LINT_DIRS)
	$(PNPM) exec prettier --check $(LINT_FORMAT)

sync-deps:
	$(SYNC_PACK) format --config .syncpackrc.json --source "packages/*/package.json" --source "package.json"
	$(SYNC_PACK) fix-mismatches --config .syncpackrc.json --source "packages/*/package.json" --source "package.json"

lint-packages:
	$(SYNC_PACK) list-mismatches --config .syncpackrc.json  --source "packages/*/package.json" --source "package.json"
	$(SYNC_PACK) format --config .syncpackrc.json  --source "packages/*/package.json" --source "package.json"

lint-fix: sync-deps
	$(OXLINT) --fix $(LINT_DIRS)
	$(PNPM) exec prettier --write $(LINT_FORMAT)

test:
	$(JEST) --detectOpenHandles --forceExit --colors test/

test-cli:
	@rm -rf tmp
	@mkdir -p tmp/scene
	cd tmp/scene; $(CURDIR)/packages/@dcl/sdk-commands/dist/index.js init

test-file:
	$(JEST) --detectOpenHandles --colors --runTestsByPath $(FILE)

init-test-scene:
	git clone https://github.com/decentraland/sdk7-scene-template test-scene
	cd test-scene && npm i ./../packages/@dcl/sdk  && npm i ./../packages/@dcl/sdk-commands  && npm i ./../packages/@dcl/js-runtime

format:
	$(PNPM) exec prettier --write "**/*.{js,ts,tsx,mts,json}" --loglevel=error

# node checks the archive: it is there wherever the SDK installs, where sha256sum and shasum may not be
install-protobuf:
	curl -fSL --retry 5 --retry-delay 2 --retry-all-errors -o $(PROTOBUF_ZIP) https://github.com/protocolbuffers/protobuf/releases/download/v$(PROTOBUF_VERSION)/$(PROTOBUF_ZIP)
	node -e "const [file, want] = process.argv.slice(1); const got = require('crypto').createHash('sha256').update(require('fs').readFileSync(file)).digest('hex'); if (got !== want) { console.error(file + ': sha256 ' + got + ', expected ' + want); process.exit(1) }" $(PROTOBUF_ZIP) $(PROTOBUF_SHA256) \
		|| { rm -f $(PROTOBUF_ZIP); exit 1; }
	unzip -o $(PROTOBUF_ZIP) -d node_modules/.bin/protobuf
	rm $(PROTOBUF_ZIP)
	chmod +x $(PROTOC_DOWNLOADED)

build:
	make clean
	$(JEST) --detectOpenHandles --colors --runInBand --runTestsByPath scripts/build.spec.ts

prepare:
	$(JEST) --detectOpenHandles --colors --runInBand --runTestsByPath scripts/prepare.spec.ts

scripts/rpc-api-generation/src/proto/%.gen.ts: node_modules/@dcl/protocol/proto/decentraland/kernel/apis/%.proto $(SDK_PROTOC_FILE)
	@"$(SDK_PROTOC_BIN)"  \
			--plugin=$(TS_PROTO_PLUGIN) \
			--dcl_ts_proto_opt=esModuleInterop=true,returnObservable=false,outputServices=generic-definitions \
			--dcl_ts_proto_opt=fileSuffix=.gen \
			--dcl_ts_proto_opt=onlyTypes=true \
			--dcl_ts_proto_out="$(CURDIR)/scripts/rpc-api-generation/src/proto" \
			-I="$(CURDIR)/scripts/rpc-api-generation/src/proto" \
			-I="$(CURDIR)/node_modules/@dcl/protocol/proto/" \
			"$(CURDIR)/node_modules/@dcl/protocol/proto/decentraland/kernel/apis/$*.proto";

compile_apis: ${PBS_TS}

deep-clean-and-snapshot:
	git clean -fxd
	make install
	make lint-fix
	make build
	make update-snapshots

.PHONY: build test install deep-clean-and-snapshot update-snapshots lint-packages

deep-clean:
	rm -rf node_modules/ \
		packages/@dcl/ecs/node_modules/ \
		packages/@dcl/react-ecs/node_modules/ \
		packages/@dcl/sdk/node_modules/ \
		packages/@dcl/sdk-commands/node_modules \
	make clean

update-snapshots: export UPDATE_SNAPSHOTS=true
update-snapshots: build test

clean:
	@echo "> Cleaning all folders"
	@rm -rf coverage/
	@rm -rf packages/@dcl/sdk/*.js packages/@dcl/sdk/*.d.ts packages/@dcl/sdk/internal packages/@dcl/sdk/testing
	@rm -rf packages/@dcl/ecs/dist/ packages/@dcl/sdk/dist/
	@rm -rf packages/@dcl/sdk-commands/dist packages/@dcl/sdk-commands/src/generated
	@rm -rf packages/@dcl/ecs/src/components/generated/ packages/@dcl/ecs/temp/
	@rm -rf packages/@dcl/js-runtime/apis.d.ts
	@rm -rf packages/@dcl/react-ecs/dist/ packages/@dcl/react-ecs/src/generated/ packages/@dcl/react-ecs/temp/
	@rm -rf packages/@dcl/sdk/package-lock.json packages/@dcl/sdk/types/env/ packages/@dcl/sdk/types/rpc-modules/
	@rm -rf scripts/rpc-api-generation/src/modules/ scripts/rpc-api-generation/src/proto/
	@rm -rf test/build-ecs/fixtures/dcl-test-lib-integration/bin/ test/build-ecs/fixtures/dcl-test-lib-integration/node_modules/
	@rm -rf test/build-ecs/fixtures/ecs7-scene/bin/ test/build-ecs/fixtures/ecs7-scene/node_modules/
	@rm -rf test/build-ecs/fixtures/simple-scene-with-bundled/bin/ test/build-ecs/fixtures/simple-scene-with-bundled/node_modules/
	@rm -rf test/build-ecs/fixtures/simple-scene-with-library/bin/ test/build-ecs/fixtures/simple-scene-with-library/node_modules/
	@rm -rf test/build-ecs/fixtures/simple-scene/bin/ test/build-ecs/fixtures/simple-scene/node_modules/
	@rm -rf test/ecs/snippets/dist/
