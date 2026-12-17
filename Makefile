.DEFAULT_GOAL := test
BUN ?= $(shell command -v bun 2>/dev/null || for path in "$$HOME/.bun/bin/bun" /opt/homebrew/bin/bun; do if test -x "$$path"; then printf '%s\n' "$$path"; break; fi; done)
SWIFT ?= swift
SWIFT_FLAGS ?= --disable-sandbox
# A stable local identity keeps macOS permissions and Keychain access across
# rebuilds. Without it, every build looks like a new app to TCC. See `make cert`.
CERT_NAME ?= Prompt Tab Local Signing
SIGNING_KEYCHAIN ?= $(HOME)/Library/Keychains/prompttab-signing.keychain-db
SIGNING_PASSWORD_FILE ?= $(HOME)/Library/Application Support/PromptTab/signing/keychain-password
DETECTED_IDENTITY := $(shell security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(.*\)"/\1/p' | grep -Fx "$(CERT_NAME)" | head -n 1)
SIGN_IDENTITY ?= $(if $(DETECTED_IDENTITY),$(DETECTED_IDENTITY),-)
DEVELOPER_DIR ?= $(shell for app in /Applications/Xcode.app "$$HOME/Downloads/Xcode.app"; do if test -x "$$app/Contents/Developer/usr/bin/xcodebuild"; then printf '%s\n' "$$app/Contents/Developer"; break; fi; done)
APP := build/PromptTab.app

ifneq ($(strip $(DEVELOPER_DIR)),)
export DEVELOPER_DIR
endif

.PHONY: test run engine app require-bun reset-permissions cert sign-status unlock-signing

require-bun:
	@if test -z "$(BUN)" || ! command -v "$(BUN)" >/dev/null 2>&1; then \
	echo 'Bun not found in PATH, ~/.bun/bin, or /opt/homebrew/bin. Install Bun (see README.md) or set BUN=/path/to/bun.' >&2; exit 1; \
	fi

cert:
	@scripts/local-signing.sh "$(CERT_NAME)"

sign-status:
	@set -eu; \
	codesign --verify --deep --strict "$(APP)"; \
	identity=$$(codesign -dvv "$(APP)" 2>&1 | sed -n 's/^Authority=//p' | head -n 1); \
	printf 'identity: %s\n' "$${identity:-ad-hoc}"; \
	codesign -d -r- "$(APP)" 2>&1 | sed -n 's/^designated => /requirement: /p'

unlock-signing:
	@if test "$(SIGN_IDENTITY)" != "-" && test -f "$(SIGNING_PASSWORD_FILE)"; then \
	security unlock-keychain -p "$$(cat "$(SIGNING_PASSWORD_FILE)")" "$(SIGNING_KEYCHAIN)" >/dev/null 2>&1 || true; \
	fi

test: require-bun
	@result=0; bun=$$(command -v "$(BUN)"); (cd engine && "$$bun" test --no-env-file) || result=1; \
	(cd shell && if { "$(SWIFT)" -e 'import XCTest' || \
	{ platform=$$(xcrun --sdk macosx --show-sdk-platform-path) && \
	"$(SWIFT)" -F "$$platform/Developer/Library/Frameworks" -e 'import XCTest'; }; } >/dev/null 2>&1; then \
	PROMPT_TAB_TEST_BUN="$$bun" "$(SWIFT)" test $(SWIFT_FLAGS); \
	else \
	echo 'XCTest unavailable, running PromptTabSelfCheck'; \
	PROMPT_TAB_SELF_CHECK=1 PROMPT_TAB_TEST_BUN="$$bun" "$(SWIFT)" run $(SWIFT_FLAGS) PromptTabSelfCheck; \
	fi) || result=1; exit $$result

run: require-bun
	@bun=$$(command -v "$(BUN)"); cd shell && PROMPT_TAB_BUN="$$bun" \
	PROMPT_TAB_ENGINE="$(CURDIR)/engine/src/index.ts" "$(SWIFT)" run $(SWIFT_FLAGS) PromptTab

engine: require-bun
	@bun=$$(command -v "$(BUN)"); cd engine && "$$bun" --no-env-file src/index.ts

app: require-bun unlock-signing
	"$(SWIFT)" build --package-path shell $(SWIFT_FLAGS) -c release --product PromptTab
	@set -eu; \
	bin=$$("$(SWIFT)" build --package-path shell $(SWIFT_FLAGS) -c release --show-bin-path); \
	bun=$$(command -v "$(BUN)"); \
	stage="$(APP).staging"; \
	trap 'rm -rf "$$stage"' EXIT; \
	rm -rf "$$stage"; \
	mkdir -p "$$stage/Contents/MacOS" "$$stage/Contents/Helpers" "$$stage/Contents/Resources/engine/src"; \
	cp "$$bin/PromptTab" "$$stage/Contents/MacOS/PromptTab"; \
	cp shell/Info.plist "$$stage/Contents/Info.plist"; \
	cp engine/src/*.ts "$$stage/Contents/Resources/engine/src/"; \
	cp config.example.json "$$stage/Contents/Resources/"; \
	cp -R shell/Sources/PromptTab/Resources/*.lproj "$$stage/Contents/Resources/"; \
	cp shell/Sources/PromptTab/Resources/AppIcon.icns "$$stage/Contents/Resources/"; \
	"$$bun" build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
	--outfile "$$stage/Contents/Helpers/PromptTabEngine" engine/src/index.ts; \
	codesign --force --sign "$(SIGN_IDENTITY)" "$$stage/Contents/Helpers/PromptTabEngine"; \
	codesign --force --sign "$(SIGN_IDENTITY)" "$$stage"; \
	codesign --verify --deep --strict "$$stage"; \
	rm -rf "$(APP)"; \
	mv "$$stage" "$(APP)"; \
	printf '%s\n' "Built $(APP)"; \
	printf '%s\n' "Signed with: $(SIGN_IDENTITY)"; \
	codesign -d -r- "$(APP)" 2>&1 | sed -n 's/^designated => /Requirement: /p'; \
	if test "$(SIGN_IDENTITY)" = "-"; then \
	printf '%s\n' "WARNING: ad-hoc signature. Every rebuild invalidates macOS permissions and Keychain access."; \
	printf '%s\n' "         Run 'make cert' once, then authorize Prompt Tab one final time."; \
	fi

reset-permissions:
	tccutil reset Accessibility com.prompttab.app && tccutil reset ListenEvent com.prompttab.app
