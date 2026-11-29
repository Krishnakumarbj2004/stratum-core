
#!/usr/bin/env python3
"""
Enrich the `papers` table of one or more DuckDB files using a Q1 journal
dictionary CSV.

CSV columns used:
    openalex_journal_id
    openalex_journal_name
    ISSN / e-ISSN
    category

Matching strategy:
    1. ISSN:
       papers.journal_issn vs CSV 'ISSN / e-ISSN'
    2. Journal name:
       normalized papers.journal_name vs CSV 'openalex_journal_name'
       Used only if ISSN matching fails.

Columns added to papers:
    openalex_journal_id
    journal_category
    is_in_top_journal_dictionary
    is_top_10pct_journal_list
    is_top_1pct_journal_list

The top 10% and top 1% flags are based on citation-count percentiles
among papers whose journals match the dictionary.

By default, the original DuckDB file is preserved and an enriched copy
is created next to it.

Example:
    python add_journal_info_updated.py \
        --csv Quality_journals_v11.csv \
        --db openalex_6g_imputed.duckdb

To modify the database in place:
    python add_journal_info_updated.py \
        --csv Quality_journals_v11.csv \
        --db openalex_6g_imputed.duckdb \
        --inplace
"""

import argparse
import glob
import re
import shutil
import sys
from pathlib import Path

import duckdb
import pandas as pd


# ============================================================
# NORMALIZATION HELPERS
# ============================================================

def norm_issn(value) -> str:
    """
    Normalize an ISSN to XXXX-XXXX format.

    Examples:
        1542-4863  -> 1542-4863
        15424863   -> 1542-4863
        1542-486x  -> 1542-486X
    """
    if value is None or pd.isna(value):
        return ""

    value = re.sub(r"[^0-9Xx]", "", str(value)).upper()

    if len(value) != 8:
        return ""

    return f"{value[:4]}-{value[4:]}"


def split_issns(value) -> list[str]:
    """
    Split a cell containing one or more ISSNs.

    Supported separators:
        semicolon, comma, pipe, slash, and whitespace.

    Example:
        '1234-5678; 8765-4321'
    """
    if value is None or pd.isna(value):
        return []

    parts = re.split(r"[;,|/\s]+", str(value))

    result = []
    seen = set()

    for part in parts:
        issn = norm_issn(part)

        if issn and issn not in seen:
            result.append(issn)
            seen.add(issn)

    return result


def norm_name(value) -> str:
    """
    Normalize journal names for exact fallback matching.

    - lowercase
    - replace '&' with 'and'
    - ignore leading 'the'
    - remove punctuation
    - collapse repeated whitespace

    This is normalization, not fuzzy matching.
    """
    if value is None or pd.isna(value):
        return ""

    value = str(value).lower().strip()
    value = value.replace("&", " and ")
    value = re.sub(r"^the\s+", "", value)
    value = re.sub(r"[^a-z0-9 ]+", " ", value)

    return re.sub(r"\s+", " ", value).strip()


# ============================================================
# CSV DICTIONARY LOADING
# ============================================================

