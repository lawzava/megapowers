package main

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/lawzava/megapowers/internal/brand"
)

type cliTarget struct {
	goos     string
	goarch   string
	npmOS    string
	npmCPU   string
	archive  string // tar.gz or zip
	formulaK string // placeholder key in Homebrew formula
}

var defaultCLITargets = []cliTarget{
	{goos: "darwin", goarch: "arm64", npmOS: "darwin", npmCPU: "arm64", archive: "tar.gz", formulaK: "REPLACE_WITH_DARWIN_ARM64_SHA256"},
	{goos: "darwin", goarch: "amd64", npmOS: "darwin", npmCPU: "x64", archive: "tar.gz", formulaK: "REPLACE_WITH_DARWIN_AMD64_SHA256"},
	{goos: "linux", goarch: "arm64", npmOS: "linux", npmCPU: "arm64", archive: "tar.gz", formulaK: "REPLACE_WITH_LINUX_ARM64_SHA256"},
	{goos: "linux", goarch: "amd64", npmOS: "linux", npmCPU: "x64", archive: "tar.gz", formulaK: "REPLACE_WITH_LINUX_AMD64_SHA256"},
	{goos: "windows", goarch: "amd64", npmOS: "win32", npmCPU: "x64", archive: "zip", formulaK: ""},
}

