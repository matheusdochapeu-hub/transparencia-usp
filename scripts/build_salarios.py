#!/usr/bin/env python3
"""
Gera docs/data/salarios.json (100% anonimizado, sem nomes ou dados pessoais)
a partir do extrato nominal do Portal da Transparência da USP (data/USP.txt),
cruzado com:
  - docs/data/scopes.json (mapeamento oficial Unidade -> Campus)
  - docs/data/sexo.json, raca-cor.json, faixa-etaria.json (demografia oficial)
  - docs/data/tecnicos.json (Anuário Estatístico: Raça/Cor x Carreira TA)
  - data/scope/*.json (demografia oficial por campus e unidade)
  - API pública do Censo de Nomes do IBGE (estimativa estatística de sexo,
    validada contra sexo.json)

Uso:
  python scripts/build_salarios.py
"""

from __future__ import annotations

import csv
import json
import os
import statistics
import time
import unicodedata
import urllib.parse
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
USP_TXT = os.path.join(ROOT, "data", "USP.txt")
DOCS_DATA = os.path.join(ROOT, "docs", "data")
SCOPE_DIR = os.path.join(ROOT, "data", "scope")
IBGE_CACHE = os.path.join(ROOT, "data", ".ibge_names_cache.json")
SCRATCH_IBGE = r"C:\Users\matheus.ribeiro\.gemini\antigravity\brain\05058ae3-4ead-40bd-97a9-c71b40973f61\scratch\ibge_names_cache.json"
OUT_JSON = os.path.join(DOCS_DATA, "salarios.json")

CARREIRAS = [
    "Prof Titular",
    "Prof Doutor / Associado",
    "Outros Docentes",
    "TA Superior",
    "TA Técnico",
    "TA Básico",
    "TA Outra / Ex-FAENQUIL",
]

JORNADAS = [
    "RDIDP",
    "RTC",
    "RTP / 12h",
    "40 Horas",
    "36 Horas",
    "30 Horas",
    "24 Horas",
    "Completa / Outra",
]

SEXOS = ["Masculino", "Feminino", "Indefinido"]
VINCULOS = ["Docente", "Servidor TA"]
POPS = ["Ativo", "Aposentado"]


def norm_first_name(full_name: str) -> str:
    if not full_name:
        return ""
    fn = full_name.strip().split()[0]
    fn = "".join(c for c in unicodedata.normalize("NFKD", fn) if not unicodedata.combining(c))
    return "".join(c for c in fn if c.isalpha()).upper()


def br_float(s: str) -> float:
    s = (s or "").strip().replace(".", "").replace(",", ".")
    return float(s) if s else 0.0


def fetch_ibge_batch(names: list[str]) -> dict[str, dict[str, int]]:
    out = {n: {"M": 0, "F": 0} for n in names}
    joined = "|".join(urllib.parse.quote(n) for n in names)
    for sex in ("M", "F"):
        url = f"https://servicodados.ibge.gov.br/api/v2/censos/nomes/{joined}?sexo={sex}"
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        for attempt in range(3):
            try:
                with urllib.request.urlopen(req, timeout=20) as resp:
                    data = json.loads(resp.read().decode("utf-8"))
                for item in data:
                    nm = item.get("nome", "").upper()
                    freq = sum(int(x.get("frequencia", 0)) for x in item.get("res", []))
                    if nm in out:
                        out[nm][sex] = freq
                break
            except Exception:
                time.sleep(0.8 * (attempt + 1))
    return out


def load_ibge_map(unique_names: list[str]) -> dict[str, dict[str, int]]:
    cache = {}
    for path in (IBGE_CACHE, SCRATCH_IBGE):
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                cache.update(json.load(f))
    missing = [n for n in unique_names if n and n not in cache]
    if missing:
        print(f"Consultando {len(missing)} nomes na API IBGE...", flush=True)
        batches = [missing[i:i + 35] for i in range(0, len(missing), 35)]
        with ThreadPoolExecutor(max_workers=8) as ex:
            for fut in as_completed([ex.submit(fetch_ibge_batch, b) for b in batches]):
                cache.update(fut.result())
    os.makedirs(os.path.dirname(IBGE_CACHE), exist_ok=True)
    with open(IBGE_CACHE, "w", encoding="utf-8") as f:
        json.dump(cache, f, ensure_ascii=False)
    return cache