def load_dictionary(csv_path: str):
    """
    Load the journal dictionary and create two lookup maps.

    ISSN map:
        normalized ISSN -> (OpenAlex journal ID, category)

    Name map:
        normalized OpenAlex journal name -> (OpenAlex journal ID, category)

    If one ISSN is associated with conflicting OpenAlex IDs,
    the first mapping is retained and a warning is printed.
    """

    # utf-8-sig also handles CSV files with a UTF-8 BOM.
    # Fall back to latin1 if the file has a different encoding.
    try:
        d = pd.read_csv(csv_path, dtype=str, encoding="utf-8-sig")
    except UnicodeDecodeError:
        d = pd.read_csv(csv_path, dtype=str, encoding="latin1")

    # Remove accidental whitespace from column headers.
    d.columns = d.columns.str.strip()

    required = {
        "openalex_journal_id",
        "openalex_journal_name",
        "ISSN / e-ISSN",
        "category",
    }

    missing = required - set(d.columns)

    if missing:
        sys.exit(
            f"CSV is missing required columns: {sorted(missing)}\n"
            f"Available columns: {list(d.columns)}"
        )

    n_original = len(d)

    # Clean IDs and discard rows without an ID.
    d["openalex_journal_id"] = (
        d["openalex_journal_id"].fillna("").str.strip()
    )

    d = d[d["openalex_journal_id"] != ""].copy()

    print(
        f"[csv] {n_original} rows loaded; "
        f"{n_original - len(d)} rows dropped because OpenAlex ID was missing"
    )

    # Ensure fields used for aggregation are strings without NaN.
    for column in (
        "openalex_journal_name",
        "ISSN / e-ISSN",
        "category",
    ):
        d[column] = d[column].fillna("").astype(str).str.strip()

    def merge_unique(series):
        """Merge semicolon-separated values without duplicates."""
        seen = set()
        output = []

        for value in series:
            if not value:
                continue

            for piece in re.split(r"\s*;\s*", value):
                piece = piece.strip()

                if piece and piece not in seen:
                    seen.add(piece)
                    output.append(piece)

        return "; ".join(output)

    duplicate_ids = d["openalex_journal_id"].duplicated().sum()

    if duplicate_ids:
        print(
            f"[csv] {duplicate_ids} duplicate OpenAlex ID rows "
            "will be consolidated"
        )

    # Consolidate repeated OpenAlex IDs, combining their ISSNs/categories.
    d = (
        d.groupby(
            "openalex_journal_id",
            as_index=False,
            sort=False,
        )
        .agg(
            issn=("ISSN / e-ISSN", merge_unique),
            journal_name=("openalex_journal_name", "first"),
            category=("category", merge_unique),
        )
    )

    issn_map = {}
    name_map = {}

    issn_conflicts = 0
    name_conflicts = 0

    for row in d.itertuples(index=False):
        journal_id = row.openalex_journal_id.strip()
        category = row.category.strip()

        record = (journal_id, category)

        # ----------------------------------------------------
        # Primary mapping: ISSN / e-ISSN
        # ----------------------------------------------------
        for issn in split_issns(row.issn):
            if issn in issn_map:
                existing_id = issn_map[issn][0]

                if existing_id != journal_id:
                    issn_conflicts += 1

                    # Keep the first mapping when IDs conflict.
                    continue

            issn_map[issn] = record

        # ----------------------------------------------------
        # Fallback mapping: OpenAlex journal name
        # ----------------------------------------------------
        normalized_name = norm_name(row.journal_name)

        if normalized_name:
            if normalized_name in name_map:
                existing_id = name_map[normalized_name][0]

                if existing_id != journal_id:
                    name_conflicts += 1

                    # Keep the first mapping when IDs conflict.
                    continue

            name_map[normalized_name] = record

    if issn_conflicts:
        print(
            f"[csv] WARNING: {issn_conflicts} ISSN conflicts found. "
            "The first mapping was retained."
        )

    if name_conflicts:
        print(
            f"[csv] WARNING: {name_conflicts} normalized journal-name "
            "conflicts found. The first mapping was retained."
        )

    print(f"[csv] Unique journals: {len(d)}")
    print(f"[csv] ISSN lookup keys: {len(issn_map)}")
    print(f"[csv] Journal-name lookup keys: {len(name_map)}")

    return issn_map, name_map


# ============================================================
# DUCKDB & RELATIONAL ENRICHMENT
# ============================================================

def quote_identifier(identifier: str) -> str:
    """Quote SQL identifier safely."""
    return '"' + str(identifier).replace('"', '""') + '"'


