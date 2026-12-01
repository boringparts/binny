# Root package.json is passed via `--file package.json` and binds these variables.
variable "devEngines" {
  default = {}
}

variable "packageManager" {
  default = ""
}

variable "BINNY_IMAGE" {
  default = "binny/server:local"
}

variable "BINNY_TEST_LIGHTWEIGHT_IMAGE" {
  default = "binny/lightweight-fixture:local"
}

variable "BINNY_TEST_CONFIGURATION_IMAGE" {
  default = "binny/configuration-fixture:local"
}

variable "BINNY_TEST_RUNNER_IMAGE" {
  default = "binny/runner-fixture:local"
}

variable "BINNY_TEST_RUNNER_SCHEMA_IMAGE" {
  default = "binny/runner-schema-fixture:local"
}

variable "BINNY_TEST_LIGHTWEIGHT_RESOURCE_IMAGE" {
  default = "binny/lightweight-resource-fixture:local"
}

variable "BINNY_TEST_BROWSER_IMAGE" {
  default = "binny/source-adapter-browser-session-fixture:browser-v1"
}

variable "BINNY_TEST_VNC_VIEWER_IMAGE" {
  default = "binny/vnc-viewer-fixture:local"
}

variable "BINNY_RSS_IMAGE" {
  default = "binny/rss:local"
}

variable "BINNY_ARXIV_IMAGE" {
  default = "binny/arxiv:local"
}

variable "BINNY_GITHUB_RELEASES_IMAGE" {
  default = "binny/github-releases:local"
}

function "node_version" {
  params = []
  result = devEngines.runtime.version
}

function "pnpm_version" {
  params = []
  result = split("+", trimprefix(packageManager, "pnpm@"))[0]
}

group "default" {
  targets = [
    "server",
    "runtime-lightweight",
    "runtime-browser",
    "runtime-protocol-fixture",
    "runtime-configuration-fixture",
    "runtime-manual-runs-fixture",
    "runtime-schema-fixture",
    "runtime-vnc-viewer-fixture",
    "adapter-lightweight-resource-fixture",
    "adapter-browser-session-fixture",
    "adapter-rss",
    "adapter-arxiv",
    "adapter-github-releases",
  ]
}

target "_common" {
  context = "."
  contexts = {
    node-bookworm-slim = "docker-image://node:${node_version()}-bookworm-slim"
    pnpm-release       = "docker-image://ghcr.io/pnpm/pnpm:${pnpm_version()}"
  }
}

target "server" {
  inherits   = ["_common"]
  dockerfile = "Dockerfile"
  tags       = [BINNY_IMAGE]
}

target "runtime-lightweight" {
  inherits   = ["_common"]
  dockerfile = "packages/source-adapter-runtime/Dockerfile.lightweight"
  tags       = ["binny/source-adapter-runtime:lightweight-v1"]
}

target "runtime-browser" {
  inherits   = ["_common"]
  dockerfile = "packages/source-adapter-runtime/Dockerfile.browser"
  platforms  = ["linux/amd64"]
  tags       = ["binny/source-adapter-runtime:browser-v1"]
}

target "runtime-protocol-fixture" {
  inherits   = ["_common"]
  dockerfile = "packages/source-adapter-runtime/Dockerfile.protocol-fixture"
  tags       = [BINNY_TEST_LIGHTWEIGHT_IMAGE]
}

target "runtime-configuration-fixture" {
  inherits   = ["_common"]
  dockerfile = "packages/source-adapter-runtime/Dockerfile.configuration-fixture"
  tags       = [BINNY_TEST_CONFIGURATION_IMAGE]
}

target "runtime-manual-runs-fixture" {
  inherits   = ["_common"]
  dockerfile = "packages/source-adapter-runtime/Dockerfile.manual-runs-fixture"
  tags       = [BINNY_TEST_RUNNER_IMAGE]
}

target "runtime-schema-fixture" {
  inherits   = ["_common"]
  dockerfile = "packages/source-adapter-runtime/Dockerfile.schema-fixture"
  tags       = [BINNY_TEST_RUNNER_SCHEMA_IMAGE]
}

target "runtime-vnc-viewer-fixture" {
  inherits   = ["_common"]
  dockerfile = "packages/source-adapter-runtime/Dockerfile.vnc-viewer-fixture"
  tags       = [BINNY_TEST_VNC_VIEWER_IMAGE]
}

target "adapter-lightweight-resource-fixture" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/lightweight-resource-fixture/Dockerfile"
  tags       = [BINNY_TEST_LIGHTWEIGHT_RESOURCE_IMAGE]
}

target "adapter-browser-session-fixture" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/browser-session-fixture/Dockerfile"
  platforms  = ["linux/amd64"]
  tags       = [BINNY_TEST_BROWSER_IMAGE]
}

target "adapter-rss" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/rss/Dockerfile"
  tags       = [BINNY_RSS_IMAGE]
}

target "adapter-arxiv" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/arxiv/Dockerfile"
  tags       = [BINNY_ARXIV_IMAGE]
}

target "adapter-github-releases" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/github-releases/Dockerfile"
  tags       = [BINNY_GITHUB_RELEASES_IMAGE]
}
