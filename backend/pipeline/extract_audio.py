from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import sys
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import soundfile as sf
import UnityPy

from backend.pipeline.bundle_accessor import BundleAccessor


_AUDIO_INDEX_LOCK = threading.Lock()


class CriCatalogIndex:
    """Fast O(1) lookup for `.acb` primary keys and `.awb` streaming bundle IDs in `BundleAccessor`."""

    def __init__(self, accessor: BundleAccessor) -> None:
        self.acb_by_stem: dict[str, str] = {}
        self.awb_bundle_by_stem: dict[str, int] = {}

        for pk in accessor._sorted_keys:
            if "/Sound/Cri/" in pk and pk.lower().endswith(".acb"):
                stem = pk.rsplit("/", 1)[-1][:-4].lower()
                self.acb_by_stem.setdefault(stem, pk)

        for bid, rec in accessor.bundles.items():
            rel = rec.remote_relative_path
            if ".awb" in rel.lower():
                m = re.search(r"([^/\\]+)\.awb", rel, flags=re.IGNORECASE)
                if m:
                    self.awb_bundle_by_stem.setdefault(m.group(1).lower(), bid)


_CRI_INDEX_CACHE: dict[int, CriCatalogIndex] = {}


def get_cri_index(accessor: BundleAccessor) -> CriCatalogIndex:
    key = id(accessor)
    idx = _CRI_INDEX_CACHE.get(key)
    if idx is None:
        idx = CriCatalogIndex(accessor)
        _CRI_INDEX_CACHE[key] = idx
    return idx


def _extract_cri_binary_from_bundle_bytes(bundle_bytes: bytes, stem: str) -> list[tuple[str, bytes]]:
    """Extract raw `@UTF` (.acb) and/or `AFS2` (.awb) binary payloads from a Unity bundle or raw CRI stream."""
    if bundle_bytes.startswith(b"@UTF"):
        return [(f"{stem}.acb", bundle_bytes)]
    if bundle_bytes.startswith(b"AFS2"):
        return [(f"{stem}.awb", bundle_bytes)]

    for sig, ext in ((b"@UTF", ".acb"), (b"AFS2", ".awb")):
        pos = bundle_bytes.find(sig)
        if 0 <= pos < 256:
            return [(f"{stem}{ext}", bundle_bytes[pos:])]

    env = UnityPy.load(bundle_bytes)
    out: list[tuple[str, bytes]] = []
    for obj in env.objects:
        if obj.type.name not in ("MonoBehaviour", "TextAsset"):
            continue
        raw = bytes(obj.get_raw_data())
        utf_pos = raw.find(b"@UTF")
        afs_pos = raw.find(b"AFS2")
        if utf_pos >= 0 and (afs_pos < 0 or utf_pos < afs_pos):
            out.append((f"{stem}.acb", raw[utf_pos:]))
        elif afs_pos >= 0:
            out.append((f"{stem}.awb", raw[afs_pos:]))
    return out


def _transcode_wav_to_ogg(wav_path: Path, ogg_path: Path) -> None:
    ogg_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_ogg = ogg_path.with_name(f"{ogg_path.name}.tmp")
    with sf.SoundFile(str(wav_path), mode="r") as src:
        with sf.SoundFile(
            str(tmp_ogg),
            mode="w",
            samplerate=src.samplerate,
            channels=src.channels,
            format="OGG",
            subtype="VORBIS",
        ) as dst:
            for block in src.blocks(blocksize=65536, dtype="float32"):
                dst.write(block)
    tmp_ogg.replace(ogg_path)


