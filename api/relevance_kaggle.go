package api

// One-click Kaggle relevance runs for the Relevance Check page.
//
//   POST /api/relevance/kaggle/run      upload the selected files to Kaggle, run the notebook, import the results
//   POST /api/relevance/kaggle/fetch    only wait for the current Kaggle run and import its results
//   POST /api/relevance/kaggle/cancel   stop waiting (the Kaggle run itself keeps going)
//   GET  /api/relevance/kaggle/job      progress of the current / last job of a project
//   GET|POST /api/relevance/kaggle/settings   Kaggle + Hugging Face credentials (stored server side, never returned)
//   GET  /api/relevance/results         summary + run_report.json of the last imported run
//   GET  /api/relevance/predictions     paged / filtered rows of the imported predictions.csv
//
// Each project gets two private Kaggle datasets: <slug>-relevance-db (the DuckDB, re-uploaded only when the
// file changes) and <slug>-relevance-config (keywords, topics, anchors, gold labels, stratum_run.json; every
// run). The notebook caches translations, embeddings, the fine-tuned model and scores in the private
// Hugging Face repo <namespace>/stratum-relevance-<slug>, so later runs only redo what changed.

import (
	"bufio"
	"bytes"
	"context"
	_ "embed"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"stratum/config"
)

//go:embed scripts/kaggle_runner.py
var kaggleRunnerScript []byte

//go:embed scripts/stratum_relevance.ipynb
var relevanceNotebook []byte

const defaultRelevanceNotebookSlug = "stratum-relevance"

// ---------------------------------------------------------------- settings

type relevanceKaggleSettings struct {
	KaggleUsername string `json:"kaggle_username"`
	KaggleKey      string `json:"kaggle_key"`
	HFNamespace    string `json:"hf_namespace"`
	HFToken        string `json:"hf_token"`
	NotebookSlug   string `json:"notebook_slug"`
	Accelerator    string `json:"accelerator"`
	SendHFToken    bool   `json:"send_hf_token"`
	TimeoutMin     int    `json:"timeout_min"`
}

var relSettingsMu sync.Mutex

func (s *APIServer) relevanceSettingsPath() string {
	base := s.workspaceDir
	if base == "" {
		base = "."
	}
	return filepath.Join(base, ".stratum", "relevance_kaggle.json")
}

func (s *APIServer) loadRelevanceSettings() relevanceKaggleSettings {
	st := relevanceKaggleSettings{NotebookSlug: defaultRelevanceNotebookSlug, SendHFToken: true, TimeoutMin: 240}
	if b, err := os.ReadFile(s.relevanceSettingsPath()); err == nil {
		_ = json.Unmarshal(b, &st)
	}
	if st.NotebookSlug == "" {
		st.NotebookSlug = defaultRelevanceNotebookSlug
	}
	if st.TimeoutMin <= 0 {
		st.TimeoutMin = 240
	}
	// Fall back to the standard Kaggle CLI locations / env.
	if st.KaggleUsername == "" {
		st.KaggleUsername = strings.TrimSpace(os.Getenv("KAGGLE_USERNAME"))
	}
	if st.KaggleUsername == "" {
		st.KaggleUsername = kaggleJSONUser()
	}
	if st.HFToken == "" {
		st.HFToken = strings.TrimSpace(os.Getenv("HF_TOKEN"))
	}
	return st
}

func (s *APIServer) saveRelevanceSettings(st relevanceKaggleSettings) error {
	p := s.relevanceSettingsPath()
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(st, "", "  ")
	return os.WriteFile(p, b, 0600)
}

func kaggleJSONUser() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	var kj struct {
		Username string `json:"username"`
	}
	if b, err := os.ReadFile(filepath.Join(home, ".kaggle", "kaggle.json")); err == nil {
		_ = json.Unmarshal(b, &kj)
	}
	return kj.Username
}

func kaggleCredsAvailable(st relevanceKaggleSettings) bool {
	if st.KaggleKey != "" || os.Getenv("KAGGLE_KEY") != "" || os.Getenv("KAGGLE_API_TOKEN") != "" {
		return true
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return false
	}
	for _, f := range []string{"kaggle.json", "access_token"} {
		if _, err := os.Stat(filepath.Join(home, ".kaggle", f)); err == nil {
			return true
		}
	}
	return false
}

// hfWhoAmI returns the Hugging Face user name for a token.
var hfWhoAmI = func(token string) (string, error) {
	req, _ := http.NewRequest(http.MethodGet, "https://huggingface.co/api/whoami-v2", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("Hugging Face rejected the token (HTTP %d)", resp.StatusCode)
	}
	var who struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&who); err != nil {
		return "", err
	}
	return who.Name, nil
}

