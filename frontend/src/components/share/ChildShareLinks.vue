<script setup lang="ts">
import { ref } from 'vue'
import { toast } from 'vue-sonner'
import UiLoadError from '@/components/ui/UiLoadError.vue'
import UiButton from '@/components/ui/UiButton.vue'
import { listShareLinks, revokeShareLink, type ShareLinkSummary } from '@/services/shareLinks'
import { MSG } from '@/lib/messages'
import { apiErrorMessage } from '@/lib/util'

/**
 * Active view-only links of one album: owners/admins see all, others their own (the server
 * filters). Labels are decrypted with the album key. The link URL cannot be shown again.
 * Loaded on demand, so opening the settings page costs no extra request.
 */
const props = defineProps<{ childId: number }>()

const links = ref<ShareLinkSummary[]>([])
const loaded = ref(false)
const isLoading = ref(false)
const failed = ref(false)
const revoking = ref<number | null>(null)

async function load() {
  isLoading.value = true
  failed.value = false
  try {
    links.value = await listShareLinks(props.childId)
    loaded.value = true
  } catch {
    failed.value = true
  } finally {
    isLoading.value = false
  }
}

async function revoke(link: ShareLinkSummary) {
  if (revoking.value !== null) return
  if (!confirm(`${MSG.shareLinkRevoke} "${link.label ?? MSG.shareLinksUntitled}"?`)) return
  revoking.value = link.id
  try {
    await revokeShareLink(link.id)
    links.value = links.value.filter((l) => l.id !== link.id)
    toast.success(MSG.shareLinkRevoked)
  } catch (err) {
    toast.error(apiErrorMessage(err, MSG.shareLinkRevokeFailed))
  } finally {
    revoking.value = null
  }
}

</script>

<template>
  <div class="links">
    <h3 class="links__title">{{ MSG.shareLinksTitle }}</h3>
    <p class="links__hint">{{ MSG.shareLinksHint }}</p>
    <UiButton
      v-if="!loaded && !failed"
      variant="subtle"
      :loading="isLoading"
      data-test="share-links-show"
      @click="load"
    >
      {{ MSG.shareLinksShow }}
    </UiButton>
    <UiLoadError
      v-else-if="failed"
      compact
      :title="MSG.shareLinksLoadFailed"
      :retrying="isLoading"
      @retry="load"
    />
    <p v-else-if="links.length === 0" class="links__hint" data-test="share-links-empty">
      {{ MSG.shareLinksEmpty }}
    </p>
    <ul v-else class="links__list">
      <li v-for="link in links" :key="link.id" class="links__row" data-test="share-link-row">
        <div class="links__info">
          <p class="links__label">{{ link.label ?? MSG.shareLinksUntitled }}</p>
          <p class="links__meta">
            {{ MSG.shareLinkPhotos(link.photo_count) }} · {{ MSG.shareLinkExpires(link.expires_at) }} ·
            {{ MSG.shareLinkBy(link.created_by.display_name) }}
          </p>
        </div>
        <button
          type="button"
          class="links__revoke u-focus-ring"
          :disabled="revoking === link.id"
          data-test="share-link-revoke"
          @click="revoke(link)"
        >
          {{ MSG.shareLinkRevoke }}
        </button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.links__title {
  font-size: var(--text-body);
  font-weight: 700;
  color: var(--color-ink);
  margin: 0 0 var(--space-2);
}

.links__hint {
  margin: 0 0 var(--space-3);
  font-size: var(--text-meta);
  color: var(--color-ink-soft);
}

.links__list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.links__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-border);
}

.links__row:last-child {
  border-bottom: 0;
}

.links__info {
  min-width: 0;
}

.links__label {
  margin: 0;
  font-size: var(--text-body);
  font-weight: 600;
  color: var(--color-ink);
  overflow-wrap: anywhere;
}

.links__meta {
  margin: 0;
  font-size: var(--text-meta);
  color: var(--color-ink-soft);
}

.links__revoke {
  flex-shrink: 0;
  min-height: var(--target-min);
  padding: 0 var(--space-3);
  border: 0;
  border-radius: var(--radius-card);
  background: transparent;
  color: var(--color-danger);
  font-family: inherit;
  font-size: var(--text-meta);
  font-weight: 600;
  cursor: pointer;
}

.links__revoke:hover {
  background: var(--color-surface-2);
}

.links__revoke:disabled {
  opacity: 0.5;
}
</style>
