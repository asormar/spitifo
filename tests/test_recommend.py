"""Recomendaciones de Discover: funciones puras, sin red ni storage."""
from __future__ import annotations

import copy
import json
import math
import random
from dataclasses import replace

import pytest

from backend.app import recommend
from backend.app.artistinfo import fold, library_artists
from backend.app.recommend import (
    artist_weights,
    candidates,
    saved_entries,
    user_genres,
)
from backend.app.saved import SavedBook, SavedSong, song_id


def _library(**tracks: int) -> dict:
    """`_library(a=3, b=1)` -> `{folded: {name, tracks}}`."""
    return {name: {"name": name.upper(), "tracks": count}
            for name, count in tracks.items()}


def _record(*, genres=None, similar=None, status: str = "ok") -> dict:
    return {"name": "X", "mbid": "mx", "genres": genres or [],
            "similar": similar or [], "fetched_at": 1.0, "status": status}


def _entries(*keys: str, artist: str | None = None) -> list[dict]:
    return [{"key": key, "artist": artist} for key in keys]


# ------------------------------------------------------------------ pesos
def test_artist_weights_suma_log_y_score_de_escucha():
    library = _library(a=3, b=1)
    entries = _entries("A/A - Uno.mp3", "B/B - Dos.mp3")
    tracks = {
        "A/A - Uno.mp3": {"score": 2.0},
        # Una pista que ya no esta en la biblioteca cuenta para su artista.
        "A/A - Borrada.mp3": {"score": 1.5},
        "B/B - Dos.mp3": {"score": 0.5, "plays": 4},
        # Un artista que no esta en la biblioteca no suma.
        "Z/Z - Otro.mp3": {"score": 9.0},
        "A/A - Rota.mp3": {"score": "mucho"},
    }
    weights = artist_weights(library, entries, tracks)
    assert weights["a"] == pytest.approx(math.log1p(3) + 3.5)
    assert weights["b"] == pytest.approx(math.log1p(1) + 0.5)
    assert "z" not in weights


def test_artist_weights_usa_la_etiqueta_artist_de_la_entrada():
    # La carpeta dice "Varios" pero el tag dice el artista real.
    library = {"rosalia": {"name": "Rosalía", "tracks": 1}}
    entries = [{"key": "Varios/tema.mp3", "artist": "Rosalía"}]
    weights = artist_weights(library, entries, {"Varios/tema.mp3":
                                                {"score": 4.0}})
    assert weights["rosalia"] == pytest.approx(math.log1p(1) + 4.0)


def test_artist_weights_sin_escuchas_es_solo_log():
    library = _library(a=4)
    weights = artist_weights(library, _entries("A/A - Uno.mp3"), {})
    assert weights == {"a": pytest.approx(math.log1p(4))}


def test_artist_weights_reparte_la_escucha_de_una_colaboracion():
    library = {"bizarrap": {"name": "Bizarrap", "tracks": 1},
               "milo j": {"name": "Milo j", "tracks": 1}}
    entries = [{"key": "Varios/Bizarrap & Milo j - En la ciudad.mp3",
                "artist": "Bizarrap & Milo j"}]
    weights = artist_weights(library, entries,
                             {"Varios/Bizarrap & Milo j - En la ciudad.mp3":
                              {"score": 2.0}})
    assert weights["bizarrap"] == pytest.approx(math.log1p(1) + 2.0)
    assert weights["milo j"] == pytest.approx(math.log1p(1) + 2.0)


def test_artist_weights_reparte_la_escucha_aunque_la_pista_ya_no_este():
    library = {"bizarrap": {"name": "Bizarrap", "tracks": 1},
               "milo j": {"name": "Milo j", "tracks": 1}}
    weights = artist_weights(library, [],
                             {"Bizarrap feat. Milo j - Otra.mp3":
                              {"score": 1.5}})
    assert weights["bizarrap"] == pytest.approx(math.log1p(1) + 1.5)
    assert weights["milo j"] == pytest.approx(math.log1p(1) + 1.5)