func (s *APIServer) handleRelevanceKaggleSettings(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	relSettingsMu.Lock()
	defer relSettingsMu.Unlock()

	switch r.Method {
	case http.MethodGet:
	case http.MethodPost:
		var req struct {
			KaggleUsername *string `json:"kaggle_username"`
			KaggleKey      *string `json:"kaggle_key"`
			HFNamespace    *string `json:"hf_namespace"`
			HFToken        *string `json:"hf_token"`
			NotebookSlug   *string `json:"notebook_slug"`
			Accelerator    *string `json:"accelerator"`
			SendHFToken    *bool   `json:"send_hf_token"`
			TimeoutMin     *int    `json:"timeout_min"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			writeJSONError(w, http.StatusBadRequest, "Invalid request body: "+err.Error())
			return
		}
		var st relevanceKaggleSettings
		if b, err := os.ReadFile(s.relevanceSettingsPath()); err == nil {
			_ = json.Unmarshal(b, &st)
		}
		set := func(dst *string, v *string) {
			if v != nil {
				*dst = strings.TrimSpace(*v)
			}
		}
		set(&st.KaggleUsername, req.KaggleUsername)
		set(&st.HFNamespace, req.HFNamespace)
		set(&st.NotebookSlug, req.NotebookSlug)
		set(&st.Accelerator, req.Accelerator)
		// Secrets: an empty string keeps the stored value; "-" clears it.
		if req.KaggleKey != nil && strings.TrimSpace(*req.KaggleKey) != "" {
			st.KaggleKey = strings.TrimSpace(*req.KaggleKey)
			if st.KaggleKey == "-" {
				st.KaggleKey = ""
			}
		}
		if req.HFToken != nil && strings.TrimSpace(*req.HFToken) != "" {
			st.HFToken = strings.TrimSpace(*req.HFToken)
			if st.HFToken == "-" {
				st.HFToken = ""
			}
		}
		if req.SendHFToken != nil {
			st.SendHFToken = *req.SendHFToken
		} else if _, err := os.Stat(s.relevanceSettingsPath()); err != nil {
			st.SendHFToken = true
		}
		if req.TimeoutMin != nil {
			st.TimeoutMin = *req.TimeoutMin
		}
		st.NotebookSlug = kaggleSlug(st.NotebookSlug)
		if len(st.NotebookSlug) < 5 {
			st.NotebookSlug = defaultRelevanceNotebookSlug
		}
		if st.HFToken != "" && st.HFNamespace == "" {
			name, err := hfWhoAmI(st.HFToken)
			if err != nil {
				writeJSONError(w, http.StatusBadRequest, "Could not verify the Hugging Face token: "+err.Error())
				return
			}
			st.HFNamespace = name
		}
		if err := s.saveRelevanceSettings(st); err != nil {
			writeJSONError(w, http.StatusInternalServerError, "Could not save settings: "+err.Error())
			return
		}
	default:
		writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}

	st := s.loadRelevanceSettings()
	_ = json.NewEncoder(w).Encode(map[string]interface{}{
		"kaggle_username":  st.KaggleUsername,
		"has_kaggle_key":   kaggleCredsAvailable(st),
		"kaggle_key_saved": st.KaggleKey != "",
		"hf_namespace":     st.HFNamespace,
		"has_hf_token":     st.HFToken != "",
		"notebook_slug":    st.NotebookSlug,
		"accelerator":      st.Accelerator,
		"send_hf_token":    st.SendHFToken,
		"timeout_min":      st.TimeoutMin,
		"python":           getPythonExecutable(),
		"kaggle_cli":       pythonHasModule("kaggle"),
		"ready":            st.KaggleUsername != "" && kaggleCredsAvailable(st),
	})
}

var (
	pyModuleCacheMu sync.Mutex
	pyModuleCache   = map[string]bool{}
)

func pythonHasModule(mod string) bool {
	pyModuleCacheMu.Lock()
	defer pyModuleCacheMu.Unlock()
	if ok, hit := pyModuleCache[mod]; hit && ok {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, getPythonExecutable(), "-c",
		"import importlib.util,sys; print(importlib.util.find_spec(sys.argv[1]) is not None)", mod).Output()
	ok := err == nil && strings.TrimSpace(string(out)) == "True"
	pyModuleCache[mod] = ok
	return ok
}

// ---------------------------------------------------------------- jobs

type RelevanceJob struct {
	ID            string   `json:"id"`
	Project       string   `json:"project"`
	Mode          string   `json:"mode"`
	Running       bool     `json:"running"`
	Phase         string   `json:"phase"`
	Detail        string   `json:"detail"`
	Error         string   `json:"error,omitempty"`
	Logs          []string `json:"logs"`
	StartedAt     string   `json:"started_at"`
	FinishedAt    string   `json:"finished_at,omitempty"`
	Retrain       string   `json:"retrain"`
	UploadDB      bool     `json:"upload_db"`
	DBFile        string   `json:"db_file"`
	AnchorFile    string   `json:"anchor_file"`
	KernelRef     string   `json:"kernel_ref"`
	KernelURL     string   `json:"kernel_url"`
	DBDatasetURL  string   `json:"db_dataset_url"`
	CfgDatasetURL string   `json:"config_dataset_url"`
	HFRepo        string   `json:"hf_repo,omitempty"`
	HFRepoURL     string   `json:"hf_repo_url,omitempty"`
	Imported      bool     `json:"imported"`
}

type relevanceKaggleState struct {
	DBFingerprint string        `json:"db_fingerprint"`
	DBRef         string        `json:"db_ref"`
	LastRunID     string        `json:"last_run_id"`
	LastJob       *RelevanceJob `json:"last_job,omitempty"`
}

var relJobs = struct {
	sync.Mutex
	jobs   map[string]*RelevanceJob
	cancel map[string]context.CancelFunc
}{jobs: map[string]*RelevanceJob{}, cancel: map[string]context.CancelFunc{}}

func (s *APIServer) relevanceDir(project string) string {
	projBaseDir, _, _, _, _ := s.getProjectExportDirs(project)
	return filepath.Join(projBaseDir, "relevance")
}

func (s *APIServer) loadKaggleState(project string) relevanceKaggleState {
	var st relevanceKaggleState
	if b, err := os.ReadFile(filepath.Join(s.relevanceDir(project), "kaggle_state.json")); err == nil {
		_ = json.Unmarshal(b, &st)
	}
	return st
}

func (s *APIServer) saveKaggleState(project string, st relevanceKaggleState) {
	dir := s.relevanceDir(project)
	_ = os.MkdirAll(dir, 0755)
	b, _ := json.MarshalIndent(st, "", "  ")
	_ = os.WriteFile(filepath.Join(dir, "kaggle_state.json"), b, 0644)
}

var slugRe = regexp.MustCompile(`[^a-z0-9-]+`)

func kaggleSlug(s string) string {
	s = slugRe.ReplaceAllString(strings.ToLower(strings.ReplaceAll(s, "_", "-")), "-")
	s = regexp.MustCompile(`-+`).ReplaceAllString(s, "-")
	return strings.Trim(s, "-")
}

// snapshot copies a job under the lock so it can be encoded safely.
func snapshotJob(j *RelevanceJob) *RelevanceJob {
	c := *j
	c.Logs = append([]string(nil), j.Logs...)
	return &c
}

func (j *RelevanceJob) logf(format string, a ...interface{}) {
	relJobs.Lock()
	defer relJobs.Unlock()
	j.Logs = append(j.Logs, time.Now().Format("15:04:05")+"  "+fmt.Sprintf(format, a...))
	if len(j.Logs) > 800 {
		j.Logs = j.Logs[len(j.Logs)-800:]
	}
}

func (j *RelevanceJob) setPhase(phase, detail string) {
	relJobs.Lock()
	j.Phase = phase
	if detail != "" {
		j.Detail = detail
	}
	relJobs.Unlock()
}

func (s *APIServer) handleRelevanceKaggleJob(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	project := sanitizeProjectName(r.URL.Query().Get("project"))
	if project == "" {
		project = "default"
	}
	relJobs.Lock()
	j := relJobs.jobs[project]
	var snap *RelevanceJob
	if j != nil {
		snap = snapshotJob(j)
	}
	relJobs.Unlock()
	if snap == nil {
		snap = s.loadKaggleState(project).LastJob
	}
	_ = json.NewEncoder(w).Encode(map[string]interface{}{"job": snap})
}

func (s *APIServer) handleRelevanceKaggleCancel(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	project := sanitizeProjectName(r.URL.Query().Get("project"))
	if project == "" {
		project = "default"
	}
	relJobs.Lock()
	cancel := relJobs.cancel[project]
	relJobs.Unlock()
	if cancel == nil {
		writeJSONError(w, http.StatusNotFound, "No running job for this project")
		return
	}
	cancel()
	_ = json.NewEncoder(w).Encode(map[string]interface{}{"ok": true})
}

type relevanceRunRequest struct {
	Project    string `json:"project"`
	DBFile     string `json:"db_file"`
	AnchorFile string `json:"anchor_file"`
	Retrain    string `json:"retrain"`
	ForceDB    bool   `json:"force_db_upload"`
}

func (s *APIServer) handleRelevanceKaggleRun(w http.ResponseWriter, r *http.Request) {
	s.startRelevanceJob(w, r, "run")
}

func (s *APIServer) handleRelevanceKaggleFetch(w http.ResponseWriter, r *http.Request) {
	s.startRelevanceJob(w, r, "fetch")
}

func (s *APIServer) startRelevanceJob(w http.ResponseWriter, r *http.Request, mode string) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "Method not allowed")
		return
	}
	var req relevanceRunRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil && err != io.EOF {
		writeJSONError(w, http.StatusBadRequest, "Invalid request body: "+err.Error())
		return
	}
	if req.Project == "" {
		req.Project = r.URL.Query().Get("project")
	}
	project := sanitizeProjectName(req.Project)
	if project == "" {
		project = "default"
	}
	switch req.Retrain {
	case "auto", "never", "always":
	case "":
		req.Retrain = "auto"
	default:
		writeJSONError(w, http.StatusBadRequest, "retrain must be auto, never or always")
		return
	}

	st := s.loadRelevanceSettings()
	if st.KaggleUsername == "" || !kaggleCredsAvailable(st) {
		writeJSONError(w, http.StatusBadRequest, "Add your Kaggle username and API key first (Kaggle & Hugging Face settings).")
		return
	}
	if !pythonHasModule("kaggle") {
		py := getPythonExecutable()
		writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("The Kaggle CLI is not installed for %s. Run: \"%s\" -m pip install kaggle", py, py))
		return
	}

	slug := kaggleSlug(project)
	if len(slug) < 3 {
		slug = "project-" + slug
	}
	user := st.KaggleUsername
	job := &RelevanceJob{
		ID:            fmt.Sprintf("%s-%s", time.Now().Format("20060102-150405"), slug),
		Project:       project,
		Mode:          mode,
		Running:       true,
		Phase:         "prepare",
		Detail:        "preparing files",
		Logs:          []string{},
		StartedAt:     time.Now().Format("2006-01-02 15:04:05"),
		Retrain:       req.Retrain,
		KernelRef:     user + "/" + st.NotebookSlug,
		KernelURL:     "https://www.kaggle.com/code/" + user + "/" + st.NotebookSlug,
		DBDatasetURL:  "https://www.kaggle.com/datasets/" + user + "/" + slug + "-relevance-db",
		CfgDatasetURL: "https://www.kaggle.com/datasets/" + user + "/" + slug + "-relevance-config",
	}
	if st.HFToken != "" && st.HFNamespace != "" {
		job.HFRepo = st.HFNamespace + "/stratum-relevance-" + slug
		job.HFRepoURL = "https://huggingface.co/" + job.HFRepo
	}

	relJobs.Lock()
	for p, j := range relJobs.jobs {
		if j.Running {
			relJobs.Unlock()
			msg := "A Kaggle run is already in progress"
			if p != project {
				msg += " for project " + p + " (they share one notebook)"
			}
			writeJSONError(w, http.StatusConflict, msg)
			return
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	relJobs.jobs[project] = job
	relJobs.cancel[project] = cancel
	snap := snapshotJob(job)
	relJobs.Unlock()

	go s.runRelevanceJob(ctx, job, req, st, slug)
	_ = json.NewEncoder(w).Encode(map[string]interface{}{"ok": true, "job": snap})
}

func (s *APIServer) finishRelevanceJob(job *RelevanceJob, errMsg string) {
	relJobs.Lock()
	job.Running = false
	job.FinishedAt = time.Now().Format("2006-01-02 15:04:05")
	if errMsg != "" {
		job.Error = errMsg
		job.Phase = "error"
	} else {
		job.Phase = "done"
		job.Detail = "results imported"
	}
	delete(relJobs.cancel, job.Project)
	snap := snapshotJob(job)
	relJobs.Unlock()

	state := s.loadKaggleState(job.Project)
	state.LastJob = snap
	s.saveKaggleState(job.Project, state)
}

func (s *APIServer) runRelevanceJob(ctx context.Context, job *RelevanceJob, req relevanceRunRequest, st relevanceKaggleSettings, slug string) {
	defer func() {
		if rec := recover(); rec != nil {
			s.finishRelevanceJob(job, fmt.Sprintf("internal error: %v", rec))
		}
	}()
	project := job.Project
	user := st.KaggleUsername
	dbRef := user + "/" + slug + "-relevance-db"
	cfgRef := user + "/" + slug + "-relevance-config"
	state := s.loadKaggleState(project)

	work, err := os.MkdirTemp("", "stratum_relevance_*")
	if err != nil {
		s.finishRelevanceJob(job, "could not create a work folder: "+err.Error())
		return
	}
	defer os.RemoveAll(work)

	runID := job.ID
	if job.Mode == "fetch" {
		runID = state.LastRunID // verify the output belongs to the last run we started
	}
	spec := map[string]interface{}{
		"mode":        job.Mode,
		"db_ref":      dbRef,
		"config_ref":  cfgRef,
		"kernel_ref":  job.KernelRef,
		"run_id":      runID,
		"out_dir":     filepath.Join(work, "results"),
		"timeout_min": st.TimeoutMin,
		"poll_sec":    30,
	}

	var dbFingerprint string
	if job.Mode == "run" {
		prep, err := s.prepareKaggleUpload(project, req, st, slug, job, work)
		if err != nil {
			s.finishRelevanceJob(job, err.Error())
			return
		}
		dbFingerprint = prep.dbFingerprint
		uploadDB := req.ForceDB || dbFingerprint != state.DBFingerprint || state.DBRef != dbRef
		relJobs.Lock()
		job.UploadDB = uploadDB
		job.DBFile = prep.dbName
		job.AnchorFile = prep.anchorName
		relJobs.Unlock()
		for _, wmsg := range prep.warnings {
			job.logf("warning: %s", wmsg)
		}
		nbPath := filepath.Join(work, "stratum_relevance.ipynb")
		if err := os.WriteFile(nbPath, relevanceNotebook, 0644); err != nil {
			s.finishRelevanceJob(job, err.Error())
			return
		}
		spec["db_dir"] = prep.dbDir
		spec["config_dir"] = prep.cfgDir
		spec["upload_db"] = uploadDB
		spec["notebook_file"] = nbPath
		spec["accelerator"] = st.Accelerator
		state.LastRunID = runID
		s.saveKaggleState(project, state)
	} else if runID == "" {
		job.logf("no earlier run recorded on this server: importing whatever the notebook produced last")
	}

	script := filepath.Join(work, "kaggle_runner.py")
	if err := os.WriteFile(script, kaggleRunnerScript, 0644); err != nil {
		s.finishRelevanceJob(job, err.Error())
		return
	}
	payload, _ := json.Marshal(spec)

	cmd := exec.CommandContext(ctx, getPythonExecutable(), "-u", script)
	cmd.Dir = work
	cmd.Stdin = bytes.NewReader(payload)
	cmd.Env = append(os.Environ(), "PYTHONIOENCODING=utf-8")
	if st.KaggleKey != "" {
		cmd.Env = append(cmd.Env, "KAGGLE_USERNAME="+user, "KAGGLE_KEY="+st.KaggleKey)
		if strings.HasPrefix(st.KaggleKey, "KGAT_") {
			cmd.Env = append(cmd.Env, "KAGGLE_API_TOKEN="+st.KaggleKey)
		}
	}
	stdout, _ := cmd.StdoutPipe()
	cmd.Stderr = cmd.Stdout
	job.logf("starting Kaggle %s (%s)", job.Mode, job.KernelRef)
	if err := cmd.Start(); err != nil {
		s.finishRelevanceJob(job, "could not start Python: "+err.Error())
		return
	}

	var runnerErr string
	sc := bufio.NewScanner(stdout)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := sc.Text()
		if strings.HasPrefix(line, "@@EVENT ") {
			var ev map[string]interface{}
			if json.Unmarshal([]byte(strings.TrimPrefix(line, "@@EVENT ")), &ev) != nil {
				continue
			}
			phase, _ := ev["phase"].(string)
			detail, _ := ev["detail"].(string)
			if phase == "error" {
				runnerErr, _ = ev["error"].(string)
				continue
			}
			relJobs.Lock()
			changed := job.Phase != phase || job.Detail != detail
			relJobs.Unlock()
			job.setPhase(phase, detail)
			if changed && detail != "" {
				job.logf("%s", detail)
			}
			if phase == "upload_config" && dbFingerprint != "" {
				// the DuckDB dataset is on Kaggle now: skip re-uploading it next time
				state.DBFingerprint, state.DBRef = dbFingerprint, dbRef
				s.saveKaggleState(project, state)
			}
			continue
		}
		if strings.TrimSpace(line) != "" {
			job.logf("%s", redactSecrets(line, st))
		}
	}
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		s.finishRelevanceJob(job, "stopped waiting (the Kaggle run continues; use Fetch results later)")
		return
	}
	if runnerErr != "" {
		s.finishRelevanceJob(job, redactSecrets(runnerErr, st))
		return
	}
	if waitErr != nil {
		s.finishRelevanceJob(job, "Kaggle runner failed: "+waitErr.Error())
		return
	}

	job.setPhase("import", "importing predictions into Stratum")
	if err := s.importKaggleResults(project, filepath.Join(work, "results")); err != nil {
		s.finishRelevanceJob(job, "import failed: "+err.Error())
		return
	}
	relJobs.Lock()
	job.Imported = true
	relJobs.Unlock()
	job.logf("results imported")
	s.finishRelevanceJob(job, "")
}

func redactSecrets(line string, st relevanceKaggleSettings) string {
	for _, sec := range []string{st.KaggleKey, st.HFToken} {
		if len(sec) >= 8 {
			line = strings.ReplaceAll(line, sec, "***")
		}
	}
	return line
}

type kagglePrep struct {
	dbDir, cfgDir, dbName, anchorName, dbFingerprint string
	warnings                                         []string
}

// prepareKaggleUpload lays out the two dataset folders:
//
//	db/      <db file> + dataset-metadata.json
//	config/  keywords.txt, topics.txt, anchors_<file>, [gold_labeled.csv], stratum_run.json, dataset-metadata.json
func (s *APIServer) prepareKaggleUpload(project string, req relevanceRunRequest, st relevanceKaggleSettings, slug string, job *RelevanceJob, work string) (*kagglePrep, error) {
	projBaseDir, _, _, dbBaseDir, _ := s.getProjectExportDirs(project)
	configDBPath, papersDBPath, _, _, uploadsDir := s.getProjectPaths(project)
	p := &kagglePrep{dbDir: filepath.Join(work, "db"), cfgDir: filepath.Join(work, "config")}
	_ = os.MkdirAll(p.dbDir, 0755)
	_ = os.MkdirAll(p.cfgDir, 0755)

	// 1. DuckDB
	dbPath := resolveRelevanceDuckDB(project, filepath.Base(req.DBFile), projBaseDir, dbBaseDir, papersDBPath)
	if dbPath == "" {
		return nil, fmt.Errorf("no DuckDB database found for project %s: load one first", project)
	}
	fi, err := os.Stat(dbPath)
	if err != nil {
		return nil, err
	}
	p.dbName = filepath.Base(dbPath)
	p.dbFingerprint = fmt.Sprintf("%s|%d|%d", p.dbName, fi.Size(), fi.ModTime().UnixNano())
	if err := linkOrCopy(dbPath, filepath.Join(p.dbDir, p.dbName)); err != nil {
		return nil, fmt.Errorf("could not stage the DuckDB file: %v", err)
	}
	if err := writeKaggleDatasetMeta(p.dbDir, st.KaggleUsername+"/"+slug+"-relevance-db", project+" relevance db"); err != nil {
		return nil, err
	}

	// 2. keywords / topics
	keywords, topics := s.getProjectKeywordsAndTopics(project)
	for _, c := range []string{filepath.Join(projBaseDir, "data", "keywords.txt"), filepath.Join(dbBaseDir, "keywords.txt")} {
		if b, err := os.ReadFile(c); err == nil && strings.TrimSpace(string(b)) != "" {
			keywords = string(b)
			break
		}
	}
	for _, c := range []string{filepath.Join(projBaseDir, "data", "topics.txt"), filepath.Join(dbBaseDir, "topics.txt")} {
		if b, err := os.ReadFile(c); err == nil && strings.TrimSpace(string(b)) != "" {
			topics = string(b)
			break
		}
	}
	if strings.TrimSpace(keywords) == "" {
		p.warnings = append(p.warnings, "no keywords / boolean query: the query signals are skipped")
	}
	if strings.TrimSpace(topics) == "" {
		p.warnings = append(p.warnings, "no topics: the topic signal is skipped")
	}
	_ = os.WriteFile(filepath.Join(p.cfgDir, "keywords.txt"), []byte(strings.TrimSpace(keywords)+"\n"), 0644)
	_ = os.WriteFile(filepath.Join(p.cfgDir, "topics.txt"), []byte(strings.TrimSpace(topics)+"\n"), 0644)

	// 3. anchors (only the selected file)
	anchor := filepath.Base(req.AnchorFile)
	staged := false
	if anchor != "" && anchor != "." {
		src := filepath.Join(uploadsDir, anchor)
		if fi, err := os.Stat(src); err == nil && !fi.IsDir() {
			if err := copyFile(src, filepath.Join(p.cfgDir, "anchors_"+anchor)); err != nil {
				return nil, err
			}
			p.anchorName, staged = anchor, true
		}
	}
	if !staged {
		if entries, err := os.ReadDir(uploadsDir); err == nil {
			var newest os.DirEntry
			var newestT time.Time
			for _, e := range entries {
				low := strings.ToLower(e.Name())
				if e.IsDir() || !(strings.HasSuffix(low, ".xlsx") || strings.HasSuffix(low, ".xls") || strings.HasSuffix(low, ".csv") || strings.HasSuffix(low, ".tsv") || strings.HasSuffix(low, ".txt")) {
					continue
				}
				if info, err := e.Info(); err == nil && info.ModTime().After(newestT) {
					newest, newestT = e, info.ModTime()
				}
			}
			if newest != nil {
				if err := copyFile(filepath.Join(uploadsDir, newest.Name()), filepath.Join(p.cfgDir, "anchors_"+newest.Name())); err != nil {
					return nil, err
				}
				p.anchorName, staged = newest.Name(), true
			}
		}
	}
	if !staged && configDBPath != "" {
		if cfg, err := config.LoadConfig(configDBPath); err == nil && cfg != nil && len(cfg.Anchors) > 0 {
			_ = os.WriteFile(filepath.Join(p.cfgDir, "anchors.txt"), []byte(strings.Join(cfg.Anchors, "\n")+"\n"), 0644)
			p.anchorName, staged = "anchors.txt (project anchors)", true
		}
	}
	if !staged {
		return nil, fmt.Errorf("no anchor file: load the curated anchor papers first")
	}

	// 4. gold labels, if the user uploaded them
	if gold := filepath.Join(s.relevanceDir(project), "gold_labeled.csv"); fileExists(gold) {
		_ = copyFile(gold, filepath.Join(p.cfgDir, "gold_labeled.csv"))
		job.logf("including gold_labeled.csv (human labels: metrics + threshold tuning)")
	}

	// 5. run config read by the notebook
	run := map[string]interface{}{
		"run_id":          job.ID,
		"project":         project,
		"retrain":         req.Retrain,
		"db_file":         p.dbName,
		"write_scored_db": false,
		"created":         time.Now().Format(time.RFC3339),
		"hf_repo":         job.HFRepo,
	}
	if job.HFRepo != "" && st.SendHFToken {
		run["hf_token"] = st.HFToken
	}
	if job.HFRepo == "" {
		p.warnings = append(p.warnings, "no Hugging Face token: the run works but nothing is cached for the next run")
	}
	b, _ := json.MarshalIndent(run, "", "  ")
	if err := os.WriteFile(filepath.Join(p.cfgDir, "stratum_run.json"), b, 0600); err != nil {
		return nil, err
	}
	if err := writeKaggleDatasetMeta(p.cfgDir, st.KaggleUsername+"/"+slug+"-relevance-config", project+" relevance config"); err != nil {
		return nil, err
	}
	job.logf("files: db=%s anchors=%s retrain=%s", p.dbName, p.anchorName, req.Retrain)
	return p, nil
}

func writeKaggleDatasetMeta(dir, ref, title string) error {
	title = strings.TrimSpace(title + " (Stratum)")
	if len(title) > 50 {
		title = title[:50]
	}
	for len(title) < 6 {
		title += " data"
	}
	meta := map[string]interface{}{"title": title, "id": ref, "licenses": []map[string]string{{"name": "CC0-1.0"}}}
	b, _ := json.MarshalIndent(meta, "", "  ")
	return os.WriteFile(filepath.Join(dir, "dataset-metadata.json"), b, 0644)
}

func fileExists(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && !fi.IsDir()
}

func isSQLiteFile(p string) bool {
	f, err := os.Open(p)
	if err != nil {
		return false
	}
	defer f.Close()
	hdr := make([]byte, 16)
	n, _ := f.Read(hdr)
	return n >= 15 && string(hdr[:15]) == "SQLite format 3"
}

// resolveRelevanceDuckDB finds the requested DuckDB file (or the project default).
func resolveRelevanceDuckDB(project, requested, projBaseDir, dbBaseDir, papersDBPath string) string {
	if requested != "" && requested != "." {
		for _, c := range []string{filepath.Join(dbBaseDir, requested), filepath.Join(projBaseDir, "data", requested)} {
			if fileExists(c) {
				return c
			}
		}
	}
	for _, c := range []string{
		filepath.Join(dbBaseDir, project+".duckdb"),
		filepath.Join(dbBaseDir, project+".db"),
		filepath.Join(projBaseDir, "data", project+".duckdb"),
		filepath.Join(projBaseDir, "data", project+".db"),
		papersDBPath,
	} {
		if c != "" && fileExists(c) && !isSQLiteFile(c) {
			return c
		}
	}
	return ""
}

// linkOrCopy stages a (possibly multi-GB) file without copying when the filesystem allows it.
func linkOrCopy(src, dst string) error {
	if err := os.Link(src, dst); err == nil {
		return nil
	}
	if abs, err := filepath.Abs(src); err == nil {
		if err := os.Symlink(abs, dst); err == nil {
			return nil
		}
	}
	return copyFile(src, dst)
}

// importKaggleResults stores the downloaded notebook output where the Relevance page reads it.
func (s *APIServer) importKaggleResults(project, dir string) error {
	pred := filepath.Join(dir, "predictions.csv")
	f, err := os.Open(pred)
	if err != nil {
		return err
	}
	_, perr := parsePredictionsCSV(f, 1)
	f.Close()
	if perr != nil {
		return fmt.Errorf("predictions.csv is not a valid CSV: %v", perr)
	}
	projBaseDir, _, _, _, _ := s.getProjectExportDirs(project)
	dataDir := filepath.Join(projBaseDir, "data")
	artDir := filepath.Join(s.relevanceDir(project), "artifacts")
	_ = os.MkdirAll(dataDir, 0755)
	_ = os.MkdirAll(artDir, 0755)
	if err := copyFile(pred, filepath.Join(dataDir, "relevance_predictions.csv")); err != nil {
		return err
	}
	_ = copyFile(pred, filepath.Join(artDir, "predictions.csv"))
	for _, name := range []string{"run_report.json", "gold_to_label.csv"} {
		if src := filepath.Join(dir, name); fileExists(src) {
			_ = copyFile(src, filepath.Join(artDir, name))
		} else {
			_ = os.Remove(filepath.Join(artDir, name))
		}
	}
	return nil
}

// ---------------------------------------------------------------- results

func (s *APIServer) relevancePredictionsPath(project string) string {
	projBaseDir, _, _, _, _ := s.getProjectExportDirs(project)
	for _, p := range []string{
		filepath.Join(projBaseDir, "data", "relevance_predictions.csv"),
		filepath.Join(projBaseDir, "data", "predictions.csv"),
		filepath.Join(projBaseDir, "relevance", "artifacts", "predictions.csv"),
	} {
		if fileExists(p) {
			return p
		}
	}
	return ""
}

func (s *APIServer) handleRelevanceResults(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	project := sanitizeProjectName(r.URL.Query().Get("project"))
	if project == "" {
		project = "default"
	}
	resp := map[string]interface{}{"project": project, "has_results": false}
	if p := s.relevancePredictionsPath(project); p != "" {
		if f, err := os.Open(p); err == nil {
			if sum, err := parsePredictionsCSV(f, 0); err == nil {
				rate := 0.0
				if sum.Total > 0 {
					rate = float64(sum.Accepted) / float64(sum.Total) * 100
				}
				fi, _ := os.Stat(p)
				resp["has_results"] = true
				resp["total_scored"] = sum.Total
				resp["accepted_count"] = sum.Accepted
				resp["acceptance_rate"] = rate
				resp["threshold"] = sum.Threshold
				resp["predictions_file"] = filepath.Base(p)
				resp["mod_time"] = fi.ModTime().Format("2006-01-02 15:04:05")
			}
			f.Close()
		}
	}
	artDir := filepath.Join(s.relevanceDir(project), "artifacts")
	if b, err := os.ReadFile(filepath.Join(artDir, "run_report.json")); err == nil {
		var rep map[string]interface{}
		if json.Unmarshal(b, &rep) == nil {
			if c, ok := rep["cfg"].(map[string]interface{}); ok {
				delete(c, "hf_token")
			}
			resp["report"] = rep
		}
	}
	resp["has_gold_template"] = fileExists(filepath.Join(artDir, "gold_to_label.csv"))
	if fi, err := os.Stat(filepath.Join(s.relevanceDir(project), "gold_labeled.csv")); err == nil {
		resp["gold_labeled"] = map[string]interface{}{"size_human": formatBytesHuman(fi.Size()), "mod_time": fi.ModTime().Format("2006-01-02 15:04:05")}
	}
	_ = json.NewEncoder(w).Encode(resp)
}

var predictionColumns = []string{"id", "doi", "title", "relevance_score", "label", "model_prob", "weak_score",
	"sem_score", "query_match", "topic_hit", "kw_hits", "is_anchor", "nearest_anchor"}

func (s *APIServer) handleRelevancePredictions(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	q := r.URL.Query()
	project := sanitizeProjectName(q.Get("project"))
	if project == "" {
		project = "default"
	}
	offset, _ := strconv.Atoi(q.Get("offset"))
	limit, _ := strconv.Atoi(q.Get("limit"))
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	if offset < 0 {
		offset = 0
	}
	filter := q.Get("filter") // all | accepted | rejected
	search := strings.ToLower(strings.TrimSpace(q.Get("q")))

	p := s.relevancePredictionsPath(project)
	if p == "" {
		_ = json.NewEncoder(w).Encode(map[string]interface{}{"rows": []interface{}{}, "total": 0})
		return
	}
	f, err := os.Open(p)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}
	defer f.Close()
	rows, total, err := filterPredictions(f, filter, search, offset, limit)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, err.Error())
		return
	}
	_ = json.NewEncoder(w).Encode(map[string]interface{}{"rows": rows, "total": total, "offset": offset, "limit": limit})
}

func filterPredictions(rd io.Reader, filter, search string, offset, limit int) ([]map[string]string, int, error) {
	reader := csv.NewReader(rd)
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true
	header, err := reader.Read()
	if err != nil {
		return nil, 0, err
	}
	idx := map[string]int{}
	for i, c := range header {
		c = strings.ToLower(strings.TrimSpace(strings.TrimPrefix(c, "\xef\xbb\xbf")))
		if _, dup := idx[c]; !dup {
			idx[c] = i
		}
	}
	scoreCol, labelCol := pickPredCol(idx, predScoreCols), pickPredCol(idx, predLabelCols)
	thrCol := pickPredCol(idx, []string{"threshold"})
	cell := func(row []string, i int) string {
		if i >= 0 && i < len(row) {
			return strings.TrimSpace(row[i])
		}
		return ""
	}
	thr := 0.5
	rows := make([]map[string]string, 0, limit)
	total, first := 0, true
	for {
		row, err := reader.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			continue
		}
		if first && thrCol >= 0 {
			if t, e := strconv.ParseFloat(cell(row, thrCol), 64); e == nil && t > 0 && t < 1 {
				thr = t
			}
		}
		first = false
		acc := false
		if v := strings.ToLower(cell(row, labelCol)); labelCol >= 0 && v != "" {
			acc = v == "1" || v == "1.0" || v == "true" || v == "accept" || v == "yes"
		} else if sv, e := strconv.ParseFloat(cell(row, scoreCol), 64); scoreCol >= 0 && e == nil {
			acc = sv >= thr
		}
		if (filter == "accepted" && !acc) || (filter == "rejected" && acc) {
			continue
		}
		if search != "" {
			hay := strings.ToLower(cell(row, pickPredCol(idx, predTitleCols)) + " " + cell(row, pickPredCol(idx, predIDCols)) + " " + cell(row, pickPredCol(idx, []string{"id"})))
			if !strings.Contains(hay, search) {
				continue
			}
		}
		total++
		if total <= offset || len(rows) >= limit {
			continue
		}
		item := map[string]string{"status": "rejected"}
		if acc {
			item["status"] = "accepted"
		}
		for _, c := range predictionColumns {
			if i, ok := idx[c]; ok {
				item[c] = cell(row, i)
			}
		}
		if _, ok := item["title"]; !ok {
			item["title"] = cell(row, pickPredCol(idx, predTitleCols))
		}
		if _, ok := item["relevance_score"]; !ok {
			item["relevance_score"] = cell(row, scoreCol)
		}
		rows = append(rows, item)
	}
	return rows, total, nil
}
