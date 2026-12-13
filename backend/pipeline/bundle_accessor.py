from __future__ import annotations

import bisect
import json
import os
import shutil
import struct
import threading
import urllib.parse
from collections import deque
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from pathlib import Path
from typing import Any, Callable, Iterable

import lz4.block

from backend.config import ConfigManager, get_config
from backend.pipeline.source_provider import BundleRecord, MultiSourceProvider


DEFAULT_WINDOWS_R18_CDN_BASE = "https://api.abyss-prod-r18.dotabyss.dmmgames.com/resources/windows/r18/aas/{version}/aa/"


def list_unityfs_internal_names(bundle_bytes: bytes) -> list[str]:
    """
    Parse ONLY the UnityFS header & block/directory table (microseconds, zero SerializedFile parsing)
    to return internal archive node names such as ['CAB-0123456789abcdef...', 'CAB-...resS'].
    """
    if len(bundle_bytes) < 32 or not bundle_bytes.startswith(b"UnityFS\x00"):
        return []
    pos = 0

    def read_cstr() -> str:
        nonlocal pos
        end = bundle_bytes.index(b"\x00", pos)
        s = bundle_bytes[pos:end].decode("utf-8", errors="replace")
        pos = end + 1
        return s

    try:
        read_cstr()  # "UnityFS"
        ver = struct.unpack_from(">I", bundle_bytes, pos)[0]
        pos += 4
        read_cstr()  # unityVersion
        read_cstr()  # generatorVersion
        total_sz, comp_sz, uncomp_sz, flags = struct.unpack_from(">QIII", bundle_bytes, pos)
        pos += 20
        if flags & 0x80:  # blocks info at end
            blk_start = len(bundle_bytes) - comp_sz
        else:
            if ver >= 7:
                pos = (pos + 15) & ~15
            blk_start = pos
        c_blk = bundle_bytes[blk_start : blk_start + comp_sz]
        comp_type = flags & 0x3F
        if comp_type in (2, 3):
            binfo = lz4.block.decompress(c_blk, uncompressed_size=uncomp_sz)
        elif comp_type == 0:
            binfo = c_blk
        else:
            return []

        ip = 16  # skip 16-byte uncompressed data hash
        block_cnt = struct.unpack_from(">I", binfo, ip)[0]
        ip += 4 + block_cnt * 10
        node_cnt = struct.unpack_from(">I", binfo, ip)[0]
        ip += 4
        names: list[str] = []
        for _ in range(node_cnt):
            ip += 20  # offset(8) + size(8) + flags(4)
            end = binfo.index(b"\x00", ip)
            names.append(binfo[ip:end].decode("utf-8", errors="replace"))
            ip = end + 1
        return names
    except Exception:
        return []