def _vgmstream_subprocess_kwargs(vgmstream: Path) -> dict[str, Any]:
    """Build cross-platform subprocess kwargs for `vgmstream-cli` (no-window on Win, shared lib path + +x on Unix)."""
    kwargs: dict[str, Any] = {}
    if sys.platform == "win32":
        if hasattr(subprocess, "CREATE_NO_WINDOW"):
            kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
        return kwargs

    # macOS / Linux: defensively ensure executable bit and expose sibling `.dylib` / `.so*` libraries
    try:
        mode = vgmstream.stat().st_mode
        if not (mode & stat.S_IXUSR):
            vgmstream.chmod(mode | 0o755)
    except OSError:
        pass

    env = os.environ.copy()
    lib_dir = str(vgmstream.parent.resolve())
    lib_var = "DYLD_LIBRARY_PATH" if sys.platform == "darwin" else "LD_LIBRARY_PATH"
    existing = env.get(lib_var, "")
    env[lib_var] = f"{lib_dir}:{existing}" if existing else lib_dir
    kwargs["env"] = env
    return kwargs


def _query_vgmstream_json_info(vgmstream: Path, media_path: Path) -> dict[str, Any]:
    proc = subprocess.run(
        [str(vgmstream), "-i", "-I", str(media_path)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
        **_vgmstream_subprocess_kwargs(vgmstream),
    )
    # Clean any accidental sidecar .wav if old vgmstream wrote one
    sidecar = media_path.with_name(media_path.name + ".wav")
    if sidecar.is_file():
        sidecar.unlink(missing_ok=True)
    if proc.returncode != 0:
        return {}
    try:
        return json.loads(proc.stdout)
    except Exception:
        return {}


def _batch_decode_subsongs_to_ogg(
    vgmstream: Path,
    input_cri_path: Path,
    work_dir: Path,
    dest_dir: Path,
    url_prefix: str,
    fallback_stem: str,
) -> dict[str, str]:
    """
    Decode all subsongs in a single `vgmstream-cli -i -S 0 -o "?04s_?n.wav"` invocation,
    then transcode WAV -> OGG in parallel via `soundfile`.
    Returns `{cue_name_exact_and_lower: url}`.
    """
    wav_dir = work_dir / "w"
    wav_dir.mkdir(parents=True, exist_ok=True)
    pattern = str(wav_dir / "?04s_?n.wav")

    vgm_kwargs = _vgmstream_subprocess_kwargs(vgmstream)
    proc = subprocess.run(
        [str(vgmstream), "-i", "-S", "0", "-o", pattern, str(input_cri_path)],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
        **vgm_kwargs,
    )
    wav_files = sorted(wav_dir.glob("*.wav"))
    if not wav_files and proc.returncode != 0:
        # Fallback single-stream decode without -S 0
        single_wav = wav_dir / f"0001_{fallback_stem}.wav"
        subprocess.run(
            [str(vgmstream), "-i", "-o", str(single_wav), str(input_cri_path)],
            capture_output=True,
            timeout=60,
            **vgm_kwargs,
        )
        if single_wav.is_file():
            wav_files = [single_wav]

    if not wav_files:
        return {}

    dest_dir.mkdir(parents=True, exist_ok=True)
    tasks: list[tuple[str, Path, Path]] = []
    for wf in wav_files:
        # Filename from `?04s_?n.wav`: e.g. `0001_vc_10010100001_001.wav` or `0001_.wav`
        m = re.match(r"^(\d{4})_(.*)$", wf.stem)
        if m:
            sub_idx, stream_name = m.group(1), m.group(2).strip()
        else:
            sub_idx, stream_name = "0001", wf.stem
        # Sometimes `?n` carries `bank;cue_name` in CRI ACB! Split on `;` if present
        if ";" in stream_name:
            stream_name = stream_name.split(";")[-1].strip()
        cue_clean = re.sub(r"[^A-Za-z0-9._-]+", "_", stream_name).strip("._-")
        if not cue_clean:
            cue_clean = fallback_stem if len(wav_files) == 1 else f"{fallback_stem}_{int(sub_idx)}"
        ogg_path = dest_dir / f"{cue_clean}.ogg"
        tasks.append((cue_clean, wf, ogg_path))

    max_workers = min(6, len(tasks))
    if max_workers <= 1:
        for _, wf, op in tasks:
            _transcode_wav_to_ogg(wf, op)
    else:
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futs = [pool.submit(_transcode_wav_to_ogg, wf, op) for _, wf, op in tasks]
            for f in futs:
                f.result()

    cues: dict[str, str] = {}
    for cue_clean, _, op in tasks:
        url = f"{url_prefix}/{op.name}"
        cues[cue_clean] = url
        cues[cue_clean.lower()] = url
    if len(tasks) == 1:
        only_url = f"{url_prefix}/{tasks[0][2].name}"
        cues.setdefault(fallback_stem, only_url)
        cues.setdefault(fallback_stem.lower(), only_url)
    return cues


def extract_voice_bank(
    accessor: BundleAccessor,
    shared_dir: Path,
    tmp_root: Path,
    vgmstream: Path | None,
    bank_id: str,
    *,
    force: bool = False,
) -> dict[str, str]:
    """Decode a per-script CRI voice bank (`hmn_...`, `hmr_...`, `mas_...`, `evs_...`, `men_...`) to OGG."""
    if vgmstream is None:
        return {}
    stem = bank_id.strip().lower()
    dest_dir = shared_dir / "voices" / stem
    cues_json = dest_dir / "cues.json"
    if not force and cues_json.is_file():
        try:
            return json.loads(cues_json.read_text(encoding="utf-8"))
        except Exception:
            pass

    cri_idx = get_cri_index(accessor)
    acb_pk = cri_idx.acb_by_stem.get(stem)
    awb_bid = cri_idx.awb_bundle_by_stem.get(stem)
    if acb_pk is None and awb_bid is None:
        return {}

    work_dir = tmp_root / f"v_{uuid.uuid4().hex[:8]}"
    work_dir.mkdir(parents=True, exist_ok=True)
    try:
        written_files: dict[str, Path] = {}
        if acb_pk is not None:
            raw_b = accessor.get_bundle_bytes_by_key(acb_pk)
            if raw_b:
                for fname, payload in _extract_cri_binary_from_bundle_bytes(raw_b, stem):
                    p = work_dir / fname
                    p.write_bytes(payload)
                    written_files[p.suffix.lower()] = p
        if awb_bid is not None and ".awb" not in written_files:
            raw_awb = accessor.get_bundle_bytes_by_id(awb_bid)
            for fname, payload in _extract_cri_binary_from_bundle_bytes(raw_awb, stem):
                p = work_dir / fname
                p.write_bytes(payload)
                written_files[p.suffix.lower()] = p

        entry_cri = written_files.get(".acb") or written_files.get(".awb")
        if entry_cri is None:
            return {}

        cues = _batch_decode_subsongs_to_ogg(
            vgmstream=vgmstream,
            input_cri_path=entry_cri,
            work_dir=work_dir,
            dest_dir=dest_dir,
            url_prefix=f"/data/shared/voices/{stem}",
            fallback_stem=stem,
        )
        dest_dir.mkdir(parents=True, exist_ok=True)
        cues_json.write_text(json.dumps(cues, ensure_ascii=False, indent=2), encoding="utf-8")
        return cues
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def extract_bgm_cue(
    accessor: BundleAccessor,
    shared_dir: Path,
    tmp_root: Path,
    vgmstream: Path | None,
    bgm_id: str,
    *,
    force: bool = False,
) -> dict[str, Any] | None:
    """Decode a CRI BGM stream (`bgm0031`, etc.) to OGG and persist exact `loopStartSample`/`loopEndSample`."""
    if vgmstream is None:
        return None
    stem = bgm_id.strip().lower()
    if not stem:
        return None

    bgm_dir = shared_dir / "bgm"
    bgm_dir.mkdir(parents=True, exist_ok=True)
    loops_path = bgm_dir / "loops.json"
    ogg_path = bgm_dir / f"{stem}.ogg"
    url = f"/data/shared/bgm/{stem}.ogg"

    with _AUDIO_INDEX_LOCK:
        loops_map: dict[str, Any] = {}
        if loops_path.is_file():
            try:
                loops_map = json.loads(loops_path.read_text(encoding="utf-8"))
            except Exception:
                loops_map = {}
        if not force and ogg_path.is_file() and stem in loops_map:
            return loops_map[stem]

    cri_idx = get_cri_index(accessor)
    awb_bid = cri_idx.awb_bundle_by_stem.get(stem)
    acb_pk = cri_idx.acb_by_stem.get(stem)
    if awb_bid is None and acb_pk is None:
        return None

    work_dir = tmp_root / f"b_{uuid.uuid4().hex[:8]}"
    work_dir.mkdir(parents=True, exist_ok=True)
    try:
        written: dict[str, Path] = {}
        if awb_bid is not None:
            raw_awb = accessor.get_bundle_bytes_by_id(awb_bid)
            for fname, payload in _extract_cri_binary_from_bundle_bytes(raw_awb, stem):
                p = work_dir / fname
                p.write_bytes(payload)
                written[p.suffix.lower()] = p
        if acb_pk is not None and ".awb" not in written:
            raw_acb = accessor.get_bundle_bytes_by_key(acb_pk)
            if raw_acb:
                for fname, payload in _extract_cri_binary_from_bundle_bytes(raw_acb, stem):
                    p = work_dir / fname
                    p.write_bytes(payload)
                    written[p.suffix.lower()] = p

        entry_cri = written.get(".awb") or written.get(".acb")
        if entry_cri is None:
            return None

        info = _query_vgmstream_json_info(vgmstream, entry_cri)
        sr = int(info.get("sampleRate") or 48000)
        looping = info.get("looping") if isinstance(info.get("looping"), dict) else {}
        ls = looping.get("start")
        le = looping.get("end")

        wav_out = work_dir / f"{stem}.wav"
        proc = subprocess.run(
            [str(vgmstream), "-i", "-o", str(wav_out), str(entry_cri)],
            capture_output=True,
            timeout=90,
            **_vgmstream_subprocess_kwargs(vgmstream),
        )
        if proc.returncode != 0 or not wav_out.is_file():
            return None
        _transcode_wav_to_ogg(wav_out, ogg_path)

        meta: dict[str, Any] = {"url": url, "sampleRate": sr}
        if isinstance(ls, int) and isinstance(le, int) and le > ls >= 0:
            meta["loopStartSample"] = ls
            meta["loopEndSample"] = le
            meta["loopStartSec"] = round(ls / sr, 6)
            meta["loopEndSec"] = round(le / sr, 6)

        with _AUDIO_INDEX_LOCK:
            cur_loops: dict[str, Any] = {}
            if loops_path.is_file():
                try:
                    cur_loops = json.loads(loops_path.read_text(encoding="utf-8"))
                except Exception:
                    cur_loops = {}
            cur_loops[stem] = meta
            tmp_lp = loops_path.with_suffix(".json.tmp")
            tmp_lp.write_text(json.dumps(cur_loops, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp_lp.replace(loops_path)

        return meta
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def extract_se_cue(
    accessor: BundleAccessor,
    shared_dir: Path,
    tmp_root: Path,
    vgmstream: Path | None,
    se_cue: str,
    *,
    force: bool = False,
) -> dict[str, str]:
    """Decode an SE cue or SE `.acb` bank into `shared/se/` and update `shared/se/index.json`."""
    if vgmstream is None:
        return {}
    clean = se_cue.strip()
    low = clean.lower()
    if not low:
        return {}

    se_dir = shared_dir / "se"
    se_dir.mkdir(parents=True, exist_ok=True)
    idx_path = se_dir / "index.json"

    with _AUDIO_INDEX_LOCK:
        se_map: dict[str, str] = {}
        if idx_path.is_file():
            try:
                se_map = json.loads(idx_path.read_text(encoding="utf-8"))
            except Exception:
                se_map = {}
        if not force and low in se_map:
            url = se_map[low]
            return {clean: url, low: url}

    cri_idx = get_cri_index(accessor)
    candidate_stems = [low]
    if "_" in low:
        candidate_stems.append(low.split("_", 1)[0])
    m_se = re.match(r"^(se\d+)", low)
    if m_se and m_se.group(1) not in candidate_stems:
        candidate_stems.append(m_se.group(1))

    bank_stem = next((s for s in candidate_stems if s in cri_idx.acb_by_stem or s in cri_idx.awb_bundle_by_stem), None)
    if bank_stem is None:
        return {}

    acb_pk = cri_idx.acb_by_stem.get(bank_stem)
    awb_bid = cri_idx.awb_bundle_by_stem.get(bank_stem)
    work_dir = tmp_root / f"s_{uuid.uuid4().hex[:8]}"
    work_dir.mkdir(parents=True, exist_ok=True)
    try:
        written: dict[str, Path] = {}
        if acb_pk is not None:
            raw_b = accessor.get_bundle_bytes_by_key(acb_pk)
            if raw_b:
                for fname, payload in _extract_cri_binary_from_bundle_bytes(raw_b, bank_stem):
                    p = work_dir / fname
                    p.write_bytes(payload)
                    written[p.suffix.lower()] = p
        if awb_bid is not None and ".awb" not in written:
            raw_awb = accessor.get_bundle_bytes_by_id(awb_bid)
            for fname, payload in _extract_cri_binary_from_bundle_bytes(raw_awb, bank_stem):
                p = work_dir / fname
                p.write_bytes(payload)
                written[p.suffix.lower()] = p

        entry_cri = written.get(".acb") or written.get(".awb")
        if entry_cri is None:
            return {}

        cues = _batch_decode_subsongs_to_ogg(
            vgmstream=vgmstream,
            input_cri_path=entry_cri,
            work_dir=work_dir,
            dest_dir=se_dir,
            url_prefix="/data/shared/se",
            fallback_stem=bank_stem,
        )
        if not cues:
            return {}

        with _AUDIO_INDEX_LOCK:
            cur_se: dict[str, str] = {}
            if idx_path.is_file():
                try:
                    cur_se = json.loads(idx_path.read_text(encoding="utf-8"))
                except Exception:
                    cur_se = {}
            cur_se.update(cues)
            tmp_ip = idx_path.with_suffix(".json.tmp")
            tmp_ip.write_text(json.dumps(cur_se, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp_ip.replace(idx_path)

        hit_url = cues.get(clean) or cues.get(low) or cues.get(bank_stem)
        if hit_url:
            return {clean: hit_url, low: hit_url, **cues}
        return cues
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def extract_episode_audio(
    accessor: BundleAccessor,
    shared_dir: Path,
    tmp_root: Path,
    vgmstream: Path | None,
    *,
    voice_banks: list[str] | None = None,
    bgm_cues: list[str] | None = None,
    se_cues: list[str] | None = None,
    force: bool = False,
) -> dict[str, Any]:
    voices_out: dict[str, str] = {}
    bgm_out: dict[str, Any] = {}
    se_out: dict[str, str] = {}

    for vb in voice_banks or []:
        cues = extract_voice_bank(accessor, shared_dir, tmp_root, vgmstream, vb, force=force)
        voices_out.update(cues)

    for bgm in bgm_cues or []:
        meta = extract_bgm_cue(accessor, shared_dir, tmp_root, vgmstream, bgm, force=force)
        if meta is not None:
            bgm_out[bgm] = meta
            bgm_out[bgm.lower()] = meta

    for se in se_cues or []:
        cues = extract_se_cue(accessor, shared_dir, tmp_root, vgmstream, se, force=force)
        if se in cues:
            se_out[se] = cues[se]
        elif se.lower() in cues:
            se_out[se] = cues[se.lower()]
        se_out.update(cues)

    return {"voices": voices_out, "bgm": bgm_out, "se": se_out}
