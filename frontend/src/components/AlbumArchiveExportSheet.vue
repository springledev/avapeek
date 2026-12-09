<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import UiButton from '@/components/ui/UiButton.vue'
import UiSheet from '@/components/ui/UiSheet.vue'
import { useAlbumArchiveExport } from '@/composables/useAlbumArchiveExport'
import { useMotionPolicy } from '@/composables/useMotionPolicy'
import {
  MIN_PASSPHRASE_LENGTH,
  passphraseError,
  passphraseStrength,
} from '@/lib/archive/format'
import { formatSize } from '@/lib/util'

const props = defineProps<{
  open: boolean
  child: { id: number; name: string }
}>()

const emit = defineEmits<{ (e: 'close'): void }>()

const exporter = useAlbumArchiveExport()
const {
  state,
  total,
  totalBytes,
  photosDone,
  bytesDone,
  partIndex,
  partCount,
  failed,
  prepared,
  canResume,
  errorMessage,
} = exporter
const { reducedMotion: reduced } = useMotionPolicy()

const passphrase = ref('')
const confirmation = ref('')
const formError = ref<string | null>(null)

const isBusy = computed(() => state.value === 'listing' || state.value === 'exporting')
const percent = computed(() =>
  total.value === 0 ? 0 : Math.min(100, Math.round((photosDone.value / total.value) * 100)),
)

const STRENGTH_LABELS = {
  'too-short': `At least ${MIN_PASSPHRASE_LENGTH} characters`,
  weak: 'Weak: make it longer',
  fair: 'Okay: longer is safer',
  strong: 'Strong',
} as const
const strength = computed(() => passphraseStrength(passphrase.value))

watch(
  () => props.open,
  (open) => {
    if (open && !isBusy.value && state.value !== 'done') {
      void exporter.prepare(props.child)
    }
    if (!open) {
      passphrase.value = ''
      confirmation.value = ''
      formError.value = null
    }
  },
  { immediate: true },
)

function startExport() {
  formError.value = passphraseError(passphrase.value, confirmation.value)
  if (formError.value) return
  const secret = passphrase.value
  passphrase.value = ''
  confirmation.value = ''
  void exporter.start(secret)
}

function close() {
  if (isBusy.value) exporter.cancel()
  emit('close')
}
</script>

