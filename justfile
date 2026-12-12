# Development tasks for the just-lint extension. `just --list` shows them all.

# Install dependencies
setup:
    npm ci --no-audit --no-fund

# Compile and run the tests
test:
    npm test

# Package the extension as a .vsix
package: test
    npx vsce package --no-dependencies

# Lint this justfile's recipes with just-shellcheck
lint-justfile:
    just-shellcheck '{{justfile()}}'
