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
  Info,
  ArrowLeft,
  Upload,
  HardDrive,
  X,
  Play,
  Square,
  Circle,
  Loader2,
  Settings as SettingsIcon,
  Search,
  ChevronLeft,
  ChevronRight,
  Tag,
  Cloud,
} from 'lucide-react'
import { useProject } from '../context/ProjectContext'

/* ------------------------------------------------------------------ types */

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

interface RelevanceStatusResponse {
  project: string
  duckdb_files: RelevanceFileInfo[]
  selected_duckdb?: RelevanceFileInfo
  keywords_file: RelevanceFileInfo
  topics_file: RelevanceFileInfo
  anchor_files: RelevanceFileInfo[]
  selected_anchor?: RelevanceFileInfo
  all_ready: boolean
}

interface KaggleSettings {
  kaggle_username: string
  has_kaggle_key: boolean
  kaggle_key_saved: boolean
  hf_namespace: string
  has_hf_token: boolean
  notebook_slug: string
  accelerator: string
  send_hf_token: boolean
  timeout_min: number
  python: string
  kaggle_cli: boolean
  ready: boolean
}

interface RelevanceJob {
  id: string
  project: string
  mode: 'run' | 'fetch'
  running: boolean
  phase: string
  detail: string
  error?: string
  logs: string[]
  started_at: string
  finished_at?: string
  retrain: string
  upload_db: boolean
  db_file: string
  anchor_file: string
  kernel_ref: string
  kernel_url: string
  db_dataset_url: string
  config_dataset_url: string
  hf_repo?: string
  hf_repo_url?: string
  imported: boolean
}

interface CacheStat {
  cached?: number
  new?: number
  trained?: boolean
  reason?: string
  model_id?: string
}

interface GoldRow {
  scorer: string
  roc_auc: number
  pr_auc: number
  precision: number
  recall: number
  f1: number
}

interface RunReport {
  run_id?: string
  finished?: string
  model_id?: string
  cache?: Record<string, CacheStat>
  hf_repo?: string
  gold_used?: boolean
  n_gold_template?: number
  embedders?: string[]
  scorer?: string
  threshold?: number
  n_papers?: number
  n_relevant?: number
  train_history?: Array<Record<string, number>>
  gold?: GoldRow[] | null
}

interface ResultsResponse {
  has_results: boolean
  total_scored?: number
  accepted_count?: number
  acceptance_rate?: number
  threshold?: number
  predictions_file?: string
  mod_time?: string
  report?: RunReport
  has_gold_template: boolean
  gold_labeled?: { size_human: string; mod_time: string }
}

interface PredictionRow {
  id?: string
  doi?: string
  title?: string
  relevance_score?: string
  model_prob?: string
  weak_score?: string
  sem_score?: string
  query_match?: string
  topic_hit?: string
  is_anchor?: string
  nearest_anchor?: string
  status: 'accepted' | 'rejected'
}

type FileType = 'duckdb' | 'keywords' | 'anchors' | 'topics' | 'gold'
type Retrain = 'auto' | 'never' | 'always'

interface Toast {
  id: string
  type: 'success' | 'error' | 'info'
  title: string
  message: string
}

/* ------------------------------------------------------------------ style tokens (black & white) */

const card = 'flex flex-col gap-4 border border-zinc-200 dark:border-zinc-800 p-5 rounded bg-white dark:bg-zinc-950/10 shadow-sm'
const cardHeader = 'flex items-center justify-between gap-2 border-b border-zinc-200 dark:border-zinc-800 pb-2.5'
const cardTitle = 'text-xs font-mono font-bold uppercase text-zinc-900 dark:text-zinc-100 flex items-center gap-2'
const btnPrimary =
  'flex items-center justify-center gap-2 px-4 py-2 bg-zinc-950 dark:bg-zinc-50 text-white dark:text-zinc-950 rounded hover:bg-zinc-800 dark:hover:bg-zinc-200 font-mono text-xs font-bold uppercase cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed select-none shadow-sm transition-colors'
const btnSecondary =
  'flex items-center justify-center gap-1.5 px-3 py-1.5 border border-zinc-300 dark:border-zinc-700 rounded font-mono text-xs font-bold bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition select-none'
const btnGhost =
  'flex items-center gap-1.5 px-2 py-1 rounded font-mono text-[11px] font-bold text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 hover:text-zinc-900 dark:hover:text-zinc-100 cursor-pointer transition'
const input =
  'w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 px-2.5 py-2 rounded font-mono text-xs text-zinc-900 dark:text-zinc-100 focus:outline-none focus:border-zinc-500 dark:focus:border-zinc-500'
const label = 'text-[10px] font-mono font-bold uppercase tracking-wider text-zinc-500'
const chip = 'px-2 py-0.5 rounded text-[10px] font-mono font-bold uppercase tracking-wider border'
const chipOn = `${chip} bg-zinc-900 text-white border-zinc-900 dark:bg-zinc-100 dark:text-zinc-900 dark:border-zinc-100`
const chipOff = `${chip} bg-transparent text-zinc-500 border-zinc-300 dark:border-zinc-700 border-dashed`

/* ------------------------------------------------------------------ pipeline steps */

const STEPS: Array<{ key: string; label: string; phases: string[] }> = [
  { key: 'prepare', label: 'Prepare files', phases: ['prepare'] },
  { key: 'upload_db', label: 'Upload DuckDB dataset', phases: ['upload_db'] },
  { key: 'upload_config', label: 'Upload keywords / topics / anchors', phases: ['upload_config'] },
  { key: 'push', label: 'Push notebook to Kaggle', phases: ['push'] },
  { key: 'run', label: 'Run on Kaggle GPU', phases: ['queued', 'running'] },
  { key: 'fetch', label: 'Download results', phases: ['fetch', 'fetched'] },
  { key: 'import', label: 'Import into Stratum', phases: ['import'] },
]

function stepIndex(phase: string): number {
  if (phase === 'done') return STEPS.length
  return STEPS.findIndex((s) => s.phases.includes(phase))
}

const RETRAIN_OPTIONS: Array<{ value: Retrain; title: string; text: string }> = [
  {
    value: 'auto',
    title: 'Auto (recommended)',
    text: 'Reuse the cached model; retrain only when the anchors, keywords or topics changed.',
  },
  {
    value: 'never',
    title: 'Reuse cached model',
    text: 'Never retrain if a model exists. Fastest; signals, gold metrics and threshold still update.',
  },
  { value: 'always', title: 'Retrain', text: 'Fine-tune a new model now (translations and embeddings stay cached).' },
]