def infer_sexo_idx(fn: str, ibge: dict[str, dict[str, int]]) -> int:
    info = ibge.get(fn)
    if info:
        m, f = info.get("M", 0), info.get("F", 0)
        tot = m + f
        if tot >= 20:
            pm = m / tot
            if pm >= 0.80:
                return 0
            if pm <= 0.20:
                return 1
    return 2


def map_carreira(vinc: int, classe: str) -> int:
    c = (classe or "").strip()
    if vinc == 0:  # Docente
        if c == "Prof Titular":
            return 0
        if c in ("Prof Doutor", "Prof Associado"):
            return 1
        return 2
    if c.startswith("Superior"):
        return 3
    if c.startswith("Técnico") or c.startswith("Tecnico"):
        return 4
    if c.startswith("Básico") or c.startswith("Basico"):
        return 5
    return 6


def map_jornada(j: str) -> int:
    j = (j or "").strip()
    if j == "RDIDP":
        return 0
    if j == "RTC":
        return 1
    if j in ("RTP", "12 horas", "12 Horas"):
        return 2
    if j == "40 Horas":
        return 3
    if j == "36 Horas":
        return 4
    if j == "30 Horas":
        return 5
    if j == "24 Horas":
        return 6
    return 7


def load_latest_portal_cat(slug: str):
    d = json.load(open(os.path.join(DOCS_DATA, f"{slug}.json"), encoding="utf-8"))
    last_idx = len(d["refs"]) - 1
    labels = d["labels"]
    out = {}
    for row in d["rows"]:
        if row[0] == last_idx:
            out[labels[row[1]]] = {
                "doc": row[2],
                "tec": row[3],
                "docApos": row[4],
                "tecApos": row[5],
            }
    return d["refs"][-1], out