def enrich_connection(
    con,
    issn_map: dict,
    name_map: dict,
    table: str = "papers",
    issn_col: str = "journal_issn",
    name_col: str = "journal_name",
    cite_col: str = "cited_by_count",
    target_label: str = "database",
):
    """
    Match journal records and update the table in the given DuckDB connection.
    """
    tables = {
        row[0]
        for row in con.execute("SHOW TABLES").fetchall()
    }

    if table not in tables:
        sys.exit(
            f"[{target_label}] Table '{table}' was not found. "
            f"Available tables: {sorted(tables)}"
        )

    q_table = quote_identifier(table)
    q_issn = quote_identifier(issn_col)
    q_name = quote_identifier(name_col)
    q_cite = quote_identifier(cite_col)

    cols = {
        row[0]
        for row in con.execute(f"DESCRIBE {q_table}").fetchall()
    }

    for column in (issn_col, name_col, cite_col):
        if column not in cols:
            sys.exit(
                f"[{target_label}] Table '{table}' has no column '{column}'. "
                f"Available columns: {sorted(cols)}"
            )

    print(f"\n[db] Processing: {target_label}")
    print(f"[db] Table: {table}")

    # Fetch distinct journal-name / ISSN combinations
    pairs = con.execute(
        f"""
        SELECT DISTINCT
            {q_name} AS jname,
            {q_issn} AS jissn
        FROM {q_table}
        """
    ).df()

    print(f"[db] Distinct journal name/ISSN pairs: {len(pairs)}")

    ids = []
    categories = []
    methods = []

    issn_pair_count = 0
    name_pair_count = 0
    unmatched_pair_count = 0

    for jname, jissn in zip(pairs["jname"], pairs["jissn"]):
        hit = None
        method = None

        # PRIMARY: ISSN matching
        for issn in split_issns(jissn):
            if issn in issn_map:
                hit = issn_map[issn]
                method = "issn"
                break

        # FALLBACK: normalized journal-name matching
        if hit is None:
            normalized_name = norm_name(jname)
            if normalized_name and normalized_name in name_map:
                hit = name_map[normalized_name]
                method = "name"

        if hit is not None:
            ids.append(hit[0])
            categories.append(hit[1])
            if method == "issn":
                issn_pair_count += 1
            else:
                name_pair_count += 1
        else:
            ids.append(None)
            categories.append(None)
            unmatched_pair_count += 1

        methods.append(method)

    pairs["openalex_journal_id"] = ids
    pairs["journal_category"] = categories
    pairs["_method"] = methods

    con.register("journal_lookup", pairs)

    output_columns = [
        "openalex_journal_id",
        "journal_category",
        "is_in_top_journal_dictionary",
        "is_top_10pct_journal_list",
        "is_top_1pct_journal_list",
        "journal_match_method",
    ]

    for column in output_columns:
        q_column = quote_identifier(column)
        con.execute(f"ALTER TABLE {q_table} DROP COLUMN IF EXISTS {q_column}")

    con.execute(f"ALTER TABLE {q_table} ADD COLUMN openalex_journal_id VARCHAR")
    con.execute(f"ALTER TABLE {q_table} ADD COLUMN journal_category VARCHAR")
    con.execute(f"ALTER TABLE {q_table} ADD COLUMN is_in_top_journal_dictionary BOOLEAN")
    con.execute(f"ALTER TABLE {q_table} ADD COLUMN is_top_10pct_journal_list BOOLEAN")
    con.execute(f"ALTER TABLE {q_table} ADD COLUMN is_top_1pct_journal_list BOOLEAN")
    con.execute(f"ALTER TABLE {q_table} ADD COLUMN journal_match_method VARCHAR")

    con.execute(
        f"""
        UPDATE {q_table} AS t
        SET
            openalex_journal_id = l.openalex_journal_id,
            journal_category = l.journal_category,
            is_in_top_journal_dictionary = (l.openalex_journal_id IS NOT NULL),
            journal_match_method = l._method
        FROM journal_lookup AS l
        WHERE t.{q_name} IS NOT DISTINCT FROM l.jname
          AND t.{q_issn} IS NOT DISTINCT FROM l.jissn
        """
    )

    con.execute(
        f"""
        UPDATE {q_table}
        SET is_in_top_journal_dictionary = FALSE
        WHERE is_in_top_journal_dictionary IS NULL
        """
    )

    thr10, thr1 = con.execute(
        f"""
        SELECT
            quantile_cont(TRY_CAST({q_cite} AS DOUBLE), 0.90),
            quantile_cont(TRY_CAST({q_cite} AS DOUBLE), 0.99)
        FROM {q_table}
        WHERE is_in_top_journal_dictionary = TRUE
          AND TRY_CAST({q_cite} AS DOUBLE) IS NOT NULL
        """
    ).fetchone()

    if thr10 is None or thr1 is None:
        con.execute(
            f"""
            UPDATE {q_table}
            SET
                is_top_10pct_journal_list = FALSE,
                is_top_1pct_journal_list = FALSE
            """
        )
        thr10 = None
        thr1 = None
    else:
        con.execute(
            f"""
            UPDATE {q_table}
            SET
                is_top_10pct_journal_list = COALESCE(
                    is_in_top_journal_dictionary AND TRY_CAST({q_cite} AS DOUBLE) >= ?,
                    FALSE
                ),
                is_top_1pct_journal_list = COALESCE(
                    is_in_top_journal_dictionary AND TRY_CAST({q_cite} AS DOUBLE) >= ?,
                    FALSE
                )
            """,
            [thr10, thr1],
        )

    total, matched = con.execute(
        f"""
        SELECT
            COUNT(*),
            COUNT(*) FILTER (WHERE is_in_top_journal_dictionary = TRUE)
        FROM {q_table}
        """
    ).fetchone()

    method_counts = con.execute(
        f"""
        SELECT
            COUNT(*) FILTER (WHERE journal_match_method = 'issn'),
            COUNT(*) FILTER (WHERE journal_match_method = 'name')
        FROM {q_table}
        """
    ).fetchone()

    papers_by_issn, papers_by_name = method_counts

    n10, n1 = con.execute(
        f"""
        SELECT
            COUNT(*) FILTER (WHERE is_top_10pct_journal_list = TRUE),
            COUNT(*) FILTER (WHERE is_top_1pct_journal_list = TRUE)
        FROM {q_table}
        """
    ).fetchone()

    print("\n[summary] Enrichment completed")
    print(f"[summary] Total papers: {total:,}")
    print(
        f"[summary] Matched papers: {matched:,}/{total:,} "
        f"({matched / max(total, 1):.2%})"
    )
    print(f"[summary] Papers matched by ISSN: {papers_by_issn:,}")
    print(f"[summary] Papers matched by name: {papers_by_name:,}")
    print(f"[summary] Unmatched papers: {total - matched:,}")
    print(f"[summary] Distinct pairs matched by ISSN: {issn_pair_count:,}")
    print(f"[summary] Distinct pairs matched by name: {name_pair_count:,}")
    print(f"[summary] Unmatched distinct pairs: {unmatched_pair_count:,}")

    print(f"[summary] Top 10% citation threshold: {thr10}")
    print(f"[summary] Top 1% citation threshold: {thr1}")
    print(f"[summary] Papers flagged top 10%: {n10:,}")
    print(f"[summary] Papers flagged top 1%: {n1:,}")