class _BinaryCatalogParser:
    """Native Python parser for Unity Addressables Binary Catalog v2 (magic 233015618)."""

    UNICODE_FLAG = 0x80000000
    DYNAMIC_FLAG = 0x40000000
    CLEAR_MASK = 0x3FFFFFFF
    UINT_MAX = 0xFFFFFFFF

    def __init__(self, buf: bytes) -> None:
        self.buf = buf
        self.str_cache: dict[tuple[int, str], str] = {}
        self.type_cache: dict[int, tuple[str | None, str] | None] = {}
        self.obj_cache: dict[tuple[int, str], Any] = {}
        self.loc_cache: dict[int, dict[str, Any]] = {}

    def _size_prefix(self, off: int) -> int:
        return struct.unpack_from("<I", self.buf, off - 4)[0]

    def read_offset_array(self, off: int) -> list[int]:
        if off == self.UINT_MAX:
            return []
        cnt = self._size_prefix(off) // 4
        return list(struct.unpack_from(f"<{cnt}I", self.buf, off))

    def _read_auto_str(self, sid: int) -> str:
        if (sid & self.UNICODE_FLAG) == self.UNICODE_FLAG:
            real_off = sid & self.CLEAR_MASK
            bc = self._size_prefix(real_off)
            return self.buf[real_off : real_off + bc].decode("utf-16-le", errors="replace")
        bc = self._size_prefix(sid)
        return self.buf[sid : sid + bc].decode("ascii", errors="replace")

    def _read_dynamic_str(self, sid: int, sep: str) -> str:
        if (sid & self.DYNAMIC_FLAG) != self.DYNAMIC_FLAG:
            return self._read_auto_str(sid)
        parts: list[str] = []
        nxt = sid
        while nxt != self.UINT_MAX:
            real_off = nxt & self.CLEAR_MASK
            str_id, nxt = struct.unpack_from("<II", self.buf, real_off)
            parts.append(self._read_auto_str(str_id))
        parts.reverse()
        return sep.join(parts)

    def read_string(self, sid: int, sep: str = "\0") -> str | None:
        if sid == self.UINT_MAX:
            return None
        ck = (sid, sep)
        cached = self.str_cache.get(ck)
        if cached is not None:
            return cached
        val = self._read_auto_str(sid) if sep == "\0" else self._read_dynamic_str(sid, sep)
        self.str_cache[ck] = val
        return val

    def read_type(self, off: int) -> tuple[str | None, str] | None:
        if off == self.UINT_MAX:
            return None
        if off in self.type_cache:
            return self.type_cache[off]
        asm_id, cls_id = struct.unpack_from("<II", self.buf, off)
        asm = self.read_string(asm_id, ".")
        cls = self.read_string(cls_id, ".")
        res = (asm, cls) if cls else None
        self.type_cache[off] = res
        return res

    def read_object(self, off: int) -> Any:
        if off == self.UINT_MAX:
            return None
        type_id, obj_id = struct.unpack_from("<II", self.buf, off)
        t = self.read_type(type_id)
        if t is None or obj_id == self.UINT_MAX:
            return None
        cls = t[1]
        ck = (obj_id, cls)
        if ck in self.obj_cache:
            return self.obj_cache[ck]
        if cls == "System.String":
            str_id, sep_u16 = struct.unpack_from("<IH", self.buf, obj_id)
            sep = chr(sep_u16) if sep_u16 else "\0"
            val = self.read_string(str_id, sep)
        elif cls == "System.Int32":
            val = struct.unpack_from("<i", self.buf, obj_id)[0]
        elif cls == "System.Int64":
            val = struct.unpack_from("<q", self.buf, obj_id)[0]
        elif cls == "System.Boolean":
            val = self.buf[obj_id] != 0
        elif cls == "UnityEngine.ResourceManagement.ResourceProviders.AssetBundleRequestOptions":
            hash_id, bname_id, crc, bsize, _ = struct.unpack_from("<IIIII", self.buf, obj_id)
            val = {
                "hash": self.buf[hash_id : hash_id + 16].hex(),
                "bundleName": self.read_string(bname_id, "_") or "",
                "crc": crc,
                "size": bsize,
            }
        else:
            val = None
        self.obj_cache[ck] = val
        return val

    def read_location(self, off: int) -> dict[str, Any]:
        if off in self.loc_cache:
            return self.loc_cache[off]
        pk_off, iid_off, prov_off, dep_off, _, extra_off, type_id = struct.unpack_from("<IIIIiII", self.buf, off)
        t = self.read_type(type_id)
        loc = {
            "offset": off,
            "primaryKey": self.read_string(pk_off, "/") or "",
            "internalId": self.read_string(iid_off, "/") or "",
            "provider": self.read_string(prov_off, ".") or "",
            "type": f"{t[0]}.{t[1]}" if (t and t[0]) else (t[1] if t else ""),
            "data": self.read_object(extra_off),
            "deps": [],
        }
        self.loc_cache[off] = loc
        loc["deps"] = self.read_offset_array(dep_off)
        return loc


def _extract_relative_path(internal_id: str) -> str:
    norm = internal_id.replace("\\", "/")
    q = norm.find("?")
    if q >= 0:
        norm = norm[:q]
    ph = norm.find("}/")
    if ph >= 0:
        return norm[ph + 2 :].lstrip("/")
    if "://" in norm:
        return urllib.parse.urlsplit(norm).path.lstrip("/")
    return norm.lstrip("/")


def _combine_url(base_url: str, rel_path: str) -> str:
    if not base_url or not rel_path:
        return ""
    escaped = "/".join(urllib.parse.quote(seg, safe="") for seg in rel_path.split("/") if seg)
    return base_url.rstrip("/") + "/" + escaped