def main():
    if not os.path.exists(USP_TXT):
        raise SystemExit(f"Arquivo não encontrado: {USP_TXT}")

    scopes = json.load(open(os.path.join(DOCS_DATA, "scopes.json"), encoding="utf-8"))["scopes"]
    campuses_list = sorted({s["name"] for s in scopes if s["type"] == "campus"})
    campus_key_by_name = {s["name"]: s["key"] for s in scopes if s["type"] == "campus"}
    campus_idx = {c: i for i, c in enumerate(campuses_list)}

    unit_meta_map = {
        s["unidade"]: {"sigla": s["unidade"], "name": s["name"], "campus": s["campus"], "key": s["key"]}
        for s in scopes
        if s["type"] == "unit"
    }

    with open(USP_TXT, encoding="cp1252") as f:
        reader = csv.reader(f, delimiter=";")
        next(reader)
        raw_rows = [r for r in reader if len(r) >= 15]

    unique_fns = sorted({norm_first_name(r[0]) for r in raw_rows if r[0].strip()})
    ibge = load_ibge_map(unique_fns)

    # Units ordered alphabetically
    all_units = sorted({r[1].strip() for r in raw_rows if r[1].strip()})
    unit_idx_map = {u: i for i, u in enumerate(all_units)}
    units_out = []
    for u in all_units:
        info = unit_meta_map.get(u, {"sigla": u, "name": u, "campus": "São Paulo", "key": f"unit-{u}"})
        units_out.append({
            "sigla": u,
            "name": info["name"],
            "campus": campus_idx.get(info["campus"], 0),
            "key": info["key"],
        })

    compact_rows = []
    excluded_zero = 0
    excluded_other = 0
    latest_date = ""
    ev_pos = 0

    for r in raw_rows:
        cat = r[4].strip()
        if cat == "Docente":
            pop, vinc = 0, 0
        elif cat in ("Celetista", "Func Aut"):
            pop, vinc = 0, 1
        elif cat == "Doc Apos":
            pop, vinc = 1, 0
        elif cat in ("Func Apos", "Compl Apos"):
            pop, vinc = 1, 1
        else:
            excluded_other += 1
            continue

        sal = br_float(r[13])
        if sal <= 0:
            excluded_zero += 1
            continue
        ev = br_float(r[12])
        liq = br_float(r[14])
        if ev > 0:
            ev_pos += 1

        dt = r[5].strip()
        if len(dt) == 10 and dt[2] == "/" and dt[5] == "/":
            dd, mm, yy = dt.split("/")
            iso = f"{yy}-{mm}-{dd}"
            if iso > latest_date:
                latest_date = iso

        unid = r[1].strip()
        u_i = unit_idx_map[unid]
        c_i = units_out[u_i]["campus"]
        car_i = map_carreira(vinc, r[6].strip())
        j_i = map_jornada(r[3].strip())
        tempo = int(r[11].strip()) if r[11].strip().isdigit() else 0
        sexo_i = infer_sexo_idx(norm_first_name(r[0]), ibge)
        func_est = 1 if r[9].strip() else 0

        # [pop, vinc, campusIdx, unitIdx, carreiraIdx, jornIdx, tempo, sexoIdx, salInt, liqInt, funcEst]
        compact_rows.append([
            pop, vinc, c_i, u_i, car_i, j_i, tempo, sexo_i,
            round(sal), round(liq), func_est,
        ])

    # Official demographic cross-tabs (for Sexo validation, Raça/Cor 4-career, Idade, Ecological units)
    demo_ref, off_sexo = load_latest_portal_cat("sexo")
    _, off_raca = load_latest_portal_cat("raca-cor")
    _, off_idade = load_latest_portal_cat("faixa-etaria")

    tj = json.load(open(os.path.join(DOCS_DATA, "tecnicos.json"), encoding="utf-8"))
    # Aggregate raceCareer (2025) globally and per campus
    unit_to_campus_name = {u["sigla"]: campuses_list[u["campus"]] for u in units_out}
    rc_global = defaultdict(lambda: defaultdict(int))
    rc_campus = defaultdict(lambda: defaultdict(lambda: defaultdict(int)))
    for unid, yrs in tj.get("raceCareer", {}).items():
        if "2025" not in yrs:
            continue
        cname = unit_to_campus_name.get(unid)
        for car, races in yrs["2025"].items():
            for rk, val in races.items():
                rc_global[rk][car] += val
                if cname:
                    rc_campus[cname][rk][car] += val

    # Per-campus official raca (docentes) & faixa-etaria from data/scope/campus-*.json
    campus_raca_doc = defaultdict(lambda: defaultdict(int))
    campus_idade = {}
    for cname in campuses_list:
        ckey = campus_key_by_name.get(cname)
        spath = os.path.join(SCOPE_DIR, f"{ckey}.json") if ckey else ""
        if not spath or not os.path.exists(spath):
            continue
        sd = json.load(open(spath, encoding="utf-8"))
        latest = sd["refs"][sorted(sd["refs"].keys())[-1]]
        for row in latest.get("raca-cor", []):
            lbl = row[0]
            if lbl in ("Preta", "Preta / negra"):
                lbl = "Preta / negra"
            elif "informad" in lbl.lower():
                lbl = "Prefiro não informar"
            elif "ind" in lbl.lower():
                lbl = "Indígena"
            campus_raca_doc[cname][lbl] += row[1]
        age_map = {}
        for row in latest.get("faixa-etaria", []):
            age_map[row[0]] = [row[1], row[2], row[3], row[4]]
        campus_idade[cname] = age_map

    rmap = [
        ("amar", "Amarela"),
        ("bran", "Branca"),
        ("indig", "Indígena"),
        ("pard", "Parda"),
        ("pret", "Preta / negra"),
        ("ni", "Prefiro não informar"),
    ]

    def build_raca_table(doc_dict, ta_dict):
        rows = []
        for rk, lbl in rmap:
            doc = doc_dict.get(lbl, 0)
            sup = ta_dict[rk]["sup"]
            tec = ta_dict[rk]["tec"]
            bas = ta_dict[rk]["bas"]
            out = ta_dict[rk]["out"]
            if doc + sup + tec + bas + out == 0:
                continue
            rows.append({
                "label": lbl,
                "doc": doc,
                "sup": sup,
                "tec": tec,
                "bas": bas,
                "out": out,
            })
        return rows

    raca_global_doc = {lbl: cnts["doc"] for lbl, cnts in off_raca.items()}
    raca_career_by_scope = {
        "usp": build_raca_table(raca_global_doc, rc_global),
    }
    for cname in campuses_list:
        raca_career_by_scope[cname] = build_raca_table(campus_raca_doc[cname], rc_campus[cname])

    idade_by_scope = {
        "usp": {lbl: [c["doc"], c["tec"], c["docApos"], c["tecApos"]] for lbl, c in off_idade.items()},
    }
    for cname, amap in campus_idade.items():
        idade_by_scope[cname] = amap

    # Per-unit ecological demographics (for scatterplots)
    unit_demo = {}
    for u in units_out:
        spath = os.path.join(SCOPE_DIR, f"unit-{u['sigla']}.json")
        if not os.path.exists(spath):
            continue
        sd = json.load(open(spath, encoding="utf-8"))
        refs = sorted(sd.get("refs", {}).keys())
        if not refs:
            continue
        latest = sd["refs"][refs[-1]]
        age_rows = latest.get("faixa-etaria", [])
        tot_a = sum(r[1] + r[2] for r in age_rows)
        a51 = sum(r[1] + r[2] for r in age_rows if any(k in r[0] for k in ("51", "61", "71", "81")))
        race_rows = latest.get("raca-cor", [])
        tot_r = sum(r[1] + r[2] for r in race_rows)
        pp_all = sum(r[1] + r[2] for r in race_rows if "Parda" in r[0] or "Preta" in r[0])
        tot_r_ta = sum(r[2] for r in race_rows)
        pp_ta = sum(r[2] for r in race_rows if "Parda" in r[0] or "Preta" in r[0])
        unit_demo[u["sigla"]] = {
            "pct51": round(a51 / tot_a * 100, 1) if tot_a else None,
            "pctPP": round(pp_all / tot_r * 100, 1) if tot_r else None,
            "pctPPTA": round(pp_ta / tot_r_ta * 100, 1) if tot_r_ta else None,
        }

    # Reference month label from latest_date (e.g. 2026-11 -> Nov/2026)
    meses = ["Jan", "Fev", "Mar", "Abr", "Mai", "Jun", "Jul", "Ago", "Set", "Out", "Nov", "Dez"]
    ref_label = "Nov/2026"
    if len(latest_date) >= 7:
        yy, mm = latest_date[:4], int(latest_date[5:7])
        ref_label = f"{meses[mm - 1]}/{yy}"

    payload = {
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "ref": latest_date[:7] if latest_date else "2026-11",
        "refLabel": ref_label,
        "demoRef": demo_ref,
        "meta": {
            "totalRaw": len(raw_rows),
            "analyzed": len(compact_rows),
            "excludedZero": excluded_zero,
            "excludedOther": excluded_other,
            "pctEventuaisPos": round(ev_pos / len(compact_rows) * 100, 1) if compact_rows else 0,
        },
        "dict": {
            "pops": POPS,
            "vinculos": VINCULOS,
            "campuses": [{"name": c, "key": campus_key_by_name.get(c, "")} for c in campuses_list],
            "units": units_out,
            "carreiras": CARREIRAS,
            "jornadas": JORNADAS,
            "sexos": SEXOS,
        },
        "officialSexo": off_sexo,
        "racaCareer": raca_career_by_scope,
        "idade": idade_by_scope,
        "unitDemo": unit_demo,
        "rows": compact_rows,
    }

    tmp = OUT_JSON + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
    os.replace(tmp, OUT_JSON)

    sz = os.path.getsize(OUT_JSON)
    print(f"salarios.json gerado: {len(compact_rows)} registros anonimizados, {sz/1024:.1f} KB ({ref_label})")


if __name__ == "__main__":
    main()