<template>
  <UiSheet :open="open" :title="`Move or back up ${child.name}'s album`" @close="close">
    <div class="archive-sheet">
      <template v-if="state === 'listing' && !prepared">
        <p class="archive-sheet__text" role="status">Counting photos…</p>
      </template>

      <template
        v-else-if="state === 'idle' || state === 'cancelled' || state === 'paused' || state === 'error'"
      >
        <p v-if="errorMessage" class="archive-sheet__error" role="alert">{{ errorMessage }}</p>
        <p class="archive-sheet__text">
          {{ total }} {{ total === 1 ? 'photo' : 'photos' }}, about {{ formatSize(totalBytes) }}.
          This makes an encrypted <code>.avapeek</code> file with the photos, comments and tags. Import
          it on another Avapeek server to move the album there, or keep it as a backup.
        </p>
        <p class="archive-sheet__text">
          Family members aren't included. After importing, invite them again.
        </p>

        <template v-if="canResume">
          <UiButton variant="accent" @click="exporter.resume()">Resume</UiButton>
          <p class="archive-sheet__meta">Or start a new archive with a new passphrase below.</p>
        </template>

        <form class="archive-sheet__form" @submit.prevent="startExport">
          <p class="archive-sheet__warning">
            The passphrase is the only way to open the archive. If you lose it, nobody can recover
            the photos in it, not even us. Write it down somewhere safe.
          </p>
          <div class="archive-sheet__field">
            <label class="archive-sheet__label" for="archive-passphrase">Passphrase</label>
            <input
              id="archive-passphrase"
              v-model="passphrase"
              type="password"
              class="archive-sheet__input"
              autocomplete="new-password"
              :minlength="MIN_PASSPHRASE_LENGTH"
              aria-describedby="archive-passphrase-strength"
            />
            <p
              id="archive-passphrase-strength"
              class="archive-sheet__strength"
              :class="`archive-sheet__strength--${strength}`"
              aria-live="polite"
            >
              {{ STRENGTH_LABELS[strength] }}
            </p>
          </div>
          <div class="archive-sheet__field">
            <label class="archive-sheet__label" for="archive-passphrase-confirm">
              Passphrase again
            </label>
            <input
              id="archive-passphrase-confirm"
              v-model="confirmation"
              type="password"
              class="archive-sheet__input"
              autocomplete="new-password"
            />
          </div>
          <p v-if="formError" class="archive-sheet__form-error" role="alert">{{ formError }}</p>
          <UiButton type="submit" variant="accent" :disabled="!prepared || total === 0">
            Create archive
          </UiButton>
        </form>
        <UiButton variant="ghost" @click="close">Close</UiButton>
      </template>

      <template v-else-if="isBusy">
        <p class="archive-sheet__text" role="status">
          {{ photosDone }} of {{ total }} photos
          <span v-if="partCount > 1"> (file {{ partIndex }} of {{ partCount }})</span>
        </p>
        <div
          class="archive-sheet__bar"
          role="progressbar"
          aria-label="Archive progress"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="percent"
        >
          <div
            class="archive-sheet__fill"
            :class="{ 'archive-sheet__fill--still': reduced }"
            :style="{ width: `${percent}%` }"
          />
        </div>
        <p class="archive-sheet__meta">{{ formatSize(bytesDone) }} saved</p>
        <p class="archive-sheet__text">Keep this screen open until it finishes.</p>
        <UiButton variant="subtle" @click="exporter.cancel()">Cancel</UiButton>
      </template>

      <template v-else-if="state === 'done'">
        <p class="archive-sheet__text" role="status">
          Archive saved: {{ photosDone }} {{ photosDone === 1 ? 'photo' : 'photos' }}
          <span v-if="partCount > 1"> in {{ partCount }} files</span>.
        </p>
        <p v-if="partCount > 1" class="archive-sheet__text">
          Keep all the files together: the import needs every part.
        </p>
        <p v-if="failed.length > 0" class="archive-sheet__error" role="alert">
          {{ failed.length }} {{ failed.length === 1 ? 'photo' : 'photos' }} could not be added to
          the archive.
        </p>
        <UiButton variant="accent" @click="close">Done</UiButton>
      </template>
    </div>
  </UiSheet>
</template>

<style scoped>
.archive-sheet {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.archive-sheet__text {
  margin: 0;
  font-size: var(--text-body);
  color: var(--color-ink);
}

.archive-sheet__meta {
  margin: 0;
  font-size: var(--text-meta);
  color: var(--color-ink-soft);
}

.archive-sheet__warning {
  margin: 0;
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface-2);
  font-size: var(--text-meta);
  color: var(--color-ink);
}

.archive-sheet__error {
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-card);
  background: var(--color-danger);
  color: var(--color-on-danger);
  font-size: var(--text-body);
}

.archive-sheet__form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.archive-sheet__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.archive-sheet__label {
  font-size: var(--text-body);
  font-weight: 600;
  color: var(--color-ink);
}

.archive-sheet__input {
  min-height: var(--target-min);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface);
  color: var(--color-ink);
  font-family: inherit;
  font-size: var(--text-body);
}

.archive-sheet__input:focus {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: 0 0 0 2px var(--color-accent-soft);
}

.archive-sheet__strength {
  margin: 0;
  font-size: var(--text-meta);
  color: var(--color-ink-soft);
}

.archive-sheet__strength--weak {
  color: var(--color-danger);
}

.archive-sheet__strength--strong {
  color: var(--color-accent);
}

.archive-sheet__form-error {
  margin: 0;
  color: var(--color-danger);
  font-size: var(--text-body);
}

.archive-sheet__bar {
  height: 8px;
  border-radius: 4px;
  background: var(--color-surface-2);
  overflow: hidden;
}

.archive-sheet__fill {
  height: 100%;
  background: var(--color-accent);
  transition: width 200ms ease;
}

.archive-sheet__fill--still {
  transition: none;
}
</style>
