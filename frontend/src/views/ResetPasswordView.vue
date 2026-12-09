<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { Eye, EyeOff, Mail, Lock, KeyRound, TriangleAlert } from '@lucide/vue'
import { useAuthStore } from '@/stores/auth'
import { newPasswordError } from '@/lib/password-rules'
import { InvalidRecoveryKeyError, normalizeRecoveryKey } from '@/crypto/recovery'
import {
  AccountRecoveryError,
  completeAdminReset,
  previewReset,
  recoverWithKey,
  type ResetPreview,
} from '@/services/account-recovery'
import UiButton from '@/components/ui/UiButton.vue'
import AuthCard from '@/components/AuthCard.vue'
import InsecureContextNotice from '@/components/InsecureContextNotice.vue'

const router = useRouter()
const authStore = useAuthStore()

const TOKEN_PATTERN = /^[A-Za-z0-9]{64}$/

/**
 * Reads a reset token from `#t=…` and removes it from the address bar right away,
 * so it doesn't stay in the history or get shared by accident. It lives only here.
 */
function takeTokenFromHash(): string | null {
  const match = /^#t=(.*)$/.exec(window.location.hash)
  if (!match) return null
  window.history.replaceState(
    window.history.state,
    '',
    window.location.pathname + window.location.search,
  )
  return match[1] ?? ''
}

const token = ref<string | null>(takeTokenFromHash())
const mode = ref<'key' | 'link'>(token.value !== null ? 'link' : 'key')

const preview = ref<ResetPreview | null>(null)
const previewState = ref<'loading' | 'ready' | 'invalid'>('loading')
const previewError = ref('')

const email = ref('')
const recoveryKey = ref('')
const newPassword = ref('')
const newPasswordConfirmation = ref('')
const understood = ref(false)
const showPassword = ref(false)
const busy = ref(false)
const error = ref<string | null>(null)

const signedInEmail = computed(() => authStore.user?.email ?? null)

function clearSecrets(): void {
  recoveryKey.value = ''
  newPassword.value = ''
  newPasswordConfirmation.value = ''
  token.value = null
}

onMounted(async () => {
  if (mode.value !== 'link') return
  const value = token.value ?? ''
  if (!TOKEN_PATTERN.test(value)) {
    previewError.value = 'This reset link is invalid or has expired.'
    previewState.value = 'invalid'
    return
  }
  try {
    preview.value = await previewReset(value)
    previewState.value = 'ready'
  } catch (err) {
    previewError.value =
      err instanceof AccountRecoveryError ? err.message : 'This reset link is invalid or has expired.'
    previewState.value = 'invalid'
  }
})

onBeforeUnmount(clearSecrets)

function useRecoveryKeyInstead(): void {
  email.value = preview.value?.email ?? email.value
  token.value = null
  preview.value = null
  newPassword.value = ''
  newPasswordConfirmation.value = ''
  understood.value = false
  error.value = null
  mode.value = 'key'
}

/** Leaves for the sign-in page. A reset revokes every session, so a signed-in one is cleared too. */
async function finish(query: Record<string, string>): Promise<void> {
  clearSecrets()
  if (authStore.isAuthenticated) {
    await authStore.logout()
    // Full page load: other stores may still hold decrypted data in memory.
    window.location.assign(`/login?${new URLSearchParams(query).toString()}`)
    return
  }
  await router.push({ path: '/login', query })
}

function messageFor(err: unknown): string {
  if (err instanceof AccountRecoveryError || err instanceof InvalidRecoveryKeyError) {
    return err.message
  }
  return 'Something went wrong. Try again.'
}

