import { useEffect, useState } from 'react'
import { ImageViewer } from '../ui/ImageViewer.js'

/** A local file stays previewable until its row is removed. */
export function LocalImage({ file }: { file: File }) {
  const [url, setUrl] = useState('')
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const next = URL.createObjectURL(file)
    setUrl(next)
    return () => URL.revokeObjectURL(next)
  }, [file])
  if (!url) return null
  return <>
    <button className="attachment-image local-image" type="button" title={`Open ${file.name}`} onClick={() => setOpen(true)}><img src={url} alt={file.name} /></button>
    {open && <ImageViewer src={url} name={file.name} onClose={() => setOpen(false)} />}
  </>
}
