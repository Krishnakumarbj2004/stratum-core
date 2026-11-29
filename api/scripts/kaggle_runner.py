#!/usr/bin/env python3
"""Kaggle round-trip for Stratum's Relevance Check page (driven by the Go server, stdlib + kaggle CLI).

Reads one JSON job description on stdin:
  mode            "run" (upload + push + wait + fetch) or "fetch" (wait + fetch only)
  db_dir          folder with the DuckDB + dataset-metadata.json       (run, when upload_db)
  config_dir      folder with keywords/topics/anchors/stratum_run.json (run)
  db_ref, config_ref, kernel_ref   "<user>/<slug>"
  upload_db       bool: (re)upload the DuckDB dataset
  notebook_file   .ipynb pushed as the notebook code
  accelerator     e.g. "NvidiaTeslaT4" ("" = Kaggle default GPU)
  keep_sources    extra dataset refs to keep attached
  run_id          expected run id in run_report.json
  out_dir         where predictions.csv / run_report.json / gold_to_label.csv are written
  timeout_min, poll_sec

Progress goes to stdout as plain log lines plus machine-readable lines:  @@EVENT {"phase": ...}
Kaggle credentials come from the environment (KAGGLE_USERNAME/KAGGLE_KEY or KAGGLE_API_TOKEN)
or ~/.kaggle/kaggle.json.
"""
import json, os, re, shutil, subprocess, sys, tempfile, time


def log(msg):
    print(msg, flush=True)


def event(**kw):
    print("@@EVENT " + json.dumps(kw), flush=True)


def fail(msg):
    event(phase="error", error=msg)
    sys.exit(1)


def kaggle_cmd():
    exe = shutil.which("kaggle")
    if exe:
        return [exe]
    # same interpreter / venv as this script
    cand = os.path.join(os.path.dirname(sys.executable), "kaggle.exe" if os.name == "nt" else "kaggle")
    if os.path.isfile(cand):
        return [cand]
    try:
        import kaggle.cli  # noqa: F401  (import authenticates; failure here is reported below)
        return [sys.executable, "-c", "import sys; from kaggle.cli import main; sys.argv[0]='kaggle'; main()"]
    except ImportError:
        fail("The Kaggle CLI is not installed for " + sys.executable + ". Run:  " + sys.executable + " -m pip install kaggle")
    except Exception as e:  # kaggle authenticates at import time
        fail("Kaggle authentication failed: " + str(e))


KAGGLE = None


def kaggle(args, check=True, quiet=False):
    if not quiet:
        log("$ kaggle " + " ".join(args))
    res = subprocess.run(KAGGLE + args, capture_output=True, text=True)
    out = ((res.stdout or "") + (res.stderr or "")).strip()
    low = out.lower()
    if "401" in low and ("unauthorized" in low or "unauthenticated" in low):
        fail("Kaggle rejected the credentials (401). Check the Kaggle username and API key in Settings.")
    if "could not find kaggle.json" in low or "you must authenticate" in low:
        fail("No Kaggle credentials. Add your Kaggle username + API key in the Relevance Check settings.")
    if check and res.returncode != 0:
        fail(f"kaggle {' '.join(args[:2])} failed: {out[-1500:]}")
    return res.returncode, out


# ---------------------------------------------------------------- datasets
def dataset_info(ref):
    """(exists, status, version) for a dataset; version None if the CLI cannot tell."""
    code, out = kaggle(["datasets", "status", ref, "--format", "json"], check=False, quiet=True)
    if code == 0:
        try:
            d = json.loads(out.splitlines()[-1])
            return True, str(d.get("status", "")).lower(), d.get("current_version_number")
        except (ValueError, IndexError):
            pass
    code, out = kaggle(["datasets", "status", ref], check=False, quiet=True)
    if code != 0 or "not found" in out.lower() or "404" in out:
        return False, "", None
    return True, out.strip().lower(), None


def upload_dataset(folder, ref, label):
    exists, _, before = dataset_info(ref)
    if exists:
        kaggle(["datasets", "version", "-p", folder, "-m", f"Stratum {time.strftime('%Y-%m-%d %H:%M')}", "-q"])
    else:
        kaggle(["datasets", "create", "-p", folder, "-q"])  # private by default
    # Wait until Kaggle has processed the new version, otherwise the notebook would mount the old one.
    t0 = time.time()
    if before is None:
        time.sleep(20)
    while time.time() - t0 < 30 * 60:
        ok, status, ver = dataset_info(ref)
        new_version = (not exists) or before is None or (ver is not None and ver > before)
        if ok and "ready" in status and new_version:
            log(f"{label} dataset ready" + (f" (version {ver})" if ver else ""))
            return
        if "error" in status or "failed" in status:
            fail(f"Kaggle could not process the {label} dataset ({status}).")
        event(phase="upload_" + label, detail=f"Kaggle is processing the {label} dataset ({status or 'pending'})")
        time.sleep(10)
    fail(f"The {label} dataset is still processing after 30 min.")


