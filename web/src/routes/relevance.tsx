import { useState, useEffect, useRef, useCallback } from 'react'
import { Link } from '@tanstack/react-router'
import {
  Sparkles,
  Database,
  FileText,
  Target,
  Layers,
  Download,
  ExternalLink,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  UploadCloud,
  Copy,
  Check,
  Terminal,
  Info,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  FileSpreadsheet,
  Upload,
  HardDrive,
  X,
} from 'lucide-react'
import { useProject } from '../context/ProjectContext'

interface RelevanceFileInfo {
  name: string
  path: string
  size_bytes: number
  size_human: string
  mod_time: string
  exists: boolean
  count?: number
  preview?: string
}

interface RelevanceArtifacts {
  has_predictions: boolean
  predictions_file?: string
  total_scored?: number
  accepted_count?: number
  acceptance_rate?: number
  threshold?: number
  sample_rows?: Array<{
    doi?: string
    title?: string
    score?: string
    status?: 'accepted' | 'rejected'
  }>
  report_text?: string
  mod_time?: string
}

interface RelevanceStatusResponse {
  project: string
  kaggle_notebook_url: string
  duckdb_files: RelevanceFileInfo[]
  selected_duckdb?: RelevanceFileInfo
  keywords_file: RelevanceFileInfo
  topics_file: RelevanceFileInfo
  anchor_files: RelevanceFileInfo[]
  selected_anchor?: RelevanceFileInfo
  all_ready: boolean
  has_artifacts: boolean
  artifacts_summary?: RelevanceArtifacts
}

interface Toast {
  id: string
  type: 'success' | 'error' | 'info'
  title: string
  message: string
}

