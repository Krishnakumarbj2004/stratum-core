package api

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestRelevanceEndpoints(t *testing.T) {
	tempWorkspace, err := os.MkdirTemp("", "stratum_relevance_test_*")
	if err != nil {
		t.Fatalf("failed to create temp workspace: %v", err)
	}
	defer os.RemoveAll(tempWorkspace)

	project := "testproj"
	projDir := filepath.Join(tempWorkspace, "projects", project)
	dataDir := filepath.Join(projDir, "data")
	dbDir := filepath.Join(dataDir, "db")
	uploadsDir := filepath.Join(dataDir, "uploads")
	_ = os.MkdirAll(dbDir, 0755)
	_ = os.MkdirAll(uploadsDir, 0755)

	// Create dummy test files
	_ = os.WriteFile(filepath.Join(dataDir, "keywords.txt"), []byte("quantum computing OR qubit\n"), 0644)
	_ = os.WriteFile(filepath.Join(dataDir, "topics.txt"), []byte("T10001\nT10002\n"), 0644)
	_ = os.WriteFile(filepath.Join(uploadsDir, "seed_anchors.xlsx"), []byte("dummy excel data"), 0644)
	_ = os.WriteFile(filepath.Join(dbDir, "testproj.duckdb"), []byte("dummy duckdb binary data"), 0644)

	server := NewAPIServer(":8080", filepath.Join(dataDir, "papers.db"), tempWorkspace)
	if err := server.RegisterRoutes(); err != nil {
		t.Fatalf("RegisterRoutes failed: %v", err)
	}

	// 1. Test /api/relevance/status
	t.Run("Status", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/relevance/status?project="+project, nil)
		w := httptest.NewRecorder()
		server.handleRelevanceStatus(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}

		var resp RelevanceStatusResponse
		if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
			t.Fatalf("failed to parse json: %v", err)
		}

		if resp.Project != project {
			t.Errorf("expected project %s, got %s", project, resp.Project)
		}
		if !resp.KeywordsFile.Exists {
			t.Errorf("expected keywords file to exist")
		}
		if !resp.TopicsFile.Exists {
			t.Errorf("expected topics file to exist")
		}
		if len(resp.DuckDBFiles) == 0 {
			t.Errorf("expected at least 1 duckdb file")
		}
		if len(resp.AnchorFiles) == 0 {
			t.Errorf("expected at least 1 anchor file")
		}
		if !resp.AllReady {
			t.Errorf("expected AllReady to be true")
		}
		if resp.KaggleNotebookURL != DefaultKaggleNotebookURL {
			t.Errorf("expected default kaggle notebook url, got %s", resp.KaggleNotebookURL)
		}
	})

	// 2. Test /api/relevance/download?type=bundle
	t.Run("DownloadBundle", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/relevance/download?project="+project+"&type=bundle", nil)
		w := httptest.NewRecorder()
		server.handleRelevanceDownload(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}

		zipReader, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
		if err != nil {
			t.Fatalf("failed to read zip: %v", err)
		}

		expectedFiles := map[string]bool{
			"keywords.txt":              false,
			"topics.txt":                false,
			"dataset-metadata.json":     false,
			"README_KAGGLE.md":          false,
			"anchors/seed_anchors.xlsx": false,
		}

		for _, f := range zipReader.File {
			if _, ok := expectedFiles[f.Name]; ok {
				expectedFiles[f.Name] = true
			}
		}

		for fname, found := range expectedFiles {
			if !found {
				t.Errorf("expected zip to contain %s", fname)
			}
		}
	})

	// 3. Test /api/relevance/import-results
	t.Run("ImportResults", func(t *testing.T) {
		var b bytes.Buffer
		mw := multipart.NewWriter(&b)
		_ = mw.WriteField("project", project)

		fw, err := mw.CreateFormFile("file", "predictions.csv")
		if err != nil {
			t.Fatalf("failed to create form file: %v", err)
		}

		csvContent := "doi,title,score,label\n10.1001/a,Quantum Kernel,0.95,1\n10.1002/b,Noise Paper,0.12,0\n"
		_, _ = io.WriteString(fw, csvContent)
		_ = mw.Close()

		req := httptest.NewRequest(http.MethodPost, "/api/relevance/import-results", &b)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		w := httptest.NewRecorder()
		server.handleRelevanceImportResults(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}

		var res map[string]interface{}
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
			t.Fatalf("failed to parse json: %v", err)
		}

		if res["total_scored"] != float64(2) {
			t.Errorf("expected 2 total scored, got %v", res["total_scored"])
		}
		if res["accepted_count"] != float64(1) {
			t.Errorf("expected 1 accepted, got %v", res["accepted_count"])
		}
	})

	// 4. Test /api/relevance/push-kaggle
	t.Run("PushKaggle", func(t *testing.T) {
		body := bytes.NewBufferString(`{"project":"testproj","username":"testuser","key":"secret"}`)
		req := httptest.NewRequest(http.MethodPost, "/api/relevance/push-kaggle", body)
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		server.handleRelevancePushKaggle(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}

		var res map[string]interface{}
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
			t.Fatalf("failed to parse json: %v", err)
		}
		if res["slug"] != "testproj-relevance-data" {
			t.Errorf("expected slug testproj-relevance-data, got %v", res["slug"])
		}
	})

	// 5. Test /api/relevance/upload
	t.Run("UploadDuckDB", func(t *testing.T) {
		var b bytes.Buffer
		mw := multipart.NewWriter(&b)
		_ = mw.WriteField("project", project)
		_ = mw.WriteField("type", "duckdb")

		fw, err := mw.CreateFormFile("file", "uploaded_corpus.duckdb")
		if err != nil {
			t.Fatalf("failed to create form file: %v", err)
		}
		_, _ = io.WriteString(fw, "duckdb binary content stream")
		_ = mw.Close()

		req := httptest.NewRequest(http.MethodPost, "/api/relevance/upload?project="+project+"&type=duckdb", &b)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		w := httptest.NewRecorder()
		server.handleRelevanceUpload(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}

		var res map[string]interface{}
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
			t.Fatalf("failed to parse json: %v", err)
		}
		if res["filename"] != "uploaded_corpus.duckdb" {
			t.Errorf("expected uploaded_corpus.duckdb, got %v", res["filename"])
		}
	})

	// 6. Test /api/relevance/load-path
	t.Run("LoadSystemPath", func(t *testing.T) {
		// Create a temporary external file
		extFile := filepath.Join(tempWorkspace, "external_keywords.txt")
		_ = os.WriteFile(extFile, []byte("quantum cryptography OR qkd\n"), 0644)

		body := bytes.NewBufferString(fmt.Sprintf(`{"project":"%s","type":"keywords","path":"%s"}`, project, extFile))
		req := httptest.NewRequest(http.MethodPost, "/api/relevance/load-path", body)
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		server.handleRelevanceLoadPath(w, req)

		if w.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", w.Code, w.Body.String())
		}

		var res map[string]interface{}
		if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
			t.Fatalf("failed to parse json: %v", err)
		}
		if res["filename"] != "keywords.txt" {
			t.Errorf("expected keywords.txt, got %v", res["filename"])
		}
	})
}