# ---------------------------------------------------------------- notebook
def push_notebook(job, work):
    owner, slug = job["kernel_ref"].split("/", 1)
    nb_dir = os.path.join(work, "notebook")
    os.makedirs(nb_dir)
    shutil.copy(job["notebook_file"], os.path.join(nb_dir, "notebook.ipynb"))
    sources = [job["db_ref"], job["config_ref"]] + [s for s in job.get("keep_sources") or [] if s]
    meta = {
        "id": job["kernel_ref"],
        "title": slug,
        "code_file": "notebook.ipynb",
        "language": "python",
        "kernel_type": "notebook",
        "is_private": True,
        "enable_gpu": True,
        "enable_tpu": False,
        "enable_internet": True,  # models come from the Hugging Face Hub
        "dataset_sources": list(dict.fromkeys(sources)),
        "competition_sources": [],
        "kernel_sources": [],
        "model_sources": [],
    }
    json.dump(meta, open(os.path.join(nb_dir, "kernel-metadata.json"), "w"), indent=2)
    args = ["kernels", "push", "-p", nb_dir]
    if job.get("accelerator"):
        args += ["--accelerator", job["accelerator"]]
    _, out = kaggle(args)
    log(out)
    m = re.search(r"version\s+(\d+)", out, re.I)
    return int(m.group(1)) if m else None


def kernel_state():
    _, out = kaggle(["kernels", "status", JOB["kernel_ref"]], check=False, quiet=True)
    m = re.search(r'status\s+"(?:kernelworkerstatus\.)?([a-z_]+)"', out.lower())
    state = m.group(1) if m else out.strip().lower()
    msg = re.search(r'failure message:\s*"(.*)"', out, re.I | re.S)
    return state, (msg.group(1).strip() if msg else "")


def wait_for_kernel(job, just_pushed):
    t0, seen_active = time.time(), not just_pushed
    timeout = job.get("timeout_min", 240) * 60
    poll = max(15, job.get("poll_sec", 30))
    while time.time() - t0 < timeout:
        state, msg = kernel_state()
        mins = (time.time() - t0) / 60
        if state in ("queued", "running", "new_script"):
            seen_active = True
            event(phase=state if state != "new_script" else "queued", detail=f"Kaggle notebook {state} ({mins:.0f} min)")
        elif state == "complete":
            # Right after a push the status can still describe the previous version.
            if seen_active or mins > 5:
                log("notebook run complete")
                return
            event(phase="queued", detail="waiting for Kaggle to start the new version")
        elif state.startswith(("error", "cancel")):
            tail = ""
            code, logs = kaggle(["kernels", "logs", job["kernel_ref"]], check=False, quiet=True)
            if code == 0 and logs:
                tail = "\n--- last log lines ---\n" + "\n".join(logs.splitlines()[-25:])
            fail(f"The Kaggle notebook run ended with status '{state}'. {msg}{tail}")
        else:
            event(phase="queued", detail=f"Kaggle status: {state or 'unknown'}")
        time.sleep(poll)
    fail(f"Still running on Kaggle after {timeout // 60} min. Use 'Fetch results' later.")


def fetch_output(job, work):
    dl = os.path.join(work, "output")
    os.makedirs(dl)
    pattern = r"^(predictions\.csv|run_report\.json|gold_to_label\.csv)$"
    code, out = kaggle(["kernels", "output", job["kernel_ref"], "-p", dl, "--file-pattern", pattern, "-o", "-q"], check=False)
    if code != 0:
        log("retrying without --file-pattern (older kaggle CLI)")
        kaggle(["kernels", "output", job["kernel_ref"], "-p", dl, "-o"])
    found = {}
    for dp, _, fs in os.walk(dl):
        for f in fs:
            if f in ("predictions.csv", "run_report.json", "gold_to_label.csv"):
                found[f] = os.path.join(dp, f)
    if "predictions.csv" not in found:
        fail("The notebook output has no predictions.csv. Open the notebook on Kaggle to read the log.")
    report = {}
    if "run_report.json" in found:
        try:
            report = json.load(open(found["run_report.json"]))
        except ValueError:
            pass
    want = job.get("run_id", "")
    if want and report.get("run_id") != want:
        fail(f"The notebook output belongs to another run ({report.get('run_id') or 'no run id'}, expected {want}). "
             "Kaggle probably ran an older dataset version; start the run again.")
    os.makedirs(job["out_dir"], exist_ok=True)
    for name, p in found.items():
        shutil.copy(p, os.path.join(job["out_dir"], name))
    event(phase="fetched", files=sorted(found))


def main():
    global KAGGLE, JOB
    JOB = job = json.load(sys.stdin)
    KAGGLE = kaggle_cmd()
    work = tempfile.mkdtemp(prefix="stratum_kaggle_")
    try:
        pushed = False
        if job.get("mode", "run") == "run":
            if job.get("upload_db"):
                event(phase="upload_db", detail="uploading the DuckDB dataset " + job["db_ref"])
                upload_dataset(job["db_dir"], job["db_ref"], "db")
            else:
                log("DuckDB unchanged since the last upload: reusing dataset " + job["db_ref"])
            event(phase="upload_config", detail="uploading keywords / topics / anchors to " + job["config_ref"])
            upload_dataset(job["config_dir"], job["config_ref"], "config")
            event(phase="push", detail="pushing notebook " + job["kernel_ref"])
            ver = push_notebook(job, work)
            event(phase="queued", detail="notebook pushed" + (f" (version {ver})" if ver else ""), kernel_version=ver)
            pushed = True
        wait_for_kernel(job, pushed)
        event(phase="fetch", detail="downloading predictions.csv")
        fetch_output(job, work)
        event(phase="done")
    finally:
        shutil.rmtree(work, ignore_errors=True)


JOB = {}
if __name__ == "__main__":
    main()