def parse_binary_catalog_bytes(
    buf: bytes,
    base_url: str = "",
    profile: str = "windows-dmm-r18",
    asset_version: str = "",
) -> tuple[dict[int, BundleRecord], dict[str, int], dict[str, list[int]], dict[str, Any]]:
    magic, version, keys_off, id_off, _, _, _, hash_off = struct.unpack_from("<iiIIIIII", buf, 0)
    if magic != 233015618:
        raise ValueError(f"Unsupported binary catalog magic: {magic}")
    r = _BinaryCatalogParser(buf)
    cat_id = r.read_string(id_off) or ""
    build_hash = r.read_string(hash_off) or ""

    key_cnt = r._size_prefix(keys_off) // 8
    key_entries: list[tuple[Any, list[int]]] = []
    for i in range(key_cnt):
        k_off, loc_set_off = struct.unpack_from("<II", buf, keys_off + i * 8)
        k_val = r.read_object(k_off)
        loc_offs = r.read_offset_array(loc_set_off)
        for lo in loc_offs:
            r.read_location(lo)
        key_entries.append((k_val, loc_offs))

    loc_list = list(r.loc_cache.values())
    idx = 0
    while idx < len(loc_list):
        loc = loc_list[idx]
        idx += 1
        for d in loc["deps"]:
            if d not in r.loc_cache:
                loc_list.append(r.read_location(d))

    # Identify all bundle locations (AssetBundleProvider + CriResourceProvider)
    bundle_offset_to_id: dict[int, int] = {}
    bundles: dict[int, BundleRecord] = {}
    pk_to_bundle_id: dict[str, int] = {}
    next_id = 0

    for off, loc in r.loc_cache.items():
        iid = loc["internalId"]
        if not iid or "LocalLoadPath" in iid:
            continue
        is_ab_type = loc["type"].endswith("IAssetBundleResource")
        is_bundle = is_ab_type and (
            iid.lower().endswith(".bundle") or loc["provider"] == "CriWare.Assets.CriResourceProvider"
        )
        if not is_bundle:
            continue
        bid = next_id
        next_id += 1
        bundle_offset_to_id[off] = bid
        opts = loc["data"] if isinstance(loc["data"], dict) else {}
        rel = _extract_relative_path(iid)
        rec = BundleRecord(
            id=bid,
            bundle_name=opts.get("bundleName") or "",
            remote_relative_path=rel,
            url=_combine_url(base_url, rel),
            hash=opts.get("hash") or "",
            crc=int(opts.get("crc") or 0),
            size=int(opts.get("size") or 0),
            provider_id=loc["provider"],
            deps=[],
        )
        bundles[bid] = rec
        if loc["primaryKey"]:
            pk_to_bundle_id[loc["primaryKey"]] = bid

    # Map every string key & asset location primaryKey -> (owner_bundle_id, dep_bundle_ids)
    keys_map: dict[str, int] = {}
    key_deps_map: dict[str, list[int]] = {}

    def register_asset_loc(key_str: str, loc: dict[str, Any]) -> None:
        if not key_str or key_str in keys_map:
            return
        off = loc["offset"]
        if off in bundle_offset_to_id:
            bid = bundle_offset_to_id[off]
            keys_map[key_str] = bid
            key_deps_map[key_str] = []
            return
        dep_bids: list[int] = []
        for d_off in loc["deps"]:
            d_loc = r.loc_cache.get(d_off)
            if d_loc is None:
                continue
            b_id = bundle_offset_to_id.get(d_off)
            if b_id is None and d_loc["primaryKey"]:
                b_id = pk_to_bundle_id.get(d_loc["primaryKey"])
            if b_id is not None and b_id not in dep_bids:
                dep_bids.append(b_id)
        if dep_bids:
            owner = dep_bids[0]
            rest = dep_bids[1:]
            keys_map[key_str] = owner
            key_deps_map[key_str] = rest
            if rest:
                existing = bundles[owner].deps
                for rb in rest:
                    if rb not in existing and rb != owner:
                        existing.append(rb)

    for k_val, loc_offs in key_entries:
        if isinstance(k_val, str) and loc_offs:
            for lo in loc_offs:
                loc = r.loc_cache.get(lo)
                if loc is not None:
                    register_asset_loc(k_val, loc)
                    break

    for loc in r.loc_cache.values():
        pk = loc["primaryKey"]
        if pk:
            register_asset_loc(pk, loc)

    meta_info = {
        "profile": profile,
        "assetVersion": asset_version,
        "catalogId": cat_id,
        "catalogHash": build_hash,
        "baseUrl": base_url,
        "version": version,
    }
    return bundles, keys_map, key_deps_map, meta_info