# ----------------------------------------------------------------- generos
def test_user_genres_reparte_el_peso_y_normaliza_los_shares():
    library = _library(a=1, b=1)
    records = {
        "a": _record(genres=[["rock", 3], ["pop", 1]]),
        "b": _record(genres=[["rock", 1], ["jazz", 3]]),
    }
    weights = {"a": 1.0, "b": 1.0}
    out = user_genres(library, records, weights)
    assert [item["name"] for item in out] == ["rock", "jazz", "pop"]
    assert [item["share"] for item in out] == pytest.approx(
        [0.5, 0.375, 0.125])
    assert sum(item["share"] for item in out) == pytest.approx(1.0)


def test_user_genres_pondera_por_el_peso_del_artista():
    library = _library(a=1, b=1)
    records = {"a": _record(genres=[["rock", 1]]),
               "b": _record(genres=[["jazz", 1]])}
    out = user_genres(library, records, {"a": 3.0, "b": 1.0})
    assert [item["name"] for item in out] == ["rock", "jazz"]
    assert [item["share"] for item in out] == pytest.approx([0.75, 0.25])


def test_user_genres_acota_a_ocho_y_sin_datos_devuelve_vacio():
    library = _library(a=1)
    genres = [[f"g{i}", 10 - i] for i in range(10)]
    out = user_genres(library, {"a": _record(genres=genres)}, {"a": 1.0})
    assert len(out) == 8
    assert out[0] == {"name": "g0", "share": pytest.approx(10 / 52)}
    assert user_genres(library, {}, {"a": 1.0}) == []
    assert user_genres({}, {}, {}) == []


# --------------------------------------------------------------- candidatos
def _candidate_fixture() -> tuple[dict, dict, dict]:
    library = {"a": {"name": "A", "tracks": 1},
               "b": {"name": "B", "tracks": 1}}
    records = {
        "a": _record(similar=[
            {"name": "X", "mbid": "mx", "score": 10.0},
            {"name": "Y", "mbid": "my", "score": 5.0},
            {"name": "A", "mbid": "ma", "score": 9.0},
        ]),
        "b": _record(similar=[
            {"name": "X", "mbid": "mx", "score": 4.0},
            {"name": "Z", "mbid": "mz", "score": 8.0},
        ]),
        "x": _record(genres=[["indie", 5], ["pop", 4], ["rock", 3],
                             ["ska", 1]]),
        "y": _record(genres=[["jazz", 2]]),
    }
    weights = {"a": 2.0, "b": 1.0}
    return library, records, weights


def test_candidates_suma_aportes_y_normaliza_el_score():
    library, records, weights = _candidate_fixture()
    out = candidates(library, records, weights, dismissed=set())
    # X sale primero; despues la diversidad prefiere Z (seed B) antes que Y
    # (otra vez seed A), aunque empaten en score original.
    assert [item["name"] for item in out] == ["X", "Z", "Y"]
    assert out[0]["score"] == pytest.approx(1.0)
    assert out[1]["score"] == pytest.approx(0.4)
    assert out[2]["score"] == pytest.approx(0.4)
    assert out[0]["mbid"] == "mx"


def test_candidates_excluye_la_biblioteca_y_los_descartados():
    library, records, weights = _candidate_fixture()
    out = candidates(library, records, weights, dismissed={"y"})
    assert [item["name"] for item in out] == ["X", "Z"]
    # Descartar por nombre con acentos tambien funciona.
    assert [item["name"] for item in candidates(
        library, records, weights, dismissed={"Ý"})] == ["X", "Z"]
    assert "A" not in [item["name"] for item in out]


def test_candidates_ordena_el_because_por_aporte():
    library, records, weights = _candidate_fixture()
    out = {item["name"]: item for item in candidates(
        library, records, weights, dismissed=set())}
    # X recibe 2.0 de A y 0.5 de B; Z solo de B.
    assert out["X"]["because"] == ["A", "B"]
    assert out["Y"]["because"] == ["A"]
    assert out["Z"]["because"] == ["B"]


