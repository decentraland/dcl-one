# Explorer publishes native asset cache entries in the background

Accepted on 2026-12-05.

## Context

Explorer can hand a verified download to an asset loader as soon as the bytes are
available. Writing and synchronizing the disk cache copy can take longer than the
loader needs to wait.

## Decision

Native Explorer delivers verified asset bytes while a bounded background writer
populates the disk cache. The writer limits concurrent I/O, pending jobs, and the
total bytes retained by those jobs, so slow storage cannot hold unbounded memory.
A download the writer has no room for writes its cache entry itself before it
returns its bytes: a full writer slows downloads instead of dropping writes. A
write that fails is logged, and the download still returns its bytes. If the
process exits before a pending write ends, a later load fetches the asset again.

Code that reads a cache entry a download filled, or replaces it, goes through
`IpfsIo::read_cached` and `IpfsIo::cache_bytes`. `read_cached` answers from the
pending bytes until the file is published. The image processor reads its input
and writes its processed copy this way. A reader that opens the cache file of a
download itself can find it missing. A direct `cache_bytes` write returns after
its file is published, so the asset server loads the processed copy by its path.

Each write synchronizes its staging file before it atomically publishes it.
Publication and eviction of one cache key run one at a time, also when the caller
drops the operation part-way. An eviction or a direct `cache_bytes` write ends
the pending background writes of its key, so a pending background write cannot
replace the bytes of a direct write or bring back an evicted entry. A direct write
does this after its own file is in place: a direct write that fails leaves the
pending write. The write a download makes itself when the writer is full is such
a direct write, so the pending older version of a URL stays readable until the
newer file is in place.

A direct write always wins over the background writes of its key. It also ends a
background write that was queued after the direct write started, and it replaces
an entry that a background write published before it. When two downloads of one
URL overlap and the older one makes the direct write, the entry can keep the
older bytes until the URL is downloaded again. Entries under a content hash are
not affected, because their bytes are the same.

Windows denies the rename while another program holds the entry open without
delete sharing. The write then fails and the entry keeps its bytes. No write goes
into an entry in place, so a reader never finds a partial entry. A download logs
the failure, and the image processor counts its copy as not written.

Cache trimming at exit closes publication and does not wait for pending writes. It
waits for a rename that is in progress, and it lists and removes files on the
calling thread. The name of a staging file carries a random number of the process
that made it. The trim removes the staging files of its own process, and a write
that reaches publication after the trim publishes nothing: `cache_bytes` returns
that it wrote nothing, and the image processor counts such a copy as not written.
A staging file of a process that exits during a write stays in the cache folder.
The trim of a later process removes it by age, as a cache file, when the cache is
over its size.

Web Explorer uses its existing browser cache path.
