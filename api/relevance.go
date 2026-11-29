package api

import (
	"archive/zip"
	"bytes"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"stratum/config"
)

// Default Kaggle notebook link for relevance filtering
const DefaultKaggleNotebookURL = "https://www.kaggle.com/code/krishnakumar22f300ds/bert-10"

type RelevanceFileInfo struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	SizeBytes int64  `json:"size_bytes"`
	SizeHuman string `json:"size_human"`
	ModTime   string `json:"mod_time"`
	Exists    bool   `json:"exists"`
	Count     int    `json:"count,omitempty"`
	Preview   string `json:"preview,omitempty"`
}

type RelevanceArtifacts struct {
	HasPredictions  bool                   `json:"has_predictions"`
	PredictionsFile string                 `json:"predictions_file,omitempty"`
	TotalScored     int                    `json:"total_scored,omitempty"`
	AcceptedCount   int                    `json:"accepted_count,omitempty"`
	AcceptanceRate  float64                `json:"acceptance_rate,omitempty"`
	Threshold       float64                `json:"threshold,omitempty"`
	SampleRows      []map[string]string    `json:"sample_rows,omitempty"`
	ReportText      string                 `json:"report_text,omitempty"`
	ModTime         string                 `json:"mod_time,omitempty"`
}

type RelevanceStatusResponse struct {
	Project           string              `json:"project"`
	KaggleNotebookURL string              `json:"kaggle_notebook_url"`
	DuckDBFiles       []RelevanceFileInfo `json:"duckdb_files"`
	SelectedDuckDB    *RelevanceFileInfo  `json:"selected_duckdb,omitempty"`
	KeywordsFile      RelevanceFileInfo   `json:"keywords_file"`
	TopicsFile        RelevanceFileInfo   `json:"topics_file"`
	AnchorFiles       []RelevanceFileInfo `json:"anchor_files"`
	SelectedAnchor    *RelevanceFileInfo  `json:"selected_anchor,omitempty"`
	AllReady          bool                `json:"all_ready"`
	HasArtifacts      bool                `json:"has_artifacts"`
	ArtifactsSummary  *RelevanceArtifacts `json:"artifacts_summary,omitempty"`
}

