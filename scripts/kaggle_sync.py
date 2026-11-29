#!/usr/bin/env python3
"""Stratum <-> Kaggle relevance round-trip (Linux / macOS / Windows, stdlib only).

  1. downloads the project's Kaggle bundle from the running Stratum server
     (DuckDB + keywords.txt + topics.txt + anchors) and flattens it,
  2. creates the Kaggle dataset <user>/<project>-relevance-data, or adds a new version,
  3. pulls the notebook, attaches the dataset, enables GPU + internet and pushes it
     (pushing = "Save & Run All"),
  4. waits for the run, downloads predictions.csv,
  5. imports predictions.csv back into Stratum (Relevance Check tab).

Requirements
  pip install kaggle
  API token: kaggle.com -> Settings -> API -> "Create New Token", saved as
      Linux/macOS: ~/.kaggle/kaggle.json         (chmod 600 ~/.kaggle/kaggle.json)
      Windows:     C:\\Users\\<you>\\.kaggle\\kaggle.json
  or set the KAGGLE_USERNAME and KAGGLE_KEY environment variables.

Examples
  python scripts/kaggle_sync.py --project uav --user krishnakumar22f300ds
  python scripts/kaggle_sync.py --project uav --user krishnakumar22f300ds --notebook bert-10 \\
         --notebook-file ../bert-10.ipynb          # push a local notebook version
  python scripts/kaggle_sync.py --project uav --user krishnakumar22f300ds --skip-dataset   # re-run only
  python scripts/kaggle_sync.py ... --dry-run      # print the kaggle commands, change nothing
"""
import argparse, json, os, re, shutil, subprocess, sys, tempfile, time, urllib.parse, urllib.request, uuid, zipfile


def log(msg):
    print(f"[kaggle-sync] {msg}", flush=True)


def kaggle(args, dry, check=True):
    log("$ kaggle " + " ".join(args))
    if dry:
        return ""
    exe = shutil.which("kaggle")
    if not exe:
        sys.exit("The 'kaggle' command was not found. Run: pip install kaggle  (and make sure its Scripts/bin dir is on PATH)")
    cmd = [exe] + args
    res = subprocess.run(cmd, capture_output=True, text=True)
    out = (res.stdout or "") + (res.stderr or "")
    if check and res.returncode != 0:
        sys.exit(f"kaggle command failed ({res.returncode}):\n{out}")
    return out


def download_bundle(server, project, dest_dir):
    url = f"{server}/api/relevance/download?project={urllib.parse.quote(project)}&type=bundle"
    zpath = os.path.join(dest_dir, "bundle.zip")
    log(f"downloading bundle from {url}")
    with urllib.request.urlopen(url) as r, open(zpath, "wb") as f:
        shutil.copyfileobj(r, f)
    out = os.path.join(dest_dir, "dataset")
    os.makedirs(out)
    with zipfile.ZipFile(zpath) as z:
        for info in z.infolist():
            if info.is_dir():
                continue
            # Flatten: the Kaggle CLI skips sub-directories by default. "anchors/x.xlsx" -> "anchors_x.xlsx"
            name = info.filename.replace("\\", "/")
            flat = name.replace("/", "_")
            if os.path.basename(flat) != flat or flat.startswith(".."):
                continue
            with z.open(info) as src, open(os.path.join(out, flat), "wb") as dst:
                shutil.copyfileobj(src, dst)
    os.remove(zpath)
    files = sorted(os.listdir(out))
    log("bundle files: " + ", ".join(files))
    if not any(f.lower().endswith((".duckdb", ".db")) for f in files):
        sys.exit("The bundle has no DuckDB file. Load one in Stratum -> Relevance Check first.")
    return out


def upload_dataset(ds_dir, ref, title, dry):
    meta = {"title": title, "id": ref, "licenses": [{"name": "CC0-1.0"}]}
    with open(os.path.join(ds_dir, "dataset-metadata.json"), "w") as f:
        json.dump(meta, f, indent=2)
    status = kaggle(["datasets", "status", ref], dry, check=False).strip().lower()
    exists = bool(status) and "not found" not in status and "404" not in status and "error" not in status
    if exists:
        kaggle(["datasets", "version", "-p", ds_dir, "-m", f"Stratum export {time.strftime('%Y-%m-%d %H:%M')}"], dry)
    else:
        kaggle(["datasets", "create", "-p", ds_dir], dry)  # private by default
    if dry:
        return
    for _ in range(60):  # wait until Kaggle has processed the files
        st = kaggle(["datasets", "status", ref], dry, check=False).strip().lower()
        if "ready" in st:
            log("dataset ready")
            return
        time.sleep(10)
    log("dataset still processing; continuing anyway")