def make_enriched_name(p: Path) -> Path:
    """
    Ensure the path filename has '_enriched' suffix.
    Example: papers.duckdb -> papers_enriched.duckdb
             papers.db -> papers_enriched.db
             papers.csv -> papers_enriched.csv
    """
    if p.stem.endswith("_enriched"):
        return p
    return p.with_name(f"{p.stem}_enriched{p.suffix}")


def enrich_targets(
    issn_map: dict,
    name_map: dict,
    duckdb_paths: list[str] | None = None,
    csv_file: str | None = None,
    sqlite_path: str | None = None,
    sql_path: str | None = None,
    table: str = "papers",
    issn_col: str = "journal_issn",
    name_col: str = "journal_name",
    cite_col: str = "cited_by_count",
    inplace: bool = True,
):
    """
    Enrich records across DuckDB, CSV (papers.csv), and SQLite (.db) targets.
    Guarantees that files with the '_enriched' naming pattern are always generated.
    """
    duckdb_targets = []
    if duckdb_paths:
        for p in duckdb_paths:
            path_obj = Path(p).expanduser()
            if path_obj.is_file():
                duckdb_targets.append(path_obj)

    primary_con = None
    is_in_memory = False

    if duckdb_targets:
        target_path = duckdb_targets[0]
        enriched_target = make_enriched_name(target_path)
        if enriched_target != target_path:
            shutil.copy2(target_path, enriched_target)
            target_to_open = enriched_target
        else:
            target_to_open = target_path

        primary_con = duckdb.connect(str(target_to_open))
        enrich_connection(
            primary_con,
            issn_map,
            name_map,
            table,
            issn_col,
            name_col,
            cite_col,
            target_label=str(target_to_open),
        )
        primary_con.execute("CHECKPOINT")
        print(f"[output] Enriched DuckDB saved: {target_to_open}")

        if inplace and enriched_target != target_path:
            shutil.copy2(enriched_target, target_path)
            print(f"[output] In-place DuckDB updated: {target_path}")

    else:
        # No duckdb file provided; create in-memory DuckDB to process CSV or SQLite
        primary_con = duckdb.connect()
        is_in_memory = True
        q_table = quote_identifier(table)
        loaded = False

        if csv_file and Path(csv_file).expanduser().is_file():
            c_path = str(Path(csv_file).expanduser())
            print(f"\n[source] Loading papers into memory from CSV: {c_path}")
            primary_con.execute(
                f"CREATE TABLE {q_table} AS SELECT * FROM read_csv('{c_path}', header=true, auto_detect=true, nullstr='', quote='\"', escape='\"');"
            )
            loaded = True
        elif sqlite_path and Path(sqlite_path).expanduser().is_file():
            s_path = str(Path(sqlite_path).expanduser())
            print(f"\n[source] Loading papers into memory from SQLite: {s_path}")
            try:
                primary_con.execute("LOAD sqlite;")
                primary_con.execute(f"ATTACH '{s_path}' AS src_sqlite (TYPE SQLITE);")
                primary_con.execute(f"CREATE TABLE {q_table} AS SELECT * FROM src_sqlite.{q_table};")
                primary_con.execute("DETACH src_sqlite;")
                loaded = True
            except Exception:
                import sqlite3
                s_con = sqlite3.connect(s_path)
                df = pd.read_sql(f"SELECT * FROM {table}", s_con)
                s_con.close()
                primary_con.register("tmp_papers_df", df)
                primary_con.execute(f"CREATE TABLE {q_table} AS SELECT * FROM tmp_papers_df;")
                loaded = True

        if not loaded:
            print("[warning] No DuckDB, CSV, or SQLite files found to enrich.")
            primary_con.close()
            return

        enrich_connection(
            primary_con,
            issn_map,
            name_map,
            table,
            issn_col,
            name_col,
            cite_col,
            target_label="in-memory table",
        )

    q_table = quote_identifier(table)

    # 1. Update CSV file if provided
    if csv_file:
        c_path = Path(csv_file).expanduser()
        if c_path.is_file() or is_in_memory:
            c_path.parent.mkdir(parents=True, exist_ok=True)
            c_enriched = make_enriched_name(c_path)
            temp_csv = str(c_enriched) + ".tmp"
            primary_con.execute(
                f"COPY {q_table} TO '{temp_csv}' WITH (FORMAT CSV, HEADER true);"
            )
            shutil.move(temp_csv, str(c_enriched))
            print(f"[output] Enriched CSV saved: {c_enriched}")

            if inplace and c_enriched != c_path:
                shutil.copy2(str(c_enriched), str(c_path))
                print(f"[output] In-place CSV updated: {c_path}")

    # 2. Update SQLite (.db) file if provided
    if sqlite_path:
        sq_path = Path(sqlite_path).expanduser()
        if sq_path.is_file() or is_in_memory:
            sq_enriched = make_enriched_name(sq_path)
            if sq_enriched != sq_path and sq_path.is_file():
                shutil.copy2(sq_path, sq_enriched)

            target_sqlite_file = sq_enriched if sq_enriched.is_file() else sq_path
            sqlite_updated = False
            try:
                primary_con.execute("LOAD sqlite;")
                primary_con.execute(f"ATTACH '{target_sqlite_file}' AS target_sqlite (TYPE SQLITE);")
                primary_con.execute(f"DROP TABLE IF EXISTS target_sqlite.{q_table};")
                primary_con.execute(f"CREATE TABLE target_sqlite.{q_table} AS SELECT * FROM {q_table};")
                primary_con.execute("DETACH target_sqlite;")
                sqlite_updated = True
            except Exception as e:
                print(f"[warning] DuckDB SQLite bridge error: {e}. Falling back to standard sqlite3...")

            if not sqlite_updated:
                import sqlite3
                s_con = sqlite3.connect(str(target_sqlite_file))
                df = primary_con.execute(f"SELECT * FROM {q_table}").df()
                df.to_sql(table, s_con, if_exists="replace", index=False)
                s_con.close()

            # Ensure SQLite indexes are recreated if columns exist
            try:
                import sqlite3
                s_con = sqlite3.connect(str(target_sqlite_file))
                cols = [r[1] for r in s_con.execute(f"PRAGMA table_info({table})").fetchall()]
                if "publication_year" in cols:
                    s_con.execute(f"CREATE INDEX IF NOT EXISTS idx_{table}_year ON {table}(publication_year)")
                if "type" in cols:
                    s_con.execute(f"CREATE INDEX IF NOT EXISTS idx_{table}_type ON {table}(type)")
                s_con.commit()
                s_con.close()
            except Exception:
                pass

            print(f"[output] Enriched SQLite (.db) saved: {target_sqlite_file}")

            if inplace and sq_enriched != sq_path and sq_enriched.is_file():
                shutil.copy2(sq_enriched, sq_path)
                print(f"[output] In-place SQLite (.db) updated: {sq_path}")

    # 3. Update SQL dump file if provided
    if sql_path:
        sql_path_obj = Path(sql_path).expanduser()
        if sql_path_obj.is_file():
            sql_enriched = make_enriched_name(sql_path_obj)
            source_sqlite = sq_enriched if 'sq_enriched' in locals() and sq_enriched.is_file() else (sq_path if sqlite_path and Path(sqlite_path).expanduser().is_file() else None)
            if source_sqlite:
                import sqlite3
                s_con = sqlite3.connect(str(source_sqlite))
                with open(str(sql_enriched), "w", encoding="utf-8") as f:
                    for line in s_con.iterdump():
                        f.write(f"{line}\n")
                s_con.close()
                print(f"[output] Enriched SQL dump saved: {sql_enriched}")
            else:
                import sqlite3
                temp_sq = sql_enriched.with_suffix(".tmp.db")
                s_con = sqlite3.connect(str(temp_sq))
                df = primary_con.execute(f"SELECT * FROM {q_table}").df()
                df.to_sql(table, s_con, if_exists="replace", index=False)
                with open(str(sql_enriched), "w", encoding="utf-8") as f:
                    for line in s_con.iterdump():
                        f.write(f"{line}\n")
                s_con.close()
                temp_sq.unlink(missing_ok=True)
                print(f"[output] Enriched SQL dump saved: {sql_enriched}")

            if inplace and sql_enriched != sql_path_obj and sql_enriched.is_file():
                shutil.copy2(sql_enriched, sql_path_obj)
                print(f"[output] In-place SQL dump updated: {sql_path_obj}")

    # 4. Any remaining DuckDB files
    if len(duckdb_targets) > 1:
        for extra_db in duckdb_targets[1:]:
            target_p = extra_db
            if not inplace:
                target_p = target_p.with_name(
                    f"{target_p.stem}_enriched{target_p.suffix}"
                )
                shutil.copy2(extra_db, target_p)

            extra_con = duckdb.connect(str(target_p))
            enrich_connection(
                extra_con,
                issn_map,
                name_map,
                table,
                issn_col,
                name_col,
                cite_col,
                target_label=str(target_p),
            )
            extra_con.execute("CHECKPOINT")
            extra_con.close()
            print(f"[output] Enriched DuckDB: {target_p}")

    primary_con.close()


