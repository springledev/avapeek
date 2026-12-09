<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { toast } from 'vue-sonner'
import { Copy, Share2 } from '@lucide/vue'
import UiSheet from '@/components/ui/UiSheet.vue'
import UiButton from '@/components/ui/UiButton.vue'
import { useAuthStore } from '@/stores/auth'
import { useChildStore } from '@/stores/child'
import {
  MAX_SHARE_LINK_LABEL,
  MAX_SHARE_LINK_PHOTOS,
  SHARE_LINK_EXPIRY_OPTIONS,
  createShareLink,
  shareLinkTargets,
  type ShareLinkExpiry,
} from '@/services/shareLinks'
import { MSG } from '@/lib/messages'
import { apiErrorMessage } from '@/lib/util'
import type { Photo } from '@/types/photo'

const props = defineProps<{ open: boolean; photos: Photo[] }>()
const emit = defineEmits<{ close: []; created: [] }>()

const authStore = useAuthStore()
const childStore = useChildStore()

const targets = computed(() =>
  shareLinkTargets(props.photos, childStore.children, authStore.user?.id ?? null, (id) =>
    childStore.hasOwnKey(id),
  ),
)
const tooMany = computed(() => props.photos.length > MAX_SHARE_LINK_PHOTOS)

const childId = ref<number | null>(null)
const expiresInDays = ref<ShareLinkExpiry>(7)
const label = ref('')
const isCreating = ref(false)
const createdUrl = ref<string | null>(null)
const canWebShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function'

watch(
  () => props.open,
  (open) => {
    if (!open) return
    createdUrl.value = null
    label.value = ''
    expiresInDays.value = 7
    childId.value = targets.value[0]?.id ?? null
  },
  { immediate: true },
)

async function create() {
  if (childId.value === null || isCreating.value || tooMany.value) return
  isCreating.value = true
  try {
    const { url } = await createShareLink([...props.photos], childId.value, {
      expiresInDays: expiresInDays.value,
      label: label.value,
    })
    createdUrl.value = url
    toast.success(MSG.shareLinkCreated)
    emit('created')
  } catch (err) {
    toast.error(apiErrorMessage(err, MSG.shareLinkFailed))
  } finally {
    isCreating.value = false
  }
}

async function copy() {
  if (!createdUrl.value) return
  try {
    await navigator.clipboard.writeText(createdUrl.value)
    toast.success(MSG.shareLinkCopied)
  } catch {
    toast.error(MSG.shareLinkCopyFailed)
  }
}

async function webShare() {
  if (!createdUrl.value) return
  try {
    await navigator.share({ url: createdUrl.value })
  } catch {
    // Dismissed by the user.
  }
}

function close() {
  createdUrl.value = null
  emit('close')
}
</script>

<template>
  <UiSheet :open="open" :title="MSG.shareLinkTitle" @close="close">
    <div class="link-sheet">
      <p class="link-sheet__warning" role="note" data-test="share-link-warning">
        {{ MSG.shareLinkWarning }}
      </p>

      <template v-if="createdUrl">
        <input
          :value="createdUrl"
          readonly
          class="link-sheet__input"
          aria-label="Link"
          data-test="share-link-url"
          @focus="($event.target as HTMLInputElement).select()"
        />
        <p class="link-sheet__hint">{{ MSG.shareLinkOnce }}</p>
        <div class="link-sheet__actions">
          <UiButton variant="accent" data-test="share-link-copy" @click="copy">
            <Copy :size="18" aria-hidden="true" /> {{ MSG.shareLinkCopy }}
          </UiButton>
          <UiButton v-if="canWebShare" variant="subtle" @click="webShare">
            <Share2 :size="18" aria-hidden="true" /> {{ MSG.shareLinkShare }}
          </UiButton>
        </div>
      </template>

      <p v-else-if="tooMany" class="link-sheet__hint">
        {{ MSG.shareLinkTooMany(MAX_SHARE_LINK_PHOTOS) }}
      </p>
      <p v-else-if="targets.length === 0" class="link-sheet__hint" data-test="share-link-none">
        {{ MSG.shareLinkNone }}
      </p>

      <form v-else class="link-sheet__form" @submit.prevent="create">
        <div v-if="targets.length > 1" class="link-sheet__field">
          <label class="link-sheet__label" for="share-link-album">{{ MSG.shareLinkAlbum }}</label>
          <select id="share-link-album" v-model="childId" class="link-sheet__input">
            <option v-for="child in targets" :key="child.id" :value="child.id">{{ child.name }}</option>
          </select>
        </div>
        <div class="link-sheet__field">
          <label class="link-sheet__label" for="share-link-expiry">{{ MSG.shareLinkExpiry }}</label>
          <select
            id="share-link-expiry"
            v-model="expiresInDays"
            class="link-sheet__input"
            data-test="share-link-expiry"
          >
            <option v-for="days in SHARE_LINK_EXPIRY_OPTIONS" :key="String(days)" :value="days">
              {{ MSG.shareLinkExpiryOption(days) }}
            </option>
          </select>
        </div>
        <div class="link-sheet__field">
          <label class="link-sheet__label" for="share-link-label">{{ MSG.shareLinkLabel }}</label>
          <input
            id="share-link-label"
            v-model="label"
            type="text"
            autocomplete="off"
            :maxlength="MAX_SHARE_LINK_LABEL"
            class="link-sheet__input"
            data-test="share-link-label"
          />
          <p class="link-sheet__hint">{{ MSG.shareLinkLabelHint }}</p>
        </div>
        <p class="link-sheet__hint">{{ MSG.shareLinkOnce }}</p>
        <UiButton type="submit" variant="accent" :loading="isCreating" data-test="share-link-create">
          {{ MSG.shareLinkCreate }}
        </UiButton>
      </form>
    </div>
  </UiSheet>
</template>

<style scoped>
.link-sheet,
.link-sheet__form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.link-sheet__warning {
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-card);
  background: var(--color-accent-soft);
  color: var(--color-ink);
  font-size: var(--text-body);
  font-weight: 600;
  line-height: var(--lh-body);
}

.link-sheet__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.link-sheet__label {
  font-size: var(--text-body);
  font-weight: 600;
  color: var(--color-ink);
}

.link-sheet__input {
  min-height: var(--target-min);
  padding: 0 var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface);
  color: var(--color-ink);
  font-family: inherit;
  font-size: var(--text-body);
}

.link-sheet__input:focus {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: 0 0 0 2px var(--color-accent-soft);
}

.link-sheet__hint {
  margin: 0;
  color: var(--color-ink-soft);
  font-size: var(--text-meta);
  line-height: var(--lh-body);
}

.link-sheet__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
</style>