func TestParsePredictionsCSVFormats(t *testing.T) {
	cases := []struct {
		name, csv       string
		total, accepted int
		threshold       float64
	}{
		{"bert notebook format", "id,doi,title,relevance_score,label,threshold\nW1,10.1/a,A,0.91,1,0.62\nW2,,B,0.70,0,0.62\nW3,,C,0.12,0,0.62\n", 3, 1, 0.62},
		{"legacy relevance_prob/pred", "id,relevance_prob,pred\nW1,0.91,1\nW2,0.12,0\nW3,0.77,1\n", 3, 2, 0.5},
		{"score only uses threshold", "doi,score\na,0.9\nb,0.4\n", 2, 1, 0.5},
		{"BOM and ragged rows", "\xef\xbb\xbfid,score,label\nW1,0.9,true\nW2,0.1\n", 2, 1, 0.5},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sum, err := parsePredictionsCSV(bytes.NewReader([]byte(c.csv)), 5)
			if err != nil {
				t.Fatal(err)
			}
			if sum.Total != c.total || sum.Accepted != c.accepted || sum.Threshold != c.threshold {
				t.Errorf("got total=%d accepted=%d thr=%v; want %d %d %v",
					sum.Total, sum.Accepted, sum.Threshold, c.total, c.accepted, c.threshold)
			}
		})
	}
}
