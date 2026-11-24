BUN ?= bun
SWIFT ?= swift
SWIFT_FLAGS ?= --disable-sandbox

ifneq ($(strip $(DEVELOPER_DIR)),)
export DEVELOPER_DIR
endif

.PHONY: test run engine
test:
	@result=0; (cd engine && $(BUN) test --no-env-file) || result=1; \
	(cd shell && if platform=$$(xcrun --sdk macosx --show-sdk-platform-path 2>/dev/null) && \
		$(SWIFT) -F "$$platform/Developer/Library/Frameworks" -e 'import XCTest' >/dev/null 2>&1; then \
		$(SWIFT) test $(SWIFT_FLAGS); \
	elif $(SWIFT) -e 'import XCTest' >/dev/null 2>&1; then \
		$(SWIFT) test $(SWIFT_FLAGS); \
	else \
		$(SWIFT) run $(SWIFT_FLAGS) PromptTabSelfCheck; status=$$?; \
		echo 'XCTest unavailable, ran self-check'; exit $$status; \
	fi) || result=1; exit $$result

run:
	cd shell && PROMPT_TAB_ENGINE="$(CURDIR)/engine/src/index.ts" $(SWIFT) run $(SWIFT_FLAGS) PromptTab

engine:
	cd engine && $(BUN) --no-env-file src/index.ts