func runBuildCLIRelease(ctx context.Context, args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("build-cli-release", flag.ContinueOnError)
	fs.SetOutput(stderr)
	outDir := fs.String("out", "", "output directory for release archives, npm platform packages, and Homebrew formula (required)")
	version := fs.String("version", "", "release version X.Y.Z (defaults to plugins/megapowers/.claude-plugin/plugin.json)")
	onlyTarget := fs.String("target", "", "optional single GOOS/GOARCH target filter (e.g. linux/amd64)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if strings.TrimSpace(*outDir) == "" {
		return errors.New("build-cli-release: --out directory is required")
	}
	ver := strings.TrimSpace(*version)
	if ver == "" {
		v, _, err := readManifestVersions("plugins/megapowers/.claude-plugin/plugin.json", "plugins/megapowers/.codex-plugin/plugin.json")
		if err != nil {
			return err
		}
		ver = v
	}

	b := brand.Current()
	var targets []cliTarget
	for _, t := range defaultCLITargets {
		if *onlyTarget != "" && (t.goos+"/"+t.goarch) != *onlyTarget {
			continue
		}
		targets = append(targets, t)
	}
	if len(targets) == 0 {
		return fmt.Errorf("build-cli-release: unknown --target %q", *onlyTarget)
	}

	archivesDir := filepath.Join(*outDir, "archives")
	npmDir := filepath.Join(*outDir, "npm")
	if err := os.MkdirAll(archivesDir, 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(npmDir, 0o755); err != nil {
		return err
	}

	shaMap := map[string]string{}
	var checksumLines []string

	for _, t := range targets {
		binName := b.CLI
		if t.goos == "windows" {
			binName += ".exe"
		}
		pkgName := fmt.Sprintf("@%s/cli-%s-%s", b.Slug, t.npmOS, t.npmCPU)
		pkgDir := filepath.Join(npmDir, fmt.Sprintf("cli-%s-%s", t.npmOS, t.npmCPU))
		binOut := filepath.Join(pkgDir, "bin", binName)
		if err := os.MkdirAll(filepath.Dir(binOut), 0o755); err != nil {
			return err
		}

		cmd := exec.CommandContext(ctx, "go", "build", "-trimpath", "-ldflags", "-s -w -X main.Version="+ver, "-o", binOut, "./cmd/megapowers")
		cmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS="+t.goos, "GOARCH="+t.goarch)
		if out, err := cmd.CombinedOutput(); err != nil {
			return fmt.Errorf("go build %s/%s: %w\n%s", t.goos, t.goarch, err, out)
		}

		if err := writePlatformNPMPackage(pkgDir, pkgName, ver, binName, t, b); err != nil {
			return err
		}

		archiveName := fmt.Sprintf("%s_%s_%s_%s.%s", b.CLI, ver, t.goos, t.goarch, t.archive)
		archivePath := filepath.Join(archivesDir, archiveName)
		var sum string
		var err error
		if t.archive == "zip" {
			sum, err = writeZipArchive(archivePath, binOut, binName)
		} else {
			sum, err = writeTarGzArchive(archivePath, binOut, binName)
		}
		if err != nil {
			return err
		}
		checksumLines = append(checksumLines, fmt.Sprintf("%s  %s", sum, archiveName))
		if t.formulaK != "" {
			shaMap[t.formulaK] = sum
		}
		fmt.Fprintf(stdout, "built %s (%s)\n", archiveName, sum[:12])
	}

	if err := os.WriteFile(filepath.Join(archivesDir, "SHA256SUMS.txt"), []byte(strings.Join(checksumLines, "\n")+"\n"), 0o644); err != nil {
		return err
	}

	formulaRaw, err := os.ReadFile(filepath.Join("packaging", "homebrew", b.CLI+".rb"))
	if err == nil {
		versionRe := regexp.MustCompile(`(?m)^(\s*version\s+)"[^"]+"`)
		rendered := versionRe.ReplaceAllString(string(formulaRaw), fmt.Sprintf(`${1}"%s"`, ver))
		for placeholder, sum := range shaMap {
			rendered = strings.ReplaceAll(rendered, placeholder, sum)
		}
		if err := os.WriteFile(filepath.Join(*outDir, b.CLI+".rb"), []byte(rendered), 0o644); err != nil {
			return err
		}
	}
	return nil
}

func writePlatformNPMPackage(pkgDir, pkgName, ver, binName string, t cliTarget, b brand.Meta) error {
	pkg := map[string]any{
		"name":        pkgName,
		"version":     ver,
		"description": fmt.Sprintf("Native %s binary for %s/%s", b.CLI, t.npmOS, t.npmCPU),
		"license":     "MIT",
		"os":          []string{t.npmOS},
		"cpu":         []string{t.npmCPU},
		"files":       []string{"bin/" + binName},
		"repository":  map[string]string{"type": "git", "url": b.Homepage + ".git"},
	}
	raw, err := json.MarshalIndent(pkg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(pkgDir, "package.json"), append(raw, '\n'), 0o644)
}

func writeTarGzArchive(dst, srcFile, entryName string) (string, error) {
	data, err := os.ReadFile(srcFile)
	if err != nil {
		return "", err
	}
	f, err := os.Create(dst)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	mw := io.MultiWriter(f, h)
	gw := gzip.NewWriter(mw)
	tw := tar.NewWriter(gw)
	if err := tw.WriteHeader(&tar.Header{
		Name: entryName,
		Mode: 0o755,
		Size: int64(len(data)),
	}); err != nil {
		_ = f.Close()
		return "", err
	}
	if _, err := tw.Write(data); err != nil {
		_ = f.Close()
		return "", err
	}
	if err := tw.Close(); err != nil {
		_ = f.Close()
		return "", err
	}
	if err := gw.Close(); err != nil {
		_ = f.Close()
		return "", err
	}
	if err := f.Close(); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func writeZipArchive(dst, srcFile, entryName string) (string, error) {
	data, err := os.ReadFile(srcFile)
	if err != nil {
		return "", err
	}
	f, err := os.Create(dst)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	mw := io.MultiWriter(f, h)
	zw := zip.NewWriter(mw)
	w, err := zw.Create(entryName)
	if err != nil {
		_ = f.Close()
		return "", err
	}
	if _, err := w.Write(data); err != nil {
		_ = f.Close()
		return "", err
	}
	if err := zw.Close(); err != nil {
		_ = f.Close()
		return "", err
	}
	if err := f.Close(); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
