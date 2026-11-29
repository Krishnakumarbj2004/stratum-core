package api

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

var ansiStripRegex = regexp.MustCompile(`\x1b\[[0-9;]*[a-zA-Z]`)

func stripANSI(str string) string {
	return ansiStripRegex.ReplaceAllString(str, "")
}

func formatBytesHuman(sizeBytes int64) string {
	if sizeBytes < 1024 {
		return fmt.Sprintf("%d B", sizeBytes)
	} else if sizeBytes < 1024*1024 {
		return fmt.Sprintf("%.1f KB", float64(sizeBytes)/1024.0)
	} else if sizeBytes < 1024*1024*1024 {
		return fmt.Sprintf("%.1f MB", float64(sizeBytes)/(1024.0*1024.0))
	}
	return fmt.Sprintf("%.2f GB", float64(sizeBytes)/(1024.0*1024.0*1024.0))
}

func sanitizeProjectName(name string) string {
	reg := regexp.MustCompile(`[^a-zA-Z0-9_\-]`)
	return reg.ReplaceAllString(name, "")
}

// venvBinDir is the directory holding executables inside a Python virtualenv:
// "bin" on Linux/macOS, "Scripts" on Windows.
func venvBinDir() string {
	if runtime.GOOS == "windows" {
		return "Scripts"
	}
	return "bin"
}

// exeName appends ".exe" on Windows.
func exeName(name string) string {
	if runtime.GOOS == "windows" {
		return name + ".exe"
	}
	return name
}

// findPythonInterpreter locates a Python interpreter, in order:
// $STRATUM_PYTHON, known virtualenvs, then python3 / python / py on PATH.
func findPythonInterpreter() string {
	if env := strings.TrimSpace(os.Getenv("STRATUM_PYTHON")); env != "" {
		if fi, err := os.Stat(env); err == nil && !fi.IsDir() {
			return env
		}
	}
	venvs := []string{
		"/run/media/krishnakumar/New Volume/IISC/openAlex_data_collection/.venv",
		filepath.Join("..", "openAlex_data_collection", ".venv"),
	}
	if home, err := os.UserHomeDir(); err == nil {
		venvs = append(venvs, filepath.Join(home, "stratum-venv"))
	}
	for _, v := range venvs {
		p := filepath.Join(v, venvBinDir(), exeName("python"))
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			if abs, err := filepath.Abs(p); err == nil {
				return abs
			}
			return p
		}
	}
	// On Windows "python3" is usually the Microsoft Store stub, so prefer "python" / "py" there.
	names := []string{"python3", "python"}
	if runtime.GOOS == "windows" {
		names = []string{"python", "py", "python3"}
	}
	for _, n := range names {
		if p, err := exec.LookPath(n); err == nil {
			return p
		}
	}
	return names[0]
}

func findOpenAlexDir() string {
	candidates := []string{
		"/run/media/krishnakumar/New Volume/IISC/openAlex_data_collection",
		filepath.Join("..", "openAlex_data_collection"),
		"openAlex_data_collection",
	}
	for _, p := range candidates {
		if fi, err := os.Stat(p); err == nil && fi.IsDir() {
			return p
		}
	}
	return ""
}

func findOpenAlexBinary() string {
	pythonBin := findPythonInterpreter()
	if filepath.IsAbs(pythonBin) {
		candidate := filepath.Join(filepath.Dir(pythonBin), exeName("openalex"))
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	candidates := []string{
		filepath.Join("/run/media/krishnakumar/New Volume/IISC/openAlex_data_collection/.venv", venvBinDir(), exeName("openalex")),
		filepath.Join("..", "openAlex_data_collection", ".venv", venvBinDir(), exeName("openalex")),
	}
	for _, p := range candidates {
		if _, err := os.Stat(p); err == nil {
			return p
		}
	}
	if p, err := exec.LookPath("openalex"); err == nil {
		return p
	}
	return ""
}
