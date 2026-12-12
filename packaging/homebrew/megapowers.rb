# Homebrew tap formula template for the unified megapowers CLI.
# Release automation fills in the version and release archive SHA256 checksums
# when publishing to homebrew-tap.
class Megapowers < Formula
  desc "Unified software factory CLI and enforcement companion for coding agents"
  homepage "https://github.com/lawzava/megapowers"
  version "0.62.0"
  license "MIT"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/lawzava/megapowers/releases/download/v#{version}/megapowers_#{version}_darwin_arm64.tar.gz"
      sha256 "REPLACE_WITH_DARWIN_ARM64_SHA256"
    else
      url "https://github.com/lawzava/megapowers/releases/download/v#{version}/megapowers_#{version}_darwin_amd64.tar.gz"
      sha256 "REPLACE_WITH_DARWIN_AMD64_SHA256"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "https://github.com/lawzava/megapowers/releases/download/v#{version}/megapowers_#{version}_linux_arm64.tar.gz"
      sha256 "REPLACE_WITH_LINUX_ARM64_SHA256"
    else
      url "https://github.com/lawzava/megapowers/releases/download/v#{version}/megapowers_#{version}_linux_amd64.tar.gz"
      sha256 "REPLACE_WITH_LINUX_AMD64_SHA256"
    end
  end

  def install
    bin.install "megapowers"
  end

  test do
    assert_match "megapowers #{version}", shell_output("#{bin}/megapowers version")
  end
end