async function submitRecoveryKey(): Promise<void> {
  error.value = null
  if (!email.value.trim() || !recoveryKey.value.trim()) {
    error.value = 'Enter your email and your recovery key.'
    return
  }
  try {
    normalizeRecoveryKey(recoveryKey.value)
  } catch (err) {
    error.value = messageFor(err)
    return
  }
  const ruleError = newPasswordError(newPassword.value, newPasswordConfirmation.value)
  if (ruleError) {
    error.value = ruleError
    return
  }

  busy.value = true
  try {
    const { lostAlbumCount } = await recoverWithKey({
      email: email.value.trim(),
      recoveryKey: recoveryKey.value,
      newPassword: newPassword.value,
    })
    const query: Record<string, string> = { reset: 'recovered' }
    if (lostAlbumCount > 0) query.lost = String(lostAlbumCount)
    await finish(query)
  } catch (err) {
    error.value = messageFor(err)
  } finally {
    busy.value = false
  }
}

async function submitResetLink(): Promise<void> {
  error.value = null
  if (!understood.value || !token.value) return
  const ruleError = newPasswordError(newPassword.value, newPasswordConfirmation.value)
  if (ruleError) {
    error.value = ruleError
    return
  }

  busy.value = true
  try {
    await completeAdminReset({ token: token.value, newPassword: newPassword.value })
    await finish({ reset: 'new-keys' })
  } catch (err) {
    error.value = messageFor(err)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AuthCard>
    <InsecureContextNotice />

    <div v-if="mode === 'key'" class="reset__step">
      <div class="reset__header">
        <h1 class="reset__title">Forgot your password?</h1>
        <p class="reset__subtitle">
          Use your recovery key to set a new one. You keep all your photos.
        </p>
      </div>

      <div v-if="signedInEmail" class="reset__notice" role="status">
        You're signed in as {{ signedInEmail }}. Setting a new password signs the account out
        everywhere, including here.
      </div>

      <div v-if="error" class="reset__error" role="alert">{{ error }}</div>

      <form class="reset__form" @submit.prevent="submitRecoveryKey">
        <div class="reset__field">
          <label class="reset__label" for="reset-email">Email</label>
          <div class="reset__input-wrap">
            <Mail :size="18" class="reset__input-icon" aria-hidden="true" />
            <input
              id="reset-email"
              v-model="email"
              type="email"
              autocomplete="email"
              class="reset__input reset__input--with-icon"
              placeholder="you@example.com"
              :disabled="busy"
            />
          </div>
        </div>

        <div class="reset__field">
          <label class="reset__label" for="reset-recovery-key">Recovery key</label>
          <div class="reset__input-wrap">
            <KeyRound :size="18" class="reset__input-icon" aria-hidden="true" />
            <input
              id="reset-recovery-key"
              v-model="recoveryKey"
              type="text"
              autocomplete="off"
              autocapitalize="characters"
              spellcheck="false"
              class="reset__input reset__input--with-icon reset__input--mono"
              placeholder="XXXX-XXXX-XXXX-XXXX-…"
              aria-describedby="reset-recovery-key-hint"
              :disabled="busy"
            />
          </div>
          <p id="reset-recovery-key-hint" class="reset__hint">
            32 letters and numbers from the key you saved. Dashes and spaces don't matter.
          </p>
        </div>

        <div class="reset__field">
          <label class="reset__label" for="reset-new-password">New password</label>
          <div class="reset__input-wrap">
            <Lock :size="18" class="reset__input-icon" aria-hidden="true" />
            <input
              id="reset-new-password"
              v-model="newPassword"
              :type="showPassword ? 'text' : 'password'"
              autocomplete="new-password"
              class="reset__input reset__input--with-icon reset__input--padded-right"
              placeholder="••••••••"
              :disabled="busy"
            />
            <button
              type="button"
              class="reset__visibility"
              :aria-label="showPassword ? 'Hide password' : 'Show password'"
              :disabled="busy"
              @click="showPassword = !showPassword"
            >
              <Eye v-if="!showPassword" :size="18" aria-hidden="true" />
              <EyeOff v-else :size="18" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div class="reset__field">
          <label class="reset__label" for="reset-new-password-confirmation">
            Confirm new password
          </label>
          <div class="reset__input-wrap">
            <Lock :size="18" class="reset__input-icon" aria-hidden="true" />
            <input
              id="reset-new-password-confirmation"
              v-model="newPasswordConfirmation"
              :type="showPassword ? 'text' : 'password'"
              autocomplete="new-password"
              class="reset__input reset__input--with-icon"
              placeholder="••••••••"
              :disabled="busy"
            />
          </div>
        </div>

        <UiButton variant="accent" size="lg" type="submit" :loading="busy" class="reset__submit">
          Set new password
        </UiButton>
      </form>

      <p class="reset__hint reset__hint--center">
        No recovery key? Ask the person who runs your Avapeek to send you a reset link.
      </p>

      <div class="reset__footer">
        <router-link to="/login" class="reset__link">Back to sign in</router-link>
      </div>
    </div>

    <div v-else class="reset__step">
      <div v-if="previewState === 'loading'" class="reset__header" aria-busy="true">
        <h1 class="reset__title">Set a new password</h1>
        <p class="reset__subtitle">Checking your link…</p>
      </div>

      <template v-else-if="previewState === 'invalid'">
        <div class="reset__header">
          <h1 class="reset__title">This link no longer works</h1>
          <p class="reset__subtitle">
            {{ previewError }} Ask the person who runs your Avapeek for a new one.
          </p>
        </div>
        <UiButton variant="subtle" @click="useRecoveryKeyInstead">
          I have a recovery key
        </UiButton>
        <div class="reset__footer">
          <router-link to="/login" class="reset__link">Back to sign in</router-link>
        </div>
      </template>

      <template v-else>
        <div class="reset__header">
          <h1 class="reset__title">Set a new password</h1>
          <p class="reset__subtitle">
            For <strong>{{ preview?.email }}</strong>
          </p>
        </div>

        <div class="reset__danger" role="note" data-testid="reset-warning">
          <TriangleAlert :size="20" aria-hidden="true" />
          <span>
            Resetting creates new encryption keys. Family admins will have to re-share each album
            with you, and albums only you could see are lost for good.
          </span>
        </div>

        <div v-if="preview?.has_recovery_key" class="reset__notice" role="status">
          <span>You have a recovery key. Use it instead to keep everything.</span>
          <UiButton variant="accent" data-testid="use-recovery-key" @click="useRecoveryKeyInstead">
            <KeyRound :size="18" aria-hidden="true" />
            Use my recovery key
          </UiButton>
        </div>

        <div v-if="signedInEmail" class="reset__notice" role="status">
          You're signed in as {{ signedInEmail }}. Setting a new password signs the account out
          everywhere, including here.
        </div>

        <div v-if="error" class="reset__error" role="alert">{{ error }}</div>

        <form class="reset__form" @submit.prevent="submitResetLink">
          <div class="reset__field">
            <label class="reset__label" for="reset-link-password">New password</label>
            <div class="reset__input-wrap">
              <Lock :size="18" class="reset__input-icon" aria-hidden="true" />
              <input
                id="reset-link-password"
                v-model="newPassword"
                :type="showPassword ? 'text' : 'password'"
                autocomplete="new-password"
                class="reset__input reset__input--with-icon reset__input--padded-right"
                placeholder="••••••••"
                :disabled="busy"
              />
              <button
                type="button"
                class="reset__visibility"
                :aria-label="showPassword ? 'Hide password' : 'Show password'"
                :disabled="busy"
                @click="showPassword = !showPassword"
              >
                <Eye v-if="!showPassword" :size="18" aria-hidden="true" />
                <EyeOff v-else :size="18" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div class="reset__field">
            <label class="reset__label" for="reset-link-password-confirmation">
              Confirm new password
            </label>
            <div class="reset__input-wrap">
              <Lock :size="18" class="reset__input-icon" aria-hidden="true" />
              <input
                id="reset-link-password-confirmation"
                v-model="newPasswordConfirmation"
                :type="showPassword ? 'text' : 'password'"
                autocomplete="new-password"
                class="reset__input reset__input--with-icon"
                placeholder="••••••••"
                :disabled="busy"
              />
            </div>
          </div>

          <label class="reset__checkbox">
            <input
              v-model="understood"
              type="checkbox"
              data-testid="reset-understood"
              :disabled="busy"
            />
            <span>I understand</span>
          </label>

          <UiButton
            variant="danger"
            size="lg"
            type="submit"
            :loading="busy"
            :disabled="!understood"
            class="reset__submit"
          >
            Reset password
          </UiButton>
        </form>

        <div class="reset__footer">
          <router-link to="/login" class="reset__link">Back to sign in</router-link>
        </div>
      </template>
    </div>
  </AuthCard>
</template>

<style scoped>
.reset__step {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.reset__header {
  text-align: center;
}

.reset__title {
  margin: 0;
  font-size: var(--text-title);
  font-weight: 800;
  line-height: var(--lh-title);
  color: var(--color-ink);
}

.reset__subtitle {
  margin: var(--space-1) 0 0;
  color: var(--color-ink-soft);
  font-size: var(--text-body);
  line-height: var(--lh-body);
  overflow-wrap: anywhere;
}

.reset__notice,
.reset__danger,
.reset__error {
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  font-size: var(--text-body);
  line-height: var(--lh-body);
}

.reset__notice {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  background: var(--color-accent-soft);
  color: var(--color-accent-ink);
  overflow-wrap: anywhere;
}

.reset__danger {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  background: var(--color-surface);
  border-color: var(--color-danger);
  color: var(--color-ink);
}

.reset__danger svg {
  flex-shrink: 0;
  margin-top: 0.125rem;
  color: var(--color-danger);
}

.reset__error {
  background: var(--color-surface);
  border-color: var(--color-danger);
  color: var(--color-danger);
}

.reset__form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.reset__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.reset__label {
  font-size: var(--text-body);
  font-weight: 600;
  color: var(--color-ink);
}

.reset__input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.reset__input-icon {
  position: absolute;
  left: var(--space-3);
  color: var(--color-ink-soft);
  pointer-events: none;
}

.reset__input {
  width: 100%;
  min-height: var(--target-min);
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-card);
  background: var(--color-surface);
  color: var(--color-ink);
  font-family: inherit;
  font-size: var(--text-body);
  line-height: var(--lh-body);
}

.reset__input--with-icon {
  padding-left: calc(var(--space-3) + 1.5rem);
}

.reset__input--padded-right {
  padding-right: calc(var(--space-3) + 1.5rem);
}

.reset__input--mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  text-transform: uppercase;
}

.reset__input::placeholder {
  color: var(--color-ink-soft);
  opacity: 0.7;
}

.reset__input:focus {
  outline: none;
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-soft);
}