def push_notebook(kernel_ref, dataset_ref, nb_file, work, dry):
    nb_dir = os.path.join(work, "notebook")
    os.makedirs(nb_dir)
    kaggle(["kernels", "pull", kernel_ref, "-p", nb_dir, "-m"], dry)
    meta_path = os.path.join(nb_dir, "kernel-metadata.json")
    if dry:
        log(f"(dry-run) would add {dataset_ref} to dataset_sources, enable GPU, and push")
        return
    meta = json.load(open(meta_path))
    if nb_file:
        code_file = meta.get("code_file") or os.path.basename(nb_file)
        shutil.copy(nb_file, os.path.join(nb_dir, code_file))
        meta["code_file"] = code_file
    meta["dataset_sources"] = sorted(set(meta.get("dataset_sources") or []) | {dataset_ref})
    meta["enable_gpu"] = True
    meta["enable_internet"] = True  # model downloads from Hugging Face
    json.dump(meta, open(meta_path, "w"), indent=2)
    kaggle(["kernels", "push", "-p", nb_dir], dry)


def wait_for_kernel(kernel_ref, dry, timeout_min):
    if dry:
        return
    t0 = time.time()
    while time.time() - t0 < timeout_min * 60:
        out = kaggle(["kernels", "status", kernel_ref], dry, check=False).lower()
        m = re.search(r"(complete|error|cancel\w*|running|queued)", out)
        state = m.group(1) if m else out.strip()
        log(f"status: {state}  ({(time.time() - t0) / 60:.0f} min)")
        if state == "complete":
            return
        if state.startswith(("error", "cancel")):
            sys.exit(f"Notebook run failed: {out.strip()}  -> open the notebook on Kaggle to read the log.")
        time.sleep(60)
    sys.exit(f"Timed out after {timeout_min} min; the run continues on Kaggle. Re-run with --skip-dataset --skip-push later.")


def fetch_and_import(kernel_ref, server, project, work, dry):
    out_dir = os.path.join(work, "output")
    os.makedirs(out_dir)
    kaggle(["kernels", "output", kernel_ref, "-p", out_dir], dry)
    if dry:
        return
    hits = [os.path.join(dp, f) for dp, _, fs in os.walk(out_dir) for f in fs if f == "predictions.csv"]
    if not hits:
        sys.exit(f"No predictions.csv in the notebook output ({os.listdir(out_dir)}). Is it the bert-10 code?")
    pred = hits[0]
    keep = os.path.abspath(f"{project}_predictions.csv")
    shutil.copy(pred, keep)
    log(f"saved {keep}")

    boundary = uuid.uuid4().hex
    body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"project\"\r\n\r\n{project}\r\n"
            f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"predictions.csv\"\r\n"
            f"Content-Type: text/csv\r\n\r\n").encode() + open(pred, "rb").read() + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(f"{server}/api/relevance/import-results", data=body, method="POST",
                                 headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(req) as r:
        res = json.load(r)
    log(f"imported into Stratum: {res.get('accepted_count')}/{res.get('total_scored')} relevant "
        f"({res.get('acceptance_rate', 0):.1f}%), threshold {res.get('threshold')}")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--project", required=True, help="Stratum project name")
    ap.add_argument("--user", required=True, help="Kaggle username")
    ap.add_argument("--notebook", default="bert-10", help="Kaggle notebook slug (default bert-10)")
    ap.add_argument("--notebook-file", help="local .ipynb to push as the notebook code (e.g. bert-10.ipynb)")
    ap.add_argument("--server", default="http://localhost:8080", help="Stratum server URL")
    ap.add_argument("--skip-dataset", action="store_true", help="don't upload data (reuse the dataset)")
    ap.add_argument("--skip-push", action="store_true", help="don't re-run the notebook, only fetch output")
    ap.add_argument("--no-import", action="store_true", help="download predictions.csv but don't import")
    ap.add_argument("--timeout-min", type=int, default=180)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    slug = re.sub(r"[^a-z0-9-]", "-", a.project.lower().replace("_", "-")).strip("-")
    dataset_ref = f"{a.user}/{slug}-relevance-data"
    kernel_ref = f"{a.user}/{a.notebook}"
    work = tempfile.mkdtemp(prefix="stratum_kaggle_")
    try:
        if not a.skip_dataset:
            ds = download_bundle(a.server.rstrip("/"), a.project, work)
            upload_dataset(ds, dataset_ref, f"{a.project} relevance data (Stratum)", a.dry_run)
        if not a.skip_push:
            push_notebook(kernel_ref, dataset_ref, a.notebook_file, work, a.dry_run)
            wait_for_kernel(kernel_ref, a.dry_run, a.timeout_min)
        if not a.no_import:
            fetch_and_import(kernel_ref, a.server.rstrip("/"), a.project, work, a.dry_run)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    log("done")


if __name__ == "__main__":
    main()