def test_candidates_toma_hasta_tres_generos_de_su_ficha():
    library, records, weights = _candidate_fixture()
    out = {item["name"]: item for item in candidates(
        library, records, weights, dismissed=set())}
    assert out["X"]["genres"] == ["indie", "pop", "rock"]
    assert out["Y"]["genres"] == ["jazz"]
    # Z no tiene ficha: sin generos, pero sigue siendo candidato.
    assert out["Z"]["genres"] == []


def test_candidates_acota_a_veinte_y_desempata_por_nombre():
    library = {"a": {"name": "A", "tracks": 1}}
    similar = [{"name": f"Artista {i:02d}", "mbid": f"m{i}",
                "score": 1.0} for i in range(25)]
    records = {"a": _record(similar=similar)}
    out = candidates(library, records, {"a": 1.0}, dismissed=set())
    assert len(out) == 20
    assert [item["name"] for item in out] == \
        [f"Artista {i:02d}" for i in range(20)]


def test_candidates_sin_datos_devuelve_vacio():
    assert candidates({}, {}, {}, set()) == []
    assert candidates(_library(a=1), {}, {"a": 1.0}, set()) == []
    # Una lista de similares sin scores validos no inventa candidatos.
    records = {"a": _record(similar=[{"name": "X", "mbid": "mx",
                                      "score": 0}])}
    assert candidates(_library(a=1), records, {"a": 1.0}, set()) == []


def test_candidates_no_duplica_un_similar_repetido():
    library = {"a": {"name": "A", "tracks": 1}}
    records = {"a": _record(similar=[
        {"name": "X", "mbid": "mx", "score": 1.0},
        {"name": "X", "mbid": "mx", "score": 1.0},
    ])}
    out = candidates(library, records, {"a": 1.0}, set())
    assert len(out) == 1
    assert out[0]["score"] == pytest.approx(1.0)


def test_candidates_diversifica_los_seeds_que_se_solapan():
    library = {
        "linkin park": {"name": "Linkin Park", "tracks": 1},
        "korn": {"name": "Korn", "tracks": 1},
        "slipknot": {"name": "Slipknot", "tracks": 1},
        "don omar": {"name": "Don Omar", "tracks": 1},
    }
    overlapping = [{"name": f"Rock {i:02d}", "mbid": f"m{i}", "score": 1.0}
                   for i in range(1, 6)]
    records = {
        "linkin park": _record(similar=overlapping),
        "korn": _record(similar=overlapping),
        "slipknot": _record(similar=overlapping),
        "don omar": _record(similar=[
            {"name": "Reggaeton Uno", "mbid": "r1", "score": 1.0}]),
    }
    weights = {key: 1.0 for key in library}
    out = candidates(library, records, weights, dismissed=set())
    names = [item["name"] for item in out]
    # Sin diversidad, los cinco "Rock NN" (3.0) tapaban al seed distinto (1.0).
    assert names.index("Reggaeton Uno") < 4
    # El score que se devuelve es el normalizado ORIGINAL, sin la penalizacion.
    assert out[0]["score"] == pytest.approx(1.0)
    assert out[1]["score"] == pytest.approx(1.0)
    assert out[3]["score"] == pytest.approx(1 / 3)
    assert all("_seed" not in item for item in out)


# -------------------------------------------------- guardadas como semilla (PR 7)
def _saved(*songs: tuple[str, str, str | None]) -> SavedBook:
    """`(id, artista, file_key)` -> libro guardado."""
    book = SavedBook()
    for i, (sid, artist, file_key) in enumerate(songs):
        source = "youtube" if sid.startswith("yt:") else "archive"
        book.upsert(SavedSong(
            id=sid, title=f"Tema {i}", artist=artist, album=None,
            duration=180.0, artwork_url=None, source=source,
            source_id=sid.split(":", 1)[1], itunes={}, file_key=file_key,
            added_at=float(i + 1), updated_at=float(i + 1)))
    return book


_YT = song_id("youtube", "dQw4w9WgXcQ")
_IA = song_id("archive", "olivia-1969/01 Olivia.mp3")


def test_saved_entries_devuelve_las_guardadas_sin_archivo():
    book = _saved((_YT, "Beta", None), (_IA, "Gamma", None))
    entries = saved_entries(book, ["Alfa/Alfa - Uno.mp3"])
    assert [entry["key"] for entry in entries] == [_YT, _IA]
    assert [entry["artist"] for entry in entries] == ["Beta", "Gamma"]
    assert all(entry["duration_s"] == 180.0 for entry in entries)


