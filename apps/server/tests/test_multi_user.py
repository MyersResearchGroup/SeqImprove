#!/usr/bin/env python
"""
Multi-user regression suite for the SeqImprove server caches.

Covers everything that can be checked without a live SynBioHub or a second real
account: cache invalidation, tenancy partitioning, identity, concurrency,
capacity and cleanup. SynBioHub is stubbed, so this runs offline and fast.

The cases that genuinely need a live server and two accounts are in
MANUAL_CHECKS.md; this file deliberately does not pretend to cover them.

Run:  python test_multi_user.py            (all)
      python test_multi_user.py update     (only names containing "update")
"""

import json
import os
import pathlib
import shutil
import sys
import tempfile
import threading
import time
import traceback
import types

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import sbol2
sbol2.setHomespace("https://seqimprove.org")
sbol2.Config.setOption("validate", False)
sbol2.Config.setOption("sbol_typed_uris", False)

import conftest_helpers as H
import identity
import library_cache as LC

PUBLIC_URL = "https://synbiohub.org/public/TestCollection/TestCollection_collection/1"
ALICE_URL = "https://synbiohub.org/user/alice/Secret/Secret_collection/1"
BOB_URL = "https://synbiohub.org/user/bob/Secret/Secret_collection/1"


class Workspace:
    """A throwaway cache directory with its own LibraryCache/IndexManager."""

    def __init__(self, max_indexes=20):
        self.dir = tempfile.mkdtemp(prefix="seqimprove_test_")
        self.assets = os.path.join(self.dir, "assets")
        os.makedirs(self.assets, exist_ok=True)
        self.cache, self.index = LC.init_cache(
            cache_dir=os.path.join(self.dir, ".cache"), max_indexes=max_indexes)

    def local_library(self, name, parts):
        path = os.path.join(self.assets, name + ".xml")
        H.write_library(path, parts)
        return path

    def loose_library(self, name, parts):
        path = os.path.join(self.dir, name + ".xml")
        H.write_library(path, parts)
        return path

    def forget_in_memory(self, path):
        """Drop the parsed forms, as an LRU eviction or a restart would."""
        p = os.path.abspath(path)
        for store in (self.cache._documents, self.cache._xml_strings,
                      self.cache._feature_libraries):
            store.pop(p, None)
        self.cache._public_lru.pop(p, None)
        self.cache._private_lru.pop(p, None)

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)


def stub_synbiohub(body_holder):
    """Replace library_cache's requests module with a fake SynBioHub.

    body_holder is a dict with 'body' (what the server returns) and 'calls'
    (a counter), so a test can change the upstream content mid-run.
    """
    import requests as real_requests

    class Response:
        def __init__(self, text, status=200):
            self.text = text
            self.status_code = status

        def close(self):
            pass

    def get(url, headers=None, timeout=None, **kw):
        body_holder["calls"] += 1
        if body_holder.get("fail"):
            raise real_requests.exceptions.ConnectionError("stubbed outage")
        return Response(body_holder["body"], body_holder.get("status", 200))

    LC.requests = types.SimpleNamespace(get=get, exceptions=real_requests.exceptions)
    return body_holder


class stub_index_build:
    """Replace the part store build and the index tool with fakes that only
    write the files has_index looks for, optionally slowly.

    For tests about the IndexManager's locking and eviction, which should not
    depend on bwa/makeblastdb being installed or on how long they take.
    """

    def __init__(self, delay=0.0):
        self.delay = delay

    def __enter__(self):
        self.saved = (LC.PartStore, LC.FeatureExtractor)
        delay = self.delay

        class FakePartStore:
            @staticmethod
            def build(sources, path, fasta_path=None, protein_fasta_path=None):
                for out, text in ((path, "store"), (fasta_path, ">x\nACGT\n"),
                                  (protein_fasta_path, ">CDS_000001\nM\n")):
                    with open(out, "w") as f:
                        f.write(text)

        class FakeExtractor:
            @staticmethod
            def build_index(fasta, prefix, tool):
                time.sleep(delay)
                for ext in LC.IndexManager.INDEX_FILES.get("blast", [".nhr"]):
                    with open(prefix + ext, "w") as f:
                        f.write("idx")

        LC.PartStore, LC.FeatureExtractor = FakePartStore, FakeExtractor
        return self

    def __exit__(self, *exc):
        LC.PartStore, LC.FeatureExtractor = self.saved
        return False


# ---------------------------------------------------------------- req 4:更新

def test_update_local_library_is_seen():
    """A library edited on disk must be reflected in the next annotation."""
    ws = Workspace()
    try:
        lib = ws.loose_library("lib", {"promoter": H.PARTS["promoter_region"]})
        before = H.part_names(ws.cache.get_feature_library_for_subset([lib]))
        H.write_library(lib, {"promoter": H.PARTS["promoter_region"],
                              "cds": H.PARTS["cds_region"]})
        after = H.part_names(ws.cache.get_feature_library_for_subset([lib]))
        assert before == ["promoter"], before
        assert after == ["cds", "promoter"], after
    finally:
        ws.close()


def test_update_of_equal_length_is_seen():
    """A same-length edit must invalidate too.

    The old hash shortcut reused the cached hash whenever the file size was
    unchanged, so an edit that kept the length was invisible.
    """
    ws = Workspace()
    try:
        seq = H.PARTS["promoter_region"]
        lib = ws.loose_library("lib", {"partA": seq})
        first = ws.cache.get_library_hash(lib)
        # same part name and same sequence length, different bases
        H.write_library(lib, {"partA": seq[:-4] + "tttt"})
        second = ws.cache.get_library_hash(lib)
        assert first != second, "equal-length edit went undetected"
    finally:
        ws.close()


def test_update_refreshes_document_and_subset():
    """Every layer must refresh, not just the hash.

    get_document/get_feature_library used to compare the freshly computed hash
    against the metadata entry that computing it had just overwritten, so the
    check could never fail.
    """
    ws = Workspace()
    try:
        lib = ws.loose_library("lib", {"promoter": H.PARTS["promoter_region"]})
        ws.cache.get_document(lib)
        ws.cache.get_feature_library(lib)
        ws.cache.get_feature_library_for_subset([lib])

        H.write_library(lib, {"promoter": H.PARTS["promoter_region"],
                              "term": H.PARTS["terminator_region"]})

        assert "term" in H.part_names(ws.cache.get_feature_library(lib))
        assert "term" in H.part_names(ws.cache.get_feature_library_for_subset([lib]))
    finally:
        ws.close()


def test_update_changes_the_index_key():
    """A changed library must invalidate the index built from it."""
    ws = Workspace()
    try:
        lib = ws.loose_library("lib", {"promoter": H.PARTS["promoter_region"]})
        before = ws.index._compute_index_key("blastn", [lib])
        H.write_library(lib, {"promoter": H.PARTS["promoter_region"],
                              "cds": H.PARTS["cds_region"]})
        after = ws.index._compute_index_key("blastn", [lib])
        assert before != after, "index would have been reused for changed libraries"
    finally:
        ws.close()


