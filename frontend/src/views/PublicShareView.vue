<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ChevronLeft, ChevronRight, Download, Link2Off, Lock, X } from '@lucide/vue'
import UiButton from '@/components/ui/UiButton.vue'
import UiEmptyState from '@/components/ui/UiEmptyState.vue'
import PublicShareTile from '@/components/share/PublicShareTile.vue'
import { usePublicShare } from '@/composables/usePublicShare'
import { saveBlob } from '@/lib/export/sink'
import { MSG } from '@/lib/messages'

/**
 * Public, logged-out viewer for a view-only share link (`/s/:token#k=<key>`). No app
 * chrome, no login prompts. The key is read from the fragment, which browsers never send
 * to the server; the page also sets a no-referrer policy so the URL is not leaked onwards.
 */
const route = useRoute()
const token = String(route.params.token ?? '')
const share = usePublicShare(token, window.location.hash)
const { status, photos, total, expiresAt, hasMore, isLoadingMore } = share

const openIndex = ref<number | null>(null)
const openPhoto = computed(() => (openIndex.value === null ? null : photos.value[openIndex.value]))
const fullUrl = ref<string | null>(null)
const previewUrl = ref<string | null>(null)
const isDownloading = ref(false)
const downloadError = ref(false)

let addedMeta: HTMLMetaElement[] = []
const previousTitle = document.title

function addMeta(name: string, content: string) {
  const meta = document.createElement('meta')
  meta.name = name
  meta.content = content
  document.head.appendChild(meta)
  addedMeta.push(meta)
}

function open(index: number) {
  openIndex.value = index
}

function close() {
  openIndex.value = null
}

function step(delta: number) {
  if (openIndex.value === null) return
  const next = openIndex.value + delta
  if (next >= 0 && next < photos.value.length) openIndex.value = next
  if (next >= photos.value.length - 3) void share.loadMore()
}

watch(openPhoto, async (photo) => {
  fullUrl.value = null
  previewUrl.value = null
  downloadError.value = false
  if (!photo) return
  share
    .thumbnailUrl(photo)
    .then((url) => {
      if (openPhoto.value?.id === photo.id) previewUrl.value = url
    })
    .catch(() => undefined)
  try {
    const url = await share.originalUrl(photo)
    if (openPhoto.value?.id === photo.id) fullUrl.value = url
  } catch {
    // The thumbnail stays visible.
  }
})

async function download() {
  const photo = openPhoto.value
  if (!photo || isDownloading.value) return
  isDownloading.value = true
  downloadError.value = false
  try {
    const { blob, filename } = await share.prepareDownload(photo)
    saveBlob(blob, filename)
  } catch {
    downloadError.value = true
  } finally {
    isDownloading.value = false
  }
}

function onKeydown(event: KeyboardEvent) {
  if (openIndex.value === null) return
  if (event.key === 'Escape') close()
  else if (event.key === 'ArrowLeft') step(-1)
  else if (event.key === 'ArrowRight') step(1)
}

onMounted(() => {
  document.title = MSG.publicShareTitle
  addMeta('referrer', 'no-referrer')
  addMeta('robots', 'noindex, nofollow')
  document.addEventListener('keydown', onKeydown)
  void share.load()
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKeydown)
  for (const meta of addedMeta) meta.remove()
  addedMeta = []
  document.title = previousTitle
})
</script>

