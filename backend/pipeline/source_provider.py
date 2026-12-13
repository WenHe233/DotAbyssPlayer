from __future__ import annotations

import hashlib
import os
import ssl
import time
import threading
from dataclasses import dataclass, field
from pathlib import Path
import httpx


DEFAULT_USER_AGENT = "UnityPlayer/6000.3.8f1 (UnityWebRequest/1.0, libcurl/8.10.1-DEV)"


def create_tls12_ssl_context() -> ssl.SSLContext:
    """Create an SSLContext locked to TLS 1.2 to avoid CloudFront WAF TLS 1.3 fingerprint blocks."""
    ctx = ssl.create_default_context()
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.maximum_version = ssl.TLSVersion.TLSv1_2
    return ctx


@dataclass(slots=True)
class BundleRecord:
    id: int
    bundle_name: str
    remote_relative_path: str
    url: str
    hash: str
    crc: int = 0
    size: int = 0
    provider_id: str = ""
    deps: list[int] = field(default_factory=list)

    def cas_key(self) -> str:
        h = (self.hash or "").strip().lower()
        if len(h) >= 16 and h != "0" * len(h):
            return h
        basis = (self.remote_relative_path or self.bundle_name or str(self.id)).encode("utf-8")
        return hashlib.sha256(basis).hexdigest()[:32]