def enrich_db(
    db_path: str,
    issn_map: dict,
    name_map: dict,
    table: str = "papers",
    issn_col: str = "journal_issn",
    name_col: str = "journal_name",
    cite_col: str = "cited_by_count",
):
    """Legacy helper function to enrich a single DuckDB database."""
    enrich_targets(
        issn_map=issn_map,
        name_map=name_map,
        duckdb_paths=[db_path],
        table=table,
        issn_col=issn_col,
        name_col=name_col,
        cite_col=cite_col,
        inplace=True,
    )


# ============================================================
# INTERACTIVE INPUT HELPERS
# ============================================================

def ask_path(prompt: str, must_exist: bool = True) -> str:
    """Prompt until a valid path or glob is supplied."""

    while True:
        raw = input(prompt).strip().strip("'\"")

        if not raw:
            print("Please enter a path.")
            continue

        path = str(Path(raw).expanduser())

        if must_exist and not (Path(path).exists() or glob.glob(path)):
            print(f"Not found: {path}")
            continue

        return path


def ask_yes_no(prompt: str, default: bool = False) -> bool:
    """Ask a yes/no question."""

    suffix = " [Y/n]: " if default else " [y/N]: "
    answer = input(prompt + suffix).strip().lower()

    if not answer:
        return default

    return answer in ("y", "yes")


