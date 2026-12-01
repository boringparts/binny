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

variable "BINNY_ARTICLE_OPENAI_IMAGE" {
  default = "binny/openai:local"
}

variable "BINNY_ARTICLE_ANTHROPIC_IMAGE" {
  default = "binny/anthropic:local"
}

variable "BINNY_ARTICLE_GOOGLE_IMAGE" {
  default = "binny/google:local"
}

variable "BINNY_ARTICLE_HUGGINGFACE_IMAGE" {
  default = "binny/huggingface:local"
}

variable "BINNY_ARTICLE_MISTRAL_IMAGE" {
  default = "binny/mistral:local"
}

variable "BINNY_DOCUMENT_DEEPSEEK_IMAGE" {
  default = "binny/deepseek:local"
}

variable "BINNY_DOCUMENT_QWEN_IMAGE" {
  default = "binny/qwen:local"
}

variable "BINNY_DOCUMENT_KIMI_IMAGE" {
  default = "binny/kimi:local"
}

variable "BINNY_DOCUMENT_MINIMAX_IMAGE" {
  default = "binny/minimax:local"
}

variable "BINNY_DOCUMENT_QODER_IMAGE" {
  default = "binny/qoder:local"
}

variable "BINNY_LINUXDO_IMAGE" {
  default = "binny/linuxdo:local"
}

variable "BINNY_ITHOME_IMAGE" {
  default = "binny/ithome:local"
}

variable "BINNY_36KR_IMAGE" {
  default = "binny/36kr:local"
}

variable "BINNY_CNBETA_IMAGE" {
  default = "binny/cnbeta:local"
}

variable "BINNY_SINA_TECH_IMAGE" {
  default = "binny/sina-tech:local"
}

variable "BINNY_CNBC_TECH_IMAGE" {
  default = "binny/cnbc-tech:local"
}

variable "BINNY_META_IMAGE" {
  default = "binny/meta:local"
}

variable "BINNY_ARXIV_IMAGE" {
  default = "binny/arxiv:local"
}

variable "BINNY_GITHUB_RELEASES_IMAGE" {
  default = "binny/github-releases:local"
}

variable "BINNY_SEC_EDGAR_IMAGE" {
  default = "binny/sec-edgar:local"
}

variable "BINNY_BIS_IMAGE" {
  default = "binny/bis:local"
}

variable "BINNY_EU_AI_ACT_IMAGE" {
  default = "binny/eu-ai-act:local"
}

variable "BINNY_CISA_KEV_IMAGE" {
  default = "binny/cisa-kev:local"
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
    "adapter-openai",
    "adapter-anthropic",
    "adapter-google",
    "adapter-huggingface",
    "adapter-mistral",
    "adapter-deepseek",
    "adapter-qwen",
    "adapter-kimi",
    "adapter-minimax",
    "adapter-qoder",
    "adapter-linuxdo",
    "adapter-ithome",
    "adapter-36kr",
    "adapter-cnbeta",
    "adapter-sina-tech",
    "adapter-cnbc-tech",
    "adapter-meta",
    "adapter-arxiv",
    "adapter-github-releases",
    "adapter-sec-edgar",
    "adapter-bis",
    "adapter-eu-ai-act",
    "adapter-cisa-kev",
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

target "adapter-openai" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/openai/Dockerfile"
  tags       = [BINNY_ARTICLE_OPENAI_IMAGE]
}

target "adapter-anthropic" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/anthropic/Dockerfile"
  tags       = [BINNY_ARTICLE_ANTHROPIC_IMAGE]
}

target "adapter-google" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/google/Dockerfile"
  tags       = [BINNY_ARTICLE_GOOGLE_IMAGE]
}

target "adapter-huggingface" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/huggingface/Dockerfile"
  tags       = [BINNY_ARTICLE_HUGGINGFACE_IMAGE]
}

target "adapter-mistral" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/mistral/Dockerfile"
  tags       = [BINNY_ARTICLE_MISTRAL_IMAGE]
}

target "adapter-deepseek" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/deepseek/Dockerfile"
  tags       = [BINNY_DOCUMENT_DEEPSEEK_IMAGE]
}

target "adapter-qwen" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/qwen/Dockerfile"
  tags       = [BINNY_DOCUMENT_QWEN_IMAGE]
}

target "adapter-kimi" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/kimi/Dockerfile"
  tags       = [BINNY_DOCUMENT_KIMI_IMAGE]
}

target "adapter-minimax" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/minimax/Dockerfile"
  tags       = [BINNY_DOCUMENT_MINIMAX_IMAGE]
}

target "adapter-qoder" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/qoder/Dockerfile"
  tags       = [BINNY_DOCUMENT_QODER_IMAGE]
}

target "adapter-linuxdo" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/linuxdo/Dockerfile"
  platforms  = ["linux/amd64"]
  tags       = [BINNY_LINUXDO_IMAGE]
}

target "adapter-ithome" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/ithome/Dockerfile"
  tags       = [BINNY_ITHOME_IMAGE]
}

target "adapter-36kr" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/36kr/Dockerfile"
  tags       = [BINNY_36KR_IMAGE]
}

target "adapter-cnbeta" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/cnbeta/Dockerfile"
  tags       = [BINNY_CNBETA_IMAGE]
}

target "adapter-sina-tech" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/sina-tech/Dockerfile"
  tags       = [BINNY_SINA_TECH_IMAGE]
}

target "adapter-cnbc-tech" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/cnbc-tech/Dockerfile"
  tags       = [BINNY_CNBC_TECH_IMAGE]
}

target "adapter-meta" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/meta/Dockerfile"
  tags       = [BINNY_META_IMAGE]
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

target "adapter-sec-edgar" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/sec-edgar/Dockerfile"
  tags       = [BINNY_SEC_EDGAR_IMAGE]
}

target "adapter-bis" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/bis/Dockerfile"
  tags       = [BINNY_BIS_IMAGE]
}

target "adapter-eu-ai-act" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/eu-ai-act/Dockerfile"
  tags       = [BINNY_EU_AI_ACT_IMAGE]
}

target "adapter-cisa-kev" {
  inherits   = ["_common"]
  dockerfile = "source-adapters/cisa-kev/Dockerfile"
  tags       = [BINNY_CISA_KEV_IMAGE]
}
