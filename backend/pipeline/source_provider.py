from __future__ import annotations

import hashlib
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
        self._max_connections = max_connections
        self._timeout = timeout_seconds

        self._inflight_lock = threading.Lock()
        self._inflight_locks: dict[str, threading.Lock] = {}

    def configure_client_cache(self, caches_dir: Path | None, use_local_client: bool = True) -> None:
        self.caches_dir = caches_dir.resolve() if caches_dir else None
        self.use_local_client = use_local_client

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
        cas_key = rec.cas_key()
        with self._inflight_lock:
            key_lock = self._inflight_locks.get(cas_key)
            if key_lock is None:
                key_lock = threading.Lock()
                self._inflight_locks[cas_key] = key_lock

        with key_lock:
            if cas_path.is_file():
                sz = cas_path.stat().st_size
                if sz > 0 and (rec.size <= 0 or sz == rec.size):
                    return cas_path.read_bytes()
            return self._download_to_cas(rec, cas_path)

    def _download_to_cas(self, rec: BundleRecord, cas_path: Path) -> bytes:
        cas_path.parent.mkdir(parents=True, exist_ok=True)
        part_path = cas_path.with_suffix(".part")
        client = self._get_http_client()
        last_err: Exception | None = None

        for attempt in range(self.retries + 1):
            try:
                existing = part_path.stat().st_size if part_path.is_file() else 0
                headers = {}
                if existing > 0:
                    headers["Range"] = f"bytes={existing}-"

                with client.stream("GET", rec.url, headers=headers) as resp:
                    if existing > 0 and resp.status_code == 200:
                        existing = 0
                    resp.raise_for_status()
                    mode = "ab" if (existing > 0 and resp.status_code == 206) else "wb"
                    with part_path.open(mode) as fh:
                        for chunk in resp.iter_bytes(chunk_size=131072):
                            fh.write(chunk)

                final_sz = part_path.stat().st_size
                if rec.size > 0 and final_sz != rec.size:
                    part_path.unlink(missing_ok=True)
                    raise IOError(f"Downloaded size mismatch for {rec.url}: expected {rec.size}, got {final_sz}")

                part_path.replace(cas_path)
                return cas_path.read_bytes()
            except Exception as exc:
                last_err = exc
                if attempt < self.retries:
                    time.sleep(0.5 * (2**attempt))

        raise RuntimeError(f"Failed to download bundle {rec.url} after {self.retries + 1} attempts: {last_err}") from last_err
