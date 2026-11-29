package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// fakePython stands in for the interpreter: "-c ..." (module probe) prints True, anything else
// (the embedded runner) is replaced by a script that checks the job spec, then writes the outputs.
const fakeRunner = `
import json, os, sys
job = json.load(sys.stdin)
rec = os.environ["FAKE_RECORD"]
cfg = json.load(open(os.path.join(job["config_dir"], "stratum_run.json"))) if job["mode"] == "run" else {}
json.dump({"job": job, "run": cfg, "config_files": sorted(os.listdir(job["config_dir"])) if job["mode"] == "run" else [],
           "db_files": sorted(os.listdir(job["db_dir"])) if job["mode"] == "run" else [],
           "kaggle_key": os.environ.get("KAGGLE_KEY", "")}, open(rec, "w"))
print("@@EVENT " + json.dumps({"phase": "upload_config", "detail": "uploading config"}), flush=True)
print("log line with secret KEY-SECRET-123456", flush=True)
os.makedirs(job["out_dir"], exist_ok=True)
open(os.path.join(job["out_dir"], "predictions.csv"), "w").write(
    "id,doi,title,relevance_score,label,threshold\nW1,10.1/a,Drone swarms,0.91,1,0.6\nW2,10.1/b,Soil science,0.12,0,0.6\nW3,10.1/c,UAV mapping,0.75,1,0.6\n")
json.dump({"run_id": job["run_id"], "cache": {"model": {"trained": False}}}, open(os.path.join(job["out_dir"], "run_report.json"), "w"))
open(os.path.join(job["out_dir"], "gold_to_label.csv"), "w").write("id,human_label\nW2,\n")
print("@@EVENT " + json.dumps({"phase": "done"}), flush=True)
`