def test_saved_entries_salta_la_guardada_con_archivo_y_los_tombstones():
    key = "Alfa/Alfa - Uno.mp3"
    book = _saved((_YT, "Alfa", key), (_IA, "Gamma", None))
    book.songs[_IA] = replace(book.songs[_IA], deleted=True)
    assert [entry["key"] for entry in saved_entries(book, [key])] == []
    # Sin la clave de archivo solo sobrevive la que no es tombstone.
    assert [entry["key"] for entry in saved_entries(book, [])] == [_YT]


def test_library_con_guardadas_cuenta_el_seed_sin_duplicar_lo_descargado():
    files = [{"key": "Alfa/Alfa - Uno.mp3", "artist": "Alfa"}]
    book = _saved(
        (_YT, "Beta", None),
        (_IA, "Gamma", None),
        (song_id("youtube", "abcdefghijk"), "Alfa", "Alfa/Alfa - Uno.mp3"),
    )
    entries = files + saved_entries(book, [e["key"] for e in files])
    library = library_artists(entries)
    assert library == {
        "alfa": {"name": "Alfa", "tracks": 1},
        "beta": {"name": "Beta", "tracks": 1},
        "gamma": {"name": "Gamma", "tracks": 1},
    }


def test_artist_weights_resuelve_el_id_con_la_entrada_guardada():
    library = {"beta": {"name": "Beta", "tracks": 1}}
    entries = saved_entries(_saved((_YT, "Beta", None)), [])
    weights = artist_weights(library, entries, {_YT: {"score": 2.0}})
    assert weights["beta"] == pytest.approx(math.log1p(1) + 2.0)


def test_candidates_excluye_un_artista_solo_guardado():
    files = [{"key": "Alfa/Alfa - Uno.mp3", "artist": "Alfa"}]
    book = _saved((_YT, "Beta", None))
    entries = files + saved_entries(book, [e["key"] for e in files])
    library = library_artists(entries)
    records = {
        "alfa": _record(similar=[{"name": "Beta", "mbid": "mb", "score": 1.0},
                                 {"name": "X", "mbid": "mx", "score": 1.0}]),
    }
    out = candidates(library, records, {"alfa": 1.0, "beta": 1.0}, set())
    assert [item["name"] for item in out] == ["X"]



# ----------------------------------------- mismo resultado, menos trabajo
def _old_diversify(items: list[dict], limit: int) -> list[dict]:
    """El algoritmo de antes, tal cual: es la referencia."""
    remaining, picked, counts = list(items), [], {}
    while remaining and len(picked) < limit:
        best = min(remaining, key=lambda i: (
            -(i["score"] * 0.6 ** counts.get(i["_seed"], 0)), i["name"]))
        remaining.remove(best)
        picked.append(best)
        counts[best["_seed"]] = counts.get(best["_seed"], 0) + 1
    return picked