.reset__input:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.reset__visibility {
  position: absolute;
  right: var(--space-1);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--target-min);
  height: var(--target-min);
  border: 0;
  border-radius: var(--radius-card);
  background: transparent;
  color: var(--color-ink-soft);
  cursor: pointer;
}

.reset__visibility:hover:not(:disabled) {
  color: var(--color-ink);
  background: var(--color-surface-2);
}

.reset__visibility:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.reset__checkbox {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--target-min);
  color: var(--color-ink);
  font-size: var(--text-body);
  cursor: pointer;
}

.reset__checkbox input {
  width: 1.25rem;
  height: 1.25rem;
  accent-color: var(--color-accent);
  cursor: pointer;
}

.reset__checkbox input:disabled {
  cursor: not-allowed;
}

.reset__submit {
  width: 100%;
}

.reset__hint {
  margin: 0;
  color: var(--color-ink-soft);
  font-size: var(--text-body);
  line-height: var(--lh-body);
}

.reset__hint--center {
  text-align: center;
}

.reset__footer {
  display: flex;
  justify-content: center;
}

.reset__link {
  display: inline-flex;
  align-items: center;
  min-height: var(--target-min);
  color: var(--color-accent-ink);
  font-weight: 700;
  text-decoration: none;
}

.reset__link:hover {
  text-decoration: underline;
}
</style>