func TestRelevanceKaggleRunEndToEnd(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as fake python")
	}
	py, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("python3 not available")
	}
	ws := t.TempDir()
	project := "uav_proj"
	proj := filepath.Join(ws, "projects", project)
	dbDir := filepath.Join(proj, "data", "db")
	upDir := filepath.Join(proj, "data", "uploads")
	for _, d := range []string{dbDir, upDir} {
		if err := os.MkdirAll(d, 0755); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(dbDir, "uav.duckdb"), []byte("DUCK fake"), 0644)
	_ = os.WriteFile(filepath.Join(proj, "data", "keywords.txt"), []byte(`"drone" OR "UAV"`), 0644)
	_ = os.WriteFile(filepath.Join(proj, "data", "topics.txt"), []byte("T10001\n"), 0644)
	_ = os.WriteFile(filepath.Join(upDir, "seed.xlsx"), []byte("xlsx"), 0644)
	_ = os.WriteFile(filepath.Join(upDir, "other.csv"), []byte("csv"), 0644)

	bin := t.TempDir()
	runnerPy := filepath.Join(bin, "runner.py")
	_ = os.WriteFile(runnerPy, []byte(fakeRunner), 0644)
	fake := filepath.Join(bin, "python")
	_ = os.WriteFile(fake, []byte("#!/bin/sh\nif [ \"$1\" = \"-c\" ]; then echo True; exit 0; fi\nexec "+py+" "+runnerPy+"\n"), 0755)
	record := filepath.Join(bin, "record.json")
	t.Setenv("STRATUM_PYTHON", fake)
	t.Setenv("FAKE_RECORD", record)
	t.Setenv("HOME", bin) // no ~/.kaggle
	t.Setenv("KAGGLE_USERNAME", "")
	t.Setenv("KAGGLE_KEY", "")
	t.Setenv("KAGGLE_API_TOKEN", "")
	t.Setenv("HF_TOKEN", "")

	s := NewAPIServer(":0", "", ws)
	do := func(method, url string, body interface{}) (int, map[string]interface{}) {
		var rd *bytes.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rd = bytes.NewReader(b)
		} else {
			rd = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, url, rd)
		rr := httptest.NewRecorder()
		mux := http.NewServeMux()
		mux.HandleFunc("/api/relevance/kaggle/settings", s.handleRelevanceKaggleSettings)
		mux.HandleFunc("/api/relevance/kaggle/run", s.handleRelevanceKaggleRun)
		mux.HandleFunc("/api/relevance/kaggle/job", s.handleRelevanceKaggleJob)
		mux.HandleFunc("/api/relevance/results", s.handleRelevanceResults)
		mux.HandleFunc("/api/relevance/predictions", s.handleRelevancePredictions)
		mux.ServeHTTP(rr, req)
		var out map[string]interface{}
		_ = json.Unmarshal(rr.Body.Bytes(), &out)
		return rr.Code, out
	}

	// Without credentials the run is refused.
	if code, _ := do("POST", "/api/relevance/kaggle/run", map[string]string{"project": project}); code != http.StatusBadRequest {
		t.Fatalf("run without credentials: got %d", code)
	}

	// Save settings (HF namespace given, so no network call); secrets are not echoed back.
	hfWhoAmI = func(string) (string, error) { t.Fatal("whoami should not be called"); return "", nil }
	code, st := do("POST", "/api/relevance/kaggle/settings", map[string]interface{}{
		"kaggle_username": "kuser", "kaggle_key": "KEY-SECRET-123456", "hf_namespace": "hfuser", "hf_token": "hf_abcdefgh",
	})
	if code != 200 || st["ready"] != true || st["has_hf_token"] != true || st["send_hf_token"] != true {
		t.Fatalf("settings: %d %v", code, st)
	}
	raw, _ := json.Marshal(st)
	if strings.Contains(string(raw), "KEY-SECRET") || strings.Contains(string(raw), "hf_abcdefgh") {
		t.Fatalf("settings response leaks a secret: %s", raw)
	}
	if fi, err := os.Stat(s.relevanceSettingsPath()); err != nil || fi.Mode().Perm() != 0600 {
		t.Fatalf("settings file perms: %v %v", fi, err)
	}

	run := func() map[string]interface{} {
		code, out := do("POST", "/api/relevance/kaggle/run", map[string]string{"project": project, "db_file": "uav.duckdb", "anchor_file": "seed.xlsx", "retrain": "never"})
		if code != 200 {
			t.Fatalf("run: %d %v", code, out)
		}
		deadline := time.Now().Add(20 * time.Second)
		for time.Now().Before(deadline) {
			_, j := do("GET", "/api/relevance/kaggle/job?project="+project, nil)
			job, _ := j["job"].(map[string]interface{})
			if job != nil && job["running"] == false {
				return job
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatal("job did not finish")
		return nil
	}

	job := run()
	if job["phase"] != "done" || job["imported"] != true {
		t.Fatalf("job: %v", job)
	}
	if job["upload_db"] != true {
		t.Fatalf("first run must upload the DuckDB")
	}
	logs, _ := json.Marshal(job["logs"])
	if strings.Contains(string(logs), "KEY-SECRET-123456") {
		t.Fatalf("logs leak the Kaggle key: %s", logs)
	}

	var rec struct {
		Job         map[string]interface{} `json:"job"`
		Run         map[string]interface{} `json:"run"`
		ConfigFiles []string               `json:"config_files"`
		DBFiles     []string               `json:"db_files"`
		KaggleKey   string                 `json:"kaggle_key"`
	}
	b, _ := os.ReadFile(record)
	if err := json.Unmarshal(b, &rec); err != nil {
		t.Fatal(err)
	}
	if rec.Job["db_ref"] != "kuser/uav-proj-relevance-db" || rec.Job["config_ref"] != "kuser/uav-proj-relevance-config" || rec.Job["kernel_ref"] != "kuser/stratum-relevance" {
		t.Fatalf("refs: %v", rec.Job)
	}
	if rec.Run["hf_repo"] != "hfuser/stratum-relevance-uav-proj" || rec.Run["retrain"] != "never" || rec.Run["hf_token"] != "hf_abcdefgh" || rec.Run["db_file"] != "uav.duckdb" {
		t.Fatalf("stratum_run.json: %v", rec.Run)
	}
	wantCfg := "anchors_seed.xlsx,dataset-metadata.json,keywords.txt,stratum_run.json,topics.txt"
	if strings.Join(rec.ConfigFiles, ",") != wantCfg {
		t.Fatalf("config files: %v", rec.ConfigFiles)
	}
	if strings.Join(rec.DBFiles, ",") != "dataset-metadata.json,uav.duckdb" {
		t.Fatalf("db files: %v", rec.DBFiles)
	}
	if rec.KaggleKey != "KEY-SECRET-123456" {
		t.Fatalf("runner did not get the Kaggle key")
	}

	// Results are visible to the page.
	_, res := do("GET", "/api/relevance/results?project="+project, nil)
	if res["has_results"] != true || res["total_scored"].(float64) != 3 || res["accepted_count"].(float64) != 2 || res["has_gold_template"] != true {
		t.Fatalf("results: %v", res)
	}
	_, pr := do("GET", "/api/relevance/predictions?project="+project+"&filter=accepted&q=uav", nil)
	rows, _ := pr["rows"].([]interface{})
	if pr["total"].(float64) != 1 || len(rows) != 1 || rows[0].(map[string]interface{})["id"] != "W3" {
		t.Fatalf("predictions filter: %v", pr)
	}

	// Second run with the same DuckDB must not upload it again.
	job = run()
	if job["upload_db"] != false || job["phase"] != "done" {
		t.Fatalf("second run: %v", job)
	}
}

func TestFilterPredictionsPaging(t *testing.T) {
	csvData := "id,title,relevance_score\nA,one,0.9\nB,two,0.4\nC,three,0.7\nD,four,0.1\n"
	rows, total, err := filterPredictions(strings.NewReader(csvData), "all", "", 1, 2)
	if err != nil || total != 4 || len(rows) != 2 || rows[0]["id"] != "B" || rows[1]["id"] != "C" {
		t.Fatalf("paging: %v %d %v", rows, total, err)
	}
	rows, total, _ = filterPredictions(strings.NewReader(csvData), "rejected", "", 0, 10)
	if total != 2 || rows[0]["status"] != "rejected" {
		t.Fatalf("rejected filter (score < 0.5): %v %d", rows, total)
	}
}

func TestKaggleSlug(t *testing.T) {
	for in, want := range map[string]string{"UAV_Tech": "uav-tech", "a  b__c": "a-b-c", "--x--": "x"} {
		if got := kaggleSlug(in); got != want {
			t.Errorf("kaggleSlug(%q) = %q, want %q", in, got, want)
		}
	}
}
