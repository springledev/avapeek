<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import UiButton from '@/components/ui/UiButton.vue'
import UiSheet from '@/components/ui/UiSheet.vue'
import { useAlbumArchiveImport } from '@/composables/useAlbumArchiveImport'
import { useMotionPolicy } from '@/composables/useMotionPolicy'
import { formatSize } from '@/lib/util'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ (e: 'close'): void }>()

const router = useRouter()
const importer = useAlbumArchiveImport()
const {
  state,
  errorMessage,
  header,
  missingParts,
  childName,
  total,
  totalBytes,
  processed,
  imported,
  skipped,
  failures,
  importedChildId,
  canRetry,
} = importer
const { reducedMotion: reduced } = useMotionPolicy()

const fileInput = ref<HTMLInputElement | null>(null)
const passphrase = ref('')

const albumLabel = computed(() => (childName.value ? `${childName.value}'s album` : 'this album'))
const partsLabel = computed(() => {
  const parts = header.value?.parts ?? 1
  return parts > 1 ? ` in ${parts} files` : ''
})
const percent = computed(() =>
  total.value === 0 ? 0 : Math.min(100, Math.round((processed.value / total.value) * 100)),
)
const hasStarted = computed(() => importedChildId.value !== null)

watch(
  () => props.open,
  (open) => {
    if (!open) {
      passphrase.value = ''
      if (state.value !== 'importing') importer.reset()
    }
  },
)

function pickFiles() {
  fileInput.value?.click()
}

async function onFilesPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (files.length > 0) await importer.load(files)
}

async function unlock() {
  if (!passphrase.value) return
  const ok = await importer.unlock(passphrase.value)
  if (ok) passphrase.value = ''
}

function openAlbum() {
  const id = importedChildId.value
  emit('close')
  if (id !== null) void router.push(`/settings/children/${id}`)
}

function close() {
  if (state.value === 'importing') importer.cancel()
  emit('close')
}
</script>