<template>
  <main class="share">
    <header class="share__header">
      <h1 class="share__title">{{ MSG.publicShareTitle }}</h1>
      <p v-if="status === 'ready'" class="share__meta" data-test="share-meta">
        {{ MSG.publicShareCount(total)
        }}<span v-if="expiresAt"> · {{ MSG.publicShareExpires(expiresAt) }}</span>
      </p>
    </header>

    <p v-if="status === 'loading'" class="share__status" role="status">
      {{ MSG.publicShareLoading }}
    </p>

    <UiEmptyState
      v-else-if="status === 'not-found'"
      :title="MSG.publicShareNotFound"
      :message="MSG.publicShareNotFoundBody"
      data-test="share-not-found"
    >
      <template #icon><Link2Off :size="40" /></template>
    </UiEmptyState>

    <UiEmptyState
      v-else-if="status === 'missing-key' || status === 'bad-key'"
      :title="MSG.publicShareMissingKey"
      :message="MSG.publicShareMissingKeyBody"
      data-test="share-missing-key"
    >
      <template #icon><Lock :size="40" /></template>
    </UiEmptyState>

    <UiEmptyState
      v-else-if="status === 'error'"
      :title="MSG.publicShareError"
      :message="MSG.publicShareErrorBody"
    >
      <template #action>
        <UiButton variant="subtle" @click="share.load()">{{ MSG.publicShareRetry }}</UiButton>
      </template>
    </UiEmptyState>

    <template v-else>
      <UiEmptyState v-if="photos.length === 0" :title="MSG.publicShareEmpty" />
      <div v-else class="share__grid">
        <PublicShareTile
          v-for="(photo, index) in photos"
          :key="photo.id"
          :photo="photo"
          :label="MSG.publicSharePhoto(index + 1, total)"
          :load-thumbnail="share.thumbnailUrl"
          :load-lqip="share.lqipUrl"
          @open="open(index)"
        />
      </div>
      <div v-if="hasMore" class="share__more">
        <UiButton variant="subtle" :loading="isLoadingMore" @click="share.loadMore()">
          {{ MSG.publicShareMore }}
        </UiButton>
      </div>
    </template>

    <p class="share__footer">{{ MSG.publicShareFooter }}</p>
  </main>

  <Teleport v-if="openPhoto" to="body">
    <div
      class="viewer"
      role="dialog"
      aria-modal="true"
      :aria-label="MSG.publicSharePhoto((openIndex ?? 0) + 1, total)"
      data-test="share-viewer"
    >
      <img
        v-if="fullUrl || previewUrl"
        :src="fullUrl ?? previewUrl ?? undefined"
        class="viewer__img"
        :class="{ 'viewer__img--preview': !fullUrl }"
        alt=""
      />
      <div class="viewer__bar viewer__bar--top">
        <button type="button" class="viewer__btn u-focus-ring" :aria-label="MSG.publicShareClose" @click="close">
          <X :size="24" aria-hidden="true" />
        </button>
        <span class="viewer__count">{{ (openIndex ?? 0) + 1 }} / {{ total }}</span>
        <button
          type="button"
          class="viewer__btn u-focus-ring"
          :aria-label="MSG.publicShareDownload"
          :disabled="isDownloading"
          data-test="share-download"
          @click="download"
        >
          <Download :size="24" aria-hidden="true" />
        </button>
      </div>
      <p v-if="downloadError" class="viewer__error" role="alert">{{ MSG.publicShareDownloadFailed }}</p>
      <button
        v-if="(openIndex ?? 0) > 0"
        type="button"
        class="viewer__btn viewer__nav viewer__nav--prev u-focus-ring"
        :aria-label="MSG.publicSharePrev"
        @click="step(-1)"
      >
        <ChevronLeft :size="28" aria-hidden="true" />
      </button>
      <button
        v-if="(openIndex ?? 0) < photos.length - 1"
        type="button"
        class="viewer__btn viewer__nav viewer__nav--next u-focus-ring"
        :aria-label="MSG.publicShareNext"
        @click="step(1)"
      >
        <ChevronRight :size="28" aria-hidden="true" />
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.share {
  min-height: 100dvh;
  max-width: var(--layout-max);
  margin: 0 auto;
  padding: calc(var(--space-6) + var(--safe-area-t)) var(--space-4)
    calc(var(--space-6) + var(--safe-area-b));
  background: var(--color-bg);
  color: var(--color-ink);
}

.share__header {
  margin-bottom: var(--space-4);
}

.share__title {
  margin: 0;
  font-size: var(--text-title);
  font-weight: 800;
  line-height: var(--lh-title);
}

.share__meta,
.share__status,
.share__footer {
  margin: var(--space-1) 0 0;
  color: var(--color-ink-soft);
  font-size: var(--text-body);
}

.share__grid {
  display: grid;
  grid-template-columns: repeat(var(--feed-cols), minmax(0, 1fr));
  gap: var(--feed-gap);
}

@media (min-width: 640px) {
  .share__grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}

@media (min-width: 1024px) {
  .share__grid {
    grid-template-columns: repeat(6, minmax(0, 1fr));
  }
}

.share__more {
  display: flex;
  justify-content: center;
  margin-top: var(--space-4);
}

.share__footer {
  margin-top: var(--space-8);
  text-align: center;
  font-size: var(--text-meta);
}

.viewer {
  position: fixed;
  inset: 0;
  z-index: var(--z-viewer);
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--color-viewer);
}

.viewer__img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}

.viewer__img--preview {
  filter: blur(6px);
}

.viewer__bar {
  position: absolute;
  left: 0;
  right: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-2);
  padding-top: calc(var(--space-2) + var(--safe-area-t));
  background: linear-gradient(rgb(0 0 0 / 0.5), transparent);
}

.viewer__bar--top {
  top: 0;
}

.viewer__count {
  color: #fff;
  font-weight: 700;
}

.viewer__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: var(--target-min);
  min-height: var(--target-min);
  border: 0;
  border-radius: var(--radius-pill);
  background: rgb(0 0 0 / 0.35);
  color: #fff;
  cursor: pointer;
}

.viewer__btn:disabled {
  opacity: 0.5;
  cursor: progress;
}

.viewer__nav {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
}

.viewer__nav--prev {
  left: var(--space-2);
}

.viewer__nav--next {
  right: var(--space-2);
}

.viewer__error {
  position: absolute;
  bottom: calc(var(--space-4) + var(--safe-area-b));
  left: var(--space-4);
  right: var(--space-4);
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-card);
  background: var(--color-danger);
  color: var(--color-on-danger);
  text-align: center;
}
</style>
