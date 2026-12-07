import type { Deck } from '@yoda/shared'

/**
 * Object URLs for the topic image files a deck's slides show (fetched with the bearer token, never a token in a URL);
 * revoked when the page goes. A file that fails to load shows as a placeholder.
 */
export function useDeckImages(deck: Ref<Pick<Deck, 'slides'> | null>) {
  const { fetchBlob } = useUpload()
  const images = ref<Record<string, string>>({})
  const asked = new Set<string>()
  watch(
    () => deck.value?.slides.map(s => s.image?.attachmentId).filter((x): x is string => !!x) ?? [],
    async (ids) => {
      for (const id of ids) {
        if (asked.has(id)) continue
        asked.add(id)
        try {
          images.value = { ...images.value, [id]: URL.createObjectURL(await fetchBlob(id)) }
        } catch {
          // Placeholder: the file may have been removed or is not visible.
        }
      }
    },
    { immediate: true },
  )
  onBeforeUnmount(() => {
    for (const url of Object.values(images.value)) URL.revokeObjectURL(url)
  })
  return images
}
