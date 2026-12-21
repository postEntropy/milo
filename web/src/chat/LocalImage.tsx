import { useEffect, useMemo, useState } from 'react'
import { ImageViewer } from '../ui/ImageViewer.js'

/** A single local file stays previewable until its row is removed. */
export function LocalImage({ file }: { file: File }) {
  const [url, setUrl] = useState('')
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const next = URL.createObjectURL(file)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [file])
  if (!url) return null
  return (
    <>
      <button className="attachment-image local-image" type="button" title={`Open ${file.name}`} onClick={() => setOpen(true)}>
        <img src={url} alt={file.name} />
      </button>
      {open && <ImageViewer src={url} name={file.name} onClose={() => setOpen(false)} />}
    </>
  )
}

/** Local files stay previewable together as a carousel until the row is replaced. */
export function LocalImages({ files }: { files: File[] }) {
  const [openIndex, setOpenIndex] = useState<number | null>(null)
  const urls = useMemo(() => files.map((file) => URL.createObjectURL(file)), [files])

  useEffect(() => {
    return () => {
      for (const url of urls) URL.revokeObjectURL(url)
    }
  }, [urls])

  if (files.length === 0) return null
  const items = files.map((file, idx) => ({ src: urls[idx] ?? '', name: file.name })).filter((entry) => entry.src)

  return (
    <div className="attachments">
      {files.map((file, idx) => {
        const src = urls[idx]
        if (!src) return null
        return (
          <button
            key={`${file.name}-${file.size}-${file.lastModified}`}
            className="attachment-image local-image"
            type="button"
            title={`Open ${file.name}`}
            onClick={() => setOpenIndex(idx)}
          >
            <img src={src} alt={file.name} />
          </button>
        )
      })}
      {openIndex !== null && (
        <ImageViewer items={items} initialIndex={openIndex} onClose={() => setOpenIndex(null)} />
      )}
    </div>
  )
}