class BundleAccessor:
    """
    Unified in-memory asset bundle accessor backed by MultiSourceProvider (L1 Local Client / L2 CAS / L3 TLS 1.2 CDN).

    Core interface contract:
      - get_bundle_bytes_by_key(primary_key: str) -> bytes | None
      - get_bundle_bytes_by_id(bundle_id: int) -> bytes
      - get_bundle_and_dep_ids(primary_key: str) -> tuple[int, list[int]]
      - find_keys(prefix: str = "", contains: str = "") -> list[str]
    """

    def __init__(
        self,
        bundles: dict[int, BundleRecord],
        keys: dict[str, int],
        provider: MultiSourceProvider,
        key_deps: dict[str, list[int]] | None = None,
        meta: dict[str, Any] | None = None,
        byte_lru_max_items: int = 48,
        download_concurrency: int = 8,
    ) -> None:
        self.bundles = bundles
        self.keys = keys
        self._sorted_keys: list[str] = sorted(keys.keys())
        self.key_deps = key_deps or {}
        self.provider = provider
        self.meta = meta or {}
        self.download_concurrency = max(1, min(64, int(download_concurrency)))

        self._lock = threading.RLock()
        self._byte_cache: dict[int, bytes] = {}
        self._byte_order: list[int] = []
        self._byte_lru_max = max(4, byte_lru_max_items)
        self._cab_to_bundle_id: dict[str, int] = {}
        self._bundle_cabs_indexed: set[int] = set()

    # ------------------------------------------------------------------
    # Required Core Contract Methods
    # ------------------------------------------------------------------
    def get_bundle_bytes_by_key(self, primary_key: str) -> bytes | None:
        bid = self.keys.get(primary_key)
        if bid is None:
            return None
        return self.get_bundle_bytes_by_id(bid)

    def get_bundle_bytes_by_id(self, bundle_id: int) -> bytes:
        with self._lock:
            cached = self._byte_cache.get(bundle_id)
            if cached is not None:
                if self._byte_order and self._byte_order[-1] != bundle_id:
                    self._byte_order.remove(bundle_id)
                    self._byte_order.append(bundle_id)
                return cached

        rec = self.bundles.get(bundle_id)
        if rec is None:
            raise KeyError(f"Unknown bundle_id={bundle_id}")
        raw = self.provider.get_bytes(rec)

        with self._lock:
            if bundle_id not in self._byte_cache:
                self._byte_cache[bundle_id] = raw
                self._byte_order.append(bundle_id)
                while len(self._byte_order) > self._byte_lru_max:
                    evict = self._byte_order.pop(0)
                    self._byte_cache.pop(evict, None)
            self._index_bundle_cabs_locked(bundle_id, raw)
        return raw

    def get_bundle_and_dep_ids(self, primary_key: str) -> tuple[int, list[int]]:
        bid = self.keys.get(primary_key)
        if bid is None:
            raise KeyError(f"Primary key not found in catalog: {primary_key!r}")
        explicit = self.key_deps.get(primary_key)
        if explicit is not None and len(explicit) > 0:
            return bid, list(explicit)
        rec = self.bundles.get(bid)
        return bid, list(rec.deps) if rec else []

    def find_keys(self, prefix: str = "", contains: str = "") -> list[str]:
        if not prefix and not contains:
            return list(self._sorted_keys)
        if prefix:
            lo = bisect.bisect_left(self._sorted_keys, prefix)
            out: list[str] = []
            n = len(self._sorted_keys)
            while lo < n:
                k = self._sorted_keys[lo]
                if not k.startswith(prefix):
                    break
                if not contains or contains in k:
                    out.append(k)
                lo += 1
            return out
        return [k for k in self._sorted_keys if contains in k]

    # ------------------------------------------------------------------
    # Lazy Cross-Bundle CAB-* Resolution Helpers (for UnityPy PPtrs)
    # ------------------------------------------------------------------
    def has_key(self, primary_key: str) -> bool:
        return primary_key in self.keys

    def get_bundle_record(self, bundle_id: int) -> BundleRecord | None:
        return self.bundles.get(bundle_id)

    def prefetch_bundles(
        self,
        bundle_ids: Iterable[int],
        *,
        include_deps: bool = True,
        max_workers: int | None = None,
        cancel_check: Callable[[], bool] | None = None,
        progress_cb: Callable[[int, int, int, int], None] | None = None,
        on_ready: Callable[[int], None] | None = None,
    ) -> dict[str, int]:
        """
        Concurrently pre-download missing bundles (and transitive `rec.deps` via BFS when `include_deps=True`)
        directly to L2 CAS disk with zero RAM footprint.
        Skips L1/L2 cached bundles, tolerates individual download failures, respects `cancel_check`,
        invokes `on_ready(bid)` as each bundle becomes locally available (for producer-consumer overlap),
        and reports `(completed, total, bytes_downloaded, cached_hits)` via `progress_cb`.
        """
        seen: set[int] = set()
        expanded: list[int] = []
        bfs_q: deque[int] = deque()

        for raw_bid in bundle_ids:
            try:
                bid = int(raw_bid)
            except (TypeError, ValueError):
                continue
            if bid in self.bundles and bid not in seen:
                seen.add(bid)
                expanded.append(bid)
                if include_deps:
                    bfs_q.append(bid)

        if include_deps:
            while bfs_q:
                cur_bid = bfs_q.popleft()
                cur_rec = self.bundles.get(cur_bid)
                if cur_rec is None:
                    continue
                for dep_id in cur_rec.deps:
                    if dep_id in self.bundles and dep_id not in seen:
                        seen.add(dep_id)
                        expanded.append(dep_id)
                        bfs_q.append(dep_id)

        stats: dict[str, int] = {
            "total": len(expanded),
            "cached": 0,
            "downloaded": 0,
            "failed": 0,
            "cancelled": 0,
            "bytes_downloaded": 0,
        }
        if not expanded:
            return stats

        def _notify_progress() -> None:
            if progress_cb is not None:
                done_cnt = stats["cached"] + stats["downloaded"] + stats["failed"]
                try:
                    progress_cb(done_cnt, stats["total"], stats["bytes_downloaded"], stats["cached"])
                except Exception:
                    pass

        def _notify_ready(bid: int) -> None:
            if on_ready is not None:
                try:
                    on_ready(bid)
                except Exception:
                    pass

        pending: list[BundleRecord] = []
        for bid in expanded:
            rec = self.bundles[bid]
            if self.provider.is_cached_locally(rec) is not None:
                stats["cached"] += 1
                _notify_ready(bid)
            else:
                pending.append(rec)

        if stats["cached"] > 0:
            _notify_progress()

        if not pending:
            return stats

        if cancel_check is not None and cancel_check():
            stats["cancelled"] = len(pending)
            _notify_progress()
            return stats

        raw_workers = max_workers if max_workers is not None else self.download_concurrency
        workers = max(1, min(64, int(raw_workers), len(pending)))

        def _fetch_one(rec: BundleRecord) -> tuple[int, str, int]:
            if cancel_check is not None and cancel_check():
                return (rec.id, "cancelled", 0)
            try:
                ok, nbytes = self.provider.ensure_cached_with_bytes(rec)
                return (rec.id, "downloaded" if ok else "failed", nbytes)
            except Exception:
                return (rec.id, "failed", 0)

        if workers == 1:
            for idx, rec in enumerate(pending):
                if cancel_check is not None and cancel_check():
                    stats["cancelled"] += len(pending) - idx
                    _notify_progress()
                    break
                bid, outcome, nbytes = _fetch_one(rec)
                stats[outcome] += 1
                if nbytes > 0:
                    stats["bytes_downloaded"] += nbytes
                if outcome == "downloaded":
                    _notify_ready(bid)
                _notify_progress()
            return stats

        next_idx = 0
        in_flight: set[Future[tuple[int, str, int]]] = set()
        cancelled_early = False

        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="da-prefetch") as pool:
            while next_idx < len(pending) and len(in_flight) < workers:
                if cancel_check is not None and cancel_check():
                    cancelled_early = True
                    break
                in_flight.add(pool.submit(_fetch_one, pending[next_idx]))
                next_idx += 1

            while in_flight:
                done, in_flight = wait(
                    in_flight,
                    timeout=0.05 if cancel_check is not None else None,
                    return_when=FIRST_COMPLETED,
                )
                for fut in done:
                    try:
                        bid, outcome, nbytes = fut.result()
                    except Exception:
                        bid, outcome, nbytes = -1, "failed", 0
                    stats[outcome] += 1
                    if nbytes > 0:
                        stats["bytes_downloaded"] += nbytes
                    if outcome == "downloaded" and bid >= 0:
                        _notify_ready(bid)
                    _notify_progress()

                if not cancelled_early and cancel_check is not None and cancel_check():
                    cancelled_early = True

                while not cancelled_early and next_idx < len(pending) and len(in_flight) < workers:
                    if cancel_check is not None and cancel_check():
                        cancelled_early = True
                        break
                    in_flight.add(pool.submit(_fetch_one, pending[next_idx]))
                    next_idx += 1

        if cancelled_early and next_idx < len(pending):
            stats["cancelled"] += len(pending) - next_idx
            _notify_progress()
        return stats

    def _index_bundle_cabs_locked(self, bundle_id: int, raw: bytes) -> None:
        if bundle_id in self._bundle_cabs_indexed:
            return
        self._bundle_cabs_indexed.add(bundle_id)
        for name in list_unityfs_internal_names(raw):
            base = name.rsplit("/", 1)[-1]
            self._cab_to_bundle_id[base.lower()] = bundle_id
            if "." in base:
                stem = base.split(".", 1)[0]
                self._cab_to_bundle_id.setdefault(stem.lower(), bundle_id)

    def resolve_external_cab_bundle_id(
        self,
        external_cab_path: str,
        parent_key: str | None = None,
        parent_bundle_id: int | None = None,
    ) -> int | None:
        """
        Resolve a Unity external file reference (e.g. 'archive:/CAB-xxx/CAB-xxx' or 'CAB-xxx')
        to its owning bundle_id by inspecting ONLY the parent asset/bundle's dependency bundle headers.
        """
        cab_name = external_cab_path.replace("\\", "/").rsplit("/", 1)[-1].lower()
        if not cab_name:
            return None

        with self._lock:
            hit = self._cab_to_bundle_id.get(cab_name)
            if hit is not None:
                return hit

        candidate_ids: list[int] = []
        if parent_key and parent_key in self.keys:
            owner, deps = self.get_bundle_and_dep_ids(parent_key)
            candidate_ids.extend(deps)
            if owner not in candidate_ids:
                candidate_ids.append(owner)
        if parent_bundle_id is not None:
            rec = self.bundles.get(parent_bundle_id)
            if rec:
                for d in rec.deps:
                    if d not in candidate_ids:
                        candidate_ids.append(d)

        for cid in candidate_ids:
            try:
                self.get_bundle_bytes_by_id(cid)
            except Exception:
                continue
            with self._lock:
                hit = self._cab_to_bundle_id.get(cab_name)
                if hit is not None:
                    return hit
        return None

    def get_external_cab_bytes(
        self,
        external_cab_path: str,
        parent_key: str | None = None,
        parent_bundle_id: int | None = None,
    ) -> bytes | None:
        bid = self.resolve_external_cab_bundle_id(
            external_cab_path, parent_key=parent_key, parent_bundle_id=parent_bundle_id
        )
        if bid is None:
            return None
        return self.get_bundle_bytes_by_id(bid)

    # ------------------------------------------------------------------
    # Factory Loaders (catalog_index.json or direct binary catalog .bin)
    # ------------------------------------------------------------------
    @classmethod
    def from_catalog_index(
        cls,
        catalog_index_path: Path,
        provider: MultiSourceProvider,
        download_concurrency: int = 8,
    ) -> BundleAccessor:
        doc = json.loads(catalog_index_path.read_text(encoding="utf-8"))
        base_url = doc.get("baseUrl") or ""
        bundles: dict[int, BundleRecord] = {}
        for item in doc.get("bundles", []):
            bid = int(item["id"])
            rel = item.get("remoteRelativePath") or ""
            url = item.get("url") or _combine_url(base_url, rel)
            bundles[bid] = BundleRecord(
                id=bid,
                bundle_name=item.get("bundleName") or "",
                remote_relative_path=rel,
                url=url,
                hash=item.get("hash") or "",
                crc=int(item.get("crc") or 0),
                size=int(item.get("size") or 0),
                provider_id=item.get("providerId") or "",
                deps=[int(x) for x in item.get("deps", [])],
            )
        keys: dict[str, int] = {str(k): int(v) for k, v in doc.get("keys", {}).items()}
        key_deps: dict[str, list[int]] = {}
        if "keyDeps" in doc and isinstance(doc["keyDeps"], dict):
            key_deps = {str(k): [int(x) for x in v] for k, v in doc["keyDeps"].items()}
        meta = {
            "profile": doc.get("profile", "windows-dmm-r18"),
            "assetVersion": doc.get("assetVersion", ""),
            "catalogHash": doc.get("catalogHash", ""),
            "baseUrl": base_url,
        }
        return cls(
            bundles=bundles,
            keys=keys,
            provider=provider,
            key_deps=key_deps,
            meta=meta,
            download_concurrency=download_concurrency,
        )

    @classmethod
    def from_binary_catalog(
        cls,
        catalog_bin_path: Path,
        provider: MultiSourceProvider,
        base_url: str = "",
        asset_version: str = "",
        profile: str = "windows-dmm-r18",
        download_concurrency: int = 8,
    ) -> BundleAccessor:
        if not base_url and asset_version:
            base_url = DEFAULT_WINDOWS_R18_CDN_BASE.format(version=asset_version)
        bundles, keys, key_deps, meta = parse_binary_catalog_bytes(
            catalog_bin_path.read_bytes(),
            base_url=base_url,
            profile=profile,
            asset_version=asset_version,
        )
        return cls(
            bundles=bundles,
            keys=keys,
            provider=provider,
            key_deps=key_deps,
            meta=meta,
            download_concurrency=download_concurrency,
        )

    @classmethod
    def from_config(cls, cfg: ConfigManager | None = None, allow_network: bool = True) -> BundleAccessor:
        cfg = cfg or get_config()
        s = cfg.settings
        concurrency = max(1, min(64, int(s.download_concurrency)))
        provider = MultiSourceProvider(
            cas_dir=cfg.cas_dir,
            caches_dir=s.resolved_caches_dir(),
            use_local_client=s.use_local_client,
            allow_network=allow_network,
            max_connections=max(12, concurrency + 4),
        )
        cat_idx = cfg.meta_dir / "catalog_index.json"
        if cat_idx.is_file():
            return cls.from_catalog_index(cat_idx, provider, download_concurrency=concurrency)

        # Fallback: check meta_dir/*.bin or LocalLow com.unity.addressables/*.bin
        asset_ver = ""
        maint_path = cfg.meta_dir / "maintenance.json"
        if maint_path.is_file():
            try:
                asset_ver = str(json.loads(maint_path.read_text(encoding="utf-8")).get("assetVersion") or "")
            except Exception:
                pass

        bin_candidates = sorted(cfg.meta_dir.glob("*.bin"), key=lambda p: p.stat().st_mtime, reverse=True)
        from_locallow = False
        ll_dir = s.resolved_locallow_dir()
        if not bin_candidates and ll_dir is not None:
            aa_dir = ll_dir / "com.unity.addressables"
            if aa_dir.is_dir():
                bin_candidates = sorted(aa_dir.glob("*.bin"), key=lambda p: p.stat().st_mtime, reverse=True)
                from_locallow = bool(bin_candidates)
        if not bin_candidates:
            raise FileNotFoundError(
                f"No catalog_index.json in {cfg.meta_dir} and no local Addressables .bin catalog found."
            )
        if not asset_ver:
            asset_ver = "15636"

        chosen_bin = bin_candidates[0]
        # Atomically cache LocalLow `.bin` (and `assetVersion`) into `cfg.meta_dir/` so switching
        # to pure online mode (`use_local_client=False`) keeps working immediately with zero 500 errors.
        if from_locallow:
            try:
                cfg.meta_dir.mkdir(parents=True, exist_ok=True)
                dst_bin = cfg.meta_dir / chosen_bin.name
                if not dst_bin.is_file():
                    tmp_bin = cfg.meta_dir / f"{chosen_bin.name}.{os.getpid()}.{threading.get_ident()}.tmp"
                    try:
                        shutil.copyfile(chosen_bin, tmp_bin)
                        os.replace(tmp_bin, dst_bin)
                    finally:
                        tmp_bin.unlink(missing_ok=True)
                if not maint_path.is_file():
                    tmp_m = maint_path.with_name(f"{maint_path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
                    try:
                        tmp_m.write_text(json.dumps({"assetVersion": asset_ver}, ensure_ascii=False, indent=2), encoding="utf-8")
                        os.replace(tmp_m, maint_path)
                    finally:
                        tmp_m.unlink(missing_ok=True)
                if dst_bin.is_file():
                    chosen_bin = dst_bin
            except OSError:
                pass

        return cls.from_binary_catalog(
            chosen_bin,
            provider=provider,
            asset_version=asset_ver,
            profile=s.profile,
            download_concurrency=concurrency,
        )