<template>
  <UiSheet :open="open" title="Import album" @close="close">
    <div class="import-sheet">
      <input
        ref="fileInput"
        type="file"
        accept=".avapeek"
        multiple
        class="import-sheet__file"
        aria-hidden="true"
        tabindex="-1"
        @change="onFilesPicked"
      />

      <template v-if="state === 'idle' || (state === 'error' && !header)">
        <p v-if="errorMessage" class="import-sheet__error" role="alert">{{ errorMessage }}</p>
        <p class="import-sheet__text">
          Bring in an album from an <code>.avapeek</code> archive made on this or another Avapeek
          server. You become its owner; invite family members again afterwards.
        </p>
        <p class="import-sheet__meta">If the archive was split into several files, pick them all.</p>
        <UiButton variant="accent" @click="pickFiles">Choose archive files</UiButton>
        <UiButton variant="ghost" @click="close">Close</UiButton>
      </template>

      <template v-else-if="state === 'reading'">
        <p class="import-sheet__text" role="status">Reading the archive…</p>
      </template>

      <template v-else-if="state === 'locked' || state === 'unlocking'">
        <p class="import-sheet__text">
          {{ total }} {{ total === 1 ? 'photo' : 'photos' }}, about {{ formatSize(totalBytes)
          }}{{ partsLabel }}.
        </p>
        <p v-if="missingParts.length > 0" class="import-sheet__warning" role="alert">
          {{ missingParts.length === 1 ? 'File' : 'Files' }} {{ missingParts.join(', ') }} of
          {{ header?.parts }} {{ missingParts.length === 1 ? 'is' : 'are' }} missing. You can import
          what you have now and add the rest later by picking them again.
        </p>
        <form class="import-sheet__form" @submit.prevent="unlock">
          <label class="import-sheet__label" for="import-passphrase">Archive passphrase</label>
          <input
            id="import-passphrase"
            v-model="passphrase"
            type="password"
            class="import-sheet__input"
            :class="{ 'import-sheet__input--invalid': errorMessage }"
            autocomplete="off"
            :aria-invalid="errorMessage ? 'true' : undefined"
            :aria-describedby="errorMessage ? 'import-passphrase-error' : undefined"
            :disabled="state === 'unlocking'"
          />
          <p v-if="errorMessage" id="import-passphrase-error" class="import-sheet__form-error" role="alert">
            {{ errorMessage }}
          </p>
          <UiButton type="submit" variant="accent" :loading="state === 'unlocking'" :disabled="!passphrase">
            Unlock
          </UiButton>
        </form>
        <UiButton variant="ghost" @click="importer.reset()">Choose other files</UiButton>
      </template>

      <template v-else-if="state === 'ready'">
        <p class="import-sheet__text">
          This is {{ albumLabel }} with {{ total }} {{ total === 1 ? 'photo' : 'photos' }}.
        </p>
        <p class="import-sheet__meta">
          It becomes a new album on this server with you as the owner. If the import stops, pick
          the same files again to continue where it left off.
        </p>
        <UiButton variant="accent" @click="importer.start()">Import {{ albumLabel }}</UiButton>
        <UiButton variant="ghost" @click="close">Cancel</UiButton>
      </template>

      <template v-else-if="state === 'importing'">
        <p class="import-sheet__text" role="status">{{ processed }} of {{ total }} photos</p>
        <div
          class="import-sheet__bar"
          role="progressbar"
          aria-label="Import progress"
          aria-valuemin="0"
          aria-valuemax="100"
          :aria-valuenow="percent"
        >
          <div
            class="import-sheet__fill"
            :class="{ 'import-sheet__fill--still': reduced }"
            :style="{ width: `${percent}%` }"
          />
        </div>
        <p class="import-sheet__text">Keep this screen open until it finishes.</p>
        <UiButton variant="subtle" @click="importer.cancel()">Stop</UiButton>
      </template>

      <template v-else>
        <p v-if="state === 'done'" class="import-sheet__text" role="status">
          {{ imported }} {{ imported === 1 ? 'photo' : 'photos' }} imported into {{ albumLabel }}<span
            v-if="skipped > 0"
            >, {{ skipped }} already there</span
          >.
        </p>
        <p v-else-if="state === 'cancelled'" class="import-sheet__text" role="status">
          Import stopped after {{ processed }} of {{ total }} photos.
        </p>
        <p v-if="errorMessage" class="import-sheet__error" role="alert">{{ errorMessage }}</p>
        <template v-if="failures.length > 0">
          <p class="import-sheet__error" role="alert">
            {{ failures.length }} {{ failures.length === 1 ? 'photo' : 'photos' }} couldn't be
            imported.
          </p>
          <ul class="import-sheet__failures">
            <li v-for="failure in failures.slice(0, 5)" :key="failure.ref">{{ failure.message }}</li>
          </ul>
        </template>
        <UiButton v-if="canRetry" variant="accent" @click="importer.start()">
          {{ failures.length > 0 ? 'Retry failed photos' : 'Continue import' }}
        </UiButton>
        <UiButton v-if="hasStarted" :variant="canRetry ? 'subtle' : 'accent'" @click="openAlbum">
          Open album settings
        </UiButton>
        <UiButton variant="ghost" @click="close">Close</UiButton>
      </template>
    </div>
  </UiSheet>
</template>

<style scoped>
.import-sheet {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.import-sheet__file {
  display: none;
}

.import-sheet__text {
  margin: 0;
  font-size: var(--text-body);
  color: var(--color-ink);
}

.import-sheet__meta {
  margin: 0;
  font-size: var(--text-meta);
  color: var(--color-ink-soft);
}

.import-sheet__warning {
  margin: 0;
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface-2);
  font-size: var(--text-meta);
  color: var(--color-ink);
}

.import-sheet__error {
  margin: 0;
  padding: var(--space-3);
  border-radius: var(--radius-card);
  background: var(--color-danger);
  color: var(--color-on-danger);
  font-size: var(--text-body);
}

.import-sheet__failures {
  margin: 0;
  padding-left: var(--space-4);
  font-size: var(--text-meta);
  color: var(--color-ink-soft);
}

.import-sheet__form {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.import-sheet__label {
  font-size: var(--text-body);
  font-weight: 600;
  color: var(--color-ink);
}

.import-sheet__input {
  min-height: var(--target-min);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface);
  color: var(--color-ink);
  font-family: inherit;
  font-size: var(--text-body);
}

.import-sheet__input:focus {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: 0 0 0 2px var(--color-accent-soft);
}

.import-sheet__input--invalid {
  border-color: var(--color-danger);
}

.import-sheet__form-error {
  margin: 0;
  color: var(--color-danger);
  font-size: var(--text-body);
}

.import-sheet__bar {
  height: 8px;
  border-radius: 4px;
  background: var(--color-surface-2);
  overflow: hidden;
}

.import-sheet__fill {
  height: 100%;
  background: var(--color-accent);
  transition: width 200ms ease;
}

.import-sheet__fill--still {
  transition: none;
}
</style>