def test_update_from_synbiohub_without_reimport():
    """An upstream change is picked up without the user re-importing."""
    ws = Workspace()
    holder = stub_synbiohub({"body": H.library_text({"v1": H.PARTS["promoter_region"]}),
                             "calls": 0})
    try:
        path = ws.cache.cache_remote_library_content(
            ALICE_URL, holder["body"], principal="u_alice")
        assert H.part_names(ws.cache.get_feature_library_for_subset([path])) == ["v1"]

        # the user edits the collection on SynBioHub
        holder["body"] = H.library_text({"v1": H.PARTS["promoter_region"],
                                         "v2_new": H.PARTS["terminator_region"]})

        # inside the freshness window: still the old copy, by design
        ws.cache.materialize_remote_library(ALICE_URL, principal="u_alice")
        assert "v2_new" not in H.part_names(
            ws.cache.get_feature_library_for_subset([path]))

        # window expires -> synchronised on next use, no re-import
        ws.cache._remote_checked[os.path.abspath(path)] = 0
        ws.cache.materialize_remote_library(ALICE_URL, principal="u_alice")
        assert "v2_new" in H.part_names(
            ws.cache.get_feature_library_for_subset([path]))
    finally:
        ws.close()


def test_update_check_is_rate_limited():
    """Repeated use inside the window must not hammer SynBioHub."""
    ws = Workspace()
    holder = stub_synbiohub({"body": H.library_text({"v1": H.PARTS["promoter_region"]}),
                             "calls": 0})
    try:
        ws.cache.cache_remote_library_content(ALICE_URL, holder["body"],
                                              principal="u_alice")
        holder["calls"] = 0
        for _ in range(10):
            ws.cache.materialize_remote_library(ALICE_URL, principal="u_alice")
        assert holder["calls"] == 0, f"{holder['calls']} requests inside the window"
    finally:
        ws.close()


def test_update_survives_synbiohub_outage():
    """If SynBioHub is down the cached copy must still be usable."""
    ws = Workspace()
    holder = stub_synbiohub({"body": H.library_text({"v1": H.PARTS["promoter_region"]}),
                             "calls": 0})
    try:
        path = ws.cache.cache_remote_library_content(ALICE_URL, holder["body"],
                                                     principal="u_alice")
        holder["fail"] = True
        ws.cache._remote_checked[os.path.abspath(path)] = 0
        result = ws.cache.materialize_remote_library(ALICE_URL, principal="u_alice")
        assert result is not None
        assert H.part_names(ws.cache.get_feature_library_for_subset([path])) == ["v1"]
    finally:
        ws.close()


# ------------------------------------------------- req 5:租户隔离与身份

def test_tenancy_private_library_is_isolated():
    """Two users' copies of the same private URL must not be shared."""
    ws = Workspace()
    holder = stub_synbiohub({"body": "", "calls": 0})
    try:
        alice = ws.cache.cache_remote_library_content(
            ALICE_URL, H.library_text({"alice_only": H.PARTS["promoter_region"]}),
            principal="u_alice")
        bob = ws.cache.cache_remote_library_content(
            ALICE_URL, H.library_text({"bob_only": H.PARTS["terminator_region"]}),
            principal="u_bob")
        assert alice != bob, "same file served to both users"
        assert H.part_names(ws.cache.get_feature_library_for_subset([alice])) == ["alice_only"]
        assert H.part_names(ws.cache.get_feature_library_for_subset([bob])) == ["bob_only"]
    finally:
        ws.close()


def test_tenancy_public_library_is_shared():
    """A public collection must resolve to one file and one index for everyone."""
    ws = Workspace()
    try:
        a = ws.cache._remote_cache_path(PUBLIC_URL, "u_alice")[1]
        b = ws.cache._remote_cache_path(PUBLIC_URL, "u_bob")[1]
        assert a == b, "public collection was partitioned per user"
        ka = ws.index._compute_index_key("blastn", [str(a)]) if a.exists() else None
        ws.cache.cache_remote_library_content(
            PUBLIC_URL, H.library_text({"shared": H.PARTS["promoter_region"]}),
            principal="u_alice")
        ka = ws.index._compute_index_key("blastn", [str(a)])
        kb = ws.index._compute_index_key("blastn", [str(b)])
        assert ka == kb, "public collection produced two different indexes"
    finally:
        ws.close()


def test_tenancy_visibility_from_url_namespace():
    """/public/ is shareable, /user/ is not -- on every SynBioHub instance."""
    public = [
        "https://synbiohub.org/public/igem/igem_collection/1",
        "https://api.synbiohub.org/public/Cello_Parts/Cello_Parts_collection/1",
        "https://synbiohub.programmingbiology.org/public/Cello_Parts/LacI/1",
        "https://synbioks.org/public/CIDAR_MoClo_Toolkit_Densmore_Lab/I13453/1",
    ]
    private = [
        "https://synbiohub.org/user/sophia2014cs/MD5_backbone/MD5_backbone_collection/1",
        "https://synbiohub.org/user/ashu6280/MD5Collection/attP7/1",
    ]
    for url in public:
        assert identity.is_public(url), url
    for url in private:
        assert not identity.is_public(url), url


def test_identity_prefers_immutable_id():
    """The principal must come from the account id, never the display name."""
    profile = {"id": 1188, "name": "Chunxiao Liao", "username": "sophia2014cs",
               "email": "x@y.z", "graphUri": "https://synbiohub.org/user/sophia2014cs"}

    def pick(payload):
        for field in identity._IDENTITY_FIELDS:
            value = payload.get(field)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                return f"{field}:{value}"
            if isinstance(value, str) and value.strip():
                return f"{field}:{value.strip()}"
        return None

    assert pick(profile) == "id:1188"
    assert "name" not in identity._IDENTITY_FIELDS, "display name must not identify"
    # two accounts sharing a display name must not collide
    assert pick({"id": 1, "name": "Zhang Wei"}) != pick({"id": 2, "name": "Zhang Wei"})


def test_identity_anonymous_has_no_principal():
    assert identity.resolve_principal(None) is None
    assert identity.resolve_principal("") is None


def test_tenancy_partition_path_is_filesystem_safe():
    """A principal is used as a directory name, so it must stay one segment."""
    identity._visibility_cache.clear()
    partition, shared = identity.partition_for(ALICE_URL, "u:a/b\\c")
    assert not shared
    assert "/" not in partition and "\\" not in partition and ":" not in partition


# ------------------------------------------- req 1-3:并发、容量与清理

def test_concurrency_distinct_indexes_build_in_parallel():
    """Different indexes must not queue behind each other."""
    ws = Workspace(max_indexes=50)
    stub = stub_index_build(delay=0.4).__enter__()
    try:
        libs = [ws.loose_library(f"l{i}", {f"p{i}": H.PARTS["promoter_region"]})
                for i in range(4)]
        errors = []

        def build(subset):
            try:
                ws.index.get_or_create_index("blastn", subset)
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=build, args=([libs[i]],)) for i in range(4)]
        threads += [threading.Thread(target=build, args=(libs[:2],)) for _ in range(4)]
        start = time.time()
        [t.start() for t in threads]
        [t.join() for t in threads]
        elapsed = time.time() - start

        assert not errors, errors
        assert elapsed < 1.5, f"took {elapsed:.2f}s -- builds serialised"
        assert len(ws.index._metadata.indexes) == 5, ws.index._metadata.indexes
    finally:
        stub.__exit__()
        ws.close()


