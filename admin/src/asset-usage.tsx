import { useEffect, useState } from "react"
import { Link } from "react-router"
import { MediaError, type UsagePage } from "./media-api"
import { useResolvedEntries } from "./entry-ref-picker"
import { entryDisplayTitle, type EntriesClient } from "./entries-api"
import { useMedia } from "./media-preview"

export function AssetUsage({ id, entries }: { id: string, entries: EntriesClient }) {
  const media = useMedia()
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<UsagePage>()
  const sources = useResolvedEntries(entries, page?.items.map(item => item.source_entry_id) ?? [])
  const [error, setError] = useState("")
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setPage(undefined)
    setError("")
    media.getUsage(id, offset, controller.signal).then(result => {
      if (!controller.signal.aborted) setPage(result)
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof MediaError ? err.message : "Could not load usage.")
    })
    return () => controller.abort()
  }, [id, media, offset, refresh])

  return <section aria-label="Active usage" className="asset-usage">
    <div className="media-meta-head">
      <h3>Active usage</h3>
      <button type="button" onClick={() => { setOffset(0); setRefresh(v => v + 1) }}>Refresh usage</button>
    </div>
    {error ? <p role="alert">{error}</p> : !page ? <p role="status">Loading usage…</p> : <>
      {page.items.length ? <>
        <p>Archive blocked. Remove or replace draft references and republish or withdraw any live references.</p>
        <ul>{page.items.map(item => {
          const source = sources[item.source_entry_id]
          return <li key={JSON.stringify([item.source_revision_id, item.field_path])}>
            <Link to={`/entries/${encodeURIComponent(item.source_entry_id)}/edit`}>
              {source ? entryDisplayTitle(source) : "Entry"}
            </Link>
            <div><code>{item.source_entry_id}</code></div>
            <div>{[item.in_draft && "Draft", item.in_published && "Published"].filter(Boolean).join(" + ")}</div>
            <code>{item.field_path}</code>
          </li>
        })}</ul>
      </> : <p>No visible references on this page. Other Entries may still block archive.</p>}
      <div className="media-inspector-actions">
        {offset > 0 && <button type="button" onClick={() => setOffset(offset - 10)}>Previous uses</button>}
        {page.has_more && <button type="button" onClick={() => setOffset(offset + 10)}>More uses</button>}
      </div>
    </>}
  </section>
}