# ============================================================
# MAIN
# ============================================================

def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )

    parser.add_argument(
        "--csv",
        help="Path to the journal dictionary CSV",
    )

    parser.add_argument(
        "--db",
        nargs="+",
        help="DuckDB file(s); shell globs are supported",
    )

    parser.add_argument(
        "--csv-file",
        help="Path to papers.csv file to enrich in place",
    )

    parser.add_argument(
        "--csv-dir",
        help="Path to folder containing papers.csv to enrich in place",
    )

    parser.add_argument(
        "--sqlite",
        help="Path to SQLite (.db / .sqlite) database file to enrich in place",
    )

    parser.add_argument(
        "--sql",
        help="Path to SQL dump file (.sql) to update with enriched records",
    )

    parser.add_argument(
        "--table",
        default="papers",
        help="Database table name (default: papers)",
    )

    parser.add_argument(
        "--issn-col",
        default="journal_issn",
        help="ISSN column in table (default: journal_issn)",
    )

    parser.add_argument(
        "--name-col",
        default="journal_name",
        help="Journal name column in table (default: journal_name)",
    )

    parser.add_argument(
        "--cite-col",
        default="cited_by_count",
        help="Citation count column in table (default: cited_by_count)",
    )

    parser.add_argument(
        "--inplace",
        action="store_true",
        help="Modify the original file(s) instead of making copies",
    )

    args = parser.parse_args()

    script_dir = Path(__file__).resolve().parent

    # Auto-resolve default dictionary CSV if not passed
    if not args.csv:
        candidate_csvs = list(script_dir.glob("Quality_journals*.csv"))
        if candidate_csvs and candidate_csvs[0].is_file():
            args.csv = str(candidate_csvs[0])
            print(f"[config] Using default journal dictionary: {args.csv}")

    # Resolve CSV file from --csv-dir or --csv-file
    csv_file = None
    if args.csv_file:
        csv_file = str(Path(args.csv_file).expanduser())
    elif args.csv_dir:
        candidate = Path(args.csv_dir).expanduser() / "papers.csv"
        if candidate.is_file():
            csv_file = str(candidate)

    has_targets = bool(args.db or csv_file or args.sqlite)
    interactive = not (args.csv and has_targets)

    # Get CSV path if interactive.
    if interactive and not args.csv:
        args.csv = ask_path(
            "Path to the journal dictionary CSV: "
        )

    # Get database paths if interactive.
    if interactive and not has_targets:
        first_db = ask_path(
            "Path to the DuckDB file (glob patterns are allowed): "
        )

        args.db = [first_db]

        while ask_yes_no("Add another DuckDB file?"):
            args.db.append(
                ask_path("Path to another DuckDB file: ")
            )

    # Ask whether to modify in place when running interactively.
    if interactive and not args.inplace:
        args.inplace = ask_yes_no(
            "Modify the DuckDB file(s) in place? "
            "(No = save an *_enriched.duckdb copy)"
        )

    if not args.csv or not Path(args.csv).expanduser().is_file():
        sys.exit(f"CSV file not found: {args.csv}")

    # Load the dictionary once.
    issn_map, name_map = load_dictionary(
        str(Path(args.csv).expanduser())
    )

    # Resolve DB files if provided
    db_files = []
    if args.db:
        db_files = sorted(
            {
                matched_file
                for pattern in args.db
                for matched_file in (glob.glob(pattern) or [pattern])
            }
        )

    enrich_targets(
        issn_map=issn_map,
        name_map=name_map,
        duckdb_paths=db_files if db_files else None,
        csv_file=csv_file,
        sqlite_path=args.sqlite,
        sql_path=args.sql,
        table=args.table,
        issn_col=args.issn_col,
        name_col=args.name_col,
        cite_col=args.cite_col,
        inplace=args.inplace,
    )


if __name__ == "__main__":
    main()
