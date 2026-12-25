/** A size in MB as people read it: `820 MB`, `4.2 GB`, `1.3 TB`. */
export function diskSize(mb: number): string {
  if (mb < 1) return mb > 0 ? '< 1 MB' : '0 MB'
  if (mb < 1000) return `${Math.round(mb)} MB`
  const gb = mb / 1024
  if (gb < 1000) return `${gb < 100 ? Math.round(gb * 10) / 10 : Math.round(gb)} GB`
  return `${Math.round((gb / 1024) * 10) / 10} TB`
}
/** A size in bytes, down to the byte: a small file must not read as nothing. */
export function byteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1_048_576) return `${Math.round(bytes / 1024)} KB`
  return diskSize(bytes / 1_048_576)
}