const fmtNum = (v?: number | string, d = 3) => {
  const n = typeof v === 'string' ? parseFloat(v) : v
  return n === undefined || Number.isNaN(n) ? '-' : n.toFixed(d)
}

/* ------------------------------------------------------------------ component */

export function RelevanceCheck() {
  const { activeProject } = useProject()

  const [tab, setTab] = useState<'run' | 'results' | 'settings' | 'manual'>('run')
  const [toasts, setToasts] = useState<Toast[]>([])

  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<RelevanceStatusResponse | null>(null)
  const [selectedDBName, setSelectedDBName] = useState('')
  const [selectedAnchorName, setSelectedAnchorName] = useState('')
  const [uploadingType, setUploadingType] = useState<string | null>(null)
  const [pathFor, setPathFor] = useState<FileType | null>(null)
  const [pathVal, setPathVal] = useState('')

  const [settings, setSettings] = useState<KaggleSettings | null>(null)
  const [form, setForm] = useState({
    kaggle_username: '',
    kaggle_key: '',
    hf_namespace: '',
    hf_token: '',
    notebook_slug: '',
    accelerator: '',
    send_hf_token: true,
    timeout_min: 240,
  })
  const [savingSettings, setSavingSettings] = useState(false)

  const [retrain, setRetrain] = useState<Retrain>('auto')
  const [forceDB, setForceDB] = useState(false)
  const [job, setJob] = useState<RelevanceJob | null>(null)
  const [starting, setStarting] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  const [results, setResults] = useState<ResultsResponse | null>(null)
  const [rows, setRows] = useState<PredictionRow[]>([])
  const [rowsTotal, setRowsTotal] = useState(0)
  const [filter, setFilter] = useState<'all' | 'accepted' | 'rejected'>('all')
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const PAGE = 25

  const [importing, setImporting] = useState(false)

  // one hidden <input type=file> shared by all "Choose file" buttons
  const pickerRef = useRef<HTMLInputElement>(null)
  const pickerType = useRef<FileType>('duckdb')
  const [pickerAccept, setPickerAccept] = useState('')
  const pickFile = (type: FileType, accept: string) => {
    pickerType.current = type
    setPickerAccept(accept)
    setTimeout(() => pickerRef.current?.click(), 0)
  }
  const predictionsInputRef = useRef<HTMLInputElement>(null)
  const logRef = useRef<HTMLDivElement>(null)
  const wasRunning = useRef(false)

  const q = `project=${encodeURIComponent(activeProject)}`

  const showToast = useCallback((type: Toast['type'], title: string, message: string) => {
    const id = Math.random().toString(36).substring(2, 9)
    setToasts((prev) => [...prev, { id, type, title, message }])
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 5000)
  }, [])

  /* ---------------- loaders */

  const fetchStatus = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(`/api/relevance/status?${q}`)
      if (!res.ok) throw new Error(`Server returned ${res.status}`)
      const json: RelevanceStatusResponse = await res.json()
      setData(json)
      setSelectedDBName((cur) =>
        cur && json.duckdb_files.some((f) => f.name === cur) ? cur : json.selected_duckdb?.name || json.duckdb_files[0]?.name || ''
      )
      setSelectedAnchorName((cur) =>
        cur && json.anchor_files.some((f) => f.name === cur) ? cur : json.selected_anchor?.name || json.anchor_files[0]?.name || ''
      )
    } catch (err) {
      showToast('error', 'Could not read project files', String(err))
    } finally {
      setLoading(false)
    }
  }, [q, showToast])

  const fetchSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/relevance/kaggle/settings')
      const json: KaggleSettings = await res.json()
      setSettings(json)
      setForm((f) => ({
        ...f,
        kaggle_username: json.kaggle_username,
        hf_namespace: json.hf_namespace,
        notebook_slug: json.notebook_slug,
        accelerator: json.accelerator,
        send_hf_token: json.send_hf_token,
        timeout_min: json.timeout_min,
        kaggle_key: '',
        hf_token: '',
      }))
    } catch (err) {
      showToast('error', 'Could not load Kaggle settings', String(err))
    }
  }, [showToast])

  const fetchResults = useCallback(async () => {
    try {
      const res = await fetch(`/api/relevance/results?${q}`)
      setResults(await res.json())
    } catch (err) {
      showToast('error', 'Could not load results', String(err))
    }
  }, [q, showToast])

  const fetchJob = useCallback(async () => {
    try {
      const res = await fetch(`/api/relevance/kaggle/job?${q}`)
      const json: { job: RelevanceJob | null } = await res.json()
      const j = json.job
      setJob(j)
      if (wasRunning.current && j && !j.running) {
        if (j.phase === 'done') {
          showToast('success', 'Relevance check finished', 'Results imported from Kaggle.')
          fetchResults()
          setTab('results')
        } else if (j.error) {
          showToast('error', 'Kaggle run failed', j.error.split('\n')[0])
        }
      }
      wasRunning.current = !!j?.running
    } catch {
      /* transient */
    }
  }, [q, showToast, fetchResults])

  const fetchRows = useCallback(async () => {
    const params = new URLSearchParams({
      project: activeProject,
      offset: String(page * PAGE),
      limit: String(PAGE),
      filter,
      q: query,
    })
    try {
      const res = await fetch(`/api/relevance/predictions?${params}`)
      const json: { rows: PredictionRow[]; total: number } = await res.json()
      setRows(json.rows || [])
      setRowsTotal(json.total || 0)
    } catch {
      /* ignore */
    }
  }, [activeProject, page, filter, query])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchStatus()
    fetchJob()
    fetchResults()
  }, [fetchStatus, fetchJob, fetchResults])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchSettings()
  }, [fetchSettings])

  useEffect(() => {
    const t = setTimeout(fetchRows, 200)
    return () => clearTimeout(t)
  }, [fetchRows, results])

  // Poll the job while it runs (fetchJob handles the finish).
  const isRunning = !!job?.running
  useEffect(() => {
    if (!isRunning) return
    const poll = setInterval(fetchJob, 3000)
    const clock = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      clearInterval(poll)
      clearInterval(clock)
    }
  }, [isRunning, fetchJob])

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [job?.logs.length])

  /* ---------------- actions */

  const uploadFile = async (file: File, type?: FileType) => {
    const fd = new FormData()
    fd.append('project', activeProject)
    if (type) fd.append('type', type)
    fd.append('file', file)
    setUploadingType(type || 'generic')
    try {
      const res = await fetch(`/api/relevance/upload?${q}${type ? `&type=${type}` : ''}`, { method: 'POST', body: fd })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || `Upload failed (${res.status})`)
      showToast('success', 'File loaded', json.message || json.filename)
      if (json.type === 'duckdb') setSelectedDBName(json.filename)
      if (json.type === 'anchors') setSelectedAnchorName(json.filename)
      await fetchStatus()
      if (type === 'gold') await fetchResults()
    } catch (err) {
      showToast('error', 'Upload failed', String(err))
    } finally {
      setUploadingType(null)
    }
  }

  const loadPath = async (type: FileType) => {
    const path = pathVal.trim()
    if (!path) return
    setUploadingType(type)
    try {
      const res = await fetch('/api/relevance/load-path', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: activeProject, type, path }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || `Failed (${res.status})`)
      showToast('success', 'File loaded', json.message || json.filename)
      if (type === 'duckdb') setSelectedDBName(json.filename)
      if (type === 'anchors') setSelectedAnchorName(json.filename)
      setPathFor(null)
      setPathVal('')
      await fetchStatus()
    } catch (err) {
      showToast('error', 'Could not load path', String(err))
    } finally {
      setUploadingType(null)
    }
  }

  const saveSettings = async () => {
    setSavingSettings(true)
    try {
      const res = await fetch('/api/relevance/kaggle/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || `Failed (${res.status})`)
      setSettings(json)
      setForm((f) => ({ ...f, kaggle_key: '', hf_token: '', hf_namespace: json.hf_namespace, notebook_slug: json.notebook_slug }))
      showToast('success', 'Settings saved', json.ready ? 'Ready to run on Kaggle.' : 'Kaggle credentials are still missing.')
    } catch (err) {
      showToast('error', 'Could not save settings', String(err))
    } finally {
      setSavingSettings(false)
    }
  }

  const startJob = async (mode: 'run' | 'fetch') => {
    setStarting(true)
    try {
      const res = await fetch(`/api/relevance/kaggle/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project: activeProject,
          db_file: selectedDBName,
          anchor_file: selectedAnchorName,
          retrain,
          force_db_upload: forceDB,
        }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error || `Failed (${res.status})`)
      setJob(json.job)
      wasRunning.current = true
      setTab('run')
    } catch (err) {
      showToast('error', mode === 'run' ? 'Could not start the run' : 'Could not fetch results', String(err).replace(/^Error: /, ''))
    } finally {
      setStarting(false)
    }
  }

  const cancelJob = async () => {
    await fetch(`/api/relevance/kaggle/cancel?${q}`, { method: 'POST' })
    fetchJob()
  }

  const importPredictions = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const fd = new FormData()
    fd.append('project', activeProject)
    fd.append('file', file)
    setImporting(true)
    try {
      const res = await fetch('/api/relevance/import-results', { method: 'POST', body: fd })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || `Failed (${res.status})`)
      showToast('success', 'Predictions imported', `${json.accepted_count} of ${json.total_scored} relevant`)
      await fetchResults()
      setTab('results')
    } catch (err) {
      showToast('error', 'Import failed', String(err))
    } finally {
      setImporting(false)
      if (predictionsInputRef.current) predictionsInputRef.current.value = ''
    }
  }

  /* ---------------- derived */

  const selectedDB = data?.duckdb_files.find((f) => f.name === selectedDBName) || data?.selected_duckdb
  const selectedAnchor = data?.anchor_files.find((f) => f.name === selectedAnchorName) || data?.selected_anchor
  const filesReady = !!selectedDB && !!selectedAnchor
  const running = !!job?.running
  const canRun = filesReady && !!settings?.ready && !!settings?.kaggle_cli && !running && !starting
  const report = results?.report
  const elapsed = (() => {
    if (!job?.started_at) return ''
    const start = new Date(job.started_at.replace(' ', 'T')).getTime()
    const end = job.finished_at ? new Date(job.finished_at.replace(' ', 'T')).getTime() : now
    const s = Math.max(0, Math.round((end - start) / 1000))
    return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
  })()
  const currentStep = job ? stepIndex(job.phase) : -1
  const failedStep = job?.phase === 'error' ? Math.max(0, stepIndex(lastPhaseBeforeError(job))) : -1

  /* ---------------- render helpers */

  const fileRow = (
    type: FileType,
    icon: React.ReactNode,
    title: string,
    hint: string,
    ready: boolean,
    readyText: string,
    accept: string,
    extra?: React.ReactNode
  ) => (
    <div className="flex flex-col gap-2.5 p-3.5 rounded border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/30">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <div className="p-1.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 shrink-0">{icon}</div>
          <div className="flex flex-col min-w-0">
            <span className="font-mono text-xs font-bold text-zinc-900 dark:text-zinc-100">{title}</span>
            <span className="text-[11px] text-zinc-500 font-sans leading-snug">{hint}</span>
          </div>
        </div>
        <span className={ready ? chipOn : chipOff}>{ready ? readyText : 'Missing'}</span>
      </div>
      {extra}
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className={btnSecondary} disabled={uploadingType === type || running} onClick={() => pickFile(type, accept)}>
          {uploadingType === type ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
          <span>{uploadingType === type ? 'Loading…' : 'Choose file'}</span>
        </button>
        {type !== 'gold' && (
          <button
            type="button"
            className={btnGhost}
            disabled={running}
            onClick={() => {
              setPathFor(pathFor === type ? null : type)
              setPathVal('')
            }}
          >
            <HardDrive className="h-3.5 w-3.5" />
            <span>Server path</span>
          </button>
        )}
      </div>
      {pathFor === type && (
        <div className="flex items-center gap-2">
          <input
            className={input}
            autoFocus
            value={pathVal}
            onChange={(e) => setPathVal(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && loadPath(type)}
            placeholder={type === 'duckdb' ? '/path/to/corpus.duckdb' : type === 'anchors' ? '/path/to/anchors.xlsx' : `/path/to/${type}.txt`}
          />
          <button type="button" className={btnSecondary} onClick={() => loadPath(type)}>
            Load
          </button>
          <button type="button" className="text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200" onClick={() => setPathFor(null)}>
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  )

  const preview = (text?: string) =>
    text ? (
      <div className="px-2.5 py-2 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 font-mono text-[11px] text-zinc-600 dark:text-zinc-400 line-clamp-2 break-all">
        {text}
      </div>
    ) : null

  /* ---------------- render */

  return (
    <div className="flex flex-col gap-6 pb-16 w-full max-w-7xl mx-auto">
      <input
        ref={pickerRef}
        type="file"
        accept={pickerAccept}
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) uploadFile(f, pickerType.current)
          e.target.value = ''
        }}
      />
      {/* toasts */}
      <div className="fixed top-5 right-5 z-50 flex flex-col gap-2 pointer-events-none max-w-sm w-full">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`pointer-events-auto flex items-start gap-3 p-3.5 rounded shadow-lg border text-xs backdrop-blur-md ${
              t.type === 'error'
                ? 'bg-zinc-950/95 text-zinc-50 border-zinc-950 dark:bg-zinc-50/95 dark:text-zinc-950 dark:border-zinc-50'
                : 'bg-white/95 dark:bg-zinc-900/95 border-zinc-300 dark:border-zinc-700 text-zinc-900 dark:text-zinc-100'
            }`}
          >
            {t.type === 'success' && <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />}
            {t.type === 'error' && <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />}
            {t.type === 'info' && <Info className="h-4 w-4 shrink-0 mt-0.5" />}
            <div className="flex flex-col gap-0.5 min-w-0">
              <span className="font-mono font-bold">{t.title}</span>
              <span className="font-sans opacity-90 leading-tight break-words">{t.message}</span>
            </div>
          </div>
        ))}
      </div>

      {/* header */}
      <div className="flex flex-col gap-4 border-b border-zinc-200 dark:border-zinc-800 pb-4">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="flex flex-col gap-1.5">
            <Link
              to="/export"
              className="inline-flex items-center gap-1 text-[11px] font-mono text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 transition w-fit"
            >
              <ArrowLeft className="h-3 w-3" />
              Download &amp; Export
            </Link>
            <div className="flex items-center gap-3 flex-wrap">
              <h1 className="text-xl font-mono font-bold tracking-tight uppercase text-zinc-900 dark:text-zinc-50 flex items-center gap-2.5">
                <Sparkles className="h-5 w-5" />
                Relevance Check
              </h1>
              <span className={`${chip} bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 border-zinc-200 dark:border-zinc-700`}>
                Project: {activeProject}
              </span>
              {running && (
                <span className={`${chipOn} flex items-center gap-1.5`}>
                  <Loader2 className="h-3 w-3 animate-spin" /> Running on Kaggle
                </span>
              )}
            </div>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 font-sans max-w-3xl leading-relaxed">
              Choose the DuckDB, keywords, topics and anchor files, then press <strong>Upload &amp; run</strong>. Stratum uploads them to Kaggle, runs the
              SciBERT notebook on a GPU and shows the scored papers here. Translations, embeddings and the trained model are cached per project on Hugging Face,
              so later runs only redo what changed.
            </p>
          </div>
          <button type="button" onClick={() => { fetchStatus(); fetchResults(); fetchJob() }} disabled={loading} className={btnSecondary}>
            <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        <div className="flex items-center gap-1 flex-wrap">
          {(
            [
              ['run', 'Run', Play],
              ['results', 'Results', CheckCircle2],
              ['settings', 'Kaggle & Hugging Face', SettingsIcon],
              ['manual', 'Manual', Download],
            ] as const
          ).map(([key, text, Icon]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className={`px-3 py-1.5 rounded text-xs font-mono font-bold transition flex items-center gap-2 cursor-pointer ${
                tab === key
                  ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                  : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-900'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {text}
              {key === 'results' && results?.has_results && <span className="w-1.5 h-1.5 rounded-full bg-current" />}
              {key === 'settings' && settings && !settings.ready && <AlertTriangle className="h-3 w-3" />}
            </button>
          ))}
        </div>
      </div>

      {/* ================================================================ RUN */}
      {tab === 'run' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-7 flex flex-col gap-6">
            {settings && (!settings.ready || !settings.kaggle_cli) && (
              <div className="flex items-start gap-3 p-4 rounded border-2 border-dashed border-zinc-400 dark:border-zinc-600">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <div className="flex flex-col gap-1 text-xs">
                  <span className="font-mono font-bold">Connect Kaggle first</span>
                  <span className="text-zinc-600 dark:text-zinc-400">
                    {!settings.kaggle_cli
                      ? `The Kaggle CLI is not installed for ${settings.python}. `
                      : 'Add your Kaggle username and API key. '}
                    Add a Hugging Face token as well to cache models between runs.
                  </span>
                  <button type="button" className={`${btnGhost} w-fit -ml-2`} onClick={() => setTab('settings')}>
                    Open settings →
                  </button>
                </div>
              </div>
            )}

            <div className={card}>
              <div className={cardHeader}>
                <span className={cardTitle}>
                  <Layers className="h-4 w-4" /> 1 · Input files
                </span>
                <span className="text-[10px] font-mono text-zinc-400">stored in the project, sent to Kaggle on upload</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {fileRow(
                  'duckdb',
                  <Database className="h-4 w-4" />,
                  'DuckDB database',
                  'papers table: title, abstract, DOI, topics',
                  !!selectedDB,
                  selectedDB?.size_human || 'Ready',
                  '.duckdb,.db',
                  data && data.duckdb_files.length > 0 ? (
                    <select className={input} value={selectedDBName} disabled={running} onChange={(e) => setSelectedDBName(e.target.value)}>
                      {data.duckdb_files.map((db) => (
                        <option key={db.path} value={db.name}>
                          {db.name} · {db.size_human} · {db.mod_time}
                        </option>
                      ))}
                    </select>
                  ) : undefined
                )}
                {fileRow(
                  'anchors',
                  <Target className="h-4 w-4" />,
                  'Anchor papers',
                  'human-verified relevant papers (.xlsx / .csv / DOI list)',
                  !!selectedAnchor,
                  selectedAnchor?.count ? `${selectedAnchor.count} DOIs` : selectedAnchor?.size_human || 'Ready',
                  '.xls,.xlsx,.csv,.tsv,.txt',
                  data && data.anchor_files.length > 0 ? (
                    <select className={input} value={selectedAnchorName} disabled={running} onChange={(e) => setSelectedAnchorName(e.target.value)}>
                      {data.anchor_files.map((a) => (
                        <option key={a.path + a.name} value={a.name}>
                          {a.name} · {a.size_human}
                        </option>
                      ))}
                    </select>
                  ) : undefined
                )}
                {fileRow(
                  'keywords',
                  <FileText className="h-4 w-4" />,
                  'Keywords (boolean query)',
                  'keywords.txt: scope query used as a lexical signal',
                  !!data?.keywords_file.exists,
                  data?.keywords_file.size_human || 'Ready',
                  '.txt,.query',
                  preview(data?.keywords_file.preview)
                )}
                {fileRow(
                  'topics',
                  <Layers className="h-4 w-4" />,
                  'OpenAlex topics',
                  'topics.txt: topic IDs (T12345) used as a signal',
                  !!data?.topics_file.exists,
                  data?.topics_file.count ? `${data.topics_file.count} IDs` : data?.topics_file.size_human || 'Ready',
                  '.txt,.csv',
                  preview(data?.topics_file.preview)
                )}
              </div>
              {fileRow(
                'gold',
                <Tag className="h-4 w-4" />,
                'Gold labels (optional)',
                'gold_to_label.csv from a previous run with human_label = 1 / 0. Gives real precision / recall and tunes the threshold.',
                !!results?.gold_labeled,
                results?.gold_labeled ? `Uploaded ${results.gold_labeled.mod_time}` : 'Ready',
                '.csv',
                results?.has_gold_template ? (
                  <a href={`/api/relevance/download?${q}&type=gold_template`} className={`${btnGhost} w-fit`} download>
                    <Download className="h-3.5 w-3.5" /> Download gold_to_label.csv from the last run
                  </a>
                ) : undefined
              )}
            </div>

            <div className={card}>
              <div className={cardHeader}>
                <span className={cardTitle}>
                  <Cloud className="h-4 w-4" /> 2 · Model reuse
                </span>
                <span className="text-[10px] font-mono text-zinc-400">
                  {settings?.has_hf_token && settings.hf_namespace
                    ? `cache: ${settings.hf_namespace}/stratum-relevance-…`
                    : 'no HF token: nothing is cached'}
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                {RETRAIN_OPTIONS.map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    disabled={running}
                    onClick={() => setRetrain(o.value)}
                    className={`flex flex-col gap-1 p-3 rounded border text-left transition cursor-pointer ${
                      retrain === o.value
                        ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                        : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-400 dark:hover:border-zinc-600 text-zinc-800 dark:text-zinc-200'
                    }`}
                  >
                    <span className="font-mono text-xs font-bold">{o.title}</span>
                    <span className={`text-[11px] leading-snug ${retrain === o.value ? 'opacity-80' : 'text-zinc-500'}`}>{o.text}</span>
                  </button>
                ))}
              </div>
              <label className="flex items-center gap-2 text-[11px] font-mono text-zinc-600 dark:text-zinc-400 cursor-pointer select-none w-fit">
                <input type="checkbox" className="accent-zinc-900 dark:accent-zinc-100" checked={forceDB} onChange={(e) => setForceDB(e.target.checked)} />
                Re-upload the DuckDB even if it has not changed
              </label>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
              <button type="button" className={`${btnPrimary} py-3 flex-1`} disabled={!canRun} onClick={() => startJob('run')}>
                {starting || running ? <Loader2 className="h-4 w-4 animate-spin" /> : <UploadCloud className="h-4 w-4" />}
                {running ? 'Running on Kaggle…' : 'Upload & run on Kaggle'}
              </button>
              <button
                type="button"
                className={`${btnSecondary} py-3`}
                disabled={running || starting || !settings?.ready}
                onClick={() => startJob('fetch')}
                title="Wait for the current Kaggle run and import its results (e.g. after a timeout or server restart)"
              >
                <Download className="h-3.5 w-3.5" /> Fetch results only
              </button>
            </div>
            {!filesReady && <span className="text-[11px] font-mono text-zinc-500 -mt-3">A DuckDB file and an anchor file are required.</span>}
          </div>

          {/* progress */}
          <div className="lg:col-span-5 flex flex-col gap-6 lg:sticky lg:top-4">
            <div className={card}>
              <div className={cardHeader}>
                <span className={cardTitle}>
                  <Play className="h-4 w-4" /> Progress
                </span>
                {job && <span className="text-[10px] font-mono text-zinc-500">{elapsed}</span>}
              </div>

              {!job ? (
                <div className="p-6 text-center text-xs text-zinc-500 font-mono border border-dashed border-zinc-200 dark:border-zinc-800 rounded">
                  No run yet for this project.
                </div>
              ) : (
                <>
                  <ol className="flex flex-col gap-1.5">
                    {STEPS.map((s, i) => {
                      const skipped = s.key === 'upload_db' && job.mode === 'run' && !job.upload_db && currentStep > 1
                      const fetchOnly = job.mode === 'fetch' && i < 4
                      let state: 'done' | 'active' | 'todo' | 'error' | 'skip' = 'todo'
                      if (job.phase === 'error') state = i < failedStep ? 'done' : i === failedStep ? 'error' : 'todo'
                      else if (i < currentStep) state = 'done'
                      else if (i === currentStep) state = 'active'
                      if (fetchOnly || (skipped && state !== 'active')) state = 'skip'
                      return (
                        <li key={s.key} className="flex items-center gap-2.5 text-xs font-mono">
                          {state === 'done' && <CheckCircle2 className="h-4 w-4 shrink-0" />}
                          {state === 'active' && <Loader2 className="h-4 w-4 shrink-0 animate-spin" />}
                          {state === 'error' && <AlertTriangle className="h-4 w-4 shrink-0" />}
                          {(state === 'todo' || state === 'skip') && <Circle className="h-4 w-4 shrink-0 text-zinc-300 dark:text-zinc-700" />}
                          <span
                            className={
                              state === 'todo' || state === 'skip'
                                ? 'text-zinc-400'
                                : state === 'active' || state === 'error'
                                  ? 'font-bold text-zinc-900 dark:text-zinc-100'
                                  : 'text-zinc-700 dark:text-zinc-300'
                            }
                          >
                            {s.label}
                            {s.key === 'upload_db' && skipped && ' — unchanged, reused'}
                          </span>
                        </li>
                      )
                    })}
                  </ol>

                  {job.running && job.detail && (
                    <div className="text-[11px] font-mono text-zinc-600 dark:text-zinc-400 border-l-2 border-zinc-900 dark:border-zinc-100 pl-2.5">{job.detail}</div>
                  )}
                  {job.phase === 'error' && job.error && (
                    <div className="p-3 rounded bg-zinc-950 text-zinc-50 dark:bg-zinc-50 dark:text-zinc-950 text-[11px] font-mono whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
                      {job.error}
                    </div>
                  )}
                  {job.phase === 'done' && (
                    <button type="button" className={btnSecondary} onClick={() => setTab('results')}>
                      <CheckCircle2 className="h-3.5 w-3.5" /> View results
                    </button>
                  )}

                  <div className="flex flex-wrap gap-1">
                    <a href={job.kernel_url} target="_blank" rel="noreferrer" className={btnGhost}>
                      Notebook <ExternalLink className="h-3 w-3" />
                    </a>
                    <a href={job.db_dataset_url} target="_blank" rel="noreferrer" className={btnGhost}>
                      DB dataset <ExternalLink className="h-3 w-3" />
                    </a>
                    <a href={job.config_dataset_url} target="_blank" rel="noreferrer" className={btnGhost}>
                      Config dataset <ExternalLink className="h-3 w-3" />
                    </a>
                    {job.hf_repo_url && (
                      <a href={job.hf_repo_url} target="_blank" rel="noreferrer" className={btnGhost}>
                        HF cache <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>

                  <div
                    ref={logRef}
                    className="w-full h-64 bg-zinc-950 text-zinc-300 font-mono text-[10.5px] p-3 rounded border border-zinc-800 overflow-y-auto flex flex-col gap-0.5 select-text"
                  >
                    {job.logs.length === 0 ? <span className="text-zinc-600">waiting for output…</span> : job.logs.map((l, i) => <span key={i} className="whitespace-pre-wrap break-all">{l}</span>)}
                  </div>

                  {job.running && (
                    <button type="button" className={btnSecondary} onClick={cancelJob} title="Stops waiting here; the Kaggle run itself continues">
                      <Square className="h-3 w-3" /> Stop waiting
                    </button>
                  )}
                  <span className="text-[10px] font-mono text-zinc-400">
                    Started {job.started_at} · retrain={job.retrain}
                    {job.db_file ? ` · ${job.db_file}` : ''}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ================================================================ RESULTS */}
      {tab === 'results' && (
        <div className="flex flex-col gap-6">
          {!results?.has_results ? (
            <div className="p-10 text-center rounded border border-dashed border-zinc-300 dark:border-zinc-700 flex flex-col items-center gap-3">
              <Sparkles className="h-7 w-7 text-zinc-300 dark:text-zinc-700" />
              <span className="font-mono text-xs font-bold uppercase">No results yet</span>
              <span className="text-xs text-zinc-500 max-w-md">Run the relevance check on Kaggle from the Run tab; the scored papers appear here.</span>
              <button type="button" className={btnPrimary} onClick={() => setTab('run')}>
                <Play className="h-3.5 w-3.5" /> Go to Run
              </button>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                {[
                  ['Papers scored', results.total_scored?.toLocaleString() ?? '0', results.predictions_file],
                  ['Relevant', results.accepted_count?.toLocaleString() ?? '0', 'label = 1'],
                  ['Relevant share', `${(results.acceptance_rate ?? 0).toFixed(1)}%`, 'of all papers'],
                  ['Threshold', fmtNum(results.threshold), report?.scorer ? `scorer: ${report.scorer}` : ''],
                  ['Updated', results.mod_time?.slice(5, 16) ?? '-', report?.gold_used ? 'gold-tuned' : 'no gold labels yet'],
                ].map(([k, v, sub]) => (
                  <div key={k} className="p-4 rounded border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/10 flex flex-col gap-1">
                    <span className={label}>{k}</span>
                    <span className="text-2xl font-mono font-bold text-zinc-900 dark:text-zinc-50">{v}</span>
                    <span className="text-[10px] font-mono text-zinc-500 truncate">{sub}</span>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                <div className={card}>
                  <div className={cardHeader}>
                    <span className={cardTitle}>
                      <Cloud className="h-4 w-4" /> Cache &amp; model
                    </span>
                    {report?.hf_repo && (
                      <a href={`https://huggingface.co/${report.hf_repo}`} target="_blank" rel="noreferrer" className={btnGhost}>
                        {report.hf_repo} <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                  {!report?.cache ? (
                    <span className="text-xs text-zinc-500">No cache information (imported manually or from an older notebook).</span>
                  ) : (
                    <div className="flex flex-col gap-3 text-xs">
                      {report.cache.model && (
                        <div className="flex items-start gap-2.5 p-3 rounded bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                          {report.cache.model.trained ? <RefreshCw className="h-4 w-4 shrink-0 mt-0.5" /> : <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />}
                          <div className="flex flex-col gap-0.5">
                            <span className="font-mono font-bold">{report.cache.model.trained ? 'Model trained in this run' : 'Cached model reused (no training)'}</span>
                            <span className="text-zinc-500">{report.cache.model.reason}</span>
                            <span className="text-[10px] font-mono text-zinc-400">model {report.cache.model.model_id}</span>
                          </div>
                        </div>
                      )}
                      <table className="w-full font-mono text-[11px]">
                        <thead>
                          <tr className="text-zinc-400 text-[10px] uppercase border-b border-zinc-200 dark:border-zinc-800">
                            <th className="text-left py-1.5">Stage</th>
                            <th className="text-right py-1.5">From cache</th>
                            <th className="text-right py-1.5">Computed</th>
                          </tr>
                        </thead>
                        <tbody>
                          {Object.entries(report.cache)
                            .filter(([k]) => k !== 'model')
                            .map(([k, v]) => (
                              <tr key={k} className="border-b border-zinc-100 dark:border-zinc-900">
                                <td className="py-1.5">{k.replace(/_/g, ' ')}</td>
                                <td className="py-1.5 text-right">{v.cached?.toLocaleString() ?? '-'}</td>
                                <td className="py-1.5 text-right font-bold">{v.new?.toLocaleString() ?? '-'}</td>
                              </tr>
                            ))}
                        </tbody>
                      </table>
                      {report.embedders && <span className="text-[10px] font-mono text-zinc-400">embedders: {report.embedders.join(', ')}</span>}
                    </div>
                  )}
                </div>

                <div className={card}>
                  <div className={cardHeader}>
                    <span className={cardTitle}>
                      <Tag className="h-4 w-4" /> Accuracy (gold labels)
                    </span>
                  </div>
                  {report?.gold && report.gold.length > 0 ? (
                    <table className="w-full font-mono text-[11px]">
                      <thead>
                        <tr className="text-zinc-400 text-[10px] uppercase border-b border-zinc-200 dark:border-zinc-800">
                          {['Scorer', 'Precision', 'Recall', 'F1', 'PR-AUC', 'ROC-AUC'].map((h) => (
                            <th key={h} className={`py-1.5 ${h === 'Scorer' ? 'text-left' : 'text-right'}`}>
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {report.gold.map((g) => (
                          <tr key={g.scorer} className={`border-b border-zinc-100 dark:border-zinc-900 ${g.scorer === report.scorer ? 'font-bold' : ''}`}>
                            <td className="py-1.5">
                              {g.scorer}
                              {g.scorer === report.scorer ? ' ✓' : ''}
                            </td>
                            {[g.precision, g.recall, g.f1, g.pr_auc, g.roc_auc].map((v, i) => (
                              <td key={i} className="py-1.5 text-right">
                                {fmtNum(v)}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <div className="flex flex-col gap-2 text-xs text-zinc-600 dark:text-zinc-400">
                      <span>No gold labels yet, so the threshold is the default 0.5 and accuracy is unknown.</span>
                      <ol className="list-decimal ml-4 flex flex-col gap-1">
                        <li>Download <code>gold_to_label.csv</code> ({report?.n_gold_template ?? '~400'} papers).</li>
                        <li>Fill the <code>human_label</code> column with 1 (relevant) or 0.</li>
                        <li>Upload it below and run again: you get precision / recall and a tuned threshold.</li>
                      </ol>
                      <div className="flex flex-wrap gap-2 pt-1">
                        {results.has_gold_template && (
                          <a href={`/api/relevance/download?${q}&type=gold_template`} className={btnSecondary} download>
                            <Download className="h-3.5 w-3.5" /> gold_to_label.csv
                          </a>
                        )}
                        <button type="button" className={btnSecondary} onClick={() => pickFile('gold', '.csv')}>
                          <Upload className="h-3.5 w-3.5" /> {results.gold_labeled ? 'Replace labelled file' : 'Upload labelled file'}
                        </button>
                      </div>
                      {results.gold_labeled && <span className="text-[10px] font-mono">labelled file uploaded {results.gold_labeled.mod_time}: it is used on the next run</span>}
                    </div>
                  )}
                  {report?.train_history && report.train_history.length > 0 && (
                    <div className="flex flex-col gap-1 pt-1">
                      <span className={label}>Training (agreement with weak labels)</span>
                      <div className="font-mono text-[10.5px] text-zinc-500 flex flex-col">
                        {report.train_history.map((h) => (
                          <span key={h.epoch}>
                            epoch {h.epoch} · val loss {fmtNum(h.val_loss)} · PR-AUC {fmtNum(h.val_pr_auc)}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* table */}
              <div className={card}>
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-zinc-200 dark:border-zinc-800 pb-3">
                  <span className={cardTitle}>
                    <FileText className="h-4 w-4" /> Scored papers
                    <span className="text-zinc-400 font-normal normal-case">({rowsTotal.toLocaleString()})</span>
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex rounded border border-zinc-200 dark:border-zinc-800 overflow-hidden">
                      {(
                        [
                          ['all', 'All'],
                          ['accepted', 'Relevant'],
                          ['rejected', 'Not relevant'],
                        ] as const
                      ).map(([k, t]) => (
                        <button
                          key={k}
                          type="button"
                          onClick={() => {
                            setFilter(k)
                            setPage(0)
                          }}
                          className={`px-2.5 py-1.5 text-[11px] font-mono font-bold cursor-pointer ${
                            filter === k ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900' : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-900'
                          }`}
                        >
                          {t}
                        </button>
                      ))}
                    </div>
                    <div className="relative">
                      <Search className="h-3.5 w-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400" />
                      <input className={`${input} pl-8 w-56`} placeholder="Search title / DOI" value={query} onChange={(e) => {
                        setQuery(e.target.value)
                        setPage(0)
                      }} />
                    </div>
                    <a href={`/api/relevance/download?${q}&type=predictions`} className={btnSecondary} download>
                      <Download className="h-3.5 w-3.5" /> CSV
                    </a>
                    {report && (
                      <a href={`/api/relevance/download?${q}&type=run_report`} className={btnSecondary} download>
                        <Download className="h-3.5 w-3.5" /> Report
                      </a>
                    )}
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left font-mono text-xs border-collapse">
                    <thead>
                      <tr className="border-b border-zinc-200 dark:border-zinc-800 text-[10px] text-zinc-400 uppercase tracking-wider">
                        <th className="py-2 px-2 w-10">#</th>
                        <th className="py-2 px-2">Title</th>
                        <th className="py-2 px-2">DOI</th>
                        <th className="py-2 px-2 text-right">Score</th>
                        <th className="py-2 px-2 text-right" title="SciBERT probability">Model</th>
                        <th className="py-2 px-2 text-right" title="similarity to anchors (percentile)">Sem.</th>
                        <th className="py-2 px-2 text-center" title="boolean query / topic match">Q · T</th>
                        <th className="py-2 px-2 text-center">Label</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r, i) => (
                        <tr key={`${r.id}-${i}`} className="border-b border-zinc-100 dark:border-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-900/40 align-top">
                          <td className="py-2 px-2 text-zinc-400">{page * PAGE + i + 1}</td>
                          <td className="py-2 px-2 max-w-[460px]">
                            <div className="truncate text-zinc-900 dark:text-zinc-100" title={r.title}>
                              {r.title || r.id}
                              {r.is_anchor === 'True' && <span className={`${chip} ml-2 border-zinc-300 dark:border-zinc-700 text-zinc-500`}>anchor</span>}
                            </div>
                            {r.nearest_anchor && (
                              <div className="truncate text-[10px] text-zinc-400" title={r.nearest_anchor}>
                                nearest anchor: {r.nearest_anchor}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-2 max-w-[180px] truncate text-zinc-500">
                            {r.doi ? (
                              <a href={`https://doi.org/${r.doi}`} target="_blank" rel="noreferrer" className="hover:underline" title={r.doi}>
                                {r.doi}
                              </a>
                            ) : (
                              '-'
                            )}
                          </td>
                          <td className="py-2 px-2 text-right font-bold">{fmtNum(r.relevance_score)}</td>
                          <td className="py-2 px-2 text-right text-zinc-500">{fmtNum(r.model_prob, 2)}</td>
                          <td className="py-2 px-2 text-right text-zinc-500">{fmtNum(r.sem_score, 2)}</td>
                          <td className="py-2 px-2 text-center text-zinc-500">
                            {r.query_match === '1' || r.query_match === '1.0' ? '●' : '○'} {r.topic_hit === '1' || r.topic_hit === '1.0' ? '●' : '○'}
                          </td>
                          <td className="py-2 px-2 text-center">
                            <span className={r.status === 'accepted' ? chipOn : chipOff}>{r.status === 'accepted' ? 'Relevant' : 'No'}</span>
                          </td>
                        </tr>
                      ))}
                      {rows.length === 0 && (
                        <tr>
                          <td colSpan={8} className="py-6 text-center text-zinc-400">
                            No papers match.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="flex items-center justify-between text-[11px] font-mono text-zinc-500">
                  <span>
                    {rowsTotal === 0 ? 0 : page * PAGE + 1}–{Math.min(rowsTotal, (page + 1) * PAGE)} of {rowsTotal.toLocaleString()}
                  </span>
                  <div className="flex gap-1">
                    <button type="button" className={btnSecondary} disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </button>
                    <button type="button" className={btnSecondary} disabled={(page + 1) * PAGE >= rowsTotal} onClick={() => setPage((p) => p + 1)}>
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* ================================================================ SETTINGS */}
      {tab === 'settings' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          <div className={card}>
            <div className={cardHeader}>
              <span className={cardTitle}>Kaggle</span>
              <span className={settings?.ready ? chipOn : chipOff}>{settings?.ready ? 'Connected' : 'Not set'}</span>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className={label}>Username</span>
              <input className={input} value={form.kaggle_username} onChange={(e) => setForm({ ...form, kaggle_username: e.target.value })} placeholder="your-kaggle-username" />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className={label}>API key / token</span>
              <input
                className={input}
                type="password"
                autoComplete="off"
                value={form.kaggle_key}
                onChange={(e) => setForm({ ...form, kaggle_key: e.target.value })}
                placeholder={settings?.kaggle_key_saved ? '•••••••• saved (leave empty to keep)' : settings?.has_kaggle_key ? 'using ~/.kaggle credentials' : 'kaggle.com → Settings → API → Create New Token'}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <span className={label}>Notebook slug</span>
                <input className={input} value={form.notebook_slug} onChange={(e) => setForm({ ...form, notebook_slug: e.target.value })} />
              </div>
              <div className="flex flex-col gap-1.5">
                <span className={label}>GPU</span>
                <select className={input} value={form.accelerator} onChange={(e) => setForm({ ...form, accelerator: e.target.value })}>
                  <option value="">Kaggle default GPU</option>
                  <option value="NvidiaTeslaT4">T4 x2</option>
                  <option value="NvidiaL4">L4</option>
                </select>
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className={label}>Give up waiting after (minutes)</span>
              <input
                className={input}
                type="number"
                min={10}
                value={form.timeout_min}
                onChange={(e) => setForm({ ...form, timeout_min: parseInt(e.target.value, 10) || 240 })}
              />
            </div>
            <div className="text-[11px] text-zinc-500 leading-relaxed flex flex-col gap-1">
              <span>
                The notebook <code>{settings?.kaggle_username || '<user>'}/{form.notebook_slug || 'stratum-relevance'}</code> is created / updated with the
                Stratum code on every run. Datasets <code>&lt;project&gt;-relevance-db</code> and <code>-config</code> are private.
              </span>
              <span className="flex items-center gap-1.5">
                {settings?.kaggle_cli ? <CheckCircle2 className="h-3.5 w-3.5" /> : <AlertTriangle className="h-3.5 w-3.5" />}
                Kaggle CLI {settings?.kaggle_cli ? 'installed' : 'missing'} for <code className="break-all">{settings?.python}</code>
              </span>
              {settings && !settings.kaggle_cli && <code className="p-2 rounded bg-zinc-950 text-zinc-100 break-all">&quot;{settings.python}&quot; -m pip install kaggle</code>}
            </div>
          </div>

          <div className={card}>
            <div className={cardHeader}>
              <span className={cardTitle}>Hugging Face cache</span>
              <span className={settings?.has_hf_token ? chipOn : chipOff}>{settings?.has_hf_token ? 'Enabled' : 'Off'}</span>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className={label}>Access token (write)</span>
              <input
                className={input}
                type="password"
                autoComplete="off"
                value={form.hf_token}
                onChange={(e) => setForm({ ...form, hf_token: e.target.value })}
                placeholder={settings?.has_hf_token ? '•••••••• saved (leave empty to keep, "-" to remove)' : 'hf_… from huggingface.co/settings/tokens'}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className={label}>Namespace (user or organisation)</span>
              <input className={input} value={form.hf_namespace} onChange={(e) => setForm({ ...form, hf_namespace: e.target.value })} placeholder="filled in from the token" />
            </div>
            <label className="flex items-start gap-2 text-[11px] text-zinc-600 dark:text-zinc-400 cursor-pointer select-none">
              <input
                type="checkbox"
                className="mt-0.5 accent-zinc-900 dark:accent-zinc-100"
                checked={form.send_hf_token}
                onChange={(e) => setForm({ ...form, send_hf_token: e.target.checked })}
              />
              <span>
                Send the token to Kaggle inside the private config dataset. Turn off if you prefer to add it yourself as the Kaggle secret <code>HF_TOKEN</code> on the
                notebook (Add-ons → Secrets). A fine-grained token limited to your <code>stratum-relevance-*</code> repos is safest.
              </span>
            </label>
            <div className="text-[11px] text-zinc-500 leading-relaxed">
              One private repo per project: <code>{form.hf_namespace || '<namespace>'}/stratum-relevance-&lt;project&gt;</code> holding translations, embeddings, the
              fine-tuned SciBERT and the scores.
            </div>
          </div>

          <div className="lg:col-span-2 flex justify-end">
            <button type="button" className={btnPrimary} onClick={saveSettings} disabled={savingSettings}>
              {savingSettings ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
              Save settings
            </button>
          </div>
        </div>
      )}

      {/* ================================================================ MANUAL */}
      {tab === 'manual' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
          <div className={card}>
            <div className={cardHeader}>
              <span className={cardTitle}>
                <Download className="h-4 w-4" /> Kaggle bundle (.zip)
              </span>
            </div>
            <p className="text-xs text-zinc-500 leading-relaxed">
              The DuckDB, keywords, topics and anchors in one archive, for uploading to Kaggle by hand.
            </p>
            <a href={`/api/relevance/download?${q}&type=bundle&file=${encodeURIComponent(selectedDBName)}`} className={`${btnPrimary} w-fit`} download>
              <Download className="h-4 w-4" /> Download bundle
            </a>
          </div>
          <div className={card}>
            <div className={cardHeader}>
              <span className={cardTitle}>
                <UploadCloud className="h-4 w-4" /> Import predictions.csv
              </span>
            </div>
            <p className="text-xs text-zinc-500 leading-relaxed">Import a predictions.csv downloaded from a notebook you ran yourself.</p>
            <input ref={predictionsInputRef} type="file" accept=".csv" className="hidden" onChange={importPredictions} />
            <button type="button" className={`${btnSecondary} w-fit`} disabled={importing} onClick={() => predictionsInputRef.current?.click()}>
              {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              {importing ? 'Importing…' : 'Select predictions.csv'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// The step that failed: the last phase reported before the error.
function lastPhaseBeforeError(job: RelevanceJob): string {
  const text = job.logs.join('\n')
  const order: Array<[string, string]> = [
    ['downloading predictions', 'fetch'],
    ['Kaggle notebook', 'running'],
    ['notebook pushed', 'queued'],
    ['pushing notebook', 'push'],
    ['uploading keywords', 'upload_config'],
    ['uploading the DuckDB', 'upload_db'],
  ]
  let best = 'prepare'
  let bestPos = -1
  for (const [needle, phase] of order) {
    const pos = text.lastIndexOf(needle)
    if (pos > bestPos) {
      bestPos = pos
      best = phase
    }
  }
  if (job.imported) return 'import'
  return best
}