def _old_candidates(library, records, weights, dismissed=(), limit=20):
    dismissed_keys = {fold(n) for n in (dismissed or ()) if isinstance(n, str)}
    best: dict = {}
    for folded in sorted(library):
        record = records.get(folded)
        if not isinstance(record, dict) or not isinstance(record.get("similar"), list):
            continue
        weight = weights.get(folded, 0.0)
        if weight <= 0:
            continue
        rows: dict = {}
        for similar in record["similar"]:
            if not isinstance(similar, dict):
                continue
            name, mbid = similar.get("name"), similar.get("mbid")
            score = similar.get("score")
            if not isinstance(name, str) or not name.strip():
                continue
            if isinstance(score, bool) or not isinstance(score, (int, float)):
                continue
            if score <= 0:
                continue
            key = fold(name)
            if not key or key in library or key in dismissed_keys:
                continue
            if key not in rows or score > rows[key][2]:
                rows[key] = (name.strip(),
                             mbid if isinstance(mbid, str) and mbid else None,
                             float(score))
        if not rows:
            continue
        peak = max(s for _, _, s in rows.values())
        for key, (name, mbid, score) in rows.items():
            hit = best.setdefault(key, {"name": name, "mbid": None,
                                        "score": 0.0, "by": {}})
            contribution = weight * score / peak
            hit["score"] += contribution
            if hit["mbid"] is None and mbid:
                hit["mbid"] = mbid
            if folded not in hit["by"] or contribution > hit["by"][folded]:
                hit["by"][folded] = contribution
    out = []
    for key, hit in best.items():
        ordered = sorted(hit["by"].items(), key=lambda i: (-i[1], i[0]))
        out.append({"name": hit["name"], "mbid": hit["mbid"], "score": hit["score"],
                    "because": [recommend._name_of(library[a]) or a
                                for a, _ in ordered[:2] if a in library],
                    "genres": [n for n, _ in recommend._genre_counts(
                        records.get(key))][:3],
                    "_seed": ordered[0][0]})
    out.sort(key=lambda i: (-i["score"], i["name"]))
    top = _old_diversify(out, limit)
    if not top:
        return []
    peak = max(i["score"] for i in top)
    for item in top:
        if peak > 0:
            item["score"] = item["score"] / peak
        item.pop("_seed", None)
    return top


def _random_inputs(rnd: random.Random):
    """Con empates, acentos, grafias repetidas, basura y descartes."""
    names = [f"Artíst {i}" for i in range(rnd.randint(1, 40))]
    names += [n.upper() for n in names[::3]] + ["  Artist 1 ", "Ａrtist 2", "", " "]
    library = {fold(n): {"name": n, "tracks": rnd.randint(1, 4)}
               for n in rnd.sample(names, rnd.randint(1, min(12, len(names)))) if fold(n)}
    records, weights = {}, {}
    for key in list(library) + [fold(n) for n in names if rnd.random() < .3]:
        similar = [{"name": rnd.choice(names + [None, 3]),
                    "mbid": rnd.choice([None, "", "m1", "m2"]),
                    "score": rnd.choice([0, -1, True, "x", 1, 2, 2, 5, 1000])}
                   for _ in range(rnd.randint(0, 15))] + [None]
        records[key] = {"similar": similar, "genres": [["rock", 2], ["pop", 0]]}
        weights[key] = rnd.choice([0.0, 0.5, 1.0, 1.0, 2.0, 3.7])
    dismissed = set(rnd.sample(names, rnd.randint(0, 3)))
    return library, records, weights, dismissed


def test_candidates_da_byte_a_byte_lo_mismo_que_antes():
    for seed in range(1500):
        rnd = random.Random(seed)
        library, records, weights, dismissed = _random_inputs(rnd)
        limit = rnd.choice([0, 1, 3, 20, 120])
        args = (library, records, weights, dismissed, limit)
        frozen = copy.deepcopy(args)
        assert json.dumps(candidates(*args)) == json.dumps(_old_candidates(*args)), seed
        assert args == frozen  # corre en un thread: no toca sus entradas


def test_diversify_con_empates_como_antes():
    for seed in range(1500):
        rnd = random.Random(seed)
        items = [{"name": rnd.choice("abcdef"), "_seed": rnd.choice("xyz"),
                  "score": rnd.choice([0.1, 0.6, 1.0, 1.0, 1 / 0.6, 5.0]), "n": n}
                 for n in range(rnd.randint(0, 30))]
        items.sort(key=lambda i: (-i["score"], i["name"]))
        limit = rnd.randint(0, 35)
        got = [i["n"] for i in recommend._diversify(items, limit)]
        assert got == [i["n"] for i in _old_diversify(items, limit)], seed


def test_candidates_pliega_cada_nombre_una_vez(monkeypatch):
    seen: list[str] = []
    monkeypatch.setattr(recommend, "fold", lambda n: seen.append(n) or fold(n))
    library = _library(a=1, b=1, c=1, d=1)
    similar = [{"name": f"Otro {i}", "score": 1} for i in range(30)]
    records = {key: _record(similar=similar) for key in library}
    candidates(library, records, dict.fromkeys(library, 1.0))
    assert len(seen) == 30