class MultiSourceProvider:
    """
    3-tier asset bundle byte provider with zero long paths (<100 chars):
      - L1: Local game client Unity Addressables cache (<ClientDir>/ドットアビスX_Data/Caches/<bundleName>/<hash>/__data)
      - L2: Local short-hash CAS (<data_dir>/cas/<key[:2]>/<key>.bin)
      - L3: Remote CDN over persistent HTTP Keep-Alive pool locked to TLS 1.2
    """

    def __init__(
        self,
        cas_dir: Path,
        caches_dir: Path | None = None,
        use_local_client: bool = True,
        allow_network: bool = True,
        max_connections: int = 12,
        retries: int = 3,
        timeout_seconds: float = 45.0,
    ) -> None:
        self.cas_dir = cas_dir.resolve()
        self.cas_dir.mkdir(parents=True, exist_ok=True)
        self.caches_dir = caches_dir.resolve() if caches_dir else None
        self.use_local_client = use_local_client
        self.allow_network = allow_network
        self.retries = retries
        self._ssl_context = create_tls12_ssl_context()
        self._client_lock = threading.Lock()
        self._http_client: httpx.Client | None = None
        self._max_connections = max(12, int(max_connections))
        self._timeout = timeout_seconds

        self._inflight_lock = threading.Lock()
        self._inflight_locks: dict[str, threading.Lock] = {}

    def configure_client_cache(self, caches_dir: Path | None, use_local_client: bool = True) -> None:
        self.caches_dir = caches_dir.resolve() if caches_dir else None
        self.use_local_client = use_local_client

    def configure_concurrency(self, max_connections: int) -> None:
        """Dynamically adjust the TLS 1.2 Keep-Alive connection pool size (at least max(12, concurrency + 4))."""
        target = max(12, min(128, int(max_connections) + 4))
        with self._client_lock:
            if target == self._max_connections:
                return
            self._max_connections = target
            # Detach old client so subsequent requests lazily build a pool with the new limits
            # without interrupting any currently streaming requests on other threads.
            self._http_client = None

    def _get_http_client(self) -> httpx.Client:
        with self._client_lock:
            if self._http_client is None or self._http_client.is_closed:
                limits = httpx.Limits(
                    max_connections=self._max_connections,
                    max_keepalive_connections=self._max_connections,
                )
                self._http_client = httpx.Client(
                    verify=self._ssl_context,
                    limits=limits,
                    timeout=httpx.Timeout(self._timeout, connect=15.0),
                    headers={"User-Agent": DEFAULT_USER_AGENT},
                    follow_redirects=True,
                )
            return self._http_client

    def close(self) -> None:
        with self._client_lock:
            if self._http_client is not None and not self._http_client.is_closed:
                self._http_client.close()
            self._http_client = None

    def l1_client_path(self, rec: BundleRecord) -> Path | None:
        if not self.use_local_client or self.caches_dir is None:
            return None
        if not rec.bundle_name or not rec.hash:
            return None
        candidate = self.caches_dir / rec.bundle_name / rec.hash / "__data"
        if candidate.is_file():
            try:
                sz = candidate.stat().st_size
                if sz > 0 and (rec.size <= 0 or sz == rec.size):
                    return candidate
            except OSError:
                return None
        return None

    def l2_cas_path(self, rec: BundleRecord) -> Path:
        key = rec.cas_key()
        return self.cas_dir / key[:2] / f"{key}.bin"

    def is_cached_locally(self, rec: BundleRecord) -> str | None:
        """Return 'L1', 'L2', or None without downloading."""
        if self.l1_client_path(rec) is not None:
            return "L1"
        cas_path = self.l2_cas_path(rec)
        if cas_path.is_file():
            try:
                sz = cas_path.stat().st_size
                if sz > 0 and (rec.size <= 0 or sz == rec.size):
                    return "L2"
            except OSError:
                pass
        return None

    def _get_key_lock(self, cas_key: str) -> threading.Lock:
        with self._inflight_lock:
            key_lock = self._inflight_locks.get(cas_key)
            if key_lock is None:
                key_lock = threading.Lock()
                self._inflight_locks[cas_key] = key_lock
            return key_lock

    def ensure_cached_with_bytes(self, rec: BundleRecord) -> tuple[bool, int]:
        """
        Ensure `rec` is present on local disk (L1 client cache or L2 CAS) WITHOUT reading it into RAM.
        Returns `(ok, bytes_downloaded)`:
          - L1/L2 hit: `(True, 0)`
          - L3 network download: `(True, downloaded_byte_count)`
          - Offline / failure: `(False, 0)`
        """
        if self.is_cached_locally(rec) is not None:
            return (True, 0)
        if not self.allow_network or not rec.url:
            return (False, 0)

        cas_path = self.l2_cas_path(rec)
        key_lock = self._get_key_lock(rec.cas_key())
        with key_lock:
            if self.is_cached_locally(rec) is not None:
                return (True, 0)
            try:
                _, nbytes = self._download_to_cas_file_with_bytes(rec, cas_path)
                return (True, nbytes)
            except Exception:
                return (False, 0)

    def ensure_cached(self, rec: BundleRecord) -> bool:
        """
        Ensure `rec` is present on local disk (L1 client cache or L2 CAS) WITHOUT reading it into RAM.
        Returns True if already cached locally or downloaded successfully; False on failure / offline.
        """
        ok, _ = self.ensure_cached_with_bytes(rec)
        return ok

    def get_bytes(self, rec: BundleRecord) -> bytes:
        # 1. Fast path: L1 client cache (zero-copy direct read)
        l1 = self.l1_client_path(rec)
        if l1 is not None:
            return l1.read_bytes()

        # 2. Fast path: L2 CAS cache
        cas_path = self.l2_cas_path(rec)
        if cas_path.is_file():
            sz = cas_path.stat().st_size
            if sz > 0 and (rec.size <= 0 or sz == rec.size):
                return cas_path.read_bytes()

        if not self.allow_network:
            raise FileNotFoundError(
                f"Bundle {rec.bundle_name or rec.remote_relative_path} (id={rec.id}) not in L1/L2 cache and network disabled."
            )
        if not rec.url:
            raise ValueError(f"Bundle id={rec.id} has no download URL.")

        # Deduplicate concurrent downloads of the same CAS key
        key_lock = self._get_key_lock(rec.cas_key())
        with key_lock:
            if cas_path.is_file():
                sz = cas_path.stat().st_size
                if sz > 0 and (rec.size <= 0 or sz == rec.size):
                    return cas_path.read_bytes()
            return self._download_to_cas_file(rec, cas_path).read_bytes()

    def _is_valid_cas_file(self, rec: BundleRecord, cas_path: Path) -> bool:
        if not cas_path.is_file():
            return False
        try:
            sz = cas_path.stat().st_size
            return sz > 0 and (rec.size <= 0 or sz == rec.size)
        except OSError:
            return False

    def _download_to_cas_file_with_bytes(self, rec: BundleRecord, cas_path: Path) -> tuple[Path, int]:
        cas_path.parent.mkdir(parents=True, exist_ok=True)
        # Process + thread unique `.part` file prevents cross-process Windows WinError 32 collisions
        part_path = cas_path.with_name(f"{cas_path.name}.{os.getpid()}.{threading.get_ident()}.part")
        client = self._get_http_client()
        last_err: Exception | None = None

        try:
            for attempt in range(self.retries + 1):
                if self._is_valid_cas_file(rec, cas_path):
                    return (cas_path, 0)
                try:
                    existing = part_path.stat().st_size if part_path.is_file() else 0
                    headers = {}
                    if existing > 0:
                        headers["Range"] = f"bytes={existing}-"

                    stream_bytes = 0
                    with client.stream("GET", rec.url, headers=headers) as resp:
                        if existing > 0 and resp.status_code == 200:
                            existing = 0
                        resp.raise_for_status()
                        mode = "ab" if (existing > 0 and resp.status_code == 206) else "wb"
                        with part_path.open(mode) as fh:
                            for chunk in resp.iter_bytes(chunk_size=131072):
                                fh.write(chunk)
                                stream_bytes += len(chunk)

                    final_sz = part_path.stat().st_size
                    if rec.size > 0 and final_sz != rec.size:
                        part_path.unlink(missing_ok=True)
                        raise IOError(f"Downloaded size mismatch for {rec.url}: expected {rec.size}, got {final_sz}")

                    if self._is_valid_cas_file(rec, cas_path):
                        return (cas_path, stream_bytes or final_sz)
                    try:
                        os.replace(part_path, cas_path)
                    except OSError:
                        if self._is_valid_cas_file(rec, cas_path):
                            return (cas_path, stream_bytes or final_sz)
                        raise
                    return (cas_path, final_sz)
                except Exception as exc:
                    last_err = exc
                    if attempt < self.retries:
                        time.sleep(0.5 * (2**attempt))

            raise RuntimeError(
                f"Failed to download bundle {rec.url} after {self.retries + 1} attempts: {last_err}"
            ) from last_err
        finally:
            try:
                part_path.unlink(missing_ok=True)
            except OSError:
                pass

    def _download_to_cas_file(self, rec: BundleRecord, cas_path: Path) -> Path:
        path, _ = self._download_to_cas_file_with_bytes(rec, cas_path)
        return path

    def _download_to_cas(self, rec: BundleRecord, cas_path: Path) -> bytes:
        return self._download_to_cas_file(rec, cas_path).read_bytes()