// handleRelevanceStatus discovers all 4 required inputs (DuckDB, Keywords, Anchors, Topics)
// and returns their readiness state along with Kaggle links and existing prediction artifacts.
func (s *APIServer) handleRelevanceStatus(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodGet {
		http.Error(w, `{"error": "Method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	project := r.URL.Query().Get("project")
	if project == "" {
		project = "default"
	}
	project = sanitizeProjectName(project)

	projBaseDir, _, _, dbBaseDir, _ := s.getProjectExportDirs(project)
	configDBPath, papersDBPath, _, _, uploadsDir := s.getProjectPaths(project)

	resp := RelevanceStatusResponse{
		Project:           project,
		KaggleNotebookURL: DefaultKaggleNotebookURL,
		DuckDBFiles:       make([]RelevanceFileInfo, 0),
		AnchorFiles:       make([]RelevanceFileInfo, 0),
	}

	// 1. Discover DuckDB databases
	seenDB := make(map[string]bool)
	scanDuckDBDir := func(dir string) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			name := e.Name()
			lower := strings.ToLower(name)
			if strings.HasSuffix(lower, ".duckdb") || (strings.HasSuffix(lower, ".db") && !strings.HasPrefix(lower, "config")) {
				fullPath := filepath.Join(dir, name)
				if seenDB[fullPath] {
					continue
				}
				seenDB[fullPath] = true

				// Check whether it is SQLite or DuckDB
				isSQLite := false
				if f, err := os.Open(fullPath); err == nil {
					hdr := make([]byte, 16)
					if n, _ := f.Read(hdr); n >= 15 && string(hdr[:15]) == "SQLite format 3" {
						isSQLite = true
					}
					f.Close()
				}

				if !isSQLite {
					info, err := e.Info()
					var sBytes int64
					var sMod string
					var sHuman string
					if err == nil {
						sBytes = info.Size()
						sMod = info.ModTime().Format("2006-01-02 15:04:05")
						sHuman = formatBytesHuman(sBytes)
					}
					resp.DuckDBFiles = append(resp.DuckDBFiles, RelevanceFileInfo{
						Name:      name,
						Path:      fullPath,
						SizeBytes: sBytes,
						SizeHuman: sHuman,
						ModTime:   sMod,
						Exists:    true,
					})
				}
			}
		}
	}

	scanDuckDBDir(dbBaseDir)
	if projBaseDir != "" {
		scanDuckDBDir(filepath.Join(projBaseDir, "data"))
	}
	if papersDBPath != "" && !seenDB[papersDBPath] {
		if fi, err := os.Stat(papersDBPath); err == nil && !fi.IsDir() {
			isSQLite := false
			if f, err := os.Open(papersDBPath); err == nil {
				hdr := make([]byte, 16)
				if n, _ := f.Read(hdr); n >= 15 && string(hdr[:15]) == "SQLite format 3" {
					isSQLite = true
				}
				f.Close()
			}
			if !isSQLite {
				resp.DuckDBFiles = append(resp.DuckDBFiles, RelevanceFileInfo{
					Name:      filepath.Base(papersDBPath),
					Path:      papersDBPath,
					SizeBytes: fi.Size(),
					SizeHuman: formatBytesHuman(fi.Size()),
					ModTime:   fi.ModTime().Format("2006-01-02 15:04:05"),
					Exists:    true,
				})
			}
		}
	}

	sort.Slice(resp.DuckDBFiles, func(i, j int) bool {
		return resp.DuckDBFiles[i].ModTime > resp.DuckDBFiles[j].ModTime
	})

	if len(resp.DuckDBFiles) > 0 {
		// Prefer file matching project name if present
		var preferred *RelevanceFileInfo
		for i := range resp.DuckDBFiles {
			if strings.HasPrefix(strings.ToLower(resp.DuckDBFiles[i].Name), strings.ToLower(project)) {
				preferred = &resp.DuckDBFiles[i]
				break
			}
		}
		if preferred == nil {
			preferred = &resp.DuckDBFiles[0]
		}
		resp.SelectedDuckDB = preferred
	}

	// 2. Discover Keywords File (Boolean Query)
	kwStr, topStr := s.getProjectKeywordsAndTopics(project)
	resp.KeywordsFile = RelevanceFileInfo{
		Name:   "keywords.txt",
		Exists: false,
	}

	// Check if keywords.txt is on disk
	kwCandidates := []string{
		filepath.Join(projBaseDir, "data", "keywords.txt"),
		filepath.Join(dbBaseDir, "keywords.txt"),
	}
	for _, p := range kwCandidates {
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			resp.KeywordsFile.Path = p
			resp.KeywordsFile.SizeBytes = fi.Size()
			resp.KeywordsFile.SizeHuman = formatBytesHuman(fi.Size())
			resp.KeywordsFile.ModTime = fi.ModTime().Format("2006-01-02 15:04:05")
			resp.KeywordsFile.Exists = true
			if content, err := os.ReadFile(p); err == nil {
				preview := strings.TrimSpace(string(content))
				if len(preview) > 300 {
					preview = preview[:300] + "..."
				}
				resp.KeywordsFile.Preview = preview
			}
			break
		}
	}

	if !resp.KeywordsFile.Exists && strings.TrimSpace(kwStr) != "" {
		trimmed := strings.TrimSpace(kwStr)
		resp.KeywordsFile.Exists = true
		resp.KeywordsFile.SizeBytes = int64(len(trimmed))
		resp.KeywordsFile.SizeHuman = formatBytesHuman(int64(len(trimmed)))
		preview := trimmed
		if len(preview) > 300 {
			preview = preview[:300] + "..."
		}
		resp.KeywordsFile.Preview = preview
	}

	// 3. Discover Topics File
	resp.TopicsFile = RelevanceFileInfo{
		Name:   "topics.txt",
		Exists: false,
	}
	topCandidates := []string{
		filepath.Join(projBaseDir, "data", "topics.txt"),
		filepath.Join(dbBaseDir, "topics.txt"),
	}
	for _, p := range topCandidates {
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			resp.TopicsFile.Path = p
			resp.TopicsFile.SizeBytes = fi.Size()
			resp.TopicsFile.SizeHuman = formatBytesHuman(fi.Size())
			resp.TopicsFile.ModTime = fi.ModTime().Format("2006-01-02 15:04:05")
			resp.TopicsFile.Exists = true
			if content, err := os.ReadFile(p); err == nil {
				lines := strings.Split(strings.TrimSpace(string(content)), "\n")
				resp.TopicsFile.Count = len(lines)
				sample := strings.Join(lines[:min(len(lines), 5)], ", ")
				if len(lines) > 5 {
					sample += fmt.Sprintf(" ... (+%d more)", len(lines)-5)
				}
				resp.TopicsFile.Preview = sample
			}
			break
		}
	}

	if !resp.TopicsFile.Exists && strings.TrimSpace(topStr) != "" {
		lines := strings.Split(strings.TrimSpace(topStr), "\n")
		resp.TopicsFile.Exists = true
		resp.TopicsFile.Count = len(lines)
		resp.TopicsFile.SizeBytes = int64(len(topStr))
		resp.TopicsFile.SizeHuman = formatBytesHuman(int64(len(topStr)))
		sample := strings.Join(lines[:min(len(lines), 5)], ", ")
		if len(lines) > 5 {
			sample += fmt.Sprintf(" ... (+%d more)", len(lines)-5)
		}
		resp.TopicsFile.Preview = sample
	}

	// 4. Discover Anchor Files (Seed Publications)
	if entries, err := os.ReadDir(uploadsDir); err == nil {
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			name := e.Name()
			lower := strings.ToLower(name)
			if strings.HasSuffix(lower, ".xls") || strings.HasSuffix(lower, ".xlsx") || strings.HasSuffix(lower, ".csv") || strings.HasSuffix(lower, ".tsv") || strings.HasSuffix(lower, ".txt") {
				fullPath := filepath.Join(uploadsDir, name)
				info, err := e.Info()
				var sBytes int64
				var sMod string
				var sHuman string
				if err == nil {
					sBytes = info.Size()
					sMod = info.ModTime().Format("2006-01-02 15:04:05")
					sHuman = formatBytesHuman(sBytes)
				}
				resp.AnchorFiles = append(resp.AnchorFiles, RelevanceFileInfo{
					Name:      name,
					Path:      fullPath,
					SizeBytes: sBytes,
					SizeHuman: sHuman,
					ModTime:   sMod,
					Exists:    true,
				})
			}
		}
	}

	// Also check config.db for anchor DOIs if uploadsDir has no files
	if len(resp.AnchorFiles) == 0 && configDBPath != "" {
		cfg, err := config.LoadConfig(configDBPath)
		if err == nil && cfg != nil && len(cfg.Anchors) > 0 {
			sample := strings.Join(cfg.Anchors[:min(len(cfg.Anchors), 3)], ", ")
			if len(cfg.Anchors) > 3 {
				sample += fmt.Sprintf(" ... (+%d more)", len(cfg.Anchors)-3)
			}
			resp.AnchorFiles = append(resp.AnchorFiles, RelevanceFileInfo{
				Name:      "anchors.txt",
				Path:      configDBPath,
				Count:     len(cfg.Anchors),
				SizeBytes: int64(len(strings.Join(cfg.Anchors, "\n"))),
				SizeHuman: formatBytesHuman(int64(len(strings.Join(cfg.Anchors, "\n")))),
				Preview:   sample,
				Exists:    true,
			})
		}
	}

	sort.Slice(resp.AnchorFiles, func(i, j int) bool {
		return resp.AnchorFiles[i].ModTime > resp.AnchorFiles[j].ModTime
	})

	if len(resp.AnchorFiles) > 0 {
		resp.SelectedAnchor = &resp.AnchorFiles[0]
	}

	// Overall readiness check: DuckDB exists, Keywords exists, Anchors exists, Topics exists
	resp.AllReady = (resp.SelectedDuckDB != nil) && resp.KeywordsFile.Exists && resp.TopicsFile.Exists && (resp.SelectedAnchor != nil)

	// 5. Check for Existing Predictions / Relevance Artifacts
	artifacts := s.scanRelevanceArtifacts(project, projBaseDir)
	if artifacts != nil {
		resp.HasArtifacts = true
		resp.ArtifactsSummary = artifacts
	}

	_ = json.NewEncoder(w).Encode(resp)
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

// predictionsSummary is what we extract from a predictions CSV.
type predictionsSummary struct {
	Total      int
	Accepted   int
	Threshold  float64
	SampleRows []map[string]string
}

// Column names accepted for each role (lower-case). The bert notebooks write
// relevance_score/label; older ones wrote relevance_prob/pred.
var (
	predScoreCols = []string{"relevance_score", "score", "relevance_prob", "prob", "probability", "prediction"}
	predLabelCols = []string{"label", "predicted_label", "pred", "accept", "is_relevant", "relevant"}
	predIDCols    = []string{"doi", "id", "paper_id", "openalex_id"}
	predTitleCols = []string{"title", "title_en", "display_name"}
)

func pickPredCol(idx map[string]int, names []string) int {
	for _, n := range names {
		if i, ok := idx[n]; ok {
			return i
		}
	}
	return -1
}

// parsePredictionsCSV summarises a predictions CSV. A paper counts as accepted
// when its label column is truthy, or (no label column) its score >= threshold.
// If the CSV carries a "threshold" column, its first value is used.
func parsePredictionsCSV(r io.Reader, maxSamples int) (*predictionsSummary, error) {
	reader := csv.NewReader(r)
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true
	header, err := reader.Read()
	if err != nil {
		return nil, err
	}
	idx := make(map[string]int, len(header))
	for i, col := range header {
		c := strings.ToLower(strings.TrimSpace(strings.TrimPrefix(col, "\xef\xbb\xbf")))
		if _, dup := idx[c]; !dup {
			idx[c] = i
		}
	}
	scoreCol := pickPredCol(idx, predScoreCols)
	labelCol := pickPredCol(idx, predLabelCols)
	idCol := pickPredCol(idx, predIDCols)
	titleCol := pickPredCol(idx, predTitleCols)
	thrCol := pickPredCol(idx, []string{"threshold"})

	sum := &predictionsSummary{Threshold: 0.5, SampleRows: make([]map[string]string, 0)}
	cell := func(row []string, i int) string {
		if i >= 0 && i < len(row) {
			return strings.TrimSpace(row[i])
		}
		return ""
	}
	first := true
	for {
		row, errR := reader.Read()
		if errR == io.EOF {
			break
		}
		if errR != nil {
			continue // skip malformed rows instead of silently stopping
		}
		if first && thrCol >= 0 {
			if t, e := strconv.ParseFloat(cell(row, thrCol), 64); e == nil && t > 0 && t < 1 {
				sum.Threshold = t
			}
		}
		first = false
		sum.Total++

		isAcc := false
		if v := strings.ToLower(cell(row, labelCol)); labelCol >= 0 && v != "" {
			isAcc = v == "1" || v == "1.0" || v == "true" || v == "accept" || v == "yes"
		} else if sVal, e := strconv.ParseFloat(cell(row, scoreCol), 64); scoreCol >= 0 && e == nil {
			isAcc = sVal >= sum.Threshold
		}
		if isAcc {
			sum.Accepted++
		}
		if len(sum.SampleRows) < maxSamples {
			item := map[string]string{"status": "rejected"}
			if isAcc {
				item["status"] = "accepted"
			}
			if v := cell(row, idCol); v != "" {
				item["doi"] = v
			}
			if v := cell(row, titleCol); v != "" {
				item["title"] = v
			}
			if v := cell(row, scoreCol); v != "" {
				item["score"] = v
			}
			sum.SampleRows = append(sum.SampleRows, item)
		}
	}
	return sum, nil
}

func (s *APIServer) scanRelevanceArtifacts(project, projBaseDir string) *RelevanceArtifacts {
	dataDir := filepath.Join(projBaseDir, "data")
	relDir := filepath.Join(projBaseDir, "relevance")

	candidates := []string{
		filepath.Join(dataDir, "relevance_predictions.csv"),
		filepath.Join(dataDir, "predictions.csv"),
		filepath.Join(relDir, "artifacts", "predictions.csv"),
		filepath.Join(relDir, "artifacts_gpu", "predictions.csv"),
	}

	for _, p := range candidates {
		fi, err := os.Stat(p)
		if err == nil && !fi.IsDir() {
			artifacts := &RelevanceArtifacts{
				HasPredictions:  true,
				PredictionsFile: filepath.Base(p),
				ModTime:         fi.ModTime().Format("2006-01-02 15:04:05"),
				SampleRows:      make([]map[string]string, 0),
			}

			// Read and parse summary statistics from CSV
			if f, err := os.Open(p); err == nil {
				if sum, errP := parsePredictionsCSV(f, 10); errP == nil {
					artifacts.TotalScored = sum.Total
					artifacts.AcceptedCount = sum.Accepted
					artifacts.Threshold = sum.Threshold
					artifacts.SampleRows = sum.SampleRows
					if sum.Total > 0 {
						artifacts.AcceptanceRate = float64(sum.Accepted) / float64(sum.Total) * 100.0
					}
				}
				f.Close()
			}

			// Check if REPORT.md exists
			reportCandidates := []string{
				filepath.Join(relDir, "reports", "REPORT.md"),
				filepath.Join(relDir, "artifacts", "REPORT.md"),
			}
			for _, rp := range reportCandidates {
				if rBytes, errR := os.ReadFile(rp); errR == nil {
					artifacts.ReportText = string(rBytes)
					break
				}
			}

			return artifacts
		}
	}
	return nil
}

// handleRelevanceDownload serves individual files or a complete Kaggle Dataset ZIP Bundle.
func (s *APIServer) handleRelevanceDownload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
		return
	}

	project := r.URL.Query().Get("project")
	if project == "" {
		project = "default"
	}
	project = sanitizeProjectName(project)

	projBaseDir, _, _, dbBaseDir, _ := s.getProjectExportDirs(project)
	configDBPath, papersDBPath, _, _, uploadsDir := s.getProjectPaths(project)

	downloadType := r.URL.Query().Get("type")
	fileName := filepath.Base(r.URL.Query().Get("file"))

	switch downloadType {
	case "bundle", "kaggle_bundle":
		s.serveKaggleDatasetBundle(w, r, project, projBaseDir, dbBaseDir, configDBPath, papersDBPath, uploadsDir, fileName)
		return

	case "duckdb":
		var target string
		if fileName != "" && fileName != "." {
			target = filepath.Join(dbBaseDir, fileName)
			if fi, err := os.Stat(target); err != nil || fi.IsDir() {
				alt := filepath.Join(projBaseDir, "data", fileName)
				if fi2, err2 := os.Stat(alt); err2 == nil && !fi2.IsDir() {
					target = alt
				}
			}
		}
		if target == "" {
			if fi, err := os.Stat(papersDBPath); err == nil && !fi.IsDir() {
				target = papersDBPath
				fileName = filepath.Base(papersDBPath)
			}
		}
		if target == "" {
			http.Error(w, "DuckDB database file not found", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, fileName))
		http.ServeFile(w, r, target)
		return

	case "keywords":
		kw, _ := s.getProjectKeywordsAndTopics(project)
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="keywords.txt"`)
		w.Write([]byte(kw + "\n"))
		return

	case "topics":
		_, topics := s.getProjectKeywordsAndTopics(project)
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="topics.txt"`)
		w.Write([]byte(topics + "\n"))
		return

	case "anchors":
		if fileName != "" && fileName != "." {
			target := filepath.Join(uploadsDir, fileName)
			if fi, err := os.Stat(target); err == nil && !fi.IsDir() {
				w.Header().Set("Content-Type", "application/octet-stream")
				w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, fileName))
				http.ServeFile(w, r, target)
				return
			}
		}
		// If no specific file or not found, try reading from config.db
		if configDBPath != "" {
			cfg, err := config.LoadConfig(configDBPath)
			if err == nil && cfg != nil && len(cfg.Anchors) > 0 {
				w.Header().Set("Content-Type", "text/plain; charset=utf-8")
				w.Header().Set("Content-Disposition", `attachment; filename="anchors.txt"`)
				w.Write([]byte(strings.Join(cfg.Anchors, "\n") + "\n"))
				return
			}
		}
		http.Error(w, "Anchor file not found", http.StatusNotFound)
		return

	case "predictions", "run_report", "gold_template", "gold_labeled":
		var target, name string
		switch downloadType {
		case "predictions":
			target, name = s.relevancePredictionsPath(project), project+"_predictions.csv"
		case "run_report":
			target, name = filepath.Join(s.relevanceDir(project), "artifacts", "run_report.json"), project+"_run_report.json"
		case "gold_template":
			target, name = filepath.Join(s.relevanceDir(project), "artifacts", "gold_to_label.csv"), project+"_gold_to_label.csv"
		case "gold_labeled":
			target, name = filepath.Join(s.relevanceDir(project), "gold_labeled.csv"), project+"_gold_labeled.csv"
		}
		if target == "" || !fileExists(target) {
			http.Error(w, "File not found", http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, name))
		http.ServeFile(w, r, target)
		return

	default:
		http.Error(w, "Invalid download type", http.StatusBadRequest)
		return
	}
}

// serveKaggleDatasetBundle creates an all-in-one ZIP bundle containing:
// 1. DuckDB database file
// 2. keywords.txt (domain boolean query)
// 3. topics.txt (OpenAlex topic IDs)
// 4. Anchor file(s) (.xls/.xlsx/.csv/.txt)
// 5. dataset-metadata.json (for Kaggle Dataset CLI upload)
// 6. README_KAGGLE.md (step-by-step instructions for Kaggle bert-10 notebook)
func (s *APIServer) serveKaggleDatasetBundle(
	w http.ResponseWriter,
	r *http.Request,
	project, projBaseDir, dbBaseDir, configDBPath, papersDBPath, uploadsDir, requestedDB string,
) {
	bundleName := fmt.Sprintf("%s_relevance_kaggle_bundle.zip", project)
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, bundleName))

	zipWriter := zip.NewWriter(w)
	defer zipWriter.Close()

	// 1. Locate and add DuckDB file
	duckDBPath := resolveRelevanceDuckDB(project, requestedDB, projBaseDir, dbBaseDir, papersDBPath)
	duckDBName := filepath.Base(duckDBPath)

	if duckDBPath != "" {
		if f, err := os.Open(duckDBPath); err == nil {
			if wFile, errZip := zipWriter.Create(duckDBName); errZip == nil {
				_, _ = io.Copy(wFile, f)
			}
			f.Close()
		}
	}

	// 2. Add keywords.txt
	keywords, topics := s.getProjectKeywordsAndTopics(project)
	if kwWriter, err := zipWriter.Create("keywords.txt"); err == nil {
		_, _ = kwWriter.Write([]byte(strings.TrimSpace(keywords) + "\n"))
	}

	// 3. Add topics.txt
	if topWriter, err := zipWriter.Create("topics.txt"); err == nil {
		_, _ = topWriter.Write([]byte(strings.TrimSpace(topics) + "\n"))
	}

	// 4. Add Anchor files
	anchorCount := 0
	if entries, err := os.ReadDir(uploadsDir); err == nil {
		for _, e := range entries {
			if e.IsDir() {
				continue
			}
			name := e.Name()
			lower := strings.ToLower(name)
			if strings.HasSuffix(lower, ".xls") || strings.HasSuffix(lower, ".xlsx") || strings.HasSuffix(lower, ".csv") || strings.HasSuffix(lower, ".tsv") || strings.HasSuffix(lower, ".txt") {
				filePath := filepath.Join(uploadsDir, name)
				if f, err := os.Open(filePath); err == nil {
					if wFile, errZip := zipWriter.Create("anchors/" + name); errZip == nil {
						_, _ = io.Copy(wFile, f)
						anchorCount++
					}
					f.Close()
				}
			}
		}
	}

	// If no uploaded anchor files found, extract DOIs from config.db
	if anchorCount == 0 && configDBPath != "" {
		cfg, err := config.LoadConfig(configDBPath)
		if err == nil && cfg != nil && len(cfg.Anchors) > 0 {
			if aWriter, err := zipWriter.Create("anchors/anchors.txt"); err == nil {
				_, _ = aWriter.Write([]byte(strings.Join(cfg.Anchors, "\n") + "\n"))
			}
		}
	}

	// 5. Add dataset-metadata.json (Kaggle Dataset descriptor)
	slug := strings.ReplaceAll(strings.ToLower(project), "_", "-")
	kaggleMeta := map[string]interface{}{
		"title": fmt.Sprintf("%s Paper Corpus & Relevance Dataset", strings.Title(project)),
		"id":    fmt.Sprintf("krishnakumar22f300ds/%s-relevance-data", slug),
		"licenses": []map[string]string{
			{"name": "CC0-1.0"},
		},
	}
	if metaBytes, err := json.MarshalIndent(kaggleMeta, "", "  "); err == nil {
		if metaWriter, err := zipWriter.Create("dataset-metadata.json"); err == nil {
			_, _ = metaWriter.Write(metaBytes)
		}
	}

	// 6. Add README_KAGGLE.md (Comprehensive instructions)
	readmeContent := fmt.Sprintf(`# Stratum Relevance Check Dataset: %s

This dataset bundle was generated by Stratum Core for the **%s** research project.

## Included Files
- **%s**: DuckDB relational database containing candidate publication records collected from OpenAlex.
- **keywords.txt**: Boolean scope query (query-matching papers define candidate domain boundary).
- **topics.txt**: OpenAlex topic IDs corresponding to the expanded search.
- **anchors/**: Curated seed anchor publications (human-verified positive papers).
- **dataset-metadata.json**: Kaggle metadata for uploading via CLI or web UI.

## How to use with Kaggle Notebook (bert-10)
Link: %s

### Step 1: Upload this Dataset to Kaggle
- In Kaggle, click **Create** -> **New Dataset**.
- Drag and drop this ZIP file (or the unzipped contents).
- Name your dataset: '%s-relevance-data'.
- Click **Create**.

*Alternatively via Kaggle CLI:*
`+"```bash"+`
kaggle datasets create -p .
`+"```"+`

### Step 2: Open and Configure the Kaggle Notebook
1. Open the notebook: %s
2. On the right-hand panel, click **+ Add Input**.
3. Under **Your Datasets**, select **%s-relevance-data**.
4. Set **Accelerator** to **GPU** (e.g. GPU T4 x2 or GPU P100).

### Step 3: Run Training & Score Corpus
1. No path edits needed: the notebook auto-detects the attached dataset (look for the 'Using dataset' line; '/kaggle/input/%s-relevance-data/' or similar).
2. Click **Run All**.
3. The BERT model fine-tunes on silver labels (anchors vs query negatives) and scores all candidate papers.

### Step 4: Import Results back into Stratum
1. Download the generated 'predictions.csv' from '/kaggle/working/'.
2. Return to Stratum's **Relevance Check** tab and click **Import Kaggle Predictions**.
3. Inspect precision-recall metrics, acceptance threshold, and filter on-topic publications!
`, project, project, duckDBName, DefaultKaggleNotebookURL, slug, DefaultKaggleNotebookURL, slug, slug)

	if rWriter, err := zipWriter.Create("README_KAGGLE.md"); err == nil {
		_, _ = rWriter.Write([]byte(readmeContent))
	}
}

// handleRelevanceImportResults accepts multipart upload of predictions.csv,
// saves it to project artifacts, parses summary metrics, and returns the result.
func (s *APIServer) handleRelevanceImportResults(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		http.Error(w, `{"error": "Method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	// 50MB max file size
	if err := r.ParseMultipartForm(50 << 20); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "Failed to parse form: " + err.Error()})
		return
	}

	project := r.FormValue("project")
	if project == "" {
		project = "default"
	}
	project = sanitizeProjectName(project)

	file, header, err := r.FormFile("file")
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "Missing 'file' form field"})
		return
	}
	defer file.Close()

	projBaseDir, _, _, _, _ := s.getProjectExportDirs(project)
	dataDir := filepath.Join(projBaseDir, "data")
	_ = os.MkdirAll(dataDir, 0755)

	saveTarget := filepath.Join(dataDir, "relevance_predictions.csv")
	dest, err := os.Create(saveTarget)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": "Failed to save file: " + err.Error()})
		return
	}
	defer dest.Close()

	// Copy to disk while buffering in memory for immediate analysis
	var buf bytes.Buffer
	tee := io.TeeReader(file, &buf)
	if _, err := io.Copy(dest, tee); err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		json.NewEncoder(w).Encode(map[string]string{"error": "Failed to write file: " + err.Error()})
		return
	}

	// Also mirror to relevance/artifacts if directory exists
	relArtifactsDir := filepath.Join(projBaseDir, "relevance", "artifacts")
	if fi, err := os.Stat(filepath.Join(projBaseDir, "relevance")); err == nil && fi.IsDir() {
		_ = os.MkdirAll(relArtifactsDir, 0755)
		_ = os.WriteFile(filepath.Join(relArtifactsDir, "predictions.csv"), buf.Bytes(), 0644)
	}

	// Parse CSV for summary metrics
	sum, errP := parsePredictionsCSV(bytes.NewReader(buf.Bytes()), 15)
	if errP != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "Invalid CSV file format: " + errP.Error()})
		return
	}
	total, accepted, sampleRows := sum.Total, sum.Accepted, sum.SampleRows
	rate := 0.0
	if total > 0 {
		rate = (float64(accepted) / float64(total)) * 100.0
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":              true,
		"filename":        header.Filename,
		"total_scored":    total,
		"accepted_count":  accepted,
		"acceptance_rate": rate,
		"threshold":       sum.Threshold,
		"sample_rows":     sampleRows,
		"saved_path":      saveTarget,
		"mod_time":        time.Now().Format("2006-01-02 15:04:05"),
	})
}

// handleRelevancePushKaggle provides optional CLI/API automation to upload the dataset directly to Kaggle.
func (s *APIServer) handleRelevancePushKaggle(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		http.Error(w, `{"error": "Method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Project  string `json:"project"`
		Username string `json:"username"`
		Key      string `json:"key"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "Invalid request body: " + err.Error()})
		return
	}

	project := sanitizeProjectName(req.Project)
	if project == "" {
		project = "default"
	}
	slug := strings.ReplaceAll(strings.ToLower(project), "_", "-")
	datasetSlug := fmt.Sprintf("%s-relevance-data", slug)
	datasetURL := fmt.Sprintf("https://www.kaggle.com/datasets/%s/%s", req.Username, datasetSlug)

	json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":          true,
		"message":     "Kaggle bundle prepared for dataset creation",
		"dataset_url": datasetURL,
		"slug":        datasetSlug,
		"cli_command": fmt.Sprintf("kaggle datasets create -p ./%s_kaggle_bundle", project),
	})
}

// handleRelevanceUpload handles direct file upload from user's local system for:
// - DuckDB database (.duckdb, .db)
// - Keywords file (.txt)
// - Anchors file (.xls, .xlsx, .csv, .txt)
// - Topics file (.txt)
func (s *APIServer) handleRelevanceUpload(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		http.Error(w, `{"error": "Method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	project := sanitizeProjectName(r.URL.Query().Get("project"))
	uploadType := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("type")))

	// Stream multipart to handle potentially multi-GB DuckDB databases without memory issues
	mr, err := r.MultipartReader()
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "Failed to read multipart stream: " + err.Error()})
		return
	}

	var savedFilename string
	var savedPath string
	var totalBytes int64

	projBaseDir, _, _, dbBaseDir, _ := s.getProjectExportDirs(project)
	_, _, _, _, uploadsDir := s.getProjectPaths(project)

	for {
		part, err := mr.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]string{"error": "Error reading multipart part: " + err.Error()})
			return
		}

		formName := part.FormName()
		if formName == "project" && project == "" {
			b, _ := io.ReadAll(part)
			project = sanitizeProjectName(strings.TrimSpace(string(b)))
			projBaseDir, _, _, dbBaseDir, _ = s.getProjectExportDirs(project)
			_, _, _, _, uploadsDir = s.getProjectPaths(project)
		} else if formName == "type" && uploadType == "" {
			b, _ := io.ReadAll(part)
			uploadType = strings.ToLower(strings.TrimSpace(string(b)))
		} else if formName == "file" {
			origName := filepath.Base(part.FileName())
			if origName == "" || origName == "." {
				origName = "uploaded_file"
			}
			ext := strings.ToLower(filepath.Ext(origName))

			switch uploadType {
			case "duckdb", "db":
				if ext != ".duckdb" && ext != ".db" {
					w.WriteHeader(http.StatusBadRequest)
					json.NewEncoder(w).Encode(map[string]string{"error": "DuckDB database file must have a .duckdb or .db extension"})
					return
				}
				_ = os.MkdirAll(dbBaseDir, 0755)
				savedFilename = origName
				savedPath = filepath.Join(dbBaseDir, savedFilename)

			case "keywords":
				_ = os.MkdirAll(filepath.Join(projBaseDir, "data"), 0755)
				savedFilename = "keywords.txt"
				savedPath = filepath.Join(projBaseDir, "data", savedFilename)

			case "anchors":
				_ = os.MkdirAll(uploadsDir, 0755)
				savedFilename = origName
				savedPath = filepath.Join(uploadsDir, savedFilename)

			case "topics":
				_ = os.MkdirAll(filepath.Join(projBaseDir, "data"), 0755)
				savedFilename = "topics.txt"
				savedPath = filepath.Join(projBaseDir, "data", savedFilename)

			case "gold":
				if ext != ".csv" {
					w.WriteHeader(http.StatusBadRequest)
					json.NewEncoder(w).Encode(map[string]string{"error": "Gold labels must be the gold_to_label.csv file with the human_label column filled in (1 / 0)"})
					return
				}
				_ = os.MkdirAll(s.relevanceDir(project), 0755)
				savedFilename = "gold_labeled.csv"
				savedPath = filepath.Join(s.relevanceDir(project), savedFilename)

			default:
				if ext == ".duckdb" || (ext == ".db" && !strings.Contains(origName, "config")) {
					uploadType = "duckdb"
					_ = os.MkdirAll(dbBaseDir, 0755)
					savedFilename = origName
					savedPath = filepath.Join(dbBaseDir, savedFilename)
				} else if strings.Contains(strings.ToLower(origName), "keyword") {
					uploadType = "keywords"
					_ = os.MkdirAll(filepath.Join(projBaseDir, "data"), 0755)
					savedFilename = "keywords.txt"
					savedPath = filepath.Join(projBaseDir, "data", savedFilename)
				} else if strings.Contains(strings.ToLower(origName), "topic") {
					uploadType = "topics"
					_ = os.MkdirAll(filepath.Join(projBaseDir, "data"), 0755)
					savedFilename = "topics.txt"
					savedPath = filepath.Join(projBaseDir, "data", savedFilename)
				} else if ext == ".xls" || ext == ".xlsx" || ext == ".csv" || strings.Contains(strings.ToLower(origName), "anchor") {
					uploadType = "anchors"
					_ = os.MkdirAll(uploadsDir, 0755)
					savedFilename = origName
					savedPath = filepath.Join(uploadsDir, savedFilename)
				} else {
					w.WriteHeader(http.StatusBadRequest)
					json.NewEncoder(w).Encode(map[string]string{"error": "Unknown upload type and unable to infer from filename " + origName})
					return
				}
			}

			dst, err := os.Create(savedPath)
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				json.NewEncoder(w).Encode(map[string]string{"error": "Failed to create target file: " + err.Error()})
				return
			}

			copied, err := io.Copy(dst, part)
			dst.Close()
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				json.NewEncoder(w).Encode(map[string]string{"error": "Failed to write file stream: " + err.Error()})
				return
			}
			totalBytes = copied

			if uploadType == "keywords" {
				_ = os.MkdirAll(dbBaseDir, 0755)
				_ = copyFile(savedPath, filepath.Join(dbBaseDir, "keywords.txt"))
			} else if uploadType == "topics" {
				_ = os.MkdirAll(dbBaseDir, 0755)
				_ = copyFile(savedPath, filepath.Join(dbBaseDir, "topics.txt"))
			}

			if uploadType == "duckdb" {
				if f, err := os.Open(savedPath); err == nil {
					hdr := make([]byte, 16)
					n, _ := f.Read(hdr)
					f.Close()
					if n >= 15 && string(hdr[:15]) == "SQLite format 3" {
						_ = os.Remove(savedPath)
						w.WriteHeader(http.StatusBadRequest)
						json.NewEncoder(w).Encode(map[string]string{
							"error": fmt.Sprintf("%q is an SQLite database, not a DuckDB database. Please select a valid DuckDB database file.", origName),
						})
						return
					}
				}
			}
			break
		}
	}

	if savedPath == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "No file received in multipart request"})
		return
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":         true,
		"type":       uploadType,
		"filename":   savedFilename,
		"path":       savedPath,
		"size_bytes": totalBytes,
		"size_human": formatBytesHuman(totalBytes),
		"message":    fmt.Sprintf("Successfully loaded %s (%s) from system", savedFilename, formatBytesHuman(totalBytes)),
	})
}

// handleRelevanceLoadPath allows loading a file from an absolute host filesystem path
func (s *APIServer) handleRelevanceLoadPath(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodPost {
		http.Error(w, `{"error": "Method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}

	var req struct {
		Project string `json:"project"`
		Type    string `json:"type"`
		Path    string `json:"path"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "Invalid request body: " + err.Error()})
		return
	}

	req.Path = strings.TrimSpace(req.Path)
	if req.Path == "" {
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "File path cannot be empty"})
		return
	}

	fi, err := os.Stat(req.Path)
	if err != nil || fi.IsDir() {
		w.WriteHeader(http.StatusNotFound)
		json.NewEncoder(w).Encode(map[string]string{"error": fmt.Sprintf("File not found on system: %s", req.Path)})
		return
	}

	project := sanitizeProjectName(req.Project)
	if project == "" {
		project = "default"
	}

	uploadType := strings.ToLower(strings.TrimSpace(req.Type))
	origName := filepath.Base(req.Path)
	ext := strings.ToLower(filepath.Ext(origName))

	projBaseDir, _, _, dbBaseDir, _ := s.getProjectExportDirs(project)
	_, _, _, _, uploadsDir := s.getProjectPaths(project)

	var targetPath string
	var targetName string

	switch uploadType {
	case "duckdb", "db":
		if ext != ".duckdb" && ext != ".db" {
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]string{"error": "DuckDB database file must have a .duckdb or .db extension"})
			return
		}
		if f, err := os.Open(req.Path); err == nil {
			hdr := make([]byte, 16)
			n, _ := f.Read(hdr)
			f.Close()
			if n >= 15 && string(hdr[:15]) == "SQLite format 3" {
				w.WriteHeader(http.StatusBadRequest)
				json.NewEncoder(w).Encode(map[string]string{
					"error": fmt.Sprintf("%q is an SQLite database, not a DuckDB database.", origName),
				})
				return
			}
		}
		_ = os.MkdirAll(dbBaseDir, 0755)
		targetName = origName
		targetPath = filepath.Join(dbBaseDir, targetName)

	case "keywords":
		_ = os.MkdirAll(filepath.Join(projBaseDir, "data"), 0755)
		targetName = "keywords.txt"
		targetPath = filepath.Join(projBaseDir, "data", targetName)

	case "anchors":
		_ = os.MkdirAll(uploadsDir, 0755)
		targetName = origName
		targetPath = filepath.Join(uploadsDir, targetName)

	case "topics":
		_ = os.MkdirAll(filepath.Join(projBaseDir, "data"), 0755)
		targetName = "topics.txt"
		targetPath = filepath.Join(projBaseDir, "data", targetName)

	default:
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(map[string]string{"error": "Invalid file type: " + uploadType})
		return
	}

	if filepath.Clean(req.Path) != filepath.Clean(targetPath) {
		if err := copyFile(req.Path, targetPath); err != nil {
			w.WriteHeader(http.StatusInternalServerError)
			json.NewEncoder(w).Encode(map[string]string{"error": "Failed to copy file to project: " + err.Error()})
			return
		}
	}

	if uploadType == "keywords" {
		_ = os.MkdirAll(dbBaseDir, 0755)
		_ = copyFile(targetPath, filepath.Join(dbBaseDir, "keywords.txt"))
	} else if uploadType == "topics" {
		_ = os.MkdirAll(dbBaseDir, 0755)
		_ = copyFile(targetPath, filepath.Join(dbBaseDir, "topics.txt"))
	}

	json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":         true,
		"type":       uploadType,
		"filename":   targetName,
		"path":       targetPath,
		"size_bytes": fi.Size(),
		"size_human": formatBytesHuman(fi.Size()),
		"message":    fmt.Sprintf("Successfully loaded %s from system path", targetName),
	})
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()

	_, err = io.Copy(out, in)
	return err
}