def test_concurrency_pinned_index_is_not_evicted():
    """An index an aligner is reading must survive an eviction round."""
    ws = Workspace(max_indexes=1)
    try:
        lib = ws.loose_library("lib", {"p": H.PARTS["promoter_region"]})
        key = ws.index._compute_index_key("blastn", [lib])
        ws.index._access_order[key] = time.time()
        with ws.index.pin_index("blastn", [lib]):
            ws.index._evict_oldest()
            assert key in ws.index._access_order, "pinned index was evicted"
    finally:
        ws.close()


def test_concurrency_metadata_stays_valid():
    """Concurrent saves must never leave unreadable JSON."""
    ws = Workspace(max_indexes=5)
    try:
        libs = [ws.loose_library(f"l{i}", {f"p{i}": H.PARTS["promoter_region"]})
                for i in range(5)]
        errors = []

        def worker():
            try:
                for _ in range(25):
                    ws.cache.get_feature_library_for_subset(libs[:2])
                    ws.cache.get_library_hash(libs[0])
                    ws.cache._save_metadata()
            except Exception as e:
                errors.append(e)

        threads = [threading.Thread(target=worker) for _ in range(8)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        assert not errors, errors
        with open(os.path.join(ws.dir, ".cache", "cache_metadata.json")) as f:
            json.load(f)
        leftovers = [f for f in os.listdir(os.path.join(ws.dir, ".cache"))
                     if f.endswith(".tmp")]
        assert not leftovers, leftovers
    finally:
        ws.close()


def test_concurrency_single_lock():
    """Both classes must guard the shared metadata with the same lock."""
    ws = Workspace()
    try:
        assert ws.cache._lock is ws.index._lock
    finally:
        ws.close()


def test_capacity_shipped_libraries_are_never_evicted():
    """assets/ libraries, once parsed, stay resident however many imports arrive.

    Registering them parses nothing (annotation reads the part store), so the
    test parses them itself; what it checks is that protection still holds
    for anything that does.
    """
    ws = Workspace()
    # These fixtures are loose files, not under remote/u/, so they land in the
    # public pool -- that is the cap to squeeze for this test.
    original = LC.DEFAULT_MAX_CACHED_PUBLIC
    LC.DEFAULT_MAX_CACHED_PUBLIC = 3
    try:
        for i in range(3):
            ws.local_library(f"L{i}", {f"L{i}": H.PARTS["promoter_region"]})
        ws.cache.preload_libraries(ws.assets)
        shipped = list(ws.cache._library_name_map.values())
        for path in shipped:
            ws.cache.get_feature_library(path)

        for i in range(10):
            path = ws.loose_library(f"imported{i}", {f"i{i}": H.PARTS["terminator_region"]})
            ws.cache.get_feature_library(path)

        resident = [p for p in shipped
                    if p in ws.cache._documents and p in ws.cache._feature_libraries]
        assert len(resident) == len(shipped), f"{len(resident)}/{len(shipped)} survived"
        assert len(ws.cache._public_lru) <= 3, len(ws.cache._public_lru)
    finally:
        LC.DEFAULT_MAX_CACHED_PUBLIC = original
        ws.close()


def test_cleanup_prunes_private_but_not_public():
    """The janitor must leave shared public downloads alone."""
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    try:
        pub = ws.cache.cache_remote_library_content(
            PUBLIC_URL, H.library_text({"pub": H.PARTS["promoter_region"]}),
            principal="u_alice")
        priv = ws.cache.cache_remote_library_content(
            ALICE_URL, H.library_text({"priv": H.PARTS["terminator_region"]}),
            principal="u_alice")
        stale = time.time() - 1000 * 3600
        for path in (pub, priv):
            ws.cache._metadata.libraries[os.path.abspath(path)].last_accessed = stale
            ws.forget_in_memory(path)
        ws.cache.prune_expired(ws.index, ttl_seconds=72 * 3600)
        assert os.path.exists(pub), "public download was pruned"
        assert not os.path.exists(priv), "private download survived the TTL"
    finally:
        ws.close()


def test_tenancy_deleting_a_public_library_keeps_the_shared_copy():
    """One user removing a public library must not evict it for everyone."""
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    try:
        pub = ws.cache.cache_remote_library_content(
            PUBLIC_URL, H.library_text({"pub": H.PARTS["promoter_region"]}),
            principal="u_alice")
        priv = ws.cache.cache_remote_library_content(
            ALICE_URL, H.library_text({"priv": H.PARTS["terminator_region"]}),
            principal="u_alice")
        assert not ws.cache.forget_remote_library(PUBLIC_URL, principal="u_alice",
                                                  index_manager=ws.index)
        assert os.path.exists(pub), "a user's delete removed the shared public copy"
        assert ws.cache.forget_remote_library(ALICE_URL, principal="u_alice",
                                              index_manager=ws.index)
        assert not os.path.exists(priv), "the owner could not delete a private library"
    finally:
        ws.close()


def test_cleanup_removes_index_with_its_library():
    """An index must not outlive the library it was built from."""
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    try:
        path = ws.cache.cache_remote_library_content(
            ALICE_URL, H.library_text({"p": H.PARTS["promoter_region"]}),
            principal="u_alice")
        key = ws.index._compute_index_key("blastn", [path])
        index_dir = ws.index._get_index_dir(key)
        index_dir.mkdir(parents=True, exist_ok=True)
        for ext in LC.IndexManager.INDEX_FILES["blast"]:
            (index_dir / f"index{ext}").write_text("x")
        now = time.time()
        ws.index._metadata.indexes[key] = LC.IndexInfo(
            "blastn", [ws.cache.get_library_hash(path)], key,
            str(index_dir / "index"), str(index_dir / "index.fasta"), now, now, [path])
        ws.index._access_order[key] = now

        ws.cache._metadata.libraries[os.path.abspath(path)].last_accessed = now - 1000 * 3600
        ws.forget_in_memory(path)
        removed = ws.cache.prune_expired(ws.index, ttl_seconds=72 * 3600)

        assert not os.path.exists(path)
        assert not index_dir.exists(), "index outlived its library"
        assert removed["indexes"] >= 1, removed
    finally:
        ws.close()


def test_cleanup_ages_out_only_private_indexes():
    """A stale public or shipped index must survive the TTL; a private one must not."""
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    try:
        stale = time.time() - 1000 * 3600

        def fake_index(path):
            key = ws.index._compute_index_key("blastn", [path])
            index_dir = ws.index._get_index_dir(key)
            index_dir.mkdir(parents=True, exist_ok=True)
            for ext in LC.IndexManager.INDEX_FILES["blast"]:
                (index_dir / f"index{ext}").write_text("x")
            ws.index._metadata.indexes[key] = LC.IndexInfo(
                "blastn", [ws.cache.get_library_hash(path)], key,
                str(index_dir / "index"), str(index_dir / "index.fasta"),
                stale, stale, [path])
            ws.index._access_order[key] = stale
            return index_dir

        public = fake_index(ws.cache.cache_remote_library_content(
            PUBLIC_URL, H.library_text({"pub": H.PARTS["promoter_region"]}),
            principal="u_alice"))
        shipped = fake_index(ws.local_library("shipped", {"s": H.PARTS["promoter_region"]}))
        private = fake_index(ws.cache.cache_remote_library_content(
            ALICE_URL, H.library_text({"priv": H.PARTS["terminator_region"]}),
            principal="u_alice"))

        assert ws.index.prune_expired(ttl_seconds=72 * 3600) == 1
        assert public.exists(), "a stale public index was aged out"
        assert shipped.exists(), "a stale shipped-library index was aged out"
        assert not private.exists(), "a stale private index survived the TTL"
    finally:
        ws.close()


def test_cleanup_missing_library_does_not_raise():
    """A stale index must degrade to 'invalid', not blow up a request."""
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    try:
        path = ws.cache.cache_remote_library_content(
            ALICE_URL, H.library_text({"p": H.PARTS["promoter_region"]}),
            principal="u_alice")
        key = ws.index._compute_index_key("blastn", [path])
        now = time.time()
        ws.index._metadata.indexes[key] = LC.IndexInfo(
            "blastn", ["stale"], key, "x", "y", now, now, [path])
        os.unlink(path)
        ws.forget_in_memory(path)
        ws.cache._hashes.pop(os.path.abspath(path), None)
        assert ws.index.has_index("blastn", [path]) is False
    finally:
        ws.close()


def test_cleanup_ages_by_use_not_by_download():
    """A library used today must survive even if downloaded long ago."""
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    try:
        path = ws.cache.cache_remote_library_content(
            ALICE_URL, H.library_text({"p": H.PARTS["promoter_region"]}),
            principal="u_alice")
        ws.cache._metadata.libraries[os.path.abspath(path)].last_accessed = time.time()
        old = time.time() - 1000 * 3600
        os.utime(path, (old, old))          # downloaded long ago
        ws.forget_in_memory(path)
        ws.cache.prune_expired(ws.index, ttl_seconds=72 * 3600)
        assert os.path.exists(path), "a library in daily use was pruned"
    finally:
        ws.close()




# ------------------------------- collection URI 只返回外壳时要退回 /sbol

COLLECTION_SHELL = """<?xml version="1.0" ?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:sbol="http://sbols.org/v2#">
  <sbol:Collection rdf:about="%s"><sbol:displayId>c</sbol:displayId></sbol:Collection>
</rdf:RDF>""" % ALICE_URL


def test_fetch_falls_back_to_sbol_endpoint():
    """A collection URI returning only the Collection must trigger the /sbol retry.

    SynBioHub serves the bare URI as just that object -- no members, no parts --
    which produced an empty FASTA and an unreadable makeblastdb failure.
    """
    ws = Workspace()
    seen = []
    full = H.library_text({"TP_promoter": H.PARTS["promoter_region"]})

    import requests as real_requests

    class Response:
        def __init__(self, text):
            self.text, self.status_code = text, 200

    def get(url, headers=None, timeout=None, **kw):
        seen.append(url)
        return Response(full if url.rstrip("/").endswith("/sbol") else COLLECTION_SHELL)

    LC.requests = types.SimpleNamespace(get=get, exceptions=real_requests.exceptions)
    try:
        text, status = ws.cache._fetch_library_sbol(ALICE_URL, "tok")
        assert status == 200
        assert ws.cache._has_parts(text), "fell back but still got no parts"
        assert len(seen) == 2, seen
        assert seen[1].endswith("/sbol"), seen
    finally:
        ws.close()


def test_fetch_does_not_retry_when_parts_are_present():
    """A URL that already returns parts must not cost a second request."""
    ws = Workspace()
    seen = []
    full = H.library_text({"TP_promoter": H.PARTS["promoter_region"]})

    import requests as real_requests

    class Response:
        def __init__(self, text):
            self.text, self.status_code = text, 200

    def get(url, headers=None, timeout=None, **kw):
        seen.append(url)
        return Response(full)

    LC.requests = types.SimpleNamespace(get=get, exceptions=real_requests.exceptions)
    try:
        text, status = ws.cache._fetch_library_sbol(ALICE_URL, "tok")
        assert ws.cache._has_parts(text)
        assert len(seen) == 1, seen
    finally:
        ws.close()


def test_fetch_reports_a_shell_that_stays_empty():
    """If even /sbol has no parts, hand it back so the caller can say why."""
    ws = Workspace()
    import requests as real_requests

    class Response:
        def __init__(self, text):
            self.text, self.status_code = text, 200

    LC.requests = types.SimpleNamespace(
        get=lambda url, **kw: Response(COLLECTION_SHELL),
        exceptions=real_requests.exceptions)
    try:
        text, status = ws.cache._fetch_library_sbol(ALICE_URL, "tok")
        assert status == 200
        assert not ws.cache._has_parts(text)
    finally:
        ws.close()


# ------------------------------- 分区改造之前留下的共享缓存要迁移掉

def test_fetch_recognises_parts_under_any_prefix():
    """A ComponentDefinition counts as a part whatever prefix it is written with."""
    for text in ['<sbol2:ComponentDefinition rdf:about="https://x/p/1">',
                 '<ComponentDefinition rdf:about="https://x/p/1">',
                 '<rdf:Description rdf:about="https://x/p/1"><rdf:type '
                 'rdf:resource="http://sbols.org/v2#ComponentDefinition"/></rdf:Description>']:
        assert LC.LibraryCache._has_parts(text), text
    assert not LC.LibraryCache._has_parts(COLLECTION_SHELL)


def test_fetch_no_parts_says_what_came_back():
    """The 'no parts' error names what the collection did contain."""
    attachments = "".join(
        f'<sbol:Attachment rdf:about="https://x/a{i}/1"><sbol:source rdf:resource="f"/></sbol:Attachment>'
        for i in range(2))
    text = COLLECTION_SHELL.replace("</rdf:RDF>", attachments + "</rdf:RDF>")
    assert LC.LibraryCache.describe_sbol_contents(text) == "2 Attachment, 1 Collection"
    assert LC.LibraryCache.describe_sbol_contents("<rdf:RDF/>") == "no SBOL objects"


def test_migration_removes_private_files_from_shared_area():
    """Private collections cached before partitioning must not linger.

    They landed in <cache>/remote/<hash>.xml regardless of owner. Nothing reads
    them there any more, and the janitor only scans remote/u/, so they would sit
    in the shared area forever holding private content.
    """
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    try:
        shared = ws.cache.cache_dir / "remote"
        shared.mkdir(parents=True, exist_ok=True)

        def legacy(name, uri, part):
            path = shared / name
            doc = sbol2.Document()
            cd = doc.componentDefinitions.create(part)
            cd.types = [sbol2.BIOPAX_DNA]
            seq = doc.sequences.create(part + "_seq")
            seq.elements = H.PARTS["promoter_region"]
            cd.sequences = [seq.identity]
            text = doc.writeString().replace(
                "<rdf:RDF", f'<!-- {uri} --><rdf:RDF', 1)
            # the URI the migration looks for is the first rdf:about
            text = text.replace("<sbol:ComponentDefinition rdf:about=\"",
                                f'<sbol:Collection rdf:about="{uri}"/>'
                                '<sbol:ComponentDefinition rdf:about="', 1)
            path.write_text(text)
            return path

        priv = legacy("aaaa.xml", ALICE_URL, "priv_part")
        pub = legacy("bbbb.xml", PUBLIC_URL, "pub_part")

        removed = ws.cache.migrate_shared_private_downloads()

        assert not priv.exists(), "private library left in the shared area"
        assert pub.exists(), "public library was removed"
        assert removed == 1, removed
    finally:
        ws.close()


def test_migration_is_idempotent():
    """Running it again on a clean cache must do nothing."""
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    try:
        assert ws.cache.migrate_shared_private_downloads() == 0
        assert ws.cache.migrate_shared_private_downloads() == 0
    finally:
        ws.close()


def test_update_retires_the_superseded_index():
    """Changing a library must retire the index built from its old content.

    The index key is a hash of the library content, so after an update the old
    key is never computed again -- the index becomes unreachable and would sit on
    disk until the LRU or the TTL got to it.
    """
    ws = Workspace(max_indexes=50)
    try:
        lib = ws.loose_library("lib", {"p1": H.PARTS["promoter_region"]})
        ws.cache.get_document(lib)

        key = ws.index._compute_index_key("blastn", [lib])
        index_dir = ws.index._get_index_dir(key)
        index_dir.mkdir(parents=True, exist_ok=True)
        for ext in LC.IndexManager.INDEX_FILES["blast"]:
            (index_dir / f"index{ext}").write_text("x")
        now = time.time()
        ws.index._metadata.indexes[key] = LC.IndexInfo(
            "blastn", [ws.cache.get_library_hash(lib)], key,
            str(index_dir / "index"), str(index_dir / "index.fasta"), now, now, [lib])
        ws.index._access_order[key] = now

        H.write_library(lib, {"p1": H.PARTS["promoter_region"],
                              "p2": H.PARTS["terminator_region"]})
        ws.cache.get_document(lib)          # detects the change

        assert not index_dir.exists(), "index built from the old content survived"
        assert key not in ws.index._metadata.indexes
    finally:
        ws.close()


def test_update_is_checked_for_public_libraries_too():
    """Public collections are re-checked upstream, not only private ones."""
    ws = Workspace()
    holder = stub_synbiohub({"body": H.library_text({"v1": H.PARTS["promoter_region"]}),
                             "calls": 0})
    try:
        path = ws.cache.cache_remote_library_content(
            PUBLIC_URL, holder["body"], principal="u_alice")
        assert "remote/u/" not in path.replace(os.sep, "/"), "public went to a partition"

        holder["body"] = H.library_text({"v1": H.PARTS["promoter_region"],
                                         "v2_new": H.PARTS["terminator_region"]})
        ws.cache._remote_checked[os.path.abspath(path)] = 0
        # a different user triggers it; the shared copy must still refresh
        ws.cache.materialize_remote_library(PUBLIC_URL, principal="u_bob")
        assert "v2_new" in H.part_names(
            ws.cache.get_feature_library_for_subset([path]))
    finally:
        ws.close()


def test_capacity_shipped_libraries_do_not_use_import_slots():
    """The shipped set must not compete with imports for the bounded slots."""
    ws = Workspace()
    try:
        for i in range(3):
            ws.local_library(f"L{i}", {f"L{i}": H.PARTS["promoter_region"]})
        ws.cache.preload_libraries(ws.assets)
        shipped = list(ws.cache._library_name_map.values())
        assert all(p in ws.cache._protected for p in shipped)
        assert not any(p in ws.cache._public_lru or p in ws.cache._private_lru
                       for p in shipped), \
            "a shipped library is taking an LRU slot"
    finally:
        ws.close()


def test_capacity_public_pool_is_not_evicted_by_private_imports():
    """A shared public library must not lose its slot to one user's imports.

    With a single LRU they competed on equal terms and public always lost: a few
    users importing private libraries evicted every public one, and each eviction
    is paid back by every user who needs it, not just the importer.
    """
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    saved = (LC.DEFAULT_MAX_CACHED_PUBLIC, LC.DEFAULT_MAX_CACHED_PRIVATE,
             LC.DEFAULT_MAX_CACHED_PER_USER)
    LC.DEFAULT_MAX_CACHED_PUBLIC = 4
    LC.DEFAULT_MAX_CACHED_PRIVATE = 12
    LC.DEFAULT_MAX_CACHED_PER_USER = 3
    try:
        public_paths = []
        for i in range(3):
            url = f"https://synbiohub.org/public/Pub{i}/Pub{i}_collection/1"
            path = ws.cache.cache_remote_library_content(
                url, H.library_text({f"P{i}": H.PARTS["promoter_region"]}),
                principal="u_alice")
            ws.cache.get_feature_library(path)
            public_paths.append(path)

        for user in range(4):
            for j in range(5):
                url = f"https://synbiohub.org/user/user{user}/P{j}/P{j}_collection/1"
                path = ws.cache.cache_remote_library_content(
                    url, H.library_text({f"X{user}_{j}": H.PARTS["terminator_region"]}),
                    principal=f"u_user{user}")
                ws.cache.get_feature_library(path)

        still = [p for p in public_paths if os.path.abspath(p) in ws.cache._documents]
        assert len(still) == 3, f"{len(still)}/3 public libraries survived"
    finally:
        (LC.DEFAULT_MAX_CACHED_PUBLIC, LC.DEFAULT_MAX_CACHED_PRIVATE,
         LC.DEFAULT_MAX_CACHED_PER_USER) = saved
        ws.close()


def test_capacity_one_user_cannot_flush_another():
    """A per-principal quota, so a busy account trims itself, not its neighbours."""
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    saved = (LC.DEFAULT_MAX_CACHED_PRIVATE, LC.DEFAULT_MAX_CACHED_PER_USER)
    LC.DEFAULT_MAX_CACHED_PRIVATE = 12
    LC.DEFAULT_MAX_CACHED_PER_USER = 3
    try:
        for user in range(4):
            for j in range(5):
                url = f"https://synbiohub.org/user/user{user}/P{j}/P{j}_collection/1"
                path = ws.cache.cache_remote_library_content(
                    url, H.library_text({f"X{user}_{j}": H.PARTS["promoter_region"]}),
                    principal=f"u_user{user}")
                ws.cache.get_feature_library(path)

        from collections import Counter
        held = Counter(ws.cache._principal_of_path(p) for p in ws.cache._private_lru)
        assert all(n <= 3 for n in held.values()), held
        assert len(held) == 4, f"a user was flushed entirely: {held}"
        assert len(ws.cache._private_lru) <= 12
    finally:
        (LC.DEFAULT_MAX_CACHED_PRIVATE, LC.DEFAULT_MAX_CACHED_PER_USER) = saved
        ws.close()


def test_capacity_principal_is_read_from_the_path():
    """Pool membership comes from the cache layout, not a threaded-through arg."""
    ws = Workspace()
    try:
        private = str(ws.cache._remote_cache_path(ALICE_URL, "u_alice")[1])
        public = str(ws.cache._remote_cache_path(PUBLIC_URL, "u_alice")[1])
        assert ws.cache._principal_of_path(os.path.abspath(private)) == "u_alice"
        assert ws.cache._principal_of_path(os.path.abspath(public)) is None
        assert ws.cache._principal_of_path("/some/assets/local.xml") is None
    finally:
        ws.close()


def test_tenancy_subset_cache_cannot_cross_users():
    """The merged-library cache must not let one user reach another's parts.

    Its isolation is *derived*, not enforced separately: the key is the set of
    library paths, and those are already partitioned by principal, so two users
    naming the same private URL get different paths and therefore different
    entries. That makes this a regression test for the partitioning as much as
    for the cache -- if _remote_cache_path ever stopped partitioning, this cache
    would silently start sharing private parts.
    """
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    try:
        same_url = "https://synbiohub.org/user/shared_name/Lib/Lib_collection/1"
        alice = ws.cache.cache_remote_library_content(
            same_url, H.library_text({"ALICE_SECRET": H.PARTS["promoter_region"]}),
            principal="u_alice")
        bob = ws.cache.cache_remote_library_content(
            same_url, H.library_text({"BOB_SECRET": H.PARTS["terminator_region"]}),
            principal="u_bob")
        public = ws.cache.cache_remote_library_content(
            PUBLIC_URL, H.library_text({"SHARED": H.PARTS["cds_region"]}),
            principal="u_alice")

        alice_only = ws.cache.get_feature_library_for_subset([alice])
        bob_only = ws.cache.get_feature_library_for_subset([bob])
        assert H.part_names(alice_only) == ["ALICE_SECRET"]
        assert H.part_names(bob_only) == ["BOB_SECRET"]
        assert alice_only is not bob_only

        # the realistic shape: each user's own private library plus a shared one
        alice_mix = H.part_names(ws.cache.get_feature_library_for_subset([public, alice]))
        bob_mix = H.part_names(ws.cache.get_feature_library_for_subset([public, bob]))
        assert alice_mix == ["ALICE_SECRET", "SHARED"], alice_mix
        assert bob_mix == ["BOB_SECRET", "SHARED"], bob_mix

        # and a purely public request is still shared, not duplicated per user
        assert (ws.cache.get_feature_library_for_subset([public])
                is ws.cache.get_feature_library_for_subset([public]))
    finally:
        ws.close()


# ------------------------------------------------------------------ runner

def test_concurrency_refresh_write_is_atomic():
    """A reader must never catch a cached library half-written.

    The freshness check deliberately runs outside the cache lock -- it makes a
    network call -- so its write races with any thread parsing the same path.
    Path.write_text truncates first, which is exactly the window that hands a
    reader a truncated document.
    """
    ws = Workspace()
    try:
        target = pathlib.Path(ws.dir) / "racy.xml"
        old = "<a>" + "0" * 400000 + "</a>"
        new = "<b>" + "1" * 400000 + "</b>"
        target.write_text(old, encoding="utf-8")

        stop = threading.Event()
        bad = []

        def writer():
            payloads = (old, new)
            i = 0
            while not stop.is_set():
                ws.cache._atomic_write_text(target, payloads[i % 2])
                i += 1

        def reader():
            while not stop.is_set():
                try:
                    seen = target.read_text(encoding="utf-8")
                except OSError as e:
                    bad.append(f"read failed: {e}")
                    return
                if seen not in (old, new):
                    bad.append(f"partial read: {len(seen)} chars, "
                               f"starts {seen[:3]!r} ends {seen[-3:]!r}")
                    return

        threads = [threading.Thread(target=writer)]
        threads += [threading.Thread(target=reader) for _ in range(4)]
        [t.start() for t in threads]
        time.sleep(1.0)
        stop.set()
        [t.join(5) for t in threads]

        assert not bad, bad[0]
        leftovers = [f for f in os.listdir(ws.dir) if f.endswith(".tmp")]
        assert not leftovers, f"temp files left behind: {leftovers}"
    finally:
        ws.close()


def test_concurrency_shared_document_is_not_patched_after_publish():
    """A cached Document must not change when a FeatureLibrary is built over it.

    FeatureLibrary adds a ComponentDefinition for each Sequence nothing refers
    to. Done to a shared Document, that races Document.find in another request
    ("dictionary changed size during iteration"), so it has to happen before
    the Document is handed out.
    """
    ws = Workspace()
    try:
        sbol2.setHomespace("https://example.org")
        source = sbol2.Document()
        cd = sbol2.ComponentDefinition("part", sbol2.BIOPAX_DNA, "1")
        seq = sbol2.Sequence("part_seq", H.PARTS["promoter_region"], sbol2.SBOL_ENCODING_IUPAC)
        source.addSequence(seq)
        cd.sequences = [seq.identity]
        source.addComponentDefinition(cd)
        source.addSequence(sbol2.Sequence("orphan_seq", "ACGTACGTACGTACGTACGT",
                                          sbol2.SBOL_ENCODING_IUPAC))
        path = os.path.join(ws.assets, "orphan.xml")
        source.write(path)

        doc = ws.cache.get_document(path)
        before = len(doc.SBOLObjects)
        LC.FeatureLibrary([doc])
        assert len(doc.SBOLObjects) == before, "a FeatureLibrary build mutated the shared Document"
        assert ws.cache.get_feature_library(path) is not None
    finally:
        ws.close()


def test_concurrency_index_is_pinned_before_it_is_built():
    """The pin has to be takeable before the index exists.

    app.py enters pin_index and only then calls get_or_create_index. Taking the
    paths first and pinning afterwards leaves a window in which another
    request's build can rmtree the directory this one is about to read. That
    ordering only works if pin_index can name an index that is not on disk yet
    and lands on the same key the build will use.
    """
    ws = Workspace(max_indexes=1)
    stub = stub_index_build().__enter__()
    try:
        lib = ws.loose_library("lib", {"p": H.PARTS["promoter_region"]})
        other = ws.loose_library("other", {"q": H.PARTS["cds_region"]})
        key = ws.index._compute_index_key("blastn", [lib])

        with ws.index.pin_index("blastn", [lib]):
            assert ws.index._pinned.get(key), "pin did not register before the build"
            ws.index.get_or_create_index("blastn", [lib])
            assert key in ws.index._access_order, "build used a different key"
            # max_indexes=1, so this second build forces an eviction round
            ws.index.get_or_create_index("blastn", [other])
            assert key in ws.index._access_order, "pinned index evicted mid-alignment"
            assert os.path.isdir(str(ws.index._get_index_dir(key))), \
                "pinned index directory was removed"

        assert not ws.index._pinned.get(key), "pin outlived the block"
    finally:
        stub.__exit__()
        ws.close()


def test_flashtext_index_is_the_library_fasta():
    """FlashText's index is the library FASTA alone, with no index tool run.

    part-store's FlashText builds its trie from the FASTA at run time, so the
    IndexManager must not shell out to bwa/makeblastdb for it, must count the
    FASTA as a complete index, and must hand back a FASTA the matcher finds
    the library's parts in.
    """
    from sequences_to_features.FlashTextMatcher import FlashTextMatcher
    ws = Workspace()
    # From __dict__, so a staticmethod is restored as one.
    original = LC.FeatureExtractor.__dict__["build_index"]

    def no_index_tool(*args, **kwargs):
        raise AssertionError("FlashText ran an index tool")

    LC.FeatureExtractor.build_index = staticmethod(no_index_tool)
    try:
        lib = ws.loose_library("lib", {"p": H.PARTS["promoter_region"]})
        prefix, fasta = ws.index.get_or_create_index("FlashText", [lib])
        assert os.path.isfile(fasta), "no library FASTA was written"
        assert ws.index.has_index("FlashText", [lib]), "FASTA alone not counted as an index"

        inline, rc = FlashTextMatcher(fasta, 14).extract_matches(H.test_part_sequence())
        found = {f.identity.split("/")[-2] for features, _s, _e in inline + rc for f in features}
        assert found == {"p"}, f"matcher found {found} in the FASTA"

        os.remove(fasta)
        assert not ws.index.has_index("FlashText", [lib]), "index without its FASTA counted as valid"
    finally:
        LC.FeatureExtractor.build_index = original
        ws.close()


def test_part_store_annotation_parses_no_library():
    """Registering, importing, indexing and reading parts must not build a
    pySBOL2 Document for any library.

    That is the whole memory saving of the part store: a parsed library costs
    ~18x its XML, while an index build streams the XML and a run loads only
    the parts its hits name.
    """
    from sequences_to_features.PartStore import PartStore, StoreFeatureLibrary
    ws = Workspace()
    stub_synbiohub({"body": "", "calls": 0})
    try:
        shipped = ws.local_library("shipped", {"p": H.PARTS["promoter_region"]})
        ws.cache.preload_libraries(ws.assets)
        imported = ws.cache.cache_remote_library_content(
            PUBLIC_URL, H.library_text({"t": H.PARTS["terminator_region"]}),
            principal="u_alice")
        libs = [os.path.abspath(shipped), imported]

        prefix, fasta = ws.index.get_or_create_index("FlashText", libs)
        store = PartStore(LC.part_store_path(prefix))
        try:
            parts = StoreFeatureLibrary(store)
            features = {f.identity.split("/")[-2]: f for f in parts.features}
            assert set(features) == {"p", "t"}, sorted(features)
            assert parts.max_feature_length() == max(len(f.nucleotides) for f in features.values())
            hit = parts.get_definition(features["p"].identity)
            assert hit is not None and hit.displayId == "p"
        finally:
            store.close()

        assert os.path.isfile(LC.protein_fasta_path(prefix)), "no protein FASTA for Prokka"
        assert not ws.cache._documents, \
            f"parsed into memory: {[os.path.basename(p) for p in ws.cache._documents]}"
        assert not ws.cache._feature_libraries and not ws.cache._subset_feature_libraries
    finally:
        ws.close()


def test_index_without_its_part_store_is_rebuilt():
    """An index directory written before the part store (or with it deleted)
    must not count as an index: annotation would fail to open the store."""
    ws = Workspace()
    try:
        lib = ws.loose_library("lib", {"p": H.PARTS["promoter_region"]})
        with stub_index_build():
            prefix, _fasta = ws.index.get_or_create_index("blastn", [lib])
            assert ws.index.has_index("blastn", [lib])
            os.remove(LC.part_store_path(prefix))
            assert not ws.index.has_index("blastn", [lib]), "index without a part store counted"
            ws.index.get_or_create_index("blastn", [lib])
            assert os.path.isfile(LC.part_store_path(prefix)), "rebuild wrote no part store"
    finally:
        ws.close()


def test_algorithms_share_one_part_store():
    """Indexes over the same libraries share their FASTA files and part store.

    They depend only on the libraries, so a second algorithm's index must link
    the first one's in instead of building them again, and evicting the first
    must leave the second whole.
    """
    from sequences_to_features.PartStore import PartStore
    ws = Workspace()
    saved = (LC.PartStore, LC.FeatureExtractor)
    try:
        lib = ws.loose_library("lib", {"p": H.PARTS["promoter_region"]})
        first, _ = ws.index.get_or_create_index("FlashText", [lib])

        class NoBuild:
            @staticmethod
            def build(*args, **kwargs):
                raise AssertionError("rebuilt the part store instead of sharing it")

        class FakeBwa:
            @staticmethod
            def build_index(fasta, prefix, tool):
                for ext in LC.IndexManager.INDEX_FILES["bwa"]:
                    with open(prefix + ext, "w") as f:
                        f.write("idx")

        LC.PartStore, LC.FeatureExtractor = NoBuild, FakeBwa
        second, _ = ws.index.get_or_create_index("bwa", [lib])
        LC.PartStore, LC.FeatureExtractor = saved

        assert first != second
        for a, b in zip(LC.library_build_paths(first), LC.library_build_paths(second)):
            assert os.stat(a).st_ino == os.stat(b).st_ino, f"{os.path.basename(b)} is a copy"

        ws.index._remove_index(ws.index._compute_index_key("FlashText", [lib]))
        assert ws.index.has_index("bwa", [lib]), "evicting one index broke the other"
        store = PartStore(LC.part_store_path(second))
        store.close()
    finally:
        LC.PartStore, LC.FeatureExtractor = saved
        ws.close()


def annotate_request(ws, sbol_text, libraries, algorithm="FlashText"):
    """POST /api/annotateSequence to the app, served from this workspace's
    caches. Returns (HTTP status, JSON body)."""
    import app as A
    A.library_cache, A.index_manager = ws.cache, ws.index
    # setup() would open ./.cache and register the shipped libraries.
    A.app._got_first_request = True
    response = A.app.test_client().post("/api/annotateSequence", json={
        "completeSbolContent": sbol_text, "partLibraries": libraries,
        "cleanDocument": False, "algorithm": algorithm})
    return response.status_code, response.get_json()


def design_document(designs, existing_part=None, existing_range=(1, 10)):
    """SBOL text with one ComponentDefinition per {name: sequence}. With
    existing_part, the first design already has an annotation of that part
    at existing_range, inline, as a file from SynBioHub does."""
    doc = sbol2.Document()
    for i, (name, elements) in enumerate(designs.items()):
        cd = doc.componentDefinitions.create(name)
        cd.types = [sbol2.BIOPAX_DNA]
        seq = doc.sequences.create(name + "_seq")
        seq.elements = elements
        cd.sequences = [seq.identity]
        if i == 0 and existing_part:
            comp = cd.components.create("existing_comp")
            comp.definition = existing_part
            anno = cd.sequenceAnnotations.create("existing_anno")
            anno.component = comp.identity
            loc = anno.locations.createRange("existing_loc")
            loc.start, loc.end = existing_range
            loc.orientation = sbol2.SBOL_ORIENTATION_INLINE
    return doc.writeString()


def annotated_parts(sbol_text):
    """{design displayId: sorted [(part name, start, end)]} of an annotated document."""
    doc = sbol2.Document()
    doc.readString(sbol_text)
    referenced = {c.definition for cd in doc.componentDefinitions for c in cd.components}
    designs = {}
    for cd in doc.componentDefinitions:
        if cd.identity in referenced:
            continue
        found = []
        for anno in cd.sequenceAnnotations:
            part = cd.components.get(anno.component).definition.split("/")[-2] \
                if anno.component else None
            for loc in anno.locations:
                found.append((part, loc.start, loc.end))
        designs[cd.displayId] = sorted(found, key=str)
    return designs


def test_flashtext_index_has_a_fasta_per_library():
    """A FlashText index holds each library's FASTA on its own, so each can
    have a trie of its own, and is incomplete without any of them."""
    from sequences_to_features.FlashTextMatcher import read_fasta
    ws = Workspace()
    try:
        lib_a = ws.loose_library("a", {"p": H.PARTS["promoter_region"]})
        lib_b = ws.loose_library("b", {"t": H.PARTS["terminator_region"]})
        libs = [lib_b, lib_a]
        prefix, _fasta = ws.index.get_or_create_index("FlashText", libs)
        fastas = LC.flashtext_fasta_paths(prefix, len(libs))
        names = [{identity.split("/")[-2] for identity, _seq in read_fasta(f)} for f in fastas]
        # In sorted library order, whatever order they were selected in.
        assert names == [{"p"}, {"t"}], names
        os.remove(fastas[1])
        assert not ws.index.has_index("FlashText", libs), "index missing a library's FASTA counted"
    finally:
        ws.close()


def test_flashtext_finds_overlapping_parts_of_different_libraries():
    """FlashText resumes after the longest keyword at each position, so one
    trie over both libraries would report only the first of two parts that
    overlap. Each library's trie reports its own; a part in both libraries is
    annotated once."""
    ws = Workspace()
    seq = H.test_part_sequence()
    try:
        shared = H.PARTS["terminator_region"]
        lib_a = ws.loose_library("a", {"a": seq[0:60], "t": shared})
        lib_b = ws.loose_library("b", {"b": seq[55:120], "t": shared})
        code, body = annotate_request(ws, design_document({"target": seq}), [lib_a, lib_b])
        assert code == 200, body
        found = annotated_parts(body["annotations"][0][0])["target"]
        assert [p for p, _s, _e in found] == ["a", "b", "t"], found
    finally:
        ws.close()


def test_flashtext_keeps_the_document():
    """FlashText annotates the document as it came: an annotation the file
    already had is kept, and every design in it is annotated, not only the
    first."""
    ws = Workspace()
    seq = H.test_part_sequence()
    try:
        lib = ws.loose_library("lib", {"p": H.PARTS["promoter_region"],
                                       "t": H.PARTS["terminator_region"]})
        text = design_document({"target": seq, "second": seq[1590:1700]},
                               existing_part="https://example.org/external/1")
        code, body = annotate_request(ws, text, [lib])
        assert code == 200, body
        designs = annotated_parts(body["annotations"][0][0])
        assert set(designs) == {"target", "second"}, designs
        assert ("external", 1, 10) in designs["target"], designs["target"]
        assert {p for p, _s, _e in designs["target"]} == {"external", "p", "t"}, designs["target"]
        assert [p for p, _s, _e in designs["second"]] == ["t"], designs["second"]
    finally:
        ws.close()


def test_flashtext_annotates_a_design_named_like_a_variant():
    """A design whose name ends in _v and a number is still annotated:
    only what the document references marks a part, not its name."""
    ws = Workspace()
    seq = H.test_part_sequence()
    try:
        lib = ws.loose_library("lib", {"p": H.PARTS["promoter_region"],
                                       "t": H.PARTS["terminator_region"]})
        text = design_document({"target_v2": seq})
        code, body = annotate_request(ws, text, [lib])
        assert code == 200, body
        designs = annotated_parts(body["annotations"][0][0])
        assert {p for p, _s, _e in designs["target_v2"]} == {"p", "t"}, designs
    finally:
        ws.close()


def test_flashtext_returns_a_document_with_no_sequence_unchanged():
    """With nothing to annotate FlashText returns the document, not a 500."""
    ws = Workspace()
    try:
        lib = ws.loose_library("lib", {"p": H.PARTS["promoter_region"]})
        doc = sbol2.Document()
        doc.componentDefinitions.create("no_sequence")
        code, body = annotate_request(ws, doc.writeString(), [lib])
        assert code == 200, body
        assert annotated_parts(body["annotations"][0][0]) == {"no_sequence": []}
    finally:
        ws.close()


def test_annotation_reports_a_library_it_cannot_load():
    """Every algorithm must say a selected library could not be loaded, not
    annotate without it."""
    ws = Workspace()
    try:
        lib = ws.loose_library("lib", {"p": H.PARTS["promoter_region"]})
        missing = os.path.join(ws.dir, "missing.xml")
        for algorithm in ("FlashText", "BLASTN", "BWA", "Minimap2"):
            code, body = annotate_request(ws, design_document({"target": H.test_part_sequence()}),
                                          [lib, missing], algorithm=algorithm)
            assert code == 400, (algorithm, code, body)
            assert "missing.xml" in body["error_message"], (algorithm, body)
    finally:
        ws.close()


def test_flashtext_does_not_annotate_a_part_twice():
    """FlashText keeps the document's annotations, so running it on its own
    output must not mark each part again, nor mark a part where the file
    already has it."""
    ws = Workspace()
    seq = H.test_part_sequence()
    try:
        lib = ws.loose_library("lib", {"p": H.PARTS["promoter_region"],
                                       "t": H.PARTS["terminator_region"]})
        code, body = annotate_request(ws, design_document({"target": seq}), [lib])
        assert code == 200, body
        first = body["annotations"][0][0]
        once = annotated_parts(first)["target"]
        assert [p for p, _s, _e in once] == ["p", "t"], once

        code, body = annotate_request(ws, first, [lib])
        assert code == 200, body
        again = annotated_parts(body["annotations"][0][0])["target"]
        assert again == once, again

        # The file already has p where FlashText finds it, under Component
        # and annotation identities of its own.
        doc = sbol2.Document()
        doc.readString(first)
        target = doc.getComponentDefinition(
            [cd.identity for cd in doc.componentDefinitions if cd.displayId == "target"][0])
        p_identity = [c.definition for c in target.components if c.definition.split("/")[-2] == "p"][0]
        text = design_document({"target": seq}, existing_part=p_identity, existing_range=(1, 60))
        code, body = annotate_request(ws, text, [lib])
        assert code == 200, body
        found = annotated_parts(body["annotations"][0][0])["target"]
        assert [p for p, _s, _e in found] == ["p", "t"], found
    finally:
        ws.close()


def test_library_with_a_sequence_over_10_mb_is_usable():
    """lxml refuses a text node over 10 MB unless told otherwise, and a long
    sequence's elements are one. The import must keep such a library."""
    ws = Workspace()
    try:
        text = H.library_text({"long": "acgt" * 2_700_000})
        path = ws.cache.cache_remote_library_content(PUBLIC_URL, text)
        assert path and os.path.isfile(path), "library with a long sequence was dropped"
    finally:
        ws.close()


def main():
    pattern = sys.argv[1] if len(sys.argv) > 1 else ""
    tests = [(name, fn) for name, fn in sorted(globals().items())
             if name.startswith("test_") and callable(fn) and pattern in name]
    if not tests:
        print(f"No test matches {pattern!r}")
        return 1

    passed, failed = [], []
    for name, fn in tests:
        label = name[len("test_"):].replace("_", " ")
        try:
            fn()
            passed.append(name)
            print(f"  PASS  {label}")
        except Exception:
            failed.append(name)
            print(f"  FAIL  {label}")
            print("        " + traceback.format_exc().strip().replace("\n", "\n        "))

    print(f"\n{len(passed)} passed, {len(failed)} failed")
    if failed:
        print("Failed: " + ", ".join(failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