export function RelevanceCheck() {
  const { activeProject } = useProject()

  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<RelevanceStatusResponse | null>(null)
  const [selectedDBName, setSelectedDBName] = useState<string>('')
  const [selectedAnchorName, setSelectedAnchorName] = useState<string>('')
  const [toasts, setToasts] = useState<Toast[]>([])
  const [copiedKaggleCmd, setCopiedKaggleCmd] = useState(false)
  const [copiedKaggleURL, setCopiedKaggleURL] = useState(false)
  const [importing, setImporting] = useState(false)
  const [isReportOpen, setIsReportOpen] = useState(false)
  const [activeTab, setActiveTab] = useState<'pipeline' | 'dataset' | 'results'>('pipeline')

  // Upload & Path loading states
  const [uploadingType, setUploadingType] = useState<string | null>(null)
  const [loadingPathType, setLoadingPathType] = useState<string | null>(null)
  const [activePathInput, setActivePathInput] = useState<string | null>(null)
  const [pathInputVal, setPathInputVal] = useState<string>('')
  const [isDragOverDropzone, setIsDragOverDropzone] = useState(false)

  // File input refs for system browsing
  const duckdbInputRef = useRef<HTMLInputElement>(null)
  const keywordsInputRef = useRef<HTMLInputElement>(null)
  const anchorsInputRef = useRef<HTMLInputElement>(null)
  const topicsInputRef = useRef<HTMLInputElement>(null)
  const genericInputRef = useRef<HTMLInputElement>(null)
  const predictionsInputRef = useRef<HTMLInputElement>(null)

  const showToast = useCallback((type: 'success' | 'error' | 'info', title: string, message: string) => {
    const id = Math.random().toString(36).substring(2, 9)
    setToasts((prev) => [...prev, { id, type, title, message }])
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id))
    }, 4500)
  }, [])

  const fetchStatus = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(`/api/relevance/status?project=${encodeURIComponent(activeProject)}`)
      if (!res.ok) {
        throw new Error(`Server returned ${res.status}: ${res.statusText}`)
      }
      const json: RelevanceStatusResponse = await res.json()
      setData(json)
      if (json.selected_duckdb && !selectedDBName) {
        setSelectedDBName(json.selected_duckdb.name)
      } else if (json.duckdb_files.length > 0 && !selectedDBName) {
        setSelectedDBName(json.duckdb_files[0].name)
      }
      if (json.selected_anchor && !selectedAnchorName) {
        setSelectedAnchorName(json.selected_anchor.name)
      } else if (json.anchor_files.length > 0 && !selectedAnchorName) {
        setSelectedAnchorName(json.anchor_files[0].name)
      }
    } catch (err) {
      showToast('error', 'Failed to fetch relevance status', String(err))
    } finally {
      setLoading(false)
    }
  }, [activeProject, selectedDBName, selectedAnchorName, showToast])

  useEffect(() => {
    fetchStatus()
  }, [fetchStatus])

  const handleCopyCmd = (text: string) => {
    navigator.clipboard.writeText(text)
    setCopiedKaggleCmd(true)
    setTimeout(() => setCopiedKaggleCmd(false), 2000)
  }

  const handleCopyURL = (url: string) => {
    navigator.clipboard.writeText(url)
    setCopiedKaggleURL(true)
    setTimeout(() => setCopiedKaggleURL(false), 2000)
  }

  // Handle uploading files directly from local system
  const handleUploadFile = async (file: File, type?: 'duckdb' | 'keywords' | 'anchors' | 'topics') => {
    const formData = new FormData()
    formData.append('project', activeProject)
    if (type) {
      formData.append('type', type)
    }
    formData.append('file', file)

    const uploadKey = type || 'generic'
    setUploadingType(uploadKey)

    try {
      const url = `/api/relevance/upload?project=${encodeURIComponent(activeProject)}${
        type ? `&type=${encodeURIComponent(type)}` : ''
      }`
      const res = await fetch(url, {
        method: 'POST',
        body: formData,
      })

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}))
        throw new Error(errJson.error || `Upload failed with status ${res.status}`)
      }

      const result = await res.json()
      showToast('success', 'File Loaded from System', result.message || `Successfully loaded ${result.filename}`)
      await fetchStatus()

      if (result.type === 'duckdb') {
        setSelectedDBName(result.filename)
      } else if (result.type === 'anchors') {
        setSelectedAnchorName(result.filename)
      }
    } catch (err) {
      showToast('error', 'Upload Failed', String(err))
    } finally {
      setUploadingType(null)
    }
  }

  // Handle loading a file from an absolute filesystem path on the host
  const handleLoadPath = async (path: string, type: 'duckdb' | 'keywords' | 'anchors' | 'topics') => {
    const cleanPath = path.trim()
    if (!cleanPath) {
      showToast('error', 'Invalid Path', 'Please enter a valid system path')
      return
    }

    setLoadingPathType(type)
    try {
      const res = await fetch('/api/relevance/load-path', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project: activeProject,
          type,
          path: cleanPath,
        }),
      })

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}))
        throw new Error(errJson.error || `Failed to load path: status ${res.status}`)
      }

      const result = await res.json()
      showToast('success', 'File Loaded from Path', result.message || `Loaded ${result.filename}`)
      setActivePathInput(null)
      setPathInputVal('')
      await fetchStatus()

      if (type === 'duckdb') {
        setSelectedDBName(result.filename)
      } else if (type === 'anchors') {
        setSelectedAnchorName(result.filename)
      }
    } catch (err) {
      showToast('error', 'Path Loading Failed', String(err))
    } finally {
      setLoadingPathType(null)
    }
  }

  // Handle importing predictions CSV from Kaggle
  const handleImportPredictions = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files || files.length === 0) return

    const file = files[0]
    const formData = new FormData()
    formData.append('project', activeProject)
    formData.append('file', file)

    setImporting(true)
    try {
      const res = await fetch('/api/relevance/import-results', {
        method: 'POST',
        body: formData,
      })
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}))
        throw new Error(errJson.error || `Server responded with ${res.status}`)
      }
      const result = await res.json()
      showToast(
        'success',
        'Kaggle Predictions Imported',
        `Parsed ${result.total_scored} papers: ${result.accepted_count} accepted (${result.acceptance_rate.toFixed(1)}%)`
      )
      await fetchStatus()
      setActiveTab('results')
    } catch (err) {
      showToast('error', 'Import Failed', String(err))
    } finally {
      setImporting(false)
      if (predictionsInputRef.current) {
        predictionsInputRef.current.value = ''
      }
    }
  }

  // Drag and drop handlers for the dropzone
  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragOverDropzone(false)
    const files = e.dataTransfer.files
    if (!files || files.length === 0) return

    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      const name = file.name.toLowerCase()

      let inferredType: 'duckdb' | 'keywords' | 'anchors' | 'topics' | undefined
      if (name.endsWith('.duckdb') || (name.endsWith('.db') && !name.includes('config'))) {
        inferredType = 'duckdb'
      } else if (name.includes('keyword')) {
        inferredType = 'keywords'
      } else if (name.includes('topic')) {
        inferredType = 'topics'
      } else if (name.endsWith('.xls') || name.endsWith('.xlsx') || name.endsWith('.csv') || name.includes('anchor')) {
        inferredType = 'anchors'
      }

      await handleUploadFile(file, inferredType)
    }
  }

  const selectedDB = data?.duckdb_files.find((f) => f.name === selectedDBName) || data?.selected_duckdb
  const selectedAnchor = data?.anchor_files.find((f) => f.name === selectedAnchorName) || data?.selected_anchor

  const kaggleNotebookURL = data?.kaggle_notebook_url || 'https://www.kaggle.com/code/krishnakumar22f300ds/bert-10'
  const kaggleBundleDownloadURL = `/api/relevance/download?project=${encodeURIComponent(activeProject)}&type=bundle&file=${encodeURIComponent(
    selectedDBName
  )}`

  return (
    <div className="flex flex-col gap-8 pb-16 w-full max-w-7xl mx-auto">
      {/* Hidden File Inputs for System File Dialogs */}
      <input
        ref={duckdbInputRef}
        type="file"
        accept=".duckdb,.db"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files[0]) {
            handleUploadFile(e.target.files[0], 'duckdb')
            e.target.value = ''
          }
        }}
      />
      <input
        ref={keywordsInputRef}
        type="file"
        accept=".txt,.query"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files[0]) {
            handleUploadFile(e.target.files[0], 'keywords')
            e.target.value = ''
          }
        }}
      />
      <input
        ref={anchorsInputRef}
        type="file"
        accept=".xls,.xlsx,.csv,.txt"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files[0]) {
            handleUploadFile(e.target.files[0], 'anchors')
            e.target.value = ''
          }
        }}
      />
      <input
        ref={topicsInputRef}
        type="file"
        accept=".txt,.csv"
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files[0]) {
            handleUploadFile(e.target.files[0], 'topics')
            e.target.value = ''
          }
        }}
      />
      <input
        ref={genericInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) {
            for (let i = 0; i < e.target.files.length; i++) {
              handleUploadFile(e.target.files[i])
            }
            e.target.value = ''
          }
        }}
      />

      {/* Toast Notifications */}
      <div className="fixed top-5 right-5 z-50 flex flex-col gap-2 pointer-events-none max-w-sm w-full">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={`pointer-events-auto flex items-start gap-3 p-3.5 rounded shadow-lg border backdrop-blur-md transition-all text-xs ${
              toast.type === 'success'
                ? 'bg-emerald-50/95 dark:bg-emerald-950/90 border-emerald-300 dark:border-emerald-800 text-emerald-900 dark:text-emerald-100'
                : toast.type === 'error'
                  ? 'bg-rose-50/95 dark:bg-rose-950/90 border-rose-300 dark:border-rose-800 text-rose-900 dark:text-rose-100'
                  : 'bg-zinc-50/95 dark:bg-zinc-900/90 border-zinc-300 dark:border-zinc-700 text-zinc-900 dark:text-zinc-100'
            }`}
          >
            {toast.type === 'success' && (
              <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
            )}
            {toast.type === 'error' && (
              <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
            )}
            {toast.type === 'info' && (
              <Info className="h-4 w-4 text-zinc-600 dark:text-zinc-400 shrink-0 mt-0.5" />
            )}
            <div className="flex flex-col gap-0.5 min-w-0">
              <span className="font-mono font-bold">{toast.title}</span>
              <span className="font-sans opacity-90 leading-tight break-words">{toast.message}</span>
            </div>
          </div>
        ))}
      </div>

      {/* Top Header & Breadcrumbs */}
      <div className="flex flex-col gap-4 border-b border-zinc-200 dark:border-zinc-800 pb-5 pt-2">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <Link
                to="/export"
                className="inline-flex items-center gap-1 text-xs font-mono text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 transition"
                title="Return to Download & Export"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>Download &amp; Export</span>
              </Link>
              <span className="text-zinc-300 dark:text-zinc-700">/</span>
              <span className="text-xs font-mono font-semibold text-purple-600 dark:text-purple-400">
                Relevance Check
              </span>
            </div>

            <div className="flex items-center gap-3 flex-wrap">
              <h1 className="text-xl sm:text-2xl font-mono font-bold tracking-tight text-zinc-900 dark:text-zinc-50 flex items-center gap-2.5">
                <Sparkles className="h-6 w-6 text-purple-600 dark:text-purple-400" />
                Relevance Check Studio
              </h1>
              <span className="px-2.5 py-0.5 rounded text-xs font-mono font-bold uppercase tracking-wider bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 border border-zinc-200 dark:border-zinc-700">
                Project: {activeProject}
              </span>
              {data?.all_ready && (
                <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase tracking-wider bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30">
                  Ready for Kaggle
                </span>
              )}
            </div>

            <p className="text-xs text-zinc-500 dark:text-zinc-400 font-sans max-w-3xl leading-relaxed">
              Load your DuckDB database, keywords, anchor seed papers, and topics directly from your system or project directory to fine-tune SciBERT in Kaggle notebook <code className="text-purple-600 dark:text-purple-400">bert-10</code>.
            </p>
          </div>

          {/* Action Toolbar */}
          <div className="flex items-center gap-2.5 shrink-0 flex-wrap">
            <a
              href={kaggleNotebookURL}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1.5 px-3.5 py-2 rounded text-xs font-mono font-bold bg-purple-600 hover:bg-purple-700 text-white cursor-pointer transition shadow-sm"
              title="Open the Kaggle BERT Notebook in a new tab"
            >
              <span>Open Kaggle Notebook (bert-10)</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>

            <a
              href={kaggleBundleDownloadURL}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded text-xs font-mono font-bold border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-800 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-850 cursor-pointer transition shadow-sm"
              title="Download all 4 files bundled as a Kaggle-ready ZIP dataset"
            >
              <Download className="h-3.5 w-3.5 text-purple-600 dark:text-purple-400" />
              <span>Download Kaggle Bundle</span>
            </a>

            <button
              type="button"
              onClick={fetchStatus}
              disabled={loading}
              className="flex items-center gap-1.5 px-3 py-2 rounded text-xs font-mono font-bold border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-850 cursor-pointer transition shadow-sm"
              title="Refresh project files status"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin text-purple-500' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Studio View Navigation Tabs */}
        <div className="flex items-center gap-1 border-t border-zinc-200 dark:border-zinc-800 pt-3">
          <button
            type="button"
            onClick={() => setActiveTab('pipeline')}
            className={`px-3 py-1.5 rounded text-xs font-mono font-bold transition flex items-center gap-2 cursor-pointer ${
              activeTab === 'pipeline'
                ? 'bg-zinc-200 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-900/40'
            }`}
          >
            <Sparkles className="h-3.5 w-3.5 text-purple-500" />
            <span>1. Load Files &amp; Kaggle Setup</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('dataset')}
            className={`px-3 py-1.5 rounded text-xs font-mono font-bold transition flex items-center gap-2 cursor-pointer ${
              activeTab === 'dataset'
                ? 'bg-zinc-200 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-900/40'
            }`}
          >
            <Terminal className="h-3.5 w-3.5 text-emerald-500" />
            <span>2. Kaggle Execution Guide</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('results')}
            className={`px-3 py-1.5 rounded text-xs font-mono font-bold transition flex items-center gap-2 cursor-pointer ${
              activeTab === 'results'
                ? 'bg-zinc-200 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-900/40'
            }`}
          >
            <CheckCircle2 className="h-3.5 w-3.5 text-blue-500" />
            <span>3. Audit &amp; Scored Results</span>
            {data?.has_artifacts && (
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse" />
            )}
          </button>
        </div>
      </div>

      {/* TAB 1: Load Files & Kaggle Setup */}
      {activeTab === 'pipeline' && (
        <div className="flex flex-col gap-6">
          {/* Universal Drag-and-Drop Area to Load Any File from System */}
          <div
            onDragOver={(e) => {
              e.preventDefault()
              setIsDragOverDropzone(true)
            }}
            onDragLeave={() => setIsDragOverDropzone(false)}
            onDrop={handleDrop}
            className={`flex flex-col sm:flex-row items-center justify-between gap-4 p-5 rounded-lg border-2 border-dashed transition-all ${
              isDragOverDropzone
                ? 'border-purple-500 bg-purple-50 dark:bg-purple-950/30 scale-[1.005]'
                : 'border-zinc-300 dark:border-zinc-700 bg-zinc-50/50 dark:bg-zinc-900/20 hover:border-purple-400'
            }`}
          >
            <div className="flex items-center gap-3">
              <div className="p-2.5 rounded-full bg-purple-100 dark:bg-purple-900/40 text-purple-600 dark:text-purple-400 shrink-0">
                <UploadCloud className="h-6 w-6" />
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                  Quick Load Files from your System
                </span>
                <span className="text-xs text-zinc-500 font-sans">
                  Drag and drop any of your DuckDB (<code>.duckdb</code>, <code>.db</code>), <code>keywords.txt</code>, anchor seed files (<code>.xlsx</code>, <code>.csv</code>), or <code>topics.txt</code> here.
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => genericInputRef.current?.click()}
                disabled={uploadingType !== null}
                className="flex items-center gap-1.5 px-3.5 py-2 rounded text-xs font-mono font-bold bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-800 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-850 cursor-pointer transition shadow-xs"
              >
                <Upload className="h-3.5 w-3.5 text-purple-600 dark:text-purple-400" />
                <span>{uploadingType ? 'Loading...' : 'Browse from System'}</span>
              </button>
            </div>
          </div>

          {/* Kaggle Notebook Callout Banner */}
          <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 p-4 rounded-lg border border-purple-200 dark:border-purple-900/60 bg-purple-50/50 dark:bg-purple-950/20">
            <div className="flex items-start gap-3 min-w-0">
              <div className="p-2 rounded bg-purple-100 dark:bg-purple-900/40 text-purple-600 dark:text-purple-400 shrink-0">
                <Sparkles className="h-5 w-5" />
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                  Target Kaggle Notebook: <code className="text-purple-700 dark:text-purple-300">krishnakumar22f300ds/bert-10</code>
                </span>
                <span className="text-xs text-zinc-600 dark:text-zinc-400 font-sans leading-relaxed">
                  The notebook receives your DuckDB papers database, keywords query, anchor papers, and OpenAlex topics to fine-tune SciBERT on GPU.
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleCopyURL(kaggleNotebookURL)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-mono font-bold border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-850 cursor-pointer transition shadow-xs"
              >
                {copiedKaggleURL ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copiedKaggleURL ? 'Copied Link' : 'Copy URL'}</span>
              </button>

              <a
                href={kaggleNotebookURL}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-mono font-bold bg-purple-600 hover:bg-purple-700 text-white cursor-pointer transition shadow-xs"
              >
                <span>Launch in Kaggle</span>
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </div>

          {/* 4 Essential Input Files Grid */}
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <h2 className="text-xs font-mono font-bold uppercase tracking-wider text-zinc-500 flex items-center gap-2">
                <span>The 4 Essential Input Files</span>
                <span className="text-[10px] text-zinc-400 font-normal">
                  (Load from your system or select from project)
                </span>
              </h2>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Card 1: DuckDB Database */}
              <div className="flex flex-col justify-between p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-xs">
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between border-b border-zinc-100 dark:border-zinc-850 pb-2.5">
                    <div className="flex items-center gap-2">
                      <div className="p-1.5 rounded bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400">
                        <Database className="h-4 w-4" />
                      </div>
                      <span className="font-mono text-xs font-bold uppercase text-zinc-900 dark:text-zinc-100">
                        1. DuckDB Database
                      </span>
                    </div>

                    {selectedDB ? (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                        Ready ({selectedDB.size_human})
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20">
                        Missing
                      </span>
                    )}
                  </div>

                  <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed font-sans">
                    Contains the <code>papers</code> relational table with title, abstract, DOI, and year. Load any <code>.duckdb</code> or <code>.db</code> file from your computer.
                  </p>

                  {/* Select or Load UI */}
                  {data && data.duckdb_files.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <label className="text-[10px] font-mono uppercase text-zinc-400 font-bold">
                        Select Project Database:
                      </label>
                      <select
                        value={selectedDBName}
                        onChange={(e) => setSelectedDBName(e.target.value)}
                        className="w-full bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-2 rounded font-mono text-xs text-zinc-800 dark:text-zinc-200 focus:outline-none"
                      >
                        {data.duckdb_files.map((db) => (
                          <option key={db.name} value={db.name}>
                            {db.name} ({db.size_human} - {db.mod_time})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {/* Load from System Buttons */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => duckdbInputRef.current?.click()}
                      disabled={uploadingType === 'duckdb'}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono font-bold bg-amber-50 dark:bg-amber-950/30 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/50 cursor-pointer transition shadow-xs"
                    >
                      <Upload className={`h-3.5 w-3.5 ${uploadingType === 'duckdb' ? 'animate-spin' : ''}`} />
                      <span>{uploadingType === 'duckdb' ? 'Uploading...' : 'Load DuckDB from System'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setActivePathInput(activePathInput === 'duckdb' ? null : 'duckdb')
                        setPathInputVal('')
                      }}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono font-bold bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-pointer transition"
                    >
                      <HardDrive className="h-3.5 w-3.5" />
                      <span>Enter Host Path</span>
                    </button>
                  </div>

                  {/* Host Path Input Row */}
                  {activePathInput === 'duckdb' && (
                    <div className="flex items-center gap-2 p-2 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 mt-1">
                      <input
                        type="text"
                        value={pathInputVal}
                        onChange={(e) => setPathInputVal(e.target.value)}
                        placeholder="/path/to/my_corpus.duckdb"
                        className="flex-1 bg-transparent text-xs font-mono text-zinc-900 dark:text-zinc-100 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => handleLoadPath(pathInputVal, 'duckdb')}
                        disabled={loadingPathType === 'duckdb'}
                        className="px-2.5 py-1 rounded text-[11px] font-mono font-bold bg-purple-600 text-white hover:bg-purple-700 transition"
                      >
                        {loadingPathType === 'duckdb' ? 'Loading...' : 'Load'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setActivePathInput(null)}
                        className="text-zinc-400 hover:text-zinc-600"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-850 flex items-center justify-between">
                  <span className="text-[10px] font-mono text-zinc-400 truncate max-w-[200px]" title={selectedDB?.path}>
                    {selectedDB?.path || 'No database selected'}
                  </span>
                  {selectedDB && (
                    <a
                      href={`/api/relevance/download?project=${encodeURIComponent(activeProject)}&type=duckdb&file=${encodeURIComponent(
                        selectedDB.name
                      )}`}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-mono font-semibold border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300 transition"
                      download
                    >
                      <Download className="h-3 w-3" />
                      <span>Download</span>
                    </a>
                  )}
                </div>
              </div>

              {/* Card 2: Keywords File */}
              <div className="flex flex-col justify-between p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-xs">
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between border-b border-zinc-100 dark:border-zinc-850 pb-2.5">
                    <div className="flex items-center gap-2">
                      <div className="p-1.5 rounded bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-400">
                        <FileText className="h-4 w-4" />
                      </div>
                      <span className="font-mono text-xs font-bold uppercase text-zinc-900 dark:text-zinc-100">
                        2. Keywords (Scope Query)
                      </span>
                    </div>

                    {data?.keywords_file.exists ? (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                        Ready ({data.keywords_file.size_human})
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
                        Not Configured
                      </span>
                    )}
                  </div>

                  <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed font-sans">
                    Defines the domain scope. Papers not satisfying this boolean query are confident negatives. Load <code>keywords.txt</code> from your system.
                  </p>

                  {data?.keywords_file.preview && (
                    <div className="p-2.5 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-zinc-700 dark:text-zinc-300 line-clamp-3 overflow-hidden select-all">
                      {data.keywords_file.preview}
                    </div>
                  )}

                  {/* Load from System Buttons */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => keywordsInputRef.current?.click()}
                      disabled={uploadingType === 'keywords'}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono font-bold bg-blue-50 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 hover:bg-blue-100 dark:hover:bg-blue-900/50 cursor-pointer transition shadow-xs"
                    >
                      <Upload className={`h-3.5 w-3.5 ${uploadingType === 'keywords' ? 'animate-spin' : ''}`} />
                      <span>{uploadingType === 'keywords' ? 'Uploading...' : 'Load keywords.txt from System'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setActivePathInput(activePathInput === 'keywords' ? null : 'keywords')
                        setPathInputVal('')
                      }}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono font-bold bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-pointer transition"
                    >
                      <HardDrive className="h-3.5 w-3.5" />
                      <span>Enter Host Path</span>
                    </button>
                  </div>

                  {/* Host Path Input Row */}
                  {activePathInput === 'keywords' && (
                    <div className="flex items-center gap-2 p-2 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 mt-1">
                      <input
                        type="text"
                        value={pathInputVal}
                        onChange={(e) => setPathInputVal(e.target.value)}
                        placeholder="/path/to/keywords.txt"
                        className="flex-1 bg-transparent text-xs font-mono text-zinc-900 dark:text-zinc-100 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => handleLoadPath(pathInputVal, 'keywords')}
                        disabled={loadingPathType === 'keywords'}
                        className="px-2.5 py-1 rounded text-[11px] font-mono font-bold bg-purple-600 text-white hover:bg-purple-700 transition"
                      >
                        {loadingPathType === 'keywords' ? 'Loading...' : 'Load'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setActivePathInput(null)}
                        className="text-zinc-400 hover:text-zinc-600"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-850 flex items-center justify-between">
                  <span className="text-[10px] font-mono text-zinc-400">
                    File: <code>keywords.txt</code>
                  </span>
                  {data?.keywords_file.exists && (
                    <a
                      href={`/api/relevance/download?project=${encodeURIComponent(activeProject)}&type=keywords`}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-mono font-semibold border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300 transition"
                      download
                    >
                      <Download className="h-3 w-3" />
                      <span>Download</span>
                    </a>
                  )}
                </div>
              </div>

              {/* Card 3: Anchor Seed Publications */}
              <div className="flex flex-col justify-between p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-xs">
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between border-b border-zinc-100 dark:border-zinc-850 pb-2.5">
                    <div className="flex items-center gap-2">
                      <div className="p-1.5 rounded bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400">
                        <Target className="h-4 w-4" />
                      </div>
                      <span className="font-mono text-xs font-bold uppercase text-zinc-900 dark:text-zinc-100">
                        3. Curated Positives (Anchors)
                      </span>
                    </div>

                    {selectedAnchor ? (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                        Ready ({selectedAnchor.size_human})
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20">
                        Missing
                      </span>
                    )}
                  </div>

                  <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed font-sans">
                    The human-verified ground truth positive papers. Load any seed Excel (<code>.xls</code>, <code>.xlsx</code>), CSV, or text DOIs list from your system.
                  </p>

                  {data && data.anchor_files.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      <label className="text-[10px] font-mono uppercase text-zinc-400 font-bold">
                        Target Anchor Seed File:
                      </label>
                      <select
                        value={selectedAnchorName}
                        onChange={(e) => setSelectedAnchorName(e.target.value)}
                        className="w-full bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-2 rounded font-mono text-xs text-zinc-800 dark:text-zinc-200 focus:outline-none"
                      >
                        {data.anchor_files.map((af) => (
                          <option key={af.name} value={af.name}>
                            {af.name} ({af.size_human} {af.count ? `- ${af.count} DOIs` : ''})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {/* Load from System Buttons */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => anchorsInputRef.current?.click()}
                      disabled={uploadingType === 'anchors'}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono font-bold bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 cursor-pointer transition shadow-xs"
                    >
                      <Upload className={`h-3.5 w-3.5 ${uploadingType === 'anchors' ? 'animate-spin' : ''}`} />
                      <span>{uploadingType === 'anchors' ? 'Uploading...' : 'Load Anchors from System'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setActivePathInput(activePathInput === 'anchors' ? null : 'anchors')
                        setPathInputVal('')
                      }}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono font-bold bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-pointer transition"
                    >
                      <HardDrive className="h-3.5 w-3.5" />
                      <span>Enter Host Path</span>
                    </button>
                  </div>

                  {/* Host Path Input Row */}
                  {activePathInput === 'anchors' && (
                    <div className="flex items-center gap-2 p-2 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 mt-1">
                      <input
                        type="text"
                        value={pathInputVal}
                        onChange={(e) => setPathInputVal(e.target.value)}
                        placeholder="/path/to/anchors.xlsx"
                        className="flex-1 bg-transparent text-xs font-mono text-zinc-900 dark:text-zinc-100 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => handleLoadPath(pathInputVal, 'anchors')}
                        disabled={loadingPathType === 'anchors'}
                        className="px-2.5 py-1 rounded text-[11px] font-mono font-bold bg-purple-600 text-white hover:bg-purple-700 transition"
                      >
                        {loadingPathType === 'anchors' ? 'Loading...' : 'Load'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setActivePathInput(null)}
                        className="text-zinc-400 hover:text-zinc-600"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-850 flex items-center justify-between">
                  <span className="text-[10px] font-mono text-zinc-400 truncate max-w-[200px]" title={selectedAnchor?.path}>
                    {selectedAnchor?.name || 'No anchor file'}
                  </span>
                  {selectedAnchor && (
                    <a
                      href={`/api/relevance/download?project=${encodeURIComponent(activeProject)}&type=anchors&file=${encodeURIComponent(
                        selectedAnchor.name
                      )}`}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-mono font-semibold border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300 transition"
                      download
                    >
                      <Download className="h-3 w-3" />
                      <span>Download</span>
                    </a>
                  )}
                </div>
              </div>

              {/* Card 4: OpenAlex Topics */}
              <div className="flex flex-col justify-between p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-xs">
                <div className="flex flex-col gap-3">
                  <div className="flex items-center justify-between border-b border-zinc-100 dark:border-zinc-850 pb-2.5">
                    <div className="flex items-center gap-2">
                      <div className="p-1.5 rounded bg-purple-50 dark:bg-purple-950/40 text-purple-600 dark:text-purple-400">
                        <Layers className="h-4 w-4" />
                      </div>
                      <span className="font-mono text-xs font-bold uppercase text-zinc-900 dark:text-zinc-100">
                        4. OpenAlex Topics
                      </span>
                    </div>

                    {data?.topics_file.exists ? (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                        Ready ({data.topics_file.count ? `${data.topics_file.count} IDs` : data.topics_file.size_human})
                      </span>
                    ) : (
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
                        Not Configured
                      </span>
                    )}
                  </div>

                  <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed font-sans">
                    Expanded sub-field topic IDs. Used for corpus diagnostics and hard negatives. Load <code>topics.txt</code> from your computer.
                  </p>

                  {data?.topics_file.preview && (
                    <div className="p-2.5 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-zinc-700 dark:text-zinc-300 line-clamp-3 overflow-hidden select-all">
                      {data.topics_file.preview}
                    </div>
                  )}

                  {/* Load from System Buttons */}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => topicsInputRef.current?.click()}
                      disabled={uploadingType === 'topics'}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono font-bold bg-purple-50 dark:bg-purple-950/30 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800 hover:bg-purple-100 dark:hover:bg-purple-900/50 cursor-pointer transition shadow-xs"
                    >
                      <Upload className={`h-3.5 w-3.5 ${uploadingType === 'topics' ? 'animate-spin' : ''}`} />
                      <span>{uploadingType === 'topics' ? 'Uploading...' : 'Load topics.txt from System'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setActivePathInput(activePathInput === 'topics' ? null : 'topics')
                        setPathInputVal('')
                      }}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-mono font-bold bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-pointer transition"
                    >
                      <HardDrive className="h-3.5 w-3.5" />
                      <span>Enter Host Path</span>
                    </button>
                  </div>

                  {/* Host Path Input Row */}
                  {activePathInput === 'topics' && (
                    <div className="flex items-center gap-2 p-2 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 mt-1">
                      <input
                        type="text"
                        value={pathInputVal}
                        onChange={(e) => setPathInputVal(e.target.value)}
                        placeholder="/path/to/topics.txt"
                        className="flex-1 bg-transparent text-xs font-mono text-zinc-900 dark:text-zinc-100 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => handleLoadPath(pathInputVal, 'topics')}
                        disabled={loadingPathType === 'topics'}
                        className="px-2.5 py-1 rounded text-[11px] font-mono font-bold bg-purple-600 text-white hover:bg-purple-700 transition"
                      >
                        {loadingPathType === 'topics' ? 'Loading...' : 'Load'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setActivePathInput(null)}
                        className="text-zinc-400 hover:text-zinc-600"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                </div>

                <div className="mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-850 flex items-center justify-between">
                  <span className="text-[10px] font-mono text-zinc-400">
                    File: <code>topics.txt</code>
                  </span>
                  {data?.topics_file.exists && (
                    <a
                      href={`/api/relevance/download?project=${encodeURIComponent(activeProject)}&type=topics`}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-mono font-semibold border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300 transition"
                      download
                    >
                      <Download className="h-3 w-3" />
                      <span>Download</span>
                    </a>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* All-in-One Kaggle Dataset Package Card */}
          <div className="flex flex-col gap-4 p-5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-sm">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-zinc-100 dark:border-zinc-850 pb-3">
              <div className="flex flex-col gap-0.5">
                <span className="font-mono text-xs font-bold uppercase tracking-wider text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
                  <Download className="h-4 w-4 text-purple-600 dark:text-purple-400" />
                  All-in-One Kaggle Dataset Bundle (.zip)
                </span>
                <span className="text-xs text-zinc-500 font-sans">
                  Packages the DuckDB file, <code>keywords.txt</code>, <code>topics.txt</code>, anchor files, and <code>dataset-metadata.json</code> in one archive.
                </span>
              </div>

              <a
                href={kaggleBundleDownloadURL}
                className="flex items-center gap-2 px-4 py-2 rounded text-xs font-mono font-bold bg-purple-600 hover:bg-purple-700 text-white cursor-pointer transition shadow-sm shrink-0"
                download
              >
                <Download className="h-4 w-4" />
                <span>Download Bundle ({activeProject}_relevance_kaggle_bundle.zip)</span>
              </a>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1 text-xs">
              <div className="p-3 rounded bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 flex flex-col gap-1">
                <span className="font-mono font-bold text-zinc-800 dark:text-zinc-200">1. Instant Download</span>
                <span className="text-zinc-500 leading-relaxed font-sans">
                  The ZIP includes all 4 components ready to upload to Kaggle as a private or public dataset.
                </span>
              </div>

              <div className="p-3 rounded bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 flex flex-col gap-1">
                <span className="font-mono font-bold text-zinc-800 dark:text-zinc-200">2. Metadata Included</span>
                <span className="text-zinc-500 leading-relaxed font-sans">
                  Includes <code>dataset-metadata.json</code> pre-configured with the slug <code>{activeProject}-relevance-data</code>.
                </span>
              </div>

              <div className="p-3 rounded bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 flex flex-col gap-1">
                <span className="font-mono font-bold text-zinc-800 dark:text-zinc-200">3. CLI Automation</span>
                <span className="text-zinc-500 leading-relaxed font-sans">
                  Supports instant upload via Kaggle CLI: <code>kaggle datasets create -p .</code>
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: Kaggle Execution Guide */}
      {activeTab === 'dataset' && (
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-2 p-5 rounded-lg border border-purple-200 dark:border-purple-900/50 bg-purple-50/30 dark:bg-purple-950/10">
            <h2 className="text-sm font-mono font-bold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
              <Terminal className="h-4 w-4 text-purple-600 dark:text-purple-400" />
              Step-by-Step Kaggle Execution Walkthrough
            </h2>
            <p className="text-xs text-zinc-600 dark:text-zinc-400 font-sans leading-relaxed">
              Follow these simple steps to upload your data, attach it to your Kaggle notebook, and fine-tune SciBERT with GPU acceleration.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Step 1 */}
            <div className="flex flex-col gap-2.5 p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20">
              <div className="flex items-center gap-2">
                <span className="w-5 h-5 rounded-full bg-purple-100 dark:bg-purple-900/50 text-purple-700 dark:text-purple-300 font-mono text-xs font-bold flex items-center justify-center">
                  1
                </span>
                <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                  Upload Dataset to Kaggle
                </span>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed font-sans">
                Open <a href="https://www.kaggle.com/datasets" target="_blank" rel="noopener noreferrer" className="text-purple-600 dark:text-purple-400 underline">Kaggle Datasets</a>, click <strong>+ New Dataset</strong>, and drop the downloaded ZIP file.
              </p>
              <div className="p-2.5 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-zinc-700 dark:text-zinc-300 flex items-center justify-between">
                <span>Dataset Title: {activeProject}-relevance-data</span>
                <button
                  type="button"
                  onClick={() => handleCopyCmd(`${activeProject}-relevance-data`)}
                  className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
                >
                  <Copy className="h-3 w-3" />
                </button>
              </div>
            </div>

            {/* Step 2 */}
            <div className="flex flex-col gap-2.5 p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20">
              <div className="flex items-center gap-2">
                <span className="w-5 h-5 rounded-full bg-purple-100 dark:bg-purple-900/50 text-purple-700 dark:text-purple-300 font-mono text-xs font-bold flex items-center justify-center">
                  2
                </span>
                <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                  Attach Dataset to bert-10 Notebook
                </span>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed font-sans">
                Open your notebook <a href={kaggleNotebookURL} target="_blank" rel="noopener noreferrer" className="text-purple-600 dark:text-purple-400 underline">bert-10</a>. In the right panel, click <strong>+ Add Input</strong> and select your uploaded dataset.
              </p>
              <div className="p-2.5 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-zinc-700 dark:text-zinc-300">
                Input path: <code>/kaggle/input/{activeProject}-relevance-data/</code>
              </div>
            </div>

            {/* Step 3 */}
            <div className="flex flex-col gap-2.5 p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20">
              <div className="flex items-center gap-2">
                <span className="w-5 h-5 rounded-full bg-purple-100 dark:bg-purple-900/50 text-purple-700 dark:text-purple-300 font-mono text-xs font-bold flex items-center justify-center">
                  3
                </span>
                <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                  Enable GPU &amp; Run Relevance Pipeline
                </span>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed font-sans">
                In Notebook settings, ensure <strong>Accelerator: GPU T4 x2</strong> or <strong>P100</strong> is active. Click <strong>Run All</strong> to train the BERT model and score candidate papers.
              </p>
              <div className="p-2.5 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-emerald-600 dark:text-emerald-400">
                Fast GPU training: ~3-5 minutes on Kaggle T4 GPU
              </div>
            </div>

            {/* Step 4 */}
            <div className="flex flex-col gap-2.5 p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20">
              <div className="flex items-center gap-2">
                <span className="w-5 h-5 rounded-full bg-purple-100 dark:bg-purple-900/50 text-purple-700 dark:text-purple-300 font-mono text-xs font-bold flex items-center justify-center">
                  4
                </span>
                <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                  Import Output Back to Stratum
                </span>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed font-sans">
                Under Kaggle&apos;s Output tab, download <code>predictions.csv</code> and import it using the uploader below to view precision-recall metrics and filter on-topic publications.
              </p>
              <div className="p-2.5 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-blue-600 dark:text-blue-400">
                Output path: <code>/kaggle/working/predictions.csv</code>
              </div>
            </div>
          </div>

          {/* Kaggle CLI Quick Commands */}
          <div className="flex flex-col gap-3 p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/40">
            <div className="flex items-center justify-between">
              <span className="font-mono text-xs font-bold uppercase text-zinc-700 dark:text-zinc-300 flex items-center gap-2">
                <Terminal className="h-3.5 w-3.5 text-zinc-500" />
                Optional: Upload via Kaggle CLI
              </span>
              <button
                type="button"
                onClick={() => handleCopyCmd(`kaggle datasets create -p ./${activeProject}_kaggle_bundle`)}
                className="flex items-center gap-1 text-[11px] font-mono text-purple-600 dark:text-purple-400 hover:underline"
              >
                {copiedKaggleCmd ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                <span>{copiedKaggleCmd ? 'Copied' : 'Copy command'}</span>
              </button>
            </div>
            <pre className="p-3 rounded bg-zinc-900 text-zinc-100 font-mono text-xs overflow-x-auto selection:bg-purple-600">
              {`# Unzip the bundle and push directly to Kaggle\nunzip ${activeProject}_relevance_kaggle_bundle.zip -d ${activeProject}_bundle\nkaggle datasets create -p ./${activeProject}_bundle`}
            </pre>
          </div>
        </div>
      )}

      {/* TAB 3: Audit & Scored Results */}
      {activeTab === 'results' && (
        <div className="flex flex-col gap-6">
          {/* Import Upload Dropzone */}
          <div className="flex flex-col sm:flex-row items-center justify-between gap-4 p-5 rounded-lg border-2 border-dashed border-zinc-300 dark:border-zinc-700 bg-zinc-50/50 dark:bg-zinc-900/20 hover:border-purple-400 transition">
            <div className="flex items-center gap-3">
              <div className="p-2.5 rounded-full bg-purple-100 dark:bg-purple-900/40 text-purple-600 dark:text-purple-400 shrink-0">
                <UploadCloud className="h-6 w-6" />
              </div>
              <div className="flex flex-col gap-0.5">
                <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">
                  Import Scored Predictions from Kaggle
                </span>
                <span className="text-xs text-zinc-500 font-sans">
                  Upload <code>predictions.csv</code> generated by the <code>bert-10</code> notebook to view relevance metrics.
                </span>
              </div>
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <input
                ref={predictionsInputRef}
                type="file"
                accept=".csv,.parquet,.json"
                onChange={handleImportPredictions}
                className="hidden"
                id="predictions-file-input"
              />
              <label
                htmlFor="predictions-file-input"
                className={`flex items-center gap-2 px-4 py-2 rounded text-xs font-mono font-bold bg-purple-600 hover:bg-purple-700 text-white cursor-pointer transition shadow-sm ${
                  importing ? 'opacity-50 pointer-events-none' : ''
                }`}
              >
                <UploadCloud className="h-4 w-4" />
                <span>{importing ? 'Importing...' : 'Select predictions.csv'}</span>
              </label>
            </div>
          </div>

          {/* Results Summary & Metrics */}
          {data?.artifacts_summary ? (
            <div className="flex flex-col gap-6">
              {/* Summary Metrics Cards */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                <div className="p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-xs flex flex-col gap-1">
                  <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-zinc-400">
                    Total Scored Papers
                  </span>
                  <span className="text-2xl font-mono font-bold text-zinc-900 dark:text-zinc-100">
                    {data.artifacts_summary.total_scored?.toLocaleString() || '0'}
                  </span>
                  <span className="text-[10px] font-mono text-zinc-500">
                    File: {data.artifacts_summary.predictions_file}
                  </span>
                </div>

                <div className="p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-xs flex flex-col gap-1">
                  <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-zinc-400">
                    Accepted Publications
                  </span>
                  <span className="text-2xl font-mono font-bold text-emerald-600 dark:text-emerald-400">
                    {data.artifacts_summary.accepted_count?.toLocaleString() || '0'}
                  </span>
                  <span className="text-[10px] font-mono text-emerald-600/80">
                    Filtered on-topic papers
                  </span>
                </div>

                <div className="p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-xs flex flex-col gap-1">
                  <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-zinc-400">
                    Acceptance Rate
                  </span>
                  <span className="text-2xl font-mono font-bold text-purple-600 dark:text-purple-400">
                    {data.artifacts_summary.acceptance_rate?.toFixed(1) || '0.0'}%
                  </span>
                  <span className="text-[10px] font-mono text-zinc-500">
                    Precision-optimized threshold
                  </span>
                </div>

                <div className="p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-xs flex flex-col gap-1">
                  <span className="text-[10px] font-mono font-bold uppercase tracking-wider text-zinc-400">
                    Model Architecture
                  </span>
                  <span className="text-lg font-mono font-bold text-zinc-800 dark:text-zinc-200 truncate">
                    SciBERT
                  </span>
                  <span className="text-[10px] font-mono text-zinc-500">
                    Updated: {data.artifacts_summary.mod_time}
                  </span>
                </div>
              </div>

              {/* Sample Scored Papers Table */}
              {data.artifacts_summary.sample_rows && data.artifacts_summary.sample_rows.length > 0 && (
                <div className="flex flex-col gap-3 p-4 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-sm">
                  <div className="flex items-center justify-between border-b border-zinc-100 dark:border-zinc-850 pb-2.5">
                    <span className="font-mono text-xs font-bold uppercase tracking-wider text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
                      <FileSpreadsheet className="h-4 w-4 text-emerald-500" />
                      Sample Scored Publications
                    </span>
                    <span className="text-[10px] font-mono text-zinc-400">
                      Showing preview of top 10 rows
                    </span>
                  </div>

                  <div className="overflow-x-auto">
                    <table className="w-full text-left font-mono text-xs border-collapse">
                      <thead>
                        <tr className="border-b border-zinc-200 dark:border-zinc-800 text-[10px] text-zinc-400 uppercase tracking-wider">
                          <th className="py-2 px-3">DOI / ID</th>
                          <th className="py-2 px-3">Title</th>
                          <th className="py-2 px-3 text-right">Score</th>
                          <th className="py-2 px-3 text-center">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.artifacts_summary.sample_rows.map((row, idx) => (
                          <tr
                            key={idx}
                            className="border-b border-zinc-100 dark:border-zinc-850/50 hover:bg-zinc-50 dark:hover:bg-zinc-900/40"
                          >
                            <td className="py-2 px-3 text-zinc-600 dark:text-zinc-400 max-w-[200px] truncate" title={row.doi}>
                              {row.doi || 'N/A'}
                            </td>
                            <td className="py-2 px-3 text-zinc-800 dark:text-zinc-200 max-w-[400px] truncate" title={row.title}>
                              {row.title || 'Untitled paper'}
                            </td>
                            <td className="py-2 px-3 text-right font-bold text-zinc-700 dark:text-zinc-300">
                              {row.score ? parseFloat(row.score).toFixed(4) : '-'}
                            </td>
                            <td className="py-2 px-3 text-center">
                              {row.status === 'accepted' ? (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
                                  Accepted
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400 border border-zinc-200 dark:border-zinc-700">
                                  Noise
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Detailed Evaluation Report Accordion */}
              {data.artifacts_summary.report_text && (
                <div className="flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setIsReportOpen(!isReportOpen)}
                    className="flex items-center justify-between p-4 text-left font-mono text-xs font-bold uppercase text-zinc-900 dark:text-zinc-100 hover:bg-zinc-50 dark:hover:bg-zinc-900/40 transition cursor-pointer"
                  >
                    <span className="flex items-center gap-2">
                      <FileText className="h-4 w-4 text-purple-600 dark:text-purple-400" />
                      Detailed Model Evaluation &amp; Holdout Metrics (REPORT.md)
                    </span>
                    {isReportOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                  </button>

                  {isReportOpen && (
                    <div className="p-4 border-t border-zinc-200 dark:border-zinc-800 font-mono text-xs bg-zinc-50/50 dark:bg-zinc-900/40 whitespace-pre-wrap leading-relaxed text-zinc-700 dark:text-zinc-300 max-h-[500px] overflow-y-auto">
                      {data.artifacts_summary.report_text}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="p-8 text-center rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/10 flex flex-col items-center justify-center gap-3">
              <Sparkles className="h-8 w-8 text-zinc-300 dark:text-zinc-600" />
              <div className="flex flex-col gap-1 max-w-md">
                <span className="font-mono text-xs font-bold uppercase text-zinc-700 dark:text-zinc-300">
                  No Predictions Imported Yet
                </span>
                <span className="text-xs text-zinc-500 font-sans leading-relaxed">
                  Export the dataset bundle to the Kaggle notebook <code className="text-purple-600">bert-10</code>, execute training on GPU, and upload the resulting <code>predictions.csv</code> file above.
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
